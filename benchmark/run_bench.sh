#!/usr/bin/env bash
# Single-GPU or multi-GPU batch inference launcher for WearAct-Bench (480p).
# Examples:
#   GPUS=0 INPUT_JSONL=./wearact-bench/tasks.jsonl OUTPUT_DIR=./runs/wearact_480p bash benchmark/run_bench.sh
#   GPUS=0,1,2,3,4,5,6,7 INPUT_JSONL=./wearact-bench/tasks.jsonl OUTPUT_DIR=./runs/wearact_480p bash benchmark/run_bench.sh --save-compare
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PYTHON_BIN="${PYTHON_BIN:-python}"
GPUS="${GPUS:-${CUDA_VISIBLE_DEVICES:-0}}"
MODEL_PATH="${MODEL_PATH:-$REPO_ROOT/weights/Wan2.2-TI2V-5B}"
CHECKPOINT="${CHECKPOINT:-$REPO_ROOT/weights/WearAct-480p/model.safetensors}"
INPUT_JSONL="${INPUT_JSONL:-$REPO_ROOT/wearact-bench/tasks.jsonl}"
OUTPUT_DIR="${OUTPUT_DIR:-$REPO_ROOT/runs/wearact_480p}"

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  cat <<'EOF'
Usage: GPUS=0[,1,...] INPUT_JSONL=path/to/tasks.jsonl OUTPUT_DIR=path/to/out bash benchmark/run_bench.sh [extra infer_bench.py args...]

Environment overrides:
  PYTHON_BIN   Python interpreter (default: python)
  GPUS         Comma-separated CUDA device IDs (default: 0)
  MODEL_PATH   Wan2.2-TI2V-5B directory (default: ./weights/Wan2.2-TI2V-5B)
  CHECKPOINT   WearAct-480p checkpoint path (default: ./weights/WearAct-480p/model.safetensors)
  INPUT_JSONL  Benchmark manifest tasks.jsonl or tasks.en.jsonl
  OUTPUT_DIR   Directory to save videos/ and model_outputs.jsonl
EOF
  exit 0
fi

export CUDA_VISIBLE_DEVICES="$GPUS"
IFS=',' read -r -a GPU_ARR <<< "$GPUS"
NUM_GPUS="${#GPU_ARR[@]}"

if [ "$NUM_GPUS" -gt 1 ]; then
  exec "$PYTHON_BIN" -m torch.distributed.run --standalone --nnodes=1 --nproc_per_node="$NUM_GPUS" \
    "$SCRIPT_DIR/infer_bench.py" \
    --input-jsonl "$INPUT_JSONL" \
    --model-path "$MODEL_PATH" \
    --checkpoint "$CHECKPOINT" \
    --output-dir "$OUTPUT_DIR" \
    "$@"
else
  exec "$PYTHON_BIN" "$SCRIPT_DIR/infer_bench.py" \
    --input-jsonl "$INPUT_JSONL" \
    --model-path "$MODEL_PATH" \
    --checkpoint "$CHECKPOINT" \
    --output-dir "$OUTPUT_DIR" \
    "$@"
fi
