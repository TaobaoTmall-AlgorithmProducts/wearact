"""Score generated videos against frozen expected garment behaviors."""

import argparse
import base64
import fcntl
import hashlib
import json
import math
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from evaluation.common import media
from evaluation.common.budget import Budget
from evaluation.common.credentials import generate_content_url, get_api_key, response_text
from evaluation.common.io import atomic, digest
from evaluation.common.resume import validate_signature
from evaluation.interaction.fingerprint import protocol_fingerprint
from evaluation.interaction.core import (
    DIMENSIONS,
    MAX_TRUNCATION_SECONDS,
    PROTOCOL_ID,
    schema,
    score,
    summarize,
    truncation_penalty,
    validate,
    validate_benchmark,
)
from evaluation.interaction.records import read_rows

HERE = Path(__file__).resolve().parent


def build_payload(row, result, source, images, rm, sm, args, prompt):
    description = {
        "annotation_id": row["annotation_id"],
        "GROUP": row["group"],
        "EDIT_PROMPT": row["edit_prompt"],
        "EVENT_SPEC": row["events"],
        "RESULT_METADATA": rm,
        "REF_METADATA": sm,
    }
    parts = [{"text": json.dumps(description, ensure_ascii=False)}]
    for label, path in [("RESULT", result), ("REF", source)]:
        parts.extend(
            [
                {"text": label},
                {
                    "inlineData": {
                        "mimeType": "video/mp4",
                        "data": base64.b64encode(path.read_bytes()).decode(),
                    },
                    "videoMetadata": {"fps": args.video_fps},
                },
            ]
        )
    for i, img in enumerate(images):
        parts.extend(
            [
                {"text": f"Target garment image {i}"},
                {
                    "inlineData": {
                        "mimeType": "image/jpeg",
                        "data": img["image_url"]["url"].split(",", 1)[1],
                    }
                },
            ]
        )
    return {
        "systemInstruction": {"parts": [{"text": prompt}]},
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {
            "temperature": 0.2,
            "maxOutputTokens": args.max_tokens,
            "responseMimeType": "application/json",
            "responseSchema": schema(row["events"], row["group"]),
        },
    }


def retry_delay(attempt, retry_after=None):
    """Bounded server backoff; never inserted into judge instructions."""
    delay = 15 * 2 ** min(attempt, 3)
    try:
        delay = max(delay, float(retry_after)) if retry_after else delay
    except (TypeError, ValueError):
        pass
    return min(120, delay)


def summarize_attempts(records):
    attempts = [a for r in records for a in r.get("attempts", [])]
    first = [r["attempts"][0] for r in records if r.get("attempts")]
    return {
        "cases_with_requests": len(first),
        "first_request_valid": sum(a.get("outcome") == "valid" for a in first),
        "eventual_valid": sum(r.get("successful_attempt") is not None for r in records),
        "requests": len(attempts),
        "http_errors": sum(a.get("outcome") == "http_error" for a in attempts),
        "validation_errors": sum(a.get("outcome") == "validation_error" for a in attempts),
        "unknown_outcomes": sum(a.get("outcome") == "outcome_unknown" for a in attempts),
        "note": "First request and eventual valid rates are separate; no best-score selection.",
    }


