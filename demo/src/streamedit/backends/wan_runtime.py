"""Wan2.2-5B causal runtime.

The runtime loads the models once and hands out streaming sessions.

The heavy lifting (the DiT, VAE and text encoder) lives in the vendored `wan_src`
package under third_party. We add `wan_src` to `sys.path` so its internal
absolute imports (`from wan...`, `from utils...`, `from pipeline...`) resolve
unchanged, then build `CausalInferencePipeline` exactly the way
`infer/02_cd_initialization.py` does. The config/checkpoint helpers are inlined
here (rather than importing `infer/common.py`) because that module imports video
dataset code we do not need for serving.
"""

from __future__ import annotations

import json
import os
import sys
import time
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

import torch
from omegaconf import OmegaConf
from PIL import Image


_WAN_SRC = os.path.abspath(
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "third_party", "wan_src")
)
if _WAN_SRC not in sys.path:
    sys.path.insert(0, _WAN_SRC)


if TYPE_CHECKING:
    from .wan_session import WanV2VStreamingSession


def _parse_latent_hw(raw_latent_hw: str) -> tuple[int, int]:
    parts = [part.strip() for part in str(raw_latent_hw).split(",")]
    if len(parts) != 2:
        raise ValueError(f"latent_hw expects 'H,W', got {raw_latent_hw!r}")
    return int(parts[0]), int(parts[1])


def _load_config(
    config_path: str,
    *,
    model_root: str,
    latent_hw: str | None = None,
    local_attn_size: int | None = None,
    rope_mode: str | None = None,
) -> Any:
    """Load a stage config and apply the CLI-equivalent overrides.

    Mirrors infer/common.load_config: every override is applied before the
    pipeline is built, because the pipeline derives frame_seq_length and every
    KV-cache offset from image_or_video_shape inside its __init__.
    """
    config = OmegaConf.load(config_path)

    config.model_name = os.path.join(
        os.path.abspath(os.path.expanduser(model_root)), config.model_name)

    if not bool(getattr(config, "enable_tokencat", False)):
        raise ValueError(f"{config_path}: the demo only supports enable_tokencat: true")

    if latent_hw is not None:
        latent_height, latent_width = _parse_latent_hw(latent_hw)
        shape = list(config.image_or_video_shape)
        shape[3], shape[4] = latent_height, latent_width
        config.image_or_video_shape = shape
    if local_attn_size is not None and local_attn_size != -1:
        num_frame_per_block = int(getattr(config, "num_frame_per_block", 1))
        if local_attn_size < num_frame_per_block:
            raise ValueError(
                f"local_attn_size {local_attn_size} < num_frame_per_block "
                f"{num_frame_per_block}: the sliding window must hold at least one block")
        config.local_attn_size = local_attn_size
        # dynamic_ref_sink pins sink = the sample's own reference-frame count.
        config.dynamic_ref_sink = True
        config.sink_size = 0
    if rope_mode is not None:
        config.rope_mode = rope_mode
    return config


_ARCHITECTURE_FIELDS = (
    "enable_tokencat",
    "patch_input_channels",
    "block_size_policy",
    "num_frame_per_block",
    "segment_layout_version",
)
_METADATA_CONTAINER_KEYS = (
    "metadata",
    "architecture",
    "checkpoint_architecture",
    "architecture_metadata",
)


def _normalize_generator_state_dict(raw_state_dict: Mapping[str, Any]) -> dict:
    normalized = {}
    for original_key, value in raw_state_dict.items():
        if not isinstance(original_key, str):
            raise TypeError(f"Checkpoint state-dict key must be str, got {original_key!r}")
        key = original_key
        if key.startswith("module."):
            key = key[len("module."):]
        if key.startswith("model._fsdp_wrapped_module."):
            key = "model." + key[len("model._fsdp_wrapped_module."):]
        elif key.startswith("_fsdp_wrapped_module."):
            key = key[len("_fsdp_wrapped_module."):]
        if not key.startswith("model."):
            key = "model." + key
        if key in normalized:
            raise ValueError(
                f"Checkpoint keys collide after normalization: {original_key!r} -> {key!r}")
        normalized[key] = value
    return normalized


