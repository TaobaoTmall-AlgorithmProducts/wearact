(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CaptureGeometry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';
  // The keys are H/W, and each size is [H, W], matching training.
  const buckets = {
    '720': {'1.818':[1280,704], '1.346':[1120,832], '1.0':[960,960], '0.743':[832,1120], '0.55':[704,1280]},
    '480': {'1.733':[832,480], '1.353':[736,544], '1.0':[640,640], '0.739':[544,736], '0.577':[480,832]}
  };
  // Native mode: keep the camera's own aspect ratio, fit it inside the 720p
  // (or 480p) box, and pick the largest 32-pixel-grid size whose aspect stays
  // within 1.5% of the captured ratio (32-pixel steps cannot represent every
  // ratio exactly). The grid keeps the latent resolution even for the DiT.
  const nativeBox = {'720':[1280,720], '480':[832,480]};
  function preset(defaults) {
    return Math.max(Number(defaults.width)||840, Number(defaults.height)||480) >= 960 ? '720' : '480';
  }
  function originalSize(defaults, width, height) {
    const w=Number(width)||0, h=Number(height)||0;
    if (!(w>0&&h>0)) return null;
    const box=nativeBox[preset(defaults)];
    const landscape=w>=h, ratio=w/h;
    // Never upscale, and never exceed the 720p box.
    const limitW=Math.min(landscape?box[0]:box[1], Math.max(32,Math.floor(w/32)*32));
    const limitH=Math.min(landscape?box[1]:box[0], Math.max(32,Math.floor(h/32)*32));
    let best=null, fallback=null;
    for (let th=32; th<=limitH; th+=32) {
      for (let tw=32; tw<=limitW; tw+=32) {
        if ((tw>=th)!==landscape) continue;
        const err=Math.abs(tw/th-ratio)/ratio, area=tw*th;
        if (!fallback || err<fallback.err || (err===fallback.err && area>fallback.area)) {
          fallback={width:tw,height:th,err,area};
        }
        if (err<=0.015 && (!best || area>best.area)) {
          best={width:tw,height:th,area};
        }
      }
    }
    if (best) return {width:best.width,height:best.height};
    return {width:fallback.width,height:fallback.height};
  }
  function cameraSize(defaults, orientation) {
    if (orientation === 'landscape') {
      return preset(defaults) === '720' ? {width:1280,height:704} : {width:832,height:480};
    }
    const a=Number(defaults.width)||840, b=Number(defaults.height)||480;
    return {width:Math.min(a,b),height:Math.max(a,b)};
  }
  function videoSize(defaults, width, height) {
    if (!(width>0 && height>0)) throw new Error('Video dimensions are not available');
    const table=buckets[preset(defaults)], ratio=height/width;
    const key=Object.keys(table).reduce((best,k)=>Math.abs(Number(k)-ratio)<Math.abs(Number(best)-ratio)?k:best);
    return {width:table[key][1],height:table[key][0],ratioKey:key};
  }
  function coverRect(sw,sh,tw,th) {
    if (![sw,sh,tw,th].every(v=>Number.isFinite(v)&&v>0)) throw new Error('Invalid capture dimensions');
    const scale=Math.max(tw/sw,th/sh), width=tw/scale, height=th/scale;
    return {x:(sw-width)/2,y:(sh-height)/2,width,height};
  }
  // The same effective source crop drives capture, preview and quality advice.
  function capturePlan(sourceWidth,sourceHeight,targetWidth,targetHeight) {
    const crop=coverRect(sourceWidth,sourceHeight,targetWidth,targetHeight);
    const scale=targetWidth/crop.width;
    return {sourceWidth,sourceHeight,targetWidth,targetHeight,crop,scale,needsUpscale:scale>1+1e-6};
  }
  return {buckets,preset,originalSize,cameraSize,videoSize,coverRect,capturePlan};
});
