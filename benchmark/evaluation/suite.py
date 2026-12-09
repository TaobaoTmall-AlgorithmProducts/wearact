"""Join model output IDs to three frozen benchmarks and dispatch their evaluators."""

import argparse
import json
import subprocess
import sys
from pathlib import Path

from evaluation.common.credentials import get_api_key
from evaluation.common.io import atomic as write_atomic
from evaluation.common.io import digest, read_jsonl_values, write_jsonl
from evaluation.common.media import add_api_image_size_arguments
from evaluation.common.resume import protocol_fingerprint
from evaluation.common.tasks import ROOT, join_outputs, load_tasks, select_names, task_rows
from evaluation.frame.protocol import TOTAL_MAX_SCORE as FRAME_MAX_SCORE
from evaluation.interaction.core import validate_benchmark
from evaluation.interaction.fingerprint import protocol_fingerprint as interaction_fingerprint


def atomic(path, value):
    write_atomic(path, value, replace_suffix=True)


def print_report(value):
    report = dict(value)
    if "coverage" in report:
        report["coverage"] = {k: v for k, v in report["coverage"].items() if k != "missing_ids"}
    print(json.dumps(report, ensure_ascii=False, indent=2))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--benchmarks", default="all", help="all or short_diversity,long_video,interaction"
    )
    p.add_argument("--outputs-jsonl", required=True, help="Local model_outputs.jsonl")
    p.add_argument(
        "--input-jsonl",
        required=True,
        help="Local task JSONL or directory containing tasks.jsonl",
    )
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--preprocess-workers", type=int, default=2)
    p.add_argument("--decode-threads", type=int)
    p.add_argument(
        "--check-file-count",
        choices=("true", "false"),
        default="true",
        help="Require >=95%% selected task IDs to have outputs; false is test mode",
    )
    p.add_argument("--model", required=True, help="Judge model ID for the selected benchmarks")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--execute", action="store_true", help="Run paid scoring APIs")
    mode.add_argument(
        "--dry-run", action="store_true", help="Default: ID checks only, no media or API"
    )
    p.add_argument("--retry-failed", action="store_true", help="Interaction evaluator only")
    p.add_argument("--max-requests", type=int, default=450,
                   help="Interaction API request budget only; frame requests are separate")
    add_api_image_size_arguments(p)
    a = p.parse_args(argv)
    if a.workers < 1 or a.max_requests < 1:
        p.error("Positive worker/request limits required")
    if a.preprocess_workers < 1 or (a.decode_threads is not None and a.decode_threads < 1):
        p.error("preprocess-workers/decode-threads must be positive")
    input_source, output_source = a.input_jsonl, a.outputs_jsonl
    a.output = a.output.resolve()
    manifest = Path(input_source).resolve()
    if manifest.is_dir():
        manifest = manifest / "tasks.jsonl"
    outputs_manifest = Path(output_source).resolve()
    all_rows = load_tasks(manifest)
    present = {r["type"] for r in all_rows}
    names = (
        [n for n in select_names(a.benchmarks) if n in present]
        if a.benchmarks == "all"
        else select_names(a.benchmarks)
    )
    if set(names) - present:
        p.error("Selected type absent from task JSONL")
    interaction_backend = "interaction"
    if "interaction" in names:
        validate_benchmark([r["benchmark_row"] for r in all_rows if r["type"] == "interaction"])
    models = {name: a.model for name in names}
    model_selection = next(iter(models.values())) if len(set(models.values())) == 1 else models
    selected, lookup = join_outputs(all_rows, names, outputs_manifest, a.check_file_count == "true")
    requested = [r for r in all_rows if r["type"] in names]
    matched_ids = {r["id"] for r in selected}
    coverage = dict(
        expected=len(requested),
        matched=len(selected),
        rate=len(selected) / len(requested),
        missing_ids=[r["id"] for r in requested if r["id"] not in matched_ids],
        by_type={
            name: dict(
                expected=sum(r["type"] == name for r in requested),
                matched=sum(r["type"] == name for r in selected),
            )
            for name in names
        },
    )
    a.output.mkdir(parents=True, exist_ok=True)
    import fcntl

    with (a.output / "suite.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        protocols = {
            backend: (
                interaction_fingerprint(backend)
                if backend == "interaction" else protocol_fingerprint(backend)
            )
            for backend in sorted({interaction_backend if n == "interaction" else "frame" for n in names})
        }
        plan = dict(
            benchmarks=[n for n in names],
            samples=len(selected),
            counts={n: sum(r["type"] == n for r in selected) for n in names},
            model=model_selection,
            api_image_size=a.api_image_size,
            media_validated=False,
            check_file_count=a.check_file_count == "true",
            test_mode=a.check_file_count == "false",
            coverage=coverage,
            protocol_fingerprints=protocols,
            signature=digest(
                dict(
                    rows=selected,
                    outputs={r["id"]: lookup[r["id"]] for r in selected},
                    model=model_selection,
                    api_image_size=a.api_image_size,
                    requested_ids=[r["id"] for r in requested],
                    check_file_count=a.check_file_count,
                    protocol_fingerprints=protocols,
                )
            ),
        )
        contract = a.output / "run.json"
        if contract.exists() and json.loads(contract.read_text())["signature"] != plan["signature"]:
            raise ValueError(
                "Output belongs to different IDs/outputs/config/protocol; choose a new directory"
            )
        normalized = {row["id"]: row for row in all_rows}
        a.input_jsonl = a.output / "inputs/tasks.jsonl"
        a.outputs_jsonl = a.output / "inputs/model_outputs.jsonl"
        write_jsonl(
            a.input_jsonl,
            [
                dict(
                    row,
                    source_video=normalized[row["id"]]["source_video"],
                    reference_images=normalized[row["id"]]["reference_images"],
                )
                for row in task_rows(manifest)
            ],
        )
        write_jsonl(
            a.outputs_jsonl,
            [
                dict(row, output_video=lookup[row["id"]])
                for row in read_jsonl_values(outputs_manifest)
            ],
        )
        atomic(a.output / "plan.json", plan)
        if not a.execute:
            print_report(plan)
            return 0
        # Preflight all backend requirements before any paid calls.
        if not get_api_key():
            p.error("Set GEMINI_API_KEY")
        atomic(contract, plan)
        statuses = {}
        results = []
        for name in names:
            group = [r for r in selected if r["type"] == name]
            if not group:
                continue
            folder = a.output / name
            folder.mkdir(parents=True, exist_ok=True)
            if name == "interaction":
                native_input = folder / "benchmark.jsonl"
                native_outputs = folder / "outputs.jsonl"
                write_jsonl(native_input, [r["benchmark_row"] for r in group])
                write_jsonl(
                    native_outputs,
                    [dict(annotation_id=r["id"], output_video=lookup[r["id"]]) for r in group],
                )
                cmd = [
                    sys.executable,
                    "-m",
                    "evaluation." + interaction_backend,
                    "--input-jsonl",
                    str(native_input),
                    "--outputs-jsonl",
                    str(native_outputs),
                    "--output",
                    str(folder),
                    "--max-requests",
                    str(a.max_requests),
                ]
                if a.retry_failed:
                    cmd += ["--retry-failed"]
            else:
                group_ids = {r["id"] for r in group}
                scoped_input = folder / "inputs/tasks.jsonl"
                scoped_outputs = folder / "inputs/model_outputs.jsonl"
                write_jsonl(
                    scoped_input, [r for r in task_rows(a.input_jsonl) if r["id"] in group_ids]
                )
                write_jsonl(
                    scoped_outputs, [dict(id=r["id"], output_video=lookup[r["id"]]) for r in group]
                )
                cmd = [
                    sys.executable,
                    "-m",
                    "evaluation.frame",
                    "--benchmark",
                    name,
                    "--input-jsonl",
                    str(scoped_input.resolve()),
                    "--outputs-jsonl",
                    str(scoped_outputs.resolve()),
                    "--work-dir",
                    str(folder),
                    "--execute",
                    "--preprocess-workers",
                    str(a.preprocess_workers),
                ]
                if a.decode_threads:
                    cmd += ["--decode-threads", str(a.decode_threads)]
            cmd += ["--workers", str(a.workers), "--model", models[name]]
            for edge, pixels in a.api_image_size.items():
                cmd += ["--api-" + edge.replace("_", "-"), str(pixels)]
            # Separate datasets keep their native score ranges and resume artifacts.
            with (folder / "evaluator.log").open("a") as log:
                completed = subprocess.run(cmd, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
            summary_path = folder / "summary.json"
            summary = json.loads(summary_path.read_text()) if summary_path.exists() else None
            statuses[name] = dict(
                exit_code=completed.returncode,
                summary=summary,
                score_range=[0, 5 if name == "interaction" else FRAME_MAX_SCORE],
                log=str(folder / "evaluator.log"),
            )
            native_records = {}
            if name == "interaction" and (folder / "results.json").exists():
                native_records = {
                    r["annotation_id"]: r for r in json.loads((folder / "results.json").read_text())
                }
            for local_index, row in enumerate(group):
                if name == "interaction":
                    record = native_records.get(row["id"])
                else:
                    file = folder / "records" / f"{local_index:03d}.json"
                    record = json.loads(file.read_text()) if file.exists() else None
                    if record and record.get("id") != row["id"]:
                        raise ValueError(f"Backend result ID disagrees with task: {row['id']}")
                results.append(
                    dict(
                        id=row["id"],
                        type=row["type"],
                        original_id=row["original_id"],
                        output_video=lookup[row["id"]],
                        status=record.get("status", "success") if record else "missing",
                        evaluation=record,
                    )
                )
            atomic(
                a.output / "summary.json",
                dict(
                    complete=False,
                    coverage=coverage,
                    test_mode=plan["test_mode"],
                    datasets=statuses,
                    note="Native protocols and score ranges are reported separately; no mixed-scale average.",
                ),
            )
        write_jsonl(a.output / "results.jsonl", results)
        complete = all(
            v["exit_code"] == 0 and v["summary"] and v["summary"].get("complete")
            for v in statuses.values()
        ) and all(r["status"] == "success" for r in results)
        report = dict(
            complete=complete,
            coverage=coverage,
            test_mode=plan["test_mode"],
            samples=len(selected),
            datasets=statuses,
            note="Native protocols and score ranges are reported separately; no mixed-scale average.",
        )
        atomic(a.output / "summary.json", report)
        print_report(report)
        return 0 if complete else 1


if __name__ == "__main__":
    raise SystemExit(main())
