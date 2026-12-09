"""Build downloads from the frames actually received by the streaming demo."""
from __future__ import annotations
from streamedit.services.live_exports import live_ready_path
from streamedit.services.local_video import _concat_segments
from fractions import Fraction
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import zipfile
_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()

def _segments(base: Path, prefix: str) -> list[Path]:
    return sorted((p for p in base.glob(f'{prefix}_*.mp4') if re.fullmatch(f'{prefix}_\\d+\\.mp4', p.name)), key=lambda p: int(p.stem.rsplit('_', 1)[1]))

def comparison_inputs(base: Path):
    """Recorded input already includes the browser's sampling, crop and resize."""
    (source, output) = (_segments(base, 'input'), _segments(base, 'output'))
    if not source or not output:
        raise FileNotFoundError('Input/output recording is not ready. Complete an edit first.')
    prompt_file = base / 'prompts.json'
    metadata = json.loads(prompt_file.read_text()) if prompt_file.exists() else {}
    reference_name = metadata.get('ref_image_file')
    reference = base / 'ref_image.png'
    if reference_name:
        reference = base / str(reference_name)
        if reference.resolve().parent != base.resolve():
            raise ValueError('Reference image must belong to this recording')
        if not reference.is_file():
            raise FileNotFoundError('The garment reference recording is missing')
    elif not reference.is_file():
        reference = None
    return (source, output, reference, metadata)

def _frame_format(source: Path, metadata: dict):
    import av
    with av.open(str(source)) as container:
        video = container.streams.video[0]
        (width, height) = (int(video.width), int(video.height))
        rate = video.average_rate or video.base_rate or Fraction(24)
    requested = metadata.get('capture_fps')
    if requested is not None:
        if not math.isfinite(float(requested)) or float(requested) <= 0:
            raise ValueError('Invalid recorded capture FPS')
        rate = Fraction(str(requested)).limit_denominator(100000)
    if width <= 0 or height <= 0 or width % 2 or height % 2 or (rate <= 0):
        raise ValueError('Invalid recorded frame dimensions or rate')
    return (width, height, rate)

def _concat_file(path: Path, videos: list[Path]):
    path.write_text(''.join(("file '" + str(p.resolve()).replace("'", "'\\''") + "'\n" for p in videos)))

