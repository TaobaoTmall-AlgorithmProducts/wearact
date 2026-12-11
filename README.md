# WearAct: Streaming, High-Quality and Interactive Video Virtual Try-On

<div align="center">

<p>
  <a href="https://wearact-streaming-demo.alibaba-inc.com/"><img src="assets/badges/demo_720p.svg" height="22" alt="Try It: 720p Live"></a>&nbsp;
  <a href="https://taobaotmall-algorithmproducts.github.io/wearact/"><img src="assets/badges/homepage.svg" height="22" alt="Project: Homepage"></a>&nbsp;
  <a href="https://arxiv.org/abs/2612.13700"><img src="assets/badges/arxiv.svg" height="22" alt="arXiv: 2612.13700"></a>
  <br>
  <a href="https://huggingface.co/TaobaoTmall-AlgorithmProducts/WearAct-480p"><img src="assets/badges/hf_model.svg" height="22" alt="Model: Hugging Face"></a>&nbsp;
  <a href="https://huggingface.co/datasets/TaobaoTmall-AlgorithmProducts/WearAct-Bench"><img src="assets/badges/hf_bench.svg" height="22" alt="Benchmark: Hugging Face"></a>&nbsp;
  <a href="https://modelscope.cn/models/TaoTianGroup/WearAct-480p"><img src="assets/badges/ms_model.svg" height="22" alt="Model: ModelScope"></a>&nbsp;
  <a href="https://modelscope.cn/datasets/TaoTianGroup/WearAct-Bench"><img src="assets/badges/ms_bench.svg" height="22" alt="Benchmark: ModelScope"></a>
</p>

<p>
  <b>English</b> &nbsp;|&nbsp; <a href="README_zh.md"><b>简体中文</b></a>
</p>

<p>
  <a href="#resources">Open Resources</a> &bull;
  <a href="#news">News</a> &bull;
  <a href="#highlights">Highlights</a> &bull;
  <a href="#showcase">Showcase</a> &bull;
  <a href="#quickstart">Quick Start</a> &bull;
  <a href="#benchmark">WearAct-Bench</a> &bull;
  <a href="#method">Method</a> &bull;
  <a href="#citation">Citation</a>
</p>


https://github.com/user-attachments/assets/1dd10027-d54e-4975-b640-fe2c795cf4f3

<p>
  <sub>
    <b>🎬 Hero Showcase (1080p HD, with Audio):</b> Click the center button to play inline &nbsp;|&nbsp;
    <a href="https://cloud.video.taobao.com/vod/-hHpvEMEHK2lcnuMxdTsPWjrZeTOkGTUsZbQ9E99pTo.mp4"><b>▶ Full Technical Presentation (7:00)</b></a> &nbsp;&bull;&nbsp;
    <a href="https://taobaotmall-algorithmproducts.github.io/wearact/"><b>🌐 Interactive Gallery on Project Homepage</b></a>
  </sub>
</p>

</div>

---

<h2 id="resources">🚀 Open Resources</h2>

> *Note: The hosted **Online Demo runs at 720p HD**, while the open-source checkpoint released in this repository is **`WearAct-480p`**.*

