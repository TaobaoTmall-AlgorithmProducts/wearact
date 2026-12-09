"""Wan streaming session (1b: a trimmed clone of the v2v worker skeleton).

This reuses the exact real-time infrastructure that v2v uses — a chain of
bounded queues driven by daemon worker threads, per-stage CUDA streams and cross-
stream ready events — but drops everything v2v-specific:

  - no pseudo-encode worker (Wan's cached VAE carries temporal state itself), so
    the pipeline is 4 stages instead of 5;
  - no CUDA-graph runner; the static-view KV freeze reduces to skipping the
    backend's KV commit (see _update_static_anchor);
  - a single VAE, since encode and decode share one Wan VAE.

Every model-specific step is delegated to a `StreamingBackend`, so this file only
owns the plumbing: chunk assembly in `push_frame`, the worker chain, and the JPEG
packing that turns decoded pixels into the bytes the WebSocket layer sends.
"""

from __future__ import annotations

import json
import os
import queue
import threading
import time
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Iterator

import numpy as np
import torch
from PIL import Image

from .base import StreamingBackend

if TYPE_CHECKING:
    from .wan_runtime import WanRuntime

WAN_REPORT_TIMING = os.getenv("WAN_REPORT_TIMING", "0") == "1"
_PACKAGE_ROOT = Path(__file__).resolve().parents[1]
WAN_TIMELINE_DIR = os.getenv(
    "WAN_TIMELINE_DIR",
    str(_PACKAGE_ROOT / "output" / "pipeline_timeline"),
)
# Split each steady-state chunk's gather at the VAE temporal boundary (4 pixels
# per latent) so the first half encodes while the second half is still arriving.
# The causal feat cache is preserved between calls, making 4+4 numerically
# identical to a single 8-frame encode.
WAN_VAE_ENCODE_SPLIT = os.getenv("WAN_VAE_ENCODE_SPLIT", "1") == "1"
# Decode one latent frame (4 pixel frames on steady chunks) at a time so the
# pack worker starts encoding the first half while the VAE decodes the second.
# The causal feat cache makes 1+1 latent decoding identical to decoding both.
WAN_VAE_DECODE_SPLIT = os.getenv("WAN_VAE_DECODE_SPLIT", "1") == "1"

_TIMING_STAGES = (
    ("t_encode", "vae encode"),
    ("t_dit", "dit denoise"),
    ("t_decode", "vae decode"),
    ("t_pack", "pack"),
)
_WAIT_TIMING_STAGES = (
    ("q_wait_encode_s", "before encode"),
    ("q_wait_dit_s", "before dit"),
    ("q_wait_decode_s", "before decode"),
    ("q_wait_pack_s", "before pack"),
)


@dataclass
class _CudaTimelineClock:
    event: torch.cuda.Event
    wall_ms: float
    uncertainty_ms: float

    @classmethod
    def calibrate(cls, stream: torch.cuda.Stream, wall_offset_ms: float):
        event = torch.cuda.Event(enable_timing=True)
        before = time.perf_counter()
        event.record(stream)
        event.synchronize()
        after = time.perf_counter()
        # The GPU timestamp lies within this host bracket, not at enqueue time.
        return cls(
            event, wall_offset_ms + (before + after) * 500.0,
            (after - before) * 500.0)


@contextmanager
def _timed_stage(
    job: _ChunkJob, key: str, stream: torch.cuda.Stream | None = None,
) -> Iterator[None]:
    profile = job.profile
    # Events are the only measurement that isolates a stage's own GPU work, so
    # they stay unconditional: recording a pair costs nothing and the frontend
    # panel must not silently fall back to the host span. WAN_REPORT_TIMING only
    # gates the terminal log.
    use_events = stream is not None
    if use_events:
        start_event = torch.cuda.Event(enable_timing=True)
        end_event = torch.cuda.Event(enable_timing=True)
    started = time.perf_counter()
    # Absolute edges describe host invocation, not CUDA execution timestamps.
    profile[f"{key}_start"] = started
    queued_at = profile.get(f"{key}_queued")
    if queued_at is not None:
        # Host admission waits can overlap upstream GPU execution; they are not additive GPU gaps.
        profile[f"q_wait_{key.removeprefix('t_')}_s"] = max(0.0, started - queued_at)
    profile.setdefault("stage_timing", {})[key] = "cuda_event" if use_events else "wall"
    if use_events:
        start_event.record(stream)
    try:
        yield
    finally:
        if use_events:
            end_event.record(stream)
            if job.timing_events is None:
                job.timing_events = {}
            job.timing_events.setdefault(key, []).append((start_event, end_event))
        ended = time.perf_counter()
        profile[f"{key}_end"] = ended
        if stream is None:
            profile[key] = profile.get(key, 0.0) + (ended - started)
        if job.timeline_wall_offset_ms is not None:
            clock = job.timeline_clocks.get(key) if job.timeline_clocks else None
            if clock is None and job.timeline_clocks:
                if key.startswith("t_encode_seg") or key == "t_concat":
                    # Split segments and the latent concat share the encode clock's
                    # calibration uncertainty.
                    clock = job.timeline_clocks.get("t_encode")
                elif key.startswith("t_decode_seg"):
                    clock = job.timeline_clocks.get("t_decode")
            stage = {
                "key": key,
                "device": str(stream.device) if stream is not None else "cpu",
                "clock": "cuda_event" if use_events else "host_monotonic",
                "uncertainty_ms": clock.uncertainty_ms if clock is not None else 0.0,
            }
            if not use_events:
                stage.update(
                    start_wall_ms=job.timeline_wall_offset_ms + started * 1000.0,
                    end_wall_ms=job.timeline_wall_offset_ms + ended * 1000.0,
                    duration_ms=(ended - started) * 1000.0)
            profile["timeline"]["stages"].append(stage)


