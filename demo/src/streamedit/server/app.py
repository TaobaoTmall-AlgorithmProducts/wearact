from __future__ import annotations
import uuid
from streamedit.services.camera_session import combine_camera_recordings
from streamedit.services.comparison_download import build_comparison, build_output, build_assets
from streamedit.services.live_exports import LiveVideoExports

import argparse
import asyncio
import base64
import io
import json
import math
import os
import queue
import sys
import threading
import time
from contextlib import asynccontextmanager
from fractions import Fraction
from pathlib import Path
from typing import Any

_SRC_ROOT = Path(__file__).resolve().parents[2]
PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(_SRC_ROOT) not in sys.path:
    sys.path.insert(0, str(_SRC_ROOT))

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from starlette.requests import ClientDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from PIL import Image
import uvicorn

from streamedit import env
from streamedit.server.file_ingest import (
    FileFrameSource, ProbeError, UploadError, UploadStore, probe_video, scale_upload, upload_target_size)
from streamedit.services.prompt_enhancer import DEFAULT_MODEL as DEFAULT_PE_MODEL
from streamedit.runtime.settings import StreamingSettings
from streamedit.services.output_delivery import output_packets

FACE_DETECTOR_DOWNSAMPLE = 1.5


class SessionGate:
    def __init__(self) -> None:
        self._order: list[int] = []
        self._events: dict[int, asyncio.Event] = {}
        self._next = 0

    def enqueue(self) -> int:
        self._next += 1
        ticket = self._next
        self._order.append(ticket)
        self._events[ticket] = asyncio.Event()
        return ticket

    def position(self, ticket: int) -> int:
        return self._order.index(ticket) if ticket in self._order else -1

    def is_holder(self, ticket: int) -> bool:
        return bool(self._order) and self._order[0] == ticket

    async def wait(self, ticket: int) -> None:
        ev = self._events.get(ticket)
        if ev is None:
            return
        await ev.wait()
        ev.clear()

    def release(self, ticket: int) -> None:
        self._events.pop(ticket, None)
        if ticket in self._order:
            self._order.remove(ticket)
        for ev in self._events.values():
            ev.set()


WS_SEND_TIMEOUT_S = 10.0

# Reference templates are grouped by garment type (up/coat/pant/skirt/dress/other)
# to mirror the demo's cloth categories. Resolve them independently of the
# process working directory so any launcher can start the server.
REF_IMAGE_DIR = PACKAGE_ROOT / "assets" / "garment_reference"
REF_IMAGE_FILES = {
    "hat": "other/hat.png",
    "scarf": "other/scarf.png",
    "pink_tee": "other/pink_tee.png",
    "orange_glasses": "other/orange_glasses.png",
    "nailong": "other/nailong.png",
    "up": "up/up.jpg",
    "shirt": "other/shirt.jpg",
    "coat": "other/coat.jpg",
    "dress": "other/dress.jpg",
    "pant": "other/pant.jpg",
    "skirt": "other/skirt.jpg",
    "rugby_polo": "up/rugby_polo.png",
    "up1": "up/up1.png",
    "coat1": "other/coat1.png",
    "coat2": "coat/coat2.png",
}
_IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
ALL_REF_IMAGE_FILES = {
    path.stem: path.relative_to(REF_IMAGE_DIR).as_posix()
    for path in sorted(REF_IMAGE_DIR.rglob("*"))
    if path.is_file() and path.suffix.lower() in _IMAGE_SUFFIXES
}
ALL_REF_IMAGE_FILES.update(REF_IMAGE_FILES)
# Written offline by streamedit.services.recaption_ref_templates.
REF_CAPTIONS_PATH = REF_IMAGE_DIR / "captions.json"
REF_CAPTION_FIELDS = ("cn_short", "en_short")


