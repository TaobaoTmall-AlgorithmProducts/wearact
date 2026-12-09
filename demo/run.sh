#!/bin/bash
# Launch the WearAct-480p real-time streaming video-edit web demo.
# Examples:
#   bash run.sh                                              # Single-GPU 480p (GPU 0, PE off by default)
#   bash run.sh --single-gpu --gpus 0 --weights-dir ../weights
#   bash run.sh --multi-gpu --gpus 0,1,2,3,4 --sp-size 4 --weights-dir ../weights
set -euo pipefail

CALLER_PWD="$(pwd)"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"

_resolve_caller_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$CALLER_PWD" "$1" ;;
  esac
}

PRESET="480p"
MODE="${WAN_EXECUTION_MODE:-auto}"
DRY_RUN=0
SERVER_ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    480p) PRESET="480p"; shift ;;
    --single-gpu) MODE=single; shift ;;
    --multi-gpu) MODE=multi; shift ;;
    --gpus)
      [ "$#" -ge 2 ] || { echo "[run] --gpus requires a comma-separated GPU list" >&2; exit 2; }
      WAN_VISIBLE_GPUS="$2"; shift 2 ;;
    --sp-size)
      [ "$#" -ge 2 ] || { echo "[run] --sp-size requires a positive integer" >&2; exit 2; }
      WAN_SP_SIZE="$2"; shift 2 ;;
    --weights-dir)
      [ "$#" -ge 2 ] || { echo "[run] --weights-dir requires a directory path" >&2; exit 2; }
      WEIGHTS_DIR="$(_resolve_caller_path "$2")"; shift 2 ;;
    --weights-dir=*)
      WEIGHTS_DIR="$(_resolve_caller_path "${1#*=}")"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      cat <<'HELP'
Usage: bash run.sh [480p] [--single-gpu|--multi-gpu] [--gpus IDS] [--sp-size N] [--dry-run] [server args...]
  Single-GPU 480p: bash run.sh --single-gpu --gpus 0 --weights-dir ../weights
  Multi-GPU  480p: bash run.sh --multi-gpu --gpus 0,1,2,3,4 --sp-size 4 --weights-dir ../weights
  --single-gpu: single Python process; VAE encoder, DiT, and decoder share one GPU.
  --multi-gpu:  Ulysses sequence-parallel DiT ranks (+ optional independent VAE encoder GPU).
  Environment: WAN_VISIBLE_GPUS, WAN_SP_SIZE, WAN_VAE_ENCODER_INDEPENDENT, WEIGHTS_DIR, WAN_PYTHON.
  --dry-run validates the launch configuration and prints the command without loading models.
HELP
      exit 0 ;;
    *) SERVER_ARGS+=("$1"); shift ;;
  esac
done
set -- "${SERVER_ARGS[@]}"
case "$MODE" in auto|single|multi) ;; *) echo "[run] invalid WAN_EXECUTION_MODE: $MODE" >&2; exit 2 ;; esac

export STREAMEDIT_CAMERA_UPLINK_CODEC="${STREAMEDIT_CAMERA_UPLINK_CODEC:-h264-hq}"
export STREAMEDIT_FILE_INGEST="${STREAMEDIT_FILE_INGEST:-auto}"

# 480p portrait default: latent grid 52x30 -> 832x480 px (orientation & buckets switch dynamically in UI).
WAN_LATENT_HW="${WAN_LATENT_HW:-52,30}"
export WAN_TARGET_QUEUE_DELAY_MS="${WAN_TARGET_QUEUE_DELAY_MS:-100}"
PRESET_ARGS=()

# --- Model & Config ---------------------------------------------------------
DEFAULT_WEIGHTS_PARENT="$REPO_ROOT/../weights"
if [ -d "$DEFAULT_WEIGHTS_PARENT" ]; then
  WEIGHTS_DIR="${WEIGHTS_DIR:-$DEFAULT_WEIGHTS_PARENT}"
else
  WEIGHTS_DIR="${WEIGHTS_DIR:-$REPO_ROOT/weights}"
fi
WAN_CONFIG="${WAN_CONFIG:-$REPO_ROOT/src/streamedit/configs/causal_cd_tokencat_infer.yaml}"

IFS=, read -r WAN_LATENT_H WAN_LATENT_W WAN_LATENT_EXTRA <<< "$WAN_LATENT_HW"
if [[ ! "$WAN_LATENT_H" =~ ^[1-9][0-9]*$ ]] || [[ ! "$WAN_LATENT_W" =~ ^[1-9][0-9]*$ ]] || \
   [ -n "${WAN_LATENT_EXTRA:-}" ]; then
  echo "[run] ERROR: WAN_LATENT_HW must be positive H,W: $WAN_LATENT_HW" >&2
  exit 1