def build_comparison(base: Path) -> Path:
    base = Path(base)
    with _LOCKS_GUARD:
        live = live_ready_path(base, 'comparison')
        if live is not None:
            return live
        lock = _LOCKS.setdefault(str(base.resolve()), threading.Lock())
    with lock:
        (source, output, reference, metadata) = comparison_inputs(base)
        (width, height, rate) = _frame_format(source[0], metadata)
        (output_width, output_height, _) = _frame_format(output[0], {})
        canvas_height = max(height, output_height)
        reference_width = max(width, output_width)
        inputs = source + output + ([reference] if reference else [])
        signature = hashlib.sha256(json.dumps({'version': 2, 'width': width, 'height': height, 'fps': str(rate), 'output_width': output_width, 'output_height': output_height, 'geometry': 'native_video_pixels_white_padding', 'crf': 12, 'files': [(str(p), p.stat().st_size, p.stat().st_mtime_ns) for p in inputs]}, sort_keys=True).encode()).hexdigest()
        target = base / 'stream_edit_comparison.mp4'
        sidecar = base / 'stream_edit_comparison.json'
        if target.is_file() and target.stat().st_size and sidecar.is_file():
            try:
                if json.loads(sidecar.read_text()).get('signature') == signature:
                    return target
            except (OSError, ValueError):
                pass
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        fps = f'{rate.numerator}/{rate.denominator}'
        with tempfile.TemporaryDirectory(prefix='.stream_edit_', dir=str(base)) as temporary:
            temp = Path(temporary)
            _concat_file(temp / 'input.ffconcat', source)
            _concat_file(temp / 'output.ffconcat', output)
            command = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-y', '-filter_complex_threads', '1', '-f', 'concat', '-safe', '0', '-i', str(temp / 'input.ffconcat'), '-f', 'concat', '-safe', '0', '-i', str(temp / 'output.ffconcat')]
            source_geometry = f'pad={width}:{canvas_height}:0:(oh-ih)/2:color=white,setsar=1'
            output_geometry = f'pad={output_width}:{canvas_height}:0:(oh-ih)/2:color=white,setsar=1'
            filters = [f'[0:v]setpts=PTS-STARTPTS,fps={fps},{source_geometry}[source]', f'[1:v]setpts=PTS-STARTPTS,fps={fps},{output_geometry}[edited]']
            panels = '[source][edited]'
            if reference:
                command += ['-loop', '1', '-framerate', fps, '-i', str(reference)]
                filters.append(f'[2:v]scale={reference_width}:{canvas_height}:force_original_aspect_ratio=decrease,pad={reference_width}:{canvas_height}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,fps={fps},setpts=PTS-STARTPTS[garment]')
                panels = '[source][garment][edited]'
            filters.append(f'{panels}hstack=inputs={(3 if reference else 2)}:shortest=1[comparison]')
            command += ['-filter_complex', ';'.join(filters), '-map', '[comparison]', '-an', '-c:v', 'libx264', '-threads', '0', '-preset', 'medium', '-crf', '12', '-pix_fmt', 'yuv420p', '-r', fps, '-vsync', 'cfr', '-movflags', '+faststart', str(temp / 'comparison.mp4')]
            encoded = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=900)
            if encoded.returncode:
                raise RuntimeError('Comparison encoding failed: ' + encoded.stderr.decode('utf-8', 'replace')[-1200:])
            if not (temp / 'comparison.mp4').stat().st_size:
                raise RuntimeError('Comparison encoding returned an empty file')
            report = {'signature': signature, 'capture_fps': float(rate), 'fps_fraction': str(rate), 'panel_widths': [width, reference_width, output_width] if reference else [width, output_width], 'panel_height': canvas_height, 'panel_count': 3 if reference else 2, 'input_native_size': [width, height], 'output_native_size': [output_width, output_height], 'video_resized': False, 'encoder': 'libx264', 'crf': 12, 'layout': ['input', 'reference', 'output'] if reference else ['input', 'output'], 'input_segments': [p.name for p in source], 'output_segments': [p.name for p in output], 'ref_image_file': reference.name if reference else None}
            (temp / 'metadata.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
            os.replace(temp / 'comparison.mp4', target)
            os.replace(temp / 'metadata.json', sidecar)
        return target



def build_assets(base: Path) -> Path:
    base = Path(base)
    with _LOCKS_GUARD:
        lock = _LOCKS.setdefault(str(base.resolve()), threading.Lock())
    with lock:
        (source, output, reference, metadata) = comparison_inputs(base)
        (width, height, rate) = _frame_format(source[0], metadata)
        garments = metadata.get('garments') or []
        references = []
        for garment in garments:
            filename = garment.get('ref_image_file')
            if filename:
                image = base / filename
                if image.resolve().parent != base.resolve() or not image.is_file():
                    raise ValueError('Invalid garment reference in camera recording')
                references.append(image)
        inputs = source + output + ([reference] if reference else []) + references
        if garments:
            inputs.append(base / 'prompts.json')
        signature = hashlib.sha256(json.dumps({'version': 3, 'mode': 'assets', 'input_mode': 'recorded_stream_copy', 'width': width, 'height': height, 'fps': str(rate), 'files': [(str(p), p.stat().st_size, p.stat().st_mtime_ns) for p in inputs]}, sort_keys=True).encode()).hexdigest()
        target = base / 'stream_edit_assets.zip'
        sidecar = base / 'stream_edit_assets.json'
        if target.is_file() and target.stat().st_size and sidecar.is_file():
            try:
                if json.loads(sidecar.read_text()).get('signature') == signature:
                    return target
            except (OSError, ValueError):
                pass
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        with tempfile.TemporaryDirectory(prefix='.stream_edit_assets_', dir=str(base)) as temporary:
            temp = Path(temporary)
            _concat_file(temp / 'input.ffconcat', source)
            input_file = temp / 'stream_edit_input.mp4'
            if len(source) == 1:
                shutil.copyfile(source[0], input_file)
            else:
                shapes = [_frame_format(clip, {})[:2] for clip in source]
                if any((shape != shapes[0] for shape in shapes[1:])):
                    raise ValueError('Input dimensions changed within this recording')
                command = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', str(temp / 'input.ffconcat'), '-map', '0:v:0', '-an', '-c:v', 'copy', '-movflags', '+faststart', str(input_file)]
                encoded = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=900)
                if encoded.returncode:
                    raise RuntimeError('Input assembly failed: ' + encoded.stderr.decode('utf-8', 'replace')[-1200:])
            output_file = temp / 'stream_edit_output.mp4'
            shutil.copyfile(build_output(base), output_file)
            with zipfile.ZipFile(temp / 'assets.zip', 'w', compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
                archive.write(input_file, input_file.name)
                if reference:
                    archive.write(reference, 'stream_edit_reference.png')
                archive.write(output_file, output_file.name)
                if garments:
                    archive.writestr('garments.json', json.dumps(garments, ensure_ascii=False, indent=2))
                    for image in references:
                        archive.write(image, 'references/' + image.name)
            report = {'signature': signature, 'capture_fps': float(rate), 'input_width': width, 'input_height': height, 'input_reencoded': False, 'input_timing': 'recorded_timestamps', 'output_reencoded': live_ready_path(base, 'output') is None, 'files': ['stream_edit_input.mp4'] + (['stream_edit_reference.png'] if reference else []) + ['stream_edit_output.mp4']}
            (temp / 'metadata.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
            os.replace(temp / 'assets.zip', target)
            os.replace(temp / 'metadata.json', sidecar)
        return target


_OUTPUT_LOCKS = {}
_OUTPUT_LOCKS_GUARD = threading.Lock()
def build_output(base: Path) -> Path:
    base = Path(base)
    with _OUTPUT_LOCKS_GUARD:
        lock = _OUTPUT_LOCKS.setdefault(str(base.resolve()), threading.Lock())
    with lock:
        live = live_ready_path(base, 'output')
        if live is not None:
            return live
        segments = _segments(base, 'output')
        if not segments:
            raise RuntimeError('No output recording is available')
        if len(segments) == 1:
            return segments[0]
        signature = hashlib.sha256(json.dumps([(p.name, p.stat().st_size, p.stat().st_mtime_ns) for p in segments]).encode()).hexdigest()
        target, sidecar = base / 'stream_edit_output.mp4', base / 'stream_edit_output.json'
        try:
            if target.is_file() and target.stat().st_size and json.loads(sidecar.read_text()).get('signature') == signature:
                return target
        except (OSError, ValueError):
            pass
        with tempfile.TemporaryDirectory(prefix='plain-output-', dir=base) as temporary:
            output = Path(temporary) / 'output.mp4'
            errors = []
            _concat_segments(base, 'output', output, errors)
            if errors:
                raise RuntimeError('Output concatenation failed: ' + str(errors))
            if not output.is_file() or not output.stat().st_size:
                raise RuntimeError('Output concatenation returned an empty file')
            os.replace(output, target)
            sidecar.write_text(json.dumps({'signature': signature, 'reencoded': False}))
        return target
