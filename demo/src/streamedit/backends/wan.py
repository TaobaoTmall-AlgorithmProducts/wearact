"""Wan2.2-5B causal streaming backend.

This backend unrolls `CausalInferencePipeline.inference` (wan_src/pipeline/
causal_inference.py) into the shared 5-stage streaming pipeline. The monolithic
`inference` loops over every latent block internally before decoding the whole
clip at once; here each block is one streamed chunk:

    init_session   -> text-encode the prompt, encode the reference images, build
                      the KV / cross-attention caches, apply the window/rope
                      flags and seed the causal context with the reference
                      frames (the "prime context" pass), then clear the VAE feat
                      cache so the streaming cached encode/decode start fresh.
    encode_chunk   -> cached VAE-encode this chunk's pixels into the v2v `y`
                      conditioning latent.
    denoise_chunk  -> the block body of `inference`: iterate the few-step
                      schedule, then a clean-context pass that refreshes the KV
                      cache, advancing `current_start_frame` by one block.
    decode_chunk   -> cached VAE-decode this block's clean latent into pixels.

The KV cache, cross-attention cache and `current_start_frame` cursor live across
chunks for one clip, so the causal context is identical to the monolithic
pipeline; only the driving loop and the decode granularity differ. The reference
sink is pinned by dynamic_ref_sink, so long clips keep constant KV memory.

Unlike v2v, temporal continuity across chunk boundaries is carried by the
causal VAE's own feat cache (cached_encode / cached_decode), so there is no
pseudo-encode stage: `requires_pseudo_encode` is False and `on_decoded` is a
no-op.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext
from typing import TYPE_CHECKING, Any

import torch
from PIL import Image
from torchvision import transforms
from torchvision.transforms import functional as TF_functional

from .base import StreamingBackend

if TYPE_CHECKING:
    from .wan_runtime import WanRuntime

_REPORT_TIMING = os.getenv("WAN_REPORT_TIMING", "0") == "1"


def _cache_end_indices(kv_cache: dict[str, Any]) -> dict[str, int]:
    # Host ints in the server (wan_sp.reset_causal_caches); int() would sync on
    # the device tensors other callers keep.
    return {name: int(kv_cache[name]) for name in ("global_end_index", "local_end_index")}


def crop_and_resize(image: Image.Image, target_height: int, target_width: int) -> Image.Image:
    """Aspect-preserving resize to fully cover the target, then center crop.

    Mirrors the training-side transform used for source-video frames so a frame
    is prepared identically at train and inference time (inlined from the Wan
    repo's infer/common.py).
    """
    width, height = image.size
    scale = max(target_width / width, target_height / height)
    image = TF_functional.resize(
        image, [round(height * scale), round(width * scale)], antialias=True)
    return TF_functional.center_crop(image, [target_height, target_width])


def resize_and_pad(image: Image.Image, target_height: int, target_width: int) -> Image.Image:
    """Aspect-preserving resize to fit inside the target, then zero-pad.

    Mirrors the training-time transform for v2v garment reference images: scale
    by the smaller ratio so the whole garment fits, then center and zero-pad, so
    the garment is never cropped away (inlined from the Wan repo's infer/common.py).
    """
    width, height = image.size
    scale = min(target_width / width, target_height / height)
    new_height = round(height * scale)
    new_width = round(width * scale)
    image = TF_functional.resize(image, [new_height, new_width], antialias=True)
    pad_left = (target_width - new_width) // 2
    pad_top = (target_height - new_height) // 2
    return TF_functional.pad(
        image,
        [pad_left, pad_top,
         target_width - new_width - pad_left,
         target_height - new_height - pad_top],
        fill=0)


class WanCausalBackend(StreamingBackend):
    """Streams the Wan2.2-5B few-step causal v2v pipeline chunk by chunk."""

    def __init__(self, runtime: "WanRuntime", prompt: str, ref_images: list[Image.Image] | None) -> None:
        self._runtime = runtime
        self._pipeline = runtime.pipeline
        # All DiT cache resets / forwards go through the executor so that, under
        # sequence parallel, the follower ranks replay them.
        self._dit = runtime.dit
        self._device = runtime.device
        self._encode_device = runtime.vae_encode_device
        self._dtype = torch.bfloat16
        self._prompt = prompt
        self._ref_images = ref_images or []

        config = runtime.config
        max_num_ref = getattr(config, "max_num_ref", None)
        if max_num_ref is not None and len(self._ref_images) > int(max_num_ref):
            raise ValueError(
                f"received {len(self._ref_images)} reference images, but max_num_ref "
                f"is {max_num_ref}")

        latent_channels, latent_height, latent_width = list(config.image_or_video_shape)[2:5]
        self._latent_channels = latent_channels
        self._latent_height = latent_height
        self._latent_width = latent_width
        self._vae_spatial_scale = runtime.vae_spatial_scale
        self._target_height = latent_height * self._vae_spatial_scale
        self._target_width = latent_width * self._vae_spatial_scale

        self._num_frame_per_block = self._pipeline.num_frame_per_block
        self._seed = int(getattr(config, "seed", 42))
        self._generator = torch.Generator(device=self._device).manual_seed(self._seed)

        # Per-clip streaming state, seeded in init_session and carried across chunks.
        self._conditional_dict: dict | None = None
        self._ref_latent: torch.Tensor | None = None
        self._current_start_frame = 0
        self._num_ref_frames = 0
        # Latent used to prime the causal KV cache. Reference images take
        # precedence; when a clip carries none (live v2v), the first source frame
        # seeds the reference sink instead, matching the official inference which
        # always primes from a context latent before the denoising loop.
        self._prime_latent: torch.Tensor | None = None
        # Offline-only whole-clip initial noise. When primed (via
        # prime_full_clip_noise before the streaming loop), denoise_chunk slices
        # block P frames out of this one contiguous [1, N, C, h, w] draw instead of
        # sampling per chunk, so the noise fed each block is bit-identical to the
        # reference's sampled_noise[:, k*P:(k+1)*P]. Left None in live serving, where
        # the clip length is unknown up front and per-chunk sampling is used.
        self._pre_sampled_noise: torch.Tensor | None = None

    @property
    def chunk_size(self) -> int:
        return self._num_frame_per_block

    @property
    def frames_per_chunk_after_first(self) -> int:
        # A non-leading chunk of `chunk_size` latents needs 4 pixels each.
        return 4 * self._num_frame_per_block

    @property
    def frames_in_first_chunk(self) -> int:
        # 1 pixel for the leading latent, 4 for each of the rest.
        return 1 + 4 * (self._num_frame_per_block - 1)

    @property
    def requires_pseudo_encode(self) -> bool:
        return False

    def preprocess_frame(self, frame: Image.Image) -> Image.Image:
        # Source-video frames are cover-cropped onto the target grid.
        return crop_and_resize(
            frame.convert("RGB"), self._target_height, self._target_width)

    def _encode_ref_image_latents(self) -> torch.Tensor | None:
        """Encode 0..N garment reference images into [1, num_ref, C, h, w]."""
        if not self._ref_images:
            return None
        per_image_latents = []
        for ref_image in self._ref_images:
            padded = resize_and_pad(
                ref_image.convert("RGB"), self._target_height, self._target_width)
            image_tensor = transforms.functional.to_tensor(padded).sub_(0.5).div_(0.5)
            # [C, H, W] -> [B=1, C, F=1, H, W]
            pixel = image_tensor.unsqueeze(0).unsqueeze(2).to(
                device=self._encode_device, dtype=self._dtype)
            latent = self._pipeline.vae.encode_to_latent(pixel).to(
                device=self._device, dtype=self._dtype,
                non_blocking=self._encode_device != self._device)
            per_image_latents.append(latent)
        return torch.cat(per_image_latents, dim=1)

    @torch.no_grad()
    def init_session(self, first_frame: Image.Image, prompt: str | None) -> None:
        if self._device.type == "cuda":
            torch.cuda.set_device(self._device)
        pipeline = self._pipeline
        if prompt is not None:
            self._prompt = prompt

        marks = [self._timing_mark()]
        # Text encode once per clip (the heavy step we skip on reseed_context).
        self._conditional_dict = pipeline.text_encoder(text_prompts=[self._prompt])
        marks.append(self._timing_mark())

        # Encode reference images and use them as the persistent attention sink;
        # TokenCat commits only their clean tokens. With no reference,
        # num_ref_frames stays zero and no synthetic first-frame sink is introduced.
        ref_latent = self._encode_ref_image_latents()
        self._ref_latent = ref_latent
        self._prime_latent = ref_latent
        self._num_ref_frames = (
            ref_latent.shape[1] if ref_latent is not None else 0)
        marks.append(self._timing_mark())

        self._reset_and_prime_caches()
        marks.append(self._timing_mark())
        if _REPORT_TIMING:
            text, ref, prime = (b - a for a, b in zip(marks, marks[1:]))
            print(f"#####[WAN-TIMING] init_session: text encode {text:.3f}s, "
                  f"{self._num_ref_frames} ref image encode {ref:.3f}s, "
                  f"KV prime {prime:.3f}s", flush=True)

    def _timing_mark(self) -> float:
        # Synchronises only when timing is on, so GPU work lands in its own step.
        if _REPORT_TIMING:
            torch.cuda.synchronize(self._device)
        return time.perf_counter()

    @torch.no_grad()
    def reseed_context(self) -> None:
        """Light-weight mid-clip KV reset that keeps the encoded conditions.

        The kv_reset_frames hook fires while the prompt and reference images are
        unchanged, so re-running the text encoder and the reference-image VAE
        encode (the two heavy parts of init_session) would be pure waste. Reuse
        the cached _conditional_dict / _ref_latent and only clear the causal KV /
        cross-attn / feat caches and re-prime the reference sink.
        """
        if self._conditional_dict is None:
            raise RuntimeError("reseed_context called before init_session")
        self._reset_and_prime_caches()

    def _reset_and_prime_caches(self) -> None:
        # Shared tail of init_session / reseed_context: (re)build the causal
        # caches, re-prime the reference sink from the cached ref latent, and
        # clear the VAE feat cache. Assumes _conditional_dict / _ref_latent /
        # _num_ref_frames are already populated.
        pipeline = self._pipeline
        device = self._device
        prime_latent = self._prime_latent

        # Reset the per-clip noise generator to the seed so each clip's chunk
        # noise sequence starts fresh. The reference (common.run_causal_generation)
        # builds a brand-new torch.Generator(seed) per sample and draws one
        # contiguous sampled_noise[1, N, C, h, w] up front, then slices block P
        # frames at a time. Drawing [1, P, C, h, w] per chunk from one persistent
        # seeded generator yields the identical element sequence (randn fills row-
        # major), so re-seeding here — rather than only once in __init__ — is what
        # makes a reset clip (and a second clip on this backend) reproduce the
        # reference's per-sample noise exactly instead of continuing a drifted stream.
        self._generator = torch.Generator(device=self._device).manual_seed(self._seed)

        # Set the RoPE time offset and build (or reset) the causal caches for this clip.
        self._dit.reset_caches(self._num_ref_frames)

        # Prime the KV cache with the clean reference context and advance the frame
        # cursor past the reference sink. TokenCat commits reference x alone so
        # source-video tokens never persist.
        self._current_start_frame = 0
        if prime_latent is not None and self._num_ref_frames > 0:
            reference_context = prime_latent[:, :self._num_ref_frames]
            timestep = torch.zeros(
                [1, self._num_ref_frames], device=device, dtype=torch.int64)
            pipeline._set_wan22_timestep(
                self._conditional_dict, timestep,
                self._latent_height, self._latent_width, device)
            self._dit.forward(
                noisy_image_or_video=reference_context,
                conditional_dict=self._conditional_dict,
                timestep=timestep * 0,
                current_start=0,
                cache_start=0,
                y=None,
                num_ref_frames=self._num_ref_frames,
                tokencat_phase="commit",
                num_frame_per_block=self._num_frame_per_block,
            )
            self._current_start_frame = self._num_ref_frames

        # The reference images were encoded through the non-cached `encode`, which
        # clears the feat cache on entry/exit. Clear it once more so the streamed
        # cached encode/decode of the real chunks start from a clean state.
        self._dit.clear_vae_cache()

    @torch.no_grad()
    def encode_chunk(
        self,
        source_frames: list[Image.Image],
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
        first_chunk: bool | None = None,
        move_to_dit: bool = True,
        stage_timer: Callable[
            [str, torch.cuda.Stream | None], AbstractContextManager[None]
        ] | None = None,
    ) -> torch.Tensor:
        # Frames arrive already preprocessed (cover-cropped) by the session.
        # `first_chunk` is explicit for split encoding: the first segment of the
        # leading chunk is the only call that may compress a lone leading pixel.
        if first_chunk is None:
            first_chunk = chunk_idx == 0
        with stage_timer("encode_cpu", None) if stage_timer is not None else nullcontext():
            frame_tensors = [
                transforms.functional.to_tensor(frame).sub_(0.5).div_(0.5)
                for frame in source_frames
            ]
            # Noncontiguous host input prevents the dtype-converting H2D from being asynchronous.
            channels, height, width = frame_tensors[0].shape
            pixel = torch.empty(
                (channels, len(frame_tensors), height, width),
                dtype=self._dtype, device="cpu", pin_memory=True)
            torch.stack(frame_tensors, dim=1, out=pixel)
        stream = torch.cuda.current_stream(self._encode_device) if stage_timer is not None else None
        with stage_timer("encode_h2d", stream) if stage_timer is not None else nullcontext():
            pixel = pixel.unsqueeze(0).to(device=self._encode_device, non_blocking=True)

        # Streaming cached encode: the feat cache survives across chunks so the
        # chunked pass is numerically equivalent to encoding the whole clip.
        with stage_timer("encode_vae", stream) if stage_timer is not None else nullcontext():
            y_block = self._pipeline.vae.encode_to_latent(
                pixel, use_cache=True, first_chunk=first_chunk)
        if move_to_dit:
            with stage_timer("encode_latent_post", stream) if stage_timer is not None else nullcontext():
                y_block = y_block.to(
                    device=self._device, dtype=self._dtype,
                    non_blocking=self._encode_device != self._device)
        return y_block

    @torch.no_grad()
    def prime_full_clip_noise(self, num_latent_frames: int) -> None:
        """Pre-sample the whole clip's initial noise so denoise_chunk slices it.

        Offline-only. Draws one contiguous [1, N, C, h, w] noise tensor over the
        source-video segment (num_latent_frames, NOT including the reference sink)
        from a freshly reseeded per-clip generator, exactly the reference's
        sampled_noise = torch.randn([1, N, C, h, w], generator=Generator(seed)).
        denoise_chunk then reads block P frames as sampled_noise[:, k*P:(k+1)*P]
        instead of drawing per chunk, pinning the per-block noise bit-for-bit to
        the reference. Live serving never calls this and keeps per-chunk sampling.
        """
        self._generator = torch.Generator(device=self._device).manual_seed(self._seed)
        self._pre_sampled_noise = torch.randn(
            [1, num_latent_frames, self._latent_channels,
             self._latent_height, self._latent_width],
            generator=self._generator, device=self._device, dtype=self._dtype)

    @torch.no_grad()
    def denoise_chunk(
        self,
        conditioning_latent: torch.Tensor,
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
        frozen_anchor_id: int | None = None,
    ) -> torch.Tensor:
        pipeline = self._pipeline
        device = self._device
        y_block = conditioning_latent
        current_num_frames = self._num_frame_per_block
        current_start = self._current_start_frame * pipeline.frame_seq_length

        # Initial noise for this chunk. Two paths, numerically identical when the
        # RNG order lines up, but the pre-sampled path guarantees it explicitly:
        #   - Offline (prime_full_clip_noise called): slice block P frames out of the
        #     one contiguous whole-clip draw, exactly the reference's
        #     sampled_noise[:, chunk_start : chunk_start + P]. The slice is taken at
        #     the source-video cursor (current_start_frame - num_ref), since the
        #     reference sampled its noise only over the source segment, not the ref
        #     sink that primed the cache.
        #   - Live serving (no prime): draw [1, P, C, h, w] per chunk from the
        #     per-clip seeded generator; randn fills row-major, so the element
        #     sequence matches slicing a whole-clip sample of the same seed.
        if self._pre_sampled_noise is not None:
            noise_start = self._current_start_frame - self._num_ref_frames
            noise_end = noise_start + current_num_frames
            # .clone() detaches this block from the whole-clip buffer's storage.
            # Without it the slice is a non-contiguous view that keeps the entire
            # [1, N, C, h, w] tensor alive, and every in-flight chunk's view pins a
            # fresh copy of that buffer across the 4-stream pipeline (the caching
            # allocator cannot reclaim a cross-stream view's storage), so streaming
            # a long clip balloons GPU memory until it OOMs. Cloning yields an
            # independent [1, P, C, h, w] tensor identical in size to the old
            # per-chunk randn path, so memory stays flat.
            noisy_input = self._pre_sampled_noise[:, noise_start:noise_end].clone().to(
                device=device, dtype=self._dtype)
        else:
            noisy_input = torch.randn(
                [1, current_num_frames, self._latent_channels,
                 self._latent_height, self._latent_width],
                generator=self._generator, device=device, dtype=self._dtype)

        # Block 0 may use a dedicated (longer) schedule when the config provides it.
        denoising_list = (
            pipeline.denoising_step_list_first_chunk
            if chunk_idx == 0 and pipeline.denoising_step_list_first_chunk is not None
            else pipeline.denoising_step_list
        )

        if not pipeline.kv_cache1:
            raise RuntimeError("TokenCat denoise requires an initialized KV cache")
        tokencat_cache_indices = _cache_end_indices(pipeline.kv_cache1[0])

        denoised_pred = None
        timestep = None
        for index, current_timestep in enumerate(denoising_list):
            timestep = torch.ones(
                [1, current_num_frames], device=device, dtype=torch.int64) * current_timestep
            pipeline._set_wan22_timestep(
                self._conditional_dict, timestep,
                self._latent_height, self._latent_width, device)

            _, denoised_pred = self._dit.forward(
                noisy_image_or_video=noisy_input,
                conditional_dict=self._conditional_dict,
                timestep=timestep,
                current_start=current_start,
                cache_start=current_start,
                y=y_block,
                num_ref_frames=self._num_ref_frames,
                tokencat_phase="denoise",
                num_frame_per_block=self._num_frame_per_block,
            )
            current_indices = _cache_end_indices(pipeline.kv_cache1[0])
            changed_indices = [
                name for name, previous in tokencat_cache_indices.items()
                if current_indices[name] != previous
            ]
            if changed_indices:
                raise RuntimeError(
                    "TokenCat denoise mutated first-layer KV cache indices: "
                    + ", ".join(changed_indices))
            if index < len(denoising_list) - 1:
                next_timestep = denoising_list[index + 1]
                noisy_input = pipeline.scheduler.add_noise(
                    denoised_pred.flatten(0, 1),
                    torch.randn_like(denoised_pred.flatten(0, 1)),
                    next_timestep * torch.ones(
                        [current_num_frames], device=device, dtype=torch.long),
                ).unflatten(0, denoised_pred.shape[:2])

        if not torch.isfinite(denoised_pred).all():
            raise RuntimeError("Wan denoising produced non-finite latent values")

        # Static view: skip the commit and keep the cursor, so the anchor (the last
        # committed chunk) stays the newest history and the next chunk takes this
        # position. TokenCat denoise passes never write the KV cache.
        if frozen_anchor_id is not None:
            return denoised_pred

        # Clean-context refresh pass so the next chunk sees this block as context.
        zero_timestep = torch.zeros_like(timestep)
        pipeline._set_wan22_timestep(
            self._conditional_dict, zero_timestep,
            self._latent_height, self._latent_width, device)
        self._dit.forward(
            noisy_image_or_video=denoised_pred,
            conditional_dict=self._conditional_dict,
            timestep=zero_timestep,
            current_start=current_start,
            cache_start=current_start,
            y=None,
            num_ref_frames=self._num_ref_frames,
            tokencat_phase="commit",
            num_frame_per_block=self._num_frame_per_block,
        )

        self._current_start_frame += current_num_frames
        return denoised_pred

    @torch.no_grad()
    def decode_chunk(
        self,
        output_latent: torch.Tensor,
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
        first_chunk: bool | None = None,
    ) -> torch.Tensor:
        # Streaming cached decode: only the clip's actual first latent is treated
        # as first_chunk so DupUp3D drops its leading frames exactly once.
        # Under sequence parallel the decode is split across the ranks (wan_sp).
        if first_chunk is None:
            first_chunk = chunk_idx == 0
        chunk_video = self._dit.decode(output_latent, first_chunk=first_chunk)
        # Keep the session's [-1, 1] convention; the session packs to uint8.
        return chunk_video.permute(0, 2, 1, 3, 4).detach()

    def reset(self) -> None:
        # Release the causal VAE feat cache at the end of a clip.
        if callable(getattr(self._pipeline.vae.model, "clear_cache", None)):
            self._dit.clear_vae_cache()
        # Drop any offline whole-clip noise so a following live clip falls back to
        # per-chunk sampling and does not slice a stale tensor.
        self._pre_sampled_noise = None