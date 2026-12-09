(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && root.document) root.wanPipelineTimeline = api.mount(root.document);
})(typeof window === "object" ? window : null, function () {
  "use strict";

  const MAX_WALL_MS = 8640000000000000;
  const MAX_START_CHUNK = Number.MAX_SAFE_INTEGER - 2;
  const STAGES = Object.freeze([
    Object.freeze({ key: "t_encode", label: "Encode", color: "#2563eb" }),
    Object.freeze({ key: "t_dit", label: "DiT", color: "#7c3aed" }),
    Object.freeze({ key: "t_decode", label: "Decode", color: "#0f766e" }),
    Object.freeze({ key: "t_pack", label: "Pack", color: "#b45309" })
  ]);
  const DISPLAY_STAGES = Object.freeze([
    Object.freeze({ key: "t_uplink", label: "上行", color: "#0284c7" }),
    Object.freeze({ key: "t_wait", label: "采集 / 入队等待", color: "#94a3b8" }),
    Object.freeze({ key: "t_encode", label: "VAE Encode", color: "#2563eb" }),
    Object.freeze({ key: "t_dit_decode", label: "DiT + VAE Decode", color: "#7c3aed" }),
    Object.freeze({ key: "t_downlink", label: "下行（含 Pack）", color: "#b45309" }),
    Object.freeze({ key: "t_playout", label: "解码 / 上屏", color: "#0f766e" }),
    Object.freeze({ key: "t_playback", label: "上屏后播放", color: "#7e22ce", optional: true })
  ]);
  const STATISTICS = [...DISPLAY_STAGES, { key: "t_total", label: "采集 / 发送 → 上屏" }];
  // Full capture-to-presentation walk. The browser legs use Date.now() stamps
  // recorded next to each WebSocket send; the server legs come from the
  // per-chunk timeline (submit/packed plus the four CUDA stages). The browser
  // uplink and downlink legs are each sampled per half (1/2 and 2/2) on that
  // half's first drawn output frame; t_total stays separate because
  // overlapping stages must not be summed.
  const DETAIL_STAGES = Object.freeze([
    Object.freeze({ key: "t_capture_seg1", label: "采集 → 编码 1/2", group: "浏览器上行",
      color: "#64748b" }),
    Object.freeze({ key: "t_capture_seg2", label: "采集 → 编码 2/2", group: "浏览器上行",
      color: "#94a3b8", optional: true }),
    Object.freeze({ key: "t_encode_browser_seg1", label: "浏览器编码 1/2", group: "浏览器上行",
      color: "#3b82f6" }),
    Object.freeze({ key: "t_encode_browser_seg2", label: "浏览器编码 2/2", group: "浏览器上行",
      color: "#60a5fa", optional: true }),
    Object.freeze({ key: "t_send_queue_seg1", label: "发送排队 1/2", group: "浏览器上行",
      color: "#0ea5e9" }),
    Object.freeze({ key: "t_send_queue_seg2", label: "发送排队 2/2", group: "浏览器上行",
      color: "#38bdf8", optional: true }),
    Object.freeze({ key: "t_uplink_seg1", label: "上行网络 1/2", group: "浏览器上行",
      color: "#0284c7" }),
    Object.freeze({ key: "t_uplink_seg2", label: "上行网络 2/2", group: "浏览器上行",
      color: "#7dd3fc", optional: true }),
    Object.freeze({ key: "t_server_gather", label: "服务端收齐 1/2", group: "服务端", color: "#94a3b8" }),
    Object.freeze({ key: "t_server_gather_tail", label: "服务端收齐 2/2", group: "服务端",
      color: "#cbd5e1", optional: true }),
    Object.freeze({ key: "t_encode_queue", label: "Encode 排队", group: "服务端", color: "#a5b4fc" }),
    Object.freeze({ key: "t_encode_seg1", label: "VAE Encode 1/2", group: "服务端", color: "#2563eb" }),
    Object.freeze({ key: "t_encode_seg2", label: "VAE Encode 2/2", group: "服务端",
      color: "#3b82f6", optional: true }),
    Object.freeze({ key: "t_encode_concat", label: "Latent 拼接", group: "服务端",
      color: "#93c5fd", optional: true }),
    Object.freeze({ key: "t_encode_to_dit", label: "Encode → DiT", group: "服务端", color: "#c4b5fd" }),
    Object.freeze({ key: "t_dit", label: "DiT", group: "服务端", color: "#7c3aed" }),
    Object.freeze({ key: "t_dit_to_decode", label: "DiT → Decode", group: "服务端", color: "#ddd6fe" }),
    Object.freeze({ key: "t_decode_seg1", label: "VAE Decode 1/2", group: "服务端", color: "#0f766e" }),
    Object.freeze({ key: "t_decode_seg2", label: "VAE Decode 2/2", group: "服务端",
      color: "#14b8a6", optional: true }),
    Object.freeze({ key: "t_decode_to_pack", label: "Decode → Pack", group: "服务端", color: "#99f6e4" }),
    Object.freeze({ key: "t_pack_seg1", label: "Pack 1/2", group: "服务端", color: "#b45309" }),
    Object.freeze({ key: "t_pack_seg2", label: "Pack 2/2", group: "服务端",
      color: "#d97706", optional: true }),
    Object.freeze({ key: "t_downlink_seg1", label: "下行网络 1/2", group: "浏览器下行", color: "#ea580c" }),
    Object.freeze({ key: "t_downlink_seg2", label: "下行网络 2/2", group: "浏览器下行",
      color: "#f97316", optional: true }),
    Object.freeze({ key: "t_browser_decode_seg1", label: "解码 / 入队 1/2", group: "浏览器下行",
      color: "#db2777" }),
    Object.freeze({ key: "t_browser_decode_seg2", label: "解码 / 入队 2/2", group: "浏览器下行",
      color: "#ec4899", optional: true }),
    Object.freeze({ key: "t_playout_seg1", label: "上屏 1/2", group: "浏览器下行", color: "#a855f7" }),
    Object.freeze({ key: "t_playout_seg2", label: "上屏 2/2", group: "浏览器下行",
      color: "#c084fc", optional: true }),
    Object.freeze({ key: "t_playback_seg1", label: "上屏后播放 1/2", group: "浏览器下行",
      color: "#7e22ce", optional: true }),
    Object.freeze({ key: "t_playback_seg2", label: "上屏后播放 2/2", group: "浏览器下行",
      color: "#9333ea", optional: true })
  ]);
  const STATISTICS_DETAIL = [...DETAIL_STAGES,
    { key: "t_total", label: "采集 → 上屏（独立测量）" }];
  const DETAIL_NOTE = "每块以首个实际绘制的输出帧为总延迟样本。浏览器上行按半块展开：采集→编码 1/2→浏览器编码 1/2→发送排队 1/2→上行网络 1/2→采集→编码 2/2→浏览器编码 2/2→发送排队 2/2→上行网络 2/2；服务端 = 收齐前半/后半→Encode 排队→VAE Encode 1/2→VAE Encode 2/2→Latent 拼接→DiT→VAE Decode 1/2→VAE Decode 2/2→Decode → Pack→Pack 1/2→Pack 2/2；浏览器下行按半块展开 = 下行网络 1/2→解码/入队 1/2→上屏 1/2→上屏后播放 1/2→下行网络 2/2→解码/入队 2/2→上屏 2/2→上屏后播放 2/2。“采集→编码”按该半首帧采集到末帧开始编码测量，用于反映帧间隔；编码、发送排队、上行网络与服务端收齐均按该半末帧进入→离开该阶段测量，只表示末帧自身的处理、传输或提交延迟。相邻泳道并发，不应相加。上屏按该半首帧解码完成（无解码戳时改用收帧）到该半首帧绘制提交测量；上屏后播放从同一首帧绘制提交延伸到该半最后一帧绘制，两条泳道首尾严格衔接；上屏后播放 1/2 的尾端对齐到 2/2 的首帧上屏时刻，半块交接不留空档；上屏后播放 2/2 的尾端计入最后一帧的显示时长（按该半绘制帧间隔中位数估计）。后半段编码与后半段收帧并行；后半段解码与前一半打包并行，未启用分段编码/解码时 2/2 泳道显示未知。上屏时刻为绘制提交，不代表物理屏幕扫描完成。文件输入使用发送墙钟，不使用媒体时间。";
  const LEGACY_NOTE = "每块以首个实际绘制的输出帧为样本。上行从采集/发送标记到服务器收帧，摄像头包含输入编码与发送排队。DiT + VAE Decode 包含两阶段间等待与跨卡传输；下行从 Pack 开始到浏览器完整收帧，包含打包、输出编码、发送排队和传输。等待为收帧至 Encode 及模块间空档；上屏为收帧至绘制提交，不代表物理屏幕扫描完成；上屏后播放按该块首帧到末帧绘制测量，不含块间空档。文件输入使用发送墙钟，不使用媒体时间。";

  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function nonNegativeFinite(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  }

  function validStartChunk(value) {
    return Number.isSafeInteger(value) && value > 0 && value <= MAX_START_CHUNK;
  }

  function parseStartChunk(value) {
    if (typeof value === "string") {
      if (!/^\d+$/.test(value.trim())) return 20;
      value = Number(value.trim());
    }
    return validStartChunk(value) ? value : 20;
  }

  // A chunk is delivered as 1/2 then 2/2. Older servers omit the marker and
  // send the whole chunk at once, which is treated as the first (only) part.
  function samplePart(timeline) {
    return timeline && timeline.part === 2 ? 2 : 1;
  }

  function normalizeMetadata(profile) {
    if (!isRecord(profile) || !isRecord(profile.timeline)) return null;
    const timeline = profile.timeline;
    if (!validStartChunk(timeline.sample_start_chunk) ||
        !Number.isSafeInteger(timeline.chunk_number) || timeline.chunk_number < 1 ||
        !Number.isSafeInteger(timeline.segment) || timeline.segment < 0 ||
        !Array.isArray(timeline.stages)) return null;
    return timeline;
  }

  const SEGMENT_STAGE_KEY = /^t_(encode|decode|pack)_seg\d+$/;
  const SPLIT_STAGE_ORDER = ["t_encode_seg", "t_concat", "t_decode_seg", "t_pack_seg"];
  function isExtensionStage(key) {
    return typeof key === "string" && (SEGMENT_STAGE_KEY.test(key) || key === "t_concat");
  }
  function validStageFields(stage) {
    return nonNegativeFinite(stage.start_wall_ms) && stage.start_wall_ms <= MAX_WALL_MS &&
      nonNegativeFinite(stage.end_wall_ms) && stage.end_wall_ms <= MAX_WALL_MS &&
      stage.end_wall_ms >= stage.start_wall_ms &&
      nonNegativeFinite(stage.duration_ms) && stage.duration_ms <= MAX_WALL_MS &&
      nonNegativeFinite(stage.uncertainty_ms) && stage.uncertainty_ms <= MAX_WALL_MS &&
      typeof stage.device === "string" && stage.device.length <= 32 &&
      (stage.device === "cpu" || /^cuda:\d+$/.test(stage.device)) &&
      (stage.clock === "cuda_event" || stage.clock === "host_monotonic");
  }
  function copyStage(stage) {
    return {
      key: stage.key,
      start_wall_ms: stage.start_wall_ms,
      end_wall_ms: stage.end_wall_ms,
      duration_ms: stage.duration_ms,
      device: stage.device,
      clock: stage.clock,
      uncertainty_ms: stage.uncertainty_ms
    };
  }

  function normalizeStages(stages) {
    if (!Array.isArray(stages)) return null;
    const byKey = new Map();
    for (const stage of stages) {
      if (!isRecord(stage)) return null;
      // Split-encoder extensions ride along with the four base stages; the
      // legacy contract still requires each base key exactly once.
      if (isExtensionStage(stage.key)) continue;
      if (!STAGES.some(item => item.key === stage.key) || byKey.has(stage.key) ||
          !validStageFields(stage)) return null;
      byKey.set(stage.key, copyStage(stage));
    }
    if (!STAGES.every(item => byKey.has(item.key))) return null;
    return STAGES.map(stage => byKey.get(stage.key));
  }

  function normalizeExtensionStages(stages) {
    if (!Array.isArray(stages)) return [];
    const result = [];
    for (const stage of stages) {
      if (!isRecord(stage) || !isExtensionStage(stage.key)) continue;
      if (!validStageFields(stage)) return [];
      result.push(copyStage(stage));
    }
    const group = key => key === "t_concat" ? SPLIT_STAGE_ORDER.indexOf("t_concat")
      : SPLIT_STAGE_ORDER.findIndex(prefix =>
        prefix !== "t_concat" && key.startsWith(prefix));
    const segment = key => {
      const match = /_seg(\d+)$/.exec(key);
      return match ? Number(match[1]) : 0;
    };
    return result.sort((a, b) => group(a.key) - group(b.key) ||
      segment(a.key) - segment(b.key));
  }

  function wallTime(value) {
    return nonNegativeFinite(value) && value <= MAX_WALL_MS;
  }

  function interval(key, start, end, device, clock, uncertainty) {
    if (!wallTime(start) || !wallTime(end) || end < start) return null;
    return { key, start_wall_ms: start, end_wall_ms: end, duration_ms: end - start,
      device, clock, uncertainty_ms: uncertainty };
  }

  function missingStage(key) {
    return { key, start_wall_ms: null, end_wall_ms: null, duration_ms: null,
      device: "", clock: "", uncertainty_ms: null, missing: true };
  }

  // Browser stamps share one clock, so their duration is exact even before the
  // ping offset is known; only the absolute position needs calibration. The
  // start and end stamps can come from different frames of the same half, so
  // each side carries its own synced flag and offset.
  function browserSpan(key, start, end, startSynced, startOffset, endSynced,
    endOffset, uncertainty) {
    if (!nonNegativeFinite(start) || !nonNegativeFinite(end) || end < start) return missingStage(key);
    const synced = startSynced && endSynced;
    return { key, start_wall_ms: startSynced ? start + startOffset : null,
      end_wall_ms: endSynced ? end + endOffset : null, duration_ms: end - start,
      device: "browser", clock: synced ? "browser_wall + ping_offset" : "browser_wall (未校时)",
      uncertainty_ms: synced ? uncertainty : null };
  }

  function browserStage(key, start, end, synced, offset, uncertainty) {
    return browserSpan(key, start, end, synced, offset, synced, offset, uncertainty);
  }

  function serverStage(key, start, end, device, clock, uncertainty) {
    return interval(key, start, end, device, clock, uncertainty) || missingStage(key);
  }

  // Split encoding/decoding disabled (or an old server): show the aggregate
  // stage on the first segment lane instead of dropping the sample.
  function fallbackStage(key, aggregate, label) {
    const stage = serverStage(key, aggregate.start_wall_ms, aggregate.end_wall_ms,
      aggregate.device, aggregate.clock, aggregate.uncertainty_ms);
    if (!stage.missing) stage.label = label;
    return stage;
  }

  // Adjacent server stages can live on different clocks (host perf vs CUDA
  // events). A handoff shorter than the calibration uncertainty can therefore
  // invert. Causal order still guarantees a non-negative gap, so clamp that
  // measurement noise to a zero-length segment instead of dropping the sample.
  function handoffStage(key, start, end, device, clock, uncertainty) {
    if (!wallTime(start) || !wallTime(end)) return missingStage(key);
    if (end < start) {
      const tolerance = (nonNegativeFinite(uncertainty) ? uncertainty : 0) + 0.001;
      if (start - end > tolerance) return missingStage(key);
      return interval(key, start, start, device, clock, uncertainty) || missingStage(key);
    }
    return interval(key, start, end, device, clock, uncertainty) || missingStage(key);
  }

  // Playback spans from this chunk's first presented frame to its last drawn
  // frame. It is a pure browser-clock span, so the duration stays exact even
  // before clock sync; only its absolute position needs calibration.
  function playbackStage(key, sample, synced, offset, uncertainty) {
    const start = sample && nonNegativeFinite(sample.playback_start_at_ms)
      ? sample.playback_start_at_ms : null;
    const end = sample && nonNegativeFinite(sample.playback_end_at_ms)
      ? sample.playback_end_at_ms : null;
    if (start === null || end === null || end <= start) {
      return { key, start_wall_ms: null, end_wall_ms: null,
        duration_ms: null, device: "browser", clock: "browser_wall",
        uncertainty_ms: null, missing: true, pending: true };
    }
    return browserStage(key, start, end, synced, offset, uncertainty);
  }

  function detailStages(chunk) {
    const [encode, dit, decode, pack] = chunk.stages;
    const sample = chunk.presentation;
    const serverRecv = sample && wallTime(sample.server_recv_ms) ? sample.server_recv_ms : null;
    const recvLast = sample && wallTime(sample.recv_last_wall_ms) ? sample.recv_last_wall_ms : null;
    const submit = wallTime(chunk.submit_wall_ms) ? chunk.submit_wall_ms : null;
    const packedAt = wallTime(chunk.packed_wall_ms) ? chunk.packed_wall_ms : pack.end_wall_ms;
    const splitAt = wallTime(chunk.split_wall_ms) ? chunk.split_wall_ms : submit;
    const fullAt = wallTime(chunk.full_wall_ms) ? chunk.full_wall_ms : null;
    const extensions = Array.isArray(chunk.segment_stages) ? chunk.segment_stages : [];
    const segmentsOf = prefix => extensions
      .filter(stage => stage.key.startsWith(prefix))
      .sort((a, b) => Number(a.key.slice(prefix.length)) -
        Number(b.key.slice(prefix.length)));
    const encodeSegs = segmentsOf("t_encode_seg");
    const decodeSegs = segmentsOf("t_decode_seg");
    const packSegs = segmentsOf("t_pack_seg");
    const seg1 = encodeSegs[0] || null;
    const seg2 = encodeSegs[1] || null;
    const concat = extensions.find(stage => stage.key === "t_concat") || null;
    const decSeg1 = decodeSegs[0] || null;
    const decSeg2 = decodeSegs[1] || null;
    const packSeg1 = packSegs[0] || null;
    const packSeg2 = packSegs[1] || null;
    const framesOf = part => {
      const frames = chunk.part_frames && Array.isArray(chunk.part_frames[part])
        ? chunk.part_frames[part] : null;
      if (!frames || !frames.length) return null;
      const ordered = frames.slice().sort((a, b) => {
        const left = Number.isSafeInteger(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER;
        const right = Number.isSafeInteger(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER;
        return left - right;
      });
      return { first: ordered[0], last: ordered[ordered.length - 1], ordered };
    };
    // The first half is complete once its last frame has been received; start
    // the server gather lane there so the frames' own capture/uplink spans are
    // not silently folded into server ingest.
    const firstHalf = framesOf(1);
    const gatheredFrom = recvLast !== null ? recvLast
      : firstHalf && wallTime(firstHalf.last.serverRecv) ? firstHalf.last.serverRecv
        : Number.isFinite(serverRecv) ? serverRecv : null;
    // The second half is complete once its own last frame lands, so its gather
    // lane measures the submit delay after that frame, not the wait that the
    // concurrent uplink lane already shows.
    const secondHalf = framesOf(2);
    const gatheredTailFrom = secondHalf && wallTime(secondHalf.last.serverRecv)
      ? secondHalf.last.serverRecv : splitAt;
    const byKey = new Map();
    const put = (stage) => { if (stage) byKey.set(stage.key, stage); };

    put(Number.isFinite(gatheredFrom) && Number.isFinite(splitAt)
      ? handoffStage("t_server_gather", gatheredFrom, splitAt, "server", "server_wall", 0)
      : missingStage("t_server_gather"));
    put(Number.isFinite(gatheredTailFrom) && Number.isFinite(fullAt)
      ? handoffStage("t_server_gather_tail", gatheredTailFrom, fullAt, "server",
        "server_wall", 0)
      : missingStage("t_server_gather_tail"));
    const serverEncodeStart = seg1 ? seg1.start_wall_ms : encode.start_wall_ms;
    put(Number.isFinite(submit)
      ? handoffStage("t_encode_queue", submit, serverEncodeStart, "server",
        "server_wall → " + (seg1 ? seg1.clock : encode.clock),
        seg1 ? seg1.uncertainty_ms : encode.uncertainty_ms)
      : missingStage("t_encode_queue"));
    if (seg1) {
      put(serverStage("t_encode_seg1", seg1.start_wall_ms, seg1.end_wall_ms,
        seg1.device, seg1.clock, seg1.uncertainty_ms));
    } else {
      put(fallbackStage("t_encode_seg1", encode, "VAE Encode（未分段）"));
    }
    put(seg2
      ? serverStage("t_encode_seg2", seg2.start_wall_ms, seg2.end_wall_ms,
        seg2.device, seg2.clock, seg2.uncertainty_ms)
      : missingStage("t_encode_seg2"));
    put(concat
      ? serverStage("t_encode_concat", concat.start_wall_ms, concat.end_wall_ms,
        concat.device, concat.clock, concat.uncertainty_ms)
      : missingStage("t_encode_concat"));
    const encodeEnd = concat ? concat.end_wall_ms
      : seg2 ? seg2.end_wall_ms : encode.end_wall_ms;
    put(handoffStage("t_encode_to_dit", encodeEnd, dit.start_wall_ms,
      encode.device + " → " + dit.device, encode.clock + " → " + dit.clock,
      encode.uncertainty_ms + dit.uncertainty_ms));
    put(serverStage("t_dit", dit.start_wall_ms, dit.end_wall_ms,
      dit.device, dit.clock, dit.uncertainty_ms));
    put(handoffStage("t_dit_to_decode", dit.end_wall_ms, decode.start_wall_ms,
      dit.device + " → " + decode.device, dit.clock + " → " + decode.clock,
      dit.uncertainty_ms + decode.uncertainty_ms));
    put(decSeg1
      ? serverStage("t_decode_seg1", decSeg1.start_wall_ms, decSeg1.end_wall_ms,
        decSeg1.device, decSeg1.clock, decSeg1.uncertainty_ms)
      : fallbackStage("t_decode_seg1", decode, "VAE Decode（未分段）"));
    put(decSeg2
      ? serverStage("t_decode_seg2", decSeg2.start_wall_ms, decSeg2.end_wall_ms,
        decSeg2.device, decSeg2.clock, decSeg2.uncertainty_ms)
      : missingStage("t_decode_seg2"));
    // With split decoding the first pack segment overlaps the second decode
    // segment, so measure the handoff to the first pack segment admitted after
    // decode actually finished; otherwise the bar would invert.
    const decodeEnd = decSeg2 ? decSeg2.end_wall_ms
      : decSeg1 ? decSeg1.end_wall_ms : decode.end_wall_ms;
    const packAfterDecode = packSegs.find(stage =>
      nonNegativeFinite(stage.start_wall_ms) && stage.start_wall_ms >= decodeEnd);
    const packStart = packAfterDecode ? packAfterDecode.start_wall_ms
      : packSegs.length ? packSegs[packSegs.length - 1].start_wall_ms
        : pack.start_wall_ms;
    // With split decoding pack and decode segments use different clocks. The
    // last pack segment is admitted only after its decode segment finishes, so a
    // sub-millisecond inversion is calibration noise; clamp it to zero instead
    // of dropping the handoff sample. Larger inversions still mean unknown.
    const splitHandoff = Boolean(decSeg2 && packSeg2);
    const inverted = nonNegativeFinite(decodeEnd) && wallTime(packStart) &&
      packStart < decodeEnd && decodeEnd - packStart <= 1.0;
    const handoffEnd = splitHandoff && inverted ? decodeEnd : packStart;
    put(handoffStage("t_decode_to_pack", decodeEnd, handoffEnd,
      decode.device + " → " + pack.device, decode.clock + " → " + pack.clock,
      decode.uncertainty_ms + pack.uncertainty_ms));
    put(packSeg1
      ? serverStage("t_pack_seg1", packSeg1.start_wall_ms, packSeg1.end_wall_ms,
        packSeg1.device, packSeg1.clock, packSeg1.uncertainty_ms)
      : fallbackStage("t_pack_seg1", pack, "Pack（未分段）"));
    put(packSeg2
      ? serverStage("t_pack_seg2", packSeg2.start_wall_ms, packSeg2.end_wall_ms,
        packSeg2.device, packSeg2.clock, packSeg2.uncertainty_ms)
      : missingStage("t_pack_seg2"));
    // Each half of a split chunk is sent as soon as it is packed and drawn as
    // soon as it arrives, so the browser legs keep one sample per send.
    const partSamples = {
      1: chunk.parts && chunk.parts[1] ? chunk.parts[1] : null,
      2: chunk.parts && chunk.parts[2] ? chunk.parts[2] : null
    };
    const packEndFor = part => part === 1
      ? (packSeg1 ? packSeg1.end_wall_ms : packedAt)
      : (packSeg2 ? packSeg2.end_wall_ms : null);
    const packUncertaintyFor = part => part === 1
      ? (packSeg1 ? packSeg1.uncertainty_ms : pack.uncertainty_ms)
      : (packSeg2 ? packSeg2.uncertainty_ms : null);
    const putPart = (part, kind, stage) => {
      put(stage || missingStage(kind + (part === 1 ? "_seg1" : "_seg2")));
    };
    for (const part of [1, 2]) {
      const partSample = partSamples[part];
      const suffix = part === 1 ? "_seg1" : "_seg2";
      const partSynced = Boolean(partSample) && Number.isFinite(partSample.offset_ms);
      const partOffset = partSynced ? partSample.offset_ms : 0;
      const partUncertainty = partSample && Number.isFinite(partSample.uncertainty_ms)
        ? partSample.uncertainty_ms : 0;
      // Half-chunk lanes span from the first source frame entering the stage to
      // the last source frame leaving it. Fall back to the locked presentation
      // sample when no per-frame records exist (older page / old server).
      const frames = framesOf(part);
      const firstFrame = frames ? frames.first : null;
      const lastFrame = frames ? frames.last : null;
      const pick = (frame, field, snake) => frame
        ? (nonNegativeFinite(frame[field]) ? frame[field] : null)
        : partSample && nonNegativeFinite(partSample[snake]) ? partSample[snake] : null;
      const firstValue = (field, snake) => pick(firstFrame, field, snake);
      const lastValue = (field, snake) => pick(lastFrame, field, snake);
      const firstOffset = firstFrame
        ? (Number.isFinite(firstFrame.offset) ? firstFrame.offset : null)
        : partSample && Number.isFinite(partSample.offset_ms) ? partSample.offset_ms : null;
      const lastOffset = lastFrame
        ? (Number.isFinite(lastFrame.offset) ? lastFrame.offset : null)
        : firstOffset;
      const span = (key, start, end) => browserSpan(key, start, end,
        firstOffset !== null, firstOffset, lastOffset !== null, lastOffset,
        partUncertainty);
      // Encode, send queue and uplink measure the half's last frame only: the
      // inter-frame waits are already visible in capture → encode and uplink,
      // so spanning the whole half would double count the frame interval.
      const spanLast = (key, start, end) => browserSpan(key, start, end,
        lastOffset !== null, lastOffset, lastOffset !== null, lastOffset,
        partUncertainty);
      // Playout ends at the half's first drawn frame so it hands off exactly to
      // the playback lane, which starts at that same first drawn frame.
      const spanFirst = (key, start, end) => browserSpan(key, start, end,
        firstOffset !== null, firstOffset, firstOffset !== null, firstOffset,
        partUncertainty);
      const lastEncodeStart = lastValue("encodeStart", "encode_started_at_ms");
      const lastEncodeDone = lastValue("encodeDone", "encode_done_at_ms");
      const lastSent = lastValue("sent", "sent_at_ms");
      const lastServerRecv = lastValue("serverRecv", "server_recv_ms");
      putPart(part, "t_capture", span("t_capture" + suffix,
        firstValue("captured", "captured_at_ms"), lastEncodeStart));
      putPart(part, "t_encode_browser", spanLast("t_encode_browser" + suffix,
        lastEncodeStart, lastEncodeDone));
      putPart(part, "t_send_queue", spanLast("t_send_queue" + suffix,
        lastEncodeDone, lastSent));
      putPart(part, "t_uplink", lastOffset !== null && nonNegativeFinite(lastSent) &&
        wallTime(lastServerRecv)
        ? interval("t_uplink" + suffix, lastSent + lastOffset, lastServerRecv,
          "browser → server", "browser_wall + ping_offset → server_wall",
          partUncertainty) || missingStage("t_uplink" + suffix)
        : missingStage("t_uplink" + suffix));
      const downlinkStart = packEndFor(part);
      const downlinkUncertainty = packUncertaintyFor(part);
      const lastReceived = lastValue("received", "received_at_ms");
      putPart(part, "t_downlink", lastOffset !== null && wallTime(downlinkStart) &&
        nonNegativeFinite(lastReceived)
        ? interval("t_downlink" + suffix, downlinkStart,
          lastReceived + lastOffset, "server → browser",
          "server_wall → browser_wall + ping_offset",
          (nonNegativeFinite(downlinkUncertainty) ? downlinkUncertainty : 0) +
            partUncertainty) || missingStage("t_downlink" + suffix)
        : missingStage("t_downlink" + suffix));
      const firstReceived = firstValue("received", "received_at_ms");
      const firstDecoded = firstValue("decoded", "decoded_at_ms");
      putPart(part, "t_browser_decode", span("t_browser_decode" + suffix,
        firstReceived, lastValue("decoded", "decoded_at_ms")));
      const playoutFrom = firstDecoded !== null ? firstDecoded : firstReceived;
      const playout = spanFirst("t_playout" + suffix, playoutFrom,
        firstValue("shown", "shown_at_ms"));
      if (firstDecoded === null && firstReceived !== null && !playout.missing) {
        playout.label = "收帧 → 上屏";
      }
      putPart(part, "t_playout", playout);
      let playbackSample = partSample;
      if (part === 1 && partSample && partSamples[2]) {
        const next = partSamples[2];
        const start = partSample.playback_start_at_ms;
        const end = nonNegativeFinite(partSample.playback_end_at_ms)
          ? partSample.playback_end_at_ms : start;
        const nextStart = next.playback_start_at_ms;
        if (nonNegativeFinite(start) && nonNegativeFinite(nextStart) && nextStart > end) {
          // Keep the two halves contiguous on the calibrated browser clock:
          // extend 1/2 to the first drawn frame of 2/2 instead of leaving the
          // half-chunk handoff as an empty gap.
          const target = Number.isFinite(next.offset_ms) && Number.isFinite(partSample.offset_ms)
            ? nextStart + next.offset_ms - partSample.offset_ms
            : nextStart;
          if (target > end) playbackSample = { ...partSample, playback_end_at_ms: target };
        }
      }
      // The 2/2 lane ends when its last frame finishes playing, not when that
      // frame was submitted: hold the lane for one frame interval, estimated
      // from the half's own drawn frames so a slow final handoff does not
      // stretch it.
      if (part === 2 && playbackSample &&
          nonNegativeFinite(playbackSample.playback_end_at_ms) && frames) {
        const shown = Array.from(new Set(frames.ordered
          .map(frame => frame.shown).filter(nonNegativeFinite))).sort((a, b) => a - b);
        const gaps = shown.slice(1).map((time, index) => time - shown[index])
          .filter(gap => gap > 0).sort((a, b) => a - b);
        const hold = gaps.length ? gaps[Math.floor((gaps.length - 1) / 2)] : 0;
        if (hold > 0) {
          playbackSample = { ...playbackSample,
            playback_end_at_ms: playbackSample.playback_end_at_ms + hold };
        }
      }
      put(playbackSample
        ? playbackStage("t_playback" + suffix, playbackSample, partSynced, partOffset, partUncertainty)
        : missingStage("t_playback" + suffix));
    }
    return DETAIL_STAGES.map(definition => byKey.get(definition.key) || missingStage(definition.key));
  }

  function displayStages(chunk, detail = false) {
    if (detail) return detailStages(chunk);
    const [encode, dit, decode, pack] = chunk.stages;
    const merged = interval("t_dit_decode", Math.min(dit.start_wall_ms, decode.start_wall_ms),
      Math.max(dit.end_wall_ms, decode.end_wall_ms), dit.device + " → " + decode.device,
      dit.clock + " → " + decode.clock, dit.uncertainty_ms + decode.uncertainty_ms);
    const result = [{ ...encode }, merged];
    const sample = chunk.presentation;
    if (!sample) return result;
    const synced = Number.isFinite(sample.offset_ms);
    const capture = synced ? sample.captured_at_ms + sample.offset_ms : null;
    const received = synced ? sample.received_at_ms + sample.offset_ms : null;
    const shown = synced ? sample.shown_at_ms + sample.offset_ms : null;
    const uplink = interval("t_uplink", capture, sample.server_recv_ms,
      "browser → server", "browser_wall + ping_offset", sample.uncertainty_ms);
    const downlink = interval("t_downlink", pack.start_wall_ms, received,
      "server → browser", "host_monotonic → browser_wall + ping_offset",
      synced ? pack.uncertainty_ms + sample.uncertainty_ms : null);
    const playout = { key: "t_playout", start_wall_ms: received, end_wall_ms: shown,
      duration_ms: sample.shown_at_ms - sample.received_at_ms, device: "browser",
      clock: synced ? "browser_wall + ping_offset" : "browser_wall (未校时)",
      uncertainty_ms: synced ? sample.uncertainty_ms : null };
    const waits = [
      interval("t_wait", sample.server_recv_ms, encode.start_wall_ms,
        "server", "server_wall → " + encode.clock, encode.uncertainty_ms),
      interval("t_wait", encode.end_wall_ms, merged.start_wall_ms,
        encode.device + " → " + dit.device, encode.clock + " → " + dit.clock,
        encode.uncertainty_ms + dit.uncertainty_ms),
      interval("t_wait", merged.end_wall_ms, pack.start_wall_ms,
        decode.device + " → cpu", decode.clock + " → host_monotonic",
        decode.uncertainty_ms + pack.uncertainty_ms)
    ].filter(stage => stage && stage.duration_ms > 0);
    if (wallTime(sample.server_recv_ms) && sample.server_recv_ms <= encode.start_wall_ms) {
      result.push({ key: "t_wait", start_wall_ms: waits.length ? waits[0].start_wall_ms : encode.start_wall_ms,
        end_wall_ms: waits.length ? waits[waits.length - 1].end_wall_ms : encode.start_wall_ms,
        duration_ms: waits.reduce((sum, stage) => sum + stage.duration_ms, 0),
        device: "server", clock: "server_wall / stage clocks",
        uncertainty_ms: waits.reduce((sum, stage) => sum + stage.uncertainty_ms, 0), intervals: waits });
    }
    if (uplink) result.push(uplink);
    if (downlink) result.push(downlink);
    result.push(playout);
    result.push(playbackStage("t_playback", sample, synced, sample.offset_ms, sample.uncertainty_ms));
    return DISPLAY_STAGES.flatMap(definition => result.filter(stage => stage.key === definition.key));
  }

  function summarize(chunks, detail = false) {
    const definitions = detail ? STATISTICS_DETAIL : STATISTICS;
    return definitions.map(stage => {
      const values = chunks.flatMap(chunk => {
        if (stage.key === "t_total") {
          return chunk.presentation ? [chunk.presentation.shown_at_ms - chunk.presentation.captured_at_ms] : [];
        }
        return chunk.display_stages
          .filter(item => item.key === stage.key)
          .map(item => item.duration_ms);
      }).filter(nonNegativeFinite);
      const total = values.reduce((sum, value) => sum + value, 0);
      const sorted = [...values].sort((a, b) => a - b);
      const median = sorted.length >= 2
        ? (sorted.length % 2
          ? sorted[(sorted.length - 1) / 2]
          : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
        : null;
      const p95 = sorted.length >= 3
        ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
        : null;
      return { key: stage.key, count: values.length, total_ms: total,
        mean_ms: values.length ? total / values.length : null,
        median_ms: median, p95_ms: p95 };
    });
  }

  // Browser legs degrade field by field: an out-of-order stamp only invalidates
  // the lane that depends on it, never the whole capture-to-present sample.
  function presentableSample(sample) {
    if (sample.detail !== true) return { ...sample };
    const sampleOut = { ...sample, detail: true,
      encode_started_at_ms: nonNegativeFinite(sample.encode_started_at_ms) ? sample.encode_started_at_ms : null,
      encode_done_at_ms: nonNegativeFinite(sample.encode_done_at_ms) ? sample.encode_done_at_ms : null,
      sent_at_ms: nonNegativeFinite(sample.sent_at_ms) ? sample.sent_at_ms : null,
      decoded_at_ms: nonNegativeFinite(sample.decoded_at_ms) ? sample.decoded_at_ms : null,
      recv_last_wall_ms: wallTime(sample.recv_last_wall_ms) ? sample.recv_last_wall_ms : null };
    const t = sampleOut;
    if (t.encode_started_at_ms !== null && t.encode_started_at_ms < t.captured_at_ms) {
      t.encode_started_at_ms = null;
    }
    if (t.encode_done_at_ms !== null &&
        (t.encode_started_at_ms === null || t.encode_done_at_ms < t.encode_started_at_ms)) {
      t.encode_done_at_ms = null;
    }
    if (t.sent_at_ms !== null &&
        ((t.encode_started_at_ms !== null && t.sent_at_ms < t.encode_started_at_ms) ||
         (t.encode_done_at_ms !== null && t.sent_at_ms < t.encode_done_at_ms) ||
         t.sent_at_ms < t.captured_at_ms)) t.sent_at_ms = null;
    if (t.decoded_at_ms !== null &&
        (t.decoded_at_ms < t.received_at_ms || t.decoded_at_ms > t.shown_at_ms)) {
      t.decoded_at_ms = null;
    }
    return sampleOut;
  }

  function createStore(initialStartChunk) {
    let startChunk = parseStartChunk(initialStartChunk);
    let segment = null;
    const chunks = new Map();
    // Split chunks are sent as two halves: the first half is drawn before the
    // chunk's complete timeline exists. Keep its first drawn frame here so the
    // chunk still anchors on the frame the viewer actually saw first.
    const pendingPresentations = new Map();
    // Per-half source-frame stamps. Half-chunk lanes span from the first frame
    // entering a stage to the last frame leaving it, so the first drawn sample
    // alone cannot describe them. Keyed by "chunk:part", then by frame id.
    const partFrames = new Map();
    const pendingKey = (chunk, part) => chunk + ":" + part;
    const frameId = (sample, size) => Number.isSafeInteger(sample.source_seq)
      ? "s:" + sample.source_seq
      : wallTime(sample.captured_at_ms) ? "c:" + sample.captured_at_ms : "i:" + size;
    const frameFields = sample => ({
      seq: Number.isSafeInteger(sample.source_seq) ? sample.source_seq : null,
      captured: wallTime(sample.captured_at_ms) ? sample.captured_at_ms : null,
      encodeStart: nonNegativeFinite(sample.encode_started_at_ms)
        ? sample.encode_started_at_ms : null,
      encodeDone: nonNegativeFinite(sample.encode_done_at_ms) ? sample.encode_done_at_ms : null,
      sent: nonNegativeFinite(sample.sent_at_ms) ? sample.sent_at_ms : null,
      serverRecv: wallTime(sample.server_recv_ms) ? sample.server_recv_ms : null,
      received: wallTime(sample.received_at_ms) ? sample.received_at_ms : null,
      decoded: wallTime(sample.decoded_at_ms) ? sample.decoded_at_ms : null,
      shown: wallTime(sample.shown_at_ms) ? sample.shown_at_ms : null,
      offset: Number.isFinite(sample.offset_ms) ? sample.offset_ms : null,
      uncertainty: Number.isFinite(sample.uncertainty_ms) ? sample.uncertainty_ms : null
    });
    const mergeFrame = (target, fields) => {
      for (const [field, value] of Object.entries(fields)) {
        if (value !== null) target[field] = value;
      }
    };
    const recordFrame = (profile, sample) => {
      const timeline = normalizeMetadata(profile);
      if (!timeline || !isRecord(sample) || timeline.sample_start_chunk !== startChunk ||
          (segment !== null && timeline.segment !== segment)) return false;
      const chunk = timeline.chunk_number;
      if (chunk < startChunk || chunk > startChunk + 2) return false;
      const key = pendingKey(chunk, samplePart(timeline));
      let frames = partFrames.get(key);
      if (!frames) {
        frames = new Map();
        partFrames.set(key, frames);
      }
      const fields = frameFields(presentableSample(sample));
      const id = frameId(sample, frames.size);
      const frame = frames.get(id) || { ...fields };
      mergeFrame(frame, fields);
      frames.set(id, frame);
      return true;
    };
    const markPlaybackEnd = (sample, shownAt) => {
      const start = sample.playback_start_at_ms;
      if (!nonNegativeFinite(start) || shownAt <= start) return false;
      const previous = sample.playback_end_at_ms;
      if (nonNegativeFinite(previous) && shownAt <= previous) return false;
      sample.playback_end_at_ms = shownAt;
      return true;
    };
    const validPresentationSample = sample =>
      isRecord(sample) && wallTime(sample.captured_at_ms) &&
      wallTime(sample.received_at_ms) && wallTime(sample.shown_at_ms) &&
      sample.received_at_ms >= sample.captured_at_ms &&
      sample.shown_at_ms >= sample.received_at_ms &&
      sample.shown_at_ms - sample.captured_at_ms < 60000 &&
      (sample.offset_ms === null || (typeof sample.offset_ms === "number" &&
        Number.isFinite(sample.offset_ms) && Math.abs(sample.offset_ms) <= MAX_WALL_MS)) &&
      (sample.uncertainty_ms === null || nonNegativeFinite(sample.uncertainty_ms));
    return {
      get startChunk() { return startChunk; },
      reset(nextStartChunk = startChunk) {
        startChunk = parseStartChunk(nextStartChunk);
        segment = null;
        chunks.clear();
        pendingPresentations.clear();
        partFrames.clear();
      },
      recordFrame(profile, sample) {
        return recordFrame(profile, sample);
      },
      ingest(profile) {
        const timeline = normalizeMetadata(profile);
        if (!timeline || timeline.sample_start_chunk !== startChunk ||
            timeline.partial === true ||
            (segment !== null && timeline.segment < segment)) return false;
        const stages = normalizeStages(timeline.stages);
        if (!stages) return false;
        let changed = false;
        if (segment !== timeline.segment) {
          const switched = segment !== null;
          segment = timeline.segment;
          chunks.clear();
          // Keep the sample stashed before the first ingest of a segment; it
          // belongs to the chunk whose complete timeline is arriving now.
          if (switched) {
            pendingPresentations.clear();
            partFrames.clear();
          }
          changed = true;
        }
        const chunk = timeline.chunk_number;
        if (chunk < startChunk || chunk > startChunk + 2 || chunks.has(chunk)) return changed;
        const record = {
          sample_start_chunk: startChunk,
          chunk_number: chunk,
          segment,
          stages,
          segment_stages: normalizeExtensionStages(timeline.stages),
          submit_wall_ms: wallTime(timeline.submit_wall_ms) ? timeline.submit_wall_ms : null,
          split_wall_ms: wallTime(timeline.split_wall_ms) ? timeline.split_wall_ms : null,
          full_wall_ms: wallTime(timeline.full_wall_ms) ? timeline.full_wall_ms : null,
          packed_wall_ms: wallTime(timeline.packed_wall_ms) ? timeline.packed_wall_ms : null,
          presentation: null,
          parts: {}
        };
        let chunkPlaybackEnd = null;
        for (const part of [1, 2]) {
          const pending = pendingPresentations.get(pendingKey(chunk, part));
          if (!pending) continue;
          pendingPresentations.delete(pendingKey(chunk, part));
          const stored = { ...pending,
            playback_start_at_ms: nonNegativeFinite(pending.playback_start_at_ms)
              ? pending.playback_start_at_ms : pending.shown_at_ms,
            playback_end_at_ms: nonNegativeFinite(pending.playback_end_at_ms)
              ? pending.playback_end_at_ms : null };
          record.parts[part] = stored;
          if (nonNegativeFinite(stored.playback_end_at_ms)) {
            chunkPlaybackEnd = chunkPlaybackEnd === null ? stored.playback_end_at_ms
              : Math.max(chunkPlaybackEnd, stored.playback_end_at_ms);
          }
        }
        if (record.parts[1]) record.presentation = { ...record.parts[1] };
        if (record.presentation && nonNegativeFinite(chunkPlaybackEnd)) {
          record.presentation.playback_end_at_ms = chunkPlaybackEnd;
        }
        chunks.set(chunk, record);
        return true;
      },
      present(profile, sample) {
        const timeline = normalizeMetadata(profile);
        if (!timeline || timeline.sample_start_chunk !== startChunk || !isRecord(sample)) return false;
        const chunkNumber = timeline.chunk_number;
        const part = samplePart(timeline);
        const chunk = chunks.get(chunkNumber);
        if (!chunk) {
          if ((segment !== null && timeline.segment !== segment) ||
              chunkNumber < startChunk || chunkNumber > startChunk + 2 ||
              !validPresentationSample(sample)) return false;
          const key = pendingKey(chunkNumber, part);
          if (!pendingPresentations.has(key)) {
            const stored = presentableSample(sample);
            stored.playback_start_at_ms = sample.shown_at_ms;
            stored.playback_end_at_ms = null;
            pendingPresentations.set(key, stored);
          }
          return false;
        }
        if (timeline.segment !== segment || chunk.parts[part] ||
            !validPresentationSample(sample)) return false;
        const stored = presentableSample(sample);
        stored.playback_start_at_ms = sample.shown_at_ms;
        stored.playback_end_at_ms = null;
        chunk.parts[part] = stored;
        // The chunk-level sample anchors the first drawn frame (total latency)
        // and spans the whole chunk; the per-half lanes read chunk.parts.
        if (!chunk.presentation) chunk.presentation = { ...stored };
        return true;
      },
      // Every drawn output frame calls this after the first one locked the
      // sample, extending that half's playback span to its last drawn frame.
      markDraw(profile, shownAt) {
        const timeline = normalizeMetadata(profile);
        // The first half is drawn before its complete timeline is ingested, so
        // segment is still null; allow those frames to extend the pending
        // sample instead of waiting for a later draw that never comes.
        if (!timeline || timeline.sample_start_chunk !== startChunk ||
            (segment !== null && timeline.segment !== segment) ||
            !wallTime(shownAt)) return false;
        const drawnFrames = partFrames.get(
          pendingKey(timeline.chunk_number, samplePart(timeline)));
        if (drawnFrames) {
          let lastFrame = null;
          for (const frame of drawnFrames.values()) lastFrame = frame;
          if (lastFrame && (!nonNegativeFinite(lastFrame.shown) || shownAt > lastFrame.shown)) {
            lastFrame.shown = shownAt;
          }
        }
        const chunk = chunks.get(timeline.chunk_number);
        if (!chunk) {
          const pending = pendingPresentations.get(
            pendingKey(timeline.chunk_number, samplePart(timeline)));
          return pending ? markPlaybackEnd(pending, shownAt) : false;
        }
        const part = samplePart(timeline);
        const sample = chunk.parts[part];
        if (!sample) return false;
        if (!chunk.presentation) {
          if (!markPlaybackEnd(sample, shownAt)) return false;
          chunk.presentation = { ...sample };
          return true;
        }
        if (part === 1) {
          if (!markPlaybackEnd(sample, shownAt)) return false;
          chunk.presentation.playback_end_at_ms = sample.playback_end_at_ms;
          return true;
        }
        const changed = markPlaybackEnd(sample, shownAt);
        const previous = chunk.presentation.playback_end_at_ms;
        if (!nonNegativeFinite(previous) || shownAt > previous) {
          chunk.presentation.playback_end_at_ms = shownAt;
          return true;
        }
        return changed;
      },
      snapshot() {
        const detail = Array.from(chunks.values()).some(
          chunk => chunk.presentation && chunk.presentation.detail === true);
        const lanes = detail ? DETAIL_STAGES : DISPLAY_STAGES;
        const completeStage = detail
          ? stage => nonNegativeFinite(stage.duration_ms)
          : stage => wallTime(stage.start_wall_ms) && wallTime(stage.end_wall_ms);
        const partFramesFor = number => {
          const result = {};
          for (const part of [1, 2]) {
            const frames = partFrames.get(pendingKey(number, part));
            if (frames) result[part] = Array.from(frames.values()).map(frame => ({ ...frame }));
          }
          return result;
        };
        const records = Array.from(chunks.values()).sort((a, b) => a.chunk_number - b.chunk_number)
          .map(chunk => {
            const partFrames = partFramesFor(chunk.chunk_number);
            const decorated = { ...chunk, part_frames: partFrames };
            return { ...decorated, stages: chunk.stages.map(stage => ({ ...stage })),
              presentation: chunk.presentation ? { ...chunk.presentation } : null,
              parts: Object.fromEntries(Object.entries(chunk.parts)
                .map(([part, sample]) => [part, { ...sample }])),
              display_stages: displayStages(decorated, detail) };
          });
        const presented = records.filter(chunk => chunk.presentation).length;
        const optionalKeys = new Set(lanes.filter(lane => lane.optional).map(lane => lane.key));
        const complete = records.filter(chunk => chunk.presentation &&
          chunk.display_stages.length === lanes.length &&
          chunk.display_stages.every(stage => optionalKeys.has(stage.key) ||
            completeStage(stage))).length;
        return {
          sample_start_chunk: startChunk,
          segment,
          mode: detail ? "detail" : "legacy",
          lanes,
          count: records.length,
          presented_count: presented,
          complete_count: complete,
          status: complete === 3 ? "complete" : records.length ? "partial" : "waiting",
          chunks: records,
          statistics: summarize(records, detail)
        };
      }
    };
  }

  function formatUTC(epochMs, full = false) {
    if (!nonNegativeFinite(epochMs) || epochMs > MAX_WALL_MS) return "—";
    const iso = new Date(epochMs).toISOString();
    return full ? iso : iso.slice(iso.indexOf("T") + 1, -1);
  }

  function formatMs(value) {
    return nonNegativeFinite(value) ? value.toFixed(3) + " ms" : "—";
  }

  function formatRelativeMs(value) {
    if (!nonNegativeFinite(value)) return "—";
    return "+" + (value >= 100 ? Math.round(value) : Math.round(value * 10) / 10) + " ms";
  }

  function formatCompactMs(value) {
    if (!nonNegativeFinite(value)) return "—";
    if (value >= 100) return Math.round(value) + " ms";
    if (value >= 10) return (Math.round(value * 10) / 10) + " ms";
    return (Math.round(value * 100) / 100) + " ms";
  }

  function chunkTotalMs(chunk) {
    const sample = chunk.presentation;
    if (!sample || !nonNegativeFinite(sample.captured_at_ms) ||
        !nonNegativeFinite(sample.shown_at_ms)) return null;
    const total = sample.shown_at_ms - sample.captured_at_ms;
    return total >= 0 ? total : null;
  }

  // Relative axis: 0 ms is the earliest visible stage start, shared by all
  // three chunk rows so their offsets stay comparable.
  function buildAxis(chunks) {
    const stages = chunks.flatMap(chunk => chunk.display_stages || chunk.stages)
      .filter(stage => wallTime(stage.start_wall_ms) && wallTime(stage.end_wall_ms));
    if (!stages.length) return null;
    const first = Math.min(...stages.map(stage => stage.start_wall_ms));
    const last = Math.max(...stages.map(stage => stage.end_wall_ms));
    const start = first === last ? Math.max(0, first - 1) : first;
    const end = first === last ? Math.min(MAX_WALL_MS, last + 1) : last;
    const ticks = Array.from({ length: 5 }, (_, index) => {
      const offsetMs = (end - start) * index / 4;
      return { offset_ms: offsetMs, epoch_ms: start + offsetMs, label: formatRelativeMs(offsetMs) };
    });
    return { start_wall_ms: start, end_wall_ms: end, origin_wall_ms: start,
      relative_end_ms: end - start, ticks };
  }

  function stageDescription(chunk, stage, axis) {
    const relative = axis && wallTime(stage.start_wall_ms) && wallTime(stage.end_wall_ms)
      ? "相对 " + formatRelativeMs(stage.start_wall_ms - axis.origin_wall_ms) +
        " → " + formatRelativeMs(stage.end_wall_ms - axis.origin_wall_ms) + " · "
      : "";
    return "Chunk " + chunk.chunk_number + " · segment " + chunk.segment + " · " + stage.key +
      "\n" + relative + "开始 UTC " + formatUTC(stage.start_wall_ms, true) + " · epochms " + stage.start_wall_ms +
      "\n结束 UTC " + formatUTC(stage.end_wall_ms, true) + " · epochms " + stage.end_wall_ms +
      "\n耗时 " + formatMs(stage.duration_ms) + " · device " + stage.device +
      " · clock " + stage.clock + " · 误差 ±" + formatMs(stage.uncertainty_ms);
  }

  function statusText(snapshot) {
    const prefix = "服务端采集 " + snapshot.count + "/3 · chunk " + snapshot.sample_start_chunk +
      "–" + (snapshot.sample_start_chunk + 2) +
      (snapshot.segment === null ? "" : " · segment " + snapshot.segment) +
      " · 首显 " + snapshot.presented_count + "/3 · 全流程 " + snapshot.complete_count + "/3";
    if (snapshot.status === "complete") return prefix + " · complete";
    if (snapshot.status === "partial") return prefix + " · partial（等待首显或有效校时数据）";
    return prefix + " · 等待有效 profile.timeline；旧服务器无 timeline 时持续等待";
  }

  function stageNoteText(snapshot) {
    return snapshot.mode === "detail" ? DETAIL_NOTE : LEGACY_NOTE;
  }

  function partialNoteText(snapshot) {
    return snapshot.count < 3 ?
      "短片或当前 segment 不足三块时保持 partial / 等待，不补齐、不混入其他 segment。无效或缺少四模块的记录不计入采集。" :
      snapshot.status === "complete" ?
        "三块全流程采集完成；每块统计首个实际绘制的输出帧，播放时间延伸到该块最后一帧绘制。" :
        snapshot.mode === "detail"
          ? "服务端三块已采集，仍等待首显、有效校时、后续播放帧或缺失阶段数据；缺失阶段不按零耗时计算。"
          : "服务端三块已采集，仍等待首显、有效校时或后续播放帧；缺失上行/下行不按零耗时计算。";
  }

  // Same values the panel renders (relative axis, lane bars, statistics and the
  // expanded detail table), shaped as plain JSON for console debug output.
  function describeTimeline(snapshot) {
    const axis = buildAxis(snapshot.chunks);
    const detail = snapshot.mode === "detail";
    const definitions = detail ? STATISTICS_DETAIL : STATISTICS;
    const allStages = detail ? DETAIL_STAGES : DISPLAY_STAGES;
    const labelOf = key => {
      const stage = allStages.find(item => item.key === key) || definitions.find(item => item.key === key);
      return stage ? stage.label : key;
    };
    const relative = value => axis && wallTime(value)
      ? Math.max(0, value - axis.origin_wall_ms) : null;
    const byNumber = new Map(snapshot.chunks.map(chunk => [chunk.chunk_number, chunk]));
    const chunks = [];
    for (let number = snapshot.sample_start_chunk; number <= snapshot.sample_start_chunk + 2; number++) {
      const chunk = byNumber.get(number) || null;
      if (!chunk) {
        chunks.push({ chunk_number: number, segment: null, present: false, total_ms: null, lanes: [] });
        continue;
      }
      const lanes = snapshot.lanes.map(definition => {
        const stage = chunk.display_stages.find(item => item.key === definition.key);
        if (!stage) {
          return { key: definition.key, label: definition.label, state: "missing",
            note: "等待首显 / 有效校时", start_rel_ms: null, end_rel_ms: null,
            duration_ms: null, intervals: [] };
        }
        const label = stage.label || definition.label;
        if (!wallTime(stage.start_wall_ms) || !wallTime(stage.end_wall_ms)) {
          return { key: definition.key, label,
            state: stage.pending ? "pending" : stage.missing ? "missing" : "waiting",
            note: stage.pending ? "等待后续帧 / 未校时" : stage.missing ? "未知" : "等待首显 / 有效校时",
            start_rel_ms: null, end_rel_ms: null, duration_ms: null, intervals: [] };
        }
        const intervals = (stage.intervals || [stage]).map((item, index) => ({
          index: index + 1,
          start_rel_ms: relative(item.start_wall_ms),
          end_rel_ms: relative(item.end_wall_ms),
          duration_ms: nonNegativeFinite(item.duration_ms) ? item.duration_ms : null,
          label: item.label || null,
          device: item.device || null,
          clock: item.clock || null,
          uncertainty_ms: nonNegativeFinite(item.uncertainty_ms) ? item.uncertainty_ms : null,
        }));
        return { key: definition.key, label, state: "ok", note: null,
          start_rel_ms: relative(stage.start_wall_ms),
          end_rel_ms: relative(stage.end_wall_ms),
          duration_ms: nonNegativeFinite(stage.duration_ms) ? stage.duration_ms : null,
          intervals };
      });
      chunks.push({ chunk_number: chunk.chunk_number, segment: chunk.segment, present: true,
        total_ms: chunkTotalMs(chunk), lanes });
    }
    const rows = [];
    for (const chunk of snapshot.chunks) {
      const sample = chunk.presentation;
      const stages = chunk.display_stages
        .flatMap(stage => stage.intervals || [stage])
        .filter(stage => nonNegativeFinite(stage.duration_ms));
      if (sample) {
        const synced = Number.isFinite(sample.offset_ms);
        stages.push({ key: "t_total",
          start_wall_ms: synced ? sample.captured_at_ms + sample.offset_ms : null,
          end_wall_ms: synced ? sample.shown_at_ms + sample.offset_ms : null,
          duration_ms: sample.shown_at_ms - sample.captured_at_ms, device: "browser",
          clock: "browser_wall" + (sample.file ? "（文件发送 → 绘制）" : "（采集标记 → 绘制）"),
          uncertainty_ms: synced ? sample.uncertainty_ms : null });
      }
      for (const stage of stages) {
        rows.push({ chunk: chunk.chunk_number, segment: chunk.segment,
          key: stage.key, label: labelOf(stage.key),
          start_rel_ms: relative(stage.start_wall_ms), end_rel_ms: relative(stage.end_wall_ms),
          duration_ms: nonNegativeFinite(stage.duration_ms) ? stage.duration_ms : null,
          device: stage.device || null, clock: stage.clock || null,
          uncertainty_ms: nonNegativeFinite(stage.uncertainty_ms) ? stage.uncertainty_ms : null,
          source: sample ? "seq=" + sample.source_seq + " / index=" + sample.index : "等待首显" });
      }
    }
    return {
      status: snapshot.status,
      status_text: statusText(snapshot),
      mode: snapshot.mode,
      sample_start_chunk: snapshot.sample_start_chunk,
      segment: snapshot.segment,
      count: snapshot.count,
      presented_count: snapshot.presented_count,
      complete_count: snapshot.complete_count,
      notes: [stageNoteText(snapshot), partialNoteText(snapshot)],
      axis: axis ? {
        origin_wall_ms: axis.origin_wall_ms,
        end_wall_ms: axis.end_wall_ms,
        relative_end_ms: axis.relative_end_ms,
        ticks: axis.ticks.map(tick => ({ ...tick })),
      } : null,
      lanes: snapshot.lanes.map(lane => ({ key: lane.key, label: lane.label,
        group: lane.group, color: lane.color, optional: Boolean(lane.optional) })),
      chunks,
      statistics: snapshot.statistics.map(item => ({ key: item.key, label: labelOf(item.key),
        count: item.count, total_ms: item.total_ms, mean_ms: item.mean_ms,
        median_ms: item.median_ms == null ? null : item.median_ms,
        p95_ms: item.p95_ms == null ? null : item.p95_ms })),
      rows,
    };
  }

  function mount(doc) {
    const store = createStore();
    let generation = 0;
    let clockSample = null;
    function element(tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function svgElement(tag, attributes, text) {
      const node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attributes || {})) node.setAttribute(key, String(value));
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function clear(node) {
      while (node.firstChild) node.removeChild(node.firstChild);
    }

    const panel = element("details", "wan-pipeline-timeline");
    panel.id = "wanPipelineTimelinePanel";
    panel.open = true;
    panel.hidden = true;
    const heading = element("summary", "wpt-heading", "流水线相对时间轴 · ms");
    panel.appendChild(heading);
    const body = element("div", "wpt-body");
    panel.appendChild(body);
    const controls = element("div", "wpt-controls");
    const label = element("label", "wpt-start-label", "采样起始 chunk（一基）");
    const input = element("input", "wpt-start-input");
    input.id = "wanPipelineTimelineStartChunk";
    input.type = "number";
    input.min = "1";
    input.max = String(MAX_START_CHUNK);
    input.step = "1";
    input.value = "20";
    input.setAttribute("inputmode", "numeric");
    label.appendChild(input);
    controls.appendChild(label);
    const selection = element("span", "wpt-note");
    controls.appendChild(selection);
    const exportButton = element("button", "wpt-export", "导出 PNG");
    exportButton.type = "button";
    exportButton.title = "导出整块时间线为 2× PNG";
    exportButton.addEventListener("click", () => { void exportPanelPng(); });
    controls.appendChild(exportButton);
    body.appendChild(controls);
    const status = element("p", "wpt-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    body.appendChild(status);
    const stageNote = element("p", "wpt-note");
    body.appendChild(stageNote);
    body.appendChild(element("p", "wpt-note",
      "时间轴以三块中最早可见事件为 0，单位为 ms。浏览器时间通过 ping 映射到服务器时钟，误差按所选 RTT/2 估计（假设上下行近似对称）；未校时或逆序的网络时间显示未知。端到端、上屏与上屏后播放使用同一浏览器时钟，不受校时偏差影响。上屏终点与上屏后播放起点为同一首帧绘制提交；播放时间 = 该块首个上屏帧到该块最后一帧播放结束，1/2 尾端与 2/2 首端相接，2/2 尾端含末帧显示时长，不含半块间空档。GPU 区间不等于纯 GPU 忙碌时间。"));
    const partialNote = element("p", "wpt-note");
    body.appendChild(partialNote);
    const legend = element("div", "wpt-legend");
    body.appendChild(legend);
    const chartRange = element("p", "wpt-range");
    body.appendChild(chartRange);
    const chartScroll = element("div", "wpt-chart-scroll");
    chartScroll.tabIndex = 0;
    chartScroll.setAttribute("aria-label", "相对时间轴（ms），可横向滚动");
    body.appendChild(chartScroll);
    const statistics = element("div", "wpt-statistics");
    body.appendChild(statistics);
    const detail = element("details", "wpt-detail");
    detail.appendChild(element("summary", "", "展开起止时间、耗时与时钟明细"));
    const tableScroll = element("div", "wpt-table-scroll");
    detail.appendChild(tableScroll);
    body.appendChild(detail);

    const stageContainer = doc.querySelector(".stage");
    if (stageContainer && stageContainer.parentNode) {
      stageContainer.parentNode.insertBefore(panel, stageContainer.nextSibling);
    } else {
      doc.body.appendChild(panel);
    }

    function renderSelection() {
      const pending = parseStartChunk(input.value);
      selection.textContent = "本次锁定 " + store.startChunk + "–" + (store.startChunk + 2) +
        "；修改将在下一次会话 reset 生效" +
        (pending === store.startChunk ? "" : "（下次 " + pending + "–" + (pending + 2) + "）");
    }
    input.addEventListener("input", renderSelection);
    input.addEventListener("change", () => {
      input.value = String(parseStartChunk(input.value));
      renderSelection();
    });

    function renderLegend(lanes) {
      clear(legend);
      for (const stage of lanes) {
        const item = element("span", "wpt-legend-item");
        const swatch = element("span", "wpt-swatch");
        swatch.style.backgroundColor = stage.color;
        item.appendChild(swatch);
        item.appendChild(element("span", "", stage.label));
        legend.appendChild(item);
      }
    }

    function buildChartSvg(snapshot, axis, cumulative) {
      const width = 1120;
      const left = 184;
      const right = 96;
      const top = 64;
      const detailMode = snapshot.mode === "detail";
      const lanes = snapshot.lanes;
      const laneHeight = detailMode ? 16 : 23;
      const rowHeight = lanes.length * laneHeight + 20;
      const bottom = top + rowHeight * 3;
      const height = bottom + 28;
      const barHeight = detailMode ? 12 : 18;
      const barTextY = detailMode ? 11 : 14;
      const svg = svgElement("svg", { viewBox: "0 0 " + width + " " + height,
        width, height, role: "img", "aria-label": "Chunk " + store.startChunk + "–" +
          (store.startChunk + 2) + (cumulative
            ? " 采集到上屏累计时间轴（ms）" : " 采集到上屏相对时间轴（ms）") });
      svg.appendChild(svgElement("title", {}, (cumulative
        ? "累计时间（ms，从 0 = 最早事件到该块结束）"
        : "相对时间（ms，0 = 最早事件）") + (detailMode
        ? "，各 chunk 展示采集、编码、发送、上行、服务端收齐/排队、Encode、DiT、Decode、Pack、下行、解码、上屏与上屏后播放"
        : "，各 chunk 展示上行、等待、Encode、DiT + VAE Decode、下行、上屏与上屏后播放")));
      svg.appendChild(svgElement("text", { x: 12, y: 24, class: "wpt-axis-label" }, "Chunk / 模块"));
      svg.appendChild(svgElement("text", { x: left, y: 24, class: "wpt-axis-label" },
        cumulative
          ? axis ? "累计时间 · ms（0 = 最早事件）" : "累计时间 · ms · 等待有效时间数据"
          : axis ? "相对时间 · ms（0 = 最早事件）" : "相对时间 · ms · 等待有效时间数据"));
      const x = value => left + (value - axis.start_wall_ms) /
        (axis.end_wall_ms - axis.start_wall_ms) * (width - left - right);
      if (axis) {
        for (const tick of axis.ticks) {
          const position = x(tick.epoch_ms);
          svg.appendChild(svgElement("line", { x1: position, x2: position,
            y1: top - 10, y2: bottom, class: "wpt-grid" }));
          const text = svgElement("text", { x: position, y: 44,
            "text-anchor": "middle", class: "wpt-tick" }, tick.label);
          text.appendChild(svgElement("title", {}, formatUTC(tick.epoch_ms, true) + " · epochms " + tick.epoch_ms));
          svg.appendChild(text);
        }
      }
      for (let row = 0; row < 3; row++) {
        const number = store.startChunk + row;
        const chunk = snapshot.chunks.find(item => item.chunk_number === number);
        const base = top + row * rowHeight;
        svg.appendChild(svgElement("text", { x: 12, y: base + 48, class: "wpt-chunk-label" }, String(number)));
        const total = chunk ? chunkTotalMs(chunk) : null;
        svg.appendChild(svgElement("text", { x: width - right + 10, y: base + 48,
          class: "wpt-row-total" }, total === null ? "—" : "总 " + formatCompactMs(total)));
        for (let lane = 0; lane < lanes.length; lane++) {
          const definition = lanes[lane];
          const y = base + lane * laneHeight;
          if (detailMode && (lane === 0 || definition.group !== lanes[lane - 1].group)) {
            svg.appendChild(svgElement("line", { x1: left, x2: width - right,
              y1: y - 1, y2: y - 1, class: "wpt-lane-divider" }));
          }
          const item = chunk && axis
            ? chunk.display_stages.find(stage => stage.key === definition.key)
            : null;
          svg.appendChild(svgElement("text", { x: left - 12, y: y + barTextY,
            "text-anchor": "end", class: "wpt-lane-label" }, (item && item.label) || definition.label));
          svg.appendChild(svgElement("line", { x1: left, x2: width - right,
            y1: y + laneHeight - 4, y2: y + laneHeight - 4, class: "wpt-lane" }));
          if (!chunk || !axis) continue;
          if (!item || !wallTime(item.start_wall_ms) || !wallTime(item.end_wall_ms)) {
            const text = item && item.pending ? "等待后续帧 / 未校时"
              : item && item.missing ? "未知" : "等待首显 / 有效校时";
            svg.appendChild(svgElement("text", { x: left + 12, y: y + barTextY,
              class: "wpt-lane-label" }, text));
            continue;
          }
          for (const stage of item.intervals || [item]) {
            const barX = x(stage.start_wall_ms);
            const barWidth = x(stage.end_wall_ms) - barX;
            const description = stageDescription(chunk, stage, axis);
            const group = svgElement("g", { tabindex: "0", "aria-label": description, class: "wpt-bar" });
            group.appendChild(svgElement("title", {}, description));
            group.appendChild(svgElement("rect", { x: barX, y: y + 1,
              width: Math.max(1, barWidth), height: barHeight, rx: 3, fill: definition.color }));
            // The cumulative chart keeps the same bar geometry but labels each
            // bar with its end measured from the shared timeline origin.
            const label = cumulative
              ? formatCompactMs(Math.max(0, stage.end_wall_ms - axis.origin_wall_ms))
              : formatCompactMs(stage.duration_ms);
            const estimatedWidth = label.length * 6.2 + 12;
            if (barWidth > estimatedWidth) {
              group.appendChild(svgElement("text", { x: barX + barWidth / 2, y: y + barTextY,
                "text-anchor": "middle", class: "wpt-bar-label" }, label));
            } else {
              const textWidth = label.length * 6.2;
              const rightX = barX + barWidth + 5;
              const placeRight = rightX + textWidth <= width - right;
              group.appendChild(svgElement("text", {
                x: placeRight ? rightX : Math.max(left, barX - 5 - textWidth),
                y: y + barTextY,
                "text-anchor": placeRight ? "start" : "end",
                class: "wpt-bar-value"
              }, label));
            }
            svg.appendChild(group);
          }
        }
        if (!chunk) {
          svg.appendChild(svgElement("text", { x: left + 12, y: base + rowHeight - 6,
            class: "wpt-lane-label" }, "等待 chunk " + number));
        }
      }
      return svg;
    }

    function renderChart(snapshot, axis) {
      clear(chartScroll);
      chartScroll.appendChild(buildChartSvg(snapshot, axis, false));
      chartScroll.appendChild(buildChartSvg(snapshot, axis, true));
      chartRange.textContent = axis
        ? "显示范围 " + formatRelativeMs(0) + " → " + formatRelativeMs(axis.relative_end_ms) +
          " · 0 = 最早事件"
        : "尚无 timeline；不使用旧 profile 字段生成时间轴。";
    }

    // Exported images cannot load external stylesheets, so the timeline CSS is
    // embedded. The whole panel is wrapped in an HTML foreignObject; the chart
    // clone keeps the .wan-pipeline-timeline class so descendant rules apply.
    function timelineCssText() {
      let css = "";
      const sheets = doc.styleSheets || [];
      for (let i = 0; i < sheets.length; i++) {
        const sheet = sheets[i];
        if (!sheet.href || sheet.href.indexOf("pipeline-timeline.css") < 0) continue;
        let rules;
        try { rules = sheet.cssRules; } catch (err) { continue; }
        for (let j = 0; j < rules.length; j++) css += rules[j].cssText + "\n";
      }
      return css;
    }

    function downloadBlob(blob, name) {
      const win = doc.defaultView;
      const url = win.URL.createObjectURL(blob);
      const link = doc.createElement("a");
      link.href = url;
      link.download = name;
      doc.body.appendChild(link);
      link.click();
      link.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
    }

    // SVG-as-image renders <details> inconsistently and may keep a collapsed
    // body, which drops the statistics and the clock table from the export.
    // Replace every details with a plain container before rasterizing.
    function flattenDetails(root) {
      root.querySelectorAll("details").forEach(node => {
        const replacement = doc.createElement("div");
        for (const attr of Array.from(node.attributes)) {
          if (attr.name !== "open") replacement.setAttribute(attr.name, attr.value);
        }
        while (node.firstChild) replacement.appendChild(node.firstChild);
        node.parentNode.replaceChild(replacement, node);
      });
      if (!root.tagName || root.tagName.toLowerCase() !== "details") return root;
      const replacement = doc.createElement("div");
      for (const attr of Array.from(root.attributes)) {
        if (attr.name !== "open") replacement.setAttribute(attr.name, attr.value);
      }
      while (root.firstChild) replacement.appendChild(root.firstChild);
      return replacement;
    }

    const MAX_SVG_EDGE = 16384;

    function panelSvgMarkup() {
      const win = doc.defaultView;
      const width = Math.max(320, Math.ceil(panel.getBoundingClientRect().width));
      let clone = panel.cloneNode(true);
      clone.open = true;
      clone.hidden = false;
      clone.style.margin = "0";
      clone.style.boxShadow = "none";
      clone.style.boxSizing = "border-box";
      clone.style.width = width + "px";
      // Export every section fully expanded instead of only the scroll viewport.
      clone.querySelectorAll("details").forEach(node => { node.open = true; });
      clone = flattenDetails(clone);
      const clonedBody = clone.querySelector(".wpt-body");
      if (clonedBody) {
        clonedBody.style.maxHeight = "none";
        clonedBody.style.height = "auto";
        clonedBody.style.overflow = "visible";
      }
      clone.querySelectorAll(".wpt-chart-scroll, .wpt-table-scroll").forEach(node => {
        node.style.maxWidth = "none";
        node.style.overflow = "visible";
      });
      clone.querySelectorAll(".wpt-chart-scroll svg").forEach(node => {
        node.style.minWidth = "0";
        node.style.width = "100%";
      });
      const clonedButton = clone.querySelector(".wpt-export");
      if (clonedButton) clonedButton.textContent = "导出 PNG";

      const content = doc.createElement("div");
      content.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
      const computed = win.getComputedStyle(panel);
      const vars = ["--text", "--panel", "--panel-2", "--line", "--shadow"]
        .map(name => {
          const value = computed.getPropertyValue(name).trim();
          return value ? name + ":" + value : "";
        }).filter(Boolean).join(";");
      content.setAttribute("style", "width:" + width + "px;background:#fff;font-family:" +
        computed.fontFamily + ";" + vars);
      const styleNode = doc.createElement("style");
      styleNode.textContent = timelineCssText();
      content.appendChild(styleNode);
      content.appendChild(clone);

      const holder = doc.createElement("div");
      holder.style.cssText = "position:fixed;left:-100000px;top:0;visibility:hidden;width:" +
        width + "px;";
      holder.appendChild(content);
      doc.body.appendChild(holder);
      let exportWidth = width;
      let height;
      try {
        // The detail table can be wider than the panel; widen the image instead
        // of clipping its right-hand columns.
        const table = clone.querySelector(".wpt-table-scroll");
        if (table && table.scrollWidth > exportWidth) {
          exportWidth = Math.ceil(table.scrollWidth);
          content.style.width = exportWidth + "px";
          clone.style.width = exportWidth + "px";
        }
        // scrollHeight keeps the full expanded body even if a child still
        // reports its scroll viewport through overflow rules.
        const rect = clone.getBoundingClientRect();
        height = Math.ceil(Math.max(rect.height, clone.scrollHeight));
      } finally {
        holder.remove();
      }
      const markup = new win.XMLSerializer().serializeToString(content);
      // Browsers cap SVG images at a fixed edge length; scale the root instead
      // of letting the rasterizer crop the tail of a tall export.
      const fit = Math.min(1, MAX_SVG_EDGE / exportWidth, MAX_SVG_EDGE / height);
      const rasterWidth = Math.max(1, Math.floor(exportWidth * fit));
      const rasterHeight = Math.max(1, Math.floor(height * fit));
      return {
        markup: '<svg xmlns="http://www.w3.org/2000/svg" width="' + rasterWidth + '" height="' +
          rasterHeight + '" viewBox="0 0 ' + exportWidth + ' ' + height +
          '"><foreignObject x="0" y="0" width="' + exportWidth + '" height="' + height + '">' +
          markup + "</foreignObject></svg>",
        width: rasterWidth, height: rasterHeight
      };
    }

    function chartSvgMarkup() {
      const win = doc.defaultView;
      const sources = Array.from(chartScroll.querySelectorAll("svg"));
      if (!sources.length) throw new Error("时间线图表尚未生成");
      const gap = 10;
      const charts = sources.map(source => {
        const viewBox = (source.getAttribute("viewBox") || "").trim().split(/\s+/).map(Number);
        return {
          source,
          width: Number(source.getAttribute("width")) || viewBox[2] || 1120,
          height: Number(source.getAttribute("height")) || viewBox[3] || 800
        };
      });
      const width = Math.max(...charts.map(chart => chart.width));
      const height = charts.reduce((total, chart) => total + chart.height + gap, -gap);
      const root = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      root.setAttribute("width", String(width));
      root.setAttribute("height", String(height));
      root.setAttribute("viewBox", "0 0 " + width + " " + height);
      const styleNode = doc.createElementNS("http://www.w3.org/2000/svg", "style");
      styleNode.textContent = timelineCssText();
      root.appendChild(styleNode);
      let offset = 0;
      for (const chart of charts) {
        const clone = chart.source.cloneNode(true);
        clone.setAttribute("x", "0");
        clone.setAttribute("y", String(offset));
        clone.setAttribute("width", String(chart.width));
        clone.setAttribute("height", String(chart.height));
        clone.setAttribute("class", "wan-pipeline-timeline");
        root.appendChild(clone);
        offset += chart.height + gap;
      }
      return { markup: new win.XMLSerializer().serializeToString(root), width, height };
    }

    async function rasterizeSvg(svg) {
      const win = doc.defaultView;
      const url = win.URL.createObjectURL(new win.Blob([svg.markup],
        { type: "image/svg+xml;charset=utf-8" }));
      try {
        const image = await new Promise((resolve, reject) => {
          const node = new win.Image();
          node.onload = () => resolve(node);
          node.onerror = () => reject(new Error("浏览器无法渲染导出 SVG"));
          node.src = url;
        });
        const maxEdge = 16384;
        const scale = Math.max(1, Math.min(2, maxEdge / svg.width, maxEdge / svg.height));
        const canvas = doc.createElement("canvas");
        canvas.width = Math.max(1, Math.round(svg.width * scale));
        canvas.height = Math.max(1, Math.round(svg.height * scale));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("无法创建 canvas 上下文");
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("PNG 编码失败");
        return blob;
      } finally {
        win.URL.revokeObjectURL(url);
      }
    }

    async function exportPanelPng() {
      const win = doc.defaultView;
      if (!win) return;
      const label = exportButton.textContent;
      exportButton.disabled = true;
      exportButton.textContent = "导出中…";
      try {
        let blob;
        try {
          blob = await rasterizeSvg(panelSvgMarkup());
        } catch (panelErr) {
          if (win.console && win.console.warn) {
            win.console.warn("整块时间线导出失败，改为导出图表", panelErr);
          }
          blob = await rasterizeSvg(chartSvgMarkup());
        }
        downloadBlob(blob, "pipeline-timeline-" + store.startChunk + "-" +
          (store.startChunk + 2) + ".png");
      } catch (err) {
        if (win.console && win.console.warn) win.console.warn("导出时间线 PNG 失败", err);
      } finally {
        exportButton.textContent = label;
        exportButton.disabled = false;
      }
    }

    function renderDetails(snapshot, axis) {
      const detailMode = snapshot.mode === "detail";
      const definitions = detailMode ? STATISTICS_DETAIL : STATISTICS;
      const relative = value => axis && wallTime(value)
        ? formatRelativeMs(Math.max(0, value - axis.origin_wall_ms)) : "—";
      clear(statistics);
      for (const item of snapshot.statistics) {
        const definition = definitions.find(stage => stage.key === item.key);
        const card = element("div", "wpt-stat");
        card.appendChild(element("strong", "", definition.label + " · n=" + item.count));
        card.appendChild(element("span", "", "均值 " + formatMs(item.mean_ms)));
        if (detailMode) {
          card.appendChild(element("span", "wpt-stat-secondary", "中位 " + formatMs(item.median_ms)));
          card.appendChild(element("span", "wpt-stat-secondary", "P95 " + formatMs(item.p95_ms)));
        }
        card.appendChild(element("span", "", "累计 " + (item.count ? formatMs(item.total_ms) : "—")));
        statistics.appendChild(card);
      }
      clear(tableScroll);
      const table = element("table", "wpt-table");
      table.appendChild(element("caption", "", detailMode
        ? "按有效 chunk 样本统计；" + DETAIL_STAGES.length +
          " 段按采集到上屏的顺序排列，缺失段不计入 n。端到端单独按采集至首显测量，不将重叠模块相加。"
        : "按有效 chunk 样本统计；等待明细分段列出，统计卡片累计各空档。端到端直接按采集/发送至首显测量，不将重叠模块相加。"));
      const head = element("thead");
      const header = element("tr");
      for (const title of ["Chunk", "Segment", "模块", "开始（相对 ms）", "结束（相对 ms）", "耗时", "Device", "Clock", "误差", "首显源帧"] ) {
        const cell = element("th", "", title);
        cell.setAttribute("scope", "col");
        header.appendChild(cell);
      }
      head.appendChild(header);
      table.appendChild(head);
      const rows = element("tbody");
      for (const chunk of snapshot.chunks) {
        const sample = chunk.presentation;
        const stages = chunk.display_stages
          .flatMap(stage => stage.intervals || [stage])
          .filter(stage => nonNegativeFinite(stage.duration_ms));
        if (sample) {
          const synced = Number.isFinite(sample.offset_ms);
          stages.push({ key: "t_total", start_wall_ms: synced ? sample.captured_at_ms + sample.offset_ms : null,
            end_wall_ms: synced ? sample.shown_at_ms + sample.offset_ms : null,
            duration_ms: sample.shown_at_ms - sample.captured_at_ms, device: "browser",
            clock: "browser_wall" + (sample.file ? "（文件发送 → 绘制）" : "（采集标记 → 绘制）"),
            uncertainty_ms: synced ? sample.uncertainty_ms : null });
        }
        for (const stage of stages) {
          const row = element("tr");
          const definition = definitions.find(item => item.key === stage.key);
          for (const text of [chunk.chunk_number, chunk.segment, definition.label,
            relative(stage.start_wall_ms), relative(stage.end_wall_ms),
            formatMs(stage.duration_ms), stage.device, stage.clock, "±" + formatMs(stage.uncertainty_ms),
            sample ? "seq=" + sample.source_seq + " / index=" + sample.index : "等待首显"]) {
            row.appendChild(element("td", "", String(text)));
          }
          rows.appendChild(row);
        }
      }
      table.appendChild(rows);
      tableScroll.appendChild(table);
    }

    function render() {
      const snapshot = store.snapshot();
      renderSelection();
      status.textContent = statusText(snapshot);
      stageNote.textContent = stageNoteText(snapshot);
      panel.setAttribute("data-state", snapshot.status);
      partialNote.textContent = partialNoteText(snapshot);
      const axis = buildAxis(snapshot.chunks);
      renderLegend(snapshot.lanes);
      renderChart(snapshot, axis);
      renderDetails(snapshot, axis);
    }

    render();
    return {
      get startChunk() { return store.startChunk; },
      debugSnapshot() { return describeTimeline(store.snapshot()); },
      setVisible(enabled) {
        panel.hidden = enabled !== true;
        doc.body.classList.toggle("wan-pipeline-host", !panel.hidden);
      },
      reset(startChunk) {
        generation += 1;
        clockSample = null;
        store.reset(startChunk === undefined ? parseStartChunk(input.value) : startChunk);
        if (startChunk === undefined) input.value = String(store.startChunk);
        render();
      },
      ingest(profile) {
        if (store.ingest(profile)) render();
      },
      trackFrame(meta) {
        if (!isRecord(meta)) return;
        const timeline = normalizeMetadata(meta.profile);
        if (!timeline || timeline.sample_start_chunk !== store.startChunk ||
            timeline.chunk_number < store.startChunk || timeline.chunk_number > store.startChunk + 2) return;
        meta.__pipelineTimeline = { generation };
      },
      syncClock(sentAt, serverAt, receivedAt = Date.now()) {
        if (!wallTime(sentAt) || !wallTime(serverAt) || !wallTime(receivedAt) ||
            receivedAt < sentAt || receivedAt - sentAt >= 60000) return;
        const rtt = receivedAt - sentAt;
        if (!clockSample || rtt <= clockSample.rtt_ms + Math.max(0, receivedAt - clockSample.received_at_ms) / 500) {
          clockSample = { offset_ms: serverAt - (sentAt + receivedAt) / 2,
            rtt_ms: rtt, received_at_ms: receivedAt };
        }
      },
      receive(meta, timing) {
        const context = meta && meta.__pipelineTimeline;
        if (!context || context.generation !== generation || context.sample || !isRecord(timing) ||
            !wallTime(timing.capturedAt) || !wallTime(timing.receivedAt) ||
            timing.receivedAt < timing.capturedAt || timing.receivedAt - timing.capturedAt >= 60000) return;
        const uplink = isRecord(meta.__uplink) ? meta.__uplink : null;
        const latency = isRecord(meta.latency) ? meta.latency : null;
        const stamp = (value) => nonNegativeFinite(value) ? value : null;
        context.sample = {
          captured_at_ms: timing.capturedAt, received_at_ms: timing.receivedAt,
          server_recv_ms: wallTime(meta.t_server_recv_ms) ? meta.t_server_recv_ms : null,
          offset_ms: clockSample ? clockSample.offset_ms : null,
          uncertainty_ms: clockSample ? clockSample.rtt_ms / 2 : null,
          source_seq: Number.isSafeInteger(meta.source_seq) ? meta.source_seq : null,
          index: Number.isSafeInteger(meta.index) ? meta.index : null, file: timing.file === true
        };
        // Only wan_simple records the browser-side send chain; legacy pages and
        // file playback keep the six-lane view without extra sample keys.
        if (uplink !== null) {
          Object.assign(context.sample, {
            detail: true,
            encode_started_at_ms: stamp(uplink.encodeStart),
            encode_done_at_ms: stamp(uplink.encodeDone),
            sent_at_ms: stamp(uplink.sent),
            recv_last_wall_ms: latency ? stamp(latency.recv_last_wall_ms) : null
          });
          // Keep every frame of the half, not only the first drawn one, so the
          // half-chunk lanes can span the real frame sequence.
          store.recordFrame(meta.profile, context.sample);
        }
      },
      present(meta, shownAt = Date.now()) {
        const context = meta && meta.__pipelineTimeline;
        if (!context || context.generation !== generation || !context.sample || doc.hidden === true) return;
        const sample = { ...context.sample, shown_at_ms: shownAt };
        if (wallTime(meta.__decodedAtMs)) sample.decoded_at_ms = meta.__decodedAtMs;
        if (sample.detail === true) store.recordFrame(meta.profile, sample);
        if (store.present(meta.profile, sample)) {
          render();
          return;
        }
        // Later frames of an already sampled chunk extend its playback span.
        if (store.markDraw(meta.profile, shownAt)) render();
      }
    };
  }

  return { STAGES, DISPLAY_STAGES, DETAIL_STAGES, STATISTICS, STATISTICS_DETAIL,
    parseStartChunk, normalizeStages, createStore, displayStages, detailStages, summarize,
    formatUTC, formatMs, formatRelativeMs, formatCompactMs, buildAxis, stageDescription,
    statusText, describeTimeline, mount };
});
