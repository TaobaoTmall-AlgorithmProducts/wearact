#!/usr/bin/env python3
"""Single-GPU streaming video virtual try-on inference CLI for WearAct-480p.

Streams each chunk progressively through causal encoding, 4->2 few-step TokenCat
denoising, and causal 3D VAE decoding, writing MP4 frames on the fly as chunks arrive.
Optionally saves a 3-panel comparison video, per-chunk decoded MP4 clips, or a
streaming chunk-by-chunk decode showcase video.
"""
from __future__ import annotations

import argparse
from pathlib import Path
from typing import Any

import cv2
import imageio
import numpy as np
from PIL import Image
import torch

from pipeline_wan import StreamingChunkOutput, WanVideoEditPipeline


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
        raise ValueError(f'Could not decode video or read valid FPS: {path}')
    return np.stack(frames), fps


def _to_uint8(frames: np.ndarray) -> np.ndarray:
    return np.clip(np.round(frames * 255.0), 0, 255).astype(np.uint8)


def _open_mp4_writer(path: Path, fps: float) -> Any:
    path.parent.mkdir(parents=True, exist_ok=True)
    return imageio.get_writer(
        str(path),
        fps=fps,
        codec='libx264',
        pixelformat='yuv420p',
        quality=None,
        ffmpeg_params=['-crf', '18', '-movflags', '+faststart'],
        macro_block_size=1,
    )


