/* MP4 sampling is paced by media time and pauses under downstream backpressure. */
(function (root) {
  "use strict";
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function waitForMetadata(video, isCurrent = () => true) {
    if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        video.removeEventListener("loadedmetadata", loaded);
        video.removeEventListener("error", failed);
        error ? reject(error) : resolve();
      };
      const loaded = () => finish(!isCurrent() ? new Error("Video source changed") :
        !Number.isFinite(video.duration) || video.duration <= 0 ? new Error("Cannot read video duration") : null);
      const failed = () => finish(new Error("Cannot decode the uploaded video"));
      const timer = setTimeout(() => finish(new Error("Video metadata timed out")), 10000);
      video.addEventListener("loadedmetadata", loaded);
      video.addEventListener("error", failed);
    });
  }

  function seek(video, seconds, isCurrent = () => true) {
    if (!isCurrent()) return Promise.resolve(false);
    if (!video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - seconds) < 0.00001) return Promise.resolve(true);
    return new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        video.removeEventListener("seeked", done);
        video.removeEventListener("error", failed);
        error ? reject(error) : resolve(isCurrent());
      };
      const done = () => finish();
      const failed = () => finish(new Error("Cannot decode the uploaded video frame"));
      const timer = setTimeout(() => finish(new Error("Video frame seek timed out")), 10000);
      video.addEventListener("seeked", done);
      video.addEventListener("error", failed);
      try { video.currentTime = seconds; } catch (error) { finish(error); }
    });
  }

  class FramePump {
    constructor(options) {
      this.options = options;
      this.epoch = 0;
      this.active = false;
      this.index = 0;
      this.total = 0;
      this.promise = null;
    }
    stop() { this.active = false; this.epoch += 1; }
    start() {
      if (this.active) return this.promise;
      const epoch = ++this.epoch;
      this.active = true;
      this.index = 0;
      this.fps = Math.max(1, Number(this.options.getFps()) || 1);
      const current = () => this.active && this.epoch === epoch && this.options.isCurrent();
      this.promise = this.run(current).catch(error => {
        if (this.epoch === epoch) {
          this.active = false;
          this.options.onError(error);
        }
      });
      return this.promise;
    }
    async run(current) {
      const o = this.options;
      await waitForMetadata(o.video, current);
      if (!current()) return;
      this.total = Math.max(1, Math.ceil(o.video.duration * this.fps));
      o.onProgress(0, this.total);
      let timing = null;
      const measure = (stage, startedAt) => {
        if (timing && current()) o.onTiming(timing, stage, root.performance.now() - startedAt);
      };
      while (current() && this.index < this.total) {
        if (timing && o.isTimingCurrent && !o.isTimingCurrent(timing)) timing = null;
        if (!timing && o.createTiming) timing = o.createTiming();
        if (o.isPaused() || !o.canSend()) {
          const reason = timing ? o.getWaitReason() : null;
          const startedAt = timing ? root.performance.now() : 0;
          await sleep(20);
          measure(reason, startedAt);
          continue;
        }
        const mediaTime = this.index / this.fps;
        const seekStartedAt = timing ? root.performance.now() : 0;
        if (!(await seek(o.video, mediaTime, current)) || !current()) return;
        measure("seek", seekStartedAt);
        if (o.isPaused() || !o.canSend()) continue;
        const sent = await o.sendFrame(mediaTime, current, timing);
        if (!current()) return;
        if (sent) {
          if (timing) {
            measure("frame_total", timing.startedAt);
            o.onFrameTiming(timing);
            timing = null;
          }
          this.index += 1;
          o.onProgress(this.index, this.total);
        } else {
          const startedAt = timing ? root.performance.now() : 0;
          await sleep(20);
          measure("wait_retry", startedAt);
        }
      }
      if (current()) {
        // Keep the epoch alive during encoder flush / end-of-input signalling.
        await o.onEnd(current);
        this.active = false;
      }
    }
  }
  function playbackBufferPlan({duration, fps, baseMs, supplyFps, jitterMs, memoryMb, width, height, maxPendingFrames}) {
    if (![duration, fps, supplyFps, memoryMb, width, height].every(value => Number.isFinite(value) && value > 0)) {
      throw new Error("Invalid file playback timing or bitmap memory configuration");
    }
    const totalFrames = Math.max(1, Math.ceil(duration * fps));
    const jitterFrames = Math.max(8, Math.ceil(fps * Math.max(baseMs, jitterMs) / 1000));
    const requiredFrames = Math.min(totalFrames,
      Math.max(8, Math.ceil(totalFrames * Math.max(0, 1 - supplyFps / fps) + jitterFrames)));
    // Every pending source may also own a decoded output bitmap, including the send headroom.
    const pairCapacity = Math.floor(memoryMb * 1024 * 1024 / (8 * width * height));
    if (pairCapacity < maxPendingFrames) throw new Error("File playback bitmap memory budget is smaller than the input window");
    const bufferFrames = Math.min(requiredFrames, pairCapacity - 8);
    return {
      totalFrames, supplyFps, jitterFrames, requiredFrames, bufferFrames,
      bufferMs: bufferFrames * 1000 / fps,
      sourceLimitFrames: Math.max(maxPendingFrames, bufferFrames + 8),
      outputLimitFrames: Math.max(fps, bufferFrames + 8),
      memoryLimited: bufferFrames < requiredFrames,
    };
  }
  function videoProgressSnapshot({ready = false, uploadFraction = null, total = 0,
      accepted = 0, processed = 0, complete = false, buffering = false} = {}) {
    const fraction = value => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    const transfer = ready ? 0 : fraction(uploadFraction === null ? (total > 0 ? accepted / total : 0) : uploadFraction);
    const result = ready ? 0 : fraction(total > 0 ? processed / total : 0);
    let phase = 'ready';
    if (!ready) {
      if (complete) phase = total > 0 && result >= 1 ? 'done' : 'stopped';
      else if (total <= 0 && uploadFraction === 1) phase = 'preparing';
      else if (result >= 1) phase = 'finalizing';
      else if (buffering && processed > 0) phase = 'buffering';
      else phase = transfer < 1 ? 'transferring' : 'processing';
    }
    return {transferPercent: Math.floor(transfer * 100), processPercent: Math.floor(result * 100), phase};
  }
  const FILE_PLAYBACK_MAX_STARTUP_WAIT_MS = 1000;

  class BufferedPlayback {
    constructor(options) {
      this.options = options;
      this.interval = 1000 / options.fps;
      this.nextSeq = options.startSeq ?? 1;
      this.nextAt = null;
      this.firstResultReadyAt = null;
      this.ended = false;
      this.started = false;
      this.buffering = true;
      this.active = false;
      this.animation = null;
    }
    start() {
      if (this.active || this.ended) return;
      this.active = true;
      const tick = now => {
        this.animation = null;
        if (!this.active) return;
        if (!this.options.isCurrent()) { this.stop(); return; }
        try {
          if (this.options.isComplete() && !this.options.getQueue().length) {
            if (!this.started || this.nextAt === null || now >= this.nextAt) {
              this.stop();
              this.ended = true;
              if (this.started && this.options.onEnded) this.options.onEnded({ lastSeq: this.nextSeq - 1 });
              return;
            }
          } else {
            this.pump(now);
          }
        } catch (error) { this.stop(); this.options.onError(error); return; }
        if (this.active) this.animation = root.requestAnimationFrame(tick);
      };
      this.animation = root.requestAnimationFrame(tick);
    }
    stop() {
      this.active = false;
      if (this.animation !== null) root.cancelAnimationFrame(this.animation);
      this.animation = null;
    }
    pump(now) {
      if (this.nextAt !== null && now < this.nextAt) return;
      const o = this.options, queue = o.getQueue();
      const head = queue[0];
      if (!head || Number(head.meta.source_seq) !== this.nextSeq) {
        this.buffering = true;
        this.nextAt = null;
        if (head && o.isComplete()) throw new Error(`Missing output frame ${this.nextSeq}`);
        return;
      }
      if (!this.started) {
        if (this.firstResultReadyAt === null) this.firstResultReadyAt = now;
        if (o.canPresentFirstFrame && !o.canPresentFirstFrame(head)) return;
        // Keep the output covered until playback starts. Bound the wait from
        // the first result so its paint can still acknowledge delivery in time.
        if (!o.isComplete() && now - this.firstResultReadyAt < FILE_PLAYBACK_MAX_STARTUP_WAIT_MS) {
          const required = o.getBufferFrames();
          let ready = 0;
          while (ready < required && ready < queue.length &&
                 Number(queue[ready].meta.source_seq) === this.nextSeq + ready) ready++;
          if (ready < required) return;
        }
      }
      // Late delivery freezes media time instead of replaying missed deadlines.
      if (this.nextAt === null || now - this.nextAt >= this.interval) this.nextAt = now;
      o.present(head);
      queue.shift();
      this.nextSeq++;
      this.started = true;
      this.buffering = false;
      this.nextAt += this.interval;
    }
  }
  // Capture can run ahead under backpressure. A separate decoder and canvas
  // keep the visible source on the exact timestamp being shown on the right.
  class PairedPreview {
    constructor(source) {
      this.source = source;
      this.canvas = document.createElement("canvas");
      this.canvas.id = "sourcePlaybackCanvas";
      this.canvas.setAttribute("aria-label", "Synchronized original video");
      this.canvas.style.cssText = "display:none;position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:transparent;pointer-events:none;transform:none";
      source.insertAdjacentElement("afterend", this.canvas);
      this.generation = 0;
      this.busy = false;
      this.ready = false;
      this.video = null;
    }
    cancel() { this.generation += 1; this.busy = false; }
    reset() {
      this.cancel();
      this.ready = false;
      this.canvas.style.display = "none";
      this.source.style.visibility = "";
      if (this.video) {
        this.video.pause();
        this.video.removeAttribute("src");
        this.video.load();
      }
      this.video = null;
      delete this.canvas.dataset.mediaTimeMs;
      delete this.canvas.dataset.sourceSeq;
    }
    async prepare(url) {
      this.reset();
      const generation = this.generation;
      const video = document.createElement("video");
      video.preload = "auto";
      video.muted = true;
      video.playsInline = true;
      video.src = url;
      this.video = video;
      const current = () => this.generation === generation && this.video === video;
      await waitForMetadata(video, current);
      if (!current() || !(await seek(video, 0, current))) return false;
      this.canvas.width = video.videoWidth;
      this.canvas.height = video.videoHeight;
      this.canvas.getContext("2d").drawImage(video, 0, 0);
      this.canvas.style.display = "";
      this.source.style.visibility = "hidden";
      this.ready = true;
      return true;
    }
    paint(bitmap, timeMs, paintResult) {
      if (this.canvas.width !== bitmap.width || this.canvas.height !== bitmap.height) {
        this.canvas.width = bitmap.width;
        this.canvas.height = bitmap.height;
      }
      this.canvas.getContext("2d").drawImage(bitmap, 0, 0);
      this.canvas.dataset.mediaTimeMs = String(timeMs);
      paintResult();
    }
    async show(timeMs, paintResult, isCurrent = () => true) {
      if (!this.ready || this.busy) return false;
      const generation = this.generation, video = this.video;
      const current = () => this.ready && generation === this.generation && video === this.video && isCurrent();
      const time = Number(timeMs);
      if (!Number.isFinite(time) || time < 0) throw new Error("Missing source timestamp for synchronized playback");
      this.busy = true;
      try {
        if (!(await seek(video, time / 1000, current)) || !current()) return false;
        return await new Promise((resolve, reject) => requestAnimationFrame(() => {
          if (!current()) { resolve(false); return; }
          // Both canvases are painted in the same animation callback.
          try {
            this.canvas.getContext("2d").drawImage(video, 0, 0);
            this.canvas.dataset.mediaTimeMs = String(time);
            paintResult();
            resolve(true);
          } catch (error) { reject(error); }
        }));
      } finally { if (generation === this.generation) this.busy = false; }
    }
  }
  const api = { FramePump, BufferedPlayback, PairedPreview, playbackBufferPlan, videoProgressSnapshot, seek, waitForMetadata };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.StreamFileReader = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