def _load_ref_captions() -> dict[str, dict[str, str]]:
    try:
        data = json.loads(REF_CAPTIONS_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    return {
        ref: {field: entry[field] for field in REF_CAPTION_FIELDS
              if isinstance(entry.get(field), str) and entry[field].strip()}
        for ref, entry in data.get("captions", {}).items()
        if ref in ALL_REF_IMAGE_FILES
    }


def _load_ref_images() -> dict[str, str]:
    out: dict[str, str] = {}
    print(f"#####[STREAM] loading ref images from {REF_IMAGE_DIR} "
          f"(cwd={Path.cwd()}, {len(REF_IMAGE_FILES)} expected)")
    for name, fname in REF_IMAGE_FILES.items():
        path = REF_IMAGE_DIR / fname
        try:
            data = path.read_bytes()
        except OSError as exc:
            print(f"#####[STREAM] ref image {name!r} unavailable ({path}): {exc!r}")
            continue
        mime = "image/jpeg" if path.suffix.lower() in (".jpg", ".jpeg") else "image/png"
        out[name] = f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
        print(f"#####[STREAM] ref image {name!r} loaded from {path} ({len(data)} bytes)")
    print(f"#####[STREAM] ref images ready: {len(out)}/{len(REF_IMAGE_FILES)} "
          f"-> {sorted(out.keys())}")
    return out


_REF_IMAGES_CACHE: dict[str, str] | None = None

def _ref_images_cached() -> dict[str, str]:
    global _REF_IMAGES_CACHE
    if _REF_IMAGES_CACHE is None:
        _REF_IMAGES_CACHE = _load_ref_images()
    return _REF_IMAGES_CACHE


_WEB_DIR = PACKAGE_ROOT / "web"
_JS_DIR = _WEB_DIR / "js"
_CSS_DIR = _WEB_DIR / "css"
_INDEX_HTML_PATH = _WEB_DIR / "wan_simple.html"


def _stage_latency_payload(
    profile: dict[str, Any],
    source_metas: list[dict[str, Any]],
) -> dict[str, Any]:
    """Expose resolved stage durations, pipeline wait and transport timestamps."""

    def _span_ms(stage_key: str) -> float | None:
        # CUDA Event durations exclude upstream readiness waits, unlike host invocation spans.
        device_seconds = profile.get(stage_key)
        if device_seconds is not None:
            return max(0.0, float(device_seconds) * 1000.0)
        start = profile.get(f"{stage_key}_start")
        end = profile.get(f"{stage_key}_end")
        if start is None or end is None:
            return None
        return max(0.0, (float(end) - float(start)) * 1000.0)

    payload: dict[str, Any] = {
        "vae_encode_ms": _span_ms("t_encode"),
        "dit_ms": _span_ms("t_dit"),
        "vae_decode_ms": _span_ms("t_decode"),
        "pack_ms": _span_ms("t_pack"),
        "pipeline_wait_ms": (
            float(profile["t_pipeline_wait"]) * 1000.0
            if "t_pipeline_wait" in profile else None
        ),
        "submit_wall_ms": profile.get("t_submit_wall_ms"),
        "packed_wall_ms": profile.get("t_packed_wall_ms"),
        "chunk_idx": profile.get("chunk_idx"),
    }
    for field, key in (
        ("vae_encode_wait_ms", "q_wait_encode_s"),
        ("dit_wait_ms", "q_wait_dit_s"),
        ("vae_decode_wait_ms", "q_wait_decode_s"),
        ("pack_wait_ms", "q_wait_pack_s"),
    ):
        value = profile.get(key)
        payload[field] = max(0.0, float(value) * 1000.0) if value is not None else None
    recv_stamps = [
        float(meta["t_server_recv_ms"])
        for meta in source_metas
        if meta.get("t_server_recv_ms")
    ]
    if recv_stamps:
        payload["recv_wall_ms"] = min(recv_stamps)
        # Same clock as submit_wall_ms, so the browser subtracts the two directly
        # and gets an ingest span that carries no clock-skew error.
        payload["recv_last_wall_ms"] = max(recv_stamps)
    capture_stamps = [
        float(meta["t_capture_ms"])
        for meta in source_metas
        if meta.get("t_capture_ms")
    ]
    if capture_stamps:
        # A chunk cannot be submitted before its newest source frame exists, so
        # this separates the wait for the chunk to fill from the transport and
        # ingest that follow it. Same clock as the per-frame t_capture_ms echoed
        # back to the client; the padding frames repeat the last real frame and
        # leave the max unchanged.
        payload["capture_last_wall_ms"] = max(capture_stamps)
    return payload

def _decode_image(data: bytes) -> Image.Image:
    with Image.open(io.BytesIO(data)) as image:
        return image.convert("RGB")


_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _negotiate_input_codec(requested: Any, file_source: bool, uplink_codec: str, file_uplink_codec: str,
                           camera_uplink_codec: str = "lossy") -> str:
    # PNG is ~1.5 MB/frame, so each source must opt in explicitly.
    if requested == "png" and (file_uplink_codec if file_source else camera_uplink_codec) == "png":
        return "png"
    h264_allowed = uplink_codec == "auto" or (file_uplink_codec if file_source else camera_uplink_codec) == "h264-hq"
    return "h264" if requested == "h264" and h264_allowed else "mjpeg"


def _decode_ref_image(value: str | None) -> Image.Image | None:
    if not value:
        return None
    data = value.split(",", 1)[1] if value.startswith("data:") and "," in value else value
    return _decode_image(base64.b64decode(data))


def _snap_to_align(value: int, align: int) -> int:
    return max(align, (value + align // 2) // align * align)


class _H264Stream:
    def __init__(self, quality: int) -> None:
        self._lock = threading.Lock()
        self._enc = None
        self._size: tuple[int, int] | None = None
        self._crf = self.crf_for_quality(quality)
        self._want_crf = self._crf
        self._want_reset = False

    @staticmethod
    def crf_for_quality(quality: int) -> int:
        return max(15, min(30, round((35 - int(quality) / 4) / 5) * 5))

    def set_quality(self, quality: int) -> None:
        self._want_crf = self.crf_for_quality(quality)

    def reset(self) -> None:
        self._want_reset = True

    def encode(self, frames: list) -> list[tuple[bytes, bool]]:
        with self._lock:
            return self._encode_locked(frames)

    def _encode_locked(self, frames: list) -> list[tuple[bytes, bool]]:
        import av
        import cv2

        h, w = frames[0].shape[:2]
        want_crf = int(self._want_crf)
        if (
            self._enc is None
            or self._size != (w, h)
            or self._want_reset
            or want_crf != self._crf
        ):
            self._want_reset = False
            self._crf = want_crf
            self._enc = None
            enc = av.CodecContext.create("libx264", "w")
            enc.width = w
            enc.height = h
            enc.pix_fmt = "yuv420p"
            enc.options = {
                "preset": "veryfast",
                "tune": "zerolatency",
                "crf": str(self._crf),
                "g": "16",
                # cv2 RGB2YUV_I420 is BT.601 limited range; untagged streams get decoded as BT.709.
                "x264-params": "scenecut=0:repeat-headers=1:colormatrix=smpte170m",
            }
            enc.open()
            self._enc = enc
            self._size = (w, h)
        out: list[tuple[bytes, bool]] = []
        for rgb in frames:
            i420 = cv2.cvtColor(rgb, cv2.COLOR_RGB2YUV_I420)
            vframe = av.VideoFrame.from_ndarray(i420, format="yuv420p")
            for pkt in self._enc.encode(vframe):
                out.append((bytes(pkt), bool(pkt.is_keyframe)))
        return out


class _H264Ingest:
    def __init__(self) -> None:
        import av

        self._dec = av.CodecContext.create("h264", "r")

    def decode_one(self, au: bytes) -> Image.Image | None:
        import av

        try:
            frames = self._dec.decode(av.Packet(au))
        except av.error.InvalidDataError:
            return None
        if not frames:
            return None
        return Image.fromarray(frames[-1].to_ndarray(format="rgb24"), mode="RGB")

def _encode_rgb_jpegs(frames: list, quality: int) -> list[bytes]:
    """The recording path keeps RGB frames, but MJPEG clients still need previews."""
    packets = []
    for frame in frames:
        output = io.BytesIO()
        Image.fromarray(frame, mode="RGB").save(output, format="JPEG", quality=quality)
        packets.append(output.getvalue())
    return packets


_FACE_DETECTOR: dict[str, Any] = {}

def _get_face_detector(onnx_path: str, score_thresh: float):
    if not onnx_path:
        return None
    if onnx_path in _FACE_DETECTOR:
        return _FACE_DETECTOR[onnx_path] or None
    det = False
    try:
        if not os.path.exists(onnx_path):
            print(f"#####[FACE-GATE] YuNet weight not found: {onnx_path} -> gate DISABLED", flush=True)
        else:
            import cv2
            det = cv2.FaceDetectorYN.create(onnx_path, "", (320, 320), float(score_thresh), 0.3, 5000)
            print(f"#####[FACE-GATE] YuNet loaded: {onnx_path} (score>={score_thresh})", flush=True)
    except Exception as exc:
        print(f"#####[FACE-GATE] failed to load YuNet ({exc!r}) -> gate DISABLED", flush=True)
        det = False
    _FACE_DETECTOR[onnx_path] = det
    return det or None

def _check_face_gate(image: Image.Image, *, onnx_path: str,
                     score_thresh: float, min_below_ratio: float,
                     count_min_ratio: float = 0.45):
    det = _get_face_detector(onnx_path, score_thresh)
    if det is None:
        return (None, None, 0)
    import cv2
    import numpy as np
    rgb = np.asarray(image if image.mode == "RGB" else image.convert("RGB"))
    bgr = np.ascontiguousarray(rgb[:, :, ::-1])
    h, w = bgr.shape[:2]
    if FACE_DETECTOR_DOWNSAMPLE > 1.0:
        _s = 1.0 / FACE_DETECTOR_DOWNSAMPLE
        bgr = cv2.resize(bgr, (max(2, int(round(w * _s))), max(2, int(round(h * _s)))), interpolation=cv2.INTER_AREA)
        h, w = bgr.shape[:2]
    det.setScoreThreshold(float(score_thresh))
    det.setInputSize((w, h))
    _, faces = det.detect(bgr)
    frame_min = float(min(w, h))

    best = None
    best_area = -1.0
    conf_shorts = []
    if faces is not None:
        for f in faces:
            if float(f[-1]) < float(score_thresh):
                continue
            fw, fh = float(f[2]), float(f[3])
            conf_shorts.append(min(fw, fh))
            if fw * fh > best_area:
                best_area = fw * fh
                best = (float(f[0]), float(f[1]), fw, fh)
    if best is None:
        return ("no_face", None, 0)
    fx, fy, fw, fh = best

    _best_short = min(fw, fh)
    _count_thr = max(0.05 * frame_min, float(count_min_ratio) * _best_short)
    n_faces = sum(1 for s in conf_shorts if s >= _count_thr)
    cx = (fx + fw / 2.0) / float(w)
    cy = (fy + fh / 2.0) / float(h)
    room_below = 1.0 - (fy + fh) / float(h)
    if room_below < float(min_below_ratio):
        return ("too_close", None, n_faces)
    return (None, (cx, cy, min(fw, fh) / frame_min), n_faces)


def _detect_gate_faces(image: Image.Image, *, onnx_path: str, score_thresh: float):
    det = _get_face_detector(onnx_path, score_thresh)
    if det is None:
        return None, 0.0, 0.0
    import cv2
    import numpy as np
    rgb = np.asarray(image if image.mode == "RGB" else image.convert("RGB"))
    bgr = np.ascontiguousarray(rgb[:, :, ::-1])
    h, w = bgr.shape[:2]
    if FACE_DETECTOR_DOWNSAMPLE > 1.0:
        _s = 1.0 / FACE_DETECTOR_DOWNSAMPLE
        bgr = cv2.resize(bgr, (max(2, int(round(w * _s))), max(2, int(round(h * _s)))), interpolation=cv2.INTER_AREA)
        h, w = bgr.shape[:2]
    det.setScoreThreshold(float(score_thresh))
    det.setInputSize((w, h))
    _, faces = det.detect(bgr)
    out = []
    if faces is not None:
        for f in faces:
            out.append((float(f[0]), float(f[1]), float(f[2]), float(f[3])))
    return out, float(w), float(h)


def _face_present_from(faces, w, h, *, min_ratio: float = 0.0, edge_margin: float = 0.0) -> bool:
    if faces is None:
        return True
    _min_side = float(min_ratio) * float(min(w, h))
    _mx = float(edge_margin) * float(w)
    _my = float(edge_margin) * float(h)
    for fx, fy, fw, fh in faces:
        if _min_side > 0.0 and min(fw, fh) < _min_side:
            continue
        if edge_margin > 0.0 and (fx < _mx or fy < _my or fx + fw > w - _mx or fy + fh > h - _my):
            continue
        return True
    return False


def _count_faces_from(faces, w, h, *, count_min_ratio: float) -> int:
    if not faces:
        return 0
    frame_min = float(min(w, h))
    best = None
    best_area = -1.0
    shorts = []
    for fx, fy, fw, fh in faces:
        shorts.append(min(fw, fh))
        if fw * fh > best_area:
            best_area = fw * fh
            best = (fw, fh)
    thr = max(0.05 * frame_min, float(count_min_ratio) * min(best))
    return sum(1 for sh in shorts if sh >= thr)


_PERSON_NET: dict[str, Any] = {}

def _get_person_net(onnx_path: str):
    if not onnx_path:
        return None
    if onnx_path in _PERSON_NET:
        return _PERSON_NET[onnx_path] or None
    net = False
    try:
        if not os.path.exists(onnx_path):
            print(f"#####[PERSON-GATE] YOLO weight not found: {onnx_path} -> presence passthrough DISABLED", flush=True)
        else:
            import cv2
            net = cv2.dnn.readNetFromONNX(onnx_path)
            print(f"#####[PERSON-GATE] YOLO loaded: {onnx_path}", flush=True)
    except Exception as exc:
        print(f"#####[PERSON-GATE] failed to load YOLO ({exc!r}) -> DISABLED", flush=True)
        net = False
    _PERSON_NET[onnx_path] = net
    return net or None

def _person_count(image: Image.Image, *, onnx_path: str, conf: float,
                  min_area_ratio: float = 0.05) -> int | None:
    """Count sufficiently large people after NMS; None if no detector is available.

    YOLO coordinates refer to the stretched 320x320 input. Its clipped box-area
    fraction equals the visible box-area fraction in the original frame.
    """
    net = _get_person_net(onnx_path)
    if net is None:
        return None
    import numpy as np
    import cv2
    rgb = np.ascontiguousarray(np.asarray(image if image.mode == "RGB" else image.convert("RGB")))
    blob = cv2.dnn.blobFromImage(rgb, 1.0 / 255.0, (320, 320), swapRB=False, crop=False)
    net.setInput(blob)
    pred = np.asarray(net.forward())
    if pred.ndim == 3:
        pred = pred[0]
    if pred.shape[0] < pred.shape[1]:
        pred = pred.T
    if pred.shape[0] == 0 or pred.shape[1] < 5:
        return 0
    scores = pred[:, 4].astype(np.float32)
    xywh = pred[:, :4].astype(np.float32)
    # Use only the visible box, so an oversized/off-screen box cannot make a
    # tiny visible fragment pass the minimum area threshold.
    left_top = np.clip(xywh[:, :2] - xywh[:, 2:] / 2.0, 0.0, 320.0)
    right_bottom = np.clip(xywh[:, :2] + xywh[:, 2:] / 2.0, 0.0, 320.0)
    sizes = np.maximum(right_bottom - left_top, 0.0)
    area = sizes[:, 0] * sizes[:, 1]
    keep = (np.isfinite(scores) & np.isfinite(xywh).all(axis=1)
            & (scores >= float(conf)) & (sizes > 0.0).all(axis=1)
            & (area >= float(min_area_ratio) * 320.0 * 320.0))
    if not np.any(keep):
        return 0
    boxes = np.concatenate((left_top[keep], sizes[keep]), axis=1).tolist()
    kept = cv2.dnn.NMSBoxes(
        boxes, scores[keep].tolist(), float(conf), 0.45)
    return int(len(kept))

def _enhance_prompt_sync(
    *,
    raw_prompt: str,
    pe_frame: Image.Image | None,
    pe_model: str | None,
    deadline_s: float | None = None,
    attempt_timeout_s: float | None = None,
) -> dict[str, Any]:
    started = time.time()
    deadline = time.monotonic() + deadline_s if deadline_s is not None else None
    task_type = "v2v"
    enhanced_prompt = raw_prompt
    error = None
    attempts = 0
    model = pe_model or DEFAULT_PE_MODEL
    try:
        from streamedit.services.prompt_enhancer import PromptEnhancer

        options = {} if attempt_timeout_s is None else {"attempt_timeout_s": attempt_timeout_s}
        enhancer = PromptEnhancer(model=pe_model, **options)
        model = enhancer.model or model
        enhanced = enhancer(
            task_type,
            raw_prompt,
            video=[pe_frame] if pe_frame is not None else None,
            deadline=deadline,
        )
        attempts = enhancer.last_attempts
        error = enhancer.last_error
        if isinstance(enhanced, str) and enhanced.strip():
            enhanced_prompt = enhanced.strip()
    except Exception as exc:
        error = repr(exc)
    report = {
        "enabled": True,
        "task_type": task_type,
        "model": model,
        "raw_prompt": raw_prompt,
        "enhanced_prompt": enhanced_prompt,
        "elapsed_s": time.time() - started,
        "attempts": attempts,
        "fallback": enhanced_prompt == raw_prompt,
        "cached": False,
    }
    if error is not None:
        report["error"] = error
    return report


# Lets the retry loop return its own fallback report before the hard cap fires.
PE_DEADLINE_GRACE_S = 2.0


async def _enhance_prompt_with_retry(args: argparse.Namespace, *, raw_prompt: str,
                                     pe_frame: Image.Image | None) -> dict[str, Any]:
    budget = max(1.0, float(args.pe_timeout_s))
    return await asyncio.wait_for(
        asyncio.to_thread(_enhance_prompt_sync, raw_prompt=raw_prompt, pe_frame=pe_frame,
                          pe_model=args.pe_model, deadline_s=budget,
                          attempt_timeout_s=args.pe_attempt_timeout_s),
        timeout=budget + PE_DEADLINE_GRACE_S,
    )

class _SegmentedRecorder:
    def __init__(self, *, prefix: Path, codec: str, bitrate: int, segment_seconds: int, queue_max: int=64, lossless: bool=False, on_frame=None) -> None:
        self._prefix = prefix
        self._codec = codec
        self._bitrate = int(bitrate)
        self._lossless = bool(lossless)
        self._on_frame = on_frame
        self._segment_ms = max(1, int(segment_seconds)) * 1000
        self._q: 'queue.Queue[Any]' = queue.Queue(maxsize=max(1, queue_max))
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name=f'rec-{prefix.name[:12]}', daemon=True)
        self._width: int | None = None
        self._height: int | None = None
        self.frames_written = 0
        self.frames_dropped_recording = 0
        self.segments = 0
        self._started = False

    def start(self) -> None:
        self._thread.start()
        self._started = True

    def submit(self, item: Any, t_capture_ms: float) -> None:
        if not self._started or self._stop.is_set():
            return
        try:
            self._q.put_nowait((item, float(t_capture_ms)))
        except queue.Full:
            self.frames_dropped_recording += 1

    def stop(self, timeout: float=5.0) -> None:
        if not self._started:
            return
        if self._stop.is_set():
            self._thread.join(timeout=timeout)
            return
        self._stop.set()
        try:
            self._q.put_nowait(None)
        except queue.Full:
            pass
        self._thread.join(timeout=timeout)
        if self._thread.is_alive():
            raise TimeoutError('Recording encoder has not finished draining')

    def _to_image(self, item: Any) -> "Image.Image | None":
        if isinstance(item, Image.Image):
            return item
        if isinstance(item, (bytes, bytearray)):
            try:
                img = Image.open(io.BytesIO(item))
                img.load()
                return img.convert("RGB") if img.mode != "RGB" else img
            except Exception:
                return None

        try:
            import numpy as np
            if isinstance(item, np.ndarray):
                return Image.fromarray(np.ascontiguousarray(item), mode="RGB")
        except Exception:
            return None
        return None

    def _open_segment(self):
        import av
        path = self._prefix.parent / f"{self._prefix.name}_{self.segments:04d}.mp4"
        output = av.open(str(path), mode="w")
        stream = output.add_stream(self._codec)
        stream.width = int(self._width)
        stream.height = int(self._height)
        stream.pix_fmt = "yuv420p"
        stream.time_base = Fraction(1, 1000)
        stream.codec_context.time_base = Fraction(1, 1000)
        if self._lossless:
            stream.codec_context.options = {"crf": "8", "preset": "medium"}
        else:
            stream.bit_rate = self._bitrate
            stream.codec_context.options = {
                "preset": "ultrafast",
                "tune": "zerolatency",
            }
        self.segments += 1
        return output, stream

    def _close_segment(self, output, stream) -> None:
        if output is None or stream is None:
            return
        try:
            for packet in stream.encode():
                output.mux(packet)
        except Exception:
            pass
        try:
            output.close()
        except Exception:
            pass

    def _run(self) -> None:
        try:
            import av
        except Exception:
            return
        output = stream = None
        time_base = Fraction(1, 1000)
        seg_t0 = 0.0
        last_pts = -1
        try:
            while True:
                try:
                    got = self._q.get(timeout=0.2)
                except queue.Empty:
                    if self._stop.is_set():
                        break
                    continue
                if got is None:
                    break
                (item, t_capture_ms) = got
                image = self._to_image(item)
                if image is None:
                    continue
                if self._width is None:
                    (self._width, self._height) = (int(image.width), int(image.height))
                if output is None:
                    (output, stream) = self._open_segment()
                    seg_t0 = t_capture_ms
                    last_pts = -1
                pts = round(t_capture_ms - seg_t0)
                if pts <= last_pts:
                    pts = last_pts + 1
                try:
                    frame = av.VideoFrame.from_image(image).reformat(format='yuv420p')
                    frame.pts = pts
                    frame.time_base = time_base
                    for packet in stream.encode(frame):
                        output.mux(packet)
                    self.frames_written += 1
                    if self._on_frame is not None:
                        self._on_frame(image, t_capture_ms)
                    last_pts = pts
                except Exception:
                    pass
                if pts >= self._segment_ms:
                    self._close_segment(output, stream)
                    output = stream = None
        finally:
            self._close_segment(output, stream)

def _optional_positive_int(value: Any, *, name: str) -> int | None:
    if value is None or value == "":
        return None
    parsed = int(value)
    if parsed <= 0:
        raise ValueError(f"{name} must be a positive integer, got {parsed}.")
    return parsed

def _wan_sequence_parallel(args: argparse.Namespace) -> bool:
    # torchrun sets WORLD_SIZE; the Wan backend then runs Ulysses sequence
    # parallel across all ranks (run.sh: WAN_SP_SIZE > 1).
    return int(os.environ.get("WORLD_SIZE", "1")) > 1

def _load_wan_runtime(args: argparse.Namespace, *, follower: bool = False):
    from streamedit.backends.wan_runtime import WanRuntime

    return WanRuntime.load(
        config_path=args.wan_config,
        model_root=args.weights_dir,
        checkpoint_path=args.wan_ckpt,
        latent_hw=args.wan_latent_hw,
        rope_mode=args.wan_rope_mode,
        local_attn_size=args.wan_local_attn_size,
        allow_missing_checkpoint_metadata=(
            args.wan_allow_missing_checkpoint_metadata),
        seed=args.seed,
        device=args.device,
        vae_encode_device=(
            args.vae_encode_device if args.wan_vae_encoder_independent else None),
        follower=follower,
    )

def _run_wan_sp_follower(args: argparse.Namespace) -> None:
    # Sequence-parallel ranks > 0 serve no HTTP: they hold a DiT replica (and a
    # VAE decoder) and replay rank 0's calls until rank 0 shuts down (wan_sp.py).
    runtime = _load_wan_runtime(args, follower=True)
    print("#####[WAN-SP] follower ready, waiting for rank 0", flush=True)
    runtime.dit.serve_forever()

def _queue_local_recording(app, base):
    base = Path(base)
    record = {'recording_id': base.name, 'path': str(base), 'state': 'finalizing',
              'output_ready': False, 'comparison_ready': False, 'assets_ready': False, 'errors': {}}
    app.state.recording_download_state = record
    app.state.last_recording_dir = str(base)
    async def prepare():
        for kind, builder in [('output', build_output), ('comparison', build_comparison), ('assets', build_assets)]:
            try:
                await asyncio.to_thread(builder, base)
                record[kind + '_ready'] = True
            except Exception as exc:
                record['errors'][kind] = str(exc)
        record['state'] = 'ready' if any(record[k + '_ready'] for k in ['output', 'comparison', 'assets']) else 'failed'
    task = asyncio.create_task(prepare())
    app.state.local_recording_tasks.add(task)
    task.add_done_callback(app.state.local_recording_tasks.discard)
    return record
def create_app(args: argparse.Namespace) -> FastAPI:
    def get_runtime():
        if app.state.runtime is not None:
            return app.state.runtime
        with app.state.runtime_lock:
            if app.state.runtime is None:
                runtime = _load_wan_runtime(args)
                runtime.warmup(args.wan_warmup_num_refs)
                app.state.runtime = runtime
        return app.state.runtime

    upload_store = UploadStore(
        args.file_upload_dir,
        max_bytes=args.file_upload_max_bytes,
        capacity_bytes=args.file_upload_capacity_bytes,
        ttl_s=args.file_upload_ttl_s,
    )

    async def _sweep_uploads() -> None:
        while True:
            await asyncio.sleep(30.0)
            upload_store.sweep()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if args.preload:
            get_runtime()
        sweeper = asyncio.create_task(_sweep_uploads())
        try:
            yield
        finally:
            sweeper.cancel()
            upload_store.close()
            if _wan_sequence_parallel(args):
                from streamedit.backends import wan_sp

                wan_sp.shutdown_followers()

    app = FastAPI(lifespan=lifespan)
    app.state.local_recording_tasks = set()
    app.state.recording_download_state = None
    print(
        f"#####[STARTUP] backend=wan "
        f"kv_reset_frames={args.kv_reset_frames} "
        f"(hard-disabled={int(args.kv_reset_frames or 0) <= 0}) "
        f"width={args.width} height={args.height}",
        flush=True,
    )
    app.state.runtime = None
    app.state.runtime_lock = threading.Lock()
    app.state.inference_lock = threading.Lock()
    app.state.active_session = None
    app.state.ws_debug = {}

    app.state.session_gate = SessionGate()

    app.state.last_recording_dir = None

    @app.get("/")
    def index() -> HTMLResponse:
        server_defaults = {
            "width": args.width,
            "height": args.height,
            "fps": args.fps,
            "smooth_playback": args.smooth_playback,
            "playout_clock": args.playout_clock,
            "target_queue_delay_ms": args.target_queue_delay_ms,
            "max_queue_delay_ms": args.max_queue_delay_ms,
            "file_playback_buffer_ms": args.file_playback_buffer_ms,
            "file_playback_supply_fps": args.file_playback_supply_fps,
            "file_playback_jitter_ms": args.file_playback_jitter_ms,
            "file_playback_memory_mb": args.file_playback_memory_mb,
            "file_uplink_codec": args.file_uplink_codec,
            "file_ingest": args.file_ingest,
            "camera_uplink_codec": args.camera_uplink_codec,
            "num_inference_steps": args.num_inference_steps,
            "seed": args.seed,
            "kv_reset_frames": args.kv_reset_frames,
            "output_quality": args.output_quality,
            "online_gate": args.online_gate,
            "static_diff_thresh": args.static_diff_thresh,
            "freeze_kv_on_static": args.freeze_kv_on_static,
            "profile_timings": args.profile_timings,
            "show_pipeline_timeline": args.show_pipeline_timeline,
            "show_latency_breakdown": args.show_latency_breakdown,
            "use_pe": args.use_pe,
            "pe_available": bool(os.environ.get("OPENAI_API_KEY")),
            "garment_caption_available": args.use_pe,
            "max_temporal_ids": args.max_temporal_ids,
            "record_enabled": args.record_dir is not None,
        }
        html = _INDEX_HTML_PATH.read_text(encoding="utf-8").replace(
            "__SERVER_DEFAULTS__", json.dumps(server_defaults))
        return HTMLResponse(html)

    @app.get("/studio.css")
    def studio_stylesheet():
        return FileResponse(_WEB_DIR / "css" / "studio.css", media_type="text/css")

    @app.get("/studio.js")
    def studio_script():
        return FileResponse(_JS_DIR / "studio.js", media_type="text/javascript")

    @app.get("/preview-color.js")
    def preview_color_script():
        return FileResponse(_JS_DIR / "preview-color.js", media_type="text/javascript")

    @app.get("/capture-geometry.js")
    def capture_geometry_script():
        return FileResponse(_JS_DIR / "capture-geometry.js", media_type="text/javascript")

    @app.get("/file-stream.js")
    def file_stream_script() -> FileResponse:
        return FileResponse(_JS_DIR / "file-stream.js", media_type="text/javascript")

    @app.get("/mp4-demuxer.js")
    def mp4_demuxer_script() -> FileResponse:
        return FileResponse(_JS_DIR / "mp4-demuxer.js", media_type="text/javascript")

    @app.get("/file-decoder.js")
    def file_decoder_script() -> FileResponse:
        return FileResponse(_JS_DIR / "file-decoder.js", media_type="text/javascript")

    @app.get("/pipeline-timeline.js")
    def pipeline_timeline_script() -> FileResponse:
        return FileResponse(_JS_DIR / "pipeline-timeline.js", media_type="text/javascript")

    @app.get("/pipeline-timeline.css")
    def pipeline_timeline_style() -> FileResponse:
        return FileResponse(_CSS_DIR / "pipeline-timeline.css", media_type="text/css")

    @app.get("/ref-images")
    def ref_images() -> JSONResponse:
        return JSONResponse(_ref_images_cached())

    @app.get("/ref-captions")
    def ref_captions() -> JSONResponse:
        return JSONResponse(_load_ref_captions())

    caption_slots = asyncio.Semaphore(2)
    # One whole-video re-encode at a time; ffmpeg already uses every core.
    scale_slots = asyncio.Semaphore(1)

    def ingest_disabled() -> JSONResponse | None:
        if args.file_ingest == "browser":
            return JSONResponse({"error": "server-side file ingest is disabled"}, status_code=404)
        return None

    def upload_error(exc: UploadError) -> JSONResponse:
        body: dict[str, Any] = {"error": str(exc)}
        if exc.received is not None:
            body["received"] = exc.received
        return JSONResponse(body, status_code=exc.status)

    # Uploads travel as sequential parts: the front proxy rejects large request bodies.
    @app.post("/file-upload")
    async def file_upload_begin(request: Request) -> JSONResponse:
        if (disabled := ingest_disabled()) is not None:
            return disabled
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > 4096:
                return JSONResponse({"error": "request too large"}, status_code=413)
        try:
            payload = json.loads(body)
            size = payload.get("size") if isinstance(payload, dict) else None
        except ValueError:
            return JSONResponse({"error": "expected JSON {\"size\": bytes}"}, status_code=400)
        try:
            entry = upload_store.begin(size)
        except UploadError as exc:
            return upload_error(exc)
        print(f"#####[FILE-INGEST] upload {entry.file_id} begin, {entry.expected} bytes", flush=True)
        return JSONResponse({"file_id": entry.file_id, "token": entry.token, "received": 0})

    @app.put("/file-upload/{file_id}")
    async def file_upload_part(file_id: str, offset: int, request: Request) -> JSONResponse:
        if (disabled := ingest_disabled()) is not None:
            return disabled
        try:
            received = await upload_store.append(file_id, request.headers.get("x-upload-token"),
                                                 offset, request.stream())
        except (PermissionError, FileNotFoundError):
            return JSONResponse({"error": "upload not found"}, status_code=404)
        except UploadError as exc:
            return upload_error(exc)
        except ClientDisconnect:
            return JSONResponse({"error": "client disconnected"}, status_code=400)
        return JSONResponse({"received": received})

    @app.post("/file-upload/{file_id}/complete")
    async def file_upload_complete(file_id: str, request: Request) -> JSONResponse:
        if (disabled := ingest_disabled()) is not None:
            return disabled
        try:
            entry = upload_store.finish(file_id, request.headers.get("x-upload-token"))
        except PermissionError:
            return JSONResponse({"error": "upload not found"}, status_code=404)
        except UploadError as exc:
            return upload_error(exc)
        try:
            entry.probe = await asyncio.to_thread(probe_video, entry.path)
        except ProbeError as exc:
            upload_store.discard(entry.file_id)
            return JSONResponse({"error": f"unsupported video: {exc}"}, status_code=422)
        except Exception as exc:
            upload_store.discard(entry.file_id)
            return JSONResponse({"error": f"video probe failed: {exc!r}"}, status_code=422)
        print(f"#####[FILE-INGEST] upload {entry.file_id} {entry.size} bytes probe={entry.probe}", flush=True)
        # Resize the whole file once here so the streaming decode thread receives
        # target-sized frames instead of cover-resizing every high-res frame live.
        # The browser downloads the preview copy so it never decodes the original either.
        preview_path = entry.path.with_name(entry.path.stem + ".preview.mp4")
        entry.preview_path = preview_path
        try:
            target = upload_target_size(entry.probe["width"], entry.probe["height"], args.width, args.height)
            started = time.perf_counter()
            async with scale_slots:
                scaled = await asyncio.to_thread(scale_upload, entry.path, entry.probe, target, preview_path)
            if scaled is None:
                entry.preview_path = None
            else:
                entry.probe = scaled
                entry.size = entry.path.stat().st_size + preview_path.stat().st_size
                print(f"#####[FILE-INGEST] scaled {entry.file_id} to {target[0]}x{target[1]} "
                      f"in {time.perf_counter() - started:.2f}s, {entry.path.stat().st_size} bytes, "
                      f"preview {preview_path.stat().st_size} bytes", flush=True)
        except Exception as exc:
            entry.preview_path = None
            preview_path.unlink(missing_ok=True)
            print(f"#####[FILE-INGEST] scale {entry.file_id} failed, using original: {exc!r}", flush=True)
        if not upload_store.mark_ready(entry):
            return JSONResponse({"error": "upload was cancelled"}, status_code=404)
        return JSONResponse({"file_id": entry.file_id, "token": entry.token, "probe": entry.probe,
                             "preview": entry.preview_path is not None})

    @app.delete("/file-upload/{file_id}")
    def file_upload_cancel(file_id: str, request: Request) -> Response:
        if (disabled := ingest_disabled()) is not None:
            return disabled
        try:
            upload_store.cancel(file_id, request.headers.get("x-upload-token"))
        except PermissionError:
            return JSONResponse({"error": "upload not found"}, status_code=404)
        return Response(status_code=204)

    @app.get("/file-upload/{file_id}/preview")
    def file_upload_preview(file_id: str, request: Request) -> Response:
        if args.file_ingest == "browser":
            return JSONResponse({"error": "server-side file ingest is disabled"}, status_code=404)
        try:
            path = upload_store.preview(file_id, request.headers.get("x-upload-token"))
            # Opened here so a concurrent discard cannot unlink it before streaming starts.
            handle = open(path, "rb")
        except (PermissionError, FileNotFoundError):
            return JSONResponse({"error": "preview not found"}, status_code=404)
        size = os.fstat(handle.fileno()).st_size

        def chunks():
            with handle:
                while block := handle.read(1 << 20):
                    yield block

        return StreamingResponse(chunks(), media_type="video/mp4",
                                 headers={"Content-Length": str(size), "Cache-Control": "no-store"})

    @app.post("/caption-garment")
    async def caption_garment(request: Request) -> JSONResponse:
        if not args.use_pe:
            return JSONResponse({"error": "服饰标注已关闭（--no-use-pe）"}, status_code=404)
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > 16 * 1024 * 1024:
                return JSONResponse(
                    {"error": "图片请求超过 16 MiB，请上传小于 12 MiB 的图片"}, status_code=413,
                )
        try:
            payload = json.loads(body)
            value = payload.get("ref_image") if isinstance(payload, dict) else None
            if not isinstance(value, str) or not value.strip():
                raise ValueError("Missing reference image")
            data = value.split(",", 1)[1] if value.startswith("data:") and "," in value else value
            image = _decode_image(base64.b64decode(data, validate=True))
        except Exception:
            return JSONResponse({"error": "无法读取服饰图片，请上传有效图片"}, status_code=400)
        from streamedit.services.prompt_enhancer import GarmentCaptioner

        try:
            async with caption_slots:
                captioner = await asyncio.to_thread(GarmentCaptioner)
                caption = await asyncio.to_thread(captioner, image)
        except Exception:
            return JSONResponse(
                {"error": "服饰标注失败，请重试或手动填写换装要求"}, status_code=502,
            )
        prompt_key = "en_short" if payload.get("lang") == "en" else "cn_short"
        return JSONResponse({"caption": caption, "prompt": caption[prompt_key], "model": captioner.model})

    @app.get("/ref-image/{name}")
    def ref_image(name: str) -> Response:
        filename = ALL_REF_IMAGE_FILES.get(name)
        if filename is None:
            return Response(status_code=404)
        path = REF_IMAGE_DIR / filename
        if not path.is_file():
            return Response(status_code=404)
        return FileResponse(path)

    @app.get("/health")
    def health() -> JSONResponse:
        runtime_ref: Any = app.state.runtime
        loaded = runtime_ref is not None
        return JSONResponse(
            {
                "ok": True,
                "backend": "wan",
                "runtime_loaded": loaded,
                "wan_ckpt": args.wan_ckpt,
                "device": str(runtime_ref.device) if loaded else args.device,
                "vae_encode_device": args.vae_encode_device or args.device,
                "use_pe": args.use_pe,
                "pe_model": args.pe_model or DEFAULT_PE_MODEL,
                "kv_reset_frames": args.kv_reset_frames,
                "max_temporal_ids": args.max_temporal_ids,
                "freeze_kv_on_static": args.freeze_kv_on_static,
                "static_diff_thresh": args.static_diff_thresh,
            }
        )

    @app.get("/debug")
    def debug() -> JSONResponse:
        session = getattr(app.state, "active_session", None)
        session_debug = session.debug_snapshot() if session is not None else None
        return JSONResponse(
            {
                "ok": True,
                "ts": time.time(),
                "runtime_loaded": app.state.runtime is not None,
                "color_pipeline": "20261126-original-color-restored",
                "ws": getattr(app.state, "ws_debug", {}),
                "session": session_debug,
            }
        )

    @app.post("/load")
    def load() -> JSONResponse:
        started = time.time()
        get_runtime()
        return JSONResponse({"ok": True, "elapsed": time.time() - started})

    @app.api_route('/download_last', methods=['GET', 'HEAD'])
    async def download_last(request: Request) -> Response:
        if args.record_dir is None:
            return JSONResponse({'error': 'Recording is not enabled'}, status_code=404)
        record = getattr(app.state, 'recording_download_state', None)
        if record is None:
            return JSONResponse({'error': 'No downloadable result yet. Send an edit first.'}, status_code=404)
        view = request.query_params.get('view', 'comparison')
        names = {'output': 'stream_edit_output.mp4', 'comparison': 'stream_edit_comparison.mp4', 'assets': 'stream_edit_assets.zip'}
        if view not in names:
            return JSONResponse({'error': 'Unknown recording view'}, status_code=400)
        identifier = record['recording_id']
        suffix = 'zip' if view == 'assets' else 'mp4'
        filename = f'stream_edit_{view}_{identifier}.{suffix}'
        headers = {'Cache-Control': 'no-store', 'X-Recording-Id': identifier,
                   'Content-Disposition': f'attachment; filename="{filename}"'}
        if not record.get(view + '_ready'):
            error = record.get('errors', {}).get(view)
            if error:
                return JSONResponse({'error': error, 'recording_id': identifier}, status_code=500, headers=headers)
            return JSONResponse({'state': record['state'], 'recording_id': identifier}, status_code=202, headers=headers)
        target = Path(record['path']) / names[view]
        if not target.is_file() or not target.stat().st_size:
            return JSONResponse({'state': 'finalizing', 'recording_id': identifier}, status_code=202, headers=headers)
        return FileResponse(target, media_type='application/zip' if view == 'assets' else 'video/mp4',
                            filename=filename, headers=headers)

    @app.websocket("/ws")
    async def websocket_endpoint(websocket: WebSocket) -> None:
        await websocket.accept()
        runtime: Any = get_runtime()
        session = None
        ticket = None
        frames_in = 0
        frames_out = 0
        frames_submitted = 0
        camera_preview_skipped = 0
        session_submitted_base = 0
        session_output_base = 0
        session_prompt = args.prompt
        session_settings: StreamingSettings | None = None
        timeline_start_chunk = 20
        ref_image: Image.Image | None = None
        face_gate_pending = False
        pe_defer = False
        pe_task: asyncio.Task | None = None
        session_max_inflight = max(0, int(args.max_inflight_chunks or 0))

        gate_state = {"count": 0, "cx": None, "cy": None, "absent": 0,
                      "absent_hold": False, "present": 0, "person_check_i": 0, "person_last": True,
                      "person_count": None,
                      "subject_count": None, "cand": None, "cand_n": 0, "recount": False}
        kv_reset_frames = max(0, int(args.kv_reset_frames or 0))

        output_quality = 60 if args.output_quality == "auto" else int(args.output_quality)
        output_codec = "mjpeg"
        output_encode_mode = "incremental"
        h264_stream: _H264Stream | None = None
        h264_ingest: _H264Ingest | None = None
        input_sniffed = False
        max_temporal_ids = args.max_temporal_ids
        freeze_kv_on_static = args.freeze_kv_on_static
        static_diff_thresh = args.static_diff_thresh
        frames_since_session_reset = 0
        reset_count = 0
        next_frame_meta: dict[str, Any] | None = None
        send_lock = asyncio.Lock()
        stop_output_pump = asyncio.Event()
        output_task: asyncio.Task[None] | None = None

        flow = {"recv": None, "at": 0.0, "dropped": 0, "congested": False,
                "base": 0, "has_ack": False, "probe": 0, "clamped": False,
                "skew_min": None, "skew_at": 0.0, "up_ms": 0.0,
                "consec": 0}


        rec_input: _SegmentedRecorder | None = None
        rec_output: _SegmentedRecorder | None = None
        live_exports: LiveVideoExports | None = None
        rec_seq = 0
        session_capture_fps = float(args.fps)
        rec_base: Path | None = None
        camera_recordings: list[Path] = []
        lossless_mode = False
        file_ingest: dict[str, Any] | None = None
        ws_debug: dict[str, Any] = {
            "connected_at": time.time(),
            "frames_in": 0,
            "frames_out": 0,
            "output_bytes": 0,
            "chunk_results_sent": 0,
            "last_receive_at": None,
            "last_send_at": None,
            "last_message_type": None,
            "kv_reset_frames": kv_reset_frames,
            "max_temporal_ids": max_temporal_ids,
            "freeze_kv_on_static": freeze_kv_on_static,
            "static_diff_thresh": static_diff_thresh,
            "kv_reset_count": reset_count,
            "frames_since_session_reset": frames_since_session_reset,
            "send_state": "idle",
        }

        async def _ws_send_json(payload: dict[str, Any]) -> None:
            try:
                await asyncio.wait_for(websocket.send_json(payload), timeout=WS_SEND_TIMEOUT_S)
            except asyncio.TimeoutError:
                raise WebSocketDisconnect()

        async def _ws_send_bytes(data: bytes) -> None:
            try:
                await asyncio.wait_for(websocket.send_bytes(data), timeout=WS_SEND_TIMEOUT_S)
            except asyncio.TimeoutError:
                raise WebSocketDisconnect()

        async def _send_json(payload: dict[str, Any]) -> None:
            async with send_lock:
                ws_debug["send_state"] = f"json:{payload.get('type')}"
                await _ws_send_json(payload)
                ws_debug["last_send_at"] = time.time()
                ws_debug["send_state"] = "idle"

        async def _send_encoded_frames(
            encoded_frames: list[bytes],
            source_metas: list[dict[str, Any]],
            profile: dict[str, Any],
            server_elapsed: float,
        ) -> int:
            nonlocal frames_out, camera_preview_skipped
            if "timeline" in profile and profile["timeline"].get("partial") is not True:
                await _send_json({"type": "pipeline_timeline", "profile": {"timeline": profile["timeline"]}})
            if not encoded_frames:
                return 0

            count = len(encoded_frames)
            if gate_state.get("absent_hold"):
                if not lossless_mode:
                    camera_preview_skipped += count
                return 0
            if not source_metas:
                source_metas = [{} for _ in range(count)]

            _wire_chunk = h264_stream is not None or (
                encoded_frames and isinstance(encoded_frames[0], (bytes, bytearray))
            )
            _fps = float(args.fps)
            _outstanding = None
            if not lossless_mode and _wire_chunk and flow["recv"] is not None and (time.time() - flow["at"]) < 5.0:
                _outstanding = max(0, (frames_out - int(flow.get("base") or 0)) - int(flow["recv"]))
            if _outstanding is not None:
                _report_age = time.time() - flow["at"]
                _slack = 0 if flow.get("has_ack") else int(_report_age * _fps)
                _up_credit = int(min(float(flow.get("up_ms") or 0.0), 3000.0) * _fps / 1000.0)
                _adj = max(0, _outstanding - _slack - _up_credit)
                _hi = max(2 * count + 4, int(_fps * 0.8))
                _lo = max(count, int(_fps * 0.35))
                _drop = False
                if flow["congested"]:
                    if _adj <= _lo:
                        flow["congested"] = False
                        flow["probe"] = 8
                        flow["consec"] = 0
                    else:
                        _drop = True
                elif _adj >= _hi:
                    flow["congested"] = True
                    _drop = True
                    if h264_stream is not None and not flow.get("clamped"):
                        flow["clamped"] = True
                        h264_stream.set_quality(min(int(output_quality), 20))
                if not _drop and flow.get("probe", 0) > 0:
                    if _adj > max(2, count // 2):
                        _drop = True
                    else:
                        flow["probe"] -= 1
                        if flow["probe"] <= 0 and flow.get("clamped") and h264_stream is not None:
                            flow["clamped"] = False
                            h264_stream.set_quality(int(output_quality))
                if _drop:
                    if flow.get("consec", 0) >= 3:
                        _drop = False
                        flow["consec"] = 0
                    else:
                        flow["consec"] = flow.get("consec", 0) + 1
                else:
                    flow["consec"] = 0
                ws_debug["flow_outstanding"] = _outstanding
                ws_debug["flow_adj"] = _adj
                ws_debug["flow_up_ms"] = round(float(flow.get("up_ms") or 0.0), 1)
                ws_debug["flow_congested"] = bool(flow["congested"])
                if _drop:
                    flow["dropped"] += 1
                    ws_debug["chunks_dropped_congestion"] = flow["dropped"]
                    if h264_stream is not None:
                        h264_stream.reset()
                    _rec_o = rec_output
                    if _rec_o is not None and encoded_frames:
                        for _i, _enc in enumerate(encoded_frames):
                            _m = source_metas[min(_i, len(source_metas) - 1)]
                            _rec_o.submit(_enc, _m.get("t_capture_ms"))
                            ws_debug["rec_out_written"] = _rec_o.frames_written
                            ws_debug["rec_out_dropped"] = _rec_o.frames_dropped_recording
                    async with send_lock:
                        await _ws_send_json({
                            "type": "flow_drop",
                            "count": count,
                            "outstanding": _outstanding,
                            "dropped_total": flow["dropped"],
                        })
                    camera_preview_skipped += count
                    return 0

            _prof = bool(profile.get("profile_timings"))
            _send_t0 = time.perf_counter()

            if _prof:
                _seen: set[int] = set()
                _dec_ms = 0.0
                for _m in source_metas:
                    if id(_m) in _seen:
                        continue
                    _seen.add(id(_m))
                    _dec_ms += float(_m.get("jpeg_decode_ms", 0.0) or 0.0)
                if _dec_ms > 0.0:
                    profile["jpeg_decode_ms"] = _dec_ms

            _stage_latency = _stage_latency_payload(profile, source_metas)
            # Encoding a chunk as one batch makes the first frame wait for the
            # last frame's encode before anything reaches the socket. Feeding the
            # encoder one frame at a time puts frame 0 on the wire after a single
            # encode, so the browser's playout clock starts roughly a whole chunk
            # of encode time earlier. Frame contents are untouched.
            delivery = {"mode": output_encode_mode, "encode_ms": 0.0}
            async with send_lock:
                ws_debug["send_state"] = f"chunk_start:{profile.get('chunk_idx')}"
                await _ws_send_json(
                    {
                        "type": "chunk_start",
                        "count": count,
                        "elapsed": server_elapsed,
                        "frames_in": frames_in,
                        "source_seq_start": source_metas[0].get("seq"),
                        "source_seq_end": source_metas[-1].get("seq"),
                    }
                )
                ws_debug["last_send_at"] = time.time()
                ws_debug["send_state"] = "idle"

            async for idx, wire, is_key in output_packets(
                encoded_frames, h264=h264_stream, encode_jpegs=_encode_rgb_jpegs,
                quality=output_quality, mode=output_encode_mode, timing=delivery,
            ):
                encoded = encoded_frames[idx]
                source_meta = source_metas[min(idx, len(source_metas) - 1)]
                if _prof and h264_stream is not None:
                    profile["h264_encode_s"] = delivery["encode_ms"] / 1000
                async with send_lock:
                    ws_debug["send_state"] = f"chunk_frame:{profile.get('chunk_idx')}:{idx}"
                    await _ws_send_json(
                        {
                            "type": "output_frame",
                            "index": idx,
                            "count": count,
                            "source_seq": source_meta.get("seq"),
                            "t_capture_ms": source_meta.get("t_capture_ms"),
                            "t_server_recv_ms": source_meta.get("t_server_recv_ms"),
                            "server_elapsed": server_elapsed,
                            "profile": profile,
                            "output_timing": dict(delivery),
                            "latency": _stage_latency,
                            "t_server_send_ms": time.time() * 1000.0,
                            "key": is_key,
                        }
                    )
                    await _ws_send_bytes(wire)
                    if idx == 0:
                        delivery["sender_to_first_frame_ms"] = (time.perf_counter() - _send_t0) * 1000
                    frames_out += 1
                    ws_debug["frames_out"] = frames_out
                    ws_debug["output_bytes"] = int(ws_debug.get("output_bytes", 0)) + len(wire)
                    ws_debug["last_send_at"] = time.time()
                    ws_debug["send_state"] = "idle"

                    _rec_o = rec_output
                    if _rec_o is not None:
                        _rec_o.submit(encoded, source_meta.get("t_capture_ms"))
                        ws_debug["rec_out_written"] = _rec_o.frames_written
                        ws_debug["rec_out_dropped"] = _rec_o.frames_dropped_recording
            delivery["sender_to_last_frame_ms"] = (time.perf_counter() - _send_t0) * 1000
            if _prof and h264_stream is not None:
                profile["h264_encode_s"] = delivery["encode_ms"] / 1000

            next_chunk_needs = (
                session.frames_per_next_chunk - len(session.pending_frames)
                if session is not None
                else 0
            )

            if _prof:
                profile["ws_send_s"] = time.perf_counter() - _send_t0

                _recv_ms = source_metas[-1].get("t_server_recv_ms")
                if _recv_ms:
                    profile["server_residence_s"] = max(
                        0.0, time.time() - float(_recv_ms) / 1000.0
                    )

            _chunk_done_msg = {
                "type": "chunk_done",
                "count": count,
                "frames_in": frames_in,
                "frames_out": frames_out,
                "next_chunk_needs": next_chunk_needs,
                "output_timing": delivery,
            }
            if _prof:
                _chunk_done_msg["ws_send_s"] = profile.get("ws_send_s")
                _chunk_done_msg["server_residence_s"] = profile.get("server_residence_s")
                _chunk_done_msg["chunk_idx"] = profile.get("chunk_idx")
            async with send_lock:
                ws_debug["send_state"] = f"chunk_done:{profile.get('chunk_idx')}"
                await _ws_send_json(_chunk_done_msg)
                ws_debug["chunk_results_sent"] = int(ws_debug.get("chunk_results_sent", 0)) + 1
                ws_debug["last_send_at"] = time.time()
                ws_debug["send_state"] = "idle"

            if _prof:
                print(
                    f"#####[SERVER] chunk={profile.get('chunk_idx')} count={count} "
                    f"jpeg_dec={float(profile.get('jpeg_decode_ms', 0.0)):.0f}ms "
                    f"jpeg_enc={float(profile.get('jpeg_encode_s', 0.0)) * 1000:.0f}ms "
                    f"ws_send={float(profile.get('ws_send_s', 0.0)) * 1000:.0f}ms "
                    f"residence={float(profile.get('server_residence_s', 0.0)) * 1000:.0f}ms",
                    flush=True,
                )
            return count

        async def _send_chunk_result(
            result,
            *,
            fallback_meta: dict[str, Any] | None = None,
            fallback_elapsed: float = 0.0,
        ) -> int:
            if not result.jpegs:
                return 0
            jpegs = result.jpegs
            if result.source_metas:
                source_metas = result.source_metas
            elif fallback_meta is not None:
                source_metas = [fallback_meta] * len(jpegs)
            else:
                source_metas = [{} for _ in jpegs]
            if result.valid_count is not None:
                jpegs = jpegs[: result.valid_count]
                source_metas = source_metas[: result.valid_count]
            server_elapsed = float(result.elapsed or fallback_elapsed)
            return await _send_encoded_frames(
                jpegs, source_metas, result.profile, server_elapsed,
            )

        async def _output_pump(session_ref) -> None:
            while not stop_output_pump.is_set():
                try:
                    result = await asyncio.to_thread(session_ref.wait_async_result, 0.05)
                except Exception as exc:
                    await _send_json({"type": "error", "message": repr(exc)})
                    break
                if result is None:
                    continue
                if result.jpegs:
                    jpegs = result.jpegs
                    source_metas = result.source_metas or [{} for _ in jpegs]
                    if result.valid_count is not None:
                        jpegs = jpegs[: result.valid_count]
                        source_metas = source_metas[: result.valid_count]
                    print(f"#####[WAN-PIPE] output_pump SEND {len(jpegs)} frame(s) to frontend", flush=True)
                    await _send_encoded_frames(
                        jpegs, source_metas, result.profile, float(result.elapsed or 0.0)
                    )

        def _create_session():
            if session_settings is None:
                raise RuntimeError("streaming settings are not initialized")
            active_runtime: Any = runtime
            # WanRuntime consumes a list of reference images; the WS layer
            # carries a single optional ref_image, so wrap it.
            ref_images = [ref_image] if ref_image is not None else None
            return active_runtime.create_v2v_session(
                prompt=session_prompt,
                settings=session_settings,
                ref_images=ref_images,
                timeline_start_chunk=timeline_start_chunk,
            )

        def _session_health_error(session_ref) -> str | None:
            if session_ref is None:
                return None
            try:
                snapshot = session_ref.debug_snapshot()
            except Exception:
                return None

            workers = snapshot.get("workers") or {}
            errored = []
            dead = []
            for name, info in workers.items():
                state = info.get("state") or {}
                state_name = state.get("state")
                if state_name == "error":
                    errored.append(f"{name}@chunk={state.get('chunk_idx')}")
                if info.get("alive") is False:
                    dead.append(f"{name}:{state_name or 'unknown'}")
            if errored:
                return "streaming pipeline worker error: " + ", ".join(errored)

            queues = snapshot.get("queues") or {}
            queue_maxsize = snapshot.get("queue_maxsize") or {}
            encode_depth = queues.get("encode")
            encode_max = queue_maxsize.get("encode")
            encode_full = (
                isinstance(encode_depth, int) and
                isinstance(encode_max, int) and
                encode_max > 0 and
                encode_depth >= encode_max
            )
            if encode_full and dead:
                return (
                    f"streaming pipeline stuck: encode queue full "
                    f"({encode_depth}/{encode_max}) and workers not alive: " +
                    ", ".join(dead)
                )
            return None

        def _close_session_sync(session_ref) -> None:
            with app.state.inference_lock:
                session_ref.close()
                # Each session runs on its own CUDA streams, and the caching
                # allocator keeps freed blocks per stream, so without this every
                # closed session strands ~9 GB until the GPU is full.
                import torch
                if torch.cuda.is_available():
                    torch.cuda.synchronize()
                    torch.cuda.empty_cache()

        async def _close_session_safely(session_ref, reason: str) -> None:
            try:
                await asyncio.wait_for(
                    asyncio.to_thread(_close_session_sync, session_ref),
                    timeout=max(0.1, float(args.session_close_timeout_s)),
                )
            except asyncio.TimeoutError:
                ws_debug["close_timeout"] = reason
                print(
                    f"#####[WS-GUARD] session close timed out after "
                    f"{args.session_close_timeout_s:.1f}s reason={reason}",
                    flush=True,
                )
            except Exception as exc:
                ws_debug["close_error"] = repr(exc)
                print(f"#####[WS-GUARD] session close failed reason={reason}: {exc!r}", flush=True)

        async def _stop_output_task() -> None:
            nonlocal output_task
            stop_output_pump.set()
            if output_task is not None:
                try:
                    await asyncio.wait_for(output_task, timeout=1.0)
                except asyncio.TimeoutError:
                    output_task.cancel()
                except Exception:
                    pass
            output_task = None

        def _start_recorders() -> None:
            nonlocal rec_input, rec_output, rec_seq, rec_base, live_exports
            if args.record_dir is None:
                return
            _stop_recorders()
            try:
                rec_seq += 1
                base = Path(args.record_dir) / (str(int(time.time())) + '_' + str(rec_seq) + '_' + uuid.uuid4().hex[:12])
                base.mkdir(parents=True, exist_ok=True)
                common = dict(codec=str(args.record_codec), bitrate=int(args.record_bitrate), segment_seconds=int(args.record_segment_seconds))
                rec_input = _SegmentedRecorder(prefix=base / 'input', **common)
                live_exports = LiveVideoExports(base, session_capture_fps, ref_image)
                rec_output = _SegmentedRecorder(prefix=base / 'output', lossless=lossless_mode, **common, on_frame=live_exports.submit_output)
                rec_input.start()
                rec_output.start()
                rec_base = base
                ws_debug['rec_dir'] = str(base)
                print(f'#####[REC] recording -> {base}', flush=True)
                _write_reference_sidecar()
                _write_prompt_sidecar()
            except Exception as exc:
                ws_debug['rec_error'] = repr(exc)
                print(f'#####[REC] start failed: {exc!r} -> recording OFF', flush=True)
                rec_input = None
                rec_output = None
                rec_base = None
            if rec_base is not None:
                app.state.recording_download_state = {'recording_id': rec_base.name, 'path': str(rec_base), 'state': 'recording', 'errors': {}}

        def _stop_recorders() -> None:
            nonlocal rec_input, rec_output, rec_base, live_exports
            recorded = rec_base
            expected_frames = 0
            output_closed = True
            for _rec in (rec_input, rec_output):
                if _rec is not None:
                    try:
                        _rec.stop(timeout=30.0)
                        if _rec is rec_output:
                            expected_frames = _rec.frames_written
                    except Exception as exc:
                        ws_debug['rec_error'] = f'stop: {exc!r}'
                        if _rec is rec_output:
                            output_closed = False
            live_ready = False
            if live_exports is not None:
                live_ready = live_exports.stop(expected_frames)
                ws_debug['live_exports'] = live_exports.snapshot()
                live_exports = None
            rec_input = None
            rec_output = None
            rec_base = None

        def _write_reference_sidecar() -> None:
            if rec_base is None or ref_image is None:
                return
            try:
                # Store the decoded image passed to the model, for uploaded and
                # built-in references alike, without another lossy JPEG encode.
                target = rec_base / "ref_image.png"
                temporary = target.with_suffix(".png.tmp")
                ref_image.save(temporary, format="PNG")
                temporary.replace(target)
            except Exception as exc:
                ws_debug["rec_error"] = f"reference: {exc!r}"
                print(f"#####[REC] reference save failed: {exc!r}", flush=True)

        def _write_prompt_sidecar() -> None:
            if rec_base is None:
                return
            try:
                report = pe_report if isinstance(pe_report, dict) else None
                enhanced = report.get("enhanced_prompt") if report else None
                doc = {
                    "raw_prompt": raw_session_prompt,
                    "caption": str(getattr(session, "prompt", session_prompt)),
                    "ref_image_file": "ref_image.png" if ref_image is not None else None,
                    "capture_fps": session_capture_fps,
                }
                if enhanced and enhanced != raw_session_prompt:
                    doc["enhanced_prompt"] = enhanced
                target = rec_base / "prompts.json"
                temporary = target.with_suffix(".json.tmp")
                temporary.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
                temporary.replace(target)
            except Exception as exc:
                ws_debug["rec_error"] = f"prompts: {exc!r}"
                print(f"#####[REC] caption save failed: {exc!r}", flush=True)

        async def _cancel_pe() -> None:
            nonlocal pe_task
            if pe_task is not None:
                pe_task.cancel()
                try:
                    await pe_task
                except BaseException:
                    pass
                pe_task = None

        def _start_output_task(session_ref) -> None:
            nonlocal output_task
            if session_settings is not None:
                stop_output_pump.clear()
                output_task = asyncio.create_task(_output_pump(session_ref))


        def _wan_can_reseed(reason: str) -> bool:
            # The Wan backend can reset its KV cache in place while reusing the
            # already-encoded prompt / reference latents, skipping the heavy
            # text-encode + reference VAE-encode a full rebuild repeats. This is
            # only safe when the conditions are unchanged: the periodic
            # kv_reset_frames hook fires with the same prompt/ref, whereas any
            # PE-driven prompt change routes here too and must rebuild instead.
            if reason != "kv_reset_frames":
                return False
            if session is None or not hasattr(session, "reset_kv"):
                return False
            return getattr(session, "prompt", None) == session_prompt

        async def _reset_session(reason: str) -> None:
            nonlocal session, frames_since_session_reset, reset_count
            if session is None:
                return
            print(f"#####[STREAM] session reset ({reason})", flush=True)

            if lossless_mode and reason == "kv_reset_frames":
                # File input must retain partial chunks and queued results across
                # periodic context resets; the live-camera path may discard them.
                await asyncio.to_thread(session.flush_pending)
                expected = frames_submitted - session_submitted_base
                deadline = time.monotonic() + 120.0
                while frames_out - session_output_base < expected:
                    error = _session_health_error(session)
                    if error:
                        raise RuntimeError(error)
                    if time.monotonic() >= deadline:
                        raise RuntimeError("timed out draining file frames before KV reset")
                    await asyncio.sleep(0.05)

            if _wan_can_reseed(reason):
                # Light-weight in-place KV reset: workers stay alive, no re-encode.
                await asyncio.to_thread(session.reset_kv)
                reset_count += 1
                frames_since_session_reset = 0
                ws_debug["kv_reset_count"] = reset_count
                ws_debug["frames_since_session_reset"] = frames_since_session_reset
                ws_debug["kv_reset_mode"] = "reseed"
                await _send_json(
                    {
                        "type": "session_reset",
                        "reason": reason,
                        "mode": "reseed",
                        "reset_count": reset_count,
                        "frames_in": frames_in,
                        "kv_reset_frames": kv_reset_frames,
                        "max_temporal_ids": max_temporal_ids,
                        "freeze_kv_on_static": freeze_kv_on_static,
                        "static_diff_thresh": static_diff_thresh,
                        "frames_per_next_chunk": session.frames_per_next_chunk,
                    }
                )
                return

            await _stop_output_task()
            await _close_session_safely(session, "kv_reset")
            reset_count += 1
            session = _create_session()
            app.state.active_session = session
            frames_since_session_reset = 0
            ws_debug["kv_reset_mode"] = "rebuild"
            ws_debug["kv_reset_count"] = reset_count
            ws_debug["frames_since_session_reset"] = frames_since_session_reset
            await _send_json(
                {
                    "type": "session_reset",
                    "reason": reason,
                    "reset_count": reset_count,
                    "frames_in": frames_in,
                    "kv_reset_frames": kv_reset_frames,
                    "max_temporal_ids": max_temporal_ids,
                    "freeze_kv_on_static": freeze_kv_on_static,
                    "static_diff_thresh": static_diff_thresh,
                    "frames_per_next_chunk": session.frames_per_next_chunk,
                }
            )
            _start_output_task(session)

        def _recording_outputs_drained() -> bool:
            # A camera result can be handled without being sent for preview.
            completed = frames_out - session_output_base + camera_preview_skipped
            return completed >= frames_submitted - session_submitted_base

        async def _drain_file_outputs(deadline_s: float, should_stop=lambda: False) -> bool:
            deadline = time.monotonic() + deadline_s
            while not _recording_outputs_drained():
                error = _session_health_error(session)
                if error:
                    raise RuntimeError(error)
                if should_stop() or time.monotonic() >= deadline:
                    return False
                await asyncio.sleep(0.05)
            return True

        async def _finalize_recording_and_report(*, notify=True) -> None:
            nonlocal last_activity
            if rec_base is None and not camera_recordings and not notify:
                return
            stream_complete = _recording_outputs_drained()
            last_activity = time.monotonic()
            await _stop_output_task()
            finalized = rec_base
            await asyncio.to_thread(_stop_recorders)
            error = None
            try:
                if not lossless_mode and camera_recordings:
                    parts = list(camera_recordings) + ([finalized] if finalized is not None else [])
                    combined = Path(args.record_dir) / ('camera_' + uuid.uuid4().hex)
                    finalized = await asyncio.to_thread(combine_camera_recordings, parts, combined)
                if finalized is not None and not any(Path(finalized).glob('output_*.mp4')):
                    finalized = None
                if finalized is not None:
                    _queue_local_recording(app, finalized)
                elif getattr(app.state, 'recording_download_state', None) is not None:
                    app.state.recording_download_state.update(state='failed', errors={k: 'No output frames were recorded' for k in ['output','comparison','assets']})
            except Exception as exc:
                error = str(exc)
                finalized = None
                app.state.recording_download_state = {'recording_id': uuid.uuid4().hex, 'state':'failed',
                    'errors': {k:error for k in ['output','comparison','assets']}}
            finally:
                camera_recordings.clear()
            if notify:
                await _send_json({'type': 'recording_finalized', 'ok': finalized is not None,
                                 'stream_complete': stream_complete, 'frames_out': frames_out,
                                 'recording_id': Path(finalized).name if finalized is not None else None,
                                 'message': error or (None if finalized is not None else 'No downloadable result yet.')})

        def _ingest_preprocess(frame: Image.Image) -> Image.Image:
            # Resolve per call: kv resets swap in a new session (and backend).
            backend = getattr(session, "backend", None)
            return backend.preprocess_frame(frame) if backend is not None else frame

        def _push_ingest_frame(frame: Image.Image, frame_meta: dict[str, Any]):
            nonlocal frames_submitted
            health_error = _session_health_error(session)
            if health_error:
                raise RuntimeError(health_error)
            if not app.state.inference_lock.acquire(timeout=max(0.1, float(args.inference_lock_timeout_s))):
                raise TimeoutError(f'inference lock timeout after {args.inference_lock_timeout_s:.1f}s')
            try:
                backend = getattr(session, 'backend', None)
                model_frame = backend.preprocess_frame(frame) if backend is not None else frame
                _rec_i = rec_input
                if _rec_i is not None:
                    if live_exports is not None:
                        live_exports.submit_input(model_frame, frame_meta['t_capture_ms'])
                    _rec_i.submit(model_frame, frame_meta['t_capture_ms'])
                    ws_debug['rec_in_written'] = _rec_i.frames_written
                    ws_debug['rec_in_dropped'] = _rec_i.frames_dropped_recording
                result = session.push_frame(model_frame, frame_meta=frame_meta)
                frames_submitted += 1
                return result
            finally:
                app.state.inference_lock.release()

        def _flush_session_locked(session_ref) -> None:
            with app.state.inference_lock:
                session_ref.flush_pending()

        async def _ingest_prompt_enhance(anchor: Image.Image) -> None:
            nonlocal pe_defer, pe_report
            await _send_json({"type": "pe_running", "frames_in": frames_in})
            try:
                report = await _enhance_prompt_with_retry(
                    args, raw_prompt=raw_session_prompt, pe_frame=anchor)
                text = str(report.get("enhanced_prompt") or raw_session_prompt)

                def _swap(_sess=session):
                    with app.state.inference_lock:
                        _sess.prompt = text
                        if hasattr(_sess, "_initialize"):
                            _sess._initialize(anchor)
                await asyncio.to_thread(_swap)
                pe_report = report
                ws_debug["pe_report"] = report
                await _send_json({"type": "prompt_enhanced", **report})
            except Exception:
                await _send_json({"type": "prompt_enhanced", "enabled": True,
                                  "raw_prompt": raw_session_prompt, "enhanced_prompt": raw_session_prompt,
                                  "fallback": True, "error": True, "elapsed_s": 0.0})
            finally:
                pe_defer = False
                _write_prompt_sidecar()

        async def _run_file_ingest(state: dict[str, Any]) -> None:
            nonlocal frames_in, last_activity, session_prompt, frames_since_session_reset
            source: FileFrameSource = state["source"]
            stopped = lambda: state["stop"]
            try:
                await _send_json({"type": "ingest_progress", "decoded": 0, "total": source.total})
                while not state["stop"]:
                    if (state["paused"] or state["pushed"] - state["acked"] >= state["max_ahead"]
                            or (session_max_inflight and session.inflight_chunks() >= session_max_inflight)):
                        await asyncio.sleep(0.02)
                        continue
                    item = await asyncio.to_thread(source.get, 0.5)
                    if item is None:
                        continue
                    if item is FileFrameSource.EOF or state["stop"]:
                        break
                    seq, frame = item
                    if pe_defer:
                        await _ingest_prompt_enhance(frame)
                    if kv_reset_frames > 0 and frames_since_session_reset >= kv_reset_frames:
                        if pe_report and pe_report.get("enhanced_prompt"):
                            session_prompt = pe_report["enhanced_prompt"]
                        await _reset_session("kv_reset_frames")
                    frame_meta = {
                        "seq": seq,
                        "t_capture_ms": (seq - 1) * 1000.0 / source.fps,
                        "t_server_recv_ms": time.time() * 1000.0,
                    }
                    frames_in += 1
                    ws_debug["frames_in"] = frames_in
                    started_at = time.time()
                    results = await asyncio.wait_for(
                        asyncio.to_thread(_push_ingest_frame, frame, frame_meta),
                        timeout=max(0.1, float(args.push_frame_timeout_s)),
                    )
                    state["pushed"] = seq
                    frames_since_session_reset += 1
                    ws_debug["frames_since_session_reset"] = frames_since_session_reset
                    last_activity = time.monotonic()
                    for result in results:
                        await _send_chunk_result(result, fallback_meta=frame_meta,
                                                 fallback_elapsed=time.time() - started_at)
                    await _send_json({"type": "ingest_progress", "decoded": seq, "total": source.total})
                if state["stop"]:
                    return
                state["tail"] = True
                await asyncio.to_thread(_flush_session_locked, session)
                complete = await _drain_file_outputs(120.0, stopped)
                if state["stop"]:
                    return
                await _send_json({"type": "file_complete", "frames": state["pushed"],
                                  "total": source.total, "frames_out": frames_out,
                                  "stream_complete": complete})
                await _finalize_recording_and_report()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                print(f"#####[FILE-INGEST] failed: {exc!r}", flush=True)
                try:
                    await _send_json({"type": "error", "message": f"file ingest failed: {exc}"})
                except Exception:
                    pass
            finally:
                state["finished"] = True
                source.stop()
                upload_store.discard(state["entry"].file_id)

        async def _stop_file_ingest(timeout: float = 20.0) -> None:
            nonlocal file_ingest
            state = file_ingest
            if state is None:
                return
            file_ingest = None
            state["stop"] = True
            state["source"].stop()
            task = state.get("task")
            if task is not None and not task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout)
                except asyncio.TimeoutError:
                    task.cancel()
                except BaseException:
                    pass
            await asyncio.to_thread(state["source"].join, 2.0)
            upload_store.discard(state["entry"].file_id)

        try:
            gate = app.state.session_gate
            ticket = gate.enqueue()
            while not gate.is_holder(ticket):
                pos = gate.position(ticket)
                await _send_json({"type": "queue_position", "position": pos, "ahead": pos})
                try:
                    await asyncio.wait_for(gate.wait(ticket), timeout=2.0)
                except asyncio.TimeoutError:
                    pass
            await _send_json({"type": "session_granted"})

            app.state.ws_debug = ws_debug

            HOLDER_IDLE_TIMEOUT_S = 10.0
            last_activity = time.monotonic()
            last_frames_out = frames_out
            while True:
                if frames_out != last_frames_out or pe_task is not None:
                    last_frames_out = frames_out
                    last_activity = time.monotonic()
                # File backpressure can stop uploads while a model chunk is still running.
                # Do not release the session as idle during that legitimate wait.
                pending_file_work = (lossless_mode and (
                    frames_submitted - session_submitted_base > frames_out - session_output_base
                )) or (file_ingest is not None and not file_ingest.get("finished"))
                idle_timeout = 120.0 if pending_file_work else HOLDER_IDLE_TIMEOUT_S
                if time.monotonic() - last_activity >= idle_timeout:
                    try:
                        await _send_json(
                            {
                                "type": "session_timeout",
                                "message": f"released after {idle_timeout:.0f}s idle; reconnect to re-queue",
                            }
                        )
                    except Exception:
                        pass
                    break
                try:
                    message = await asyncio.wait_for(websocket.receive(), timeout=2.0)
                except asyncio.TimeoutError:
                    continue
                if "text" in message and message["text"] is not None:
                    payload = json.loads(message["text"])
                    msg_type = payload.get("type")
                    if msg_type in {'start', 'change_garment'}:
                        changing_garment = msg_type == 'change_garment'
                        if changing_garment:
                            if session is None or lossless_mode or payload.get('source') == 'file':
                                await _send_json({'type': 'garment_change_rejected', 'message': 'No active camera session.'})
                                continue
                            try:
                                replacement_ref = _decode_ref_image(payload.get('ref_image'))
                                if replacement_ref is None:
                                    raise ValueError('A garment reference is required')
                                if (int(payload.get('width', session_settings.width)) != session_settings.width
                                        or int(payload.get('height', session_settings.height)) != session_settings.height
                                        or float(payload.get('fps', session_capture_fps)) != session_capture_fps):
                                    raise ValueError('Keep camera dimensions and FPS unchanged while changing garments')
                            except (ValueError, TypeError, OSError) as exc:
                                await _send_json({'type':'garment_change_rejected', 'message':str(exc)})
                                continue
                            await asyncio.to_thread(session.flush_pending)
                            await _drain_file_outputs(20.0)
                            if not _recording_outputs_drained():
                                await _send_json({'type':'garment_change_rejected', 'message':'Previous garment is still draining. Try again.'})
                                continue
                        requested_timeline_start = payload.get("timeline_start_chunk", 20)
                        if (type(requested_timeline_start) is not int
                                or not 1 <= requested_timeline_start <= 9007199254740989):
                            await _send_json({"type": "error", "message": "timeline_start_chunk must be a positive safe integer"})
                            continue
                        timeline_start_chunk = requested_timeline_start
                        print(f"#####[RESTART] 'start' received (session {'live' if session is not None else 'none'})", flush=True)
                        last_activity = time.monotonic()
                        await _cancel_pe()
                        await _stop_file_ingest()
                        if session is not None:
                            print("#####[RESTART] tearing down prior session: stop_output_task", flush=True)
                            await _stop_output_task()
                            print("#####[RESTART] close_session", flush=True)
                            if rec_base is not None:
                                if changing_garment:
                                    part = rec_base
                                    await asyncio.to_thread(_stop_recorders)
                                    camera_recordings.append(part)
                                else:
                                    await _finalize_recording_and_report(notify=False)
                            await _close_session_safely(session, "restart")
                            print("#####[RESTART] prior session closed OK", flush=True)
                            if getattr(app.state, "active_session", None) is session:
                                app.state.active_session = None
                            session = None

                        if not changing_garment:
                            camera_recordings.clear()
                            app.state.recording_download_state = {'recording_id': uuid.uuid4().hex, 'state':'recording', 'errors':{}}
                        raw_session_prompt = str(payload.get("prompt", args.prompt))
                        session_prompt = raw_session_prompt
                        try:
                            ref_image = _decode_ref_image(payload.get("ref_image"))
                        except Exception as exc:
                            await _send_json({"type": "error", "message": f"failed to decode ref image: {exc!r}"})
                            continue
                        # --kv-reset-frames 0 is a hard kill switch: when the server is
                        # launched with periodic KV reset disabled, ignore whatever the
                        # frontend sends so the setting cannot be silently overridden.
                        if int(args.kv_reset_frames or 0) <= 0:
                            kv_reset_frames = 0
                        else:
                            kv_reset_frames = max(0, int(payload.get("kv_reset_frames", args.kv_reset_frames)))
                        output_quality = max(1, min(100, int(payload.get("output_quality", output_quality))))
                        # Protocol override permits paired delivery-only A/B on
                        # one loaded model. It never changes model inference.
                        output_encode_mode = "batch" if payload.get("output_encode_mode") == "batch" else "incremental"
                        lossless_mode = str(payload.get("source", "")) == "file"
                        session_capture_fps = max(1.0, float(payload.get("fps") or args.fps or 22.0))
                        # Codec negotiation and no-drop file processing are independent.
                        _dn_allow = args.downlink_codec == "auto"
                        output_codec = "h264" if payload.get("output_codec", "h264") == "h264" and _dn_allow else "mjpeg"
                        h264_stream = _H264Stream(output_quality) if output_codec == "h264" else None
                        input_codec = _negotiate_input_codec(
                            payload.get("input_codec", "h264"), lossless_mode, args.uplink_codec,
                            args.file_uplink_codec, args.camera_uplink_codec)
                        _up_allow = args.uplink_codec == "auto" or input_codec == "h264"
                        h264_ingest = _H264Ingest() if input_codec == "h264" else None
                        input_sniffed = False
                        if app.state.runtime is not None:
                            app.state.runtime.output_quality = output_quality
                            app.state.runtime.lossless_output = lossless_mode
                        try:
                            max_temporal_ids = _optional_positive_int(
                                payload.get("max_temporal_ids", args.max_temporal_ids),
                                name="max_temporal_ids",
                            )
                        except Exception as exc:
                            await _send_json({"type": "error", "message": f"invalid max temporal ids: {exc!r}"})
                            continue

                        freeze_kv_on_static = bool(
                            payload.get("freeze_kv_on_static", args.freeze_kv_on_static)
                        )
                        static_diff_thresh = float(
                            payload.get("static_diff_thresh", args.static_diff_thresh)
                        )
                        session_max_inflight = max(0, int(
                            payload.get("max_inflight_chunks", args.max_inflight_chunks) or 0
                        ))
                        use_pe = bool(payload.get("use_pe", args.use_pe)) and bool(os.environ.get("OPENAI_API_KEY"))

                        camera_mode = not lossless_mode
                        # Camera sessions never run face detection: the live gate
                        # only tracks body presence and the person-count limit.
                        face_gate_enabled = bool(args.face_gate) and not camera_mode
                        entry_gate = bool(payload.get("gate_enabled", True)) and face_gate_enabled
                        face_gate_pending = entry_gate
                        flow["recv"] = None
                        flow["at"] = 0.0
                        flow["congested"] = False
                        flow["probe"] = 0
                        flow["clamped"] = False
                        flow["consec"] = 0
                        flow["base"] = frames_out
                        session_submitted_base = frames_submitted
                        session_output_base = frames_out
                        camera_preview_skipped = 0

                        gate_on = bool(args.online_gate) and bool(payload.get("gate_enabled", True))

                        fg_score = float(payload.get("fg_score", args.face_gate_score))
                        fg_min_below = float(payload.get("fg_min_below_ratio", args.face_gate_min_below_ratio))
                        fg_stable = max(1, int(payload.get("fg_stable_frames", args.face_gate_stable_frames)))
                        fg_absent = max(1, int(args.presence_absent_frames))
                        fg_return = max(1, int(args.presence_return_frames))
                        _gate_fps = float(payload.get("fps") or args.fps or 22.0)
                        _fscale = _gate_fps / 24.0
                        fg_stable = max(1, int(round(fg_stable * _fscale)))
                        fg_absent = max(1, int(round(fg_absent * _fscale)))
                        fg_return = max(1, int(round(fg_return * _fscale)))
                        body_flip_frames = max(1, int(round(int(args.person_body_flip_frames) * _fscale)))
                        person_stride = max(1, math.ceil(int(args.person_check_stride) * _fscale))
                        count_change_checks = max(1, int(round(int(args.person_count_change_frames) * _fscale / person_stride)))
                        count_recount_on = bool(args.person_count_recount)
                        gate_move_eps = float(args.face_gate_move_eps) / _fscale
                        gate_state["count"] = 0
                        gate_state["cx"] = None
                        gate_state["cy"] = None
                        gate_state["absent"] = 0
                        gate_state["absent_hold"] = False
                        gate_state["present"] = 0
                        gate_state["person_check_i"] = 0
                        gate_state["person_last"] = True
                        gate_state["person_count"] = None
                        gate_state["face_last"] = True
                        gate_state["hold_reason"] = "no_person"
                        gate_state["body_miss"] = 0
                        gate_state["subject_count"] = None
                        gate_state["cand"] = None
                        gate_state["cand_n"] = 0
                        gate_state["recount"] = False
                        gate_state["pe_anchor"] = None
                        gate_state["settle_ax"] = None
                        gate_state["settle_ay"] = None
                        if face_gate_pending:
                            print(f"#####[FACE-GATE] armed (score={fg_score}, min_below={fg_min_below}, stable={fg_stable}, absent={fg_absent})", flush=True)
                        pe_report = None
                        pe_defer = False
                        if use_pe:
                            cached_enhanced_prompt = str(payload.get("enhanced_prompt") or "").strip()
                            if cached_enhanced_prompt:
                                session_prompt = cached_enhanced_prompt
                                pe_report = {
                                    "enabled": True,
                                    "task_type": "rv2v" if ref_image is not None else "v2v",
                                    "model": args.pe_model or DEFAULT_PE_MODEL,
                                    "raw_prompt": raw_session_prompt,
                                    "enhanced_prompt": session_prompt,
                                    "elapsed_s": 0.0,
                                    "fallback": session_prompt == raw_session_prompt,
                                    "cached": True,
                                }
                                ws_debug["pe_report"] = pe_report
                                await _send_json({"type": "prompt_enhanced", **pe_report})
                            else:
                                pe_defer = True
                        # The per-session Wan latent grid follows this input size.
                        # WanRuntime validates the bucket and synchronizes every SP rank.
                        _align = int(getattr(runtime, "vae_spatial_scale", 16))
                        _sh = _snap_to_align(int(payload.get("height", args.height)), _align)
                        _sw = _snap_to_align(int(payload.get("width", args.width)), _align)
                        session_settings = StreamingSettings(
                            height=_sh,
                            width=_sw,
                            num_inference_steps=int(payload.get("num_inference_steps", args.num_inference_steps)),
                            seed=int(payload.get("seed", args.seed)),
                            max_temporal_ids=max_temporal_ids,
                            freeze_kv_on_static=freeze_kv_on_static,
                            static_diff_thresh=static_diff_thresh,
                            profile_timings=bool(payload.get("profile_timings", args.profile_timings)),
                            output_codec=output_codec,
                        )

                        ingest_entry = None
                        ingest_source: FileFrameSource | None = None
                        if payload.get("ingest") == "server":
                            try:
                                if args.file_ingest == "browser" or not lossless_mode:
                                    raise PermissionError("server-side file ingest is disabled")
                                ingest_entry = upload_store.claim(payload.get("file_id"), payload.get("token"))
                                ingest_source = await asyncio.to_thread(
                                    FileFrameSource, ingest_entry.path, ingest_entry.probe,
                                    session_capture_fps, threads=args.file_ingest_decode_threads)
                            except Exception as exc:
                                if ingest_entry is not None:
                                    upload_store.discard(ingest_entry.file_id)
                                print(f"#####[FILE-INGEST] rejected: {exc!r}", flush=True)
                                await _send_json({"type": "ingest_rejected", "message": str(exc)})
                                continue
                            face_gate_pending = False

                        print("#####[RESTART] creating new session", flush=True)
                        try:
                            session = _create_session()
                        except BaseException:
                            if ingest_entry is not None:
                                ingest_source.stop()
                                upload_store.discard(ingest_entry.file_id)
                            raise
                        print("#####[RESTART] new session created; sending 'started'", flush=True)
                        app.state.active_session = session
                        frames_since_session_reset = 0
                        reset_count = 0
                        ws_debug["kv_reset_frames"] = kv_reset_frames
                        ws_debug["use_pe"] = use_pe
                        ws_debug["pe_model"] = args.pe_model or DEFAULT_PE_MODEL
                        ws_debug["max_temporal_ids"] = max_temporal_ids
                        ws_debug["freeze_kv_on_static"] = freeze_kv_on_static
                        ws_debug["static_diff_thresh"] = static_diff_thresh
                        ws_debug["kv_reset_count"] = reset_count
                        ws_debug["frames_since_session_reset"] = frames_since_session_reset
                        ws_debug["has_ref_image"] = ref_image is not None
                        color_probe = payload.get("preview_color_profile")
                        if isinstance(color_probe, dict):
                            scores = color_probe.get("scores", {})
                            ws_debug["preview_color_profile"] = {
                                "choice": str(color_probe.get("choice", "auto"))[:40],
                                "calibrated": bool(color_probe.get("calibrated")),
                                "reason": str(color_probe.get("reason", ""))[:120],
                                "band": str(color_probe.get("band", ""))[:8],
                                "scores": {
                                    str(k)[:32]: float(v) for k, v in list(scores.items())[:8]
                                    if isinstance(v, (int, float)) and math.isfinite(v)
                                } if isinstance(scores, dict) else {},
                            }
                        ws_debug["last_message_type"] = "start"
                        await _send_json(
                            {
                                "type": "started",
                                "frames_per_next_chunk": session.frames_per_next_chunk,
                                "height": session_settings.height,
                                "width": session_settings.width,
                                "output_codec": output_codec,
                                "output_encode_mode": output_encode_mode,
                                "input_codec": input_codec,
                                "frames_in_base": frames_in,
                                "frames_out_base": frames_out,
                                "ref_image": ref_image is not None,
                                "kv_reset_frames": kv_reset_frames,
                                "use_pe": use_pe,
                                "pe_model": args.pe_model or DEFAULT_PE_MODEL,
                                "max_temporal_ids": max_temporal_ids,
                                "freeze_kv_on_static": freeze_kv_on_static,
                                "static_diff_thresh": static_diff_thresh,
                                "timeline_start_chunk": timeline_start_chunk,
                                "ingest": "server" if ingest_source is not None else "browser",
                                "ingest_total": ingest_source.total if ingest_source is not None else None,
                            }
                        )
                        _start_recorders()
                        _start_output_task(session)
                        if ingest_source is not None and ingest_entry is not None:
                            # Room for the client's playback buffer plus partial chunks in flight.
                            client_ahead = max(0, int(payload.get("max_ahead") or 0))
                            file_ingest = {
                                "entry": ingest_entry, "source": ingest_source,
                                "stop": False, "paused": False, "tail": False, "finished": False,
                                "acked": 0, "pushed": 0,
                                "max_ahead": max(client_ahead, int(session_capture_fps) * 2)
                                + 3 * int(session.frames_per_next_chunk),
                            }
                            ingest_source.start(preprocess=_ingest_preprocess)
                            file_ingest["task"] = asyncio.create_task(_run_file_ingest(file_ingest))
                    elif msg_type == "stop":
                        ws_debug["last_message_type"] = "stop"

                        await _cancel_pe()
                        await _stop_file_ingest()
                        await _stop_output_task()
                        await asyncio.to_thread(_stop_recorders)
                        break
                    elif msg_type == "finalize_recording":
                        ws_debug["last_message_type"] = "finalize_recording"
                        if file_ingest is not None:
                            if file_ingest["tail"]:
                                # The ingest task is already draining and will report.
                                continue
                            await _stop_file_ingest()
                        if not lossless_mode and args.record_dir is None:
                            await _send_json({"type": "recording_finalized", "ok": False,
                                              "message": "Recording is not enabled (--record-dir is unset)."})
                            continue
                        if session is not None:
                            await asyncio.to_thread(session.flush_pending)
                            try:
                                await _drain_file_outputs(120.0 if lossless_mode else 20.0)
                            except RuntimeError as exc:
                                await _send_json({"type": "error", "message": str(exc)})
                        await _finalize_recording_and_report()
                        continue
                    elif msg_type == "playback_ack":
                        if file_ingest is not None:
                            try:
                                file_ingest["acked"] = max(file_ingest["acked"], int(payload.get("seq") or 0))
                            except (TypeError, ValueError):
                                pass
                            last_activity = time.monotonic()
                        continue
                    elif msg_type in ("pause", "resume"):
                        if file_ingest is not None:
                            file_ingest["paused"] = msg_type == "pause"
                            last_activity = time.monotonic()
                        continue
                    elif msg_type == "frame_meta":
                        ws_debug["last_message_type"] = "frame_meta"
                        next_frame_meta = {
                            "seq": int(payload.get("seq", frames_in + 1)),
                            "t_capture_ms": float(payload.get("t_capture_ms", time.time() * 1000.0)),
                        }
                    elif msg_type == "ack":
                        _recv = payload.get("recv")
                        if _recv is not None:
                            try:
                                flow["recv"] = int(_recv)
                                flow["at"] = time.time()
                                flow["has_ack"] = True
                            except (TypeError, ValueError):
                                pass
                        continue
                    elif msg_type == "ping":
                        _recv = payload.get("recv")
                        if _recv is not None:
                            try:
                                flow["recv"] = int(_recv)
                                flow["at"] = time.time()
                            except (TypeError, ValueError):
                                pass
                        _up_ms = None
                        _t = payload.get("t")
                        if _t is not None:
                            try:
                                _now = time.time()
                                _skew = _now * 1000.0 - float(_t)
                                _smin = flow.get("skew_min")
                                if _smin is not None:
                                    _smin += 0.5 * max(0.0, _now - float(flow.get("skew_at") or _now))
                                if _smin is None or _skew < _smin:
                                    _smin = _skew
                                flow["skew_min"] = _smin
                                flow["skew_at"] = _now
                                _up_ms = max(0.0, _skew - _smin)
                                flow["up_ms"] = _up_ms
                            except (TypeError, ValueError):
                                pass
                        await _send_json({
                            "type": "pong",
                            "t": payload.get("t"),
                            "ts": time.time() * 1000.0,
                            "up_ms": None if _up_ms is None else round(_up_ms, 1),
                        })
                        continue
                    elif msg_type == "set_output_quality":
                        try:
                            output_quality = max(1, min(100, int(payload.get("value", output_quality))))
                            if app.state.runtime is not None:
                                app.state.runtime.output_quality = output_quality
                            if h264_stream is not None:
                                if flow.get("clamped"):
                                    h264_stream.set_quality(min(int(output_quality), 20))
                                else:
                                    h264_stream.set_quality(output_quality)
                        except (TypeError, ValueError):
                            pass
                        continue
                    else:
                        await _send_json({"type": "error", "message": f"unknown message type: {msg_type}"})
                    continue

                if "bytes" not in message or message["bytes"] is None:
                    continue
                if session is None:
                    await _send_json({"type": "error", "message": "send start JSON before frames"})
                    continue
                if file_ingest is not None:
                    await _send_json({"type": "error", "message": "binary frames are not accepted during server-side file ingest"})
                    continue

                frame_bytes = message["bytes"]
                frames_in += 1
                last_activity = time.monotonic()
                ws_debug["frames_in"] = frames_in
                ws_debug["last_receive_at"] = time.time()
                ws_debug["last_message_type"] = "frame_bytes"

                frame_meta = next_frame_meta or {
                    "seq": frames_in,
                    "t_capture_ms": time.time() * 1000.0,
                }
                frame_meta["t_server_recv_ms"] = time.time() * 1000.0
                next_frame_meta = None

                if not input_sniffed:
                    input_sniffed = True
                    _jpeg_magic = frame_bytes[:3] == b"\xff\xd8\xff"
                    _png_magic = frame_bytes[:8] == _PNG_MAGIC
                    _annexb_magic = frame_bytes[:4] == b"\x00\x00\x00\x01" or frame_bytes[:3] == b"\x00\x00\x01"
                    if (_jpeg_magic or _png_magic) and h264_ingest is not None:
                        h264_ingest = None
                        _sniffed = "png" if _png_magic else "mjpeg"
                        print(f"#####[STREAM] uplink sniffed {_sniffed.upper()} -> input_codec={_sniffed}", flush=True)
                    elif _annexb_magic and h264_ingest is None and _up_allow:
                        h264_ingest = _H264Ingest()
                        print("#####[STREAM] uplink sniffed H.264 -> input_codec=h264", flush=True)

                uplink_frame: Image.Image | None = None
                if h264_ingest is not None:
                    _dec_t0 = time.perf_counter()
                    uplink_frame = await asyncio.to_thread(h264_ingest.decode_one, frame_bytes)
                    if session_settings is not None and session_settings.profile_timings:
                        frame_meta["jpeg_decode_ms"] = (time.perf_counter() - _dec_t0) * 1000.0
                    if uplink_frame is None:
                        continue

                if kv_reset_frames > 0 and frames_since_session_reset >= kv_reset_frames:
                    face_gate_pending = entry_gate
                    gate_state["count"] = 0
                    gate_state["cx"] = None
                    gate_state["cy"] = None
                    gate_state["pe_anchor"] = None
                    gate_state["settle_ax"] = None
                    gate_state["settle_ay"] = None
                    gate_state["subject_count"] = None
                    gate_state["cand"] = None
                    gate_state["cand_n"] = 0

                    if pe_report and pe_report.get("enhanced_prompt"):
                        session_prompt = pe_report["enhanced_prompt"]
                    await _reset_session("kv_reset_frames")
                    if not lossless_mode:
                        continue

                _prof_on = session_settings is not None and session_settings.profile_timings

                def _run_frame():
                    nonlocal frames_submitted
                    if uplink_frame is not None:
                        frame = uplink_frame
                    elif _prof_on:
                        _dec_t0 = time.perf_counter()
                        frame = _decode_image(frame_bytes)
                        frame_meta['jpeg_decode_ms'] = (time.perf_counter() - _dec_t0) * 1000.0
                    else:
                        frame = _decode_image(frame_bytes)
                    if face_gate_pending:
                        (_reason, _center, _nf) = _check_face_gate(frame, onnx_path=args.face_detector_onnx, score_thresh=fg_score, min_below_ratio=fg_min_below)
                        if _reason is not None:
                            gate_state['count'] = 0
                            gate_state['settle_ax'] = None
                            gate_state['settle_ay'] = None
                            return _reason
                        if _center is not None:
                            (_cx, _cy, _csz) = _center
                            if _nf < 2 and abs(_cx - 0.5) > float(args.face_gate_center_margin):
                                gate_state['count'] = 0
                                gate_state['settle_ax'] = None
                                gate_state['settle_ay'] = None
                                gate_state['settle_asz'] = None
                                gate_state['cx'] = _cx
                                gate_state['cy'] = _cy
                                gate_state['csz'] = _csz
                                return 'off_center'
                            (_pcx, _pcy, _pcsz) = (gate_state['cx'], gate_state['cy'], gate_state.get('csz'))
                            _eps = gate_move_eps
                            _cap = float(args.face_gate_settle_drift)
                            _szeps = _eps * 0.5
                            _still = _pcx is not None and abs(_cx - _pcx) <= _eps and (abs(_cy - _pcy) <= _eps) and (_pcsz is not None) and (abs(_csz - _pcsz) <= _szeps)
                            (_ax, _ay, _asz) = (gate_state.get('settle_ax'), gate_state.get('settle_ay'), gate_state.get('settle_asz'))
                            if _still and _ax is not None and (abs(_cx - _ax) <= _cap) and (abs(_cy - _ay) <= _cap) and (_asz is not None) and (abs(_csz - _asz) <= _cap):
                                gate_state['count'] += 1
                            else:
                                gate_state['count'] = 1
                                gate_state['settle_ax'] = _cx
                                gate_state['settle_ay'] = _cy
                                gate_state['settle_asz'] = _csz
                            gate_state['cx'] = _cx
                            gate_state['cy'] = _cy
                            gate_state['csz'] = _csz
                            if gate_state['count'] < fg_stable:
                                return 'settling'
                        if pe_defer:
                            gate_state['pe_anchor'] = frame
                            return '__gate_pe__'
                    if gate_on and (not face_gate_pending):
                        _tick = gate_state.get('person_check_i', 0)
                        _fresh = _tick == 0 or gate_state.get('absent_hold')
                        if _fresh:
                            _person_now = _person_count(frame, onnx_path=args.person_detector_onnx, conf=float(args.person_gate_conf), min_area_ratio=float(args.person_min_area_ratio))
                            gate_state['person_count'] = _person_now
                            gate_state['person_last'] = _person_now is None or _person_now > 0
                            if face_gate_enabled:
                                (_gfaces, _gfw, _gfh) = _detect_gate_faces(frame, onnx_path=args.face_detector_onnx, score_thresh=fg_score)
                                if gate_state['person_last']:
                                    gate_state['face_last'] = _face_present_from(_gfaces, _gfw, _gfh, min_ratio=float(args.face_present_min_ratio), edge_margin=float(args.face_present_edge_margin))
                                else:
                                    gate_state['face_last'] = True
                            else:
                                gate_state['face_last'] = True
                        gate_state['person_check_i'] = (_tick + 1) % person_stride
                        _body_here = bool(gate_state['person_last'])
                        _face_here = bool(gate_state.get('face_last', True))
                        _present = _body_here and _face_here
                        _reason_now = 'no_person' if not _body_here else 'no_face' if not _face_here else ''
                        body_flip = body_flip_frames
                        if _body_here:
                            gate_state['body_miss'] = 0
                        else:
                            gate_state['body_miss'] = gate_state.get('body_miss', 0) + 1
                        if _present:
                            gate_state['absent'] = 0
                            if gate_state.get('absent_hold'):
                                gate_state['present'] = gate_state.get('present', 0) + 1
                                if gate_state['present'] >= fg_return:
                                    gate_state['absent_hold'] = False
                                    gate_state['present'] = 0
                                    print('#####[PERSON-GATE] subject returned (stable) -> re-run startup gate (reset)', flush=True)
                                    return ('__person_returned__',)
                        else:
                            gate_state['present'] = 0
                            gate_state['absent'] += 1
                            if face_gate_enabled and _reason_now == 'no_person' and (gate_state.get('body_miss', 0) < body_flip):
                                _reason_now = 'no_face'
                            gate_state['hold_reason'] = _reason_now or gate_state.get('hold_reason') or 'no_person'
                            if not gate_state.get('absent_hold') and gate_state['absent'] >= fg_absent:
                                gate_state['absent_hold'] = True
                                try:
                                    if session is not None:
                                        session.pending_frames.clear()
                                        session.pending_metas.clear()
                                except Exception:
                                    pass
                                print(f"#####[PERSON-GATE] {gate_state['hold_reason']} for {gate_state['absent']} frames -> black-hold", flush=True)
                        if gate_state.get('absent_hold'):
                            return ('__no_person__', gate_state.get('hold_reason', 'no_person'))
                        if _fresh and count_recount_on and face_gate_enabled:
                            _n = _count_faces_from(_gfaces, _gfw, _gfh, count_min_ratio=float(args.count_face_min_ratio))
                            if gate_state['subject_count'] is None:
                                gate_state['subject_count'] = _n
                                gate_state['cand'] = None
                                gate_state['cand_n'] = 0
                            elif _n > gate_state['subject_count']:
                                if _n == gate_state['cand']:
                                    gate_state['cand_n'] += 1
                                else:
                                    gate_state['cand'] = _n
                                    gate_state['cand_n'] = 1
                                if gate_state['cand_n'] >= count_change_checks:
                                    gate_state['recount'] = True
                                    gate_state['subject_count'] = _n
                                    gate_state['cand'] = None
                                    gate_state['cand_n'] = 0
                            elif _n < gate_state['subject_count']:
                                if _n == gate_state['cand']:
                                    gate_state['cand_n'] += 1
                                else:
                                    gate_state['cand'] = _n
                                    gate_state['cand_n'] = 1
                                if gate_state['cand_n'] >= count_change_checks:
                                    gate_state['subject_count'] = _n
                                    gate_state['cand'] = None
                                    gate_state['cand_n'] = 0
                            else:
                                gate_state['cand'] = None
                                gate_state['cand_n'] = 0
                    if pe_defer and (not face_gate_pending):
                        gate_state['pe_anchor'] = frame
                        return '__gate_pe__'
                    health_error = _session_health_error(session)
                    if health_error:
                        raise RuntimeError(health_error)
                    acquired = app.state.inference_lock.acquire(timeout=max(0.1, float(args.inference_lock_timeout_s)))
                    if not acquired:
                        raise TimeoutError(f'inference lock timeout after {args.inference_lock_timeout_s:.1f}s')
                    try:
                        health_error = _session_health_error(session)
                        if health_error:
                            raise RuntimeError(health_error)
                        if not lossless_mode and session_max_inflight and (session.inflight_chunks() >= session_max_inflight):
                            ws_debug['frames_dropped_backpressure'] = int(ws_debug.get('frames_dropped_backpressure', 0)) + 1
                            return session._drain_async_results()
                        _rec_i = rec_input
                        if _rec_i is not None:
                            if live_exports is not None:
                                live_exports.submit_input(frame, frame_meta.get('t_capture_ms'))
                            _rec_i.submit(frame, frame_meta.get('t_capture_ms'))
                            ws_debug['rec_in_written'] = _rec_i.frames_written
                            ws_debug['rec_in_dropped'] = _rec_i.frames_dropped_recording
                        result = session.push_frame(frame, frame_meta=frame_meta)
                        frames_submitted += 1
                        return result
                    finally:
                        app.state.inference_lock.release()

                started = time.time()
                try:
                    chunk_results = await asyncio.wait_for(
                        asyncio.to_thread(_run_frame),
                        timeout=max(0.1, float(args.push_frame_timeout_s)),
                    )
                except asyncio.TimeoutError:
                    msg = f"push_frame timeout after {args.push_frame_timeout_s:.1f}s"
                    print(f"#####[WS-GUARD] {msg}", flush=True)
                    await _send_json({"type": "error", "message": msg})
                    break
                except Exception as exc:
                    await _send_json({"type": "error", "message": repr(exc)})
                    break
                if isinstance(chunk_results, tuple) and chunk_results and isinstance(chunk_results[0], str):
                    sentinel = chunk_results[0]
                    if sentinel == "__no_person__":
                        _hold_reason = chunk_results[1] if len(chunk_results) > 1 else "no_person"
                        await _send_json({"type": "no_person", "reason": _hold_reason, "frames_in": frames_in})
                        continue
                    if sentinel == "__person_returned__":
                        face_gate_pending = entry_gate
                        gate_state["count"] = 0
                        gate_state["cx"] = None
                        gate_state["cy"] = None
                        gate_state["pe_anchor"] = None
                        gate_state["settle_ax"] = None
                        gate_state["settle_ay"] = None
                        gate_state["subject_count"] = None
                        gate_state["cand"] = None
                        gate_state["cand_n"] = 0

                        if pe_report and pe_report.get("enhanced_prompt"):
                            session_prompt = pe_report["enhanced_prompt"]
                        await _reset_session("person_returned")
                        continue
                if isinstance(chunk_results, str) and chunk_results == "__gate_pe__":
                    if pe_task is None:
                        anchor = gate_state.get("pe_anchor")
                        gate_state["pe_anchor"] = None
                        await _send_json({"type": "pe_running", "frames_in": frames_in})

                        async def _run_pe(_sess=session, _anchor=anchor, _raw=raw_session_prompt):
                            nonlocal pe_defer, pe_report, pe_task
                            try:
                                report = await _enhance_prompt_with_retry(
                                    args, raw_prompt=_raw, pe_frame=_anchor)
                                txt = str(report.get("enhanced_prompt") or _raw)

                                def _swap():
                                    with app.state.inference_lock:
                                        _sess.prompt = txt
                                        _sess._initialize(_anchor)
                                await asyncio.to_thread(_swap)
                                pe_report = report
                                ws_debug["pe_report"] = report
                                await _send_json({"type": "prompt_enhanced", **report})
                            except Exception:
                                def _swap_raw():
                                    with app.state.inference_lock:
                                        _sess._initialize(_anchor)
                                await asyncio.to_thread(_swap_raw)
                                await _send_json({"type": "prompt_enhanced", "enabled": True,
                                                  "raw_prompt": _raw, "enhanced_prompt": _raw,
                                                  "fallback": True, "error": True, "elapsed_s": 0.0})
                            finally:
                                pe_defer = False
                                pe_task = None
                                _write_prompt_sidecar()

                        pe_task = asyncio.create_task(_run_pe())
                    last_activity = time.monotonic()
                    continue
                if isinstance(chunk_results, str):
                    await _send_json({"type": "waiting_face", "reason": chunk_results, "frames_in": frames_in})
                    continue
                if face_gate_pending:
                    face_gate_pending = False
                    print("#####[FACE-GATE] passed -> editing starts", flush=True)
                frames_since_session_reset += 1
                ws_debug["frames_since_session_reset"] = frames_since_session_reset
                if gate_state.get("recount"):
                    gate_state["recount"] = False
                    print("#####[PERSON-GATE] person count changed -> re-edit (reset)", flush=True)

                    if pe_report and pe_report.get("enhanced_prompt"):
                        session_prompt = pe_report["enhanced_prompt"]
                    await _reset_session("person_count_changed")
                    continue
                elapsed = time.time() - started
                if not chunk_results:
                    await _send_json(
                        {
                            "type": "accepted",
                            "frames_in": frames_in,
                            "frames_out": frames_out,
                            "next_chunk_needs": session.frames_per_next_chunk - len(session.pending_frames),
                        }
                    )
                    continue

                last_count = 0
                for result in chunk_results:
                    last_count = await _send_chunk_result(
                        result,
                        fallback_meta=frame_meta,
                        fallback_elapsed=elapsed,
                    )
                if last_count == 0:
                    await _send_json(
                        {
                            "type": "accepted",
                            "frames_in": frames_in,
                            "frames_out": frames_out,
                            "next_chunk_needs": session.frames_per_next_chunk - len(session.pending_frames),
                        }
                    )
        except WebSocketDisconnect:
            pass
        except RuntimeError as exc:
            if "disconnect" not in str(exc).lower():
                raise
        finally:
            try:
                await _stop_file_ingest()
                await _cancel_pe()
                await _stop_output_task()
                await asyncio.to_thread(_stop_recorders)
                if session is not None:
                    await _close_session_safely(session, "finally")
                if getattr(app.state, "active_session", None) is session:
                    app.state.active_session = None
                ws_debug["closed_at"] = time.time()
                ws_debug["send_state"] = "closed"
            finally:
                if ticket is not None:
                    app.state.session_gate.release(ticket)

    return app

def _bool_arg(value: str) -> bool:
    lowered = value.strip().lower()
    if lowered in ("true", "1", "yes", "y", "on"):
        return True
    if lowered in ("false", "0", "no", "n", "off"):
        return False
    raise argparse.ArgumentTypeError(f"expected a boolean value, got {value!r}")

def _nonnegative_int_arg(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("expected a non-negative integer")
    return number

def _positive_float_arg(value: str) -> float:
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("expected a positive finite number")
    return number

def _unit_interval_arg(value: str) -> float:
    number = float(value)
    if not math.isfinite(number) or not 0.0 <= number <= 1.0:
        raise argparse.ArgumentTypeError("expected a finite ratio between 0 and 1")
    return number

def _positive_int_arg(value: str) -> int:
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number

def _int_list_arg(value: str) -> list[int]:
    try:
        return [int(part) for part in value.split(",") if part.strip()]
    except ValueError:
        raise argparse.ArgumentTypeError(
            f"expected comma-separated integers, got {value!r}") from None

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Serve the Wan streaming video-edit web demo.")
    wan_group = parser.add_argument_group("wan backend")
    wan_group.add_argument(
        "--weights-dir", type=str, default=None,
        help="Weights root holding Wan2.2-TI2V-5B/, WearAct-480p/model.safetensors and detectors/*.onnx. "
             "--wan-ckpt / --face-detector-onnx / --person-detector-onnx default to files under it.")
    wan_group.add_argument(
        "--wan-config", type=str, default=None,
        help="Path to the Wan few-step inference config "
             "(src/streamedit/configs/causal_cd_tokencat_infer.yaml).")
    wan_group.add_argument(
        "--wan-ckpt", type=str, default=None,
        help="WearAct-480p checkpoint: a model directory or .safetensors file "
             "(default: <weights-dir>/WearAct-480p/model.safetensors).")
    wan_group.add_argument(
        "--wan-latent-hw", type=str, default="52,30",
        help="Wan latent grid as 'H,W'. Pixel size is this times the VAE spatial "
             "scale (16 for Wan2.2-5B), e.g. 52,30 -> 832x480.")
    wan_group.add_argument(
        "--wan-local-attn-size", type=int, default=4,
        help="Sliding-window size (in latent frames) for the causal KV cache. "
             "Must be >= num_frame_per_block. -1 keeps the config default.")
    wan_group.add_argument(
        "--wan-rope-mode", type=str, default="window_chunk_sink",
        choices=["absolute", "absolute_chunk_sink", "window", "window_chunk_sink"],
        help="RoPE positioning mode for the Wan causal backbone.")
    wan_group.add_argument(
        "--wan-allow-missing-checkpoint-metadata", type=_bool_arg, nargs="?",
        const=True, default=False, metavar="{true,false}",
        help="Trust the configured architecture for a custom checkpoint without "
             "architecture metadata.")
    wan_group.add_argument(
        "--wan-vae-encoder-independent", type=_bool_arg, nargs="?", const=True,
        default=_bool_arg(os.environ.get("WAN_VAE_ENCODER_INDEPENDENT", "false")),
        metavar="{true,false}",
        help="Reserve the first visible GPU for VAE encoding (default off). "
             "DiT ranks use the remaining GPUs, requiring SP_SIZE + 1 visible GPUs. "
             "--vae-encode-device overrides the reserved GPU.")
    wan_group.add_argument(
        "--wan-warmup-num-refs", type=_int_list_arg, default=[0, 1],
        metavar="N[,N...]",
        help="Reference-image counts to run a synthetic warm-up session for at "
             "server start (autotuning and CUDA-graph capture move out of the "
             "first real chunks); empty disables the warm-up.")
    parser.add_argument("--host", type=str, default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--device", type=str, default=None)
    parser.add_argument("--vae-encode-device", type=str, default=None)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--height", type=int, default=832)
    parser.add_argument("--width", type=int, default=480)
    parser.add_argument("--num-inference-steps", type=int, default=2)
    parser.add_argument("--fps", type=int, default=22, help="Client-provided send/playback target fps for camera mode; seeds the #fps UI control (default 22) and paces live-camera input/output sampling. Recording follows each frame's t_capture_ms (media time for mp4 uploads, capture wall-clock for the live camera), so this does not set the recorded file's duration.")
    parser.add_argument(
        "--smooth-playback", type=_bool_arg, nargs="?", const=True,
        default=os.environ.get("WAN_SMOOTH_PLAYBACK", "false"),
        metavar="{true,false}", help="Browser smooth playback default (WAN_SMOOTH_PLAYBACK).")
    parser.add_argument(
        "--playout-clock", type=_bool_arg, nargs="?", const=True,
        default=os.environ.get("WAN_PLAYOUT_CLOCK", "false"),
        metavar="{true,false}",
        help="Browser fixed-fps playout clock with an adaptive jitter buffer "
             "(WAN_PLAYOUT_CLOCK); only takes effect with smooth playback. "
             "Off keeps the legacy frame-age alignment buffering.")
    parser.add_argument(
        "--target-queue-delay-ms", type=_nonnegative_int_arg,
        default=os.environ.get("WAN_TARGET_QUEUE_DELAY_MS", "200"),
        help="Browser target playback buffer in ms (WAN_TARGET_QUEUE_DELAY_MS); not total latency.")
    parser.add_argument(
        "--max-queue-delay-ms", type=_nonnegative_int_arg,
        default=os.environ.get("WAN_MAX_QUEUE_DELAY_MS", "300"),
        help="Browser maximum queue buffer in ms (WAN_MAX_QUEUE_DELAY_MS); not total latency.")
    parser.add_argument(
        "--file-playback-buffer-ms", type=_nonnegative_int_arg,
        default=os.environ.get("WAN_FILE_PLAYBACK_BUFFER_MS", "1000"),
        help="Wan simple UI uploaded-video base startup inventory in ms; actual buffering adapts to video duration, supply rate, jitter and client bitmap memory budget (WAN_FILE_PLAYBACK_BUFFER_MS).")
    parser.add_argument(
        "--file-playback-supply-fps", type=_positive_float_arg,
        default=os.environ.get("WAN_FILE_PLAYBACK_SUPPLY_FPS", "6.11"),
        help="Conservative measured uploaded-video supply rate in fps (WAN_FILE_PLAYBACK_SUPPLY_FPS); default 6.11 is 95%% of the measured continuous 64-frame window P10.")
    parser.add_argument(
        "--file-playback-jitter-ms", type=_nonnegative_int_arg,
        default=os.environ.get("WAN_FILE_PLAYBACK_JITTER_MS", "1500"),
        help="Uploaded-video supply jitter allowance in ms (WAN_FILE_PLAYBACK_JITTER_MS).")
    parser.add_argument(
        "--file-playback-memory-mb", type=_positive_int_arg,
        default=os.environ.get("WAN_FILE_PLAYBACK_MEMORY_MB", "2048"),
        help="Client uploaded-video bitmap-cache budget in MiB, limiting adaptive playback inventory (WAN_FILE_PLAYBACK_MEMORY_MB).")
    parser.add_argument("--use-pe", action=argparse.BooleanOptionalAction, default=True, help="Prompt enhancement and garment captioning (remote APIs). --no-use-pe turns both off.")
    parser.add_argument("--pe-model", type=str, default=None)
    parser.add_argument("--pe-timeout-s", type=float, default=20.0, help="Total wall-clock budget for deferred prompt-enhancement, shared by all retry attempts. When it is exhausted the session degrades to the RAW prompt and starts editing, so a slow/hung PE endpoint (bad network / provider stall) can never wedge the client in the prompt-enhancement state.")
    parser.add_argument("--pe-attempt-timeout-s", type=_positive_float_arg, default=os.environ.get("PE_ATTEMPT_TIMEOUT_S", "10"), help="Per-attempt timeout for prompt enhancement. A failed or timed-out attempt is retried with short backoff until --pe-timeout-s is used up (env PE_ATTEMPT_TIMEOUT_S).")

    parser.add_argument("--face-gate", action=argparse.BooleanOptionalAction, default=True, help="Enable the face-based entry/presence gate. Camera sessions always skip face detection; --no-face-gate also disables it for non-camera sessions.")
    parser.add_argument("--face-detector-onnx", type=str, default=None, help="YuNet ONNX weight for the face-presence gate. Missing -> gate disabled (edits run unconditionally).")
    parser.add_argument("--face-gate-score", type=float, default=0.35, help="Min YuNet confidence to count as a face. Lower = detects motion-blurred faces (fewer transient drops), but more false positives.")
    parser.add_argument("--face-present-min-ratio", type=float, default=0.15, help="Mid-session presence: a detected face counts as 'present' only if its short side is >= this fraction of the frame short side. A too-small/partial face (subject sat down so only the top of the head shows) counts as no-face -> black-hold, instead of letting the model t2v-hallucinate a person. 0 = any face counts. Higher = stricter (black out sooner when the face gets small/far). Normal editing faces measure ~0.35, so 0.15 has a wide margin.")
    parser.add_argument("--face-present-edge-margin", type=float, default=0.0, help="Mid-session presence: a face whose box comes within this fraction of ANY frame border counts as a HALF/partial face (turned/leaned out) -> no-face -> black-hold, so the model never edits a half-face frame (which it fills in as a t2v hallucination). 0 = no edge check (default: disabled -- the face-box edge check false-blacked too eagerly when a face merely neared a border). Set e.g. 0.02 to re-enable a lenient check.")
    parser.add_argument("--face-gate-min-below-ratio", type=float, default=0.20, help="Min fraction of frame HEIGHT that must be below the face (torso room, for garment try-on). Bigger -> stricter: the chin must sit higher in frame (back up, sit taller, or re-aim the camera).")
    parser.add_argument("--face-gate-center-margin", type=float, default=0.35, help="Max |face-center-x - 0.5| (fraction of width) for a SINGLE subject to count as centered. Bigger -> more lenient. SKIPPED entirely when 2+ comparable faces are present (side-by-side people can't be centered). Note: motion/stability is enforced separately by --face-gate-move-eps + --face-gate-settle-drift, so this does not affect the swing-into-frame ghost fix.")
    parser.add_argument("--face-gate-move-eps", type=float, default=0.02, help="Max per-frame face-center movement (fraction of frame) to count as 'still'. Bigger -> tolerates more motion. Pairs with --face-gate-settle-drift (net drift from anchor) so a slow glide can't creep through frame-by-frame. Also requires per-frame face-size change <= 0.5*eps.")
    parser.add_argument("--face-gate-settle-drift", type=float, default=0.05, help="Max net drift of the face center AND size from the settle-streak anchor (fraction of frame). Closes the 'slow continuous glide' hole where every per-frame step is < move-eps but they sum to a big slide (swing-into-frame motion baked into chunk0 -> ghost/duplicate person). Smaller = must hold more still. Complements --face-gate-move-eps (per-frame) + --face-gate-stable-frames (streak length).")
    parser.add_argument("--face-gate-stable-frames", type=int, default=12, help="Consecutive centered+still frames required before editing starts (~24fps send rate, so 12 ≈ 0.5s).")

    parser.add_argument("--online-gate", action=argparse.BooleanOptionalAction, default=True, help="Server-wide master for MID-SESSION monitoring: body-presence black-hold. A session runs it only when its gate_enabled is also true (browser checkbox / start field, default true). Camera sessions always skip face detection; --face-gate controls the face entry/presence checks for non-camera sessions. --no-online-gate disables mid-session monitoring for all sessions.")
    parser.add_argument("--presence-absent-frames", type=int, default=12, help="Consecutive not-present frames (body missing, OR face too small / half-out per --face-present-*) before the output goes black. Small = stop FAST (less T2V leak on a quick sit-down / turn-away); larger = tolerate a brief occlusion / head-turn without black-holding. ~24fps, 12 ≈ 0.5s.")
    parser.add_argument("--presence-return-frames", type=int, default=24, help="Consecutive present (body+face) frames required to LEAVE the black-hold and re-run the startup gate. Separate from --presence-absent-frames so entry stays fast (black out quickly) while exit is well de-bounced: a face flickering through finger gaps while hands cover the face won't bounce no_face<->settling. ~24fps, 24 ≈ 1s.")
    parser.add_argument("--person-count-change-frames", type=int, default=24, help="Consecutive frames a NEW face count must hold before it is accepted. An INCREASE then re-edits (reset chunk0) so people who enter later get edited; a decrease only lowers the baseline. Debounce vs transient miscounts (sway / motion blur / a background face flickering in). Keep this larger than --presence-absent-frames so a brief face loss black-holds instead of faking a 0->1 'new person' re-edit. ~24fps, 24 ≈ 1s.")
    parser.add_argument("--count-face-min-ratio", type=float, default=0.45, help="For person-count-change: a face counts as an additional subject only if its short side is >= this fraction of the MAIN (largest/foreground) face's short side; an absolute floor of 5%% of the frame short side also applies. Excludes far-smaller BACKGROUND people (e.g. a coworker behind the subject) that otherwise flip the count and trigger spurious re-edits. Higher = stricter (ignore more background).")
    parser.add_argument("--person-count-recount", action=argparse.BooleanOptionalAction, default=False, help="Enable the person-count-change re-edit: when the filtered subject count INCREASES and holds for --person-count-change-frames, reset the session (restart chunk0) so late-arriving people get edited. DISABLED by default (count never resets the session). Also requires --online-gate + the session's gate_enabled. Enabling costs a visible reset/re-encode on every count increase.")
    parser.add_argument("--person-detector-onnx", type=str, default=None, help="YOLOv8n ONNX (fixed 320 input) for mid-session body presence and person counting via cv2.dnn. Missing/unloadable -> the body check passes through (always 'present').")
    parser.add_argument("--person-min-area-ratio", type=_unit_interval_arg, default=0.05, help="Minimum visible person-box area divided by full-frame area; smaller boxes count as absent. Default 0.05 (5%%); 0 disables area filtering.")
    parser.add_argument("--person-gate-conf", type=float, default=0.4, help="Min YOLO person-class score to count the person as present.")
    parser.add_argument("--person-check-stride", type=int, default=2, help="Run the person detector every Nth frame during editing (YOLO ~27ms; stride amortizes the cost). Smaller = notices the subject LEAVING sooner, more CPU. During a black-hold the check runs every frame regardless, so return detection is unaffected by the stride.")
    parser.add_argument("--person-body-flip-frames", type=int, default=6, help="Consecutive body-misses before the client reason flips to no_person. Below this, a lone YOLO dip (a hand/object over the face also clips the torso) keeps the current reason -- normally show_full_face -- so the hint doesn't strobe no_face<->no_person. Reason-only de-bounce; the black-hold timing (--presence-absent-frames) is unaffected. ~24fps, 6 ≈ 0.25s. Higher = more reluctant to ever show no_person; 1 = report no_person on the first miss (old behavior).")
    parser.add_argument("--output-quality", default="auto",
                        help="Downlink preview quality: 'auto' (RTT-adaptive) or a fixed 1-100.")
    parser.add_argument("--uplink-codec", choices=["auto", "mjpeg"],
                        default=(env.get("UPLINK_CODEC", "auto") or "auto"),
                        help="Uplink transport. 'mjpeg' forces per-frame JPEG (preserves face consistency; h264 P-frames smear the model input). 'auto' honors browser h264. Default auto.")
    parser.add_argument("--file-uplink-codec", choices=["lossy", "h264-hq", "png"],
                        default=(env.get("FILE_UPLINK_CODEC", "lossy") or "lossy"),
                        help="Uploaded-video uplink (STREAMEDIT_FILE_UPLINK_CODEC). 'png' sends every frame as lossless PNG (~1-1.6 MB/frame, needs LAN bandwidth); 'h264-hq' sends high-bitrate High-profile H.264 (~0.6 bit/px, ~13 Mbps at 704x1280@24, sparse keyframes), overriding --uplink-codec mjpeg; 'lossy' follows --uplink-codec. Camera mode uses --camera-uplink-codec.")
    parser.add_argument("--file-ingest", choices=["browser", "server", "auto"],
                        default=(env.get("FILE_INGEST", "browser") or "browser"),
                        help="Uploaded-video ingest (STREAMEDIT_FILE_INGEST). 'browser' decodes and uplinks frames in the browser; 'server' uploads the original MP4 and decodes it server-side (decord, PyAV for rotated files); 'auto' tries server ingest and falls back to browser uplink when upload/probe fails.")
    parser.add_argument("--file-upload-dir", default=None,
                        help="Directory for uploaded MP4s (default: a private temp dir removed on shutdown).")
    parser.add_argument("--file-upload-max-bytes", type=_positive_int_arg, default=4 * 1024 ** 3,
                        help="Maximum size of one uploaded file.")
    parser.add_argument("--file-upload-capacity-bytes", type=_positive_int_arg, default=16 * 1024 ** 3,
                        help="Total disk budget for pending uploads.")
    parser.add_argument("--file-upload-ttl-s", type=_positive_float_arg, default=1800.0,
                        help="Unclaimed uploads older than this are deleted.")
    parser.add_argument("--file-ingest-decode-threads", type=_nonnegative_int_arg, default=4,
                        help="Decoder threads per server-side ingest (0 = decoder default).")
    parser.add_argument("--camera-uplink-codec", choices=["lossy", "h264-hq", "png"],
                        default=(env.get("CAMERA_UPLINK_CODEC", "lossy") or "lossy"),
                        help="Camera uplink (STREAMEDIT_CAMERA_UPLINK_CODEC). 'png' sends lossless PNG frames (high-bandwidth frames at 480p, ~250 Mbps at 22fps; LAN only; frames are skipped when the browser encoder or socket falls behind). 'h264-hq' sends high-bitrate High-profile H.264 (~0.6 bit/px, sparse keyframes, no adaptive downshift), overriding --uplink-codec mjpeg. 'lossy' keeps the adaptive h264/JPEG uplink.")
    parser.add_argument("--downlink-codec", choices=["auto", "mjpeg"],
                        default=(env.get("DOWNLINK_CODEC", "auto") or "auto"),
                        help="Downlink transport. 'auto' honors browser h264 (saves bandwidth; display-only, does not affect generated identity). 'mjpeg' forces JPEG. Default auto.")
    parser.add_argument("--prompt", type=str, default="Keep the person and scene temporally consistent while applying the requested edit.")
    parser.add_argument("--profile-timings", action=argparse.BooleanOptionalAction, default=False)
    parser.add_argument(
        "--show-pipeline-timeline", type=_bool_arg, nargs="?", const=True, default=False,
        metavar="{true,false}", help="Show the frontend UTC pipeline timeline panel (default hidden).")
    parser.add_argument(
        "--show-latency-breakdown", type=_bool_arg, nargs="?", const=True, default=True,
        metavar="{true,false}", help="Show the frontend end-to-end latency breakdown panel (default shown).")
    parser.add_argument("--kv-reset-frames", type=int, default=600)
    parser.add_argument("--max-temporal-ids", type=int, default=None)
    parser.add_argument("--freeze-kv-on-static", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--static-diff-thresh", type=float, default=0.5)
    parser.add_argument("--preload", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--push-frame-timeout-s", type=float, default=15.0, help="Max seconds a single frame submission may block before releasing the WS session gate.")
    parser.add_argument("--max-inflight-chunks", type=int, default=2, help="Drop incoming frames while this many chunks are already in the pipeline (latency governor; pins display latency to ~N chunk periods). 2 keeps glass-to-glass latency low (~1 chunk) and prevents the session-start init stall from building a frame backlog (the 'ramp-up'); higher values buffer more (smoother under hiccups) at the cost of latency and a startup ramp. 0 disables. Overridable per session via the start payload's max_inflight_chunks.")
    parser.add_argument("--session-close-timeout-s", type=float, default=5.0, help="Best-effort session cleanup timeout during WS teardown.")
    parser.add_argument("--inference-lock-timeout-s", type=float, default=5.0, help="Max seconds to wait for the process-wide inference lock.")

    parser.add_argument("--record-dir", type=str, default=None, help="Directory to record input/output mp4s into (per-session subfolder). Off if unset.")
    parser.add_argument("--record-codec", type=str, default="libx264", help="Recording video codec (PyAV/ffmpeg name).")
    parser.add_argument("--record-bitrate", type=int, default=8_000_000, help="Recording target bitrate in bits/sec.")
    parser.add_argument("--record-segment-seconds", type=int, default=300, help="Roll to a new mp4 segment every N seconds of recorded frames.")
    return parser

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = build_parser()
    args = parser.parse_args(argv)
    # argparse skips the choices check for defaults, which here come from env vars.
    for action in parser._actions:
        value = getattr(args, action.dest, None)
        if action.choices is not None and value is not None and value not in action.choices:
            parser.error(f"{'/'.join(action.option_strings)}: invalid value {value!r} "
                         f"(from environment?); choose from {', '.join(map(str, action.choices))}")
    if args.weights_dir is None:
        parser.error("--weights-dir is required")
    weights = Path(args.weights_dir).expanduser().resolve()
    if not weights.is_dir():
        parser.error(f"--weights-dir does not exist: {weights}")
    args.weights_dir = str(weights)
    if args.wan_ckpt is None:
        for candidate in (
            weights / "WearAct-480p" / "model.safetensors",
            weights / "WearAct-480p" / "diffusion_pytorch_model.safetensors",
            weights / "WearAct-480p" / "model.pt",
            weights / "WearAct_480p" / "model.safetensors",
            weights / "WearAct_480p" / "model.pt",
            weights / "model.safetensors",
            weights / "model.pt",
        ):
            if candidate.is_file():
                args.wan_ckpt = str(candidate)
                break
        else:
            args.wan_ckpt = str(weights / "WearAct-480p" / "model.safetensors")
    if args.face_detector_onnx is None:
        args.face_detector_onnx = str(weights / "detectors" / "face_detection_yunet_2023mar.onnx")
    if args.person_detector_onnx is None:
        args.person_detector_onnx = str(weights / "detectors" / "yolov8n.onnx")
    return args

def main() -> None:
    import logging
    logging.getLogger("torch.utils._sympy.interp").setLevel(logging.ERROR)
    from streamedit.inductor_autotune_fix import install as _install_autotune_fix
    _install_autotune_fix()
    args = parse_args()
    wan_device = None
    if args.wan_vae_encoder_independent:
        import torch
        from streamedit.backends import wan_sp

        wan_device, encoder_device = wan_sp.reserve_vae_encoder_gpu(
            args.vae_encode_device or "cuda:0", args.device)
        args.device = str(wan_device)
        args.vae_encode_device = str(encoder_device)
        torch.cuda.set_device(wan_device)
    if _wan_sequence_parallel(args):
        from streamedit.backends import wan_sp

        args.device = str(wan_sp.init_wan_sequence_parallel(wan_device))
        if not wan_sp.is_main_rank():
            _run_wan_sp_follower(args)
            return
    app = create_app(args)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info", ws_max_size=32 * 1024 * 1024, ws_per_message_deflate=False, loop="auto")


if __name__ == "__main__":
    main()
