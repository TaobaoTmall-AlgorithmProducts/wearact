"""Select paired observations using decoded presentation timestamps, never FPS ratios."""

import bisect
import json
import math
import statistics
import subprocess

TIMESTAMP_ROUNDING_SECONDS = 1e-6


def _positive(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) and number > 0 else None


def timeline_from_probe(data):
    frames = data.get("frames", [])
    if len(frames) < 3:
        raise ValueError("At least three decoded video frames are required")
    timestamps = []
    for frame in frames:
        try:
            timestamp = float(frame["best_effort_timestamp_time"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("Every decoded frame must have a presentation timestamp") from exc
        if not math.isfinite(timestamp) or (timestamps and timestamp <= timestamps[-1]):
            raise ValueError("Video presentation timestamps must be finite and strictly increasing")
        timestamps.append(timestamp)
    origin = timestamps[0]
    relative = [t - origin for t in timestamps]
    last = frames[-1]
    terminal_duration = _positive(last.get("duration_time")) or _positive(
        last.get("pkt_duration_time")
    )
    if terminal_duration is None:
        stream = data.get("streams", [{}])[0]
        stream_duration = _positive(stream.get("duration"))
        try:
            stream_start = float(stream.get("start_time", origin))
        except (TypeError, ValueError):
            stream_start = origin
        if stream_duration is not None and math.isfinite(stream_start):
            terminal_duration = _positive(stream_start + stream_duration - timestamps[-1])
    if terminal_duration is None:
        terminal_duration = timestamps[-1] - timestamps[-2]
    return dict(
        start_pts_seconds=origin,
        duration_seconds=relative[-1] + terminal_duration,
        terminal_frame_duration_seconds=terminal_duration,
        frame_interval_seconds=statistics.median(b - a for a, b in zip(timestamps, timestamps[1:])),
        frame_count=len(frames),
        timestamps_seconds=relative,
    )


def probe_timeline(video, threads=1):
    completed = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-threads",
            str(threads),
            "-select_streams",
            "v:0",
            "-show_frames",
            "-show_streams",
            "-show_entries",
            "frame=best_effort_timestamp_time,duration_time,pkt_duration_time:stream=start_time,duration",
            "-of",
            "json",
            str(video),
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=600,
    )
    if completed.stderr.strip():
        raise ValueError(f"Video decoding reported errors: {completed.stderr.strip()[:1000]}")
    return timeline_from_probe(json.loads(completed.stdout))


def select_timestamps(duration, benchmark):
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("Invalid source video duration")
    if benchmark not in ("short_diversity", "long_video"):
        raise ValueError("Unknown timestamp sampling benchmark")
    length = min(duration, 5.0) if benchmark == "long_video" else duration
    start = duration - length
    return [start + (j + 0.5) * length / 3 for j in range(3)]


def nearest_frames(timeline, targets):
    timestamps = timeline["timestamps_seconds"]
    tolerance = timeline["frame_interval_seconds"] + TIMESTAMP_ROUNDING_SECONDS
    chosen = []
    for target in targets:
        if not math.isfinite(target) or target < 0 or target >= timeline["duration_seconds"]:
            raise ValueError(f"Sampling timestamp {target} is outside video coverage")
        position = bisect.bisect_left(timestamps, target)
        candidates = [i for i in (position - 1, position) if 0 <= i < len(timestamps)]
        index = candidates[0]
        # At ffprobe's microsecond precision, a tie selects the earlier frame.
        for candidate in candidates[1:]:
            if (
                abs(timestamps[candidate] - target)
                < abs(timestamps[index] - target) - TIMESTAMP_ROUNDING_SECONDS
            ):
                index = candidate
        offset = abs(timestamps[index] - target)
        if offset > tolerance:
            raise ValueError(
                f"Nearest frame too far from sampling timestamp {target:.6f}s: "
                f"actual={timestamps[index]:.6f}s, offset={offset:.6f}s, "
                f"tolerance={tolerance:.6f}s"
            )
        chosen.append(index)
    if len(set(chosen)) != len(targets):
        raise ValueError("Sampling timestamps must resolve to three distinct video frames")
    return chosen


def align_timelines(source, result, benchmark):
    targets = select_timestamps(source["duration_seconds"], benchmark)
    indices = {}
    for name, timeline in (("source", source), ("result", result)):
        try:
            indices[name] = nearest_frames(timeline, targets)
        except ValueError as exc:
            raise ValueError(f"{name}: {exc}") from exc
    samples = []
    for j, target in enumerate(targets):
        sample = {"timestamp_seconds": target}
        for name, timeline in (("source", source), ("result", result)):
            index = indices[name][j]
            actual = timeline["timestamps_seconds"][index]
            sample[name + "_frame_index"] = index
            sample[name + "_timestamp_seconds"] = actual
            sample[name + "_offset_seconds"] = actual - target
        sample["pair_time_difference_seconds"] = (
            sample["result_timestamp_seconds"] - sample["source_timestamp_seconds"]
        )
        samples.append(sample)
    return dict(
        timestamps_seconds=targets,
        source_frame_indices=indices["source"],
        result_frame_indices=indices["result"],
        source_duration_seconds=source["duration_seconds"],
        result_duration_seconds=result["duration_seconds"],
        source_start_pts_seconds=source["start_pts_seconds"],
        result_start_pts_seconds=result["start_pts_seconds"],
        frame_offset_tolerances_seconds={
            name: timeline["frame_interval_seconds"] + TIMESTAMP_ROUNDING_SECONDS
            for name, timeline in (("source", source), ("result", result))
        },
        samples=samples,
    )
