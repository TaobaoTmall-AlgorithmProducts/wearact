<div align="center">

# WearAct Streaming — Real-Time 480p Web Studio

**English** | [**简体中文**](README_zh.md) | [**Repository Home**](../README.md)

</div>

`demo/` provides the interactive, low-latency **`WearAct Streaming`** web application supporting **live webcam selfie capture**, **uploaded MP4 streams**, **custom reference uploads**, and **88 built-in wardrobe items** with bilingual (`EN` / `中文`) UI switching.

<div align="center">
  <img src="../assets/posters/web_demo_ui_en.jpg" width="98%" alt="WearAct Streaming Web Studio Interface">
</div>

---

## 1. Web Studio Interface Guide

Once launched, opening `http://localhost:7997` presents four clean studio panels:
1. **`01 Source`**: Toggle between **Live Camera** (`Portrait` / `Landscape` / `Native` aspect ratio, adjustable sampling FPS) and **Upload Video** (streams local MP4 files through the same chunk-by-chunk pipeline).
2. **`02 Outfit Result`**: Displays the real-time `WearAct-480p` causal stream (`2` denoising steps/chunk, rolling `window_chunk_sink` KV cache, persistent causal 3D VAE decode) with optional fullscreen side-by-side comparison and MP4/ZIP recording export.
3. **`03 Style & Direction`**: Upload any custom garment image on the fly or edit the styling instruction (`[image1]`); changing garments resets history cleanly to apply the new outfit immediately.
4. **`04 Wardrobe`**: Browse **88 curated garments** organized across `Tops`, `Coats`, `Pants`, `Skirts`, and `Dresses` with pre-populated English and Chinese captions.

---

## 2. Launch Commands

Run from the repository root (assuming `./weights` is downloaded as shown in [`../README.md#quickstart`](../README.md#quickstart)):

### Option A — 5-GPU Sequence-Parallel Deployment (Full Real-Time Speed, Recommended)

Matches our benchmarked real-time setup (**`4` GPUs for DiT Ulysses Sequence Parallelism + `1` dedicated GPU for asynchronous causal VAE encoding**, sustaining **`35.2 FPS` @ `480p`**):

```bash
bash demo/run.sh --multi-gpu --gpus 0,1,2,3,4 --sp-size 4 --weights-dir ./weights
```

### Option B — Single-GPU 480p Mode (Lightweight Local Setup)

Runs causal 3D VAE encode/decode and 2-step DiT inside a single Python process on `cuda:0`:

```bash
bash demo/run.sh --single-gpu --gpus 0 --weights-dir ./weights
# Or via the shorthand wrapper:
WAN_DEMO_GPU=0 WAN_DEMO_PORT=7997 bash demo/demo.sh single
```

---

## 3. Remote Server Access & Optional Settings

- **SSH Port Forwarding (Important for Webcam Access)**: Modern browsers only enable `navigator.mediaDevices.getUserMedia` on `http://localhost` or `https://` origins. When running on a remote GPU server, forward the port locally so Chrome/Edge treats it as `localhost`:
  ```bash
  ssh -N -L 7997:127.0.0.1:7997 user@your-gpu-server
  ```
  Then open `http://localhost:7997`.
- **Optional Online Person/Face Detectors**: If `./weights/detectors/{face_detection_yunet_2023mar.onnx,yolov8n.onnx}` are placed in `./weights/detectors/`, online framing gates automatically pause editing when no person is in view; if absent, the server gracefully bypasses the gates.
- **Optional Prompt Enhancement / Auto-Captioning**: Disabled automatically when `OPENAI_API_KEY` is unset (built-in wardrobe items work offline via `captions.json`). Set `OPENAI_API_KEY` and `OPENAI_BASE_URL` to enable live VLM captioning on custom uploaded garments.