fi
WAN_HEIGHT=$((WAN_LATENT_H * 16))
WAN_WIDTH=$((WAN_LATENT_W * 16))

# --- GPUs / sequence parallel ----------------------------------------------
GPU_LIST="${WAN_VISIBLE_GPUS:-${CUDA_VISIBLE_DEVICES:-}}"
if [ "$MODE" = auto ]; then
  if [ -n "$GPU_LIST" ] && [[ "$GPU_LIST" == *,* ]] && [ "${WAN_SP_SIZE:-1}" -gt 1 ]; then
    MODE=multi
  elif [ -n "${WAN_SP_SIZE:-}" ] && [ "${WAN_SP_SIZE:-1}" -gt 1 ]; then
    MODE=multi
  else
    MODE=single
  fi
fi

if [ "$MODE" = single ]; then
  GPU_LIST="${GPU_LIST:-0}"
  if [[ "$GPU_LIST" == *,* ]] || [ -z "$GPU_LIST" ]; then
    echo "[run] single-GPU mode requires exactly one visible GPU; use --gpus 0 (or WAN_VISIBLE_GPUS=0)" >&2
    exit 2
  fi
  WAN_SP_SIZE=1
  export WAN_VAE_ENCODER_INDEPENDENT=0
  export WAN_SP_VAE_DECODE=0
  unset RANK LOCAL_RANK WORLD_SIZE LOCAL_WORLD_SIZE GROUP_RANK ROLE_RANK ROLE_WORLD_SIZE MASTER_ADDR MASTER_PORT
  DEVICE_ARGS=(--wan-vae-encoder-independent false --device cuda:0)
else
  GPU_LIST="${GPU_LIST:-0,1,2,3,4}"
  WAN_SP_SIZE="${WAN_SP_SIZE:-4}"
  export WAN_VAE_ENCODER_INDEPENDENT="${WAN_VAE_ENCODER_INDEPENDENT:-1}"
  export WAN_SP_VAE_DECODE="${WAN_SP_VAE_DECODE:-1}"
  DEVICE_ARGS=()
fi

if [[ ! "$WAN_SP_SIZE" =~ ^[1-9][0-9]*$ ]] || [[ ! "$WAN_VAE_ENCODER_INDEPENDENT" =~ ^[01]$ ]]; then
  echo "[run] WAN_SP_SIZE must be positive; WAN_VAE_ENCODER_INDEPENDENT must be 0 or 1" >&2
  exit 2
fi
IFS=, read -r -a VISIBLE_GPUS <<< "$GPU_LIST"
REQUIRED_GPUS=$((WAN_SP_SIZE + WAN_VAE_ENCODER_INDEPENDENT))
if [ "${#VISIBLE_GPUS[@]}" -lt "$REQUIRED_GPUS" ] || [[ "$GPU_LIST" == ,* || "$GPU_LIST" == *, || "$GPU_LIST" == *,,* ]]; then
  echo "[run] need $REQUIRED_GPUS visible GPUs ($WAN_SP_SIZE DiT + $WAN_VAE_ENCODER_INDEPENDENT encoder), got: $GPU_LIST" >&2
  exit 2
