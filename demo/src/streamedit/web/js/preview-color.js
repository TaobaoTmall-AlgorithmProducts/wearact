(function (root) {
  "use strict";
  // Fixtures use the unchanged live encoder and the unchanged MP4 recorder.
  // Only this browser's output decoder can be adjusted by the comparison.
  const fixtures = {"480":{"width":832,"height":480,"reference_mp4":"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","live_keyframe":"AAAAAWdkAD6stAaB7TUCAgZAAAADAEAHoSAjwgEKgAAAAAFo7wbywAAAAQYF//9U3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0xIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTIgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MCBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTAgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9MCB0aHJlYWRzPTcgbG9va2FoZWFkX3RocmVhZHM9NyBzbGljZWRfdGhyZWFkcz0xIHNsaWNlcz03IG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MSBrZXlpbnQ9MTYga2V5aW50X21pbj0xIHNjZW5lY3V0PTAgaW50cmFfcmVmcmVzaD0wIHJjPWNyZiBtYnRyZWU9MCBjcmY9MjAuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAWWIhASv6v/CVT+9s3MP6f998MebuZYlE17f09Mx2tSUVogXxXCjG/7o+wAAAwAAU1GUoyQ0s74hwaZm3gAAMaNz4NlT5bgVxgFRPyCT3TUkSrrbAAdS+A+K9zBTx5egMUOBAAABZQGiIhASv+r/wlU/vbNzD+n/ffDHm7mWJRNe39PTMdrUlFaIF8Vwoxv+6PsAAAMAAFNRlKMkNLO+IcGmZt4AADGjc+DZU+W4FcYBUT8gk901JEq62wAHUvgPivcwU8eXoDECGpl5gQAAAWUA6oiEBK/q/8JVP72zcw/p/33wx5u5liUTXt/T0zHa1JRWiBfFcKMb/uj7AAADAABTUZSjJDSzviHBpmbeAAAxo3Pg2VPluBXGAVE/IJPdNSRKutsAB1L4D4r3MFPHl6AxQ4EAAAFlAFSiIQEr/+r/wlU/vbNzD+n/ffDHm7mWJRNe39PTMdrUlFaIF8Vwoxv+6PsAAAMAAFNRlKMkNLO+IcGmZt4AADGjc+DZU+W4FcYBUT8gk901JEq62wAHUvgPivq6rxkhGPus7Ni41HhPWTTMwyn/9vEi2T4+HBP8ILQAJcsk8V9C+rTJVDCb4I5c8s0ncOxqIehn0085tmb5xmCin80YG/OCIWNDAAABZQBuoiEBK//q/8JVPnXTX/y/CIkMAUO7qO+5XW7mWJRNe39PTMdrUlFaIFz58aimfDmERv+9gAAAAwApqMsbHwUsyPR+nbagAAMaN1hclTZGGnxhpzgEJ8szkN5NGHpaU+0AAvIGEVmMXDp9aYSX5jSBAAABZQAiKIhASv/q/8JVPnXTX/y/CIkMAUO7qO+5XW7mWJRNe39PTMdrUlFaIFz58aimfDmERv+9gAAAAwApqMsbHwUsyPR+nbagAAMaN1hclTZGGnxhpzgEJ8szkN5NGHpaU+0AAvIGEVmMXDp9aYSX5eiYcxPxAAABZQAqSIhASv/q/8JVPnXTX/y/CIkMAUO7qO+5XW7mWJRNe39PTMdrUlFaIFz58aimfDmERv+9gAAAAwApqMsbHwUsyPR+nbagAAMaN1hclTZGGnxhpzgEJ8szkN5NGHpaU+0AAvIGEVmMXDp9aYSX5jSB"},"720":{"width":1280,"height":704,"reference_mp4":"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","live_keyframe":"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"}};
  const candidates = [
    { name: "auto", colorSpace: null },
    { name: "bt601-bt709", colorSpace: { matrix: "smpte170m", primaries: "bt709", transfer: "bt709", fullRange: false } },
    { name: "bt709", colorSpace: { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false } },
    { name: "bt601", colorSpace: { matrix: "smpte170m", primaries: "smpte170m", transfer: "smpte170m", fullRange: false } },
    { name: "frame-bt601-bt709", frame: true, colorSpace: { matrix: "smpte170m", primaries: "bt709", transfer: "bt709", fullRange: false } },
    { name: "frame-bt709", frame: true, colorSpace: { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false } },
    { name: "frame-bt601", frame: true, colorSpace: { matrix: "smpte170m", primaries: "smpte170m", transfer: "smpte170m", fullRange: false } },
    { name: "frame-bt601-srgb", frame: true, colorSpace: { matrix: "smpte170m", primaries: "bt709", transfer: "iec61966-2-1", fullRange: false } },
  ];
  const planeBuffers = [];
  async function copiedFrameBitmap(frame, colorSpace) {
    if (!frame.format || !/^(I420|I422|I444|NV12)/.test(frame.format)) throw new Error("Decoded YUV planes unavailable: " + frame.format);
    const visible = frame.visibleRect || { x: 0, y: 0, width: frame.codedWidth, height: frame.codedHeight };
    const options = { rect: { x: visible.x, y: visible.y, width: visible.width, height: visible.height } };
    const size = frame.allocationSize(options);
    const at = planeBuffers.findIndex(buffer => buffer.byteLength >= size);
    const buffer = at >= 0 ? planeBuffers.splice(at, 1)[0] : new Uint8Array(size);
    let copy = null;
    try {
      const layout = await frame.copyTo(buffer, options);
      // Rebuild a software-backed frame from unchanged YUV planes. Decoder
      // colorSpace hints are ignored by some hardware paths; frame metadata
      // on this new object is explicit and independent of that decoder.
      copy = new VideoFrame(buffer.subarray(0, size), {
        format: frame.format, codedWidth: visible.width, codedHeight: visible.height,
        displayWidth: frame.displayWidth, displayHeight: frame.displayHeight,
        timestamp: frame.timestamp, layout, colorSpace: { ...colorSpace },
      });
      return await createImageBitmap(copy);
    } finally {
      if (copy) copy.close();
      if (planeBuffers.length < 3) planeBuffers.push(buffer);
    }
  }
  const cache = new Map();
  let active = { choice: "auto", calibrated: false, reason: "not-started", scores: {} };
  function bytes(text) { return Uint8Array.from(atob(text), c => c.charCodeAt(0)); }
  function deadline(promise, ms, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + " timed out")), ms);
      Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
  }
  function samples(image) {
    const canvas = document.createElement("canvas"); canvas.width = 64; canvas.height = 32;
    const ctx = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
    ctx.imageSmoothingEnabled = false; ctx.drawImage(image, 0, 0, 64, 32);
    const data = ctx.getImageData(0, 0, 64, 32).data, out = [];
    for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) {
      const sum = [0, 0, 0]; let n = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const at = ((y * 16 + 8 + dy) * 64 + x * 16 + 8 + dx) * 4;
        for (let c = 0; c < 3; c++) sum[c] += data[at + c]; n++;
      }
      out.push(...sum.map(v => v / n));
    }
    return out;
  }
  async function nativeReference(fixture, token) {
    const video = document.createElement("video"); video.muted = true; video.playsInline = true; video.preload = "auto";
    video.style.cssText = "position:fixed;width:2px;height:2px;left:0;bottom:0;opacity:0;pointer-events:none";
    const url = URL.createObjectURL(new Blob([bytes(fixture.reference_mp4)], { type: "video/mp4" }));
    document.body.appendChild(video);
    try {
      await deadline(new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(new Error("MP4 reference unavailable")); video.src = url; video.load(); }), 1000, "MP4 reference");
      const frameDeadline = performance.now() + 300;
      while (performance.now() < frameDeadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        if (token.cancelled) throw new Error("calibration cancelled");
        const values = samples(video);
        if (Math.max(...values) >= 180 && Math.max(...values) - Math.min(...values) >= 100) return values;
      }
      throw new Error("MP4 reference frame not ready");
    } finally { video.pause(); video.removeAttribute("src"); video.load(); video.remove(); URL.revokeObjectURL(url); }
  }
  async function decodeReference(fixture, candidate, token) {
    let values = null, failure = null, format = null; const jobs = [];
    const decoder = new VideoDecoder({ output: frame => {
      if (token.cancelled || jobs.length) { frame.close(); return; }
      format = frame.format;
      jobs.push((async () => {
        let bitmap = null;
        try {
          if (candidate.frame) { bitmap = await copiedFrameBitmap(frame, candidate.colorSpace); values = samples(bitmap); }
          else values = samples(frame);
        } catch (error) { failure = error; }
        finally { if (bitmap) bitmap.close(); frame.close(); }
      })());
    }, error: error => { failure = error; } });
    try {
      const config = { codec: "avc1.640028", optimizeForLatency: true };
      if (candidate.colorSpace && !candidate.frame) config.colorSpace = candidate.colorSpace;
      decoder.configure(config);
      decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: 1, data: bytes(fixture.live_keyframe) }));
      await deadline(decoder.flush(), 700, "H264 reference");
      await deadline(Promise.all(jobs), 700, "YUV reference rendering");
      if (failure) throw failure;
      if (!values) throw new Error("No H264 reference frame");
      return { values, format };
    } finally { if (decoder.state !== "closed") decoder.close(); }
  }
  async function compare(fixture, token) {
    const reference = await nativeReference(fixture, token), scores = {}, valid = [];
    for (const candidate of candidates) {
      if (token.cancelled) throw new Error("calibration cancelled");
      try {
        const result = await decodeReference(fixture, candidate, token);
        const score = Math.sqrt(result.values.reduce((sum, v, i) => sum + (v - reference[i]) ** 2, 0) / reference.length);
        scores[candidate.name] = Math.round(score * 1000) / 1000; valid.push({ ...candidate, score, format: result.format });
      } catch (error) { /* A rejected candidate never changes codec fallback state. */ }
    }
    const automatic = valid.find(v => v.name === "auto");
    if (!automatic) throw new Error("Default H264 reference unavailable");
    valid.sort((a, b) => a.score - b.score); let best = valid[0];
    // Preserve the original decoder unless a measured improvement is clear.
    if (best.score > 5 || automatic.score - best.score < 0.5) best = automatic;
    return { choice: best.name, colorSpace: best.colorSpace, frame: Boolean(best.frame), calibrated: best.score <= 5, reason: best.score <= 5 ? "native-mp4-reference/" + (best.frame ? "frame-copy-" + best.format : "decoder") : "no-reference-match", scores };
  }
  async function prepare(width, height) {
    const band = Number(width) * Number(height) > 550000 ? "720" : "480";
    if (!cache.has(band)) cache.set(band, (async () => {
      const token = { cancelled: false };
      try {
        if (typeof VideoDecoder === "undefined") throw new Error("WebCodecs unavailable");
        return await deadline(compare(fixtures[band], token), 2000, "Preview color calibration");
      } catch (error) { return { choice: "auto", colorSpace: null, calibrated: false, reason: String(error.message || error).slice(0, 120), scores: {} }; }
      finally { token.cancelled = true; }
    })());
    active = { ...(await cache.get(band)), band };
    document.documentElement.dataset.previewColorProfile = active.choice;
    console.info("[preview-color]", report());
    return report();
  }
  function decoderConfig(base) { return active.colorSpace && !active.frame ? { ...base, colorSpace: { ...active.colorSpace } } : base; }
  function toBitmap(image) { return active.frame && typeof VideoFrame !== "undefined" && image instanceof VideoFrame ? copiedFrameBitmap(image, active.colorSpace) : createImageBitmap(image); }
  function report() { return { choice: active.choice, calibrated: active.calibrated, reason: active.reason, band: active.band || null, scores: { ...active.scores } }; }
  root.WearActPreviewColor = Object.freeze({ prepare, decoderConfig, toBitmap, report });
})(window);
