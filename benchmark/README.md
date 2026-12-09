<div align="center">

# WearAct-Bench — Dataset, Batch Inference & Evaluation

**English** | [**简体中文**](README_zh.md) | [**Scoring Protocol**](evaluation/README.md) | [**Repository Home**](../README.md)

</div>

**WearAct-Bench** is a comprehensive benchmark designed for **streaming, long-horizon, and interactive** video virtual try-on, covering three complementary evaluation subsets:

- **General Try-On (`short_diversity`)**: Diverse person videos (e-commerce, mirror selfies, dance, dynamic camera motion) paired across 5 garment categories (`tops`, `coats`, `pants`, `skirts`, `dresses`), balanced over 15 video and 11 garment attributes.
- **Long-Horizon Try-On (`long_video`)**: Extended streams evaluated specifically on their **final 5 seconds** to expose temporal accumulation drift.
- **Garment Interaction (`interaction`)**: Videos containing human–garment actions paired with event-level annotations (**Execution** events where the garment must respond, and **Rejection** events where unsupported responses must be suppressed). Event annotations are held strictly inside the evaluator and never given to the model under test.

---

## 1. Download WearAct-Bench (Hugging Face / ModelScope)

```bash
# International (Hugging Face)
python benchmark/download_dataset.py \
  --hub hf \
  --repo-id TaobaoTmall-AlgorithmProducts/WearAct-Bench \
  --output ./wearact-bench

# Mainland China Mirror (ModelScope)
python benchmark/download_dataset.py \
  --hub modelscope \
  --repo-id TaoTianGroup/WearAct-Bench \
  --output ./wearact-bench
```

Downloaded directory layout:

```text
wearact-bench/
├── tasks.jsonl           # Chinese editing instructions
├── tasks.en.jsonl        # English editing instructions (same task_ids & media paths)
└── media/
    ├── short_diversity/{videos,reference_images}/
    ├── long_video/{videos,reference_images}/
    └── interaction/{videos,reference_images}/
```

> Verify an existing local download without network traffic via `python benchmark/download_dataset.py --output ./wearact-bench --verify-only`.

---

## 2. Batch Streaming Inference (`infer_bench.py`)

`benchmark/infer_bench.py` shards tasks evenly across GPUs (`torchrun` or single-GPU), runs streaming chunk-by-chunk `WearAct-480p` generation with atomic file writes, supports `--resume`, and automatically writes `<output-dir>/model_outputs.jsonl` ready for `benchmark/evaluate.py`.

```bash
# 8-GPU parallel batch inference on Chinese manifest (or pass tasks.en.jsonl for English)
torchrun --nproc_per_node=8 benchmark/infer_bench.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --output-dir ./runs/wearact_480p \
  --save-compare

# Or via the convenience wrapper script (auto-detects single vs. multi-GPU via GPUS=...):
GPUS=0,1,2,3,4,5,6,7 bash benchmark/run_bench.sh \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --output-dir ./runs/wearact_480p
```

Useful flags:
- `--benchmarks short_diversity long_video interaction` — filter specific benchmark subsets.
- `--max-tasks N` / `--max-frames N` — cap the number of tasks or frames per video for quick smoke tests.
- `--no-resume` — overwrite previously generated outputs instead of skipping completed `task_id`s.

---

## 3. Automated VLM Scoring (`evaluate.py`)

> If running **scoring only** on pre-generated videos without installing PyTorch/GPU dependencies, you can optionally use the lightweight `pip install -r benchmark/requirements-score.txt` (requires `ffmpeg`/`ffprobe` on `PATH`).

### Step 1 — Dry-Run Manifest & Coverage Check (Zero API Calls)

```bash
python benchmark/evaluate.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --outputs-jsonl ./runs/wearact_480p/model_outputs.jsonl \
  --output ./runs/wearact_480p/scores \
  --model gemini-3-flash-preview \
  --dry-run
```

### Step 2 — Execute Full Evaluation

```bash
export GEMINI_API_KEY="YOUR_GEMINI_API_KEY"

python benchmark/evaluate.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --outputs-jsonl ./runs/wearact_480p/model_outputs.jsonl \
  --output ./runs/wearact_480p/scores \
  --model gemini-3-flash-preview \
  --execute
```

Generated reports under `./runs/wearact_480p/scores/`:
- `summary.json` & `results.jsonl` — Per-subset summaries (`short_diversity` `/30`, `long_video` `/30`, `interaction` `/5`) and task-level records.
- `short_diversity/` & `long_video/` — Per-frame & per-video judgments for General and Long-Horizon subsets.
- `interaction/` — Timestamp-evidenced `8 fps` video judgments for Garment Interaction.

For the exact mathematical aggregation formulas and judge prompts, see [`evaluation/README.md`](evaluation/README.md).
