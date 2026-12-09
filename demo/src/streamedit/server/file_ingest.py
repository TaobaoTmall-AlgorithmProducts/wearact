"""Server-side ingest of uploaded MP4 files: upload storage, probing and decoding."""

from __future__ import annotations

import asyncio
import hmac
import math
import os
import queue
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Iterator

import numpy as np
from PIL import Image

FPS_MATCH_TOLERANCE = 0.005
MAX_PLAN_FRAMES = 1_000_000
PREFETCH_FRAMES = 8
# A 4K cover-resize takes ~40 ms, so a single thread caps 4K ingest near 13 fps.
PREPROCESS_WORKERS = 4
# Frames in flight per worker. Must exceed a decord batch (8) so decoding keeps
# running while the previous batch resizes: 4x4 -> ~32 fps on 4K, 4x2 -> ~23 fps.
PREPROCESS_WINDOW_PER_WORKER = 4
# Mirrors CaptureGeometry.buckets in web/js/capture-geometry.js: keys are H/W
# ratios, sizes are (H, W), in the same order so ties resolve identically.
UPLOAD_BUCKETS = {
    "720": {"1.818": (1280, 704), "1.346": (1120, 832), "1.0": (960, 960),
            "0.743": (832, 1120), "0.55": (704, 1280)},
    "480": {"1.733": (832, 480), "1.353": (736, 544), "1.0": (640, 640),
            "0.739": (544, 736), "0.577": (480, 832)},
}
SCALE_CRF = 10
# The browser only paints the preview copy beside the output, so it trades quality for download size.
PREVIEW_CRF = 26
_FILE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_WRITE_BUFFER_BYTES = 4 * 1024 * 1024


class ProbeError(ValueError):
    pass


