"""Shared ID contracts. Loading catalogs never opens media or calls an API."""

import sys
from pathlib import Path

from evaluation.common.io import digest as digest
from evaluation.common.io import read_jsonl_values
from evaluation.common.io import write_jsonl as write_jsonl
from evaluation.common.paths import ROOT as ROOT

BENCHMARKS = ("short_diversity", "long_video", "interaction")


def read_jsonl(path):
    rows = read_jsonl_values(path)
    if not rows or any(not isinstance(r, dict) for r in rows):
        raise ValueError(f"Expected nonempty JSON objects: {path}")
    return rows


def media_path(value, base):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Nonempty media path required")
    if "://" in value:
        raise ValueError("Only local media paths are supported")
    return str((Path(base) / value).resolve())


def select_names(value):
    names = list(BENCHMARKS) if value == "all" else value.split(",")
    if not names or len(names) != len(set(names)) or set(names) - set(BENCHMARKS):
        raise ValueError("Choose all or comma-separated unique names: " + ",".join(BENCHMARKS))
    return names


def task_files(path):
    path = Path(path).resolve()
    if path.is_file():
        return [path]
    file = path if path.suffix == ".jsonl" else path / "tasks.jsonl"
    if not file.is_file():
        raise FileNotFoundError(file)
    return [file]


def task_rows(path):
    """Read the single authoritative JSONL, directly or from its directory."""
    for file in task_files(path):
        yield from read_jsonl(file)


def load_tasks(path):
    """Task JSONL is the source of truth; never reload bundled benchmarks here."""
    path = Path(path).resolve()
    result = []
    counters = {n: 0 for n in BENCHMARKS}
    seen = set()
    for file, row in ((f, r) for f in task_files(path) for r in read_jsonl(f)):
        key, kind = row.get("id"), row.get("type")
        if (
            kind not in BENCHMARKS
            or not isinstance(key, str)
            or not key.startswith(kind + "_")
            or key in seen
        ):
            raise ValueError(f"Invalid type/duplicate or incompatible id: {key!r}")
        seen.add(key)
        name = kind
        prompt, config = row.get("prompt"), row.get("config")
        if not isinstance(prompt, str) or not prompt.strip() or not isinstance(config, dict):
            raise ValueError(f"Prompt and config required: {key}")
        refs = row.get("reference_images")
        if not isinstance(refs, list) or not refs:
            raise ValueError(f"Reference images required: {key}")
        source = media_path(row.get("source_video"), file.parent)
        refs = [media_path(v, file.parent) for v in refs]
        index = counters[name]
        counters[name] += 1
        if name == "interaction":
            native = dict(row.get("evaluation", {}).get("benchmark_row", {}))
            if not native.get("events"):
                raise ValueError(
                    f"Frozen interaction events required in evaluation.benchmark_row: {key}"
                )
            native.update(
                annotation_id=key,
                source_video=source,
                reference_images=refs,
                edit_prompt=prompt,
            )
        else:
            native = dict(
                index=index, benchmark_id=key, src_video=source, src_ref_images=refs, prompt=prompt
            )
        result.append(
            dict(
                id=key,
                type=kind,
                original_id=row.get("original_id", key),
                index=index,
                source_video=source,
                reference_images=refs,
                prompt=prompt,
                config=config,
                generation_condition=config.get("generation_condition", "unspecified"),
                benchmark_row=native,
            )
        )
    return result


def join_outputs(all_rows, names, outputs_path, check_file_count=True):
    known = {r["id"] for r in all_rows}
    selected = [r for r in all_rows if r["type"] in names]
    lookup = {}
    for row in read_jsonl(outputs_path):
        key = row.get("id")
        if not isinstance(key, str) or key not in known:
            raise ValueError(f"Unknown/missing output ID: {key!r}")
        if key in lookup:
            raise ValueError(f"Duplicate output ID: {key}")
        lookup[key] = media_path(row.get("output_video"), Path(outputs_path).resolve().parent)
    expected = len(selected)
    selected = [r for r in selected if r["id"] in lookup]
    if not check_file_count:
        print(
            "WARNING: 测试模式：已关闭 95% 数据匹配率检查，仅评测按 id 匹配到的数据。",
            file=sys.stderr,
        )
    if not selected:
        raise ValueError("No model outputs match the selected benchmark IDs")
    if check_file_count and len(selected) * 100 < expected * 95:
        raise ValueError(
            f"Matched {len(selected)}/{expected} selected outputs ({len(selected) / expected:.2%}); "
            "at least 95% required. For testing only, use --check-file-count false."
        )
    for row in selected:
        if lookup[row["id"]] == row["source_video"]:
            raise ValueError(f"Source cannot be used as generated output: {row['id']}")
    return selected, lookup