def _render_showcase_panel(
    chunk: StreamingChunkOutput,
    local_idx: int,
    generated_u8: np.ndarray,
) -> np.ndarray:
    """Compose a visual streaming-chunk decode frame: [Source | Reference | Live Chunk Output] + HUD."""
    src = chunk.source_frames[local_idx]
    ref = chunk.reference_canvas
    gen = generated_u8[local_idx]
    h, w, _ = gen.shape

    hud_h = 68
    panel_w = w * 3
    canvas = np.zeros((h + hud_h, panel_w, 3), dtype=np.uint8)
    canvas[:, :] = (18, 20, 26)
    canvas[hud_h:, :w] = src
    canvas[hud_h:, w:2 * w] = ref
    canvas[hud_h:, 2 * w:3 * w] = gen

    canvas[hud_h:, w - 1:w + 1] = (46, 50, 62)
    canvas[hud_h:, 2 * w - 1:2 * w + 1] = (46, 50, 62)

    img_bgr = cv2.cvtColor(canvas, cv2.RGB2BGR if hasattr(cv2, 'RGB2BGR') else cv2.COLOR_RGB2BGR)
    chunk_num = chunk.chunk_index + 1
    title = (
        f'WearAct-480p Stream  |  Chunk {chunk_num:02d}/{chunk.total_chunks:02d}  |  '
        f'Frames {chunk.frame_start:03d}-{chunk.frame_end - 1:03d}  |  '
        f'{chunk.num_steps}-Step Causal Denoise + 3D VAE Decode'
    )
    cv2.putText(img_bgr, title, (16, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (245, 247, 250), 2, cv2.LINE_AA)

    bar_x0, bar_y0, bar_h = 16, hud_h - 12, 5
    bar_w = panel_w - 32
    seg_w = max(4, bar_w // max(chunk.total_chunks, 1))
    for k in range(chunk.total_chunks):
        x0 = bar_x0 + k * seg_w
        x1 = min(bar_x0 + (k + 1) * seg_w - 3, panel_w - 16)
        if x1 <= x0:
            x1 = x0 + 2
        color = (0, 120, 255) if k == chunk.chunk_index else ((82, 214, 156) if k < chunk.chunk_index else (62, 66, 80))
        cv2.rectangle(img_bgr, (x0, bar_y0), (x1, bar_y0 + bar_h), color, -1)

    for idx, label in enumerate(('Source Input', 'Target Garment', f'WearAct Chunk {chunk_num:02d}')):
        x_pos = idx * w + 14
        y_pos = hud_h + 30
        cv2.rectangle(img_bgr, (x_pos - 6, y_pos - 20), (x_pos + len(label) * 11 + 8, y_pos + 8), (18, 20, 26), -1)
        cv2.putText(img_bgr, label, (x_pos, y_pos), cv2.FONT_HERSHEY_SIMPLEX, 0.58, (255, 255, 255), 1, cv2.LINE_AA)

    return cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)


def main() -> None:
    parser = argparse.ArgumentParser(description='WearAct-480p streaming single-GPU video virtual try-on CLI.')
    parser.add_argument('--model-path', required=True, help='Path to Wan2.2-TI2V-5B base weights directory')
    parser.add_argument('--checkpoint', required=True, help='Path to WearAct-480p directory or model.safetensors file')
    parser.add_argument('--backend-root', default=None, help='Optional custom wan_src backend directory (defaults to demo/third_party/wan_src)')
    parser.add_argument('--config', default=None, help='Optional JSON config overrides')
    parser.add_argument('--strict-checkpoint-metadata', action='store_true', help='Require architecture metadata inside checkpoint')
    parser.add_argument('--input-video', required=True, help='Source input video path')
    parser.add_argument('--reference-image', required=True, help='Target garment reference image path')
    parser.add_argument('--prompt', required=True, help='Try-on prompt (Chinese or English, e.g. with [image1])')
    parser.add_argument('--output-video', required=True, help='Output try-on MP4 path')
    parser.add_argument('--save-compare-video', default=None, help='Optional side-by-side Input | Reference | Output MP4 path')
    parser.add_argument('--save-stream-showcase', default=None, help='Optional chunk-by-chunk streaming decode showcase MP4 path')
    parser.add_argument('--stream-chunks-dir', default=None, help='Optional directory to save each decoded chunk MP4 progressively')
    parser.add_argument('--height', type=int, default=None, help='Explicit height (defaults to nearest 480p bucket)')
    parser.add_argument('--width', type=int, default=None, help='Explicit width (defaults to nearest 480p bucket)')
    parser.add_argument('--max-frames', type=int, default=None, help='Optional limit on number of input frames')
    parser.add_argument('--seed', type=int, default=42, help='Deterministic RNG seed (default: 42)')
    parser.add_argument('--device', default='cuda:0', help='CUDA device (default: cuda:0)')
    args = parser.parse_args()

    if not torch.cuda.is_available():
        raise RuntimeError('CUDA is required for WearAct-480p inference')
    if (args.height is None) != (args.width is None):
        parser.error('--height and --width must be supplied together')

    video, fps = _read_video_rgb(Path(args.input_video), max_frames=args.max_frames)
    reference = Image.open(args.reference_image).convert('RGB')

    torch.cuda.set_device(torch.device(args.device))
    pipe = WanVideoEditPipeline.from_pretrained(
        args.model_path,
        checkpoint=args.checkpoint,
        backend_root=args.backend_root,
        config=args.config,
        allow_legacy_checkpoint=not args.strict_checkpoint_metadata,
    ).to(args.device)

    out_path = Path(args.output_video)
    out_writer = _open_mp4_writer(out_path, fps)
    cmp_writer = _open_mp4_writer(Path(args.save_compare_video), fps) if args.save_compare_video else None
    show_writer = _open_mp4_writer(Path(args.save_stream_showcase), fps) if args.save_stream_showcase else None
    chunks_dir = Path(args.stream_chunks_dir) if args.stream_chunks_dir else None
    if chunks_dir is not None:
        chunks_dir.mkdir(parents=True, exist_ok=True)

    total_frames = 0
    try:
        for chunk in pipe.stream(
            args.prompt,
            video,
            reference,
            height=args.height,
            width=args.width,
            seed=args.seed,
        ):
            gen_u8 = _to_uint8(chunk.frames)
            n_frames = len(gen_u8)
            total_frames += n_frames
            print(
                f'[Chunk {chunk.chunk_index + 1:02d}/{chunk.total_chunks:02d} | '
                f'frames {chunk.frame_start:03d}-{chunk.frame_end - 1:03d} | '
                f'{chunk.num_steps}-step causal] decoded {n_frames} frames',
                flush=True,
            )

            chunk_writer = (
                _open_mp4_writer(
                    chunks_dir / f'chunk_{chunk.chunk_index:03d}_frames_{chunk.frame_start:03d}_{chunk.frame_end - 1:03d}.mp4',
                    fps,
                )
                if chunks_dir is not None
                else None
            )
            try:
                for i in range(n_frames):
                    frame_gen = gen_u8[i]
                    out_writer.append_data(frame_gen)
                    if chunk_writer is not None:
                        chunk_writer.append_data(frame_gen)
                    if cmp_writer is not None:
                        cmp_writer.append_data(
                            np.concatenate([chunk.source_frames[i], chunk.reference_canvas, frame_gen], axis=1)
                        )
                    if show_writer is not None:
                        show_writer.append_data(_render_showcase_panel(chunk, i, gen_u8))
            finally:
                if chunk_writer is not None:
                    chunk_writer.close()
    finally:
        out_writer.close()
        if cmp_writer is not None:
            cmp_writer.close()
        if show_writer is not None:
            show_writer.close()

    print(f'Saved {total_frames} streamed frames ({fps:g} FPS) -> {out_path}', flush=True)


if __name__ == '__main__':
    main()
