"""Abstract streaming backend interface.

`V2VStreamingSession` drives a fixed 5-stage pipeline (VAE encode -> DiT
denoise -> VAE decode -> pseudo encode -> postprocess) across worker threads. The
stages, queues and CUDA streams are model-agnostic; everything that depends on
the actual model lives behind this interface so a second model (Wan) can reuse
the whole real-time pipeline without touching the session code.

A backend describes its chunk geometry with properties and implements the three
per-chunk compute steps plus one-time session setup:

  init_session   -> prepare per-clip state (caches, prompt/reference context)
  preprocess_frame -> raw PIL frame to whatever the model consumes
  encode_chunk   -> pixels of one chunk -> conditioning latent for the DiT
  denoise_chunk  -> conditioning latent -> clean output latent for the chunk
  decode_chunk   -> output latent -> pixel tensor for the chunk
  on_decoded     -> optional hook run after decode (v2v primes a pseudo
                    latent here; Wan is a no-op)

The session keeps the JPEG packing and WebSocket streaming to itself, because
they are identical for every backend.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

import torch
from PIL import Image


class StreamingBackend(ABC):
    """Model-specific compute steps for the shared v2v streaming pipeline."""

    @property
    @abstractmethod
    def chunk_size(self) -> int:
        """Number of latent frames produced per streamed chunk.

        v2v streams one latent frame at a time (`1`); the Wan causal pipeline
        streams one block at a time (`num_frame_per_block`, e.g. `3`). The session
        uses this to size every chunk and to relax its historic chunk_size==1
        assumption.
        """

    @property
    @abstractmethod
    def frames_per_chunk_after_first(self) -> int:
        """Pixel frames a non-leading chunk consumes.

        The two backends run different causal VAEs, so their temporal compression
        differs and each must return its own value:
          - v2v's VAE compresses 8x in time (`1 + 8n` pixels -> `1 + n`
            latents), so a non-leading latent frame needs 8 pixel frames.
          - Wan2.2-5B's VAE compresses 4x in time (`1 + 4n` pixels -> `1 + n`
            latents), so a non-leading latent frame needs 4 pixel frames.
        A chunk of `chunk_size` latents therefore needs
        `temporal_scale * chunk_size` pixel frames.
        """

    @property
    def frames_in_first_chunk(self) -> int:
        """Pixel frames the leading chunk consumes.

        The leading latent frame always maps to a single pixel frame; each of the
        remaining `chunk_size - 1` latents needs `temporal_scale` pixels. Because
        `temporal_scale` differs per VAE (8 for v2v, 4 for Wan), subclasses
        override this to match their own compression. This base default assumes
        the Wan 4x ratio purely as a fallback and should not be relied on.
        """
        return 1 + 4 * (self.chunk_size - 1)

    @property
    @abstractmethod
    def requires_pseudo_encode(self) -> bool:
        """Whether the pseudo-encode stage runs.

        v2v decodes each chunk together with a one-frame pseudo latent
        carried from the previous chunk, so it needs the pseudo-encode worker.
        Wan's cached VAE carries temporal state inside its feat cache, so it
        decodes each chunk directly and this stage is skipped.
        """

    @abstractmethod
    def init_session(self, first_frame: Image.Image, prompt: str | None) -> None:
        """Prepare all per-clip state before the first chunk is submitted.

        Called once when the session sees its first frame. Backends build their
        KV / feat caches here, encode the text prompt and any reference images,
        and seed the causal context (e.g. Wan prepends the reference latents as
        clean context frames).
        """

    @abstractmethod
    def preprocess_frame(self, frame: Image.Image) -> Image.Image:
        """Resize / crop / pad one raw frame to the model's input grid.

        v2v and Wan use different geometry (Wan crops the source video to
        cover and zero-pads reference images to fit), so the transform lives in
        the backend rather than in the session.
        """

    @abstractmethod
    def encode_chunk(
        self,
        source_frames: list[Image.Image],
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
    ) -> torch.Tensor:
        """Encode one chunk's pixel frames into the DiT conditioning latent."""

    @abstractmethod
    def denoise_chunk(
        self,
        conditioning_latent: torch.Tensor,
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
        frozen_anchor_id: int | None = None,
    ) -> torch.Tensor:
        """Run the per-chunk denoising and return the clean output latent."""

    @abstractmethod
    def decode_chunk(
        self,
        output_latent: torch.Tensor,
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
    ) -> torch.Tensor:
        """Decode one chunk's output latent into a pixel tensor."""

    def on_decoded(
        self,
        decoded_pixels: torch.Tensor,
        *,
        profile: dict[str, Any] | None,
        chunk_idx: int,
    ) -> None:
        """Optional post-decode hook. Default is a no-op.

        v2v overrides this to encode the pseudo latent that primes the next
        chunk's decode; Wan leaves it empty.
        """
        return None

    def reset(self) -> None:
        """Release per-clip state at the end of a session. Default no-op."""
        return None
