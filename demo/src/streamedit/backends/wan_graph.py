"""CUDA-graph replay of the Wan causal DiT's cached forwards.

A streaming chunk runs three DiT forwards over only ~1.5k tokens, so eager
PyTorch spends about as long launching the ~8k ops of a forward as the GPU spends
running them. Under Ulysses sequence parallel each rank's GPU work shrinks with
the world size but the launch work does not, so the forward is launch-bound and
extra GPUs do not help. Replaying a captured graph launches the whole forward,
the per-layer all-to-alls included, as one unit.

A forward can be replayed when its host-side control flow repeats: the model's
`cuda_graph_key` names everything that flow depends on besides the input shapes
(which cache slots are read / rolled / written, cross-attention init, RoPE
offset), relative to the stream position. A key is captured the second time it
is seen; the first sighting runs eagerly and doubles as the capture warm-up
(flash-attention / NCCL lazy init, cached device tables).

Once the KV cache is full, every chunk repeats the same two keys (denoise,
commit). Before that, each chunk of a session has keys of its own, which only
recur in the next session, so capturing them mid-session costs a capture per
chunk and buys almost nothing. Live sessions therefore only capture steady-state
keys; WanRuntime.warmup sets `capture_all` and runs synthetic sessions at server
start so the first chunks of real sessions replay graphs too.

Replaying runs the GPU side only, so the host-side cache bookkeeping that the
capture performed (KV end indices, cross-attention init) is re-applied
explicitly, shifted to the current stream position.

Every rank of a sequence-parallel group runs the same commands with the same
host state, so all ranks capture and replay the same keys in the same order.
"""

from __future__ import annotations

import os
from collections import Counter
from dataclasses import dataclass
from typing import Any, Callable

import torch

_POSITION_ARGS = ("current_start", "cache_start")


def cuda_graphs_enabled(device: torch.device) -> bool:
    return device.type == "cuda" and os.environ.get("WAN_CUDA_GRAPH", "1") == "1"


def _signature(value: Any) -> Any:
    if isinstance(value, torch.Tensor):
        return ("tensor", tuple(value.shape), value.dtype, value.device)
    if isinstance(value, dict):
        return tuple((key, _signature(value[key])) for key in sorted(value))
    return value


def _tensors(value: Any, out: list[torch.Tensor]) -> list[torch.Tensor]:
    # Same traversal order as _signature / _substitute.
    if isinstance(value, torch.Tensor):
        out.append(value)
    elif isinstance(value, dict):
        for key in sorted(value):
            _tensors(value[key], out)
    return out


def _substitute(value: Any, tensors) -> Any:
    if isinstance(value, torch.Tensor):
        return next(tensors)
    if isinstance(value, dict):
        return {key: _substitute(value[key], tensors) for key in sorted(value)}
    return value


def _clone(value: Any) -> Any:
    if isinstance(value, torch.Tensor):
        return value.clone()
    if isinstance(value, (tuple, list)):
        return type(value)(_clone(item) for item in value)
    return value


@dataclass
class _CacheState:
    """Host-side cache bookkeeping, with global end indices relative to a position."""
    kv: list[tuple[int, int]]
    crossattn_init: list[bool]

    @classmethod
    def read(cls, pipeline: Any, origin: int = 0) -> "_CacheState":
        return cls(
            kv=[(cache["global_end_index"] - origin, cache["local_end_index"])
                for cache in pipeline.kv_cache1],
            crossattn_init=[cache["is_init"] for cache in pipeline.crossattn_cache],
        )

    def write(self, pipeline: Any, origin: int = 0) -> None:
        for cache, (global_end, local_end) in zip(pipeline.kv_cache1, self.kv):
            cache["global_end_index"] = global_end + origin
            cache["local_end_index"] = local_end
        for cache, is_init in zip(pipeline.crossattn_cache, self.crossattn_init):
            cache["is_init"] = is_init


@dataclass
class _Graph:
    graph: Any
    inputs: list[torch.Tensor]
    outputs: Any
    # Cache bookkeeping after the forward, relative to its current_start.
    state_after: _CacheState
    # Tensors the graph reads by address; a mismatch means the graph is stale.
    guards: tuple[torch.Tensor, ...]


