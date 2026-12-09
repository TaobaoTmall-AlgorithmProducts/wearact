"""Multi-GPU (Ulysses sequence parallel) driver for the Wan causal DiT.

The server runs under torchrun (run.sh does this when
WAN_SP_SIZE > 1). Every rank holds a full DiT replica and a head-sharded KV
cache, and every DiT forward is split across the ranks by Ulysses sequence
parallelism (wan_src/wan/distributed/ulysses.py).

Only rank 0 runs the web server, the streaming session, the text encoder and the
VAE. The other ranks sit in `WanDiTExecutor.serve_forever` and replay every DiT
operation rank 0 issues, in the same order:

  reset       -> (re)build / rewind the causal KV + cross-attention caches
  forward     -> one cached generator forward, inputs broadcast from rank 0
  capture_all -> CUDA-graph capture policy switch (server warm-up)
  decode      -> one streaming VAE decode, each rank decoding a band of rows
  vae_clear   -> drop the VAE's causal feat cache (new clip / KV reset)
  shutdown    -> leave the loop

Commands travel over a gloo group with an effectively infinite timeout, so a
follower can wait out an idle server without tripping the NCCL watchdog; the
tensor inputs travel over NCCL. Rank 0 serialises the commands with a lock
because the session issues them from more than one thread (init / KV reset on
the request thread, denoise on the DiT worker).

On every rank the forwards replay CUDA graphs once their cache state repeats
(wan_graph.py); with ~1.5k tokens per forward, eager launch overhead otherwise
eats what the extra GPUs save.

The VAE decode, the other large per-chunk cost, is split by latent rows across
the same ranks (wan_src/wan/distributed/vae_parallel.py; WAN_SP_VAE_DECODE=0
keeps it on rank 0). It runs on the DiT stream and process group, so the two
kinds of collectives can never interleave differently on different ranks; with
live input a chunk's decode and the next chunk's denoise do not overlap anyway.
"""

from __future__ import annotations

import os
import sys
import threading
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

import torch
import torch.distributed as dist

_WAN_SRC = os.path.abspath(
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "third_party", "wan_src")
)
if _WAN_SRC not in sys.path:
    sys.path.insert(0, _WAN_SRC)

from wan.distributed.ulysses import (  # noqa: E402
    get_sp_rank,
    get_sp_world_size,
    init_sequence_parallel,
)
from wan.distributed.vae_parallel import RowShard, parallelize_vae_decode  # noqa: E402

from .wan_graph import DiTGraphRunner, cuda_graphs_enabled  # noqa: E402

# The control group only carries small pickled commands, but followers block on
# it for as long as the server is idle, so its timeout is effectively infinite.
_CONTROL_TIMEOUT = timedelta(days=3650)
_control_group: dist.ProcessGroup | None = None
# One control channel per process, shared by every executor and the shutdown.
_command_lock = threading.Lock()


def reserve_vae_encoder_gpu(
    encode_device: str = "cuda:0", device: str | None = None,
) -> tuple[torch.device, torch.device]:
    encoder = torch.device(encode_device)
    if encoder.type != "cuda":
        raise ValueError("independent VAE encoder requires a CUDA device")
    encoder = torch.device("cuda", encoder.index if encoder.index is not None else 0)
    count = torch.cuda.device_count()
    if encoder.index >= count:
        raise ValueError(f"VAE encoder device {encoder} is not visible")
    available = [torch.device("cuda", index) for index in range(count)
                 if index != encoder.index]
    world_size = int(os.environ.get("WORLD_SIZE", "1"))
    if len(available) < world_size:
        raise ValueError(
            f"independent VAE encoder needs {world_size + 1} visible GPUs "
            f"({world_size} DiT ranks + encoder), got {count}; "
            "add the encoder GPU to CUDA_VISIBLE_DEVICES")
    if world_size > 1:
        main = available[int(os.environ["LOCAL_RANK"])]
    else:
        main = torch.device(device) if device else available[0]
        if main.type != "cuda":
            raise ValueError("independent VAE encoder requires CUDA for DiT")
        main = torch.device("cuda", main.index if main.index is not None else available[0].index)
        if main == encoder or main.index >= count:
            raise ValueError(f"DiT device {main} must be visible and different from {encoder}")
    return main, encoder