def _decode_metadata(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {key: _decode_metadata(item) for key, item in value.items()}
    if isinstance(value, str):
        stripped = value.strip()
        try:
            return _decode_metadata(json.loads(stripped))
        except (json.JSONDecodeError, TypeError):
            lowered = stripped.lower()
            if lowered == "true":
                return True
            if lowered == "false":
                return False
    return value


def _flatten_architecture_metadata(
    raw_metadata: Any,
    selected_weight: str | None = None,
) -> dict | None:
    if isinstance(raw_metadata, str):
        raw_metadata = _decode_metadata(raw_metadata)
    if not isinstance(raw_metadata, Mapping):
        return None

    flattened = {}
    for field in _ARCHITECTURE_FIELDS:
        if field in raw_metadata:
            flattened[field] = _decode_metadata(raw_metadata[field])

    for key in _METADATA_CONTAINER_KEYS:
        nested_metadata = _flatten_architecture_metadata(
            raw_metadata.get(key), selected_weight)
        if nested_metadata:
            flattened.update(nested_metadata)

    if selected_weight:
        for key in (
            selected_weight,
            f"{selected_weight}_metadata",
            f"{selected_weight}_architecture",
        ):
            nested_metadata = _flatten_architecture_metadata(
                raw_metadata.get(key), None)
            if nested_metadata:
                flattened.update(nested_metadata)

    return flattened or None


def _merge_architecture_metadata(*sources: Any) -> dict | None:
    merged = {}
    for source in sources:
        if not source:
            continue
        for key, value in source.items():
            if key in merged and merged[key] != value:
                raise ValueError(
                    f"Conflicting checkpoint architecture metadata for {key!r}: "
                    f"{merged[key]!r} != {value!r}")
            merged[key] = value
    return merged or None


def _read_json(path: str) -> Mapping[str, Any]:
    with open(path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    if not isinstance(payload, Mapping):
        raise ValueError(f"Expected a JSON object in {path}")
    return payload


def _load_safetensors_file(path: str) -> tuple[dict, dict | None]:
    from safetensors import safe_open

    tensors = {}
    with safe_open(path, framework="pt", device="cpu") as handle:
        metadata = _flatten_architecture_metadata(handle.metadata())
        for key in handle.keys():
            tensors[key] = handle.get_tensor(key)
    return tensors, metadata


def _load_sharded_safetensors(
    checkpoint_path: str,
    index_path: str,
) -> tuple[dict, dict | None]:
    from safetensors import safe_open

    index = _read_json(index_path)
    weight_map = index.get("weight_map")
    if not isinstance(weight_map, Mapping) or not weight_map:
        raise ValueError(f"Checkpoint index has no non-empty weight_map: {index_path}")

    tensors = {}
    metadata_sources = [_flatten_architecture_metadata(index)]
    by_shard: dict[str, list[str]] = {}
    for key, shard_name in weight_map.items():
        if not isinstance(key, str) or not isinstance(shard_name, str):
            raise ValueError(f"Invalid weight_map entry in {index_path}: {key!r}")
        by_shard.setdefault(shard_name, []).append(key)

    checkpoint_root = os.path.realpath(checkpoint_path)
    for shard_name, keys in by_shard.items():
        shard_path = os.path.realpath(os.path.join(checkpoint_root, shard_name))
        if os.path.commonpath((checkpoint_root, shard_path)) != checkpoint_root:
            raise ValueError(f"Checkpoint shard escapes its directory: {shard_name!r}")
        if not os.path.isfile(shard_path):
            raise FileNotFoundError(f"Checkpoint shard does not exist: {shard_path}")
        with safe_open(shard_path, framework="pt", device="cpu") as handle:
            metadata_sources.append(
                _flatten_architecture_metadata(handle.metadata()))
            available_keys = set(handle.keys())
            for key in keys:
                if key not in available_keys:
                    raise KeyError(f"{key!r} is missing from checkpoint shard {shard_path}")
                if key in tensors:
                    raise ValueError(f"Duplicate checkpoint tensor key: {key!r}")
                tensors[key] = handle.get_tensor(key)

    return tensors, _merge_architecture_metadata(*metadata_sources)


def _tensor_state_dict(value: Any, label: str) -> dict:
    if not isinstance(value, Mapping):
        raise TypeError(f"{label} is not a state dict")
    state_dict = {
        key: tensor for key, tensor in value.items()
        if isinstance(key, str) and isinstance(tensor, torch.Tensor)
    }
    if not state_dict:
        raise ValueError(f"{label} contains no tensors")
    return state_dict


def _unwrap_flat_weights(state_dict: Mapping[str, torch.Tensor]) -> dict:
    for prefix in ("model_state_dict.", "ema.", "generator_ema.", "generator."):
        if any(key.startswith(prefix) for key in state_dict):
            return {
                key[len(prefix):]: value
                for key, value in state_dict.items()
                if key.startswith(prefix)
            }
    return dict(state_dict)


def _unwrap_mapping_weights(payload: Mapping[str, Any]) -> tuple[dict, dict | None]:
    for container_key in ("state_dict", "model", "ema", "generator_ema", "generator"):
        branch = payload.get(container_key)
        if isinstance(branch, Mapping):
            branch_metadata = _flatten_architecture_metadata(branch, container_key)
            if isinstance(branch.get("state_dict"), Mapping):
                branch = branch["state_dict"]
            tensors = {
                k: v for k, v in branch.items()
                if isinstance(k, str) and isinstance(v, torch.Tensor)
            }
            if tensors:
                root_metadata = _flatten_architecture_metadata(payload, container_key)
                return (
                    _unwrap_flat_weights(tensors),
                    _merge_architecture_metadata(root_metadata, branch_metadata),
                )

    direct_state = _tensor_state_dict(payload, "checkpoint")
    return _unwrap_flat_weights(direct_state), _flatten_architecture_metadata(payload)


def _load_generator_checkpoint(
    checkpoint_path: str,
) -> tuple[dict, dict | None]:
    metadata_sources = []

    if os.path.isdir(checkpoint_path):
        index_path = next((
            os.path.join(checkpoint_path, name)
            for name in (
                "model.safetensors.index.json",
                "diffusion_pytorch_model.safetensors.index.json",
            )
            if os.path.isfile(os.path.join(checkpoint_path, name))
        ), None)
        if index_path is not None:
            raw_state_dict, metadata = _load_sharded_safetensors(
                checkpoint_path, index_path)
        else:
            preferred_names = (
                "model.safetensors",
                "diffusion_pytorch_model.safetensors",
            )
            safetensors_path = next((
                os.path.join(checkpoint_path, name)
                for name in preferred_names
                if os.path.isfile(os.path.join(checkpoint_path, name))
            ), None)
            if safetensors_path is None:
                candidates = sorted(
                    name for name in os.listdir(checkpoint_path)
                    if name.endswith(".safetensors"))
                if len(candidates) == 1:
                    safetensors_path = os.path.join(checkpoint_path, candidates[0])
            if safetensors_path is not None:
                raw_state_dict, metadata = _load_safetensors_file(safetensors_path)
            elif os.path.isfile(os.path.join(checkpoint_path, "model.pt")):
                return _load_generator_checkpoint(os.path.join(checkpoint_path, "model.pt"))
            else:
                raise FileNotFoundError(
                    "Expected model.safetensors (or sharded index) in "
                    f"checkpoint directory {checkpoint_path}")
        metadata_sources.append(metadata)
        config_path = os.path.join(checkpoint_path, "config.json")
        if os.path.isfile(config_path):
            metadata_sources.append(
                _flatten_architecture_metadata(_read_json(config_path)))
        selected_state = _unwrap_flat_weights(raw_state_dict)
    elif checkpoint_path.lower().endswith(".safetensors"):
        raw_state_dict, metadata = _load_safetensors_file(checkpoint_path)
        metadata_sources.append(metadata)
        config_path = os.path.join(os.path.dirname(checkpoint_path), "config.json")
        if os.path.isfile(config_path):
            metadata_sources.append(
                _flatten_architecture_metadata(_read_json(config_path)))
        selected_state = _unwrap_flat_weights(raw_state_dict)
    else:
        from wan.distributed.ulysses import get_sp_world_size

        # Every sequence-parallel rank reads this file at once; mmap lets them
        # share one page-cache copy instead of each holding the whole payload.
        mmap_kwargs = {"mmap": True} if get_sp_world_size() > 1 else {}
        try:
            payload = torch.load(
                checkpoint_path, map_location="cpu", weights_only=True, **mmap_kwargs)
        except TypeError:
            payload = torch.load(checkpoint_path, map_location="cpu")
        if not isinstance(payload, Mapping):
            raise TypeError(f"Checkpoint root is not a mapping: {checkpoint_path}")
        selected_state, metadata = _unwrap_mapping_weights(payload)
        metadata_sources.append(metadata)

    return selected_state, _merge_architecture_metadata(*metadata_sources)


def _load_generator_weights(
    generator: Any,
    checkpoint_path: str,
    config: Any,
    allow_missing_checkpoint_metadata: bool = False,
) -> None:
    from utils.wan_wrapper import (
        checkpoint_architecture, validate_checkpoint_architecture)

    state_dict, metadata = _load_generator_checkpoint(checkpoint_path)
    state_dict = _normalize_generator_state_dict(state_dict)
    expected = checkpoint_architecture(config)
    if expected["patch_input_channels"] != 48:
        raise ValueError(
            "TokenCat config expects 48 patch input channels, got "
            f"{expected['patch_input_channels']}")
    require_metadata = not allow_missing_checkpoint_metadata
    if metadata is None and allow_missing_checkpoint_metadata:
        print(
            "[wan] WARNING: checkpoint architecture metadata is missing; "
            "trusting the configured architecture")
    validate_checkpoint_architecture(
        state_dict,
        metadata,
        expected,
        checkpoint_path,
        require_metadata=require_metadata,
    )
    generator.load_state_dict(state_dict, strict=True)


class WanRuntime:
    """Loads the Wan2.2-5B causal pipeline and hands out streaming sessions."""

    def __init__(
        self, pipeline: Any, config: Any, device: torch.device,
        vae_encode_device: torch.device | None = None,
    ) -> None:
        from .wan_sp import WanDiTExecutor

        self.pipeline = pipeline
        self.config = config
        self.device = device
        self.vae_encode_device = vae_encode_device or device
        # Every DiT cache reset / forward goes through this, so that under
        # sequence parallel the follower ranks replay it (see wan_sp.py).
        self.dit = WanDiTExecutor(pipeline, dtype=torch.bfloat16, device=device)
        # Wan2.2-5B uses a 16x spatial-compression VAE.
        self.vae_spatial_scale = 16
        lh, lw = list(config.image_or_video_shape)[3:5]
        self._startup_pixel_hw = (lh * self.vae_spatial_scale, lw * self.vae_spatial_scale)

        # serve mutates these per session; the session's JPEG packing reads them live.
        self.output_quality = 60
        self.lossless_output = False

    @classmethod
    def load(
        cls,
        *,
        config_path: str,
        model_root: str,
        checkpoint_path: str | None,
        latent_hw: str = "52,30",
        rope_mode: str = "window_chunk_sink",
        local_attn_size: int = 4,
        allow_missing_checkpoint_metadata: bool = False,
        seed: int = 42,
        device: str | torch.device | None = None,
        vae_encode_device: str | torch.device | None = None,
        follower: bool = False,
    ) -> "WanRuntime":
        """Load the pipeline. `follower` is for sequence-parallel ranks > 0: they
        run the DiT, and the VAE only when it decodes in parallel (wan_sp); the
        text encoder and VAE encode stay on rank 0."""
        device_obj = torch.device(
            device or ("cuda" if torch.cuda.is_available() else "cpu"))
        if device_obj.type == "cuda" and device_obj.index is None:
            device_obj = torch.device("cuda", torch.cuda.current_device())
        encoder_device = torch.device(vae_encode_device) if vae_encode_device is not None else None
        if encoder_device is not None:
            if encoder_device.type != "cuda" or device_obj.type != "cuda":
                raise ValueError("independent VAE encoder requires separate CUDA devices")
            encoder_device = torch.device("cuda", encoder_device.index if encoder_device.index is not None else 0)
            if encoder_device.index == device_obj.index:
                raise ValueError("independent VAE encoder cannot share the DiT GPU")
        if device_obj.type == "cuda":
            torch.cuda.set_device(device_obj)

        from pipeline.causal_inference import CausalInferencePipeline
        from demo_utils.memory import get_cuda_free_memory_gb, DynamicSwapInstaller
        from .wan_sp import parallel_vae_decode_requested

        load_vae = not follower or parallel_vae_decode_requested()

        config = _load_config(
            config_path, model_root=model_root, latent_hw=latent_hw,
            local_attn_size=local_attn_size, rope_mode=rope_mode)
        config.seed = seed

        denoising_step_list = getattr(config, "denoising_step_list", None)
        if denoising_step_list is None:
            raise ValueError(
                f"{config_path} has no denoising_step_list, so it is not a few-step "
                f"config. Use src/streamedit/configs/causal_cd_tokencat_infer.yaml.")

        source_timestep_zero = bool(getattr(
            config, "tokencat_y_timestep_zero", False))
        source_timestep = "zero" if source_timestep_zero else "target timestep"
        p_value = int(getattr(config, "num_frame_per_block", 1))
        w_value = int(getattr(config, "local_attn_size", -1))
        rope_value = str(getattr(config, "rope_mode", rope_mode))

        print("=" * 60)
        print(f"[wan] config             = {config_path}")
        print(f"[wan] latent shape       = {list(config.image_or_video_shape)}")
        print(f"[wan] denoising steps    = {list(denoising_step_list)}")
        print(
            f"[wan] source timestep    = {source_timestep} "
            f"(tokencat_y_timestep_zero={source_timestep_zero})")
        print(f"[wan] P / W / RoPE       = {p_value} / {w_value} / {rope_value}")
        print(f"[wan] checkpoint         = {checkpoint_path}")
        print("=" * 60)

        load_base_dit = None if not checkpoint_path else False
        if follower:
            # Empty placeholders: calling them fails loudly instead of silently
            # loading the ~11GB text encoder (and an unused VAE) on every follower.
            pipeline = CausalInferencePipeline(
                config, device=device_obj, text_encoder=torch.nn.Module(),
                vae=None if load_vae else torch.nn.Module(),
                load_pretrained_dit=load_base_dit)
        else:
            pipeline = CausalInferencePipeline(
                config, device=device_obj, load_pretrained_dit=load_base_dit)
        if checkpoint_path:
            _load_generator_weights(
                pipeline.generator,
                checkpoint_path,
                config,
                allow_missing_checkpoint_metadata=allow_missing_checkpoint_metadata,
            )

        pipeline = pipeline.to(dtype=torch.bfloat16)
        if not follower:
            if get_cuda_free_memory_gb(device_obj) < 40:
                DynamicSwapInstaller.install_model(pipeline.text_encoder, device=device_obj)
            else:
                pipeline.text_encoder.to(device=device_obj)
        pipeline.generator.to(device=device_obj)
        if load_vae:
            if encoder_device is None:
                pipeline.vae.to(device=device_obj)
            else:
                pipeline.vae.model.decoder.to(device=device_obj)
                pipeline.vae.model.conv2.to(device=device_obj)
                if not follower:
                    pipeline.vae.model.encoder.to(device=encoder_device)
                    pipeline.vae.model.conv1.to(device=encoder_device)
                    print(f"#####[WAN] independent VAE encoder on {encoder_device}; "
                          f"DiT / decoder on {device_obj}", flush=True)

        return cls(
            pipeline=pipeline, config=config, device=device_obj,
            vae_encode_device=encoder_device if not follower else None)

    def _allows_native_size(self, height: int, width: int) -> bool:
        """Native camera mode: keep the capture aspect ratio inside the target preset box."""
        if height <= 0 or width <= 0 or height % 32 or width % 32:
            return False
        long_edge, short_edge = (1280, 720) if max(self._startup_pixel_hw) >= 960 \
            else (832, 480)
        return max(height, width) <= long_edge and min(height, width) <= short_edge

    def create_v2v_session(
        self,
        prompt: str,
        *,
        settings: Any | None = None,
        ref_images: list[Image.Image] | None = None,
        timeline_start_chunk: int = 20,
    ) -> "WanV2VStreamingSession":
        from .wan_session import WanV2VStreamingSession
        from .wan import WanCausalBackend

        if settings is not None:
            height, width = int(settings.height), int(settings.width)
            preset = ((1280, 704), (1120, 832), (960, 960), (832, 1120), (704, 1280)) \
                if max(self._startup_pixel_hw) >= 960 else \
                ((832, 480), (736, 544), (640, 640), (544, 736), (480, 832))
            if (height, width) not in (*preset, self._startup_pixel_hw) \
                    and not self._allows_native_size(height, width):
                raise ValueError(f"Unsupported Wan session size {height}x{width}")
            self.dit.configure_resolution(
                height // self.vae_spatial_scale, width // self.vae_spatial_scale)
        backend = WanCausalBackend(self, prompt=prompt, ref_images=ref_images)
        return WanV2VStreamingSession(
            runtime=self,
            backend=backend,
            prompt=prompt,
            settings=settings,
            timeline_start_chunk=timeline_start_chunk,
        )

    @torch.no_grad()
    def warmup(self, num_ref_values: list[int]) -> None:
        """Run synthetic sessions so that real sessions start warm.

        A fresh process pays for cuDNN / cuBLAS autotuning and lazy kernel loads
        on the first chunks it runs, and with CUDA graphs on (wan_graph.py) every
        chunk before the KV cache fills has keys of its own. Running one session
        per expected reference-image count here moves all of that, graph captures
        included, to server start: each pass sees every key once, so two passes
        capture all of them. Graph keys depend on the reference count but not on
        the prompt or the pixels, so dummy inputs serve every later session.
        """
        from .wan import WanCausalBackend

        if not num_ref_values:
            return
        max_num_ref = int(getattr(self.config, "max_num_ref", 0) or 0)
        graphs = self.dit.graphs
        passes = 1 if graphs is None else 2
        self.dit.set_capture_all(True)
        try:
            for num_ref in num_ref_values:
                if not 0 <= num_ref <= max_num_ref:
                    raise ValueError(
                        f"warm-up reference count {num_ref} outside 0..{max_num_ref}")
                started = time.perf_counter()
                for _ in range(passes):
                    chunks = self._warmup_session(WanCausalBackend, num_ref)
                torch.cuda.synchronize(self.device)
                graph_note = (
                    f", {graphs.num_graphs} CUDA graphs" if graphs is not None else "")
                print(f"#####[WAN-WARMUP] {num_ref} reference image(s): "
                      f"{passes} x {chunks} chunks in "
                      f"{time.perf_counter() - started:.1f}s{graph_note}", flush=True)
        finally:
            self.dit.set_capture_all(False)

    def _warmup_session(self, backend_cls: Any, num_ref: int) -> int:
        """One synthetic session, run until the KV cache has been full for two chunks."""
        latent_height, latent_width = list(self.config.image_or_video_shape)[3:5]
        gray = Image.new(
            "RGB",
            (latent_width * self.vae_spatial_scale, latent_height * self.vae_spatial_scale),
            (128, 128, 128))
        backend = backend_cls(self, prompt="warmup", ref_images=[gray] * num_ref)
        backend.init_session(gray, None)
        cache = self.pipeline.kv_cache1[0]
        full_chunks = 0
        chunk_idx = 0
        conditioning = None
        try:
            # The bound only guards against a cache that never fills.
            while full_chunks < 2 and chunk_idx < 64:
                # The VAE only needs its two shapes (first / later chunk) warmed;
                # the DiT keys do not depend on the latent values.
                if chunk_idx < 2:
                    frames = [gray] * (
                        backend.frames_in_first_chunk if chunk_idx == 0
                        else backend.frames_per_chunk_after_first)
                    conditioning = backend.encode_chunk(
                        frames, profile=None, chunk_idx=chunk_idx)
                latent = backend.denoise_chunk(
                    conditioning, profile=None, chunk_idx=chunk_idx)
                if chunk_idx < 2:
                    backend.decode_chunk(latent, profile=None, chunk_idx=chunk_idx)
                if cache["local_end_index"] == cache["k"].shape[1]:
                    full_chunks += 1
                chunk_idx += 1
        finally:
            backend.reset()
        return chunk_idx
