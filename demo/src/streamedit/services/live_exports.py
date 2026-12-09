"""Encode downloadable output and comparison while generated frames arrive.

All assembly and encoding run on one bounded CPU worker. Model, wire frames and
raw recordings remain untouched; a backlog falls back to asynchronous prebuild.
"""
from __future__ import annotations
from collections import OrderedDict
from fractions import Fraction
import hashlib
import json
import os
from pathlib import Path
import queue
import threading
import time
from PIL import Image, ImageOps

def recording_fingerprint(base: Path) -> str:
    files = []
    for prefix in ('input', 'output'):
        for path in sorted(base.glob(prefix + '_*.mp4')):
            if path.stem.rsplit('_', 1)[-1].isdigit():
                files.append(path)
    files += [p for p in (base / 'ref_image.png', base / 'prompts.json') if p.is_file()]
    return hashlib.sha256(json.dumps([(p.name, p.stat().st_size, p.stat().st_mtime_ns) for p in files], sort_keys=True).encode()).hexdigest()

def live_ready_path(base: Path, kind: str) -> Path | None:
    try:
        report = json.loads((base / 'stream_edit_live.json').read_text())
        if report['version'] != 2 or report['source_signature'] != recording_fingerprint(base):
            return None
        name = {'output': 'stream_edit_output.mp4', 'comparison': 'stream_edit_comparison.mp4'}[kind]
        path = base / name
        return path if path.is_file() and path.stat().st_size == report['files'][name] else None
    except (OSError, ValueError, KeyError):
        return None