def init_wan_sequence_parallel(device: torch.device | None = None) -> torch.device:
    """Join the torchrun job: bind this rank's GPU and create the process groups."""
    global _control_group
    device = device or torch.device("cuda", int(os.environ["LOCAL_RANK"]))
    torch.cuda.set_device(device)
    dist.init_process_group(backend="nccl", device_id=device)
    _control_group = dist.new_group(backend="gloo", timeout=_CONTROL_TIMEOUT)
    init_sequence_parallel()
    print(
        f"#####[WAN-SP] rank {get_sp_rank()}/{get_sp_world_size()} on {device}",
        flush=True)
    return device


def is_main_rank() -> bool:
    return get_sp_rank() == 0


def parallel_vae_decode_requested() -> bool:
    """Whether the VAE decode is split across the sequence-parallel ranks."""
    return (get_sp_world_size() > 1
            and os.environ.get("WAN_SP_VAE_DECODE", "1") == "1")


def shutdown_followers() -> None:
    """Rank 0: release the follower ranks from their replay loop."""
    if _control_group is None or not is_main_rank():
        return
    # A DiT forward stuck mid-flight must not wedge the process exit.
    if not _command_lock.acquire(timeout=10.0):
        print("#####[WAN-SP] DiT still busy, skipping follower shutdown", flush=True)
        return
    try:
        _broadcast_command("shutdown", None)
    except Exception as exc:  # noqa: BLE001 - followers may already be gone
        print(f"#####[WAN-SP] follower shutdown failed: {exc!r}", flush=True)
    finally:
        _command_lock.release()


def _broadcast_command(op: str, payload: Any) -> None:
    dist.broadcast_object_list([op, payload], src=0, group=_control_group)


def _receive_command() -> tuple[str, Any]:
    box: list[Any] = [None, None]
    dist.broadcast_object_list(box, src=0, group=_control_group)
    return box[0], box[1]


def reset_causal_caches(
    pipeline: Any,
    num_ref_frames: int,
    *,
    dtype: torch.dtype,
    device: torch.device,
) -> None:
    """(Re)build or rewind the causal KV / cross-attention caches for a clip.

    The cache buffers are allocated once and only rewound afterwards, so their
    addresses stay fixed for the CUDA graphs that read them.
    """
    pipeline.generator.model.set_rope_time_offset(num_ref_frames)

    if pipeline.kv_cache1 is None:
        pipeline._initialize_kv_cache(batch_size=1, dtype=dtype, device=device)
        pipeline._initialize_crossattn_cache(batch_size=1, dtype=dtype, device=device)
    for block_index in range(pipeline.num_transformer_blocks):
        pipeline.crossattn_cache[block_index]["is_init"] = False
    # Host-int end indices: no per-layer GPU sync, and graph-replayable bookkeeping.
    for cache in pipeline.kv_cache1:
        cache["global_end_index"] = 0
        cache["local_end_index"] = 0


@dataclass(frozen=True)
class _TensorSlot:
    """Stands in for a tensor argument in a command; its data follows over NCCL."""
    shape: tuple[int, ...]
    dtype: torch.dtype


# Stands in for the prompt embedding when the followers already hold it, so the
# [1, 512, 4096] context is sent once per prompt instead of on every forward.
_SAME_CONTEXT = "__same_context__"


def _pack(value: Any, tensors: list[torch.Tensor]) -> Any:
    if isinstance(value, torch.Tensor):
        tensors.append(value)
        return _TensorSlot(tuple(value.shape), value.dtype)
    if isinstance(value, dict):
        return {key: _pack(item, tensors) for key, item in value.items()}
    return value


def _unpack(value: Any, receive) -> Any:
    # Walks the spec in the same order _pack did, so `receive` sees the tensors
    # in the order rank 0 broadcast them.
    if isinstance(value, _TensorSlot):
        return receive(value)
    if isinstance(value, dict):
        return {key: _unpack(item, receive) for key, item in value.items()}
    return value


