#!/usr/bin/env bash
# Optional local VLM server launcher for automatic garment captioning (--use-pe).
# By default the demo starts cleanly with `--no-use-pe` and uses built-in bilingual
# closet captions + user prompts. Launch this only if you want live captioning of
# arbitrary uploaded garment photos.
set -euo pipefail

VLM_MODEL="${VLM_MODEL:-Qwen/Qwen2.5-VL-7B-Instruct}"
VLM_PORT="${VLM_PORT:-40011}"
VLM_TP="${VLM_TP:-1}"
VLM_GPUS="${CUDA_VISIBLE_DEVICES:-0}"

if ! command -v vllm >/dev/null 2>&1; then
  echo "[vllm] vllm is not installed. Install with: pip install vllm" >&2
  exit 1
fi

echo "[vllm] Serving ${VLM_MODEL} on GPUs=${VLM_GPUS}, port=${VLM_PORT} (TP=${VLM_TP})"
CUDA_VISIBLE_DEVICES="${VLM_GPUS}" \
exec vllm serve "${VLM_MODEL}" \
  --served-model-name "${VLM_MODEL}" \
  --tensor-parallel-size "${VLM_TP}" \
  --port "${VLM_PORT}" \
  --max-model-len 16384 \
  --enable-prefix-caching \
  --gpu-memory-utilization 0.85
