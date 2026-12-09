#!/usr/bin/env python3
"""Download a WearAct-Bench dataset snapshot from Hugging Face or ModelScope and validate its local media layout."""

import argparse
from collections import Counter
from pathlib import Path
import sys

BENCH_ROOT = Path(__file__).resolve().parent
if str(BENCH_ROOT) not in sys.path:
    sys.path.insert(0, str(BENCH_ROOT))

from evaluation.common.tasks import load_tasks
from evaluation.interaction.core import validate_benchmark


DEFAULT_HF_DATASET_REPO = "TaobaoTmall-AlgorithmProducts/WearAct-Bench"
DEFAULT_MS_DATASET_REPO = "TaoTianGroup/WearAct-Bench"


def validate_manifest(folder: Path, filename: str) -> tuple[int, Counter]:
    tasks = load_tasks(folder / filename)
    for task in tasks:
        for value in [task["source_video"], *task["reference_images"]]:
            path = Path(value)
            if not path.is_relative_to(folder) or not path.is_file():
                raise ValueError(f"{task['id']}: missing or out-of-snapshot media: {path}")

    interaction_rows = [
        task["benchmark_row"] for task in tasks if task["type"] == "interaction"
    ]
    if interaction_rows:
        validate_benchmark(interaction_rows)
    return len(tasks), Counter(task["type"] for task in tasks)


def validate_snapshot(folder: Path) -> tuple[int, Counter]:
    count, counts = validate_manifest(folder, "tasks.jsonl")
    english = folder / "tasks.en.jsonl"
    if english.exists():
        en_count, _ = validate_manifest(folder, english.name)
        if en_count != count:
            raise ValueError("English and Chinese manifest counts differ")
        from evaluation.common.tasks import read_jsonl
        chinese_rows = {row["id"]: row for row in read_jsonl(folder / "tasks.jsonl")}
        english_rows = {row["id"]: row for row in read_jsonl(english)}
        if chinese_rows.keys() != english_rows.keys():
            raise ValueError("English and Chinese manifest IDs differ")
        for key, row in chinese_rows.items():
            if {k: v for k, v in row.items() if k != "prompt"} != {k: v for k, v in english_rows[key].items() if k != "prompt"}:
                raise ValueError(f"English manifest differs beyond prompt: {key}")
    return count, counts


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--hub",
        choices=["hf", "modelscope"],
        default="hf",
        help="Dataset hub source: 'hf' (Hugging Face, international) or 'modelscope' (Mainland China mirror).",
    )
    parser.add_argument(
        "--repo-id",
        default=None,
        help=f"Dataset repository ID (default: {DEFAULT_HF_DATASET_REPO} for hf, {DEFAULT_MS_DATASET_REPO} for modelscope)",
    )
    parser.add_argument("--revision", help="Optional dataset tag, branch, or commit")
    parser.add_argument("--output", type=Path, default=Path("wearact-bench"))
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Only validate an already-downloaded --output folder without network calls.",
    )
    args = parser.parse_args()

    folder = args.output.expanduser().resolve()
    if not args.verify_only:
        allow = ["README.md", "tasks.jsonl", "tasks.en.jsonl", "media/**"]
        repo_id = args.repo_id or (DEFAULT_MS_DATASET_REPO if args.hub == "modelscope" else DEFAULT_HF_DATASET_REPO)
        if args.hub == "modelscope":
            try:
                from modelscope.hub.snapshot_download import snapshot_download as ms_snapshot_download
            except ImportError as exc:
                raise SystemExit(
                    "Install modelscope (`pip install modelscope`) to download from ModelScope."
                ) from exc
            # ModelScope extract_root_from_patterns skips root files when mixed with subdir globs (media/**).
            root_allow = [p for p in allow if "/" not in p]
            subdir_allow = [p for p in allow if "/" in p]
            for pattern_group in ([root_allow, subdir_allow] if (root_allow and subdir_allow) else [allow]):
                ms_snapshot_download(
                    model_id=repo_id,
                    repo_type="dataset",
                    revision=args.revision,
                    local_dir=str(folder),
                    allow_patterns=pattern_group,
                )
            folder = folder.resolve()
        else:
            try:
                from huggingface_hub import snapshot_download as hf_snapshot_download
            except ImportError as exc:
                raise SystemExit(
                    "Install huggingface_hub (`pip install -r requirements.txt`) to download from Hugging Face."
                ) from exc
            folder = Path(hf_snapshot_download(
                repo_id=repo_id,
                repo_type="dataset",
                revision=args.revision,
                local_dir=folder,
                allow_patterns=allow,
            )).resolve()

    count, counts = validate_snapshot(folder)
    breakdown = ", ".join(f"{k}={v}" for k, v in sorted(counts.items()))
    print(f"Validated {count} tasks in {folder / 'tasks.jsonl'} ({breakdown})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
