#!/usr/bin/env bash
# Portable 480p WearAct Streaming web demo launcher.
# Usage:
#   bash demo.sh                 # default: single-GPU 480p on GPU 0, port 7997
#   bash demo.sh single          # single-GPU 480p
#   bash demo.sh multi           # multi-GPU 480p (sequence parallel)
#   WAN_DEMO_GPU=1 WAN_DEMO_PORT=8082 bash demo.sh single
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

DEMO_MODE="${1:-single}"
case "$DEMO_MODE" in
  single|single-gpu|480p) DEMO_MODE=single ;;
  multi|multi-gpu) DEMO_MODE=multi ;;
  -h|--help)
    cat <<'EOF'
Usage: bash demo.sh [single|multi]
  single: 1 GPU 480p web demo (default: WAN_DEMO_GPU=0, WAN_DEMO_PORT=7997)
  multi:  multi-GPU 480p sequence-parallel demo (WAN_VISIBLE_GPUS=0,1,2,3,4, WAN_SP_SIZE=4)
EOF
    exit 0 ;;
  *) echo "Unknown demo mode: $DEMO_MODE (use single or multi)" >&2; exit 2 ;;
esac

WEIGHTS_DIR="${WEIGHTS_DIR:-$SCRIPT_DIR/../weights}"
PORT="${WAN_DEMO_PORT:-7997}"

if [ "$DEMO_MODE" = single ]; then
  exec bash "$SCRIPT_DIR/run.sh" 480p \
    --single-gpu --gpus "${WAN_DEMO_GPU:-0}" \
    --weights-dir "$WEIGHTS_DIR" \
    --freeze-kv-on-static --static-diff-thresh 0.5 \
    --port "$PORT"
else
  WAN_VISIBLE_GPUS="${WAN_VISIBLE_GPUS:-0,1,2,3,4}" \
  WAN_SP_SIZE="${WAN_SP_SIZE:-4}" \
  exec bash "$SCRIPT_DIR/run.sh" 480p \
    --multi-gpu \
    --weights-dir "$WEIGHTS_DIR" \
    --freeze-kv-on-static --static-diff-thresh 0.5 \
    --port "$PORT"
fi