| Resource | Link | Description |
| :--- | :--- | :--- |
| **▶ Try It (720p Live)** | [`wearact-streaming-demo.alibaba-inc.com`](https://wearact-streaming-demo.alibaba-inc.com/) | Click-to-try **720p HD** real-time interactive live-camera streaming virtual try-on experience. |
| **🌐 Project Homepage** | [`taobaotmall-algorithmproducts.github.io/wearact`](https://taobaotmall-algorithmproducts.github.io/wearact/) | Official project website featuring 100+ interactive video demos and side-by-side baseline comparisons. |
| **📄 Paper (arXiv)** | [`arXiv:2612.13700`](https://arxiv.org/abs/2612.13700) | WearAct technical report detailing streaming architecture, WearAlign, and Event-Guided Streaming RL. |
| **🤗 Model (Hugging Face)** | [`TaobaoTmall-AlgorithmProducts/WearAct-480p`](https://huggingface.co/TaobaoTmall-AlgorithmProducts/WearAct-480p) | International hub for open-source `WearAct-480p` streaming checkpoint weights. |
| **🤗 Benchmark (Hugging Face)** | [`TaobaoTmall-AlgorithmProducts/WearAct-Bench`](https://huggingface.co/datasets/TaobaoTmall-AlgorithmProducts/WearAct-Bench) | International hub for `WearAct-Bench` evaluation dataset and bilingual task manifests. |
| **📦 Model (ModelScope)** | [`TaoTianGroup/WearAct-480p`](https://modelscope.cn/models/TaoTianGroup/WearAct-480p) | Mainland China mirror for open-source `WearAct-480p` streaming checkpoint weights. |
| **📦 Benchmark (ModelScope)** | [`TaoTianGroup/WearAct-Bench`](https://modelscope.cn/datasets/TaoTianGroup/WearAct-Bench) | Mainland China mirror for `WearAct-Bench` evaluation dataset and bilingual task manifests. |

---

<h2 id="news">🔥 News</h2>

- **2026.12.11** — Fixed a config initialization bug in `WanDiffusionWrapper` ([#3](https://github.com/TaobaoTmall-AlgorithmProducts/wearact/pull/3)) where causal window and `tokencat_y_timestep_zero` settings were ignored; **if you cloned earlier and encountered inference errors or degraded quality (color/face drift), please `git pull` the latest code**.
- **2026.12.09** — Released the **`WearAct-480p`** streaming checkpoint, unified single-environment inference / benchmark / web-studio codebase, and **`WearAct-Bench`** dataset (on Hugging Face & ModelScope), alongside our **720p HD Online Interactive Demo**.
- **2026.12.09** — Released the [**WearAct Technical Report (`arXiv:2612.13700`)**](https://arxiv.org/abs/2612.13700) and [**Project Homepage**](https://taobaotmall-algorithmproducts.github.io/wearact/), introducing prompt-free user–garment interaction modeling, **WearAlign**, and **Event-Guided Streaming RL**.

---

<h2 id="highlights">✨ Overview & Key Highlights</h2>

**WearAct** is a real-time causal streaming video virtual try-on model built on `Wan2.2-5B`, supporting **prompt-free physical garment interactions** (lifting hoods, opening coats, pocketing hands) with minute-long stability:

- **⚡ Real-Time Streaming (`35.2 FPS` @ 480p)**: `2`-step chunk-wise causal generation with **537 ms** latency and $O(1)$ rolling KV/VAE cache memory (5-GPU deployment).
- **🤲 Prompt-Free Garment Interaction**: Naturally **executes** supported actions (e.g., pulling up a virtual hood) while **rejecting** unsupported ones (e.g., keeping a T-shirt collar flat).
- **👗 Couture Fidelity & Minute-Long Stability**: Preserves intricate textures (lace, tweed, layered gowns) across multi-minute streams without color or identity drift.
- **🏆 State-of-the-Art Performance**: Scores **90.02** on **WearAct-Bench** (vs. `84.84` for Decart Lucy VTON3.6), lowest VFID on **ViViD** (`8.41`), and **50.0%–71.5%** human preference win rates.

<div align="center">
  <img src="assets/figures/teaser.jpg" width="96%" alt="WearAct Paper Teaser">
  <br><sub><b>Prompt-Free Garment Interaction & Multi-Minute Stability:</b> Virtual jacket opening, virtual hood lifting, and drift-free 3-minute dance streams.</sub>
</div>

---

<h2 id="showcase">🎬 Showcase</h2>

### 1. Try on Anything in Your Closet — *One Dance Stream, Endless Couture Styles*

Transform a single dynamic dance performance into velvet hooded capes, Gothic corset dresses, feather-plume royal ballgowns, crimson satin mermaid dresses, and liquid metallic jumpsuits while preserving choreography, identity, and stage lighting.

<div align="center">

https://github.com/user-attachments/assets/b36ecf64-96fa-4e45-be4f-c164788f15ca

<p><sub><b>Multi-Outfit Couture Dance Showcase (0:19, 1080p HD)</b> &nbsp;&bull;&nbsp; 12 couture silhouettes across continuous stage &amp; studio dance streams</sub></p>
</div>

### 2. Live-Camera User Tests — *Step into Character*

Real-world users testing live webcam virtual try-on indoors and outdoors under handheld cameras, natural backlight, multi-person framing, and extreme costume silhouettes.

<div align="center">

https://github.com/user-attachments/assets/46ac2796-c818-400b-bf23-05f3b84b432d

<p><sub><b>In-the-Wild Live Camera User Tests (1:23, 1080p HD with Audio)</b> &nbsp;&bull;&nbsp; Side-by-side <code>SOURCE</code>, <code>GARMENT</code>, and live <code>WearAct</code> stream</sub></p>
</div>

### 3. Core Capabilities at a Glance

<table width="100%">
<tr>
<th width="50%">⚔️ Extreme Garment Complexity</th>
<th width="50%">🤲 Prompt-Free Garment Interaction</th>
</tr>
<tr>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/21281206-eedf-443b-aa85-af19028cf439

<sub>Faithfully synthesizes medieval steel plate armor, multi-layered buckled leather straps, Victorian Gothic gowns, and crimson hooded capes.</sub>
</td>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/075dfa7e-6920-4b72-a6af-ca0af7d39935

<sub><b>Executes</b> virtual fur-hood &amp; pocket interactions while naturally <b>rejecting</b> unsupported gestures on hoodless/pocketless tees.</sub>
</td>
</tr>
<tr>
<th width="50%">💃 High-Dynamic Street Choreography</th>
<th width="50%">⏱️ Minute-Long Streaming Consistency</th>
</tr>
<tr>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/c7cd6c9c-0431-4912-b99e-ce6d36e9d3d2

<sub>Tracks rapid 30 FPS hip-hop spins with realistic flamenco ruffle physics, floor reflections, and live mid-dance outfit switching.</sub>
</td>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/85ad050b-f588-47f9-aca0-0a6f1df80e51

<sub>Side-by-side Early (<code>00:04</code>) vs. Final 5s (<code>00:53</code>) comparison on 60s continuous dance streams with sheer floral lace and satin gowns.</sub>
</td>
</tr>
</table>

> 🌐 **Explore More Cases & Interactive Comparisons:** For 100+ full-length interactive multi-outfit demos and side-by-side baseline comparisons, visit our [**Official Project Homepage**](https://taobaotmall-algorithmproducts.github.io/wearact/).

---

<h2 id="quickstart">🚀 Quick Start</h2>

All three modules — **Streaming CLI Inference (`inference/`)**, **Benchmark Batch Inference & Scoring (`benchmark/`)**, and **Real-Time Web Studio (`demo/`)** — run inside **one unified Python environment**.

### 1. Environment Setup

```bash
git clone https://github.com/TaobaoTmall-AlgorithmProducts/WearAct.git
cd WearAct

conda create -n wearact python=3.11 -y
conda activate wearact

# Install PyTorch (2.6+ recommended, matching your CUDA version)
pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124

# Install unified dependencies
pip install -r requirements.txt
```

> **Optional**: Installing [`flash-attn`](https://github.com/Dao-AILab/flash-attention) accelerates causal attention (`inference/` and `demo/` automatically fall back to PyTorch SDPA when `flash-attn` is absent). Ensure `ffmpeg` is available on `PATH` for benchmark scoring.

---

### 2. Download Weights & WearAct-Bench (Hugging Face / ModelScope)

#### Option A — International Users (Hugging Face)

```bash
# 1) Download Wan2.2-TI2V-5B base components + WearAct-480p checkpoint -> ./weights/
python scripts/download_weights.py \
  --hub hf \
  --base-repo Wan-AI/Wan2.2-TI2V-5B \
  --model-repo TaobaoTmall-AlgorithmProducts/WearAct-480p \
  --output ./weights

# 2) Download WearAct-Bench dataset -> ./wearact-bench/
python benchmark/download_dataset.py \
  --hub hf \
  --repo-id TaobaoTmall-AlgorithmProducts/WearAct-Bench \
  --output ./wearact-bench
```

#### Option B — Mainland China Mirror (ModelScope 魔搭社区)

```bash
pip install modelscope

# 1) Download base weights + WearAct-480p checkpoint via ModelScope -> ./weights/
python scripts/download_weights.py \
  --hub modelscope \
  --base-repo Wan-AI/Wan2.2-TI2V-5B \
  --model-repo TaoTianGroup/WearAct-480p \
  --output ./weights

# 2) Download WearAct-Bench dataset via ModelScope -> ./wearact-bench/
python benchmark/download_dataset.py \
  --hub modelscope \
  --repo-id TaoTianGroup/WearAct-Bench \
  --output ./wearact-bench
```

<details>
<summary><b>Expected local directory layout</b></summary>

```text
WearAct/
├── weights/
│   ├── Wan2.2-TI2V-5B/
│   │   ├── config.json
│   │   ├── Wan2.2_VAE.pth
│   │   ├── models_t5_umt5-xxl-enc-bf16.pth
│   │   └── google/umt5-xxl/
│   └── WearAct-480p/
│       ├── config.json
│       └── model.safetensors
└── wearact-bench/
    ├── tasks.jsonl        # Chinese instructions
    ├── tasks.en.jsonl     # English instructions
    └── media/{short_diversity,long_video,interaction}/...
```
</details>

---

### 3. Single-Video Streaming Inference (`inference/`)

Two ready-to-run **15-second dance examples** (`dance_01` and `dance_02`) are bundled under [`assets/examples/`](assets/examples) with clean portrait dance clips (`22 fps`), target garment references, and bilingual prompts:

<div align="center">
  <img src="assets/posters/quick_examples_preview.jpg" width="98%" alt="Bundled 15-second dance examples preview">
</div>

```bash
# Dance Example 01 (15s studio dance + pink tweed collarless jacket)
python inference/main.py \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --input-video ./assets/examples/dance_01/input.mp4 \
  --reference-image ./assets/examples/dance_01/reference.png \
  --prompt "$(cat ./assets/examples/dance_01/prompt.txt)" \
  --output-video ./outputs/dance_01.mp4 \
  --save-compare-video ./outputs/dance_01_compare.mp4

# Dance Example 02 (15s stage dance + navy ruffled V-neck cardigan)
python inference/main.py \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --input-video ./assets/examples/dance_02/input.mp4 \
  --reference-image ./assets/examples/dance_02/reference.png \
  --prompt "$(cat ./assets/examples/dance_02/prompt.txt)" \
  --output-video ./outputs/dance_02.mp4 \
  --save-compare-video ./outputs/dance_02_compare.mp4
```

You can also consume decoded RGB chunks progressively in Python as each chunk finishes causal VAE decoding:

```python
from PIL import Image
from inference.pipeline_wan import WanVideoEditPipeline

pipe = WanVideoEditPipeline.from_pretrained(
    "./weights/Wan2.2-TI2V-5B",
    checkpoint="./weights/WearAct-480p/model.safetensors",
).to("cuda:0")

for chunk in pipe.stream(prompt, video_rgb_np, Image.open(ref_path).convert("RGB"), seed=42):
    # chunk.frames -> float32 RGB [N_chunk, H, W, 3] in [0, 1], yielded immediately per chunk
    handle_live_frames(chunk.chunk_index, chunk.frames)
```

> Detailed streaming API options (`--stream-chunks-dir`, `--save-stream-showcase`, aspect-ratio buckets): [`inference/README.md`](inference/README.md).

---

### 4. WearAct-Bench Batch Inference & VLM Scoring (`benchmark/`)

```bash
# 1) Multi-GPU distributed streaming batch inference (auto-resume + model_outputs.jsonl export)
torchrun --nproc_per_node=8 benchmark/infer_bench.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --output-dir ./runs/wearact_480p \
  --save-compare

# 2) Automated VLM evaluation (General + Long-Horizon frame judge & Interaction video judge)
export GEMINI_API_KEY="YOUR_API_KEY"
python benchmark/evaluate.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --outputs-jsonl ./runs/wearact_480p/model_outputs.jsonl \
  --output ./runs/wearact_480p/scores \
  --model gemini-3-flash-preview \
  --execute
```

> Single-GPU wrapper (`benchmark/run_bench.sh`), English manifests (`tasks.en.jsonl`), and scoring rubrics: [`benchmark/README.md`](benchmark/README.md) & [`benchmark/evaluation/README.md`](benchmark/evaluation/README.md).

---

### 5. Launch Interactive Real-Time Web Demo (`demo/`)

Start the local **`WearAct Streaming`** web studio supporting **live webcam selfie capture**, **MP4 upload**, **on-the-fly outfit switching**, and **88 built-in wardrobe items**:

```bash
# 5-GPU full-speed deployment (4 GPUs for DiT Sequence Parallelism + 1 GPU for VAE encoding -> 35.2 FPS @ 480p)
bash demo/run.sh --multi-gpu --gpus 0,1,2,3,4 --sp-size 4 --weights-dir ./weights

# Lightweight single-GPU 480p mode (runs VAE + DiT on a single GPU, default http://localhost:7997)
bash demo/run.sh --single-gpu --gpus 0 --weights-dir ./weights
```

If running on a remote GPU server, forward port `7997` to your local laptop (`ssh -N -L 7997:127.0.0.1:7997 user@remote-host`) and open `http://localhost:7997` in Chrome or Edge:

<div align="center">
  <img src="assets/posters/web_demo_ui_en.jpg" width="98%" alt="WearAct Streaming Real-Time Web Studio UI">
  <br><sub><b>WearAct Streaming Web Studio Interface (Live Camera Selfie Try-On):</b> <code>01 Source</code> (Live Webcam / Video Upload) &bull; <code>02 Outfit Result</code> (Real-Time Causal Stream) &bull; <code>03 Style & Direction</code> &bull; <code>04 Built-in Wardrobe</code> (EN/中文 bilingual toggle).</sub>
</div>

> Multi-GPU SP topology, HTTPS webcam forwarding, and optional online person/face gates: [`demo/README.md`](demo/README.md).

---

<h2 id="benchmark">📊 WearAct-Bench & Quantitative Evaluation</h2>

Existing video try-on benchmarks test only short, passive clips. **WearAct-Bench** evaluates streaming, interactive virtual try-on across three complementary subsets:
- **General Try-On**: Diverse garments (`tops`, `coats`, `pants`, `skirts`, `dresses`) balanced across 15 video and 11 garment attributes, scored on Garment Fidelity, Non-Edit Preservation, and Visual Quality (`/30`).
- **Long-Horizon Try-On**: Extended streams scored on their **final 5 seconds** to measure late-stage accumulation drift (`/30`).
- **Garment Interaction**: Annotated **Execution** events (requiring physical garment response) and **Rejection** events (where unsupported actions must be suppressed), scored at `8 fps` on Action Appropriateness, Garment Response, and Try-On Quality (`/5`).

<div align="center">
  <img src="assets/figures/benchmark.png" width="96%" alt="WearAct-Bench Subsets and Statistics">
</div>

### Main Results on WearAct-Bench

| Method | Mode | General Total $\uparrow$ (`/30`) | Long-Horizon Total $\uparrow$ (`/30`) | Interaction Response $\uparrow$ (`/5`) | Interaction Total $\uparrow$ (`/5`) | **Overall** $\uparrow$ (`/100`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| MiniMax H3 *(50-step, Qwen PE)* | Offline Bidir. | 28.27 | — | 2.73 | 3.98 | — |
| JoyAI-Video-Edit | Open Streaming | 21.90 | 19.49 | 2.42 | 3.73 | 70.86 |
| Vidu S2-Editing | Commercial API | 25.05 | 24.06 | 1.61 | 3.28 | 76.44 |
| XMax-X2.1 | Commercial API | 23.18 | 24.64 | 2.56 | 3.57 | 76.95 |
| Decart Lucy VTON3.6 | Commercial API | 26.84 | 25.49 | 2.85 | 4.00 | 84.84 |
| **WearAct-720p (Ours)** | **Causal 2-Step** | **28.39** | **27.61** | **3.09** | **4.17** | **90.02** |

<div align="center">
  <img src="assets/figures/human_preference.png" width="92%" alt="Blinded Human Preference GSB Study">
  <br><sub><b>Blinded Human Preference (GSB, 21 Annotators):</b> WearAct is preferred in <b>50.0%–71.5%</b> of judgments against every open-source and commercial baseline (with baselines preferred in at most 23.7%).</sub>
</div>

---

<h2 id="method">🧠 Method Overview</h2>

<div align="center">
  <img src="assets/figures/framework.png" width="98%" alt="WearAct Training and Streaming Framework">
</div>

1. **Interaction-Rich Triplet Construction**: Starting from real human–garment interaction videos, an image editor removes the manipulated structure on the first frame and corrects hand states; a fine-tuned bidirectional video editor propagates this edit to synthesize clean **Execution** $(v_{\mathrm{edit}}, g_{\mathrm{real}}) \to v_{\mathrm{real}}$ and **Rejection** $(v_{\mathrm{real}}, g_{\mathrm{edit}}) \to v_{\mathrm{edit}}$ training pairs.
2. **Multi-Task Bidirectional SFT + WearAlign**: Jointly trains across image/video try-on, general editing, and image-derived camera-trajectory clips, aligning first-frame video and image latent predictions via KL divergence + Pearson correlation (**WearAlign**).
3. **Progressive Causal Streaming Distillation**: Bridges the full-attention teacher to a `2`-step causal student one factor at a time: **Stage 1** Teacher Forcing under rolling `[r, z_1, z_{j-1}]` causal context → **Stage 2** Self-Rollout Causal DMD → **Stage 3** Minute-Long Asymmetric Bidirectional DMD to eliminate long-horizon drift.
4. **Event-Guided Streaming RL**: Places rollout pivots near confirmed interaction events, forks candidate trajectories under shared history, and evaluates a two-chunk `[Current + Future]` window with garment-conditioned rewards while updating only the forked pivot chunk.

<div align="center">
  <img src="assets/figures/streaming_rl.png" width="84%" alt="Event-Guided Streaming RL">
</div>

---

## 🗂️ Repository Structure

```text
WearAct/
├── requirements.txt             # Unified environment for inference, benchmark & web demo
├── scripts/
│   └── download_weights.py      # Dual-hub (Hugging Face / ModelScope) weight downloader
├── inference/                   # Streaming chunk-by-chunk pipeline & CLI (EN/ZH docs)
│   ├── pipeline_wan.py          # WanVideoEditPipeline (.stream() & offline __call__)
│   └── main.py                  # Single-video streaming CLI
├── benchmark/                   # WearAct-Bench manifests, distributed runner & VLM judge (EN/ZH docs)
│   ├── download_dataset.py      # Dual-hub (Hugging Face / ModelScope) dataset downloader
│   ├── infer_bench.py           # Single/multi-GPU streaming batch inference
│   ├── evaluate.py              # Automated Gemini VLM evaluation entrypoint
│   └── evaluation/              # Frame-quality & 8-fps video interaction scoring modules
├── demo/                        # Real-time WearAct Streaming Web Studio (EN/ZH docs)
│   ├── run.sh                   # 5-GPU Ulysses SP & single-GPU launcher
│   └── src/streamedit/          # FastAPI WebSocket streaming server & web studio UI
└── assets/                      # Shields badges, 15s dance examples, HD posters & paper figures
```

---

## 🙏 Acknowledgements

WearAct builds upon and draws inspiration from outstanding open-source works, including [**Wan2.2**](https://github.com/Wan-AI/Wan2.2), [**JoyAI-Video-Edit**](https://github.com/jd-opensource/JoyAI-Video-Edit), [**Causal-Forcing++**](https://github.com/thu-ml/Causal-Forcing), [**Self-Gradient-Forcing**](https://github.com/zhuang2002/Self_Gradient_Forcing), [**Diffusers**](https://github.com/huggingface/diffusers), [**FlashAttention**](https://github.com/Dao-AILab/flash-attention), and [**PyTorch**](https://pytorch.org/). Automated evaluation in WearAct-Bench utilizes the Gemini multimodal API. We sincerely thank the authors and open-source communities for their foundational contributions.

---

<h2 id="citation">📝 Citation</h2>

```bibtex
@misc{chen2026wearactstreaminghighqualityinteractive,
      title={WearAct: Streaming, High-Quality and Interactive Video Virtual Try-On}, 
      author={Mengting Chen and Zuan Gao and Taihang Hu and Yefeng Shen and Xingjian Wang and Zhao Wang and Zhengtao Wu and Hao Yan and Ge Wu and Hao Sun and Tao Liu and Yaqi Cai and Wei Li and Bo Zheng},
      year={2026},
      eprint={2612.13700},
      archivePrefix={arXiv},
      primaryClass={cs.CV},
      url={https://arxiv.org/abs/2612.13700}, 
}
```
