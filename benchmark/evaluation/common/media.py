"""Shared media probing, encoding and materialization."""

import argparse
import base64
import hashlib
import io
import json
import math
import shutil
import subprocess
from functools import partial
from pathlib import Path


def _parse_image_limit(edge, value):
    try:
        pixels = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("Expected a positive pixel count") from exc
    if pixels < 1:
        raise argparse.ArgumentTypeError("Expected a positive pixel count")
    return {f"max_{edge}_edge": pixels}


def add_api_image_size_arguments(parser):
    limits = parser.add_mutually_exclusive_group()
    for edge in ("short", "long"):
        limits.add_argument(
            f"--api-max-{edge}-edge",
            dest="api_image_size",
            type=partial(_parse_image_limit, edge),
            metavar="PX",
            help=f"Cap the {edge} edge of API images in pixels; default: original size",
        )
    parser.set_defaults(api_image_size={})


def image_scale(size, max_long_edge=None, *, max_short_edge=None):
    if max_short_edge is not None:
        return min(1.0, max_short_edge / min(size))
    if max_long_edge is not None:
        return min(1.0, max_long_edge / max(size))
    return 1.0


def probe(path):
    if shutil.which("ffprobe") is None:
        import av

        with av.open(str(path)) as container:
            stream = container.streams.video[0]
            duration = (
                float(stream.duration * stream.time_base)
                if stream.duration is not None
                else container.duration / av.time_base
                if container.duration is not None
                else None
            )
            if duration is None or not math.isfinite(duration) or duration <= 0:
                raise ValueError("Invalid video duration")
            return {
                "duration_seconds": duration,
                "width": stream.width,
                "height": stream.height,
                "avg_frame_rate": str(stream.average_rate) if stream.average_rate else None,
                "probe_backend": "PyAV",
            }
    data = json.loads(
        subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height,duration,avg_frame_rate:format=duration",
                "-of",
                "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=120,
        ).stdout
    )
    stream = data["streams"][0]
    raw = stream.get("duration")
    if raw in (None, "", "N/A"):
        raw = data.get("format", {}).get("duration")
    duration = float(raw)
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("Invalid video duration")
    return {
        "duration_seconds": duration,
        "width": int(stream["width"]),
        "height": int(stream["height"]),
        "avg_frame_rate": stream.get("avg_frame_rate"),
    }


def image_content(path, max_long_edge=None, *, max_short_edge=None):
    from PIL import Image

    with Image.open(path) as image:
        image = image.convert("RGB")
        if max_long_edge is not None:
            image.thumbnail((max_long_edge, max_long_edge))
        elif max_short_edge is not None:
            ratio = image_scale(image.size, max_short_edge=max_short_edge)
            image.thumbnail(tuple(max(1, round(side * ratio)) for side in image.size))
        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", quality=90)
    return {
        "image_url": {
            "url": "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()
        }
    }


def materialize(uri):
    if '://' in str(uri):
        raise ValueError('Only local media paths are supported')
    path = Path(uri)
    if not path.is_file() or not path.stat().st_size:
        raise ValueError('Missing or empty media file: ' + str(path))
    return path
