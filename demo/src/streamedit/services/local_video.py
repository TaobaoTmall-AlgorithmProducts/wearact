"""Local MP4 segment helpers shared by recording and download paths."""
from __future__ import annotations
import re

import subprocess

from pathlib import Path

_SEGMENT_RE = re.compile('^(\\w+)_(\\d+)\\.mp4$')

def _segments(base: Path, prefix: str) -> list[Path]:
    found = []
    for path in base.glob(f'{prefix}_*.mp4'):
        match = _SEGMENT_RE.fullmatch(path.name)
        if match and match.group(1) == prefix:
            found.append((int(match.group(2)), path))
    return [path for (_, path) in sorted(found)]

def _concat_segments(base: Path, prefix: str, target: Path, errors: list[str]) -> Path | None:
    segments = _segments(base, prefix)
    if not segments:
        return None
    try:
        if len(segments) == 1:
            return segments[0] if segments[0].stat().st_size else None
        list_file = target.with_suffix('.ffconcat')
        list_file.write_text(''.join(("file '" + str(p.resolve()).replace("'", "'\\''") + "'\n" for p in segments)), encoding='utf-8')
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        proc = subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', str(list_file), '-c', 'copy', '-movflags', '+faststart', str(target)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=900, check=False)
        if proc.returncode:
            raise RuntimeError(proc.stderr.decode('utf-8', 'replace')[-600:])
        if target.stat().st_size:
            return target
        raise RuntimeError('empty output')
    except Exception as error:
        errors.append(f'{prefix}: {error}')
        return None
