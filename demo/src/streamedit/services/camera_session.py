"""Assemble all garment results from one uninterrupted camera turn."""
from __future__ import annotations
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from streamedit.services.comparison_download import _concat_file, _frame_format, _segments, build_comparison, build_output, comparison_inputs
from streamedit.services.live_exports import recording_fingerprint

def _retain(source: Path, target: Path):
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)

def _join(clips, target):
    import imageio_ffmpeg
    geometry = [_frame_format(p, {}) for p in clips]
    if any((item != geometry[0] for item in geometry[1:])):
        raise ValueError('Camera result geometry or frame rate changed within the turn')
    with tempfile.TemporaryDirectory(prefix='.camera-join-', dir=target.parent) as directory:
        temp = Path(directory)
        _concat_file(temp / 'clips.ffconcat', clips)
        result = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', str(temp / 'clips.ffconcat'), '-map', '0:v:0', '-an', '-c:v', 'copy', '-movflags', '+faststart', str(temp / 'joined.mp4')], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=900)
        if result.returncode:
            raise RuntimeError('Could not assemble camera results: ' + result.stderr.decode(errors='replace')[-1000:])
        (temp / 'joined.mp4').replace(target)

def combine_camera_recordings(recordings: list[Path], target: Path) -> Path:
    parts = [Path(p) for p in recordings if _segments(Path(p), 'output')]
    if not parts:
        raise FileNotFoundError('No completed camera result exists')
    target = Path(target)
    target.mkdir(parents=True, exist_ok=True)
    counters = {'input': 0, 'output': 0}
    (garments, comparisons, outputs) = ([], [], [])
    first_metadata = None
    for (index, part) in enumerate(parts, 1):
        (_, _, reference, metadata) = comparison_inputs(part)
        if first_metadata is None:
            first_metadata = dict(metadata)
        comparisons.append(build_comparison(part))
        outputs.append(build_output(part))
        garment = {'index': index, 'raw_prompt': metadata.get('raw_prompt'), 'caption': metadata.get('caption'), 'ref_image_file': None}
        if reference is not None:
            name = f'reference_{index:04d}.png'
            _retain(reference, target / name)
            garment['ref_image_file'] = name
            if index == 1:
                _retain(reference, target / 'ref_image.png')
        garments.append(garment)
        for kind in counters:
            for segment in _segments(part, kind):
                _retain(segment, target / f'{kind}_{counters[kind]:04d}.mp4')
                counters[kind] += 1
    metadata = {**first_metadata, 'camera_session': True, 'garments': garments, 'ref_image_file': 'ref_image.png' if (target / 'ref_image.png').is_file() else None}
    (target / 'prompts.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2))
    if (parts[0] / 'session.json').is_file():
        shutil.copy2(parts[0] / 'session.json', target / 'session.json')
    _join(outputs, target / 'stream_edit_output.mp4')
    _join(comparisons, target / 'stream_edit_comparison.mp4')
    files = {name: (target / name).stat().st_size for name in ('stream_edit_output.mp4', 'stream_edit_comparison.mp4')}
    report = {'version': 2, 'source_signature': recording_fingerprint(target), 'files': files, 'garment_count': len(garments), 'mode': 'camera_session_concat'}
    (target / 'stream_edit_live.json').write_text(json.dumps(report))
    return target
