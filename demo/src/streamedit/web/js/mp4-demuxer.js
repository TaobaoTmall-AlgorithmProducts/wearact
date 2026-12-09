(function (root) {
  'use strict';
  const CACHE = 4 * 1024 * 1024, META = 32 * 1024 * 1024, MAX_SAMPLES = 1000000;
  const MAX_SAMPLE = 64 * 1024 * 1024, MAX_BOXES = 100000;
  function fail(message) { throw new Error('MP4: ' + message); }
  function check(ok, message) { if (!ok) fail(message); }
  function safe(n) { check(Number.isSafeInteger(n), 'integer overflow'); return n; }
  function us(n, scale) {
    const x = BigInt(n) * 1000000n, s = BigInt(scale);
    return safe(Number(x < 0n ? -((-x + s / 2n) / s) : (x + s / 2n) / s));
  }
  function abort() { const e = new Error('MP4 operation cancelled'); e.name = 'AbortError'; throw e; }
  class Reader {
    constructor(bytes, start = 0, end = bytes.length) {
      this.b = bytes; this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      this.p = start; this.end = end;
    }
    need(n) { check(Number.isSafeInteger(n) && n >= 0 && this.p + n <= this.end, 'truncated box'); }
    skip(n) { this.need(n); this.p += n; }
    u8() { this.need(1); return this.v.getUint8(this.p++); }
    u16() { this.need(2); const n = this.v.getUint16(this.p); this.p += 2; return n; }
    i16() { this.need(2); const n = this.v.getInt16(this.p); this.p += 2; return n; }
    u32() { this.need(4); const n = this.v.getUint32(this.p); this.p += 4; return n; }
    i32() { this.need(4); const n = this.v.getInt32(this.p); this.p += 4; return n; }
    u64() { return safe(this.u32() * 4294967296 + this.u32()); }
    i64() { return safe(this.i32() * 4294967296 + this.u32()); }
    duration64() { this.need(8); if (this.v.getUint32(this.p) === 0xffffffff && this.v.getUint32(this.p + 4) === 0xffffffff) { this.p += 8; return 0; } return this.u64(); }
    text(n) { this.need(n); let s = ''; while (n--) s += String.fromCharCode(this.u8()); return s; }
    full(versions = [0]) { const version = this.u8(), flags = this.u8() * 65536 + this.u16(); check(versions.includes(version), 'unsupported box version'); return { version, flags }; }
    done() { check(this.p === this.end, 'box count/size mismatch'); }
  }
  function reader(b) { return new Reader(b.bytes, b.start, b.end); }
  function boxes(bytes, start, end, budget, zeroPad = false) {
    const r = new Reader(bytes, start, end), out = [];
    while (r.p < end) {
      if (zeroPad && end - r.p < 8 && bytes.subarray(r.p, end).every(x => x === 0)) break;
      check(++budget.boxes <= MAX_BOXES, 'too many boxes');
      const pos = r.p; let size = r.u32(); const type = r.text(4);
      if (size === 1) size = r.u64(); else if (size === 0) size = end - pos;
      if (type === 'uuid') r.skip(16);
      check(size >= r.p - pos && size <= end - pos, 'invalid box size');
      out.push({ type, bytes, start: r.p, end: pos + size }); r.p = pos + size;
    }
    return out;
  }
  function children(b, budget) { return boxes(b.bytes, b.start, b.end, budget); }
  function one(list, type, required = true) {
    const found = list.filter(b => b.type === type);
    check(found.length <= 1 && (!required || found.length === 1), 'missing/duplicate ' + type);
    return found[0];
  }
  function reject(list, types) { for (const b of list) check(!types.includes(b.type), 'unsupported ' + b.type + ' (encryption/sample state)'); }
  function count(r, stride, max = MAX_SAMPLES) { const n = r.u32(); check(n <= max, 'excessive table count'); r.need(n * stride); return n; }
  function timeHeader(b) {
    const r = reader(b), h = r.full([0, 1]); check(h.flags === 0, 'invalid timing flags');
    r.skip(h.version ? 16 : 8); const scale = r.u32(); check(scale > 0, 'zero timescale');
    const duration = h.version ? r.duration64() : r.u32();
    r.need(b.type === 'mdhd' ? 4 : 80);
    return { scale, duration: !h.version && duration === 0xffffffff ? 0 : duration };
  }
  function trackHeader(b) {
    const r = reader(b), h = r.full([0, 1]); r.skip(h.version ? 16 : 8);
    const id = r.u32(); check(id > 0, 'invalid track id'); r.skip(4);
    if (h.version) r.duration64(); else r.u32();
    r.skip(16); const m = []; for (let i = 0; i < 9; i++) m.push(r.i32()); r.need(8);
    check(m[2] === 0 && m[5] === 0 && m[8] === 1073741824, 'unsupported projective matrix');
    const matrices = [[65536, 0, 0, 65536], [0, 65536, -65536, 0], [-65536, 0, 0, -65536], [0, -65536, 65536, 0]];
    const rotation = matrices.findIndex(v => v.every((n, i) => n === [m[0], m[1], m[3], m[4]][i]));
    check(rotation >= 0, 'unsupported mirrored/scaled rotation matrix'); return { id, rotation: rotation * 90 };
  }
  const hex = n => n.toString(16).padStart(2, '0');
  function configuration(stsd, budget) {
    const r = reader(stsd); check(r.full().flags === 0, 'invalid stsd flags');
    check(r.u32() === 1, 'unsupported multiple sample descriptions');
    const entries = boxes(r.b, r.p, r.end, budget); check(entries.length === 1, 'invalid stsd entry count');
    const e = entries[0], v = reader(e); check(['avc1', 'avc3', 'hvc1', 'hev1', 'av01', 'vp09'].includes(e.type), 'unsupported codec ' + e.type);
    v.skip(6); check(v.u16() === 1, 'unsupported external data reference'); v.skip(16);
    const codedWidth = v.u16(), codedHeight = v.u16(); check(codedWidth && codedHeight, 'invalid coded dimensions'); v.skip(50);
    // QuickTime sample entries may end with a 4-byte zero terminator.
    const ex = boxes(v.b, v.p, v.end, budget, true); reject(ex, ['sinf', 'encv', 'uuid']);
    const name = { avc1: 'avcC', avc3: 'avcC', hvc1: 'hvcC', hev1: 'hvcC', av01: 'av1C', vp09: 'vpcC' }[e.type];
    const b = one(ex, name), d = b.bytes.slice(b.start, b.end); let codec;
    if (name === 'avcC') {
      const q = new Reader(d); check(q.u8() === 1, 'unsupported avcC version'); q.skip(3);
      check((q.u8() & 3) !== 2, 'unsupported AVC NAL length'); const n = q.u8() & 31;
      for (let i = 0; i < n; i++) { const len = q.u16(); check(len > 0, 'empty AVC SPS'); q.skip(len); }
      const pps = q.u8(); for (let i = 0; i < pps; i++) { const len = q.u16(); check(len > 0, 'empty AVC PPS'); q.skip(len); }
      if (q.p < q.end) {
        check([100, 110, 122, 144, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(d[1]), 'invalid AVC extension');
        q.skip(3); const nExt = q.u8(); for (let i = 0; i < nExt; i++) q.skip(q.u16());
        // Tolerate zero padding some encoders append after the SPS extensions.
        while (q.p < q.end && d[q.p] === 0) q.p++;
      }
      q.done(); codec = e.type + '.' + [...d.slice(1, 4)].map(hex).join('');
    } else if (name === 'hvcC') {
      const q = new Reader(d); q.need(23); check(d[0] === 1 && (d[21] & 3) !== 2, 'unsupported hvcC');
      let compat = 0, bits = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(2);
      for (let i = 0; i < 32; i++) { compat = compat * 2 + (bits & 1); bits >>>= 1; }
      let last = 11; while (last >= 6 && d[last] === 0) last--;
      codec = e.type + '.' + ['', 'A', 'B', 'C'][d[1] >> 6] + (d[1] & 31) + '.' + compat.toString(16).toUpperCase() + '.' + ((d[1] & 32) ? 'H' : 'L') + d[12];
      for (let i = 6; i <= last; i++) codec += '.' + hex(d[i]).toUpperCase();
      q.skip(22); const arrays = q.u8(); for (let i = 0; i < arrays; i++) { q.u8(); const n = q.u16(); for (let j = 0; j < n; j++) { const len = q.u16(); check(len > 0, 'empty HEVC NAL'); q.skip(len); } } q.done();
    } else if (name === 'av1C') {
      check(d.length >= 4 && d[0] === 0x81 && (d[1] >> 5) <= 2 && (d[1] & 31) <= 23 && !(d[3] & 0xe0), 'unsupported av1C');
      check(!(d[2] & 32) || !!(d[2] & 64), 'invalid AV1 bit depth');
      codec = 'av01.' + (d[1] >> 5) + '.' + String(d[1] & 31).padStart(2, '0') + ((d[2] & 128) ? 'H' : 'M') + '.' + ((d[2] & 64) ? ((d[2] & 32) ? '12' : '10') : '08');
    } else {
      const q = new Reader(d); check(q.full([1]).flags === 0, 'unsupported vpcC'); q.need(8);
      const profile = q.u8(), level = q.u8(), packed = q.u8(), depth = packed >> 4, chroma = (packed >> 1) & 7;
      check(profile <= 3 && [10, 11, 20, 21, 30, 31, 40, 41, 50, 51, 52, 60, 61, 62].includes(level) && [8, 10, 12].includes(depth) && chroma <= 3, 'unsupported VP9 configuration');
      const fields = [profile, level, depth, chroma, q.u8(), q.u8(), q.u8(), packed & 1];
      check([1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 22].includes(fields[4]) && [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].includes(fields[5]) && [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].includes(fields[6]), 'unsupported VP9 color configuration');
      const init = q.u16(); check(init === 0, 'unsupported VP9 initialization data'); q.done();
      codec = 'vp09.' + fields.map(n => String(n).padStart(2, '0')).join('.');
    }
    return Object.assign({ codec, codedWidth, codedHeight }, name === 'vpcC' ? {} : { description: d });
  }
  function sizes(b) {
    const r = reader(b); check(r.full().flags === 0, 'invalid size flags'); let fixed = 0, field = 0;
    if (b.type === 'stsz') fixed = r.u32(); else { r.skip(3); field = r.u8(); check([4, 8, 16].includes(field), 'unsupported stz2 field size'); }
    const n = r.u32(); check(n <= MAX_SAMPLES, 'too many samples');
    r.need(fixed ? 0 : b.type === 'stsz' ? n * 4 : Math.ceil(n * field / 8));
    const out = new Array(n); let packed;
    for (let i = 0; i < n; i++) {
      const size = fixed || (b.type === 'stsz' ? r.u32() : field === 16 ? r.u16() : field === 8 ? r.u8() : (i % 2 ? packed & 15 : (packed = r.u8()) >> 4));
      check(size > 0 && size <= MAX_SAMPLE, 'invalid/oversized sample'); out[i] = size;
    }
    r.done(); return out;
  }
  function runs(b, n, composition = false) {
    const r = reader(b), h = r.full(composition ? [0, 1] : [0]); check(h.flags === 0, 'invalid sample timing flags');
    const k = count(r, 8), out = new Array(n); let pos = 0;
    for (let i = 0; i < k; i++) {
      const c = r.u32(), value = composition && h.version === 1 ? r.i32() : r.u32();
      check(c > 0 && c <= n - pos && (composition || value > 0), 'invalid timing run'); out.fill(value, pos, pos + c); pos += c;
    }
    check(pos === n, 'sample timing count mismatch'); r.done(); return out;
  }
  function classic(stbl, budget) {
    reject(stbl, ['senc', 'saiz', 'saio', 'sbgp', 'sgpd', 'stsh', 'uuid']);
    const sz = one(stbl, 'stsz', false), z = one(stbl, 'stz2', false); check(!!sz !== !!z, 'missing/duplicate sample sizes');
    const ss = sizes(sz || z), n = ss.length, dt = runs(one(stbl, 'stts'), n);
    const ctbox = one(stbl, 'ctts', false), ct = ctbox ? runs(ctbox, n, true) : null;
    const stco = one(stbl, 'stco', false), co64 = one(stbl, 'co64', false); check(!!stco !== !!co64, 'missing/duplicate chunk offsets');
    const c = reader(stco || co64); check(c.full().flags === 0, 'invalid chunk offset flags'); const nc = count(c, co64 ? 8 : 4);
    const offsets = new Array(nc); for (let i = 0; i < nc; i++) offsets[i] = co64 ? c.u64() : c.u32(); c.done();
    const sc = reader(one(stbl, 'stsc')); check(sc.full().flags === 0, 'invalid stsc flags'); const nr = count(sc, 12), map = [];
    for (let i = 0; i < nr; i++) {
      const first = sc.u32(), per = sc.u32(), desc = sc.u32();
      check(first > 0 && first <= nc && per > 0 && per <= n && desc === 1 && (!i ? first === 1 : first > map[i - 1].first), 'invalid stsc/sample description change'); map.push({ first, per });
    }
    sc.done(); check(n ? nc > 0 && nr > 0 : nc === 0 && nr === 0, 'chunk/sample count mismatch');
    const syncBox = one(stbl, 'stss', false), sync = syncBox ? new Set() : null;
    if (syncBox) {
      const r = reader(syncBox); check(r.full().flags === 0, 'invalid sync flags'); const k = count(r, 4); let last = 0;
      for (let i = 0; i < k; i++) { const x = r.u32(); check(x > last && x <= n, 'invalid sync sample'); sync.add(x - 1); last = x; } r.done();
    }
    const out = []; let pos = 0, mi = 0, dts = 0;
    for (let i = 0; i < nc; i++) {
      while (mi + 1 < nr && map[mi + 1].first <= i + 1) mi++;
      let offset = offsets[i]; check(map[mi].per <= n - pos, 'stsc exceeds sample count');
      for (let j = 0; j < map[mi].per; j++, pos++) {
        out.push({ offset, size: ss[pos], dts, cts: safe(dts + (ct ? ct[pos] : 0)), ticks: dt[pos], key: !sync || sync.has(pos) });
        offset = safe(offset + ss[pos]); dts = safe(dts + dt[pos]);
      }
    }
    check(pos === n, 'stsc sample count mismatch'); return { samples: out, end: dts };
  }
  function edits(edts, movieScale, mediaScale, duration, budget, fragmentEnd) {
    if (!edts) return { duration: us(duration, mediaScale) / 1000000, timeline: [{ start: 0, end: us(duration, mediaScale), mediaStart: 0 }] };
    const r = reader(one(children(edts, budget), 'elst')), h = r.full([0, 1]); check(h.flags === 0, 'invalid edit flags');
    const n = count(r, h.version ? 20 : 12, 10000); check(n > 0, 'empty edit list');
    const timeline = []; let time = 0, previousEnd = null;
    for (let i = 0; i < n; i++) {
      const length = h.version ? r.u64() : r.u32(), media = h.version ? r.i64() : r.i32();
      check(r.i16() === 1 && r.i16() === 0, 'unsupported edit rate (only 1 supported)');
      check(media >= -1, 'invalid edit');
      if (media !== -1) {
        check(previousEnd === null || BigInt(media) * BigInt(movieScale) >= previousEnd, 'unsupported backward/overlapping media edit');
        previousEnd = BigInt(media) * BigInt(movieScale) + BigInt(length) * BigInt(mediaScale);
      }
      if (length === 0) {
        check(fragmentEnd !== null && i === n - 1 && media >= 0 && media < fragmentEnd, 'unsupported zero-length edit');
        const start = us(time, movieScale), end = safe(start + us(fragmentEnd - media, mediaScale));
        timeline.push({ start, end, mediaStart: us(media, mediaScale) });
        r.done(); return { duration: end / 1000000, timeline };
      }
      const end = safe(time + length); timeline.push({ start: us(time, movieScale), end: us(end, movieScale), mediaStart: media === -1 ? null : us(media, mediaScale) }); time = end;
    }
    r.done(); return { duration: us(time, movieScale) / 1000000, timeline };
  }
  function fragment(moof, absolute, track, defaults, state, budget) {
    const list = children(moof, budget); reject(list, ['uuid']);
    const mf = reader(one(list, 'mfhd')); check(mf.full().flags === 0, 'invalid mfhd flags'); mf.u32(); mf.done();
    const trafs = list.filter(b => b.type === 'traf');
    for (let ti = 0; ti < trafs.length; ti++) {
      const bs = children(trafs[ti], budget), f = reader(one(bs, 'tfhd')), h = f.full();
      check(!(h.flags & ~0x03003b), 'unsupported tfhd flags'); const id = f.u32();
      if (id !== track) continue;
      reject(bs, ['senc', 'saiz', 'saio', 'sbgp', 'sgpd', 'uuid']); check(defaults, 'missing trex for video fragments');
      check(!(h.flags & 0x010000), 'unsupported duration-is-empty fragment');
      check(!((h.flags & 1) && (h.flags & 0x020000)), 'conflicting fragment base flags');
      check((h.flags & 0x020001) || ti === 0, 'unsupported implicit cross-track fragment base');
      const base = h.flags & 1 ? f.u64() : absolute;
      const desc = h.flags & 2 ? f.u32() : defaults.desc; check(desc === 1, 'unsupported fragment sample description change');
      const duration = h.flags & 8 ? f.u32() : defaults.duration, size = h.flags & 16 ? f.u32() : defaults.size, flags = h.flags & 32 ? f.u32() : defaults.flags; f.done();
      const tfdt = one(bs, 'tfdt', false); let dts;
      if (tfdt) { const t = reader(tfdt), v = t.full([0, 1]); check(v.flags === 0, 'invalid tfdt flags'); dts = v.version ? t.u64() : t.u32(); t.done(); }
      else { check(state.haveTime, 'unsupported first fragment without tfdt'); dts = state.end; }
      const truns = bs.filter(b => b.type === 'trun'); check(truns.length > 0, 'missing trun'); let offset = base;
      for (const b of truns) {
        const r = reader(b), v = r.full([0, 1]); check(!(v.flags & ~0xf05) && !((v.flags & 4) && (v.flags & 0x400)), 'unsupported trun flags');
        const stride = [0x100, 0x200, 0x400, 0x800].filter(x => v.flags & x).length * 4;
        const n = r.u32(); check(n <= MAX_SAMPLES - state.samples.length, 'too many fragment samples');
        if (v.flags & 1) offset = safe(base + r.i32()); const firstFlags = v.flags & 4 ? r.u32() : flags; r.need(n * stride);
        for (let i = 0; i < n; i++) {
          const dt = v.flags & 0x100 ? r.u32() : duration, sz = v.flags & 0x200 ? r.u32() : size;
          const fl = v.flags & 0x400 ? r.u32() : i === 0 ? firstFlags : flags;
          const ct = v.flags & 0x800 ? (v.version ? r.i32() : r.u32()) : 0;
          check(dt > 0 && sz > 0 && sz <= MAX_SAMPLE && ((fl >>> 24) & 3) !== 3, 'invalid fragment sample defaults/flags');
          state.samples.push({ offset, size: sz, dts, cts: safe(dts + ct), ticks: dt, key: !(fl & 0x10000) && ((fl >>> 24) & 3) !== 1 });
          offset = safe(offset + sz); dts = safe(dts + dt);
        }
        r.done();
      }
      state.end = dts; state.haveTime = true;
    }
  }
  async function open(file, { isCurrent = () => true } = {}) {
    check(file && Number.isSafeInteger(file.size) && file.size >= 8 && typeof file.slice === 'function', 'invalid File');
    check(typeof isCurrent === 'function', 'invalid cancellation callback');
    let closed = false, cache = null, queue = Promise.resolve();
    const current = () => { if (closed || !isCurrent()) abort(); };
    async function read(start, length) {
      current(); check(start >= 0 && length >= 0 && safe(start + length) <= file.size, 'read outside file');
      const data = new Uint8Array(await file.slice(start, start + length).arrayBuffer()); current(); check(data.length === length, 'short file read'); return data;
    }
    const budget = { boxes: 0 }, mdats = [], moofs = []; let moov, metadata = 0;
    for (let pos = 0; pos < file.size;) {
      current(); check(++budget.boxes <= MAX_BOXES, 'too many top-level boxes');
      const h = new Reader(await read(pos, 8)); let size = h.u32(); const type = h.text(4); let header = 8;
      if (size === 1) { size = new Reader(await read(pos + 8, 8)).u64(); header = 16; } else if (size === 0) size = file.size - pos;
      if (type === 'uuid') header += 16;
      check(size >= header && size <= file.size - pos, 'invalid top-level box size');
      if (type === 'mdat') mdats.push({ start: pos + header, end: pos + size });
      if (type === 'moov' || type === 'moof') {
        metadata += size - header; check(metadata <= META, 'metadata exceeds 32 MiB limit');
        const bytes = await read(pos + header, size - header), b = { type, bytes, start: 0, end: bytes.length };
        if (type === 'moov') { check(!moov, 'duplicate moov'); moov = b; } else moofs.push({ b, pos });
      }
      pos += size;
    }
    check(moov && mdats.length, 'missing moov/mdat');
    const top = children(moov, budget), movie = timeHeader(one(top, 'mvhd')); let selected;
    const ids = new Set();
    for (const trak of top.filter(b => b.type === 'trak')) {
      const ts = children(trak, budget), mdia = children(one(ts, 'mdia'), budget), handler = reader(one(mdia, 'hdlr'));
      check(handler.full().flags === 0, 'invalid hdlr flags'); handler.skip(4); const type = handler.text(4); handler.need(12);
      if (type !== 'vide') continue;
      check(!selected, 'unsupported multiple video tracks'); const tk = trackHeader(one(ts, 'tkhd'));
      check(!ids.has(tk.id), 'duplicate video track id'); ids.add(tk.id);
      const media = timeHeader(one(mdia, 'mdhd')), minf = children(one(mdia, 'minf'), budget);
      const dinf = one(minf, 'dinf', false);
      if (dinf) {
        const dr = reader(one(children(dinf, budget), 'dref')); check(dr.full().flags === 0 && dr.u32() === 1, 'unsupported data references');
        const refs = boxes(dr.b, dr.p, dr.end, budget); check(refs.length === 1 && ['url ', 'alis'].includes(refs[0].type), 'unsupported data reference');
        // QuickTime .mov uses a self-contained 'alis' entry (flags=1) instead of 'url '.
        const url = reader(refs[0]); check(url.full().flags === 1, 'unsupported external media'); if (refs[0].type === 'url ') url.done();
      }
      const stbl = children(one(minf, 'stbl'), budget), config = configuration(one(stbl, 'stsd'), budget), base = classic(stbl, budget);
      selected = { ...tk, media, config, base, edts: one(ts, 'edts', false) };
    }
    check(selected, 'no video track');
    let defaults; const mvex = one(top, 'mvex', false);
    if (mvex) {
      const seen = new Set(); for (const b of children(mvex, budget).filter(b => b.type === 'trex')) {
        const r = reader(b); check(r.full().flags === 0, 'invalid trex flags'); const id = r.u32(); check(!seen.has(id), 'duplicate trex'); seen.add(id);
        const d = { desc: r.u32(), duration: r.u32(), size: r.u32(), flags: r.u32() }; r.done(); if (id === selected.id) defaults = d;
      }
    }
    const state = { samples: selected.base.samples, end: selected.base.end, haveTime: selected.base.samples.length > 0 };
    for (const f of moofs) { current(); fragment(f.b, f.pos, selected.id, defaults, state, budget); }
    check(state.samples.length > 0, 'no video samples'); state.samples.sort((a, b) => a.dts - b.dts);
    let mediaEnd = 0, previous = 0, range = 0;
    const byOffset = state.samples.slice().sort((a, b) => a.offset - b.offset);
    for (const s of byOffset) {
      check(s.offset >= previous, 'overlapping sample data'); const end = safe(s.offset + s.size);
      while (range < mdats.length && mdats[range].end <= s.offset) range++;
      check(range < mdats.length && s.offset >= mdats[range].start && end <= mdats[range].end, 'sample outside mdat'); previous = end;
    }
    previous = -1;
    const samples = state.samples.map(s => {
      check(s.dts >= previous, 'overlapping fragment decode times'); previous = safe(s.dts + s.ticks); mediaEnd = Math.max(mediaEnd, previous, safe(s.cts + s.ticks));
      const duration = us(s.ticks, selected.media.scale); check(duration > 0, 'sample duration below microsecond precision');
      return { offset: s.offset, size: s.size, timestamp: us(s.cts, selected.media.scale), duration, key: s.key };
    });
    const videoDuration = Math.max(selected.media.duration, mediaEnd);
    const presentation = edits(selected.edts, movie.scale, selected.media.scale, videoDuration, budget, moofs.length ? mediaEnd : null);
    moofs.length = 0; current();
    function close() { closed = true; cache = null; }
    function readChunk(index) {
      const job = queue.then(async () => {
        current(); check(Number.isInteger(index) && index >= 0 && index < samples.length, 'invalid sample index');
        const s = samples[index], end = s.offset + s.size;
        if (cache && s.offset >= cache.start && end <= cache.start + cache.data.length) return cache.data.slice(s.offset - cache.start, end - cache.start);
        cache = null;
        if (s.size > CACHE) return read(s.offset, s.size);
        let lo = 0, hi = mdats.length;
        while (lo < hi) { const mid = (lo + hi) >>> 1; if (mdats[mid].end <= s.offset) lo = mid + 1; else hi = mid; }
        const data = await read(s.offset, Math.min(CACHE, mdats[lo].end - s.offset));
        cache = { start: s.offset, data }; return data.slice(0, s.size);
      });
      queue = job.then(() => undefined, () => undefined); return job;
    }
    return { samples, config: selected.config, duration: presentation.duration, rotation: selected.rotation, timeline: presentation.timeline, readChunk, close };
  }
  const api = { open };
  root.Mp4Demuxer = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
