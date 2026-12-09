"""Backend-independent streaming settings."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class StreamingSettings:
    height: int = 832
    width: int = 480
    num_inference_steps: int = 2
    seed: int = 42
    max_sequence_length: int | None = None
    enable_denormalization: bool | None = None
    max_temporal_ids: int | None = None
    freeze_kv_on_static: bool = True
    static_diff_thresh: float = 0.5
    store_clean_self_only: bool = True
    profile_timings: bool = False
    output_codec: str = "mjpeg"

