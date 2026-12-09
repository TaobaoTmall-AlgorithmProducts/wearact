#!/usr/bin/env python3
"""Batch inference runner for WearAct-Bench (single-GPU or multi-GPU torchrun).

Reads a WearAct-Bench manifest (`tasks.jsonl` or `tasks.en.jsonl`), streams each
task using `WanVideoEditPipeline` at WearAct-480p, saves outputs atomically under
`<output-dir>/videos/<task_id>.mp4`, and writes `<output-dir>/model_outputs.jsonl`
ready for `benchmark/evaluate.py`.
"""
from __future__ import annotations

import argparse
from datetime import timedelta
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from typing import Any

import cv2
import imageio
import numpy as np
import torch
import torch.distributed as dist

BENCH_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_DIR.parent
INFER_DIR = REPO_ROOT / 'inference'
for _p in (str(BENCH_DIR), str(INFER_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from evaluation.common.tasks import BENCHMARKS, load_tasks
from pipeline_wan import WanVideoEditPipeline


def _setup_distributed() -> tuple[int, int, torch.device, bool]:
    if not torch.cuda.is_available():
        raise RuntimeError('CUDA is required for WearAct-Bench batch inference')
    if int(os.environ.get('WORLD_SIZE', '1')) > 1 and 'RANK' in os.environ:
        local_rank = int(os.environ.get('LOCAL_RANK', '0'))
        torch.cuda.set_device(local_rank)
        dist.init_process_group(backend='nccl', timeout=timedelta(hours=3))
        return dist.get_rank(), dist.get_world_size(), torch.device('cuda', local_rank), True
    return 0, 1, torch.device('cuda', 0), False


def _read_video_rgb(path: Path, max_frames: int | None = None) -> tuple[np.ndarray, float]:
    cap = cv2.VideoCapture(str(path))
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 16.0)
    frames: list[np.ndarray] = []
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            frames.append(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            if max_frames is not None and len(frames) >= max_frames:
                break
    finally:
        cap.release()
    if not frames or not np.isfinite(fps) or fps <= 0:
        raise ValueError(f'Failed to decode video or read valid FPS: {path}')
    return np.stack(frames), fps


def _write_streamed_task(
    pipe: WanVideoEditPipeline,
    task: dict[str, Any],
    out_video_path: Path,
    cmp_video_path: Path | None,
    *,
    max_frames: int | None = None,
) -> tuple[int, float]:
    src_frames, fps = _read_video_rgb(Path(task['source_video']), max_frames=max_frames)
    seed = int(task.get('config', {}).get('seed', 42))
    out_video_path.parent.mkdir(parents=True, exist_ok=True)
    if cmp_video_path is not None:
        cmp_video_path.parent.mkdir(parents=True, exist_ok=True)

    # Stage MP4 outputs atomically in the target folder before renaming
    with tempfile.TemporaryDirectory(dir=out_video_path.parent, prefix=f".{task['id']}.") as tmp_dir:
        tmp_out = Path(tmp_dir) / f'out_{out_video_path.name}'
        tmp_cmp = (Path(tmp_dir) / f'cmp_{cmp_video_path.name}') if cmp_video_path is not None else None

        out_writer = imageio.get_writer(
            str(tmp_out),
            fps=fps,
            codec='libx264',
            quality=None,
            ffmpeg_params=['-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
            macro_block_size=1,
        )
        cmp_writer = (
            imageio.get_writer(
                str(tmp_cmp),
                fps=fps,
                codec='libx264',
                quality=None,
                ffmpeg_params=['-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
                macro_block_size=1,
            )
            if tmp_cmp is not None
            else None
        )
        n_written = 0
        try:
            for chunk in pipe.stream(
                task['prompt'],
                src_frames,
                task['reference_images'],
                seed=seed,
            ):
                gen_u8 = np.clip(np.round(chunk.frames * 255.0), 0, 255).astype(np.uint8)
                for i in range(len(gen_u8)):
                    out_writer.append_data(gen_u8[i])
                    if cmp_writer is not None:
                        cmp_writer.append_data(
                            np.concatenate([chunk.source_frames[i], chunk.reference_canvas, gen_u8[i]], axis=1)
                        )
                    n_written += 1
        finally:
            out_writer.close()
            if cmp_writer is not None:
                cmp_writer.close()

        tmp_out.replace(out_video_path)
        if tmp_cmp is not None and cmp_video_path is not None:
            tmp_cmp.replace(cmp_video_path)

    return n_written, fps


def _parse_benchmarks(values: list[str]) -> set[str]:
    if not values or 'all' in values:
        return set(BENCHMARKS)
    invalid = set(values) - set(BENCHMARKS)
    if invalid:
        raise ValueError(f'Unknown benchmark category: {sorted(invalid)}; choose from {BENCHMARKS}')
    return set(values)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-jsonl', type=Path, required=True, help='Path to WearAct-Bench tasks.jsonl or tasks.en.jsonl')
    parser.add_argument('--model-path', type=Path, default=REPO_ROOT / 'weights' / 'Wan2.2-TI2V-5B', help='Path to Wan2.2-TI2V-5B base directory')
    parser.add_argument('--checkpoint', type=Path, default=REPO_ROOT / 'weights' / 'WearAct-480p' / 'model.safetensors', help='Path to WearAct-480p directory or model.safetensors checkpoint')
    parser.add_argument('--output-dir', type=Path, required=True, help='Output folder for videos/ and model_outputs.jsonl')
    parser.add_argument('--benchmarks', nargs='+', default=['all'], help='Subset to render: all, short_diversity, long_video, interaction')
    parser.add_argument('--task-ids', nargs='+', default=None, help='Optional explicit list of task IDs to render')
    parser.add_argument('--max-tasks', type=int, default=None, help='Optional limit on number of tasks (for quick smoke tests)')
    parser.add_argument('--max-frames', type=int, default=None, help='Optional frame cap per video (for quick smoke tests)')
    parser.add_argument('--resume', action=argparse.BooleanOptionalAction, default=True, help='Skip tasks whose output MP4 already exists and is non-empty (default: enabled)')
    parser.add_argument('--save-compare', action='store_true', help='Also write side-by-side Input | Reference | Output MP4s under compare/')
    args = parser.parse_args()

    rank, world_size, device, is_dist = _setup_distributed()
    try:
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True

        selected_types = _parse_benchmarks(args.benchmarks)
        all_tasks = load_tasks(args.input_jsonl)
        tasks = [t for t in all_tasks if t['type'] in selected_types]
        if args.task_ids:
            wanted = set(args.task_ids)
            tasks = [t for t in tasks if t['id'] in wanted]
        if args.max_tasks is not None:
            tasks = tasks[: max(0, args.max_tasks)]
        if not tasks:
            raise ValueError('No benchmark tasks matched the selected filters')

        output_dir = args.output_dir.expanduser().resolve()
        videos_dir = output_dir / 'videos'
        compare_dir = output_dir / 'compare'
        if rank == 0:
            videos_dir.mkdir(parents=True, exist_ok=True)
            if args.save_compare:
                compare_dir.mkdir(parents=True, exist_ok=True)
            print(
                f'[bench] tasks={len(tasks)} categories={sorted(selected_types)} '
                f'world_size={world_size} checkpoint={args.checkpoint}',
                flush=True,
            )
        if is_dist:
            dist.barrier()

        my_tasks = tasks[rank::world_size]
        pipe = None
        skipped = 0
        rendered = 0

        for idx, task in enumerate(my_tasks):
            tid = task['id']
            out_video = videos_dir / f'{tid}.mp4'
            cmp_video = (compare_dir / f'{tid}.mp4') if args.save_compare else None

            if args.resume and out_video.is_file() and out_video.stat().st_size > 0:
                if cmp_video is None or (cmp_video.is_file() and cmp_video.stat().st_size > 0):
                    skipped += 1
                    print(f'[rank {rank}] ({idx + 1}/{len(my_tasks)}) skip existing {tid}', flush=True)
                    continue

            if pipe is None:
                pipe = WanVideoEditPipeline.from_pretrained(
                    args.model_path,
                    checkpoint=args.checkpoint,
                    allow_legacy_checkpoint=True,
                ).to(device)

            t0 = time.perf_counter()
            n_frames, fps = _write_streamed_task(
                pipe, task, out_video, cmp_video, max_frames=args.max_frames
            )
            dt = time.perf_counter() - t0
            rendered += 1
            print(
                f'[rank {rank}] ({idx + 1}/{len(my_tasks)}) {tid} -> '
                f'{n_frames} frames @ {fps:g} fps in {dt:.1f}s',
                flush=True,
            )

        print(f'[rank {rank}] finished: rendered={rendered}, skipped={skipped}', flush=True)
        if is_dist:
            dist.barrier()

        if rank == 0:
            manifest_path = output_dir / 'model_outputs.jsonl'
            rows = [
                {'id': t['id'], 'output_video': f"videos/{t['id']}.mp4"}
                for t in tasks
                if (videos_dir / f"{t['id']}.mp4").is_file()
            ]
            manifest_path.write_text(
                '\n'.join(json.dumps(r, ensure_ascii=False) for r in rows) + '\n',
                encoding='utf-8',
            )
            print(f'[bench] wrote {len(rows)}/{len(tasks)} entries to {manifest_path}', flush=True)
            print(
                '\nNext step — validate and score with:\n'
                f'  python {BENCH_DIR / "evaluate.py"} \\\n'
                f'    --input-jsonl {args.input_jsonl} \\\n'
                f'    --outputs-jsonl {manifest_path} \\\n'
                f'    --output {output_dir / "scores"} \\\n'
                f'    --model gemini-3-flash-preview --dry-run',
                flush=True,
            )
        return 0
    finally:
        if is_dist and dist.is_initialized():
            dist.destroy_process_group()


if __name__ == '__main__':
    raise SystemExit(main())