def evaluate(row, args, budget, signature, prompt):
    import requests

    key = hashlib.sha256(row["annotation_id"].encode()).hexdigest()
    target = args.output / "records" / f"{key}.json"
    if target.exists():
        old = json.loads(target.read_text())
        if old["signature"] != signature:
            raise ValueError("Resume signature differs")
        if old["status"] == "success" or not args.retry_failed:
            return old
    record = {
        "annotation_id": row["annotation_id"], "group": row["group"],
        "expected_events": len(row["events"]), "signature": signature,
        "status": "error", "errors": [], "attempts": [],
        "output_video": row["_output_video"],
    }
    attempt_dir = args.output / "attempts" / key
    try:
        for intent in attempt_dir.glob("*.intent.json"):
            receipt = intent.with_name(intent.name.replace(".intent.json", ".response.json"))
            if not receipt.exists():
                raise ValueError("Previous request outcome unknown; inspect " + str(intent))
        with tempfile.TemporaryDirectory(prefix="behavior-judge-") as tmp:
            folder = Path(tmp)
            result = media.materialize(row["_output_video"])
            source = media.materialize(row["source_video"])
            rm, sm = media.probe(result), media.probe(source)
            if (any(e["ref_interval"] is not None for e in row["events"])
                    and abs(sm["duration_seconds"] - row["ref_duration_seconds"]) > 0.05):
                raise ValueError("Source duration changed")
            record.update(result_metadata=rm, source_metadata=sm)
            penalty = truncation_penalty(sm["duration_seconds"], rm["duration_seconds"], len(row["events"]))
            if penalty is not None:
                record.update(status="success", scoring=penalty)
                atomic(target, record)
                return record
            images = [media.image_content(media.materialize(u), **args.api_image_size)
                      for u in row["reference_images"]]
            last_validation_error = None
            api_key = get_api_key(required=True)
            endpoint = generate_content_url(args.model)
            for attempt in range(args.max_attempts):
                feedback = ("\n仅修正以下回答字段错误，按原证据标准重新核对；不得捏造证据：\n"
                            + last_validation_error) if last_validation_error else ""
                payload = build_payload(row, result, source, images, rm, sm, args, prompt + feedback)
                serialized = json.dumps(payload).encode()
                if len(serialized) > 64 * 1024 * 1024:
                    record["errors"].append("Payload exceeds 64 MB")
                    record["preflight_error"] = "payload_size"
                    break
                call = budget.reserve()
                meta = {"call": call, "attempt": attempt + 1, "annotation_id": row["annotation_id"],
                        "started_at": time.time(), "model": args.model, "endpoint": endpoint,
                        "payload_bytes": len(serialized),
                        "payload_sha256": hashlib.sha256(serialized).hexdigest(),
                        "validation_feedback": last_validation_error}
                atomic(attempt_dir / f"{call}.intent.json", meta)
                try:
                    with requests.post(endpoint, json=payload,
                                       headers={"x-goog-api-key": api_key},
                                       timeout=(15, 300), allow_redirects=False) as response:
                        body = response.text.replace(api_key, "<redacted>")
                        headers = {k.lower(): v for k, v in response.headers.items()
                                   if k.lower() in {"x-request-id", "request-id", "x-acs-request-id",
                                                    "x-trace-id", "traceparent", "retry-after"}}
                        status = response.status_code
                    meta.update(http_status=status, response_headers=headers, finished_at=time.time())
                    atomic(attempt_dir / f"{call}.response.json", {**meta, "body": body})
                except requests.RequestException as exc:
                    # POST outcome may be unknown: preserve intent and do not automatically rebill.
                    meta.update(outcome="outcome_unknown", error=type(exc).__name__, finished_at=time.time())
                    record["attempts"].append(meta)
                    record["errors"].append("Request outcome unknown: " + type(exc).__name__)
                    atomic(attempt_dir / f"{call}.json", meta)
                    break
                if status != 200:
                    meta.update(outcome="http_error", error=f"HTTP_{status}")
                    record["attempts"].append(meta)
                    record["errors"].append(meta["error"])
                    atomic(attempt_dir / f"{call}.json", meta)
                    if (status == 429 or 500 <= status < 600) and attempt + 1 < args.max_attempts:
                        time.sleep(retry_delay(attempt, headers.get("retry-after")))
                        continue
                    break
                try:
                    data = json.loads(body)
                    candidate = data["candidates"][0]
                    text = response_text(candidate)
                except (ValueError, KeyError, IndexError, TypeError) as exc:
                    meta.update(outcome="response_error", error=type(exc).__name__)
                    record["attempts"].append(meta)
                    record["errors"].append("API response envelope: " + type(exc).__name__)
                    atomic(attempt_dir / f"{call}.json", meta)
                    break
                meta.update(raw_content=text, usage=data.get("usageMetadata"),
                            finish_reason=candidate.get("finishReason"))
                try:
                    answer = validate(json.loads(text), row, rm["duration_seconds"], sm["duration_seconds"])
                except (ValueError, TypeError) as exc:
                    last_validation_error = str(exc)[:2000]
                    meta.update(outcome="validation_error", error=last_validation_error)
                    record["attempts"].append({k: v for k, v in meta.items() if k != "raw_content"})
                    record["errors"].append(last_validation_error)
                    atomic(attempt_dir / f"{call}.json", meta)
                    continue
                meta["outcome"] = "valid"
                record["attempts"].append({k: v for k, v in meta.items() if k != "raw_content"})
                atomic(attempt_dir / f"{call}.json", meta)
                record.update(status="success", answer=answer, scoring=score(answer),
                              successful_attempt=attempt + 1, first_request_valid=attempt == 0)
                break
    except Exception as exc:
        if isinstance(exc, (FileNotFoundError, PermissionError, ValueError, RuntimeError)):
            error = type(exc).__name__ + ": " + str(exc)[:2000]
        else:
            error = type(exc).__name__
        record["errors"].append(error)
    atomic(target, record)
    return record


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--input-jsonl", type=Path, required=True)
    p.add_argument("--outputs-jsonl", type=Path, required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--model", required=True)
    p.add_argument("--video-fps", type=float, default=8)
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--max-attempts", type=int, default=3)
    p.add_argument("--max-requests", type=int, default=450)
    p.add_argument("--max-tokens", type=int, default=32768)
    p.add_argument("--limit", type=int)
    p.add_argument("--retry-failed", action="store_true")
    p.add_argument("--dry-run", action="store_true")
    media.add_api_image_size_arguments(p)
    args = p.parse_args(argv)
    if any(
        not math.isfinite(v) or v <= 0
        for v in (
            args.video_fps,
            args.workers,
            args.max_attempts,
            args.max_requests,
            args.max_tokens,
        )
    ):
        p.error("Positive limits required")
    if args.limit is not None and args.limit <= 0:
        p.error("Positive limit required")
    rows = validate_benchmark(read_rows(args.input_jsonl))
    outputs = read_rows(args.outputs_jsonl)
    lookup = {r["annotation_id"]: r["output_video"] for r in outputs}
    if set(lookup) != {r["annotation_id"] for r in rows}:
        raise ValueError("Output IDs must match benchmark exactly")
    for r in rows:
        r["_output_video"] = lookup[r["annotation_id"]]
        if not isinstance(r["_output_video"], str) or not r["_output_video"].strip():
            raise ValueError("Output video required")
        if r["_output_video"] == r["source_video"]:
            raise ValueError("Source video cannot be used as generated result")
    prompt = (HERE / "judge_prompt.txt").read_text()
    fingerprint = protocol_fingerprint("interaction")
    signature_inputs = dict(
        rows=rows,
        prompt=prompt,
        model=args.model,
        fps=args.video_fps,
        max_attempts=args.max_attempts,
        max_tokens=args.max_tokens,
        api_image_size=args.api_image_size,
        protocol_fingerprint=fingerprint,
    )
    signature = digest(signature_inputs)
    args.output.mkdir(parents=True, exist_ok=True)
    with (args.output / "run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        plan = {
            "protocol": PROTOCOL_ID,
            "signature": signature,
            "samples": len(rows),
            "events": sum(len(r["events"]) for r in rows),
            "api_image_size": args.api_image_size,
            "dimensions": DIMENSIONS,
            "weights": {"tryon_quality": 0.4, "action_appropriateness": 0.3, "garment_response": 0.3},
            "tryon_weights": {"clothing_consistency": 0.5, "non_edit_region_consistency": 0.3, "visual_quality": 0.2},
            "truncation_zero_threshold_seconds": MAX_TRUNCATION_SECONDS,
        }
        if args.dry_run:
            atomic(args.output / "dry_run.json", plan)
            print(json.dumps(plan))
            return 0
        if not get_api_key():
            p.error("Set GEMINI_API_KEY")
        validate_signature(args.output / "run.json", signature)
        atomic(args.output / "run.json", plan)
        budget = Budget(args.output / "budget.json", args.max_requests)
        selected = rows[: args.limit] if args.limit else rows
        records = []
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            for f in as_completed(
                [
                    pool.submit(evaluate, r, args, budget, signature, prompt)
                    for r in selected
                ]
            ):
                records.append(f.result())
                atomic(
                    args.output / "progress.json",
                    {"processed": len(records), "total": len(selected), "requests": budget.count},
                )
        by_id = {r["annotation_id"]: r for r in records}
        records = [by_id[r["annotation_id"]] for r in selected]
        summary = summarize(records)
        summary["attempt_statistics"] = summarize_attempts(records)
        summary["complete"] = len(selected) == len(rows) and summary["api_error"] == 0
        atomic(args.output / "results.json", records)
        atomic(args.output / "summary.json", summary)
        print(json.dumps(summary))
        return int(summary["api_error"] > 0)


if __name__ == "__main__":
    raise SystemExit(main())
