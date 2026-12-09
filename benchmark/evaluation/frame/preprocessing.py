"""Bounded extraction of timestamp-selected evidence and verified resume."""

import json
import threading
import time
from pathlib import Path

from evaluation.common.io import atomic, sha
from evaluation.frame import protocol


class FramePreprocessor:
    def __init__(self, workers=2, decode_threads=1):
        self.slots = threading.BoundedSemaphore(workers)
        self.decode_threads = decode_threads

    def prepare(self, case, directory, signature):
        directory = Path(directory)
        directory.mkdir(parents=True, exist_ok=True)
        paths = [[directory / f"{name}_{j}.png" for j in range(3)] for name in ("source", "result")]
        validation = directory / "validation.json"
        start = time.monotonic()
        timing = {"id": case["id"], "cache_hit": False}
        if validation.exists():
            record = json.loads(validation.read_text())
            if (
                record.get("signature") == signature
                and record.get("sampling") == case["sampling"]
                and all(
                    p.is_file() and sha(p) == record.get("images", {}).get(p.name)
                    for group in paths
                    for p in group
                )
            ):
                timing.update(cache_hit=True, total_seconds=time.monotonic() - start)
                return paths, timing
        queued = time.monotonic()
        with self.slots:
            timing["queue_seconds"] = time.monotonic() - queued
            for group in paths:
                for path in group:
                    path.unlink(missing_ok=True)
            for name, video in (("source", case["source"]), ("result", case["output"])):
                stage = time.monotonic()
                protocol.extract_frames(
                    video,
                    case["sampling"][name + "_frame_indices"],
                    directory,
                    name,
                    threads=self.decode_threads,
                )
                timing[name + "_extract_seconds"] = time.monotonic() - stage
            atomic(
                validation,
                dict(
                    signature=signature,
                    sampling=case["sampling"],
                    images={p.name: sha(p) for group in paths for p in group},
                ),
            )
        timing["total_seconds"] = time.monotonic() - start
        return paths, timing
