"""Persistent request budget with the original reservation semantics."""

import json
import threading
from pathlib import Path

from evaluation.common.io import atomic


class Budget:
    def __init__(self, path, limit):
        self.path, self.limit, self.lock = Path(path), limit, threading.Lock()
        saved = (
            json.loads(self.path.read_text())
            if self.path.exists()
            else {"requests": 0, "limit": limit}
        )
        if saved["limit"] != limit:
            raise ValueError("Existing request limit differs; do not reset budget")
        self.count = saved["requests"]

    def reserve(self):
        with self.lock:
            if self.count >= self.limit:
                raise RuntimeError("request_budget_exhausted")
            self.count += 1
            atomic(self.path, {"requests": self.count, "limit": self.limit})
            return self.count
