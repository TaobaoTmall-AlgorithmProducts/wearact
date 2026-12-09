"""Shared serialization with explicit policies for each result writer."""

import hashlib
import json
from pathlib import Path


def read_jsonl_values(path):
    # Intentionally leave schema validation and its error messages to callers.
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def write_jsonl(path, rows):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "".join(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n" for row in rows)
    )


def atomic(path, value, *, allow_nan=False, replace_suffix=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    suffix = ".tmp" if replace_suffix else path.suffix + ".tmp"
    temporary = path.with_suffix(suffix)
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=allow_nan))
    temporary.replace(path)


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode()
    ).hexdigest()


def sha(path):
    value = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()