def _resolve_cuda_timings(job: _ChunkJob) -> None:
    def child_keys(prefix: str) -> list[str]:
        return sorted(
            (key for key in job.profile
             if key.startswith(prefix)
             and not key.endswith(("_start", "_end", "_queued"))),
            key=lambda key: int(key.removeprefix(prefix)))

    def collapse(total_key: str, prefix: str) -> None:
        keys = child_keys(prefix)
        if not keys:
            return
        # The legacy panel and summary logs consume the aggregate key; the
        # detail lanes consume the per-segment keys. Keep both consistent.
        job.profile[total_key] = sum(job.profile.get(key, 0.0) for key in keys)
        timeline = job.profile.get("timeline")
        if timeline is None:
            return
        stages = {item["key"]: item for item in timeline["stages"]}
        first = stages.get(keys[0])
        last = stages.get(keys[-1])
        if first is not None and last is not None:
            timeline["stages"].append({
                "key": total_key,
                "device": first["device"],
                "clock": first["clock"],
                "uncertainty_ms": first["uncertainty_ms"],
                "start_wall_ms": first["start_wall_ms"],
                "end_wall_ms": last["end_wall_ms"],
                "duration_ms": job.profile[total_key] * 1000.0,
            })

    if job.timing_events is not None:
        for key, pairs in job.timing_events.items():
            for start_event, end_event in pairs:
                end_event.synchronize()
                duration = start_event.elapsed_time(end_event) / 1000.0
                job.profile[key] = job.profile.get(key, 0.0) + duration
            clock = job.timeline_clocks.get(key) if job.timeline_clocks else None
            if clock is None and job.timeline_clocks:
                if key.startswith("t_encode_seg") or key == "t_concat":
                    clock = job.timeline_clocks.get("t_encode")
                elif key.startswith("t_decode_seg"):
                    clock = job.timeline_clocks.get("t_decode")
            if clock is not None:
                stage = next(item for item in job.profile["timeline"]["stages"]
                             if item["key"] == key)
                stage.update(
                    start_wall_ms=clock.wall_ms + clock.event.elapsed_time(pairs[0][0]),
                    end_wall_ms=clock.wall_ms + clock.event.elapsed_time(pairs[-1][1]),
                    duration_ms=job.profile[key] * 1000.0)
        job.timing_events = None
    collapse("t_encode", "t_encode_seg")
    collapse("t_decode", "t_decode_seg")
    collapse("t_pack", "t_pack_seg")


_NVJPEG_OK = True
try:
    from torchvision.io import encode_jpeg as _tv_encode_jpeg
except Exception:  # noqa: BLE001
    _tv_encode_jpeg = None
    _NVJPEG_OK = False


@dataclass
class WanStreamingSettings:
    """Per-session knobs. Height/width are derived from the backend's latent grid."""
    seed: int = 42
    output_codec: str = "mjpeg"
    output_quality: int = 60
    lossless_output: bool = False
    freeze_kv_on_static: bool = False
    static_diff_thresh: float = 0.5


@dataclass
class StreamingChunkResult:
    profile: dict[str, Any]
    source_metas: list[dict[str, Any]]
    elapsed: float
    jpegs: list[bytes] | None = None
    valid_count: int | None = None
    # Split decoding hands each half to the sender as soon as it is packed, so
    # only the last result of a chunk closes it for in-flight accounting.
    final: bool = True


@dataclass
class _ChunkJob:
    chunk_idx: int
    source_frames: list[Image.Image]
    source_metas: list[dict[str, Any]]
    profile: dict[str, Any]
    total_started: float
    valid_count: int | None = None
    timing_events: dict[str, list[tuple[torch.cuda.Event, torch.cuda.Event]]] | None = None
    timeline_clocks: dict[str, _CudaTimelineClock] | None = None
    timeline_wall_offset_ms: float | None = None
    # Split-encode state: one latent per temporal segment, concatenated once the
    # final segment arrives. Empty for the legacy single-shot path.
    segmented: bool = False
    segments_expected: int = 1
    segments_done: int = 0
    segment_latents: list[torch.Tensor] | None = None
    aborted: bool = False
    # Split-decode state: packed byte chunks waiting for the final segment.
    decoded_segments_done: int = 0
    packed_segments: list[list[bytes]] | None = None


@dataclass
class _EncodeSegment:
    job: _ChunkJob
    index: int
    frames: list[Image.Image]
    metas: list[dict[str, Any]]
    first_chunk: bool
    is_last: bool


@dataclass
class _AbortSegment:
    job: _ChunkJob


@dataclass
class _EncodedChunk:
    job: _ChunkJob
    conditioning_latent: torch.Tensor
    ready_event: torch.cuda.Event | None = None


@dataclass
class _DenoisedChunk:
    job: _ChunkJob
    output_latent: torch.Tensor
    ready_event: torch.cuda.Event | None = None


@dataclass
class _DecodedPixelsChunk:
    job: _ChunkJob
    decoded_pixels: torch.Tensor
    ready_event: torch.cuda.Event | None = None
    index: int = 0
    is_last: bool = True
    segmented: bool = False


def _record_ready_event() -> torch.cuda.Event | None:
    if not torch.cuda.is_available():
        return None
    event = torch.cuda.Event()
    event.record()
    return event


def _consume_on_current_stream(event: torch.cuda.Event | None, *tensors: torch.Tensor) -> None:
    if event is None:
        return
    torch.cuda.current_stream().wait_event(event)


