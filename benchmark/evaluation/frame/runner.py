"""Prepare/execute three-frame three-dimensional judging. Default: no API calls."""

import argparse
import json
import math
import os
import threading
import time
from contextlib import ExitStack
from pathlib import Path

import requests

from evaluation.common.credentials import get_api_key, response_text
from evaluation.common.io import atomic, digest, sha
from evaluation.common.media import add_api_image_size_arguments
from evaluation.common.paths import ROOT
from evaluation.common.resume import protocol_fingerprint, validate_signature
from evaluation.common.tasks import join_outputs, load_tasks
from evaluation.frame import protocol
from evaluation.frame.preprocessing import FramePreprocessor
from evaluation.frame.sampling import align_timelines, probe_timeline


def save(p, value):
    atomic(p, value, allow_nan=True)


def normalize(text):
    text = text.strip()
    if text.startswith("```"):
        import re

        m = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.S)
        if not m:
            raise ValueError("Invalid fenced JSON")
        text = m.group(1)
    d = json.loads(text)
    for k in protocol.MAX_SCORES:
        if type(d.get(k)) is float and math.isfinite(d[k]) and d[k].is_integer():
            d[k] = int(d[k])
    return protocol.parse_result(json.dumps(d, ensure_ascii=False))


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--benchmark", choices=["short_diversity", "long_video"], required=True)
    p.add_argument(
        "--outputs-jsonl", type=Path, required=True, help="Unified id + output_video JSONL"
    )
    p.add_argument("--input-jsonl", type=Path, required=True, help="Authoritative task JSONL")
    p.add_argument("--work-dir", type=Path, required=True)
    p.add_argument("--execute", action="store_true")
    p.add_argument("--limit", type=int)
    p.add_argument("--model", required=True)
    p.add_argument("--dry-run", action="store_true", help="Check IDs only; never opens media")
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--check-file-count", choices=("true", "false"), default="true")
    p.add_argument("--preprocess-workers", type=int, default=2)
    p.add_argument(
        "--decode-threads",
        type=int,
        help="Video decode threads; defaults to available CPU per preprocessing worker, capped at 8",
    )
    add_api_image_size_arguments(p)
    a = p.parse_args(argv)
    if a.workers < 1:
        p.error("--workers must be positive")
    if a.preprocess_workers < 1 or (a.decode_threads is not None and a.decode_threads < 1):
        p.error("preprocess-workers/decode-threads must be positive")
    if a.execute and a.dry_run:
        p.error("--execute and --dry-run are mutually exclusive")
    a.work_dir.mkdir(parents=True, exist_ok=True)
    import fcntl

    with (a.work_dir / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return run(a)


def run(a):
    manifest = a.input_jsonl.resolve()
    source_rows = load_tasks(a.input_jsonl)
    unified, lookup = join_outputs(
        source_rows, [a.benchmark], a.outputs_jsonl, a.check_file_count == "true"
    )
    rows = [r["benchmark_row"] for r in unified]
    if a.dry_run or not a.execute:
        save(
            a.work_dir / "dry_run.json",
            dict(
                benchmark=a.benchmark,
                samples=len(unified),
                ids=[r["id"] for r in unified],
                media_validated=False,
                api_image_size=a.api_image_size,
            ),
        )
        return 0
    if a.limit is not None:
        if a.limit < 1:
            raise ValueError("--limit must be positive")
        rows = rows[: a.limit]
    prompt = (ROOT / "evaluation/frame/prompt.txt").read_text()
    from evaluation.common import media
    cache = a.work_dir / "media"
    cache.mkdir(exist_ok=True)

    def materialize(value):
        return media.materialize(str(value))

    preprocessing_workers = min(a.workers, a.preprocess_workers)
    decode_threads = a.decode_threads or min(
        8, max(1, (os.cpu_count() or 1) // preprocessing_workers)
    )
    preprocessor = FramePreprocessor(preprocessing_workers, decode_threads)
    timings_lock = threading.Lock()
    preflight_timings = {}
    plan = dict(
        benchmark=a.benchmark,
        model=a.model,
        api_image_size=a.api_image_size,
        cases=[],
        protocol_fingerprint=protocol_fingerprint("frame"),
        limitations=[
            "Three still frames do not measure full temporal coherence.",
            "Frames are paired by relative presentation timestamp; frame rates and frame counts may differ.",
            "Scores are model judgments, not paired GT reconstruction metrics.",
        ],
    )
    # Validate every selected record before spending any API requests.
    for case, r in zip(unified, rows):
        started = time.monotonic()
        i = r["index"]
        source_value = r["src_video"]
        reference_value = r["src_ref_images"][0]
        source = materialize(
            source_value if "://" in source_value else (manifest.parent / source_value).resolve()
        )
        ref = materialize(
            reference_value
            if "://" in reference_value
            else (manifest.parent / reference_value).resolve()
        )
        pred = materialize(lookup[case["id"]])
        timing = {"materialize_seconds": time.monotonic() - started}
        started = time.monotonic()
        source_hash, ref_hash = sha(source), sha(ref)
        if (r.get("source_sha256") and source_hash != r["source_sha256"]) or (
            r.get("garment_sha256") and ref_hash != r["garment_sha256"]
        ):
            raise ValueError(f"Input hash mismatch: {i}")
        output_hash = sha(pred)
        timing["input_hash_seconds"] = time.monotonic() - started
        started = time.monotonic()
        source_timeline = probe_timeline(source, decode_threads)
        timing["source_probe_seconds"] = time.monotonic() - started
        started = time.monotonic()
        result_timeline = probe_timeline(pred, decode_threads)
        timing["output_probe_seconds"] = time.monotonic() - started
        preflight_timings[case["id"]] = timing
        sampling = align_timelines(source_timeline, result_timeline, a.benchmark)
        plan["cases"].append(
            dict(
                index=i,
                id=case["id"],
                prompt=r["prompt"],
                source=str(source),
                reference=str(ref),
                output=str(pred.resolve()),
                source_sha256=source_hash,
                reference_sha256=ref_hash,
                output_sha256=output_hash,
                source_frame_count=source_timeline["frame_count"],
                result_frame_count=result_timeline["frame_count"],
                sampling=sampling,
            )
        )
    plan_path = a.work_dir / "plan.json"
    signature = digest(plan)
    validate_signature(plan_path, signature)
    plan.update(
        signature=signature,
        normal_requests=len(rows) * 3,
        dimensions=protocol.MAX_SCORES,
        orientation_weights=protocol.ORIENTATION_WEIGHTS,
    )
    save(plan_path, plan)
    print(
        json.dumps(
            dict(plan=str(plan_path), cases=len(rows), requests=len(rows) * 3, execute=a.execute)
        ),
        flush=True,
    )
    key = get_api_key()
    if not key:
        raise ValueError("Set GEMINI_API_KEY in the environment")
    api = protocol.JudgeAPI(a.model, api_key=key)
    records = []

    def score_case(r):
        i = r["index"]
        frame_dir = a.work_dir / "frames" / f"{i:03d}"
        frame_dir.mkdir(parents=True, exist_ok=True)
        paths, timing = preprocessor.prepare(r, frame_dir, signature)
        timing.update(preflight_timings[r["id"]])
        with timings_lock, (a.work_dir / "preprocessing_timings.jsonl").open("a") as stream:
            stream.write(json.dumps(timing) + "\n")
        pairs = []
        # Reuse the decoded reference only within this case. Cached pairs need no images.
        with ExitStack() as reference_resources:
            reference = None
            for j, sample in enumerate(r["sampling"]["samples"]):
                out = a.work_dir / "pairs" / f"{i:03d}_{j}.json"
                intent = out.with_suffix(".intent.json")
                response_file = out.with_suffix(".response.json")
                if out.exists():
                    pair = json.loads(out.read_text())
                    if pair["signature"] != signature:
                        raise ValueError("Stale pair record")
                    pairs.append(pair)
                    continue
                if intent.exists() and not response_file.exists():
                    raise RuntimeError(
                        f"Previous request outcome unknown; inspect before retry: {intent}"
                    )
                meta = dict(segment=protocol.SEGMENTS[j], **sample)
                with ExitStack() as frame_resources:
                    source_image = frame_resources.enter_context(
                        protocol.load_reference_image(paths[0][j], **a.api_image_size)
                    )
                    if reference is None:
                        reference = reference_resources.enter_context(
                            protocol.load_reference_image(r["reference"], **a.api_image_size)
                        )
                    result_image = frame_resources.enter_context(
                        protocol.load_reference_image(paths[1][j], **a.api_image_size)
                    )
                    payload = protocol.build_payload(
                        api,
                        prompt,
                        r["prompt"],
                        [source_image, reference, result_image],
                        meta,
                    )
                if response_file.exists():
                    response = json.loads(response_file.read_text())
                else:
                    save(intent, dict(signature=signature, index=i, pair=j))
                    # A single attempt: unknown network outcomes are never automatically rebilled.
                    reply = requests.post(
                        api.url,
                        headers=api.headers,
                        json=payload,
                        timeout=(10, 300),
                        allow_redirects=False,
                    )
                    response = dict(status=reply.status_code, body=reply.text)
                    save(response_file, response)
                if response["status"] != 200:
                    raise RuntimeError(f"API HTTP {response['status']}; inspect {response_file}")
                content = response_text(json.loads(response["body"])["candidates"][0])
                result = protocol.validate_scores_only_result(normalize(content))
                direction = result["orientation"]["direction"]
                pair = dict(
                    signature=signature,
                    **meta,
                    result=result,
                    weight=protocol.ORIENTATION_WEIGHTS.get(
                        direction, protocol.UNOBSERVABLE_ORIENTATION_WEIGHT
                    ),
                )
                save(out, pair)
                pairs.append(pair)
        weight = math.fsum(x["weight"] for x in pairs)
        weighted = {
            k: math.fsum(x["weight"] * x["result"][k]["score"] for x in pairs) / weight
            for k in protocol.MAX_SCORES
        }
        equal = {
            k: math.fsum(x["result"][k]["score"] for x in pairs) / 3 for k in protocol.MAX_SCORES
        }
        for scores in [weighted, equal]:
            scores["total_score"] = math.fsum(scores.values())
        record = dict(
            index=i,
            id=r["id"],
            status="success",
            protocol=protocol.PROTOCOL_ID,
            sampling=r["sampling"],
            weighted=weighted,
            equal_frame=equal,
        )
        save(a.work_dir / "records" / f"{i:03d}.json", record)
        print("SCORED", i, weighted, flush=True)
        return record

    from concurrent.futures import ThreadPoolExecutor, as_completed

    with ThreadPoolExecutor(max_workers=a.workers) as pool:
        futures = [pool.submit(score_case, r) for r in plan["cases"]]
        for future in as_completed(futures):
            records.append(future.result())
            save(a.work_dir / "progress.json", dict(completed=len(records), expected=len(rows)))
    means = {
        mode: {
            k: math.fsum(r[mode][k] for r in records) / len(records)
            for k in [*protocol.MAX_SCORES, "total_score"]
        }
        for mode in ["weighted", "equal_frame"]
    }
    save(
        a.work_dir / "summary.json",
        dict(
            signature=signature,
            complete=True,
            cases=len(records),
            max_score=protocol.TOTAL_MAX_SCORE,
            means=means,
            limitations=plan["limitations"],
        ),
    )


if __name__ == "__main__":
    main()