fi
for ((i=0; i<${#VISIBLE_GPUS[@]}; i++)); do
  for ((j=0; j<i; j++)); do
    if [ "${VISIBLE_GPUS[i]}" = "${VISIBLE_GPUS[j]}" ]; then
      echo "[run] duplicate visible GPU: ${VISIBLE_GPUS[i]}" >&2; exit 2
    fi
  done
done

export CUDA_VISIBLE_DEVICES="$GPU_LIST"
export WAN_SP_SIZE
export WAN_VAE_ENCODE_SPLIT="${WAN_VAE_ENCODE_SPLIT:-1}"
export WAN_VAE_DECODE_SPLIT="${WAN_VAE_DECODE_SPLIT:-1}"
export WAN_CUDA_GRAPH="${WAN_CUDA_GRAPH:-1}"
export SAGE_ATTENTION_DISABLE="${SAGE_ATTENTION_DISABLE:-1}"
export WAN_REPORT_TIMING="${WAN_REPORT_TIMING:-1}"
PYTHON_BIN="${WAN_PYTHON:-python}"

if [ "$WAN_SP_SIZE" -gt 1 ]; then
  export OMP_NUM_THREADS="${OMP_NUM_THREADS:-8}"
  export TORCH_NCCL_HIGH_PRIORITY="${TORCH_NCCL_HIGH_PRIORITY:-1}"
  LAUNCHER=("$PYTHON_BIN" -m torch.distributed.run --standalone --nnodes=1 --nproc_per_node="$WAN_SP_SIZE")
else
  LAUNCHER=("$PYTHON_BIN")
fi
printf '[run] preset=%s mode=%s visible_gpus=%s sp_size=%s independent_vae=%s\n' "$PRESET" "$MODE" "$CUDA_VISIBLE_DEVICES" "$WAN_SP_SIZE" "$WAN_VAE_ENCODER_INDEPENDENT"

# --- Browser playback / uplink ---------------------------------------------
export WAN_SMOOTH_PLAYBACK="${WAN_SMOOTH_PLAYBACK:-true}"
export WAN_PLAYOUT_CLOCK="${WAN_PLAYOUT_CLOCK:-true}"
export WAN_MAX_QUEUE_DELAY_MS="${WAN_MAX_QUEUE_DELAY_MS:-180}"
export WAN_FILE_PLAYBACK_BUFFER_MS="${WAN_FILE_PLAYBACK_BUFFER_MS:-200}"
export WAN_FILE_PLAYBACK_SUPPLY_FPS="${WAN_FILE_PLAYBACK_SUPPLY_FPS:-23.5}"
export WAN_FILE_PLAYBACK_JITTER_MS="${WAN_FILE_PLAYBACK_JITTER_MS:-100}"
export WAN_FILE_PLAYBACK_MEMORY_MB="${WAN_FILE_PLAYBACK_MEMORY_MB:-4096}"
export STREAMEDIT_FILE_UPLINK_CODEC="${STREAMEDIT_FILE_UPLINK_CODEC:-png}"

# --- Optional Prompt Enhancement / Garment Captioning ----------------------
export GARMENT_CAPTION_API_URL="${GARMENT_CAPTION_API_URL:-}"
PE_ARGS=()
if [ -z "${GARMENT_CAPTION_API_URL}" ] && [ -z "${OPENAI_API_KEY:-}" ]; then
  PE_ARGS=(--no-use-pe)
fi

# --- Caches / python --------------------------------------------------------
WAN_CACHE_ROOT="${WAN_CACHE_ROOT:-$REPO_ROOT/third_party/deps/cache}"
export TORCHINDUCTOR_CACHE_DIR="${TORCHINDUCTOR_CACHE_DIR:-$WAN_CACHE_ROOT/torchinductor}"
export TRITON_CACHE_DIR="${TRITON_CACHE_DIR:-$WAN_CACHE_ROOT/triton}"
export CUDA_CACHE_PATH="${CUDA_CACHE_PATH:-$WAN_CACHE_ROOT/nv_compute}"
export TORCHINDUCTOR_FX_GRAPH_CACHE=1
export PYTORCH_ALLOC_CONF=expandable_segments:False
export PYTORCH_CUDA_ALLOC_CONF=expandable_segments:False
if [ "$DRY_RUN" -eq 0 ]; then
  mkdir -p "$TORCHINDUCTOR_CACHE_DIR" "$TRITON_CACHE_DIR" "$CUDA_CACHE_PATH"
fi
export PYTHONUNBUFFERED=1
export PYTHONPATH="$REPO_ROOT/src"

COMMAND=("${LAUNCHER[@]}" -m streamedit.server.app \
  --weights-dir "$WEIGHTS_DIR" \
  --wan-config "$WAN_CONFIG" \
  --wan-latent-hw "$WAN_LATENT_HW" \
  --wan-local-attn-size "${WAN_LOCAL_ATTN_SIZE:-4}" \
  --wan-rope-mode window_chunk_sink \
  --wan-warmup-num-refs "${WAN_WARMUP_NUM_REFS-0,1}" \
  --kv-reset-frames 1440 \
  --no-freeze-kv-on-static --static-diff-thresh 0.5 \
  --max-inflight-chunks 3 \
  --online-gate \
  --person-min-area-ratio "${WAN_PERSON_MIN_AREA_RATIO:-0.05}" \
  --record-dir "${WAN_RECORD_DIR:-$REPO_ROOT/output/recordings}" \
  --width "$WAN_WIDTH" --height "$WAN_HEIGHT" \
  --fps 22 --seed 42 \
  --host 0.0.0.0 --port 7997 \
  "${PRESET_ARGS[@]}" \
  "${PE_ARGS[@]}" \
  "$@" \
  "${DEVICE_ARGS[@]}")

if [ "$DRY_RUN" -eq 1 ]; then
  printf '[run] command:'; printf ' %q' "${COMMAND[@]}"; printf '\n'
  exit 0
fi
exec "${COMMAND[@]}"
