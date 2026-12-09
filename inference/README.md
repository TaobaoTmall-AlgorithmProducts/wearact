<div align="center">

# WearAct-480p — Chunk-Wise Streaming Inference

**English** | [**简体中文**](README_zh.md) | [**Repository Home**](../README.md)

</div>

`inference/` implements the standalone, chunk-by-chunk causal streaming virtual try-on pipeline for **WearAct-480p** ([`pipeline_wan.py`](pipeline_wan.py)) and its command-line runner ([`main.py`](main.py)), sharing the exact causal `TokenCat` architecture, dynamic RoPE offset, and persistent 3D VAE caches used by the real-time web demo.

---

## 1. Streaming Architecture

For an incoming RGB video stream and a garment reference image, `WanVideoEditPipeline` processes video chunks sequentially without peeking at future frames:

1. **Resolution Bucketing & Preprocessing**: Automatically matches the input aspect ratio to the nearest `480p` bucket (`(480, 832)`, `(544, 736)`, `(640, 640)`, `(736, 544)`, or `(832, 480)`), center-crops the video frames, and letterboxes the garment reference onto a clean white canvas.
2. **Incremental Causal 3D VAE Encoding**: Encodes **Chunk 0** (`5` RGB frames $\to 2$ latent frames) to initialize causal encoder caches, then encodes **8 RGB frames** ($\to 2$ latent frames) on every subsequent chunk.
3. **Rolling `Sink + Recent` Causal Denoising**: Runs `4` steps on Chunk 0 to anchor garment detail and identity, followed by **`2` steps per chunk** for the rest of the stream. Keys and values retain only the garment reference $r$, the first generated chunk $z_1$ (sink tokens), and the rolling window of recent chunks, keeping GPU memory strictly bounded over arbitrarily long videos.
4. **Immediate Causal 3D VAE Decoding**: Decodes each denoised latent chunk through persistent decoder caches and yields float32 RGB frames (`StreamingChunkOutput`) immediately.

---

## 2. Command-Line Usage

Run from the repository root (with `./weights` downloaded via [`../README.md#quickstart`](../README.md#quickstart)):

```bash
# Stream Dance Example 01 and also export a 3-panel [Source | Reference | WearAct] MP4
python inference/main.py \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --input-video ./assets/examples/dance_01/input.mp4 \
  --reference-image ./assets/examples/dance_01/reference.png \
  --prompt "$(cat ./assets/examples/dance_01/prompt.txt)" \
  --output-video ./outputs/dance_01.mp4 \
  --save-compare-video ./outputs/dance_01_compare.mp4
```

### Key CLI Flags

| Argument | Default | Description |
| :--- | :---: | :--- |
| `--model-path` | *(required)* | Directory containing `Wan2.2-TI2V-5B` (`config.json`, `Wan2.2_VAE.pth`, T5 weights & tokenizer). |
| `--checkpoint` | *(required)* | Path to `WearAct-480p` directory or `WearAct-480p/model.safetensors`. |
| `--input-video` | *(required)* | Path to input MP4/MOV video. |
| `--reference-image` | *(required)* | Path to target garment reference image (`PNG` / `JPG` / `WEBP`). |
| `--prompt` | *(required)* | Editing instruction (English or Chinese, referencing `[image1]`). |
| `--output-video` | *(required)* | Destination path for streamed output MP4. |
| `--save-compare-video` | `None` | Optional path to save synchronized `Input | Reference | Output` MP4. |
| `--stream-chunks-dir` | `None` | Optional folder to save each decoded chunk (`chunk_000_*.mp4`, `chunk_001_*.mp4`, ...) as soon as it finishes. |
| `--save-stream-showcase` | `None` | Optional path to save a 3-panel progressive chunk-decode HUD video. |
| `--height`, `--width` | Auto-bucket | Override target resolution explicitly (multiples of `16`). |
| `--max-frames` | `None` | Truncate input video to the first $N$ frames for quick testing. |
| `--seed` | `42` | Deterministic random seed (`noise_gen` and `step_gen`). |

---

## 3. Python Streaming & Offline API

```python
import cv2
import numpy as np
from PIL import Image
from inference.pipeline_wan import WanVideoEditPipeline

pipe = WanVideoEditPipeline.from_pretrained(
    "./weights/Wan2.2-TI2V-5B",
    checkpoint="./weights/WearAct-480p/model.safetensors",
).to("cuda:0")

# 1) Progressive chunk-by-chunk streaming generator
for chunk in pipe.stream(
    prompt="Replace the person's top with the pink tweed jacket in [image1].",
    video=video_rgb_uint8,                         # np.ndarray [T, H, W, 3]
    reference_image=Image.open("ref.png").convert("RGB"),
    seed=42,
):
    # chunk.frames: np.ndarray [N_chunk, H, W, 3] in [0, 1]
    print(f"Chunk {chunk.chunk_index + 1}/{chunk.total_chunks}: frames {chunk.frame_start}..{chunk.frame_end - 1}")

# 2) Full-clip convenience call (collects all streamed chunks into one array)
result = pipe(prompt, video_rgb_uint8, Image.open("ref.png").convert("RGB"), seed=42)
frames_float = result.frames  # [T_out, H, W, 3]
```
