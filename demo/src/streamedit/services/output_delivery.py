"""Encode returned model chunks progressively, without changing model chunks."""
import asyncio
import time


async def output_packets(frames, *, h264, encode_jpegs, quality, mode, timing):
    """Yield (index, wire, key) in order; one encoder call may run at a time.

    The original batch path is retained for paired measurements. Each incremental
    call owns its input until the thread returns; cancellation queues no further
    work. The session's encoder must not be shared with another sender.
    """
    timing['encode_ms'] = 0.0
    raw = not isinstance(frames[0], (bytes, bytearray))
    groups = [frames] if mode == 'batch' else ([frame] for frame in frames)
    index = 0
    for group in groups:
        started = time.perf_counter()
        if not raw:
            packets = [(frame, False) for frame in group]
        elif h264 is not None:
            packets = await asyncio.to_thread(h264.encode, group)
        else:
            packets = [(packet, False) for packet in
                       await asyncio.to_thread(encode_jpegs, group, quality)]
        timing['encode_ms'] += (time.perf_counter() - started) * 1000
        if len(packets) != len(group):
            raise RuntimeError(f'Output codec returned {len(packets)} packets for {len(group)} frames; '
                               'low-latency one-packet-per-frame output is required')
        for wire, key in packets:
            yield index, wire, key
            index += 1