class WanV2VStreamingSession:
    """Drives the Wan causal backend through the shared 4-stage worker pipeline."""

    def __init__(
        self,
        *,
        runtime: "WanRuntime",
        backend: StreamingBackend,
        prompt: str,
        settings: WanStreamingSettings | None = None,
        timeline_start_chunk: int = 20,
    ) -> None:
        self.runtime = runtime
        self.backend = backend
        self.prompt = prompt
        self.raw_prompt = prompt
        self.device = runtime.device
        self.postprocess_device = runtime.device

        # serve passes v2v's StreamingSettings; Wan only needs a few fields,
        # and (matching v2v) reads output_quality / lossless_output from the
        # runtime, which serve mutates per session. Normalise either settings
        # type into the Wan settings the packing path expects.
        self.settings = self._normalize_settings(settings, runtime)

        self.chunk_size = backend.chunk_size
        self.requires_pseudo_encode = backend.requires_pseudo_encode

        self.initialized = False
        self.chunk_idx = 0
        # Wall-clock start of the session (first input frame) and its init time,
        # reported once with the first output chunk when WAN_REPORT_TIMING=1.
        self._first_input_at: float | None = None
        self._init_seconds = 0.0
        self.pending_frames: list[Image.Image] = []
        self.pending_metas: list[dict[str, Any]] = []
        # Split-encode gather state: the chunk currently being assembled and the
        # segment cursor within it. Cleared when the final segment is enqueued.
        self._segment_job: _ChunkJob | None = None
        self._segment_lengths: list[int] = []
        self._segment_cursor = 0
        self._flush_valid_count: int | None = None
        self.last_chunk_profile: dict[str, Any] | None = None
        # Static-view KV freeze state, touched only by the DiT worker.
        self._static_prev_gray: np.ndarray | None = None
        self._static_anchor_id: int | None = None

        self._encode_queue: queue.Queue[_ChunkJob | None] | None = None
        self._dit_queue: queue.Queue[_EncodedChunk | None] | None = None
        self._decode_queue: queue.Queue[_DenoisedChunk | None] | None = None
        self._postprocess_queue: queue.Queue[_DecodedPixelsChunk | None] | None = None
        self._result_queue: queue.Queue[StreamingChunkResult] | None = None
        self._workers: list[threading.Thread] = []
        self._worker_error: BaseException | None = None
        self._worker_error_lock = threading.Lock()

        self._encode_stream: torch.cuda.Stream | None = None
        self._dit_stream: torch.cuda.Stream | None = None
        self._decode_stream: torch.cuda.Stream | None = None
        self._post_stream: torch.cuda.Stream | None = None

        self._debug_lock = threading.Lock()
        self._debug_started_at = time.time()
        self._debug_worker_states: dict[str, dict[str, Any]] = {}
        self._debug_counters: dict[str, int] = {
            "submitted_chunks": 0,
            "encoded_chunks": 0,
            "denoised_chunks": 0,
            "decoded_pixel_chunks": 0,
            "postprocessed_chunks": 0,
            "returned_results": 0,
            "completed_chunks": 0,
        }

        self._timing_lock = threading.Lock()
        self._timing_records: list[dict[str, Any]] = []
        self._timeline_start_chunk = timeline_start_chunk
        self._timeline_segment = 0
        self._timeline_clocks: dict[str, _CudaTimelineClock] = {}
        self._timeline_wall_offset_ms = time.time() * 1000.0 - time.perf_counter() * 1000.0

    def _report_chunk_timing(self, profile: dict[str, Any], elapsed: float) -> None:
        if not WAN_REPORT_TIMING:
            return
        record = {key: float(profile.get(key, 0.0)) for key, _ in _TIMING_STAGES}
        record["elapsed"] = float(elapsed)
        record["t_pipeline_wait"] = float(profile["t_pipeline_wait"])
        record.update({key: float(profile[key]) for key, _ in _WAIT_TIMING_STAGES if key in profile})
        record["stage_timing"] = dict(profile["stage_timing"])
        record["chunk_idx"] = int(profile.get("chunk_idx", -1))
        record["input_frames"] = int(profile.get("input_frames", 0))
        if "timeline" in profile:
            record["timeline"] = profile["timeline"]
        for absolute_key in ("t_submit", "t_packed"):
            if absolute_key in profile:
                record[absolute_key] = float(profile[absolute_key])
        for stage_key, _ in _TIMING_STAGES:
            for edge in ("queued", "start", "end"):
                edge_key = f"{stage_key}_{edge}"
                if edge_key in profile:
                    record[edge_key] = float(profile[edge_key])
        with self._timing_lock:
            self._timing_records.append(record)
        breakdown = ", ".join(
            f"{label} {record[key]:.3f}s" for key, label in _TIMING_STAGES)
        waits = ", ".join(
            f"{label} {record[key]:.3f}s" for key, label in _WAIT_TIMING_STAGES if key in record)
        print(
            f"#####[WAN-TIMING] chunk={profile.get('chunk_idx')} "
            f"frames={profile.get('input_frames')} | {breakdown} | "
            f"host admission waits: {waits} | end-to-end {elapsed:.3f}s",
            flush=True,
        )
        if self._first_input_at is not None and "t_packed" in profile:
            # Server side only: excludes the browser upload and display.
            print(
                f"#####[WAN-TIMING] first output ready "
                f"{profile['t_packed'] - self._first_input_at:.3f}s after the "
                f"first input frame (init_session {self._init_seconds:.3f}s, "
                f"then collecting {profile.get('input_frames')} frames and "
                f"chunk 0 {elapsed:.3f}s)",
                flush=True,
            )
            self._first_input_at = None

    def _report_timing_summary(self) -> None:
        """Print the average per-node breakdown across all chunks this session."""
        if not WAN_REPORT_TIMING:
            return
        with self._timing_lock:
            records = list(self._timing_records)
        if not records:
            return
        count = len(records)
        keys = [key for key, _ in (*_TIMING_STAGES, *_WAIT_TIMING_STAGES)] + ["elapsed"]
        averages = {
            key: sum(record.get(key, 0.0) for record in records) / count
            for key in keys
        }
        print(f"\n#####[WAN-TIMING] average over {count} chunk(s)", flush=True)
        for key, label in (*_TIMING_STAGES, *_WAIT_TIMING_STAGES):
            print(f"#####[WAN-TIMING]   {label:<12}: {averages[key]:7.3f} s", flush=True)
        print(f"#####[WAN-TIMING]   {'end-to-end':<12}: {averages['elapsed']:7.3f} s", flush=True)

    def _dump_timeline(self) -> None:
        if not WAN_REPORT_TIMING:
            return
        with self._timing_lock:
            records = list(self._timing_records)
        if not records:
            return
        stage_labels = {key: label for key, label in _TIMING_STAGES}
        payload = {
            "stages": [{"key": key, "label": label} for key, label in _TIMING_STAGES],
            "stage_labels": stage_labels,
            "timeline_intervals": "host_invocation",
            "wait_timing": "host_queue_to_invocation",
            "wait_stages": [{"key": key, "label": label} for key, label in _WAIT_TIMING_STAGES],
            "prompt": self.raw_prompt,
            "chunk_count": len(records),
            "records": records,
        }
        try:
            out_dir = Path(WAN_TIMELINE_DIR)
            out_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            out_path = out_dir / f"pipeline_timeline_{stamp}.json"
            out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        except OSError as exc:
            print(f"#####[WAN-TIMING] failed to dump timeline: {exc!r}", flush=True)
            return
        print(
            f"#####[WAN-TIMING] timeline dumped: {out_path} "
            f"({len(records)} chunk(s)). Plot with: python "
            f"src/streamedit/output/plot_pipeline_timeline.py {out_path} --window 10",
            flush=True,
        )

    @staticmethod
    def _normalize_settings(settings: Any, runtime: "WanRuntime") -> WanStreamingSettings:
        # Accept v2v's StreamingSettings, Wan's own, or None; pull only the
        # fields Wan uses. output_quality / lossless_output live on the runtime
        # (serve sets them per session) just like the v2v path.
        seed = int(getattr(settings, "seed", 42)) if settings is not None else 42
        output_codec = (
            getattr(settings, "output_codec", "mjpeg") if settings is not None else "mjpeg")
        output_quality = int(getattr(runtime, "output_quality", 60) or 60)
        lossless_output = bool(getattr(runtime, "lossless_output", False))
        return WanStreamingSettings(
            seed=seed,
            output_codec=output_codec,
            output_quality=output_quality,
            lossless_output=lossless_output,
            freeze_kv_on_static=bool(getattr(settings, "freeze_kv_on_static", False)),
            static_diff_thresh=float(getattr(settings, "static_diff_thresh", 0.5)),
        )

    @property
    def frames_per_next_chunk(self) -> int:
        if self.chunk_idx == 0:
            return self.backend.frames_in_first_chunk
        return self.backend.frames_per_chunk_after_first

    @torch.no_grad()
    def push_frame(
        self,
        frame: Image.Image,
        frame_meta: dict[str, Any] | None = None,
    ) -> list[StreamingChunkResult]:
        self._raise_worker_error_if_needed()
        frame = self.backend.preprocess_frame(frame)
        meta = frame_meta or {
            "seq": self.chunk_idx + len(self.pending_frames) + 1,
            "t_capture_ms": time.time() * 1000.0,
        }
        if not self.initialized:
            init_started = time.perf_counter()
            self.backend.init_session(frame, self.prompt)
            if WAN_REPORT_TIMING:
                torch.cuda.synchronize(self.device)
                self._first_input_at = init_started
                self._init_seconds = time.perf_counter() - init_started
            self.initialized = True
        self.pending_frames.append(frame)
        self.pending_metas.append(meta)

        results: list[StreamingChunkResult] = []
        if self._segment_split_enabled():
            self._emit_ready_segments()
        else:
            while len(self.pending_frames) >= self.frames_per_next_chunk:
                take = self.frames_per_next_chunk
                chunk_frames = self.pending_frames[:take]
                chunk_metas = self.pending_metas[:take]
                del self.pending_frames[:take]
                del self.pending_metas[:take]
                self._submit_async_chunk(chunk_frames, chunk_metas)
        results.extend(self._drain_async_results())
        self._raise_worker_error_if_needed()
        return results

    def _segment_lengths_for(self, chunk_idx: int) -> list[int]:
        """Pixel-frame groups that map onto whole VAE latents.

        The leading chunk compresses its first pixel alone (1 latent) and then
        four pixels per latent; steady chunks are pure four-pixel groups. A
        configuration that does not fit that shape falls back to one segment.
        """
        total = (self.backend.frames_in_first_chunk if chunk_idx == 0
                 else self.backend.frames_per_chunk_after_first)
        if chunk_idx == 0:
            if total >= 5 and total % 4 == 1:
                return [1] + [4] * ((total - 1) // 4)
            return [total]
        if total >= 8 and total % 4 == 0:
            return [4] * (total // 4)
        return [total]

    def _segment_split_enabled(self) -> bool:
        if not WAN_VAE_ENCODE_SPLIT:
            return False
        lengths = (self._segment_lengths if self._segment_job is not None
                   else self._segment_lengths_for(self.chunk_idx))
        return len(lengths) > 1

    def _emit_ready_segments(self) -> None:
        while True:
            if self._segment_job is None:
                lengths = self._segment_lengths_for(self.chunk_idx)
                if len(self.pending_frames) < lengths[0]:
                    return
                if self._encode_queue is None:
                    self._start_async_workers()
                job = self._create_segmented_job(self.chunk_idx, sum(lengths))
                self._segment_job = job
                self._segment_lengths = lengths
                self._segment_cursor = 0
                self._inc_debug_counter("submitted_chunks")
            need = self._segment_lengths[self._segment_cursor]
            if len(self.pending_frames) < need:
                return
            frames = self.pending_frames[:need]
            metas = self.pending_metas[:need]
            del self.pending_frames[:need]
            del self.pending_metas[:need]
            is_last = self._segment_cursor == len(self._segment_lengths) - 1
            self._enqueue_segment(
                self._segment_job, self._segment_cursor, frames, metas, is_last)
            self._segment_cursor += 1
            if is_last:
                self.chunk_idx += 1
                self._segment_job = None
                self._segment_lengths = []
                self._segment_cursor = 0

    def _create_segmented_job(self, chunk_idx: int, input_frames: int) -> _ChunkJob:
        flush_valid = self._flush_valid_count
        self._flush_valid_count = None
        job = self._create_chunk_job(
            chunk_idx, input_frames, valid_count=flush_valid)
        job.segmented = True
        job.segments_expected = len(self._segment_lengths_for(chunk_idx))
        job.segment_latents = []
        return job

    def _enqueue_segment(
        self,
        job: _ChunkJob,
        index: int,
        frames: list[Image.Image],
        metas: list[dict[str, Any]],
        is_last: bool,
    ) -> None:
        assert self._encode_queue is not None
        job.source_frames.extend(frames)
        job.source_metas.extend(metas)
        profile = job.profile
        profile.setdefault("segment_frames", []).append(len(frames))
        profile[f"t_encode_seg{index + 1}_queued"] = time.perf_counter()
        if index == 0:
            profile["t_gather_split"] = time.perf_counter()
            profile["t_gather_split_wall_ms"] = time.time() * 1000.0
            if "timeline" in profile:
                profile["timeline"]["split_wall_ms"] = (
                    self._timeline_wall_offset_ms + profile["t_gather_split"] * 1000.0)
        if is_last:
            profile["t_gather_full"] = time.perf_counter()
            profile["t_gather_full_wall_ms"] = time.time() * 1000.0
            if "timeline" in profile:
                profile["timeline"]["full_wall_ms"] = (
                    self._timeline_wall_offset_ms + profile["t_gather_full"] * 1000.0)
            if job.valid_count is not None:
                profile["valid_input_frames"] = job.valid_count
        segment = _EncodeSegment(
            job=job,
            index=index,
            frames=frames,
            metas=metas,
            first_chunk=job.chunk_idx == 0 and index == 0,
            is_last=is_last,
        )
        self._set_debug_state("submit", "put_encode", job.chunk_idx)
        while True:
            self._raise_worker_error_if_needed()
            try:
                self._encode_queue.put(segment, timeout=1.0)
                return
            except queue.Full:
                continue

    @torch.no_grad()
    def flush_pending(self) -> None:
        if not self.initialized:
            return
        if not self.pending_frames and self._segment_job is None:
            return
        if self._segment_split_enabled():
            if self._encode_queue is None:
                self._start_async_workers()
            # Pad to the chunk's full pixel count first so the padded sequence is
            # identical to the legacy path, then let the normal segment splitter
            # hand the tail to the encoder.
            emitted = (sum(self._segment_lengths[:self._segment_cursor])
                       if self._segment_job is not None else 0)
            valid = emitted + len(self.pending_frames)
            missing = max(0, self.frames_per_next_chunk - valid)
            if missing:
                # The stream can end right after a split point, leaving no pending
                # frame to repeat; fall back to the last frame already in the job.
                last_frame = (self.pending_frames[-1] if self.pending_frames
                              else self._segment_job.source_frames[-1])
                last_meta = (self.pending_metas[-1] if self.pending_metas
                             else self._segment_job.source_metas[-1])
                self.pending_frames.extend([last_frame] * missing)
                self.pending_metas.extend([last_meta] * missing)
            if self._segment_job is not None:
                self._segment_job.valid_count = valid
            else:
                self._flush_valid_count = valid
            self._emit_ready_segments()
            self._flush_valid_count = None
        else:
            valid = len(self.pending_frames)
            target = self.frames_per_next_chunk
            pad = max(0, target - valid)
            chunk_frames = self.pending_frames + [self.pending_frames[-1]] * pad
            chunk_metas = self.pending_metas + [self.pending_metas[-1]] * pad
            self.pending_frames = []
            self.pending_metas = []
            self._submit_async_chunk(chunk_frames, chunk_metas, valid_count=valid)
        self._raise_worker_error_if_needed()

    def close(self) -> None:
        # Order matters: drain the async workers FIRST, then release the VAE feat
        # cache. The 4-stage pipeline is asynchronous, so at close() there may
        # still be in-flight chunks sitting in the decode / postprocess queues.
        # backend.reset() calls the causal VAE's clear_cache(), which nulls
        # _feat_map; if a decode worker then processes a non-leading chunk
        # (first_chunk=False) against that just-cleared cache, the decoder's main
        # path (Resample.upsample3d) sees feat_cache[idx] is None and skips the
        # temporal upsample ("Rep" branch, T stays), while the shortcut path
        # (DupUp3D) still doubles T for first_chunk=False -> the residual add
        # blows up with "tensor a (2) vs tensor b (4) at dim 2". Stopping the
        # workers first guarantees no decode races the cache teardown.
        self._stop_async_workers()
        self.backend.reset()
        self._report_timing_summary()
        self._dump_timeline()

    def _new_profile(self, chunk_idx: int, input_frames: int) -> dict[str, Any]:
        profile: dict[str, Any] = {"chunk_idx": chunk_idx, "input_frames": input_frames}
        for stage_key, _ in _TIMING_STAGES:
            profile[stage_key] = 0.0
        return profile

    def _start_async_workers(self) -> None:
        if self._encode_queue is not None:
            return
        self._encode_queue = queue.Queue(maxsize=4)
        self._dit_queue = queue.Queue(maxsize=4)
        self._decode_queue = queue.Queue(maxsize=4)
        self._postprocess_queue = queue.Queue(maxsize=4)
        self._result_queue = queue.Queue()
        use_streams = torch.cuda.is_available() and self.device.type == "cuda"

        def _stream_for(device: torch.device, priority: int = 0):
            if not use_streams:
                return None
            return torch.cuda.Stream(device=device, priority=priority)

        self._encode_stream = _stream_for(self.runtime.vae_encode_device)
        self._decode_stream = _stream_for(self.device)
        self._post_stream = _stream_for(self.device)
        self._dit_stream = _stream_for(self.device, priority=-1)
        device_clocks = {}
        self._timeline_clocks = {}
        for key, stream in (("t_encode", self._encode_stream),
                            ("t_dit", self._dit_stream), ("t_decode", self._decode_stream)):
            if stream is not None:
                if stream.device not in device_clocks:
                    device_clocks[stream.device] = _CudaTimelineClock.calibrate(
                        stream, self._timeline_wall_offset_ms)
                self._timeline_clocks[key] = device_clocks[stream.device]

        if WAN_REPORT_TIMING:
            stage_mode = "CUDA Events" if use_streams else "CPU wall"
            print(f"#####[WAN-TIMING] encode/dit/decode: {stage_mode}; pack: wall; "
                  "end-to-end: submit-to-packed (includes queueing)", flush=True)

        self._workers = [
            threading.Thread(target=self._encode_worker, name="wan-vae-encode", daemon=True),
            threading.Thread(target=self._dit_worker, name="wan-dit-denoise", daemon=True),
            threading.Thread(target=self._decode_worker, name="wan-vae-decode", daemon=True),
            threading.Thread(target=self._postprocess_worker, name="wan-postprocess", daemon=True),
        ]
        for worker in self._workers:
            worker.start()

    def _stop_async_workers(self) -> None:
        if self._encode_queue is None:
            return
        try:
            self._encode_queue.put(None, timeout=0.1)
        except queue.Full:
            if self._worker_error is None:
                self._encode_queue.put(None)
        for worker in self._workers:
            worker.join()
        self._encode_queue = None
        self._dit_queue = None
        self._decode_queue = None
        self._postprocess_queue = None
        self._result_queue = None
        self._workers = []

    def _set_worker_error(self, exc: BaseException) -> None:
        import traceback

        print(f"#####[WAN-STREAM-WORKER-ERROR] {exc!r}", flush=True)
        traceback.print_exc()
        with self._worker_error_lock:
            if self._worker_error is None:
                self._worker_error = exc

    def _raise_worker_error_if_needed(self) -> None:
        with self._worker_error_lock:
            exc = self._worker_error
            self._worker_error = None
        if exc is not None:
            raise RuntimeError(f"async streaming worker failed: {exc!r}") from exc

    def _set_debug_state(self, worker: str, state: str, chunk_idx: int | None = None) -> None:
        with self._debug_lock:
            self._debug_worker_states[worker] = {
                "state": state,
                "chunk_idx": chunk_idx,
                "at": time.time(),
            }

    def _inc_debug_counter(self, key: str, amount: int = 1) -> None:
        with self._debug_lock:
            self._debug_counters[key] = int(self._debug_counters.get(key, 0)) + amount

    @staticmethod
    def _queue_size(work_queue: queue.Queue | None) -> int | None:
        if work_queue is None:
            return None
        try:
            return work_queue.qsize()
        except NotImplementedError:
            return None

    def debug_snapshot(self) -> dict[str, Any]:
        now = time.time()
        with self._debug_lock:
            worker_states = {
                name: {**state, "age_s": now - float(state.get("at", now))}
                for name, state in self._debug_worker_states.items()
            }
            counters = dict(self._debug_counters)
        # serve's _session_health_error reads snapshot["workers"][name]["state"]
        # ["state"] and ["alive"], keyed by the thread name; map each thread to
        # its short-name debug state (thread "wan-vae-encode" -> state "vae-encode").
        workers = {
            worker.name: {
                "alive": worker.is_alive(),
                "state": worker_states.get(worker.name.replace("wan-", ""), {}),
            }
            for worker in self._workers
        }
        queues = {
            "encode": self._queue_size(self._encode_queue),
            "dit": self._queue_size(self._dit_queue),
            "decode": self._queue_size(self._decode_queue),
            "postprocess": self._queue_size(self._postprocess_queue),
            "result": self._queue_size(self._result_queue),
        }
        queue_maxsize = {
            "encode": self._encode_queue.maxsize if self._encode_queue is not None else None,
            "dit": self._dit_queue.maxsize if self._dit_queue is not None else None,
            "decode": self._decode_queue.maxsize if self._decode_queue is not None else None,
            "postprocess": (
                self._postprocess_queue.maxsize
                if self._postprocess_queue is not None else None),
            "result": self._result_queue.maxsize if self._result_queue is not None else None,
        }
        return {
            "age_s": now - self._debug_started_at,
            "initialized": self.initialized,
            "chunk_idx_next": self.chunk_idx,
            "pending_frames": len(self.pending_frames),
            "frames_per_next_chunk": self.frames_per_next_chunk,
            "chunk_size": self.chunk_size,
            "prompt": self.prompt,
            "queues": queues,
            "queue_maxsize": queue_maxsize,
            "workers": workers,
            "worker_states": worker_states,
            "counters": counters,
            "last_chunk_profile": self.last_chunk_profile,
        }

    def reset_kv(self) -> None:
        """Light-weight mid-clip KV reset (the kv_reset_frames hook).

        The prompt and reference images are unchanged when this fires, so the
        backend reuses its cached text embedding / reference latent and only
        clears and re-primes the causal KV / feat caches (reseed_context). This
        avoids the heavy text-encode + reference VAE-encode that a full session
        rebuild would repeat. Workers stay alive; only the per-clip cursor and
        pending buffer are rewound so the next chunk restarts from first_chunk.
        """
        if not self.initialized:
            return
        # The 4 workers share the backend's KV / feat caches asynchronously, so we
        # must let every in-flight chunk drain before touching those caches;
        # otherwise reseed_context would race a worker mid-read. Any leftover
        # partial chunk in the pending buffer is dropped (it belongs to the pre-
        # reset context and would be misaligned after the cursor rewinds).
        self.pending_frames = []
        self.pending_metas = []
        # A split chunk whose first half is already inside the encoder must be
        # dropped explicitly: its second half will never arrive after the reset.
        self._cancel_partial_segment_job()
        deadline = time.monotonic() + 30.0
        while self.inflight_chunks() > 0:
            self._raise_worker_error_if_needed()
            drained = self._drain_async_results()
            if not drained:
                if self.wait_async_result(timeout=0.05) is None and \
                        time.monotonic() > deadline:
                    raise RuntimeError("reset_kv timed out draining in-flight chunks")

        self.backend.reseed_context()
        # reseed_context zeroed the backend frame cursor and VAE feat cache, so
        # chunk_idx must also return to 0 to keep the first_chunk semantics of the
        # cached VAE encode/decode aligned. Stays initialized: no re-encode needed.
        self.chunk_idx = 0
        self._timeline_segment += 1

    def _cancel_partial_segment_job(self) -> None:
        job = self._segment_job
        if job is None:
            return
        job.aborted = True
        self._segment_job = None
        self._segment_lengths = []
        self._segment_cursor = 0
        if self._encode_queue is None:
            return
        while True:
            self._raise_worker_error_if_needed()
            try:
                self._encode_queue.put(_AbortSegment(job), timeout=1.0)
                return
            except queue.Full:
                continue

    def _create_chunk_job(
        self,
        chunk_idx: int,
        input_frames: int,
        source_frames: list[Image.Image] | None = None,
        source_metas: list[dict[str, Any]] | None = None,
        valid_count: int | None = None,
    ) -> _ChunkJob:
        submitted_at = time.perf_counter()
        profile = self._new_profile(chunk_idx, input_frames)
        profile["valid_input_frames"] = valid_count if valid_count is not None else input_frames
        # Absolute submit timestamp: the left edge of this chunk's row in the
        # Gantt timeline (before it even enters the encode queue).
        profile["t_submit"] = submitted_at
        profile["t_encode_queued"] = submitted_at
        # Epoch-ms twin of t_submit: perf_counter cannot be differenced against
        # the browser's clock, so the frontend needs this one for the upload leg.
        profile["t_submit_wall_ms"] = time.time() * 1000.0
        sampled = self._timeline_start_chunk <= chunk_idx + 1 < self._timeline_start_chunk + 3
        if sampled:
            profile["timeline"] = {
                "sample_start_chunk": self._timeline_start_chunk,
                "chunk_number": chunk_idx + 1,
                "segment": self._timeline_segment,
                "submit_wall_ms": self._timeline_wall_offset_ms + submitted_at * 1000.0,
                "stages": [],
            }
        return _ChunkJob(
            chunk_idx=chunk_idx,
            source_frames=list(source_frames or []),
            source_metas=list(source_metas or []),
            profile=profile,
            total_started=submitted_at,
            valid_count=valid_count,
            timeline_clocks=self._timeline_clocks if sampled else None,
            timeline_wall_offset_ms=self._timeline_wall_offset_ms if sampled else None,
        )

    def _submit_async_chunk(
        self,
        source_frames: list[Image.Image],
        source_metas: list[dict[str, Any]],
        valid_count: int | None = None,
    ) -> None:
        if self._encode_queue is None:
            self._start_async_workers()
        assert self._encode_queue is not None
        job = self._create_chunk_job(
            self.chunk_idx, len(source_frames), source_frames, source_metas, valid_count)
        self._set_debug_state("submit", "put_encode", job.chunk_idx)
        while True:
            self._raise_worker_error_if_needed()
            try:
                self._encode_queue.put(job, timeout=1.0)
                break
            except queue.Full:
                continue
        self._inc_debug_counter("submitted_chunks")
        self.chunk_idx += 1

    def inflight_chunks(self) -> int:
        with self._debug_lock:
            return int(self._debug_counters.get("submitted_chunks", 0)) - int(
                self._debug_counters.get("completed_chunks", 0))

    def _drain_async_results(self) -> list[StreamingChunkResult]:
        if self._result_queue is None:
            return []
        results: list[StreamingChunkResult] = []
        while True:
            try:
                results.append(self._result_queue.get_nowait())
            except queue.Empty:
                break
        if results:
            self._inc_debug_counter("returned_results", len(results))
            self._inc_debug_counter(
                "completed_chunks", sum(1 for result in results if result.final))
        return results

    def wait_async_result(self, timeout: float = 0.05) -> StreamingChunkResult | None:
        self._raise_worker_error_if_needed()
        if self._result_queue is None:
            time.sleep(timeout)
            return None
        try:
            result = self._result_queue.get(timeout=timeout)
            self._inc_debug_counter("returned_results")
            if result.final:
                self._inc_debug_counter("completed_chunks")
            return result
        except queue.Empty:
            self._raise_worker_error_if_needed()
            return None

    def _encode_worker(self) -> None:
        assert self._encode_queue is not None
        assert self._dit_queue is not None
        while True:
            self._set_debug_state("vae-encode", "wait_encode_queue")
            item = self._encode_queue.get()
            if item is None:
                self._dit_queue.put(None)
                return
            if isinstance(item, _AbortSegment):
                item.job.aborted = True
                item.job.segment_latents = []
                self._inc_debug_counter("completed_chunks")
                continue
            try:
                if isinstance(item, _EncodeSegment):
                    self._encode_segment(item)
                else:
                    self._encode_full_chunk(item)
            except BaseException as exc:  # noqa: BLE001
                self._set_worker_error(exc)
                self._dit_queue.put(None)
                return

    def _encode_full_chunk(self, job: _ChunkJob) -> None:
        assert self._dit_queue is not None
        self._set_debug_state("vae-encode", "encode", job.chunk_idx)
        stream_ctx = (
            torch.cuda.stream(self._encode_stream)
            if self._encode_stream is not None else nullcontext())
        with stream_ctx:
            with _timed_stage(job, "t_encode", self._encode_stream):
                conditioning_latent = self.backend.encode_chunk(
                    job.source_frames, profile=job.profile, chunk_idx=job.chunk_idx)
            ready = _record_ready_event()
        job.profile["t_dit_queued"] = time.perf_counter()
        self._dit_queue.put(_EncodedChunk(
            job=job, conditioning_latent=conditioning_latent, ready_event=ready))
        self._inc_debug_counter("encoded_chunks")

    def _encode_segment(self, segment: _EncodeSegment) -> None:
        assert self._dit_queue is not None
        job = segment.job
        if job.aborted:
            # The chunk was reset after this segment was queued; skip the VAE
            # work and let the matching _AbortSegment close the in-flight count.
            return
        self._set_debug_state("vae-encode", "encode", job.chunk_idx)
        stream_ctx = (
            torch.cuda.stream(self._encode_stream)
            if self._encode_stream is not None else nullcontext())
        with stream_ctx:
            with _timed_stage(job, f"t_encode_seg{segment.index + 1}", self._encode_stream):
                latent = self.backend.encode_chunk(
                    segment.frames, profile=job.profile, chunk_idx=job.chunk_idx,
                    first_chunk=segment.first_chunk, move_to_dit=False)
            if job.segment_latents is None:
                job.segment_latents = []
            job.segment_latents.append(latent)
            job.segments_done += 1
            if segment.is_last:
                with _timed_stage(job, "t_concat", self._encode_stream):
                    conditioning_latent = torch.cat(job.segment_latents, dim=1)
                    conditioning_latent = conditioning_latent.to(
                        device=self.device,
                        dtype=getattr(self.backend, "_dtype", None),
                        non_blocking=self.runtime.vae_encode_device != self.device)
                ready = _record_ready_event()
        if segment.is_last:
            job.profile["t_dit_queued"] = time.perf_counter()
            self._dit_queue.put(_EncodedChunk(
                job=job, conditioning_latent=conditioning_latent, ready_event=ready))
            self._inc_debug_counter("encoded_chunks")

    def _update_static_anchor(self, job: _ChunkJob) -> int | None:
        """Return the anchor chunk id while the view is static, else None.

        Mirrors v2v: each chunk's last frame is compared with the previous
        chunk's on a 64x36 gray thumbnail; below static_diff_thresh the last
        moving chunk becomes the anchor and stays the newest KV history.
        """
        if not self.settings.freeze_kv_on_static:
            return None
        gray = np.asarray(
            job.source_frames[-1].convert("L").resize((64, 36)), dtype=np.float32)
        prev_gray, self._static_prev_gray = self._static_prev_gray, gray
        if job.chunk_idx == 0 or prev_gray is None:
            self._static_anchor_id = None
            return None
        mad = float(np.mean(np.abs(gray - prev_gray)))
        if mad >= self.settings.static_diff_thresh:
            if self._static_anchor_id is not None:
                print(f"#####[FREEZE-KV] motion resumed at chunk_idx={job.chunk_idx} "
                      f"(mad={mad:.3f}), anchor released", flush=True)
            self._static_anchor_id = None
            return None
        if self._static_anchor_id is None:
            self._static_anchor_id = job.chunk_idx - 1
            print(f"#####[FREEZE-KV] static detected at chunk_idx={job.chunk_idx} "
                  f"(mad={mad:.3f} < {self.settings.static_diff_thresh}), "
                  f"anchor={self._static_anchor_id}", flush=True)
        return self._static_anchor_id

    def _dit_worker(self) -> None:
        assert self._dit_queue is not None
        assert self._decode_queue is not None
        while True:
            self._set_debug_state("dit-denoise", "wait_dit_queue")
            encoded = self._dit_queue.get()
            if encoded is None:
                self._decode_queue.put(None)
                return
            try:
                self._set_debug_state("dit-denoise", "denoise", encoded.job.chunk_idx)
                frozen_anchor_id = self._update_static_anchor(encoded.job)
                stream_ctx = (
                    torch.cuda.stream(self._dit_stream)
                    if self._dit_stream is not None else nullcontext())
                with stream_ctx:
                    _consume_on_current_stream(encoded.ready_event, encoded.conditioning_latent)
                    if self.runtime.vae_encode_device != self.device:
                        encoded.conditioning_latent.record_stream(torch.cuda.current_stream(self.device))
                    with _timed_stage(encoded.job, "t_dit", self._dit_stream):
                        output_latent = self.backend.denoise_chunk(
                            encoded.conditioning_latent,
                            profile=encoded.job.profile,
                            chunk_idx=encoded.job.chunk_idx,
                            frozen_anchor_id=frozen_anchor_id,
                        )
                    ready = _record_ready_event()
                encoded.job.profile["t_decode_queued"] = time.perf_counter()
                self._decode_queue.put(_DenoisedChunk(
                    job=encoded.job, output_latent=output_latent, ready_event=ready))
                self._inc_debug_counter("denoised_chunks")
            except BaseException as exc:  # noqa: BLE001
                self._set_worker_error(exc)
                self._decode_queue.put(None)
                return

    def _decode_worker(self) -> None:
        assert self._decode_queue is not None
        assert self._postprocess_queue is not None
        while True:
            self._set_debug_state("vae-decode", "wait_decode_queue")
            denoised = self._decode_queue.get()
            if denoised is None:
                self._postprocess_queue.put(None)
                return
            try:
                job = denoised.job
                self._set_debug_state("vae-decode", "decode_pixels", job.chunk_idx)
                stream_ctx = (
                    torch.cuda.stream(self._decode_stream)
                    if self._decode_stream is not None else nullcontext())
                # Latents are [B, F, C, h, w]; split along the temporal axis.
                latent_frames = int(denoised.output_latent.shape[1])
                split = WAN_VAE_DECODE_SPLIT and latent_frames > 1
                if split:
                    job.decoded_segments_done = 0
                    job.packed_segments = []
                with stream_ctx:
                    _consume_on_current_stream(denoised.ready_event, denoised.output_latent)
                    for index in range(latent_frames if split else 1):
                        latent = (denoised.output_latent[:, index:index + 1]
                                  if split else denoised.output_latent)
                        stage_key = f"t_decode_seg{index + 1}" if split else "t_decode"
                        with _timed_stage(job, stage_key, self._decode_stream):
                            decoded_pixels = self.backend.decode_chunk(
                                latent,
                                profile=job.profile,
                                chunk_idx=job.chunk_idx,
                                # Only the clip's leading latent may drop frames.
                                first_chunk=job.chunk_idx == 0 and index == 0,
                            )
                        # Wan carries temporal state in the VAE feat cache, so there is
                        # no pseudo-encode stage; on_decoded is a documented no-op.
                        self.backend.on_decoded(
                            decoded_pixels,
                            profile=job.profile,
                            chunk_idx=job.chunk_idx,
                        )
                        ready = _record_ready_event()
                        queued_key = (f"t_pack_seg{index + 1}_queued" if split
                                      else "t_pack_queued")
                        job.profile[queued_key] = time.perf_counter()
                        is_last = index == (latent_frames if split else 1) - 1
                        self._postprocess_queue.put(_DecodedPixelsChunk(
                            job=job, decoded_pixels=decoded_pixels, ready_event=ready,
                            index=index, is_last=is_last, segmented=split))
                        self._inc_debug_counter("decoded_pixel_chunks")
            except BaseException as exc:  # noqa: BLE001
                self._set_worker_error(exc)
                self._postprocess_queue.put(None)
                return

    def _postprocess_worker(self) -> None:
        assert self._postprocess_queue is not None
        assert self._result_queue is not None
        while True:
            self._set_debug_state("postprocess", "wait_postprocess_queue")
            decoded = self._postprocess_queue.get()
            if decoded is None:
                return
            try:
                self._set_debug_state("postprocess", "pack_frames", decoded.job.chunk_idx)
                stream_ctx = (
                    torch.cuda.stream(self._post_stream)
                    if self._post_stream is not None else nullcontext())
                with stream_ctx:
                    _consume_on_current_stream(decoded.ready_event, decoded.decoded_pixels)
                    if decoded.ready_event is not None:
                        # A stream wait alone does not exclude decode from CPU pack timing.
                        decoded.ready_event.synchronize()
                    pack_key = (f"t_pack_seg{decoded.index + 1}" if decoded.segmented
                                else "t_pack")
                    with _timed_stage(decoded.job, pack_key):
                        packed = self._pack_decoded_pixels(
                            decoded.decoded_pixels,
                            profile=decoded.job.profile,
                            chunk_idx=decoded.job.chunk_idx,
                        )
                if decoded.segmented:
                    # Each decoded half is packed and sent on its own as soon as
                    # it is ready; the last half finishes the chunk's timings.
                    frame_offset = sum(len(part) for part in decoded.job.packed_segments)
                    decoded.job.packed_segments.append(packed)
                    decoded.job.decoded_segments_done += 1
                    source_metas = self._align_source_metas(
                        decoded.job.source_metas[frame_offset:], len(packed))
                    valid_count = decoded.job.valid_count
                    if valid_count is not None:
                        valid_count = max(
                            0, min(len(packed), valid_count - frame_offset))
                    last = decoded.is_last
                    if last:
                        decoded.job.packed_segments = None
                else:
                    source_metas = self._align_source_metas(
                        decoded.job.source_metas, len(packed))
                    valid_count = decoded.job.valid_count
                    last = True
                packed_at = time.perf_counter()
                self.last_chunk_profile = decoded.job.profile
                # Decode-split results are one send per latent segment; label the
                # half so the browser can keep a presentation sample per send.
                part = 1 if not decoded.segmented else min(decoded.index + 1, 2)
                if not last:
                    # The timeline aggregates only exist once the final half is
                    # packed. Mark this early copy partial so the browser can
                    # associate frames with the chunk (and anchor its first
                    # presentation) without ingesting an incomplete timeline.
                    profile = {key: value for key, value in decoded.job.profile.items()
                               if key != "timeline"}
                    timeline = decoded.job.profile.get("timeline")
                    if timeline is not None:
                        profile["timeline"] = {**timeline, "partial": True, "part": part,
                                               "stages": list(timeline["stages"])}
                    self._result_queue.put(StreamingChunkResult(
                        jpegs=packed,
                        profile=profile,
                        source_metas=source_metas,
                        elapsed=packed_at - decoded.job.total_started,
                        valid_count=valid_count,
                        final=False,
                    ))
                    self._inc_debug_counter("postprocessed_chunks")
                    continue
                decoded.job.profile["t_packed_wall_ms"] = time.time() * 1000.0
                _resolve_cuda_timings(decoded.job)
                decoded.job.profile["t_packed"] = packed_at
                if "timeline" in decoded.job.profile:
                    decoded.job.profile["timeline"]["part"] = part
                    decoded.job.profile["timeline"]["packed_wall_ms"] = (
                        self._timeline_wall_offset_ms + packed_at * 1000.0)
                elapsed = packed_at - decoded.job.total_started
                # The residual includes queueing, stream readiness and host scheduling, not just queue residence.
                decoded.job.profile["t_pipeline_wait"] = max(
                    0.0, elapsed - sum(decoded.job.profile[key] for key, _ in _TIMING_STAGES))
                self._report_chunk_timing(decoded.job.profile, elapsed)
                self._result_queue.put(StreamingChunkResult(
                    jpegs=packed,
                    profile=decoded.job.profile,
                    source_metas=source_metas,
                    elapsed=elapsed,
                    valid_count=valid_count,
                ))
                self._inc_debug_counter("postprocessed_chunks")
            except BaseException as exc:  # noqa: BLE001
                self._set_worker_error(exc)
                return

    @staticmethod
    def _align_source_metas(
        source_metas: list[dict[str, Any]],
        n_out: int,
    ) -> list[dict[str, Any]]:
        # Decoded pixel count can differ from input frame count (VAE temporal
        # compression); align by trimming or repeating the last meta.
        if n_out == len(source_metas):
            return source_metas
        if n_out < len(source_metas):
            return source_metas[:n_out]
        if not source_metas:
            return [{} for _ in range(n_out)]
        return source_metas + [source_metas[-1]] * (n_out - len(source_metas))

    @torch.no_grad()
    def _pack_decoded_pixels(
        self,
        decoded_pixels: torch.Tensor,
        *,
        profile: dict[str, Any] | None = None,
        chunk_idx: int,
    ) -> list[bytes]:
        # decoded_pixels: [B, C, F, H, W] in [-1, 1]; take batch 0 -> [F, H, W, C] u8.
        post_device = self.postprocess_device
        chunk_decoded = decoded_pixels.to(device=post_device, dtype=torch.float32)
        frames_u8 = (
            (chunk_decoded / 2 + 0.5)
            .clamp(0, 1)
            .mul_(255.0)
            .round_()
            .clamp_(0, 255)
            .to(torch.uint8)[0]
            .permute(1, 2, 3, 0)
            .contiguous()
        )
        # Read quality / lossless live from the runtime (serve mutates them per
        # session), matching the v2v packing path; output_codec is fixed for
        # the session's lifetime so it stays on settings.
        lossless_output = bool(getattr(self.runtime, "lossless_output", self.settings.lossless_output))
        if lossless_output or self.settings.output_codec == "h264":
            return list(frames_u8.cpu().numpy())

        runtime_quality = getattr(self.runtime, "output_quality", self.settings.output_quality)
        quality = max(1, min(100, int(runtime_quality)))
        global _NVJPEG_OK
        if _NVJPEG_OK and _tv_encode_jpeg is not None and frames_u8.device.type == "cuda":
            try:
                chw = frames_u8.permute(0, 3, 1, 2).contiguous()
                torch.cuda.current_stream(chw.device).synchronize()
                encoded = _tv_encode_jpeg(list(chw.unbind(0)), quality=quality)
                torch.cuda.synchronize(chw.device)
                return [bytes(entry.cpu().numpy()) for entry in encoded]
            except Exception as exc:  # noqa: BLE001
                _NVJPEG_OK = False
                print(f"#####[WAN-STREAM] nvJPEG encode failed, falling back to cv2: {exc!r}",
                      flush=True)

        import cv2

        arr = frames_u8.cpu().numpy()
        enc_params = [int(cv2.IMWRITE_JPEG_QUALITY), quality]
        jpegs: list[bytes] = []
        for frame_index in range(arr.shape[0]):
            bgr = cv2.cvtColor(arr[frame_index], cv2.COLOR_RGB2BGR)
            ok, buf = cv2.imencode(".jpg", bgr, enc_params)
            if not ok:
                raise RuntimeError(
                    f"cv2.imencode failed for frame {frame_index} of chunk {chunk_idx}")
            jpegs.append(buf.tobytes())
        return jpegs