class UploadError(Exception):
    def __init__(self, message: str, status: int, received: int | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.received = received


def _round_half_up(value: float) -> int:
    # Matches JavaScript Math.round so both sampling plans pick identical targets.
    return math.floor(value + 0.5)


def sampling_plan(timestamps_us: list[int], duration_s: float, fps: float,
                  timeline: list[dict[str, Any]] | None = None) -> list[int]:
    """Port of file-decoder.js samplingPlan: nearest-PTS sample per target frame.

    Returns indexes into ``timestamps_us`` (-1 = black frame); ties go to the
    earlier sample.
    """
    ordered = sorted((int(ts), index) for index, ts in enumerate(timestamps_us))
    if not ordered:
        raise ProbeError("MP4 has no video samples")
    for previous, current in zip(ordered, ordered[1:]):
        if previous[0] == current[0]:
            raise ProbeError("Duplicate MP4 video presentation timestamps")
    raw_total = duration_s * fps
    if not math.isfinite(raw_total) or math.ceil(raw_total) > MAX_PLAN_FRAMES:
        raise ProbeError("MP4 sampling plan exceeds the frame limit")
    total = max(1, math.ceil(raw_total))
    if timeline is None:
        timeline = [{"start": 0, "end": _round_half_up(duration_s * 1_000_000), "mediaStart": 0}]
    keys = [ts for ts, _ in ordered]
    half_frame = 500_000 / fps
    targets: list[int] = []
    segment = 0
    previous_ts = -math.inf
    for i in range(total):
        time_us = _round_half_up(i * 1_000_000 / fps)
        while segment + 1 < len(timeline) and time_us >= timeline[segment]["end"]:
            segment += 1
        edit = timeline[segment]
        if edit["mediaStart"] is None:
            targets.append(-1)
            continue
        timestamp = edit["mediaStart"] + time_us - edit["start"]
        if timestamp < previous_ts:
            raise ProbeError("MP4 edits require backward decoding")
        previous_ts = timestamp
        left = _bisect_right(keys, timestamp)
        before = ordered[left - 1] if left > 0 else None
        media_end = edit["mediaStart"] + edit["end"] - edit["start"]
        after = ordered[left] if left < len(ordered) and ordered[left][0] < media_end else None
        if before is None:
            targets.append(after[1] if after and after[0] - timestamp < half_frame else -1)
        elif after and after[0] - timestamp < timestamp - before[0]:
            targets.append(after[1])
        else:
            targets.append(before[1])
    return targets


def _bisect_right(keys: list[int], value: float) -> int:
    left, right = 0, len(keys)
    while left < right:
        mid = (left + right) // 2
        if keys[mid] <= value:
            left = mid + 1
        else:
            right = mid
    return left


def fps_matches(source_fps: float, target_fps: float) -> bool:
    return source_fps > 0 and abs(source_fps - target_fps) <= FPS_MATCH_TOLERANCE * target_fps


def _normalize_rotation(degrees: float) -> int:
    rotation = int(round(degrees)) % 360
    if rotation not in (0, 90, 180, 270):
        raise ProbeError(f"unsupported rotation {degrees!r}")
    return rotation


def probe_video(path: str | Path) -> dict[str, Any]:
    """Read stream metadata and decode the first frame to prove the file is usable.

    ``rotation`` is counterclockwise degrees (FFmpeg display-matrix convention).
    """
    import av

    try:
        container = av.open(str(path))
    except Exception as exc:
        raise ProbeError(f"cannot open video: {exc}") from exc
    try:
        if not container.streams.video:
            raise ProbeError("file has no video stream")
        stream = container.streams.video[0]
        codec = stream.codec_context.name
        rate = stream.average_rate or stream.guessed_rate or stream.base_rate
        fps = float(rate) if rate else 0.0
        if stream.duration is not None and stream.time_base is not None:
            duration = float(stream.duration * stream.time_base)
        elif container.duration is not None:
            duration = container.duration / 1_000_000
        else:
            duration = 0.0
        frames = int(stream.frames or 0)
        try:
            first = next(container.decode(stream))
        except Exception as exc:
            raise ProbeError(f"cannot decode video: {exc}") from exc
        rotation = _normalize_rotation(float(getattr(first, "rotation", 0) or 0))
        coded_width, coded_height = int(first.width), int(first.height)
    finally:
        container.close()
    if frames <= 0:
        frames = count_frames(path)
    if fps <= 0 and duration > 0:
        fps = frames / duration
    if duration <= 0 and fps > 0:
        duration = frames / fps
    if frames <= 0 or fps <= 0 or duration <= 0:
        raise ProbeError("cannot read video frame count, fps or duration")
    sideways = rotation in (90, 270)
    return {
        "codec": codec,
        "coded_width": coded_width,
        "coded_height": coded_height,
        "width": coded_height if sideways else coded_width,
        "height": coded_width if sideways else coded_height,
        "fps": fps,
        "frame_count": frames,
        "duration_s": duration,
        "rotation": rotation,
    }


def count_frames(path: str | Path) -> int:
    import av

    with av.open(str(path)) as container:
        stream = container.streams.video[0]
        return sum(1 for packet in container.demux(stream) if packet.size)


def upload_target_size(width: int, height: int, default_width: int | None,
                       default_height: int | None) -> tuple[int, int]:
    """(width, height) the browser picks for an uploaded video (CaptureGeometry.videoSize)."""
    if not (width > 0 and height > 0):
        raise ProbeError("video dimensions are not available")
    preset = "720" if max(default_width or 840, default_height or 480) >= 960 else "480"
    table = UPLOAD_BUCKETS[preset]
    ratio = height / width
    key = min(table, key=lambda k: abs(float(k) - ratio))
    bucket_height, bucket_width = table[key]
    return bucket_width, bucket_height


def scale_video(src: str | Path, dst: str | Path, size: tuple[int, int],
                preview_dst: str | Path | None = None) -> None:
    """Cover-scale and center-crop the first video stream to ``size``, keeping every frame and PTS.

    FFmpeg autorotates, so ``size`` is the display size and the output carries no rotation.
    ``preview_dst`` gets a smaller-bitrate copy of the same frames from the same decode.
    """
    import imageio_ffmpeg

    width, height = size
    # swscale bilinear widens its triangle filter when downscaling, like the
    # antialiased PIL bilinear resize in crop_and_resize.
    chain = (f"[0:v:0]scale={width}:{height}:force_original_aspect_ratio=increase"
             f":flags=bilinear+accurate_rnd,crop={width}:{height},setsar=1")
    outputs = [("[main]", dst, SCALE_CRF)]
    if preview_dst is not None:
        chain += ",split=2[main][preview]"
        outputs.append(("[preview]", preview_dst, PREVIEW_CRF))
    else:
        chain += "[main]"
    command = [imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
               "-i", str(src), "-filter_complex", chain]
    for label, path, crf in outputs:
        command += ["-map", label, "-fps_mode", "passthrough",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
                    "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)]
    result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if result.returncode:
        raise RuntimeError("ffmpeg scale failed: " + result.stderr.decode("utf-8", "replace")[-1200:])


def _check_scaled(scaled_probe: dict[str, Any], probe: dict[str, Any], size: tuple[int, int]) -> None:
    if (scaled_probe["width"], scaled_probe["height"]) != tuple(size):
        raise ProbeError(f"scaled video is {scaled_probe['width']}x{scaled_probe['height']}, "
                         f"expected {size[0]}x{size[1]}")
    if scaled_probe["frame_count"] != probe["frame_count"]:
        raise ProbeError(f"scaling changed frame count {probe['frame_count']} -> "
                         f"{scaled_probe['frame_count']}")


def scale_upload(path: str | Path, probe: dict[str, Any], size: tuple[int, int],
                 preview_path: str | Path | None = None) -> dict[str, Any] | None:
    """Replace an upload with its re-encode at ``size``; returns the new probe, or None if already that size.

    ``preview_path`` also receives a low-bitrate copy with identical frames and PTS.
    On failure the original file is left in place and no preview is written.
    """
    if (int(probe["width"]), int(probe["height"])) == tuple(size):
        return None
    path = Path(path)
    scaled = path.with_name(path.stem + ".scaled.mp4")
    preview = Path(preview_path) if preview_path is not None else None
    try:
        scale_video(path, scaled, size, preview)
        scaled_probe = probe_video(scaled)
        _check_scaled(scaled_probe, probe, size)
        if preview is not None:
            _check_scaled(probe_video(preview), probe, size)
        os.replace(scaled, path)
    except BaseException:
        if preview is not None:
            preview.unlink(missing_ok=True)
        raise
    finally:
        scaled.unlink(missing_ok=True)
    return scaled_probe


def presentation_timestamps_us(path: str | Path) -> list[int]:
    """Packet PTS in presentation order, in microseconds relative to the first frame."""
    import av

    with av.open(str(path)) as container:
        stream = container.streams.video[0]
        base = stream.time_base
        pts = sorted(packet.pts for packet in container.demux(stream)
                     if packet.size and packet.pts is not None)
    if not pts:
        raise ProbeError("MP4 has no video samples")
    start = pts[0]
    return [_round_half_up(float((value - start) * base) * 1_000_000) for value in pts]


def frame_plan(path: str | Path, probe: dict[str, Any], target_fps: float) -> list[int]:
    """Presentation-order frame indexes to feed; -1 is a black frame."""
    if fps_matches(float(probe["fps"]), target_fps):
        # Same frame selection as offline inference: every decoded frame in order.
        return list(range(int(probe["frame_count"])))
    return sampling_plan(presentation_timestamps_us(path), float(probe["duration_s"]), target_fps)


def _decord_frames(path: str, threads: int, stop: threading.Event, batch: int = 8) -> Iterator[np.ndarray]:
    from decord import VideoReader, cpu

    reader = VideoReader(path, ctx=cpu(0), num_threads=threads)
    total = len(reader)
    for start in range(0, total, batch):
        if stop.is_set():
            return
        yield from reader.get_batch(list(range(start, min(start + batch, total)))).asnumpy()


def _pyav_frames(path: str, threads: int, stop: threading.Event) -> Iterator[np.ndarray]:
    import av

    with av.open(path) as container:
        stream = container.streams.video[0]
        stream.thread_type = "AUTO"
        stream.codec_context.thread_count = max(0, threads)
        for frame in container.decode(stream):
            if stop.is_set():
                return
            yield frame.to_ndarray(format="rgb24")


def iter_source_frames(path: str | Path, rotation: int, threads: int,
                       stop: threading.Event) -> Iterator[np.ndarray]:
    """Raw RGB frames in presentation order, display-rotated."""
    path = str(path)
    if rotation == 0:
        # decord matches offline inference bit for bit, but corrupts rotated streams.
        try:
            import decord  # noqa: F401
        except ImportError:
            yield from _pyav_frames(path, threads, stop)
            return
        yield from _decord_frames(path, threads, stop)
        return
    k = rotation // 90
    for frame in _pyav_frames(path, threads, stop):
        yield np.ascontiguousarray(np.rot90(frame, k))


def select_frames(frames: Iterator[np.ndarray], targets: list[int],
                  black_shape: tuple[int, int, int], *, allow_short: bool = False) -> Iterator[np.ndarray]:
    """Map a presentation-order frame stream onto non-decreasing target indexes.

    ``allow_short`` ends the stream quietly when the container holds fewer
    frames than its header claimed.
    """
    index = -1
    current: np.ndarray | None = None
    black: np.ndarray | None = None
    for target in targets:
        if target < 0:
            if black is None:
                black = np.zeros(black_shape, dtype=np.uint8)
            yield black
            continue
        if target < index:
            raise ProbeError("frame plan requires backward decoding")
        while index < target:
            try:
                current = next(frames)
            except StopIteration:
                if allow_short:
                    return
                raise ProbeError(f"video ended before frame {target}") from None
            index += 1
        assert current is not None
        yield current


_EOF = object()


class FileFrameSource:
    """Decode thread feeding a bounded queue of (seq, PIL RGB frame).

    RGB conversion and the ``preprocess`` given to :meth:`start` run on a
    worker pool overlapping decode (PIL releases the GIL while resizing);
    frames are still emitted strictly in order.
    """

    def __init__(self, path: str | Path, probe: dict[str, Any], target_fps: float,
                 *, threads: int = 4, prefetch: int = PREFETCH_FRAMES,
                 preprocess_workers: int = PREPROCESS_WORKERS,
                 frames_factory: Callable[[threading.Event], Iterator[np.ndarray]] | None = None) -> None:
        self.path = str(path)
        self.probe = probe
        self.fps = float(target_fps)
        self.index_mode = fps_matches(float(probe["fps"]), self.fps)
        self.targets = frame_plan(self.path, probe, self.fps)
        self.total = len(self.targets)
        self._threads = int(threads)
        self._workers = max(1, int(preprocess_workers))
        self._window = PREPROCESS_WINDOW_PER_WORKER * self._workers
        self._queue: queue.Queue[Any] = queue.Queue(maxsize=max(1, prefetch))
        self._stop = threading.Event()
        self._factory = frames_factory or (
            lambda stop: iter_source_frames(self.path, int(probe["rotation"]), self._threads, stop))
        self._thread = threading.Thread(target=self._run, name="file-ingest-decode", daemon=True)
        self._preprocess: Callable[[Image.Image], Image.Image] | None = None
        self.decoded = 0

    def start(self, preprocess: Callable[[Image.Image], Image.Image] | None = None) -> None:
        self._preprocess = preprocess
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        while True:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                break

    def join(self, timeout: float | None = None) -> None:
        self._thread.join(timeout)

    def _put(self, item: Any) -> bool:
        while not self._stop.is_set():
            try:
                self._queue.put(item, timeout=0.2)
                return True
            except queue.Full:
                continue
        return False

    def _prepare(self, array: np.ndarray) -> Image.Image:
        frame = Image.fromarray(array).convert("RGB")
        return self._preprocess(frame) if self._preprocess is not None else frame

    def _run(self) -> None:
        pool = ThreadPoolExecutor(self._workers, thread_name_prefix="file-ingest-prep")
        pending: deque[Future[Image.Image]] = deque()
        seq = 0

        def emit_oldest() -> bool:
            nonlocal seq
            frame = pending.popleft().result()
            seq += 1
            if not self._put((seq, frame)):
                return False
            self.decoded = seq
            return True

        try:
            shape = (int(self.probe["height"]), int(self.probe["width"]), 3)
            frames = iter(select_frames(self._factory(self._stop), self.targets, shape,
                                        allow_short=self.index_mode))
            decode_error: BaseException | None = None
            while not self._stop.is_set():
                try:
                    array = next(frames)
                except StopIteration:
                    break
                except Exception as exc:  # frames decoded before the failure still go out
                    decode_error = exc
                    break
                pending.append(pool.submit(self._prepare, array))
                if len(pending) >= self._window and not emit_oldest():
                    return
            while pending:
                if self._stop.is_set() or not emit_oldest():
                    return
            if not self._stop.is_set():
                self._put(decode_error if decode_error is not None else _EOF)
        except BaseException as exc:
            self._put(exc)
        finally:
            pool.shutdown(wait=False, cancel_futures=True)

    def get(self, timeout: float) -> tuple[int, Image.Image] | None | object:
        """Next (seq, frame); ``None`` on timeout; ``FileFrameSource.EOF`` at the end."""
        try:
            item = self._queue.get(timeout=timeout)
        except queue.Empty:
            return None
        if isinstance(item, BaseException):
            raise item
        return item

    EOF = _EOF


@dataclass
class UploadEntry:
    file_id: str
    token: str
    path: Path
    expected: int
    updated_at: float
    size: int = 0
    probe: dict[str, Any] = field(default_factory=dict)
    writing: bool = False
    # Every byte arrived; no more parts are accepted.
    complete: bool = False
    # Probed and scaled; only now may a session claim it.
    ready: bool = False
    claimed: bool = False
    preview_path: Path | None = None

    def unlink(self) -> None:
        self.path.unlink(missing_ok=True)
        if self.preview_path is not None:
            self.preview_path.unlink(missing_ok=True)


class UploadStore:
    """Temporary MP4 uploads addressed only by server-issued id + token.

    Files arrive as sequential parts (``begin`` / ``append`` / ``finish``) so
    no single request has to carry the whole file through the front proxy.
    """

    def __init__(self, root: str | Path | None, *, max_bytes: int, capacity_bytes: int,
                 ttl_s: float) -> None:
        if root is None:
            self.root = Path(tempfile.mkdtemp(prefix="streamedit-upload-"))
            self._owns_root = True
        else:
            self.root = Path(root)
            self.root.mkdir(parents=True, exist_ok=True)
            self._owns_root = False
        self.max_bytes = int(max_bytes)
        self.capacity_bytes = int(capacity_bytes)
        self.ttl_s = float(ttl_s)
        self._entries: dict[str, UploadEntry] = {}
        self._lock = threading.Lock()

    def _used_bytes(self) -> int:
        return sum(max(entry.size, entry.expected) for entry in self._entries.values())

    def _lookup(self, file_id: Any, token: Any) -> UploadEntry:
        if not isinstance(file_id, str) or not _FILE_ID_RE.match(file_id) or not isinstance(token, str):
            raise PermissionError("invalid file_id or token")
        entry = self._entries.get(file_id)
        if entry is None or not hmac.compare_digest(entry.token, token):
            raise PermissionError("unknown file_id or token")
        return entry

    def begin(self, size: Any) -> UploadEntry:
        """Reserve room for a ``size``-byte upload and return its empty entry."""
        self.sweep()
        if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
            raise UploadError("upload size must be a positive integer", 400)
        if size > self.max_bytes:
            raise UploadError(f"upload exceeds {self.max_bytes} bytes", 413)
        file_id = secrets.token_hex(16)
        entry = UploadEntry(file_id=file_id, token=secrets.token_urlsafe(24),
                            path=self.root / f"{file_id}.mp4", expected=size,
                            updated_at=time.monotonic())
        with self._lock:
            if self._used_bytes() + size > self.capacity_bytes:
                raise UploadError("upload storage is full; retry later", 507)
            entry.path.touch(exist_ok=False)
            self._entries[file_id] = entry
        return entry

    async def append(self, file_id: Any, token: Any, offset: int, chunks: AsyncIterator[bytes]) -> int:
        """Write the part starting at ``offset``; returns the bytes received so far.

        A part that fails midway is dropped whole, so the client resends it from
        the same offset. A 409 carries ``received`` so a client whose response
        was lost can tell that its part already landed.
        """
        with self._lock:
            entry = self._lookup(file_id, token)
            if entry.complete:
                raise UploadError("upload is already complete", 409, entry.size)
            if entry.writing:
                raise UploadError("another part is still being written", 409, entry.size)
            if offset != entry.size:
                raise UploadError(f"part must start at byte {entry.size}", 409, entry.size)
            entry.writing = True
        written = 0
        try:
            with open(entry.path, "r+b") as handle:
                handle.seek(offset)
                buffer = bytearray()
                async for chunk in chunks:
                    written += len(chunk)
                    if offset + written > entry.expected:
                        raise UploadError(f"upload exceeds its declared {entry.expected} bytes", 413, offset)
                    buffer.extend(chunk)
                    if len(buffer) >= _WRITE_BUFFER_BYTES:
                        await asyncio.to_thread(handle.write, bytes(buffer))
                        buffer.clear()
                if buffer:
                    await asyncio.to_thread(handle.write, bytes(buffer))
            if written == 0:
                raise UploadError("empty upload part", 400, offset)
        except BaseException:
            try:
                os.truncate(entry.path, offset)
            except OSError:
                pass
            with self._lock:
                entry.writing = False
                entry.updated_at = time.monotonic()
            raise
        with self._lock:
            entry.size = offset + written
            entry.writing = False
            entry.updated_at = time.monotonic()
            return entry.size

    def finish(self, file_id: Any, token: Any) -> UploadEntry:
        """Close a fully received upload to further parts; the caller probes it, then sets ``ready``."""
        with self._lock:
            entry = self._lookup(file_id, token)
            if entry.complete:
                raise UploadError("upload is already complete", 409, entry.size)
            if entry.writing or entry.size != entry.expected:
                raise UploadError(f"upload has {entry.size} of {entry.expected} bytes", 409, entry.size)
            entry.complete = True
            entry.updated_at = time.monotonic()
            return entry

    def mark_ready(self, entry: UploadEntry) -> bool:
        """Open a finished upload to claims; False (and files removed) if it was cancelled meanwhile."""
        with self._lock:
            alive = self._entries.get(entry.file_id) is entry
            if alive:
                entry.ready = True
                entry.updated_at = time.monotonic()
        if not alive:
            entry.unlink()
        return alive

    def claim(self, file_id: Any, token: Any) -> UploadEntry:
        """Hand an upload to exactly one session; raises PermissionError otherwise."""
        self.sweep()
        with self._lock:
            entry = self._lookup(file_id, token)
            if not entry.ready:
                raise PermissionError("upload is not ready")
            if entry.claimed:
                raise PermissionError("file_id is already in use")
            entry.claimed = True
            return entry

    def preview(self, file_id: Any, token: Any) -> Path:
        """Path of an upload's preview copy; raises PermissionError for a bad id/token or no preview."""
        with self._lock:
            entry = self._lookup(file_id, token)
            if not entry.ready or entry.preview_path is None:
                raise PermissionError("upload has no preview")
            return entry.preview_path

    def cancel(self, file_id: Any, token: Any) -> None:
        """Client-side abandon of an upload no session has claimed."""
        with self._lock:
            entry = self._lookup(file_id, token)
            if entry.claimed:
                raise PermissionError("file_id is already in use")
            self._entries.pop(file_id, None)
        entry.unlink()

    def discard(self, file_id: str) -> None:
        with self._lock:
            entry = self._entries.pop(file_id, None)
        if entry is not None:
            entry.unlink()

    def sweep(self) -> None:
        now = time.monotonic()
        with self._lock:
            expired = [entry for entry in self._entries.values()
                       if not entry.claimed and not entry.writing and now - entry.updated_at >= self.ttl_s]
            for entry in expired:
                self._entries.pop(entry.file_id, None)
        for entry in expired:
            entry.unlink()

    def close(self) -> None:
        with self._lock:
            entries = list(self._entries.values())
            self._entries.clear()
        for entry in entries:
            entry.unlink()
        if self._owns_root:
            shutil.rmtree(self.root, ignore_errors=True)
