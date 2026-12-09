#!/usr/bin/env python3
"""Download WearAct-480p and Wan2.2-TI2V-5B base weights from Hugging Face or ModelScope."""

from __future__ import annotations

import argparse
from pathlib import Path


DEFAULT_BASE_REPO = "Wan-AI/Wan2.2-TI2V-5B"
DEFAULT_HF_MODEL_REPO = "TaobaoTmall-AlgorithmProducts/WearAct-480p"
DEFAULT_MS_MODEL_REPO = "TaoTianGroup/WearAct-480p"
DEFAULT_DETECTOR_REPO = "opencv/face_detection_yunet"

REQUIRED_BASE_FILES = (
    "Wan2.2_VAE.pth",
    "models_t5_umt5-xxl-enc-bf16.pth",
    "config.json",
)
REQUIRED_BASE_DIRS = (
    "google/umt5-xxl",
)


def _validate_layout(output_dir: Path) -> None:
    base_dir = output_dir / "Wan2.2-TI2V-5B"
    for rel in REQUIRED_BASE_FILES:
        path = base_dir / rel
        if not path.is_file():
            raise FileNotFoundError(f"Missing required base weight file: {path}")
    for rel in REQUIRED_BASE_DIRS:
        path = base_dir / rel
        if not path.is_dir():
            raise FileNotFoundError(f"Missing required tokenizer directory: {path}")

    ckpt_dir = output_dir / "WearAct-480p"
    candidates = [ckpt_dir / "model.safetensors", ckpt_dir / "diffusion_pytorch_model.safetensors", ckpt_dir / "model.pt"]
    if not any(p.is_file() for p in candidates):
        raise FileNotFoundError(
            f"Missing WearAct-480p checkpoint under {ckpt_dir} "
            "(expected model.safetensors)"
        )


def _split_ms_allow_patterns(allow_patterns: list[str] | None) -> list[list[str] | None]:
    """Work around ModelScope extract_root_from_patterns skipping root-level files when mixed with subdir globs."""
    if not allow_patterns:
        return [allow_patterns]
    root_patterns = [p for p in allow_patterns if "/" not in p]
    subdir_patterns = [p for p in allow_patterns if "/" in p]
    if root_patterns and subdir_patterns:
        return [root_patterns, subdir_patterns]
    return [allow_patterns]


def _download_snapshot(hub: str, repo_id: str, local_dir: Path, revision: str | None = None, allow_patterns: list[str] | None = None, ms_repo_type: str = "model") -> None:
    if hub == "modelscope":
        try:
            from modelscope.hub.snapshot_download import snapshot_download as ms_snapshot_download
        except ImportError as exc:
            raise SystemExit(
                "modelscope is required for `--hub modelscope`. Install via `pip install modelscope`."
            ) from exc
        for pattern_group in _split_ms_allow_patterns(allow_patterns):
            ms_snapshot_download(
                model_id=repo_id,
                repo_type=ms_repo_type,
                revision=revision,
                local_dir=str(local_dir),
                allow_patterns=pattern_group,
            )
    else:
        try:
            from huggingface_hub import snapshot_download as hf_snapshot_download
        except ImportError as exc:
            raise SystemExit(
                "huggingface_hub is required for `--hub hf`. Install via `pip install -r requirements.txt`."
            ) from exc
        hf_snapshot_download(
            repo_id=repo_id,
            revision=revision,
            local_dir=str(local_dir),
            allow_patterns=allow_patterns,
        )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Download Wan2.2-TI2V-5B base weights and WearAct-480p checkpoint from Hugging Face or ModelScope."
    )
    parser.add_argument(
        "--hub",
        choices=["hf", "modelscope"],
        default="hf",
        help="Model hub source: 'hf' (Hugging Face, international) or 'modelscope' (Mainland China mirror).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("weights"),
        help="Target directory where weights will be stored (default: ./weights).",
    )
    parser.add_argument(
        "--base-repo",
        default=DEFAULT_BASE_REPO,
        help=f"Repo ID for Wan2.2-TI2V-5B base weights (default: {DEFAULT_BASE_REPO}).",
    )
    parser.add_argument(
        "--model-repo",
        default=None,
        help=f"Repo ID for WearAct-480p checkpoint (default: {DEFAULT_HF_MODEL_REPO} for hf, {DEFAULT_MS_MODEL_REPO} for modelscope).",
    )
    parser.add_argument(
        "--revision",
        default=None,
        help="Optional branch, tag, or commit revision for the WearAct-480p repository.",
    )
    parser.add_argument(
        "--skip-base",
        action="store_true",
        help="Skip downloading Wan2.2-TI2V-5B if you already have a local copy.",
    )
    parser.add_argument(
        "--include-detectors",
        action="store_true",
        help="Also download lightweight YuNet face-gate ONNX detector for the interactive web demo.",
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Only validate an existing ./weights layout without downloading anything.",
    )
    args = parser.parse_args()

    output_dir = args.output.expanduser().resolve()
    if args.verify_only:
        _validate_layout(output_dir)
        print(f"Verified WearAct weights layout at {output_dir}")
        return 0

    output_dir.mkdir(parents=True, exist_ok=True)

    if not args.skip_base:
        base_dir = output_dir / "Wan2.2-TI2V-5B"
        print(f"[1/2] Downloading base model {args.base_repo} via {args.hub} -> {base_dir}")
        _download_snapshot(
            args.hub,
            args.base_repo,
            base_dir,
            allow_patterns=[
                "config.json",
                "Wan2.2_VAE.pth",
                "models_t5_umt5-xxl-enc-bf16.pth",
                "google/umt5-xxl/*",
            ],
        )

    model_repo = args.model_repo or (DEFAULT_MS_MODEL_REPO if args.hub == "modelscope" else DEFAULT_HF_MODEL_REPO)
    ckpt_dir = output_dir / "WearAct-480p"
    print(f"[2/2] Downloading WearAct-480p checkpoint {model_repo} via {args.hub} -> {ckpt_dir}")
    _download_snapshot(args.hub, model_repo, ckpt_dir, revision=args.revision, ms_repo_type="model")

    if args.include_detectors:
        import os
        from huggingface_hub import hf_hub_download
        detectors_dir = output_dir / "detectors"
        detectors_dir.mkdir(parents=True, exist_ok=True)
        print(f"[+] Downloading YuNet face detector -> {detectors_dir}")
        endpoints = (
            [os.environ["HF_ENDPOINT"]]
            if os.environ.get("HF_ENDPOINT")
            else (["https://hf-mirror.com", None] if args.hub == "modelscope" else [None, "https://hf-mirror.com"])
        )
        last_err: Exception | None = None
        for ep in endpoints:
            try:
                hf_hub_download(
                    repo_id=DEFAULT_DETECTOR_REPO,
                    filename="face_detection_yunet_2023mar.onnx",
                    local_dir=str(detectors_dir),
                    endpoint=ep,
                )
                last_err = None
                break
            except Exception as exc:
                last_err = exc
        if last_err is not None:
            raise last_err

    _validate_layout(output_dir)
    print(f"\nAll weights verified and ready at: {output_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