class WanDiTExecutor:
    """Runs the causal DiT's cache resets and cached forwards, and the VAE decode.

    Single GPU: plain local calls. Under sequence parallel, rank 0 broadcasts
    each call before running it and the follower ranks replay it in
    serve_forever, so every rank enters each forward (and its all-to-alls) with
    identical inputs and identical cache state. The VAE decode goes through here
    too, so that it can be split across the ranks.
    """

    def __init__(self, pipeline: Any, *, dtype: torch.dtype, device: torch.device) -> None:
        self.pipeline = pipeline
        self.dtype = dtype
        self.device = device
        self.parallel = get_sp_world_size() > 1
        # Prompt embedding last sent (rank 0) / received (followers).
        self._context: torch.Tensor | None = None
        # All DiT work runs on this one stream, in issue order. Rank 0 issues it
        # from more than one thread (session init / KV reset on the request
        # thread, denoise on the DiT worker), each on its own stream, while the
        # forwards share the KV cache and the graphs' memory pool; nothing else
        # orders them now that the forward no longer syncs the host.
        self._stream = (torch.cuda.Stream(device=device, priority=-1)
                        if device.type == "cuda" else None)
        self.graphs = (
            DiTGraphRunner(pipeline, self._run_generator, device=device,
                           log=is_main_rank())
            if cuda_graphs_enabled(device) else None)
        self._vae_shard = self._parallelize_vae_decode()
        self._parallel_decode_enabled = self._vae_shard is not None

    def _parallelize_vae_decode(self) -> RowShard | None:
        if not parallel_vae_decode_requested():
            return None
        latent_rows = list(self.pipeline.args.image_or_video_shape)[3]
        world_size = get_sp_world_size()
        if latent_rows % world_size:
            if is_main_rank():
                print(f"#####[WAN-SP] VAE decode stays on rank 0: {latent_rows} "
                      f"latent rows do not split over {world_size} ranks", flush=True)
            return None
        shard = RowShard()
        parallelize_vae_decode(self.pipeline.vae.model, shard)
        if is_main_rank():
            print(f"#####[WAN-SP] VAE decode split over {world_size} ranks "
                  f"({latent_rows // world_size} latent rows each)", flush=True)
        return shard

    @contextmanager
    def _on_dit_stream(self):
        """Run the body on the DiT stream, ordered after the caller's stream and before its later work."""
        if self._stream is None:
            yield None
            return
        caller = torch.cuda.current_stream(self.device)
        self._stream.wait_stream(caller)
        with torch.cuda.stream(self._stream):
            yield caller
        caller.wait_stream(self._stream)

    def set_capture_all(self, capture_all: bool) -> None:
        """Let the CUDA-graph runner capture every key, not only steady-state ones.

        Sent to the followers too: every rank must make the same capture
        decisions, or the ranks that run a forward eagerly hold back the others
        at every all-to-all.
        """
        if self.graphs is None:
            return
        with _command_lock:
            if self.parallel:
                _broadcast_command("capture_all", capture_all)
            self.graphs.capture_all = capture_all

    def configure_resolution(self, latent_height: int, latent_width: int) -> None:
        """Change spatial buckets between sessions, including every SP follower."""
        model = self.pipeline.generator.model
        ph, pw = model.patch_size[-2:]
        if latent_height <= 0 or latent_width <= 0 or latent_height % ph or latent_width % pw:
            raise ValueError(f"Invalid Wan latent grid {latent_height}x{latent_width}")
        with _command_lock:
            if tuple(self.pipeline.args.image_or_video_shape[3:5]) == (latent_height, latent_width):
                return
            if self.parallel:
                _broadcast_command("resolution", (latent_height, latent_width))
            self._configure_resolution(latent_height, latent_width)

    def _configure_resolution(self, latent_height: int, latent_width: int) -> None:
        # Old graph captures reference the old KV buffers; discard them together.
        if self.device.type == "cuda":
            torch.cuda.synchronize(self.device)
        pipeline = self.pipeline
        shape = list(pipeline.args.image_or_video_shape)
        shape[3:5] = [latent_height, latent_width]
        pipeline.args.image_or_video_shape = shape
        ph, pw = pipeline.generator.model.patch_size[-2:]
        pipeline.frame_seq_length = (latent_height // ph) * (latent_width // pw)
        pipeline.generator.seq_len = shape[1] * pipeline.frame_seq_length
        pipeline.kv_cache1 = None
        pipeline.crossattn_cache = None
        self._context = None
        if hasattr(pipeline.vae, "clear_cache"):
            pipeline.vae.clear_cache()
        if self.graphs is not None:
            capture_all = self.graphs.capture_all
            self.graphs = DiTGraphRunner(pipeline, self._run_generator,
                                        device=self.device, log=is_main_rank())
            self.graphs.capture_all = capture_all
        # Some buckets (e.g. 70 latent rows on 4 ranks) cannot be row-sharded.
        # Installed row-shard wrappers remain dormant for local rank-0 decoding.
        self._parallel_decode_enabled = (self._vae_shard is not None and
                                         latent_height % get_sp_world_size() == 0)

    def reset_caches(self, num_ref_frames: int) -> None:
        with _command_lock:
            if self.parallel:
                _broadcast_command("reset", {"num_ref_frames": num_ref_frames})
            self._reset_caches(num_ref_frames)

    def _reset_caches(self, num_ref_frames: int) -> None:
        with self._on_dit_stream():
            reset_causal_caches(
                self.pipeline, num_ref_frames, dtype=self.dtype, device=self.device)

    def forward(self, **kwargs: Any) -> tuple[torch.Tensor, torch.Tensor]:
        """One cached generator forward; the KV / cross-attention caches are implicit."""
        with _command_lock:
            if self.parallel:
                self._send_forward(kwargs)
            return self._forward(kwargs)

    def _forward(self, kwargs: dict[str, Any]) -> tuple[torch.Tensor, torch.Tensor]:
        with self._on_dit_stream() as caller:
            if self.graphs is not None:
                outputs = self.graphs(kwargs)
            else:
                outputs = self._run_generator(**kwargs)
            if caller is not None:
                # Allocated on the DiT stream, consumed on the caller's.
                for output in outputs:
                    output.record_stream(caller)
        return outputs

    def decode(self, latent: torch.Tensor, *, first_chunk: bool) -> torch.Tensor:
        """Streaming VAE decode: [B, F, C, h, w] latents -> [B, F, 3, H, W] pixels in [-1, 1]."""
        if self._vae_shard is None or not self._parallel_decode_enabled:
            return self.pipeline.vae.decode_to_pixel(
                latent, first_chunk=first_chunk)
        with _command_lock:
            self._send("decode", {"latent": latent, "first_chunk": first_chunk})
            return self._decode(latent, first_chunk)

    def _decode(self, latent: torch.Tensor, first_chunk: bool) -> torch.Tensor:
        with self._on_dit_stream() as caller:
            with self._vae_shard.enabled():
                pixels = self.pipeline.vae.decode_to_pixel(
                    latent, first_chunk=first_chunk)
            if caller is not None:
                pixels.record_stream(caller)
        return pixels

    def clear_vae_cache(self) -> None:
        """Drop the VAE's causal feat cache, on every rank that decodes."""
        if self._vae_shard is None:
            self.pipeline.vae.clear_cache()
            return
        with _command_lock:
            _broadcast_command("vae_clear", None)
            self.pipeline.vae.clear_cache()

    def _run_generator(self, **kwargs: Any) -> tuple[torch.Tensor, torch.Tensor]:
        pipeline = self.pipeline
        return pipeline.generator(
            kv_cache=pipeline.kv_cache1,
            crossattn_cache=pipeline.crossattn_cache,
            **kwargs,
        )

    def _send_forward(self, kwargs: dict[str, Any]) -> None:
        conditional_dict = dict(kwargs["conditional_dict"])
        if conditional_dict["prompt_embeds"] is self._context:
            conditional_dict["prompt_embeds"] = _SAME_CONTEXT
        else:
            self._context = conditional_dict["prompt_embeds"]
        self._send("forward", {**kwargs, "conditional_dict": conditional_dict})

    def _send(self, op: str, payload: dict[str, Any]) -> None:
        tensors: list[torch.Tensor] = []
        _broadcast_command(op, _pack(payload, tensors))
        for tensor in tensors:
            dist.broadcast(tensor.to(device=self.device).contiguous(), src=0)

    def _receive(self, spec: dict[str, Any]) -> dict[str, Any]:
        def receive(slot: _TensorSlot) -> torch.Tensor:
            tensor = torch.empty(slot.shape, dtype=slot.dtype, device=self.device)
            dist.broadcast(tensor, src=0)
            return tensor

        return _unpack(spec, receive)

    def _receive_forward(self, spec: dict[str, Any]) -> dict[str, Any]:
        kwargs = self._receive(spec)
        conditional_dict = kwargs["conditional_dict"]
        if isinstance(conditional_dict["prompt_embeds"], str):
            conditional_dict["prompt_embeds"] = self._context
        else:
            self._context = conditional_dict["prompt_embeds"]
        return kwargs

    @torch.no_grad()
    def serve_forever(self) -> None:
        """Follower ranks: replay rank 0's DiT / VAE-decode commands until it shuts down."""
        while True:
            op, payload = _receive_command()
            if op == "shutdown":
                return
            if op == "resolution":
                self._configure_resolution(*payload)
            elif op == "reset":
                self._reset_caches(payload["num_ref_frames"])
            elif op == "forward":
                self._forward(self._receive_forward(payload))
            elif op == "capture_all":
                if self.graphs is not None:
                    self.graphs.capture_all = payload
            elif op == "decode":
                args = self._receive(payload)
                self._decode(args["latent"], args["first_chunk"])
            elif op == "vae_clear":
                self.pipeline.vae.clear_cache()
            else:
                raise RuntimeError(f"unknown sequence-parallel command {op!r}")
