(function (root) {
  "use strict";
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const DECODE_QUEUE_LIMIT = 4;
  const FRAME_BUFFER_LIMIT = 24;

  function samplingPlan(source, fps) {
    const ordered = source.samples.map((sample, index) => ({ timestamp: sample.timestamp, index }))
      .sort((a, b) => a.timestamp - b.timestamp);
    if (!ordered.length) throw new Error("MP4 has no video samples");
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i].timestamp === ordered[i - 1].timestamp) throw new Error("Duplicate MP4 video presentation timestamps");
    }
    const total = Math.max(1, Math.ceil(source.duration * fps));
    if (!Number.isSafeInteger(total) || total > 1000000) throw new Error("MP4 sampling plan exceeds the frame limit");
    const targets = [];
    const halfFrame = 500000 / fps;
    let segment = 0, previous = -Infinity;
    for (let i = 0; i < total; i++) {
      const time = Math.round(i * 1000000 / fps);
      while (segment + 1 < source.timeline.length && time >= source.timeline[segment].end) segment++;
      const edit = source.timeline[segment];
      if (edit.mediaStart === null) { targets.push(-1); continue; }
      const timestamp = edit.mediaStart + time - edit.start;
      if (timestamp < previous) throw new Error("MP4 edits require backward decoding");
      previous = timestamp;
      let left = 0, right = ordered.length;
      while (left < right) {
        const mid = Math.floor((left + right) / 2);
        if (ordered[mid].timestamp <= timestamp) left = mid + 1;
        else right = mid;
      }
      // Nearest PTS, ties to the earlier sample: millisecond-rounded timestamps
      // land a fraction late, and a floor lookup would repeat/skip those frames.
      const before = left > 0 ? ordered[left - 1] : null;
      const mediaEnd = edit.mediaStart + edit.end - edit.start;
      const after = left < ordered.length && ordered[left].timestamp < mediaEnd ? ordered[left] : null;
      if (!before) targets.push(after && after.timestamp - timestamp < halfFrame ? after.index : -1);
      else targets.push(after && after.timestamp - timestamp < timestamp - before.timestamp ? after.index : before.index);
    }
    return targets;
  }

  class SequentialDecoder {
    constructor(source, targets, current, measure, options, scale = null) {
      this.source = source;
      this.scale = scale;
      this.targets = targets;
      this.selected = new Set(targets);
      this.current = current;
      this.measure = measure;
      this.options = options;
      this.cursor = 0;
      this.outputs = new Map();
      this.sampleByTimestamp = new Map(source.samples.map((sample, index) => [sample.timestamp, index]));
      this.held = null;
      this.heldIndex = null;
      this.black = null;
      this.targetTimestamp = -Infinity;
      this.closed = false;
      this.failure = null;
      this.waiters = new Set();
      this.flushed = false;
      const Decoder = options.VideoDecoder || root.VideoDecoder;
      this.decoder = new Decoder({
        output: frame => {
          if (this.closed || this.failure || !current()) { frame.close(); return; }
          const index = this.sampleByTimestamp.get(frame.timestamp);
          if (index === undefined) {
            frame.close();
            this.fail(new Error("Decoder returned an unknown MP4 timestamp"));
            return;
          }
          if (!this.selected.has(index) || frame.timestamp < this.targetTimestamp) frame.close();
          else {
            if (!this.outputs.has(index) && this.outputs.size >= FRAME_BUFFER_LIMIT) {
              frame.close();
              this.fail(new Error("MP4 decoded frame buffer exceeded its limit"));
              return;
            }
            let kept = frame;
            if (this.scale) {
              // Release the full-resolution decoder surface right away; 4K
              // frames held in the buffer starve the hardware decoder pool.
              try { kept = this.scale(frame); }
              catch (error) { this.fail(error); return; }
              finally { frame.close(); }
            }
            if (this.outputs.has(index)) this.outputs.get(index).close();
            this.outputs.set(index, kept);
          }
          this.wake();
        },
        error: error => this.fail(error),
      });
      this.decoder.addEventListener("dequeue", () => this.wake());
    }
    fail(error) { this.failure = error; this.wake(); }
    wake() { for (const resolve of this.waiters) resolve(); this.waiters.clear(); }
    check() { if (this.failure) throw this.failure; return !this.closed && this.current(); }
    async configure() {
      const Decoder = this.options.VideoDecoder || root.VideoDecoder;
      const supported = await Decoder.isConfigSupported(this.source.config);
      if (!this.check()) return false;
      if (!supported.supported) throw new Error(`WebCodecs cannot decode ${this.source.config.codec}`);
      this.decoder.configure(supported.config);
      return true;
    }
    async wait(timing) {
      const startedAt = timing ? root.performance.now() : 0;
      await new Promise((resolve, reject) => {
        const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
        const timer = setTimeout(() => { this.waiters.delete(done); reject(new Error("MP4 decoder timed out")); }, 10000);
        this.waiters.add(done);
        if (!this.check()) done();
      });
      this.measure(timing, "decode_wait", startedAt);
      this.check();
    }
    async submit(timing, draining = false) {
      while (this.check()) {
        if (!draining && (this.options.isPaused() || !this.options.canSend())) {
          const reason = timing ? this.options.getWaitReason() : null;
          const startedAt = timing ? root.performance.now() : 0;
          await sleep(20);
          this.measure(timing, reason, startedAt);
        } else if (this.decoder.decodeQueueSize >= DECODE_QUEUE_LIMIT) await this.wait(timing);
        else break;
      }
      if (!this.check()) return;
      const index = this.cursor, sample = this.source.samples[index];
      const startedAt = timing ? root.performance.now() : 0;
      const data = await this.source.readChunk(index);
      this.measure(timing, "demux_read", startedAt);
      if (!this.check()) return;
      const Chunk = this.options.EncodedVideoChunk || root.EncodedVideoChunk;
      this.decoder.decode(new Chunk({ type: sample.key ? "key" : "delta", timestamp: sample.timestamp,
        duration: sample.duration, data }));
      this.cursor++;
    }
    async flush(timing) {
      if (this.flushed || !this.check()) return;
      const startedAt = timing ? root.performance.now() : 0;
      await this.decoder.flush();
      this.measure(timing, "decode_wait", startedAt);
      this.flushed = true;
      this.check();
    }
    blackFrame() {
      if (!this.black) {
        const canvas = root.document.createElement("canvas");
        canvas.width = this.source.config.codedWidth;
        canvas.height = this.source.config.codedHeight;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        this.black = new root.VideoFrame(canvas, { timestamp: 0 });
      }
      return this.black;
    }
    async frame(index, timing) {
      const target = this.targets[index];
      if (target === -1) return this.blackFrame();
      if (target === this.heldIndex) return this.held;
      if (this.held) this.held.close();
      this.held = null;
      this.heldIndex = null;
      this.targetTimestamp = this.source.samples[target].timestamp;
      for (const [id, frame] of this.outputs) {
        if (frame.timestamp < this.targetTimestamp) { frame.close(); this.outputs.delete(id); }
      }
      while (this.check() && !this.outputs.has(target)) {
        if (this.cursor < this.source.samples.length) await this.submit(timing);
        else {
          await this.flush(timing);
          if (this.check() && !this.outputs.has(target)) throw new Error("MP4 decoder did not produce the requested video frame");
        }
      }
      if (!this.check()) return null;
      this.held = this.outputs.get(target);
      this.outputs.delete(target);
      this.heldIndex = target;
      return this.held;
    }
    async finish() {
      this.selected.clear();
      // 尾部排空必须先于 finalize，不能等待上传窗口释放。
      while (this.check() && this.cursor < this.source.samples.length) await this.submit(null, true);
      await this.flush(null);
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.wake();
      if (this.decoder.state !== "closed") this.decoder.close();
      if (this.held) this.held.close();
      if (this.black) this.black.close();
      for (const frame of this.outputs.values()) frame.close();
      this.outputs.clear();
      this.source.close();
    }
  }

  class SequentialFramePump {
    constructor(options) {
      this.options = options;
      this.active = false;
      this.epoch = 0;
      this.index = 0;
      this.total = 0;
      this.reader = null;
      this.promise = null;
    }
    stop() {
      this.active = false;
      this.epoch++;
      if (this.reader) this.reader.close();
    }
    start() {
      if (this.active) return this.promise;
      const epoch = ++this.epoch;
      this.active = true;
      this.index = 0;
      this.fps = Math.max(1, Number(this.options.getFps()) || 1);
      const current = () => this.active && this.epoch === epoch && this.options.isCurrent();
      this.promise = this.run(current).catch(error => {
        if (current()) this.options.onError(error);
      }).finally(() => { if (this.epoch === epoch) this.active = false; });
      return this.promise;
    }
    get stats() {
      return this.reader ? { decodeQueue: this.reader.decoder.decodeQueueSize,
        decodedFrames: this.reader.outputs.size + (this.reader.held ? 1 : 0), decodedSamples: this.reader.cursor } : null;
    }
    async run(current) {
      const o = this.options;
      if (!(o.VideoDecoder || root.VideoDecoder) || !(o.EncodedVideoChunk || root.EncodedVideoChunk)) {
        throw new Error("File upload requires WebCodecs VideoDecoder in a secure browser context");
      }
      const measure = (timing, stage, startedAt) => {
        if (timing && current()) o.onTiming(timing, stage, root.performance.now() - startedAt);
      };
      let timing = o.createTiming ? o.createTiming() : null;
      const startedAt = timing ? root.performance.now() : 0;
      const demuxer = o.demuxer || root.Mp4Demuxer;
      const source = await demuxer.open(o.getFile(), { isCurrent: current });
      if (!current()) { source.close(); return; }
      let reader;
      try {
        const targets = samplingPlan(source, this.fps);
        const scale = o.scaleFrame ? frame => o.scaleFrame(frame, source.rotation) : null;
        const sendRotation = scale ? 0 : source.rotation;
        reader = new SequentialDecoder(source, targets, current, measure, o, scale);
        this.reader = reader;
        if (!(await reader.configure())) return;
        measure(timing, "demux_init", startedAt);
        this.total = targets.length;
        o.onProgress(0, this.total);
        while (current() && this.index < this.total) {
          if (timing && o.isTimingCurrent && !o.isTimingCurrent(timing)) timing = null;
          if (!timing && o.createTiming) timing = o.createTiming();
          if (o.isPaused() || !o.canSend()) {
            const reason = timing ? o.getWaitReason() : null;
            const waitStartedAt = timing ? root.performance.now() : 0;
            await sleep(20);
            measure(timing, reason, waitStartedAt);
            continue;
          }
          const frame = await reader.frame(this.index, timing);
          if (!current()) return;
          while (current() && (o.isPaused() || !o.canSend())) {
            const reason = timing ? o.getWaitReason() : null;
            const waitStartedAt = timing ? root.performance.now() : 0;
            await sleep(20);
            measure(timing, reason, waitStartedAt);
          }
          if (!current()) return;
          const sent = await o.sendFrame(this.index / this.fps, current, timing, frame, sendRotation);
          if (!current()) return;
          if (sent) {
            if (timing) {
              measure(timing, "frame_total", timing.startedAt);
              o.onFrameTiming(timing);
              timing = null;
            }
            this.index++;
            o.onProgress(this.index, this.total);
          } else {
            const retryStartedAt = timing ? root.performance.now() : 0;
            await sleep(20);
            measure(timing, "wait_retry", retryStartedAt);
          }
        }
        if (current()) {
          await reader.finish();
          if (current()) await o.onEnd(current);
        }
      } finally {
        if (reader) reader.close();
        else source.close();
        if (this.reader === reader) this.reader = null;
      }
    }
  }
  const api = { SequentialFramePump, samplingPlan };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.StreamFileDecoder = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