class DiTGraphRunner:
    """Runs cached generator forwards, replaying CUDA graphs where possible."""

    def __init__(
        self,
        pipeline: Any,
        forward: Callable[..., Any],
        *,
        device: torch.device,
        capture_after: int = 2,
        max_graphs: int = 128,
        log: bool = True,
    ) -> None:
        self.pipeline = pipeline
        self.forward = forward
        self.device = device
        self.log = log
        self.capture_after = capture_after
        self.max_graphs = max_graphs
        # Also capture keys from before the KV cache fills (see module docstring).
        self.capture_all = False
        self._graphs: dict[Any, _Graph] = {}
        self._sightings: Counter = Counter()
        self._uncapturable: set[Any] = set()
        # Graphs with the same input signature share their static input buffers.
        self._static_inputs: dict[Any, list[torch.Tensor]] = {}
        self._pool = None
        self._stream: torch.cuda.Stream | None = None
        self.replays = 0

    def __call__(self, kwargs: dict[str, Any]) -> Any:
        key = self._key(kwargs)
        if key is None:
            return self.forward(**kwargs)
        entry = self._graphs.get(key)
        if entry is not None and not self._is_current(entry):
            del self._graphs[key]
            entry = None
        if entry is None:
            if not (self.capture_all or self._cache_full()):
                return self.forward(**kwargs)
            self._sightings[key] += 1
            if (self._sightings[key] < self.capture_after
                    or key in self._uncapturable
                    or len(self._graphs) >= self.max_graphs):
                return self.forward(**kwargs)
            entry = self._capture(key, kwargs)
            if entry is None:
                return self.forward(**kwargs)
            self._graphs[key] = entry
        return self._replay(entry, kwargs)

    def _key(self, kwargs: dict[str, Any]) -> Any:
        pipeline = self.pipeline
        model = pipeline.generator.model
        key_fn = getattr(model, "cuda_graph_key", None)
        if key_fn is None or pipeline.kv_cache1 is None:
            return None
        latent = kwargs["noisy_image_or_video"]
        _, patch_h, patch_w = model.patch_size
        frame_seqlen = (latent.shape[-2] // patch_h) * (latent.shape[-1] // patch_w)
        state_key = key_fn(
            pipeline.kv_cache1,
            pipeline.crossattn_cache,
            frame_seqlen=frame_seqlen,
            current_start=kwargs["current_start"],
            cache_start=kwargs.get("cache_start"),
            num_ref_frames=kwargs["num_ref_frames"],
            num_frame_per_block=kwargs.get("num_frame_per_block"),
            tokencat_phase=kwargs.get("tokencat_phase"),
        )
        if state_key is None:
            return None
        inputs = {k: v for k, v in kwargs.items() if k not in _POSITION_ARGS}
        return state_key, _signature(inputs)

    def _cache_full(self) -> bool:
        cache = self.pipeline.kv_cache1[0]
        return cache["local_end_index"] == cache["k"].shape[1]

    @property
    def num_graphs(self) -> int:
        return len(self._graphs)

    def _guards(self) -> tuple[torch.Tensor, ...]:
        pipeline = self.pipeline
        return (pipeline.generator.model.freqs,
                pipeline.kv_cache1[0]["k"],
                pipeline.crossattn_cache[0]["k"])

    def _is_current(self, entry: _Graph) -> bool:
        return all(a is b for a, b in zip(entry.guards, self._guards()))

    def _capture(self, key: Any, kwargs: dict[str, Any]) -> _Graph | None:
        tensors = _tensors(kwargs, [])
        signature = key[1]
        inputs = self._static_inputs.get(signature)
        if inputs is None:
            inputs = [tensor.clone() for tensor in tensors]
            self._static_inputs[signature] = inputs
        else:
            for static, tensor in zip(inputs, tensors):
                static.copy_(tensor)
        static_kwargs = _substitute(kwargs, iter(inputs))

        before = _CacheState.read(self.pipeline)
        try:
            graph, outputs = self._record(static_kwargs)
        except Exception as exc:  # noqa: BLE001 - fall back to eager for this key
            # The capture ran the forward's host-side bookkeeping only partway.
            before.write(self.pipeline)
            self._uncapturable.add(key)
            if self.log:
                print(f"#####[WAN-GRAPH] capture failed, key stays eager: {exc!r}",
                      flush=True)
            return None
        state_after = _CacheState.read(self.pipeline, origin=kwargs["current_start"])
        if self.log:
            print(f"#####[WAN-GRAPH] captured graph #{len(self._graphs) + 1} "
                  f"({key[0][0]}, local_end={key[0][6]})", flush=True)
        return _Graph(graph, inputs, outputs, state_after, self._guards())

    def _record(self, static_kwargs: dict[str, Any]) -> tuple[Any, Any]:
        """Capture one forward. Runs its host-side code; the GPU work is only recorded."""
        if self._stream is None:
            self._pool = torch.cuda.graph_pool_handle()
            # Highest priority, like the session's DiT stream: captured kernels
            # may keep their capture stream's priority on replay.
            self._stream = torch.cuda.Stream(device=self.device, priority=-1)
        graph = torch.cuda.CUDAGraph()
        with torch.cuda.stream(self._stream):
            # thread_local: rank 0's VAE threads keep using CUDA during capture.
            graph.capture_begin(pool=self._pool, capture_error_mode="thread_local")
            try:
                outputs = self.forward(**static_kwargs)
            except BaseException:
                try:
                    graph.capture_end()
                except Exception:  # noqa: BLE001 - the capture is already invalid
                    pass
                raise
            graph.capture_end()
        return graph, outputs

    @staticmethod
    def _launch(graph: Any) -> None:
        graph.replay()

    def _replay(self, entry: _Graph, kwargs: dict[str, Any]) -> Any:
        for static, tensor in zip(entry.inputs, _tensors(kwargs, [])):
            static.copy_(tensor)
        self._launch(entry.graph)
        entry.state_after.write(self.pipeline, origin=kwargs["current_start"])
        self.replays += 1
        # The next replay of any graph may overwrite these buffers, while the
        # caller hands the result to other streams (decode) and later forwards.
        return _clone(entry.outputs)