class LiveVideoExports:

    def __init__(self, base: Path, fps: float, reference: Image.Image | None, *, input_limit: int=128, queue_limit: int=48):
        self.base = Path(base)
        self.rate = Fraction(str(fps)).limit_denominator(100000)
        if self.rate <= 0:
            raise ValueError('Invalid recording FPS')
        self.reference = reference.copy().convert('RGB') if reference is not None else None
        self.inputs = OrderedDict()
        self.input_limit = input_limit
        self.input_lock = threading.Lock()
        self.queue = queue.Queue(maxsize=queue_limit)
        self.error = None
        self.comparison_error = None
        self.comparison_written = 0
        self.submitted = 0
        self.written = 0
        self.max_queue_depth = 0
        self.encode_seconds = 0.0
        self.finalize_seconds = 0.0
        self._stopping = threading.Event()
        self._thread = threading.Thread(target=self._run, name='live-video-exports', daemon=True)
        self._thread.start()

    @staticmethod
    def _key(timestamp):
        return round(float(timestamp) * 1000)

    def submit_input(self, image: Image.Image, timestamp: float):
        if self.error or self._stopping.is_set():
            return
        with self.input_lock:
            self.inputs[self._key(timestamp)] = image
            while len(self.inputs) > self.input_limit:
                self.inputs.popitem(last=False)

    def submit_output(self, image: Image.Image, timestamp: float):
        if self.error or self._stopping.is_set():
            return
        self.submitted += 1
        with self.input_lock:
            key = self._key(timestamp)
            source = self.inputs.pop(key, None)
            for stale in [k for k in self.inputs if k < key]:
                self.inputs.pop(stale, None)
        if source is None:
            self.comparison_error = 'Source frame for live comparison is missing'
        try:
            self.queue.put_nowait((source, image))
            self.max_queue_depth = max(self.max_queue_depth, self.queue.qsize())
        except queue.Full:
            self.error = 'Live export queue reached its bounded capacity'

    def _open(self, name, size):
        import av
        container = av.open(str(self.base / ('.' + name + '.part.mp4')), 'w')
        stream = container.add_stream('libx264', rate=self.rate)
        (stream.width, stream.height) = size
        stream.pix_fmt = 'yuv420p'
        stream.codec_context.thread_count = 2 if name == 'output' else 4
        stream.options = {'crf': '12', 'preset': 'veryfast', 'tune': 'zerolatency'}
        return (container, stream)

    def _run(self):
        import av
        writers = {}
        try:
            garment = None
            while True:
                try:
                    pair = self.queue.get(timeout=0.2)
                except queue.Empty:
                    if self._stopping.is_set():
                        break
                    continue
                if pair is None:
                    break
                if self.error:
                    continue
                started = time.perf_counter()
                (source, output) = pair
                output = output.convert('RGB')
                if 'output' not in writers:
                    writers['output'] = self._open('output', output.size)
                (container, stream) = writers['output']
                if (stream.width, stream.height) != output.size:
                    raise ValueError('Output dimensions changed during recording')
                frame = av.VideoFrame.from_image(output).reformat(format='yuv420p')
                frame.pts = self.written
                frame.time_base = Fraction(self.rate.denominator, self.rate.numerator)
                for packet in stream.encode(frame):
                    container.mux(packet)
                self.written += 1
                if source is not None and (not self.comparison_error):
                    try:
                        source = source.convert('RGB')
                        height = max(source.height, output.height)
                        garment_width = max(source.width, output.width) if self.reference is not None else 0
                        width = source.width + garment_width + output.width
                        if 'comparison' not in writers:
                            writers['comparison'] = self._open('comparison', (width, height))
                            if self.reference is not None:
                                garment = ImageOps.contain(self.reference, (garment_width, height), Image.Resampling.LANCZOS)
                        (container, stream) = writers['comparison']
                        if (stream.width, stream.height) != (width, height):
                            raise ValueError('Comparison dimensions changed during recording')
                        comparison = Image.new('RGB', (width, height), 'white')
                        comparison.paste(source, (0, (height - source.height) // 2))
                        if garment is not None:
                            comparison.paste(garment, (source.width + (garment_width - garment.width) // 2, (height - garment.height) // 2))
                        comparison.paste(output, (source.width + garment_width, (height - output.height) // 2))
                        frame = av.VideoFrame.from_image(comparison).reformat(format='yuv420p')
                        frame.pts = self.comparison_written
                        frame.time_base = Fraction(self.rate.denominator, self.rate.numerator)
                        for packet in stream.encode(frame):
                            container.mux(packet)
                        self.comparison_written += 1
                    except Exception as error:
                        self.comparison_error = f'Live comparison failed: {error!r}'
                self.encode_seconds += time.perf_counter() - started
        except Exception as error:
            self.error = f'Live encoding failed: {error!r}'
        finally:
            for (name, (container, stream)) in writers.items():
                try:
                    for packet in stream.encode():
                        container.mux(packet)
                    container.close()
                except Exception as error:
                    if name == 'output':
                        self.error = f'Live output close failed: {error!r}'
                    else:
                        self.comparison_error = f'Live comparison close failed: {error!r}'
            with self.input_lock:
                self.inputs.clear()

    def stop(self, expected_frames: int, timeout: float=30.0) -> bool:
        started = time.perf_counter()
        self._stopping.set()
        try:
            self.queue.put_nowait(None)
        except queue.Full:
            pass
        self._thread.join(timeout)
        if self._thread.is_alive():
            self.error = 'Live export finalization timed out'
        output_complete = not self.error and self.written == expected_frames and (self.written > 0)
        comparison_complete = output_complete and (not self.comparison_error) and (self.comparison_written == expected_frames)
        complete = output_complete and comparison_complete
        if output_complete:
            files = {}
            for name in ('output', 'comparison') if comparison_complete else ('output',):
                path = self.base / ('stream_edit_' + name + '.mp4')
                os.replace(self.base / ('.' + name + '.part.mp4'), path)
                files[path.name] = path.stat().st_size
            report = {'version': 2, 'source_signature': recording_fingerprint(self.base), 'frames': self.written, 'fps': float(self.rate), 'files': files, 'mode': 'during_playback'}
            temporary = self.base / '.stream_edit_live.json.tmp'
            temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2))
            os.replace(temporary, self.base / 'stream_edit_live.json')
        self.finalize_seconds = time.perf_counter() - started
        return complete

    def snapshot(self):
        return {'mode': 'during_playback', 'frames_submitted': self.submitted, 'frames_encoded': self.written, 'max_queue_depth': self.max_queue_depth, 'encode_seconds': round(self.encode_seconds, 3), 'finalize_seconds': round(self.finalize_seconds, 3), 'error': self.error, 'comparison_frames': self.comparison_written, 'comparison_error': self.comparison_error}
