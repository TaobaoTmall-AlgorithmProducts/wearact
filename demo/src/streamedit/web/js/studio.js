
let lastServerError = "";
const SERVER_DEFAULTS = window.WEARACT_SERVER_DEFAULTS || {};
let cameraOrientation = "portrait";
let cameraOrientationBusy = false;

// Same-origin cross-tab camera lease. A new tab claims the default camera and
// the current holder stops its tracks before the claimant calls getUserMedia.
// Claims for a different concrete deviceId are ignored so two cameras can be
// used side by side. Storage events are a fallback when BroadcastChannel is
// unavailable.
const CAMERA_LEASE_KEY = "streamedit.camera.lease.v1";
const CAMERA_LEASE_SIGNAL_KEY = "streamedit.camera.signal.v1";
const CAMERA_LEASE_CHANNEL = "streamedit-camera-lease";
const CAMERA_DEVICE_HINT = (window.location && window.location.search)
  ? (new URLSearchParams(window.location.search).get("camera_device_id") || null)
  : null;
const CAMERA_TAB_ID = (window.crypto && crypto.randomUUID)
  ? crypto.randomUUID()
  : ("tab-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2));
const cameraLeaseChannel = (typeof BroadcastChannel === "function")
  ? new BroadcastChannel(CAMERA_LEASE_CHANNEL) : null;
let cameraLeaseSeq = 0;
let cameraLeaseAck = null;
let cameraLeaseClaim = null;
let cameraLeaseHoldClaim = null;
let cameraLeaseYielding = false;
let cameraLeaseGeneration = 0;
const cameraLeaseSeen = new Set();

function readCameraLease() {
  try {
    const raw = localStorage.getItem(CAMERA_LEASE_KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && value.tabId ? value : null;
  } catch (error) {
    return null;
  }
}

function writeCameraLease(record) {
  try { localStorage.setItem(CAMERA_LEASE_KEY, JSON.stringify(record)); } catch (error) {}
}

function clearCameraLease() {
  try {
    const current = readCameraLease();
    if (!current || current.tabId === CAMERA_TAB_ID) localStorage.removeItem(CAMERA_LEASE_KEY);
  } catch (error) {}
}

function postCameraLease(message) {
  const payload = Object.assign({}, message, {
    id: CAMERA_TAB_ID + ":" + (++cameraLeaseSeq),
    ts: Date.now()
  });
  try { if (cameraLeaseChannel) cameraLeaseChannel.postMessage(payload); } catch (error) {}
  try { localStorage.setItem(CAMERA_LEASE_SIGNAL_KEY, JSON.stringify(payload)); } catch (error) {}
  return payload;
}

function cameraDeviceId() {
  if (!stream) return CAMERA_DEVICE_HINT;
  const track = stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
  const settings = track && track.getSettings ? track.getSettings() : {};
  return settings.deviceId || CAMERA_DEVICE_HINT || null;
}

function leaseConflicts(ownerDeviceId) {
  const mine = cameraDeviceId();
  return !(mine && ownerDeviceId && mine !== ownerDeviceId);
}

function releaseCameraStream() {
  if (stream) {
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch (error) {}
    }
  }
  stream = null;
  cameraTrackFps = null;
  try { camera.srcObject = null; } catch (error) {}
  updateMetrics();
  updateCropMask();
}

function releaseCameraLease() {
  clearCameraLease();
  postCameraLease({ type: "release", tabId: CAMERA_TAB_ID, deviceId: null });
}

function yieldCameraToPeer(message) {
  if (cameraLeaseYielding) return;
  cameraLeaseYielding = true;
  cameraLeaseGeneration += 1;
  if (cameraLeaseAck) {
    cameraLeaseAck.resolve();
    cameraLeaseAck = null;
  }
  const deviceId = cameraDeviceId();
  stopActiveRun();
  startingRun = false;
  sessionGranted = false;
  finalizeIsForResult = false;
  cameraStopRequested = false;
  releaseCameraStream();
  setSendBusy(false, t("camera_taken_over"));
  showCameraOverlay(true);
  showOutputIdle(true);
  showOutputToast(t("camera_taken_over"), 6000);
  postCameraLease({
    type: "released",
    tabId: CAMERA_TAB_ID,
    to: message.tabId,
    claimId: message.id,
    deviceId
  });
}

function handleCameraLease(message) {
  if (!message || message.tabId === CAMERA_TAB_ID || !message.id ||
      cameraLeaseSeen.has(message.id)) return;
  cameraLeaseSeen.add(message.id);
  if (cameraLeaseSeen.size > 500) cameraLeaseSeen.clear();
  if (message.type === "claim") {
    if (usingVideoFile) return;
    if (!leaseConflicts(message.deviceId)) return;
    if (stream && (startingRun || sessionGranted || finalizeIsForResult)) {
      postCameraLease({ type: "busy", tabId: CAMERA_TAB_ID, to: message.tabId, claimId: message.id });
      return;
    }
    if (stream) {
      yieldCameraToPeer(message);
      return;
    }
    const own = cameraLeaseHoldClaim;
    if (!own) return;
    const peerWins = message.ts > own.ts ||
      (message.ts === own.ts && message.tabId > CAMERA_TAB_ID);
    if (peerWins) yieldCameraToPeer(message);
    return;
  }
  if (message.type === "busy" && cameraLeaseAck && message.to === CAMERA_TAB_ID &&
      message.claimId === cameraLeaseAck.claimId) {
    cameraLeaseAck.resolve(false);
    return;
  }
  if (message.type === "released") {
    if (cameraLeaseAck && message.to === CAMERA_TAB_ID &&
        message.claimId === cameraLeaseAck.claimId) {
      cameraLeaseAck.resolve();
    }
    return;
  }
  if (message.type === "release") {
    const current = readCameraLease();
    if (current && current.tabId === message.tabId) {
      try { localStorage.removeItem(CAMERA_LEASE_KEY); } catch (error) {}
    }
  }
}

function waitForCameraLeaseRelease(claim, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (available = true) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (cameraLeaseAck && cameraLeaseAck.claimId === claim.id) {
        cameraLeaseAck = null;
      }
      resolve(available);
    };
    const timer = setTimeout(finish, timeoutMs);
    cameraLeaseAck = { claimId: claim.id, resolve: finish };
  });
}

async function ensureCameraExclusive() {
  if (usingVideoFile || stream) return ensureCamera();
  if (cameraLeaseClaim) return cameraLeaseClaim;
  cameraLeaseClaim = (async () => {
    cameraLeaseYielding = false;
    const generation = ++cameraLeaseGeneration;
    const claim = postCameraLease({
      type: "claim",
      tabId: CAMERA_TAB_ID,
      deviceId: cameraDeviceId() || CAMERA_DEVICE_HINT
    });
    cameraLeaseHoldClaim = claim;
    try {
      if (!await waitForCameraLeaseRelease(claim, 500)) throw new Error(t("camera_in_use"));
      writeCameraLease({ tabId: CAMERA_TAB_ID, ts: claim.ts, deviceId: claim.deviceId || null });
      if (generation !== cameraLeaseGeneration) {
        throw new Error("Camera is in use by another tab");
      }
      const result = await ensureCamera();
      if (generation !== cameraLeaseGeneration) {
        releaseCameraStream();
        throw new Error("Camera is in use by another tab");
      }
      return result;
    } catch (error) {
      if (generation === cameraLeaseGeneration) {
        postCameraLease({ type: "release", tabId: CAMERA_TAB_ID, deviceId: claim.deviceId });
      }
      clearCameraLease();
      throw error;
    } finally {
      cameraLeaseHoldClaim = null;
      cameraLeaseClaim = null;
    }
  })();
  return cameraLeaseClaim;
}

if (cameraLeaseChannel) {
  cameraLeaseChannel.addEventListener("message", (event) => handleCameraLease(event.data));
}
window.addEventListener("storage", (event) => {
  if (event.key !== CAMERA_LEASE_SIGNAL_KEY || !event.newValue) return;
  try { handleCameraLease(JSON.parse(event.newValue)); } catch (error) {}
});
window.addEventListener("pagehide", () => {
  clearCameraLease();
  postCameraLease({ type: "release", tabId: CAMERA_TAB_ID, deviceId: cameraDeviceId() });
});

const I18N = {
  zh: {
    studio_title: "让每一帧，都穿出新意。", studio_subtitle: "选择画面与服饰，让新的造型自然发生。", studio_workspace: "实时试衣工作台", studio_style: "服饰与指令", studio_style_hint: "一张参考图，开启全新造型。", studio_reference: "参考服饰", studio_prompt: "换装要求", studio_prompt_hint: "服饰描述将自动填入，你也可以补充细节。", studio_generate: "开始试衣", studio_generating: "正在处理", studio_ready: "准备开始", studio_settings: "高级设置", studio_output_hint: "同一段动作，全新的穿搭。", studio_idle_title: "新的造型，从这里开始", studio_idle_hint: "开启摄像头或上传视频，再选择一件喜欢的服饰。", studio_source_hint: "从镜头开始", studio_footer: "为动作而生，随风格而变。", studio_gallery: "或从衣橱中选择", studio_session: "试衣预览", studio_camera_note: "仅采集画面，不录制声音。",

    tagline: "参考图实时换装",
    src_title: "原始画面",
    out_title: "换装结果",
    seg_camera: "摄像头",
    camera_aspect_portrait: "竖屏",
    camera_aspect_landscape: "横屏",
    camera_aspect_original: "原始尺寸",
    camera_stop: "终止",
    camera_stopping: "正在终止…",
    camera_stopped: "本次换装已终止，可下载",
    camera_stopped_partial: "已终止，可下载已完成的部分结果",
    camera_stop_failed: "本次录制没有可下载的结果",
    camera_stop_timeout: "等待录制保存超时，请重新开始",
    seg_video: "上传视频",
    upload_reference: "上传服饰参考图",
    upload_reference_hint: "随时上传，替换当前参考图",
    garment_selection_locked: "试衣中，请先点击终止再更换服饰",
    start_camera: "开启摄像头",
    camera_hint: "上传参考服装图，开始实时换装",
    output_img_alt: "换装输出",
    wardrobe_title: "衣橱",
    wardrobe_hint: "挑选参考服饰，轻松切换造型。",
    wardrobe_browse: "浏览下方衣橱 ↓",
    fullscreen_compare: "对比模式",
    output_fullscreen: "全屏查看",
    output_exit_fullscreen: "退出全屏",
    download_done: "✨ 换装完成 · 下载",
    download_choice_title: "选择下载内容",
    download_choice_hint: "选择一种保存方式",
    download_comparison: "拼接对比视频",
    download_comparison_hint: "输入视频、参考图与输出视频并排展示。",
    download_assets: "独立素材",
    download_assets_hint: "包含录制的输入视频、参考图及输出视频，解压后分别保存。",
    download_cancel: "取消",
    wait_edit_cmd: "等待参考服装图",
    face_camera: "请正对摄像头",
    prof_title: "性能分析（各阶段耗时 · 开启会略降性能）",
    prompt_ph: "可选：补充换装要求",
    need_reference: "请先上传参考服装图或选择换装例子",
    caption_running: "正在标注服饰图片，请稍候…",
    caption_done: "服饰标注完成；短描述跟随界面语言，可在输入框修改换装要求。",
    caption_failed: "服饰描述生成失败，请重试或手动填写换装要求。",
    caption_non_json: "标注接口未返回 JSON，请检查代理路由、登录状态、上传大小限制或超时。",
    caption_invalid_json: "标注接口返回的 JSON 无法解析。",
    caption_retry: "重新标注",
    caption_details: "服饰标注（短描述）",
    caption_image_time: "图片预览（读取→显示）",
    caption_first_token_time: "后台首字（输入→首字）",
    caption_upstream_time: "上游 API 首字",
    caption_total_time: "后台总耗时",
    default_tryon_prompt: "让视频中人物换上[image1]中的服装，保持原有的动作、表情和背景不变。",
    net_label: "网络延迟",
    disp_label: "显示延迟",
    fps_label: "发/收/显",
    file_fps_title: "文件传输 FPS 调试",
    file_fps_browser: "浏览器实际上行",
    file_fps_dit_input: "DiT 输入",
    file_fps_dit_output: "DiT 输出",
    file_fps_note: "浏览器上行包含采样、编码和背压影响（1 秒窗口），表示交给 WebSocket 的帧率。DiT 输入/输出按主机调用开始/返回统计（近 5 秒批次估计），输出换算为有效视频帧 FPS，不含补帧；并非 GPU 执行速率，回传有延迟。",
    file_timing_stage: "上传链路耗时", file_timing_mean: "均值 ms", file_timing_count: "样本",
    file_timing_note: "近 5 秒完成帧的分段墙钟耗时，总计包含等待与重试；分段均值/P95只统计包含该阶段的帧。等待汇总包含尚未发出的帧，各原因互斥、按首个阻塞项归因。WebSocket仅测复制/发送入队，不代表网络传输完成。22 FPS预算约45.5 ms/帧。",
    file_timing_demux_init: "MP4解析/解码配置", file_timing_demux_read: "MP4样本读取", file_timing_decode_wait: "顺序解码等待",
    file_timing_frame_total: "每帧总计", file_timing_seek: "视频 seek", file_timing_source_draw: "源帧绘制/画布重置",
    file_timing_bitmap: "源帧 bitmap", file_timing_encode_draw: "编码前再次绘制",
    file_timing_encoder_setup: "H264编码器准备", file_timing_h264_encode: "H264提交→回调",
    file_timing_jpeg_encode: "JPEG toBlob", file_timing_png_encode: "PNG无损编码(并行)", file_timing_ws_send: "WebSocket复制/入队",
    file_timing_wait_paused: "暂停供给", file_timing_wait_backend: "后端未确认窗口",
    file_timing_wait_socket: "WebSocket缓冲", file_timing_wait_encoder: "编码器队列",
    file_timing_wait_source: "源帧队列", file_timing_wait_output: "输出队列", file_timing_wait_retry: "发送重试",
    file_timing_waits: "近5秒等待总计", file_timing_queues: "当前队列（非耗时）",
    pe_toggle: "提示词增强",
    gate_toggle: "人物在场检测",
    prof_toggle: "性能分析",
    upload_quality: "上传清晰度",
    download_quality: "下载清晰度",
    frame_speed: "送帧速度",
    sampling_fps: "采样 FPS",
    q_low: "低", q_mid: "中", q_high: "高", q_auto: "自动",
    scene_label: "例子：",
    smooth_playback: "平滑输出播放",
    max_temporal: "最大时序 ID",
    freeze_kv: "静止时冻结 KV",
    pe_enhanced_label: "增强提示词",
    busy_starting: "正在启动",
    busy_running: "正在运行",
    busy_camera_err: "摄像头错误",
    busy_queue: "排队中，前方 {n} 位",
    camera_in_use: "另一个标签页正在试衣，请先在那里结束。",
    busy_resetting: "正在重置会话",
    hint_no_face: "请正对摄像头，露出完整的脸 😊",
    hint_no_person: "未检测到人，请回到画面中 😊",
    gate_too_close: "请让上半身入镜（坐正 / 把脸移到画面上半部）",
    gate_too_small: "离得有点远，请靠近一点让人脸更清晰",
    gate_face_cut: "脸没完整入镜，请让整张脸都在画面里",
    gate_off_center: "请把脸移到画面中间",
    pe_running: "画面就绪，正在增强提示词",
    stage_pil: "PIL→张量", stage_vae_enc: "VAE 编码", stage_dit: "DiT 去噪",
    stage_kv: "KV cache", stage_vae_dec: "VAE 解码", stage_jpeg: "JPEG 解码", stage_h264: "H264 编码",
    stage_q_enc: "排队·编码", stage_q_dit: "排队·DiT", stage_q_dec: "排队·解码",
    stage_q_pseudo: "排队·伪编码", stage_q_post: "排队·后处理",
    stage_ws: "WS 发送", stage_total: "服务端合计", stage_residence: "服务端驻留",
    stage_enc_q: "编码队列", stage_ws_buf: "发送缓冲", stage_recv_q: "接收队列",
    stage_playout_q: "播放水位（帧/欠载）",
    lat_title: "端到端时延分解（采集 → 上屏）",
    lat_gather: "帧聚集", lat_uplink: "上行网络", lat_ingest: "服务端 ingest",
    lat_vae_enc: "VAE encode", lat_dit: "DiT",
    lat_vae_dec: "VAE decode", lat_pack: "打包", lat_deliver: "回传", lat_queue: "流水线等待",
    lat_playout: "播放缓冲", lat_total: "总时延",
    busy_released: "已释放", busy_disconnected: "已断开", busy_conn_err: "连接错误",
    pe_fallback: " 回退", pe_error: " 错误",
    reset_count_changed: "检测到人数变化，重新编辑",
    reset_person_returned: "重新检测到人，重新开始编辑",
    too_many_people: "画面中人数超过 3 人，已终止生成",
    camera_taken_over: "摄像头已被另一个页面接管，请在该页面继续使用",
    reset_kv: "已连续编辑较久，正在重新校准，请保持人脸居中 😊",
    gate_settling: "保持不动，正在对焦",
    gate_no_face_wait: "没有检测到人脸，请正对摄像头 😊",
    toast_done: "✨ 编辑完成，点右下角气泡下载",
    toast_finalizing: "✨ 编辑完成，正在生成可下载视频",
    edit_processing: "视频上传中",
    video_progress_transfer: "视频传输",
    video_progress_process: "换装处理",
    video_progress_ready: "已选择视频，点击开始试衣",
    video_progress_transferring: "正在传输视频",
    video_progress_uploading: "上传中",
    video_progress_preparing: "正在读取视频信息",
    video_progress_processing: "正在换装",
    video_progress_buffering: "结果缓冲中，换装仍在继续",
    video_progress_finalizing: "正在整理结果",
    video_progress_done: "处理完成",
    video_progress_stopped: "已结束（部分完成）",
    file_ingest_fallback: "服务端解码不可用，已改为浏览器逐帧上传",
    q_downgrade_auto: " · 已自动降到低画质", q_downgrade_hint: " · 建议降低画质",
    flow_drop_tail: " · 带宽不足，正在丢帧保延迟",
    up_auto_tail: " · 上行已自动降至中档",
    res_notice: "480p 预览 · 参考服饰驱动的视频试衣",
    codec_fallback_notice: "已为当前浏览器启用 MJPEG 兼容模式，带宽占用可能增加。",
    codec_fallback_switching: "正在切换至 MJPEG 兼容模式…",
    codec_fallback_retry: "兼容模式重连失败，请点击开始试衣重试。",
    camera_quality_notice: "当前摄像头的有效画面低于生成所需的 {quality}。已按所选画幅裁剪并放大，建议更换高清摄像头或设备，体验更清晰的效果。",
    camera_quality_details: "摄像头 {source} · 裁剪有效画面 {crop} · 生成 {target}",
  },
  en: {
    studio_title: "A new look. Every frame.", studio_subtitle: "Your video, your wardrobe. Bring a new look to life.", studio_workspace: "Your fitting room", studio_style: "Style & direction", studio_style_hint: "One reference. A whole new look.", studio_reference: "Reference garment", studio_prompt: "Make it yours", studio_prompt_hint: "We'll describe your garment. Add any finishing touches.", studio_generate: "Start styling", studio_generating: "Processing", studio_ready: "Ready to start", studio_settings: "Advanced settings", studio_output_hint: "Same motion. A fresh perspective.", studio_idle_title: "Your next look starts here", studio_idle_hint: "Start your camera or upload a video, then choose a garment you love.", studio_source_hint: "Start with your scene", studio_footer: "Made for motion. Styled by you.", studio_gallery: "Or explore the wardrobe", studio_session: "Style preview", studio_camera_note: "Video only. No audio is recorded.",

    tagline: "Live reference outfit change",
    src_title: "Source",
    out_title: "Outfit result",
    seg_camera: "Camera",
    camera_aspect_portrait: "Portrait",
    camera_aspect_landscape: "Landscape",
    camera_aspect_original: "Native",
    camera_stop: "Stop",
    camera_stopping: "Stopping…",
    camera_stopped: "Session stopped. Download is ready.",
    camera_stopped_partial: "Stopped. Completed frames are available to download.",
    camera_stop_failed: "No downloadable recording is available.",
    camera_stop_timeout: "Saving timed out. Please start a new session.",
    seg_video: "Upload video",
    upload_reference: "Upload garment reference",
    upload_reference_hint: "Upload anytime to replace the current reference",
    garment_selection_locked: "Styling in progress. Stop the session before changing garments.",
    start_camera: "Start camera",
    camera_hint: "Upload a reference outfit to begin",
    output_img_alt: "Outfit output",
    codec_fallback_notice: "MJPEG compatibility mode is active for this browser. Bandwidth use may increase.",
    codec_fallback_switching: "Switching to MJPEG compatibility mode…",
    codec_fallback_retry: "Could not reconnect in compatibility mode. Please start styling again.",
    camera_quality_notice: "Camera detail is below the {quality} generation target. We crop and upscale to your selected frame; try a higher-resolution camera or device for a clearer result.",
    camera_quality_details: "Camera {source} · usable crop {crop} · generation {target}",
    wardrobe_title: "Wardrobe",
    wardrobe_hint: "Find a reference garment. Try a fresh look.",
    wardrobe_browse: "Explore the wardrobe below ↓",
    fullscreen_compare: "Comparison",
    output_fullscreen: "View fullscreen",
    output_exit_fullscreen: "Exit fullscreen",
    download_done: "✨ Outfit complete · Download",
    download_choice_title: "Choose your download",
    download_choice_hint: "How would you like to save the result?",
    download_comparison: "Comparison video",
    download_comparison_hint: "Input video, garment reference and output shown side by side.",
    download_assets: "Separate files",
    download_assets_hint: "Recorded input video, reference image and output, packaged in a ZIP.",
    download_cancel: "Cancel",
    wait_edit_cmd: "Waiting for a reference outfit",
    face_camera: "Face the camera",
    prof_title: "Profiling (per-stage timing · slight perf cost when on)",
    prompt_ph: "Optional: add outfit instructions",
    need_reference: "Upload a reference outfit or choose an outfit example first",
    caption_running: "Captioning the outfit image, please wait…",
    caption_done: "Outfit caption ready; its language follows the interface. Edit the instructions in the input box.",
    caption_failed: "Caption failed. Retry or enter outfit instructions manually.",
    caption_non_json: "The caption endpoint did not return JSON. Check proxy routing, login, upload limits, or timeouts.",
    caption_invalid_json: "The caption endpoint returned invalid JSON.",
    caption_retry: "Retry caption",
    caption_details: "Outfit caption (short description)",
    caption_image_time: "Image preview (read→display)",
    caption_first_token_time: "Backend first token (input→token)",
    caption_upstream_time: "Upstream API first token",
    caption_total_time: "Backend total",
    default_tryon_prompt: "Dress the person in the outfit from [image1] while preserving the original motion, expression, and background.",
    net_label: "Network",
    disp_label: "Display lag",
    fps_label: "out/in/disp",
    file_fps_title: "File stream FPS debug",
    file_fps_browser: "Browser uplink",
    file_fps_dit_input: "DiT input",
    file_fps_dit_output: "DiT output",
    file_fps_note: "Browser uplink includes sampling, encoding and backpressure (1-second window), measured when frames are handed to WebSocket. DiT input/output use host invocation start/return (5-second batch estimates), in valid video-frame equivalents without padding, not GPU execution rates. Reporting is delayed by the output path.",
    file_timing_stage: "Uplink stage", file_timing_mean: "Mean ms", file_timing_count: "Samples",
    file_timing_note: "Wall time of frames completed in the last 5 seconds; total includes waits and retries. Stage mean/P95 use only frames containing that stage. Wait totals include unfinished frames; reasons are exclusive and attributed to the first blocker. WebSocket measures copy/enqueue, not network delivery. 22 FPS allows about 45.5 ms/frame.",
    file_timing_demux_init: "MP4 parse/decoder setup", file_timing_demux_read: "MP4 sample read", file_timing_decode_wait: "Sequential decode wait",
    file_timing_frame_total: "Frame total", file_timing_seek: "Video seek", file_timing_source_draw: "Source draw/canvas reset",
    file_timing_bitmap: "Source bitmap", file_timing_encode_draw: "Second draw for encoding",
    file_timing_encoder_setup: "H264 encoder setup", file_timing_h264_encode: "H264 submit→callback",
    file_timing_jpeg_encode: "JPEG toBlob", file_timing_png_encode: "Lossless PNG encode (parallel)", file_timing_ws_send: "WebSocket copy/enqueue",
    file_timing_wait_paused: "Supply paused", file_timing_wait_backend: "Backend pending window",
    file_timing_wait_socket: "WebSocket buffer", file_timing_wait_encoder: "Encoder queue",
    file_timing_wait_source: "Source queue", file_timing_wait_output: "Output queue", file_timing_wait_retry: "Send retry",
    file_timing_waits: "Wait totals over 5s", file_timing_queues: "Current queues (not timing)",
    pe_toggle: "Prompt Enhance",
    gate_toggle: "Presence Gate",
    prof_toggle: "Profiling",
    upload_quality: "Upload quality",
    download_quality: "Download quality",
    frame_speed: "Frame rate",
    sampling_fps: "Sampling FPS",
    q_low: "Low", q_mid: "Mid", q_high: "High", q_auto: "Auto",
    scene_label: "Examples:",
    smooth_playback: "Smooth playback",
    max_temporal: "Max temporal IDs",
    freeze_kv: "Freeze KV when static",
    pe_enhanced_label: "Enhanced prompt",
    busy_starting: "Starting",
    busy_running: "Running",
    busy_camera_err: "Camera error",
    busy_queue: "Waiting · {n} ahead",
    camera_in_use: "Another tab is trying on. Finish that turn first.",
    busy_resetting: "Resetting session",
    hint_no_face: "Face the camera and show your full face 😊",
    hint_no_person: "No person detected, please step back into frame 😊",
    gate_too_close: "Show your upper body (sit up / move your face to the upper half)",
    gate_too_small: "A bit far — move closer so your face is clearer",
    gate_face_cut: "Your face is cut off — fit your whole face in frame",
    gate_off_center: "Move your face to the center",
    pe_running: "Frame ready, enhancing the prompt",
    stage_pil: "PIL→Tensor", stage_vae_enc: "VAE encode", stage_dit: "DiT denoise",
    stage_kv: "KV cache", stage_vae_dec: "VAE decode", stage_jpeg: "JPEG decode", stage_h264: "H264 encode",
    stage_q_enc: "Queue·encode", stage_q_dit: "Queue·DiT", stage_q_dec: "Queue·decode",
    stage_q_pseudo: "Queue·pseudo", stage_q_post: "Queue·post",
    stage_ws: "WS send", stage_total: "Server total", stage_residence: "Server residence",
    stage_enc_q: "Encode queue", stage_ws_buf: "Send buffer", stage_recv_q: "Recv queue",
    stage_playout_q: "Playout buffer (frames/underruns)",
    lat_title: "End-to-end latency breakdown (capture → on-screen)",
    lat_gather: "Chunk fill", lat_uplink: "Uplink", lat_ingest: "Server ingest",
    lat_vae_enc: "VAE encode", lat_dit: "DiT",
    lat_vae_dec: "VAE decode", lat_pack: "Pack", lat_deliver: "Return", lat_queue: "Pipeline wait",
    lat_playout: "Playout buffer", lat_total: "Total",
    busy_released: "Released", busy_disconnected: "Disconnected", busy_conn_err: "Connection error",
    pe_fallback: " fallback", pe_error: " error",
    reset_count_changed: "Person count changed, re-editing",
    reset_person_returned: "Person detected again, restarting the edit",
    too_many_people: "More than 3 people in frame — generation stopped",
    camera_taken_over: "Camera was taken over by another tab. Continue there.",
    reset_kv: "Editing for a while — recalibrating, please keep your face centered 😊",
    gate_settling: "Hold still, focusing",
    gate_no_face_wait: "No face detected, please face the camera 😊",
    toast_done: "✨ Done — click the bubble at bottom-right to download",
    toast_finalizing: "✨ Done — generating the downloadable video",
    edit_processing: "Uploading video",
    video_progress_transfer: "Video transfer",
    video_progress_process: "Outfit processing",
    video_progress_ready: "Video selected. Start your try-on when ready.",
    video_progress_transferring: "Transferring video",
    video_progress_uploading: "Uploading",
    video_progress_preparing: "Reading video information",
    video_progress_processing: "Processing outfit",
    video_progress_buffering: "Buffering results. Processing continues.",
    video_progress_finalizing: "Preparing the result",
    video_progress_done: "Processing complete",
    video_progress_stopped: "Stopped with a partial result",
    file_ingest_fallback: "Server-side decoding unavailable; falling back to browser frame upload",
    q_downgrade_auto: " · auto-lowered to low quality", q_downgrade_hint: " · consider lowering quality",
    flow_drop_tail: " · bandwidth limited, dropping frames",
    up_auto_tail: " · uplink auto-lowered to mid",
    res_notice: "480p preview · Reference-guided video styling",
  },
};
// New default is English, independently of the old Chinese-default UI preference.
// Subsequent explicit language choices persist across refreshes.
const STUDIO_LANGUAGE_KEY = "wearact_streaming_lang";
let currentLang = localStorage.getItem(STUDIO_LANGUAGE_KEY) === "zh" ? "zh" : "en";
function t(key) {
  const d = I18N[currentLang] || I18N.zh;
  return (key in d) ? d[key] : (I18N.zh[key] !== undefined ? I18N.zh[key] : key);
}
function sceneField(obj, name) {
  if (currentLang === "en") {
    const v = obj[name + "_en"];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return obj[name];
}
function applyLang() {
  document.documentElement.lang = currentLang === "en" ? "en" : "zh-CN";
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.getAttribute("data-i18n"));
  }
  for (const el of document.querySelectorAll("[data-i18n-ph]")) {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-ph")));
  }
  for (const el of document.querySelectorAll("[data-i18n-alt]")) {
    el.setAttribute("alt", t(el.getAttribute("data-i18n-alt")));
  }
  const langBtn = document.getElementById("langToggle");
  if (langBtn) {
    for (const b of langBtn.querySelectorAll("button")) {
      b.classList.toggle("on", b.getAttribute("data-lang") === currentLang);
    }
  }
  if (typeof renderPromptCases === "function") { try { renderPromptCases(); } catch (err) {} }
  if (typeof updateMetrics === "function") { try { updateMetrics(); } catch (err) {} }
  if (typeof updateResBanner === "function") { try { updateResBanner(); } catch (err) {} }
  if (typeof syncOutputFullscreenButton === "function") { try { syncOutputFullscreenButton(); } catch (err) {} }
  if (typeof syncCodecFallbackNotice === "function") { try { syncCodecFallbackNotice(); } catch (err) {} }
}
function setLang(lang) {
  if (lang !== "en" && lang !== "zh") return;
  if (lang === currentLang) return;
  currentLang = lang;
  localStorage.setItem(STUDIO_LANGUAGE_KEY, currentLang);
  applyLang();
  syncGarmentCaptionLanguage();
  syncStudioChrome();
  updateUploadProgress();
}
let REF_IMAGES = {};
const REF_CAPTIONS_READY = fetch(new URL("ref-captions", window.location.href), {cache: "no-store"})
  .then((response) => (response.ok ? response.json() : {}))
  .catch(() => ({}));
const camera = document.getElementById("camera");
const capture = document.getElementById("capture");
const outputImg = document.getElementById("outputImg");
const outputCanvas = document.getElementById("outputCanvas");
const outputCanvasCtx = outputCanvas.getContext("2d");
const stageTimings = document.getElementById("stageTimings");
const stageTimingsPanel = document.getElementById("stageTimingsPanel");
const latPanel = document.getElementById("latPanel");
const latTotalEl = document.getElementById("latTotal");
const latBar = document.getElementById("latBar");
const latLegend = document.getElementById("latLegend");
const peResultEl = document.getElementById("peResult");
function showPeResult(text, model) {
  if (!peResultEl) return;
  const txt = (text || "").trim();
  if (!txt) { peResultEl.style.display = "none"; peResultEl.textContent = ""; return; }
  peResultEl.innerHTML = "";
  const lbl = document.createElement("span");
  lbl.className = "pe-result-label";
  lbl.textContent = t("pe_enhanced_label") + (model ? " (" + model + ")" : "");
  peResultEl.appendChild(lbl);
  peResultEl.appendChild(document.createTextNode(txt));
  peResultEl.style.display = "block";
}
function hidePeResult() {
  if (peResultEl) { peResultEl.style.display = "none"; peResultEl.textContent = ""; }
}
const sendBtn = document.getElementById("send");
const maxTemporalIdsWrap = document.getElementById("maxTemporalIdsWrap");
const startCameraBtn = document.getElementById("startCameraBtn");
const cameraOverlay = document.getElementById("cameraOverlay");
const outputIdleOverlay = document.getElementById("outputIdleOverlay");
const outputWaitOverlay = document.getElementById("outputWaitOverlay");
const outputWaitIco = document.getElementById("outputWaitIco");
const outputWaitHint = document.getElementById("outputWaitHint");
const outputToast = document.getElementById("outputToast");
const sendHintEl = document.getElementById("sendHint");
const netReadoutEl = document.getElementById("netReadout");
const dispLatencyEl = document.getElementById("dispLatency");
const fpsReadoutEl = document.getElementById("fpsReadout");
const refSlot = document.getElementById("refSlot");
const refThumbImg = document.getElementById("refThumbImg");
const sceneChipsEl = document.getElementById("sceneChips");
const cardsPop = document.getElementById("cardsPop");
const peToggleEl = document.getElementById("peToggle");

function setSendBusy(busy, hint) {
  updateStudioRunStatus(busy, hint);

  syncSourceControls();
  if (sendBtn) {
    sendBtn.disabled = busy || garmentSelectionLocked();
    sendBtn.classList.toggle("busy", busy);
  }
  if (hint !== undefined && sendHintEl) sendHintEl.textContent = hint;
  if (!busy) { const _so = document.getElementById("outputStartOverlay"); if (_so) _so.style.display = "none"; }
}

let outputToastTimer = null;
function showOutputToast(text, ms) {
  if (!outputToast || !text) return;
  outputToast.textContent = text;
  outputToast.classList.add("show");
  if (outputToastTimer) clearTimeout(outputToastTimer);
  outputToastTimer = setTimeout(() => { outputToast.classList.remove("show"); }, ms || 2600);
}
function hideOutputToast() {
  if (outputToastTimer) { clearTimeout(outputToastTimer); outputToastTimer = null; }
  if (outputToast) outputToast.classList.remove("show");
}
function showCameraOverlay(show) {
  if (cameraOverlay) cameraOverlay.style.display = show ? "" : "none";
  updateCropMask();
}
function showOutputIdle(show) {
  if (outputIdleOverlay) outputIdleOverlay.style.display = show ? "" : "none";
  if (show && outputWaitOverlay) { outputWaitOverlay.style.display = "none"; outputWaitingFace = false; waitHintReason = null; }
}
function cameraCapturePlan() {
  const sw = camera.videoWidth || 0, sh = camera.videoHeight || 0;
  const tw = Number(document.getElementById("width").value) || 0;
  const th = Number(document.getElementById("height").value) || 0;
  return sw && sh && tw && th ? CaptureGeometry.capturePlan(sw, sh, tw, th) : null;
}
function updateResBanner() {
  const el = document.getElementById("resBanner");
  const txt = document.getElementById("resBannerText");
  if (!el || !txt) return;
  const track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
  const plan = !usingVideoFile && track && track.readyState === "live" ? cameraCapturePlan() : null;
  const visible = Boolean(plan && plan.needsUpscale);
  if (el.parentElement) el.parentElement.classList.toggle("camera-resolution-low", visible);
  if (!visible) { el.style.display = "none"; el.removeAttribute("title"); return; }
  const message = t("camera_quality_notice").replace("{quality}", CaptureGeometry.preset(SERVER_DEFAULTS) + "p");
  if (txt.textContent !== message) txt.textContent = message;
  const size = (w, h) => Math.round(w) + "×" + Math.round(h);
  const details = t("camera_quality_details")
    .replace("{source}", size(plan.sourceWidth, plan.sourceHeight))
    .replace("{crop}", size(plan.crop.width, plan.crop.height))
    .replace("{target}", size(plan.targetWidth, plan.targetHeight));
  if (el.title !== details) el.title = details;
  if (el.style.display === "none") el.style.display = "";
}
function showOutputStart(show, text) {
  const ov = document.getElementById("outputStartOverlay");
  if (!ov) return;
  if (show) {
    // Server-side ingest keeps a single progress overlay from upload through editing.
    if (usingVideoFile && fileUploadFraction !== null) { ov.style.display = "none"; updateUploadProgress(); return; }
    if (outputIdleOverlay) outputIdleOverlay.style.display = "none";
    if (outputWaitOverlay) outputWaitOverlay.style.display = "none";
    ov.classList.toggle("file-startup-overlay", usingVideoFile);
    const el = document.getElementById("outputStartHint");
    if (el && text !== undefined) el.textContent = text;
    ov.style.display = "";
  } else {
    ov.style.display = "none";
  }
}

const cropMaskEl = document.getElementById("cropMask");
function updateCropMask() {
  if (!cropMaskEl) return;
  const vw = camera.videoWidth || 0;
  const vh = camera.videoHeight || 0;
  const boxW = camera.clientWidth || 0;
  const boxH = camera.clientHeight || 0;
  if (!vw || !vh || !boxW || !boxH || usingVideoFile || camera.style.objectFit === "cover" ||
      (cameraOverlay && cameraOverlay.style.display !== "none")) {
    cropMaskEl.classList.remove("show");
    return;
  }
  const scale = Math.min(boxW / vw, boxH / vh);
  const dispW = vw * scale;
  const dispH = vh * scale;
  const dispLeft = camera.offsetLeft + (boxW - dispW) / 2;
  const dispTop = camera.offsetTop + (boxH - dispH) / 2;
  const tW = Number(document.getElementById("width").value) || vw;
  const tH = Number(document.getElementById("height").value) || vh;
  const dstAr = tW / tH;
  const srcAr = vw / vh;
  let fw, fh;
  if (srcAr > dstAr) { fh = 1; fw = (vh * dstAr) / vw; }
  else { fw = 1; fh = (vw / dstAr) / vh; }
  const cropW = dispW * fw;
  const cropH = dispH * fh;
  const cropLeft = dispLeft + (dispW - cropW) / 2;
  const cropTop = dispTop + (dispH - cropH) / 2;
  cropMaskEl.style.left = cropLeft + "px";
  cropMaskEl.style.top = cropTop + "px";
  cropMaskEl.style.width = cropW + "px";
  cropMaskEl.style.height = cropH + "px";
  cropMaskEl.classList.add("show");
}
window.addEventListener("resize", updateCropMask);
for (const event of ["loadedmetadata", "resize", "emptied"]) {
  camera.addEventListener(event, () => { updateResBanner(); scheduleMediaFrameSync(); });
}
if (window.ResizeObserver && camera) {
  try { new ResizeObserver(() => updateCropMask()).observe(camera); } catch (e) {}
}
let ws = null;
let stream = null;
let videoFileUrl = null;
let videoFile = null;
let usingVideoFile = false;
let timer = null;
let tickInFlight = false;
let pePausedSend = false;
let peDeferThisSend = false;
let videoPullActive = false;
let videoPullIdx = 0;
let filePump = null;
const filePreview = new StreamFileReader.PairedPreview(camera);
let fileBitmapDecode = Promise.resolve();
let fileSendEpoch = 0;
let filePlayback = null;
let filePlaybackBuffer = null;
let filePlaybackStartSeq = 1;
let fileOutputComplete = false;
let fileResultReady = false;

let filePlaybackFinished = false;
let filePlaybackEndSeq = 0;
let fileLastPresentedSeq = 0;
let filePlaybackError = false;
let fileResultVideoEnded = false;
function canDownloadUploadedVideo() { return fileResultReady && !filePlaybackError && (fileResultVideoEnded || (filePlaybackFinished && filePlaybackEndSeq > 0 && fileLastPresentedSeq >= filePlaybackEndSeq)); }
function syncFileDownloadAvailability() { if (usingVideoFile) showDownloadBubble(canDownloadUploadedVideo()); }
function noteFileFramePresented(meta, generation) {
  if (!usingVideoFile || generation !== filePreview.generation || !meta) return;
  const seq = Number(meta.source_seq);
  if (!Number.isInteger(seq) || seq < 1) return;
  fileLastPresentedSeq = Math.max(fileLastPresentedSeq, seq);
  if (filePlaybackFinished) syncFileDownloadAvailability();
}

const fileFrameSentAt = new Map();
const fileSourceFrames = new Map();
let backendInputBase = 0;
let backendOutputBase = 0;
let videoPullTotal = 0;
// Server-side ingest: the MP4 is uploaded once and decoded on the server; the
// local decode only feeds the paired left preview.
let fileIngestUpload = null;
let fileIngestServer = false;
let fileIngestFallbackShown = false;
let fileIngestUploadXhr = null;
// Upload id/token while its parts are still going up; deleted server-side if abandoned.
let fileIngestUploadPending = null;
// Server-scaled low-bitrate copy of the upload; the paired preview decodes it instead of the original.
let fileIngestPreviewFile = null;
// Original-MP4 transfer progress (0..1); null when sending browser-decoded frames.
let fileUploadFraction = null;
let videoProgressReady = true;
const outputResult = document.getElementById("outputResult");
const outputMediaBox = document.getElementById("outputMediaBox");

const comparisonStage = document.getElementById("comparisonStage");
const outputFullscreenBtn = document.getElementById("outputFullscreenBtn");
const outputFullscreenLabel = document.getElementById("outputFullscreenLabel");
let outputMediaAvailable = false;
const fullscreenCompareBtn = document.getElementById("fullscreenCompareBtn");
let fullscreenComparisonEnabled = false;

// 输入/输出使用同一个目标画幅矩形，均按 contain 完整显示、不做裁剪，
// 两者在各自面板中的尺寸和位置完全对齐。
let mediaFrameRaf = 0;
function targetMediaAspect() {
  const w = Number((document.getElementById("width") || {}).value) || 0;
  const h = Number((document.getElementById("height") || {}).value) || 0;
  return w > 0 && h > 0 ? w / h : null;
}
function placeMediaInFrame(el, box, aspect, fit) {
  if (!el || !box) return;
  const bw = box.clientWidth, bh = box.clientHeight;
  if (!bw || !bh) return;
  let fw = bw, fh = bw / aspect;
  if (fh > bh) { fh = bh; fw = bh * aspect; }
  el.style.position = "absolute";
  el.style.right = "auto";
  el.style.bottom = "auto";
  el.style.left = Math.floor((bw - fw) / 2) + "px";
  el.style.top = Math.floor((bh - fh) / 2) + "px";
  el.style.width = Math.max(1, Math.round(fw)) + "px";
  el.style.height = Math.max(1, Math.round(fh)) + "px";
  el.style.objectFit = fit;
}
function syncMediaFrames() {
  mediaFrameRaf = 0;
  const aspect = targetMediaAspect();
  if (!aspect) return;
  const sourceBox = camera.parentElement;
  // Camera preview shows exactly the center crop sent to the model. Uploaded
  // videos keep their existing paired-playback display behavior.
  const cameraFit = usingVideoFile || defaultCameraOrientation() === "original" ? "contain" : "cover";
  placeMediaInFrame(camera, sourceBox, aspect, cameraFit);
  const sourcePreview = document.getElementById("sourcePlaybackCanvas");
  if (sourcePreview) placeMediaInFrame(sourcePreview, sourceBox, aspect, "contain");
  placeMediaInFrame(outputImg, outputMediaBox, aspect, "contain");
  placeMediaInFrame(outputCanvas, outputMediaBox, aspect, "contain");
  placeMediaInFrame(outputResult, outputMediaBox, aspect, "contain");

}

if (outputResult) {
  outputResult.addEventListener("loadedmetadata", scheduleMediaFrameSync);
  outputResult.addEventListener("emptied", scheduleMediaFrameSync);
}

function scheduleMediaFrameSync() {
  if (mediaFrameRaf) return;
  mediaFrameRaf = requestAnimationFrame(syncMediaFrames);
}
window.addEventListener("resize", scheduleMediaFrameSync);
if (window.ResizeObserver) {
  try {
    const mediaObserver = new ResizeObserver(scheduleMediaFrameSync);
    if (camera.parentElement) mediaObserver.observe(camera.parentElement);
    mediaObserver.observe(outputMediaBox);
  } catch (err) {}
}

// 留白区用当前画面放大虚化作衬底，主体画面悬浮其上形成展示面板效果。
const sourceAmbientCanvas = document.getElementById("sourceAmbient");
const outputAmbientCanvas = document.getElementById("outputAmbient");
function paintMediaAmbient(canvas, source) {
  if (!canvas || !source || typeof canvas.getContext !== "function") return;
  const width = source.videoWidth || source.naturalWidth || source.width || 0;
  const height = source.videoHeight || source.naturalHeight || source.height || 0;
  if (!width || !height) return;
  const context = canvas.getContext("2d");
  if (!context) return;
  const scale = 160 / Math.max(width, height);
  const nextWidth = Math.max(1, Math.round(width * scale));
  const nextHeight = Math.max(1, Math.round(height * scale));
  if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
    canvas.width = nextWidth;
    canvas.height = nextHeight;
  }
  try { context.drawImage(source, 0, 0, nextWidth, nextHeight); } catch (err) {}
}
function updateMediaAmbients() {
  const preview = document.getElementById("sourcePlaybackCanvas");
  const previewVisible = preview && preview.style.display !== "none" && preview.width > 0;
  if (sourceAmbientCanvas && sourceAmbientCanvas.style && camera && camera.classList) {
    const mirroredCamera = !previewVisible && !usingVideoFile && !camera.classList.contains("no-mirror");
    sourceAmbientCanvas.style.transform = mirroredCamera ? "scaleX(-1)" : "none";
  }
  paintMediaAmbient(sourceAmbientCanvas, previewVisible ? preview : camera);
  let out = null;
  if (outputResult && outputResult.style.display !== "none" && outputResult.readyState >= 2) out = outputResult;
  else if (outputCanvas && outputCanvas.style.display !== "none" && outputCanvas.width > 0) out = outputCanvas;
  else if (outputImg && outputImg.complete && outputImg.naturalWidth > 0) out = outputImg;
  if (out) paintMediaAmbient(outputAmbientCanvas, out);
}
if (typeof setInterval === "function") setInterval(updateMediaAmbients, 200);

function isOutputFullscreen() {
  return Boolean(comparisonStage && document.fullscreenElement === comparisonStage);
}
function syncOutputFullscreenButton() {
  if (!outputFullscreenBtn) return;
  const supported = Boolean(document.fullscreenEnabled && comparisonStage && comparisonStage.requestFullscreen);
  const active = isOutputFullscreen();
  const label = t(active ? "output_exit_fullscreen" : "output_fullscreen");
  outputFullscreenBtn.style.display = supported && (outputMediaAvailable || active) ? "" : "none";
  outputFullscreenBtn.setAttribute("aria-pressed", String(active));
  outputFullscreenBtn.setAttribute("aria-label", label);
  outputFullscreenBtn.title = label;
  if (outputFullscreenLabel) outputFullscreenLabel.textContent = label;
  if (!active) fullscreenComparisonEnabled = false;
  if (comparisonStage) comparisonStage.classList.toggle("fullscreen-compare", active && fullscreenComparisonEnabled);
  if (fullscreenCompareBtn) {
    fullscreenCompareBtn.hidden = !active;
    fullscreenCompareBtn.setAttribute("aria-pressed", String(active && fullscreenComparisonEnabled));
    fullscreenCompareBtn.setAttribute("aria-label", t("fullscreen_compare"));
    fullscreenCompareBtn.title = t("fullscreen_compare");
  }
}
function setOutputMediaAvailable(available) {
  outputMediaAvailable = Boolean(available);

  scheduleMediaFrameSync();
  if (!outputMediaAvailable && isOutputFullscreen()) {
    document.exitFullscreen().catch(() => syncOutputFullscreenButton());
  }
  syncOutputFullscreenButton();
}
async function toggleOutputFullscreen() {
  if (!comparisonStage || !outputFullscreenBtn) return;
  try {
    if (isOutputFullscreen()) await document.exitFullscreen();
    else {
      // Every new fullscreen session starts with the result alone.
      fullscreenComparisonEnabled = false;
      comparisonStage.classList.remove("fullscreen-compare");
      await comparisonStage.requestFullscreen();
    }
  } catch (err) {
    syncOutputFullscreenButton();
  }
}
if (outputFullscreenBtn) outputFullscreenBtn.addEventListener("click", toggleOutputFullscreen);
if (fullscreenCompareBtn) fullscreenCompareBtn.addEventListener("click", () => {
  if (!isOutputFullscreen()) return;
  fullscreenComparisonEnabled = !fullscreenComparisonEnabled;
  syncOutputFullscreenButton();
  scheduleMediaFrameSync();
});
document.addEventListener("fullscreenchange", () => {
  syncOutputFullscreenButton();
  scheduleMediaFrameSync();
});
document.addEventListener("fullscreenerror", syncOutputFullscreenButton);
let resultBlobUrl = null;
let finalizeIsForResult = false;
let cameraSessionActive = false;
let cameraStopRequested = false;
let videoStopRequested = false;
function syncSourceControls(source = usingVideoFile ? "mp4" : "camera") {
  syncCameraAspectControls(source);
  syncGarmentSelectionControls();
}
async function stopCameraRecording() {
  if (usingVideoFile || !cameraSessionActive || !sessionGranted || cameraStopRequested ||
      !ws || ws.readyState !== WebSocket.OPEN) return;
  const socket = ws, epoch = resultEpoch;
  const current = () => ws === socket && resultEpoch === epoch && !usingVideoFile &&
    socket.readyState === WebSocket.OPEN && cameraStopRequested && finalizeIsForResult;
  cameraStopRequested = true;
  finalizeIsForResult = true;
  pePausedSend = true;
  if (timer) clearInterval(timer);
  timer = null;
  setSendBusy(true, t("camera_stopping"));
  showCameraDownloadPending();
  if (finalizeWatchdog) clearTimeout(finalizeWatchdog);
  finalizeWatchdog = setTimeout(() => {
    if (!current()) return;
    finalizeIsForResult = false;
    sessionGranted = false;
    stopActiveRun();
    setSendBusy(false, t("camera_stop_timeout"));
    showOutputToast(t("camera_stop_timeout"), 7000);
  }, 150000);
  try {
    // Flush already encoded camera frames before asking the server to drain.
    if (upEncoder && upEncoder.state === "configured") await upEncoder.flush();
    if (!current()) return;
    socket.send(JSON.stringify({ type: "finalize_recording" }));
  } catch (error) {
    if (!current()) return;
    finalizeIsForResult = false;
    sessionGranted = false;
    stopActiveRun();
    setSendBusy(false, String(error.message || error));
    showOutputToast(String(error.message || error), 7000);
  }
}

async function completeCameraRecording(msg) {
  const socket = ws, epoch = resultEpoch;
  stopRecordDrain();
  if (outDecoder && outDecoder.state === "configured") {
    try { await outDecoder.flush(); } catch (error) { console.error(error); }
  }
  if (ws !== socket || resultEpoch !== epoch || usingVideoFile) return;
  const ok = Boolean(msg && msg.ok);
  const complete = ok && msg.stream_complete !== false;
  finalizeIsForResult = false;
  sessionGranted = false;
  startingRun = false;
  stopActiveRun();
  if (outputWaitOverlay) outputWaitOverlay.style.display = "none";
  showDownloadBubble(ok);
  const message = !ok ? String(msg && msg.message || t("camera_stop_failed")) :
    t(complete ? "camera_stopped" : "camera_stopped_partial");
  setSendBusy(false, message);
  showOutputToast(message, complete ? 4000 : 7000);
}


let resultEpoch = 0;
let resultSyncActive = false;
let resultSyncHandlers = null;
let peWatchdog = null;
let finalizeWatchdog = null;
let recordingCompletionSocket = null;

function stopRecordDrain() {
  if (finalizeWatchdog) { clearTimeout(finalizeWatchdog); finalizeWatchdog = null; }
}
let startingRun = false;
let sessionGranted = false;
let garmentSelectionUiLocked = false;
let garmentSelectionEpoch = 0;
let lockedReferenceFiles = null;

function garmentSelectionLocked() {
  return startingRun || finalizeIsForResult ||
    (usingVideoFile && sessionGranted && !fileOutputComplete);
}

function syncGarmentSelectionControls() {
  const locked = garmentSelectionLocked();
  const input = document.getElementById("refImage");
  if (locked !== garmentSelectionUiLocked) {
    garmentSelectionEpoch += 1;
    lockedReferenceFiles = locked && input ? input.files : null;
    garmentSelectionUiLocked = locked;
  }
  const hint = locked ? t("garment_selection_locked") : "";
  const controls = document.querySelectorAll(
    "#refImage, #uploadReferenceBtn, #refClear, #garmentCaptionRetry, #cardsPop .prompt-case"
  );
  for (const control of controls) {
    control.disabled = locked || control.dataset.selecting === "true";
    control.setAttribute("aria-disabled", String(control.disabled));
    control.title = hint;
    control.style.cursor = locked ? "not-allowed" : "";
  }
  const add = document.getElementById("refAdd");
  if (add) {
    add.setAttribute("aria-disabled", String(locked));
    add.style.opacity = locked ? ".5" : "";
    add.style.cursor = locked ? "not-allowed" : "";
    add.title = hint;
  }
  const uploadHint = document.querySelector(".reference-upload-hint");
  if (uploadHint) uploadHint.textContent = t(locked ? "garment_selection_locked" : "upload_reference_hint");
}

function blockGarmentSelection(restoreFiles = false) {
  if (!garmentSelectionLocked()) return false;
  // A file chooser opened before Start can deliver a late change event.
  const input = document.getElementById("refImage");
  if (restoreFiles && input && lockedReferenceFiles) input.files = lockedReferenceFiles;
  showOutputToast(t("garment_selection_locked"));
  return true;
}
let peCache = null;
let pendingPeCacheKey = null;
let outputPlaybackTimer = null;
let legacyPlaybackTimer = null;
let legacyPlaybackIntervalMs = null;
let alignMaxAgeMs = 0;
// Opt-in playout clock (WAN_PLAYOUT_CLOCK): a frame is shown when its 1/fps
// slot arrives, not when its absolute age crosses the end-to-end threshold.
// The buffer only absorbs chunk bursts and jitter on top of the pipeline age.
// When disabled, the legacy frame-age alignment buffering below is used.
const DEFAULT_TARGET_OUTPUT_QUEUE_DELAY_MS = 180;
const DEFAULT_MAX_OUTPUT_QUEUE_DELAY_MS = 180;
const PLAYBACK_BUFFER_MIN_FRAMES = 2;
const PLAYBACK_BUFFER_MAX_FRAMES = 12;
const PLAYBACK_BUFFER_STABLE_MS = 1000;
// One server chunk arrives as a single burst; that is supply, not backlog.
const PLAYBACK_BURST_ALLOWANCE_FRAMES = 8;
let playbackFrameMs = 1000 / 22;
let playbackNextDeadline = 0;
let playbackBufferFrames = 0;
let playbackStarted = false;
let playbackIdle = false;
let playbackUnderruns = 0;
let playbackBufferChangedAt = 0;
let playbackLastShownAt = 0;
function targetOutputQueueDelayMs() {
  const el = document.getElementById("targetQueueDelayMs");
  const raw = el && el.value !== "" ? el.value : null;
  const v = raw === null ? NaN : Number(raw);
  const target = Number.isFinite(v) && v >= 0 ? v : DEFAULT_TARGET_OUTPUT_QUEUE_DELAY_MS;
  return Math.min(target, maxOutputQueueDelayMs());
}
function maxOutputQueueDelayMs() {
  const el = document.getElementById("maxQueueDelayMs");
  const raw = el && el.value !== "" ? el.value : null;
  const v = raw === null ? NaN : Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_MAX_OUTPUT_QUEUE_DELAY_MS;
}
const MAX_BACKEND_PENDING_FRAMES = 32;
let sendRealtimeSkips = 0;
let sentFrames = 0;
let backendAckedFrames = 0;
let backendOutFrames = 0;
let receivedFrames = 0;
let displayedFrames = 0;
let lastObjectUrl = null;
let lastShownCaptureMs = 0;
let pendingRevokeUrl = null;
let lastSourceObjectUrl = null;
let refImagePreviewDataUrl = null;
let injectedRefImageDataUrl = null;
let garmentCaptionGeneration = 0;
let garmentCaptionController = null;
let garmentCaptionLoading = false;
let garmentCaptionPrompt = null;
let garmentCaptionData = null;
let suppressPeThisSend = false;
let outputWaitingFace = false;
let waitHintReason = null;
let waitHintAt = 0;
let autoQuality = true;
const WAIT_HINT_MIN_MS = 500;
// Browser-vs-server clock skew, estimated from the ping/pong exchange that has
// the lowest observed RTT. Without it the epoch stamps the server reports cannot
// be differenced against browser timestamps across two machines.
let clockOffsetMs = null;
let clockOffsetRttMs = null;
const LAT_STAGES = [
  { key: "gather", label: "lat_gather", color: "#475569" },
  { key: "uplink", label: "lat_uplink", color: "#6366f1" },
  { key: "ingest", label: "lat_ingest", color: "#818cf8" },
  { key: "queue", label: "lat_queue", color: "#94a3b8" },
  { key: "vaeEncode", label: "lat_vae_enc", color: "#0ea5e9" },
  { key: "dit", label: "lat_dit", color: "#f59e0b" },
  { key: "vaeDecode", label: "lat_vae_dec", color: "#10b981" },
  { key: "pack", label: "lat_pack", color: "#14b8a6" },
  { key: "deliver", label: "lat_deliver", color: "#ec4899" },
  { key: "playout", label: "lat_playout", color: "#a855f7" },
];
let latStageEma = null;
let latTotalEma = null;
// Per-source-frame browser stamps for the pipeline timeline: capture, encoder
// start, encoder output and the moment ws.send returns. The server echoes
// source_seq on every output frame, which is when the entry is consumed.
let uplinkTimings = new Map();
const UPLINK_TIMING_LIMIT = 512;
let pendingOutputMeta = null;
let outputFrameQueue = [];
let outputQueueDroppedFrames = 0;
let cameraTrackFps = null;
let cameraMeasuredFps = 0;
let cameraMeasuredFrames = 0;
let cameraMeasureStartedAt = performance.now();
let lastVideoQualityFrames = null;
let sendActualFps = 0;
let receiveActualFps = 0;
let editActualFps = 0;
let sentFramesWindow = 0;
let receivedFramesWindow = 0;
let displayedFramesWindow = 0;
let meterStartedAt = performance.now();
function fileDebugEnabledFromSearch() {
  const params = new URLSearchParams(window.location.search);
  return params.get("debug_file_fps") === "1" || params.get("debug") === "1";
}
let fileFpsDebugEnabled = fileDebugEnabledFromSearch();
let debugPanelsVisible = fileFpsDebugEnabled;
const FILE_DIT_FPS_WINDOW_SECONDS = 5;
let fileDitInputMeter = newFileFpsMeter();
let fileDitOutputMeter = newFileFpsMeter();
const FILE_UPLOAD_TIMING_WINDOW_MS = 5000;
const FILE_DEBUG_CONSOLE_INTERVAL_MS = 1000;
const FILE_UPLOAD_TIMING_STAGES = ["frame_total", "demux_init", "demux_read", "decode_wait", "seek", "source_draw", "bitmap", "encode_draw", "encoder_setup", "h264_encode", "jpeg_encode", "png_encode", "ws_send", "wait_paused", "wait_backend", "wait_socket", "wait_encoder", "wait_source", "wait_output", "wait_retry"];
let fileUploadTiming = newFileUploadTiming();
let editReceiveLatencyLastMs = null;
let editLatencyLastMs = null;
let netRttLastMs = null;
let netPingTimer = null;
let flowDropTotal = 0;
let flowDropAt = 0;
let upDelayMs = null;
let upDelayHist = [];
let downDelayMs = null;
let downSkewMin = null;
let downSkewAt = 0;
let upAuto = true;
let upAutoHigh = true;
let upAutoClear = 0;
let upResumeKeyframe = false;
let serverChunkLastSec = null;
let chunkProfileLast = null;
let sessionProfileTimings = false;
let lastWsSendMs = null;
let lastServerResidenceMs = null;

function fmt(value, suffix = "") {
  if (value === null || value === undefined || Number.isNaN(value)) return "-";
  if (typeof value === "number") return `${value.toFixed(value >= 10 ? 1 : 2)}${suffix}`;
  return `${value}${suffix}`;
}

function backendPendingFrames() {
  return Math.max(0, sentFrames - backendAckedFrames);
}

function noteBackendAck(msg) {
  const framesIn = Number(msg && msg.frames_in) - backendInputBase;
  if (Number.isFinite(framesIn)) {
    backendAckedFrames = Math.max(backendAckedFrames, framesIn);
  }
  const framesOut = Number(msg && msg.frames_out) - backendOutputBase;
  if (Number.isFinite(framesOut)) {
    backendOutFrames = Math.max(backendOutFrames, framesOut);
  }
  if (usingVideoFile && (videoPullActive || finalizeIsForResult)) updateUploadProgress();
}

function smoothPlaybackEnabled() {
  if (usingVideoFile) return true;
  const el = document.getElementById("smoothPlayback");
  return !el || el.checked;
}

function applyInputGeometry(dims) {
  document.getElementById("width").value = dims.width;
  document.getElementById("height").value = dims.height;
  if (typeof setMediaDisplayMode === "function") {
    setMediaDisplayMode(dims.width > dims.height ? "landscape" : "portrait");
  }
  syncCameraAspectControls();
  updateCropMask();
  updateMetrics();
  if (typeof scheduleMediaFrameSync === "function") scheduleMediaFrameSync();
}

function applyUploadBucket() {
  if (!usingVideoFile || !camera.videoWidth || !camera.videoHeight) return;
  applyInputGeometry(CaptureGeometry.videoSize(SERVER_DEFAULTS || {}, camera.videoWidth, camera.videoHeight));
}

function syncCameraAspectControls(source = usingVideoFile ? "mp4" : "camera") {
  const group = document.getElementById("cameraAspectSeg");
  if (!group) return;
  group.style.display = source === "camera" ? "" : "none";
  const locked = cameraOrientationBusy || startingRun || sessionGranted || finalizeIsForResult;
  const activeOrientation = cameraOrientation || currentOrientation();
  for (const button of group.querySelectorAll("button")) {
    const active = button.getAttribute("data-camera-orientation") === activeOrientation;
    button.classList.toggle("on", active);
    button.setAttribute("aria-pressed", String(active));
    button.disabled = locked;
    button.title = locked ? (currentLang === "zh" ? "请先终止本次换装，再切换画幅" : "Stop the session before changing its aspect ratio") : "";
  }
}

async function selectCameraOrientation(orientation) {
  if (usingVideoFile || cameraOrientationBusy || startingRun || sessionGranted || finalizeIsForResult ||
      !["portrait", "landscape", "original"].includes(orientation) || orientation === cameraOrientation) return;
  const previous = cameraOrientation;
  cameraOrientationBusy = true;
  cameraOrientation = orientation;
  resetUplinkEncoder();
  applyOrientation(orientation);
  try {
    releaseCameraStream();
    await ensureCameraExclusive();
    showCameraOverlay(false);
  } catch (error) {
    cameraOrientation = previous;
    applyOrientation(previous || autoCameraOrientation());
    showCameraOverlay(true);
    showOutputToast(String(error.message || error), 6000);
  } finally {
    cameraOrientationBusy = false;
    syncCameraAspectControls();
  }
}

function setupCameraAspectControls() {
  const group = document.getElementById("cameraAspectSeg");
  if (!group) return;
  for (const button of group.querySelectorAll("button")) {
    button.addEventListener("click", () => selectCameraOrientation(button.getAttribute("data-camera-orientation")));
  }
}
setupCameraAspectControls();

function currentOrientation() {
  const w = Number(document.getElementById("width").value) || 0;
  const h = Number(document.getElementById("height").value) || 0;
  return h > w ? "portrait" : "landscape";
}
function autoCameraOrientation() {
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
  const portraitViewport = window.innerHeight > window.innerWidth;
  return (isMobile || portraitViewport) ? "portrait" : "landscape";
}
function defaultCameraOrientation() {
  return cameraOrientation || autoCameraOrientation();
}
function orientDims(o) {
  if (o === "original") {
    return CaptureGeometry.originalSize(SERVER_DEFAULTS || {}, camera.videoWidth, camera.videoHeight) ||
      CaptureGeometry.cameraSize(SERVER_DEFAULTS || {}, "portrait");
  }
  return CaptureGeometry.cameraSize(SERVER_DEFAULTS || {}, o);
}
function applyOrientation(o) {
  applyInputGeometry(orientDims(o));
}

function refImageSelected() {
  const el = document.getElementById("refImage");
  return !!(el && el.files && el.files[0]);
}

function maxTemporalIdsValue() {
  const enabled = document.getElementById("useMaxTemporalIds");
  if (!enabled || !enabled.checked) return null;
  const m = Math.floor(Number(document.getElementById("maxTemporalIds").value));
  return Number.isFinite(m) && m > 0 ? m : null;
}

function peCacheKey(rawPrompt, refImage) {
  return JSON.stringify({ prompt: rawPrompt || "", refImage: refImage || "" });
}

function startFrameTimer() {
  if (timer) clearInterval(timer);
  timer = null;
  stopVideoPull();
  if (usingVideoFile) {
    startVideoPull();
  } else {
    const fps = sendTargetFps();
    timer = setInterval(tick, Math.floor(1000 / fps));
  }
  ensureOutputPlaybackTimer(true);
  startNetPingTimer();
}

function startNetPingTimer() {
  if (netPingTimer) clearInterval(netPingTimer);
  netPingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "ping", t: Date.now(), recv: receivedFrames, rtt: netRttLastMs })); } catch (err) {}
    }
    autoQualityTick();
  }, 1000);
}

function readRefImageDataUrl() {
  const el = document.getElementById("refImage");
  const file = el && el.files && el.files[0];
  if (!file) {
    if (injectedRefImageDataUrl) {
      refImagePreviewDataUrl = injectedRefImageDataUrl;
      return Promise.resolve(injectedRefImageDataUrl);
    }
    refImagePreviewDataUrl = null;
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      if (el.files[0] === file && !injectedRefImageDataUrl) refImagePreviewDataUrl = dataUrl;
      resolve(dataUrl);
    };
    reader.onerror = () => reject(reader.error || new Error("failed to read ref image"));
    reader.readAsDataURL(file);
  });
}

function applyRefImagePreview() {
  if (!refImagePreviewDataUrl) return false;
  if (lastSourceObjectUrl) URL.revokeObjectURL(lastSourceObjectUrl);
  lastSourceObjectUrl = null;
  return true;
}

function updateSourceFrameVisibility() {
  const enabled = refImageSelected() || !!refImagePreviewDataUrl;
  if (!enabled) {
    if (lastSourceObjectUrl) URL.revokeObjectURL(lastSourceObjectUrl);
    lastSourceObjectUrl = null;
    return;
  }
  applyRefImagePreview();
}

function resetGarmentCaption() {
  garmentCaptionGeneration += 1;
  if (garmentCaptionController) garmentCaptionController.abort();
  garmentCaptionController = null;
  garmentCaptionLoading = false;
  const promptEl = document.getElementById("prompt");
  if (garmentCaptionPrompt && promptEl.value === garmentCaptionPrompt) promptEl.value = "";
  garmentCaptionPrompt = null;
  garmentCaptionData = null;
  document.getElementById("garmentCaption").style.display = "none";
  document.getElementById("garmentCaptionRetry").style.display = "none";
}

function captionShortText(caption, lang = currentLang) {
  const value = caption && caption[lang === "en" ? "en_short" : "cn_short"];
  return typeof value === "string" ? value.trim() : "";
}

function syncGarmentCaptionLanguage() {
  const text = captionShortText(garmentCaptionData);
  if (!text) return false;
  const promptEl = document.getElementById("prompt");
  // Only translate an automatically filled value; preserve user edits.
  if (!promptEl.value.trim() || promptEl.value === garmentCaptionPrompt) {
    promptEl.value = text;
    garmentCaptionPrompt = text;
    promptEl.dispatchEvent(new Event("input", {bubbles: true}));
  }
  return true;
}

function showGarmentCaption(caption) {
  if (!captionShortText(caption)) throw new Error(t("caption_failed"));
  garmentCaptionData = caption;
  syncGarmentCaptionLanguage();
  document.getElementById("garmentCaptionStatus").textContent = "";
  document.getElementById("garmentCaptionRetry").style.display = "none";
  document.getElementById("garmentCaption").style.display = "none";
}

async function captionUploadedGarment(dataUrl, generation) {
  const controller = new AbortController();
  garmentCaptionController = controller;
  const timeout = setTimeout(() => controller.abort(), 1230000);
  const promptEl = document.getElementById("prompt");
  const requestUrl = new URL("caption-garment", window.location.href);
  try {
    const response = await fetch(requestUrl, {
      method: "POST",
      headers: {"Content-Type": "application/json", "Accept": "application/json"},
      body: JSON.stringify({ref_image: dataUrl, lang: currentLang}),
      signal: controller.signal,
    });
    if (generation !== garmentCaptionGeneration) return;
    const contentType = response.headers.get("Content-Type") || "unknown";
    let diagnostic = `HTTP ${response.status} · ${contentType} · ${requestUrl.origin}${requestUrl.pathname}`;
    if (response.redirected) {
      const finalUrl = new URL(response.url);
      diagnostic += ` → ${finalUrl.origin}${finalUrl.pathname}`;
    }
    if (!/application\/json|\+json\b/i.test(contentType)) {
      throw new Error(`${t("caption_non_json")} ${diagnostic}`);
    }
    let result;
    try {
      result = await response.json();
    } catch (err) {
      if (err.name === "AbortError") throw err;
      throw new Error(`${t("caption_invalid_json")} ${diagnostic}`);
    }
    if (generation !== garmentCaptionGeneration) return;
    if (!response.ok) throw new Error(result.error || t("caption_failed"));
    const caption = result.caption;
    if (!captionShortText(caption, "zh") || !captionShortText(caption, "en")) {
      throw new Error(t("caption_invalid_json"));
    }
    // Read currentLang now, since it may have changed during the request.
    showGarmentCaption(caption);
  } catch (err) {
    if (generation !== garmentCaptionGeneration) return;
    document.getElementById("garmentCaptionStatus").textContent =
      err.name === "AbortError" ? t("caption_failed") : (err.message || t("caption_failed"));
    document.getElementById("garmentCaptionRetry").style.display = "";
  } finally {
    clearTimeout(timeout);
    if (generation === garmentCaptionGeneration) {
      garmentCaptionLoading = false;
      garmentCaptionController = null;
    }
  }
}

async function handleRefImageChange() {
  if (blockGarmentSelection(true)) return;
  resetGarmentCaption();
  const generation = garmentCaptionGeneration;
  injectedRefImageDataUrl = null;
  refImagePreviewDataUrl = null;
  if (!refImageSelected()) {
    if (lastSourceObjectUrl) URL.revokeObjectURL(lastSourceObjectUrl);
    lastSourceObjectUrl = null;
    updateSourceFrameVisibility();
    syncRefThumb();
    updateMetrics();
    return;
  }
  const captionOn = SERVER_DEFAULTS.garment_caption_available !== false;
  if (captionOn) {
    document.getElementById("prompt").value = "";
    garmentCaptionLoading = true;
    document.getElementById("garmentCaption").style.display = "";
    document.getElementById("garmentCaptionStatus").textContent = t("caption_running");
  }
  let dataUrl;
  try {
    dataUrl = await readRefImageDataUrl();
    if (generation !== garmentCaptionGeneration) return;
    applyRefImagePreview();
  } catch (err) {
    if (generation !== garmentCaptionGeneration) return;
    garmentCaptionLoading = false;
    if (captionOn) {
      document.getElementById("garmentCaptionStatus").textContent = t("caption_failed");
      document.getElementById("garmentCaptionRetry").style.display = "";
    }
    return;
  }
  updateSourceFrameVisibility();
  syncRefThumb();
  updateMetrics();
  if (captionOn) await captionUploadedGarment(dataUrl, generation);
  if (generation === garmentCaptionGeneration && cameraSessionActive && sessionGranted &&
      !usingVideoFile && !startingRun && !cameraStopRequested && !finalizeIsForResult &&
      (!captionOn || garmentCaptionData)) {
    suppressPeThisSend = false;
    await send();
  }
}

function updateMaxTemporalIdsVisibility() {
  const enabled = document.getElementById("useMaxTemporalIds").checked;
  document.getElementById("maxTemporalIds").disabled = !enabled;
  if (maxTemporalIdsWrap) maxTemporalIdsWrap.style.display = enabled ? "block" : "none";
}

const DEFAULT_CAMERA_FPS = 22;

function cameraFpsFromFrontend() {
  const value = Number(document.getElementById("fps").value);
  return Number.isFinite(value) && value >= 1 ? Math.min(60, value) : DEFAULT_CAMERA_FPS;
}

function setSamplingFps(value, restart = false) {
  const fps = Math.max(1, Math.min(60, Math.round(Number(value) || DEFAULT_CAMERA_FPS)));

  const hidden = document.getElementById("fps");

  if (hidden) hidden.value = String(fps);
  const tier = document.getElementById("fpsTier");
  if (tier) for (const b of tier.querySelectorAll("button")) {
    b.classList.toggle("on", Number(b.getAttribute("data-fps")) === fps);
  }
  if (restart && timer) {
    clearInterval(timer);
    timer = setInterval(tick, Math.floor(1000 / sendTargetFps()));
  }
  return fps;
}

function cameraTargetFps() {
  if (usingVideoFile) return 22;
  return cameraFpsFromFrontend();
}

function sendTargetFps() {
  if (usingVideoFile) return 22;
  return cameraFpsFromFrontend();
}

function outputPlaybackFps() {
  if (usingVideoFile) return 22;
  const configured = sendTargetFps();
  const measured = cameraMeasuredFps > 0.5 ? cameraMeasuredFps : (cameraTrackFps || configured);
  return Math.max(1, Math.min(configured, measured || configured));
}

function filePlaybackBufferPlan() {
  const raw = SERVER_DEFAULTS && SERVER_DEFAULTS.file_playback_buffer_ms;
  const ms = raw == null ? 1000 : Number(raw);
  const baseMs = Number.isFinite(ms) && ms >= 0 ? ms : 1000;
  const fps = outputPlaybackFps();
  const duration = Number(camera.duration);
  if (!usingVideoFile || !Number.isFinite(duration) || duration <= 0) {
    const bufferFrames = Math.max(1, Math.ceil(fps * baseMs / 1000));
    return {
      bufferFrames, bufferMs: bufferFrames * 1000 / fps,
      sourceLimitFrames: Math.max(MAX_BACKEND_PENDING_FRAMES, bufferFrames + 8),
      outputLimitFrames: Math.max(8, fps, bufferFrames + 8),
    };
  }
  return StreamFileReader.playbackBufferPlan({
    duration, fps, baseMs,
    supplyFps: Number(SERVER_DEFAULTS.file_playback_supply_fps),
    jitterMs: Number(SERVER_DEFAULTS.file_playback_jitter_ms),
    memoryMb: Number(SERVER_DEFAULTS.file_playback_memory_mb),
    width: Number(document.getElementById("width").value),
    height: Number(document.getElementById("height").value),
    maxPendingFrames: MAX_BACKEND_PENDING_FRAMES,
  });
}

function filePlaybackBufferFrames() {
  return (filePlaybackBuffer || filePlaybackBufferPlan()).bufferFrames;
}

function getCameraSettings() {
  const track = stream ? stream.getVideoTracks()[0] : null;
  return track ? track.getSettings() : {};
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function statCell(label, value, tone = "") {
  const cls = tone ? ` ${tone}` : "";
  return `<div class="stat"><div class="stat-label">${escapeHtml(label)}</div><div class="stat-value${cls}">${escapeHtml(value)}</div></div>`;
}

function renderStageTimings() {
  if (!sessionProfileTimings) return;
  const p = chunkProfileLast;
  if (!p || p.dit_denoise_s === undefined) return;
  const ms = (key) => {
    const v = Number(p[key]);
    return Number.isFinite(v) ? v * 1000 : null;
  };
  const cards = [];
  const push = (label, key, tone = "") => cards.push(statCell(label, fmt(ms(key), "ms"), tone));

  const _encQ = (typeof upEncoder !== "undefined" && upEncoder) ? (upEncoder.encodeQueueSize || 0) : 0;
  const _wsBuf = (ws && ws.readyState === WebSocket.OPEN) ? (ws.bufferedAmount || 0) : 0;
  cards.push(statCell(t("stage_enc_q"), String(_encQ), _encQ >= 3 ? "warn" : ""));
  cards.push(statCell(t("stage_ws_buf"), (_wsBuf / 1024).toFixed(0) + " KB", _wsBuf > 131072 ? "warn" : ""));
  const _recvQ = (typeof outputFrameQueue !== "undefined" && outputFrameQueue) ? outputFrameQueue.length : 0;
  cards.push(statCell(t("stage_recv_q"), _recvQ + " · " + (outCodecH264 ? "h264" : "mjpeg"), _recvQ >= 16 ? "warn" : ""));
  if (playoutClockEnabled()) {
    const _playoutBuffer = typeof playbackBufferFrames === "number" ? playbackBufferFrames : 0;
    const _underruns = typeof playbackUnderruns === "number" ? playbackUnderruns : 0;
    cards.push(statCell(t("stage_playout_q"), _recvQ + "/" + _playoutBuffer + " · " + _underruns,
      _underruns > 0 ? "warn" : ""));
  }

  if (Number.isFinite(Number(p.jpeg_decode_ms))) {
    cards.push(statCell(t("stage_jpeg"), fmt(Number(p.jpeg_decode_ms), "ms")));
  }
  push(t("stage_pil"), "frames_to_tensor_s");
  push(t("stage_vae_enc"), "vae_encode_s");
  push(t("stage_dit"), "dit_denoise_s", "accent");
  push(t("stage_kv"), "kv_store_s");
  push(t("stage_vae_dec"), "vae_decode_s");
  if (Number.isFinite(Number(p.h264_encode_s))) {
    cards.push(statCell(t("stage_h264"), fmt(Number(p.h264_encode_s) * 1000, "ms")));
  }
  push(t("stage_q_enc"), "q_wait_encode_s");
  push(t("stage_q_dit"), "q_wait_dit_s");
  push(t("stage_q_dec"), "q_wait_decode_s");
  push(t("stage_q_pseudo"), "q_wait_pseudo_s");
  push(t("stage_q_post"), "q_wait_postprocess_s");
  const wsSendMs = Number.isFinite(Number(p.ws_send_s)) ? ms("ws_send_s") : lastWsSendMs;
  const residenceMs = Number.isFinite(Number(p.server_residence_s)) ? ms("server_residence_s") : lastServerResidenceMs;
  cards.push(statCell(t("stage_ws"), fmt(wsSendMs, "ms")));
  cards.push(statCell(t("stage_total"), fmt(ms("total_server_chunk_s"), "ms"), "warn"));
  cards.push(statCell(t("stage_residence"), fmt(residenceMs, "ms"), "warn"));

  stageTimings.innerHTML = cards.join("");
}

// Browser-clock instant at which this output frame's source frame left the page.
// Camera frames carry it as t_capture_ms; file frames carry a media timestamp
// instead, so the real send time comes from the fileFrameSentAt ledger.
function latencySentAtMs(meta) {
  if (!meta) return null;
  if (!usingVideoFile) {
    const captured = Number(meta.t_capture_ms);
    return Number.isFinite(captured) ? captured : null;
  }
  const started = fileFrameSentAt.get(Number(meta.source_seq));
  return started === undefined ? null : started;
}

// Freezes the upload -> return legs the moment the frame arrives. It cannot be
// deferred to paint time: displayOutputFrame drops the frame's entry from
// fileFrameSentAt, so latencySentAtMs would stop resolving for file playback.
function recordLatencySample(meta) {
  const lat = meta && meta.latency;
  const sentAt = latencySentAtMs(meta);
  if (!lat || sentAt === null) return;
  // Chunk fill only has one meaningful value per chunk: frame 0 waits for the
  // whole chunk to fill, frame N waits for the remaining N frames. Averaging
  // every frame understates the real fill time, so keep the chunk head as the
  // only latency sample. Meta without a chunk index (older server) still
  // samples every frame.
  const frameIndex = Number(meta.index);
  if (!usingVideoFile && Number.isFinite(frameIndex) && frameIndex !== 0) return;
  const recvAt = Date.now();
  if (!(recvAt - sentAt >= 0 && recvAt - sentAt < 60000)) return;

  const num = (value) => (value !== null && value !== undefined && Number.isFinite(Number(value)) ? Number(value) : null);
  const offset = clockOffsetMs;
  const submitWall = num(lat.submit_wall_ms);
  const packedWall = num(lat.packed_wall_ms);
  // Splits the old single upload bar at the two points where the frame changes
  // hands. `gather` is the chunk head waiting for its chunk to fill and is set
  // by the chunk size and the send fps alone, so reading it apart from the rest is
  // what separates the structural floor from what tuning transport or ingest can
  // actually win back.
  const captureLast = num(lat.capture_last_wall_ms);
  const recvLast = num(lat.recv_last_wall_ms);
  // Both stamps are client-clock, so this span carries no skew error.
  const gather = captureLast !== null ? Math.max(0, captureLast - sentAt) : 0;
  // Both stamps are server-clock, so this one is exact too.
  const ingest = recvLast !== null && submitWall !== null
    ? Math.max(0, submitWall - recvLast) : 0;
  // Clock offset shifts uplink and return oppositely; it never changes pipeline wait.
  meta.__lat = {
    sentAt,
    recvAt,
    gather,
    uplink: offset !== null && submitWall !== null
      ? Math.max(0, submitWall - offset - sentAt - gather - ingest) : null,
    ingest,
    vaeEncode: num(lat.vae_encode_ms),
    dit: num(lat.dit_ms),
    vaeDecode: num(lat.vae_decode_ms),
    pack: num(lat.pack_ms),
    queue: num(lat.pipeline_wait_ms),
    deliver: offset !== null && packedWall !== null
      ? Math.max(0, recvAt + offset - packedWall) : null,
  };
}

// File totals exclude frame gathering, uplink, and playback after arrival.
function commitLatencySample(meta, shownAtMs) {
  const pending = meta && meta.__lat;
  if (!pending) return;
  meta.__lat = null;
  const fileExcluded = pending.gather
    + (Number.isFinite(pending.uplink) ? pending.uplink : 0);
  const total = usingVideoFile
    ? pending.recvAt - pending.sentAt - fileExcluded
    : shownAtMs - pending.sentAt;
  if (!(total >= 0 && total < 60000)) return;

  const stages = {
    gather: usingVideoFile ? 0 : pending.gather,
    uplink: usingVideoFile ? 0 : pending.uplink,
    ingest: pending.ingest,
    vaeEncode: pending.vaeEncode,
    dit: pending.dit,
    vaeDecode: pending.vaeDecode,
    pack: pending.pack,
    queue: pending.queue,
    deliver: pending.deliver,
    playout: usingVideoFile ? 0 : Math.max(0, shownAtMs - pending.recvAt),
  };

  const alpha = 0.25;
  if (latStageEma === null) latStageEma = {};
  for (const stage of LAT_STAGES) {
    const value = stages[stage.key];
    const prev = latStageEma[stage.key];
    const excluded = usingVideoFile
      && (stage.key === "gather" || stage.key === "uplink" || stage.key === "playout");
    latStageEma[stage.key] = excluded ? 0
      : value === null ? null
      : Number.isFinite(prev) ? prev + alpha * (value - prev) : value;
  }
  latTotalEma = latTotalEma === null ? total : latTotalEma + alpha * (total - latTotalEma);
}

function renderLatencyBreakdown() {
  if (!debugPanelsVisible) {
    latPanel.style.display = "none";
    return;
  }
  if (latTotalEma === null) return;
  latPanel.style.display = "";
  latTotalEl.textContent = `${t("lat_total")} ${Math.round(latTotalEma)} ms`;
  const visibleStages = usingVideoFile
    ? LAT_STAGES.filter((stage) => !["gather", "uplink", "playout"].includes(stage.key))
    : LAT_STAGES;
  const values = visibleStages.map((stage) => {
    const value = latStageEma ? latStageEma[stage.key] : undefined;
    return Number.isFinite(value) ? value : null;
  });
  const sum = values.reduce((acc, value) => acc + (value || 0), 0);
  latBar.innerHTML = visibleStages.map((stage, i) => {
    const grow = sum > 0 ? (values[i] || 0) / sum : 0;
    const background = stage.key === "queue"
      ? "repeating-linear-gradient(135deg, #94a3b8 0 4px, #cbd5e1 4px 8px)" : stage.color;
    const text = values[i] === null ? "-" : `${Math.round(values[i])} ms`;
    return `<span style="flex:${grow.toFixed(4)} 0 0;background:${background}" title="${escapeHtml(t(stage.label))} · ${text}"></span>`;
  }).join("");
  latLegend.innerHTML = visibleStages.map((stage, i) => {
    const text = values[i] === null ? "-" : `${Math.round(values[i])} ms`;
    return `<div class="lat-item"><div class="lat-name">`
      + `<span class="lat-dot" style="background:${stage.color}"></span>${escapeHtml(t(stage.label))}</div>`
      + `<div class="lat-ms">${text}</div></div>`;
  }).join("");
}

function newFileUploadTiming() {
  return { frames: [], waits: [], renderedAt: -Infinity };
}

function createFileUploadTiming() {
  if (!fileFpsDebugEnabled || !usingVideoFile || !sessionGranted || fileOutputComplete) return null;
  return { meter: fileUploadTiming, startedAt: performance.now(), stages: {} };
}

function recordFileUploadTiming(timing, stage, ms) {
  if (!timing || timing.meter !== fileUploadTiming || !fileFpsDebugEnabled || !usingVideoFile || !sessionGranted || fileOutputComplete) return;
  timing.stages[stage] = (timing.stages[stage] || 0) + ms;
  if (stage.startsWith("wait_")) {
    const now = performance.now();
    fileUploadTiming.waits = fileUploadTiming.waits.filter(wait => wait.end > now - FILE_UPLOAD_TIMING_WINDOW_MS);
    fileUploadTiming.waits.push({ stage, start: now - ms, end: now });
  }
}

function finishFileUploadStage(timing, stage, startedAt) {
  if (timing) recordFileUploadTiming(timing, stage, performance.now() - startedAt);
}

function commitFileUploadTiming(timing) {
  if (!timing || timing.meter !== fileUploadTiming || !fileFpsDebugEnabled || !usingVideoFile || !sessionGranted || fileOutputComplete) return;
  const now = performance.now();
  fileUploadTiming.frames = fileUploadTiming.frames.filter(frame => frame.at > now - FILE_UPLOAD_TIMING_WINDOW_MS);
  // Shared, not copied: PNG encode/send stages finish after the pump commits the frame.
  fileUploadTiming.frames.push({ at: now, stages: timing.stages });
  renderFileUploadTiming();
}

function fileUploadWaitReason(targetWs) {
  if (pePausedSend) return "wait_paused";
  if (backendPendingFrames() >= MAX_BACKEND_PENDING_FRAMES) return "wait_backend";
  if ((targetWs.bufferedAmount || 0) >= uplinkSocketHighWater()) return "wait_socket";
  const plan = filePlaybackBuffer || filePlaybackBufferPlan();
  if (fileSourceFrames.size >= plan.sourceLimitFrames) return "wait_source";
  if (outputFrameQueue.length >= plan.outputLimitFrames) return "wait_output";
  return "wait_retry";
}

function getFileUploadTiming() {
  const now = performance.now(), left = now - FILE_UPLOAD_TIMING_WINDOW_MS;
  fileUploadTiming.frames = fileUploadTiming.frames.filter(frame => frame.at > left);
  fileUploadTiming.waits = fileUploadTiming.waits.filter(wait => wait.end > left);
  const stages = {}, waitMs = {};
  for (const stage of FILE_UPLOAD_TIMING_STAGES) {
    const values = fileUploadTiming.frames.map(frame => frame.stages[stage]).filter(value => value !== undefined).sort((a, b) => a - b);
    const totalMs = values.reduce((sum, value) => sum + value, 0);
    stages[stage] = { count: values.length, totalMs,
      meanMs: values.length ? totalMs / values.length : null,
      p95Ms: values.length ? values[Math.ceil(values.length * 0.95) - 1] : null };
    if (stage.startsWith("wait_")) waitMs[stage] = 0;
  }
  for (const wait of fileUploadTiming.waits) waitMs[wait.stage] += Math.max(0, Math.min(now, wait.end) - Math.max(left, wait.start));
  return { windowMs: FILE_UPLOAD_TIMING_WINDOW_MS, frames: fileUploadTiming.frames.length, stages, waitMs,
    codec: upCodecPng ? "PNG" : upCodecH264 ? "H264" : "MJPEG", queues: {
      backendPending: backendPendingFrames(), socketBytes: ws ? ws.bufferedAmount || 0 : 0,
      encoderPending: upEncoder ? upEncoder.encodeQueueSize : pngUplinkInflight,
      sourceFrames: fileSourceFrames.size, outputFrames: outputFrameQueue.length,
    } };
}

function formatDebugFps(value) {
  return value === null || value === undefined ? "—" : `${value.toFixed(1)} FPS`;
}

function fileFpsDisplay() {
  const now = performance.now();
  const active = !!(ws && ws.readyState === WebSocket.OPEN && sessionGranted && !fileOutputComplete);
  return {
    active,
    browser: active ? sendActualFps : null,
    ditInput: fileFpsValue(fileDitInputMeter, now),
    ditOutput: fileFpsValue(fileDitOutputMeter, now),
  };
}

function timelineDebugSnapshot() {
  const timeline = typeof window !== "undefined" ? window.wanPipelineTimeline : null;
  if (!timeline || typeof timeline.debugSnapshot !== "function") return null;
  return timeline.debugSnapshot();
}

function fileDebugSnapshot() {
  const fps = fileFpsDisplay();
  const timing = getFileUploadTiming();
  const latency = typeof latTotalEma !== "undefined" && latTotalEma !== null && typeof LAT_STAGES !== "undefined"
    ? { totalMs: latTotalEma, stages: Object.fromEntries(LAT_STAGES.map(stage => [
      stage.key, typeof latStageEma !== "undefined" && latStageEma ? latStageEma[stage.key] ?? null : null])) }
    : null;
  const server = typeof chunkProfileLast !== "undefined" && chunkProfileLast ? {
    chunk_idx: chunkProfileLast.chunk_idx, valid_input_frames: chunkProfileLast.valid_input_frames,
    t_dit_start: chunkProfileLast.t_dit_start, t_dit_end: chunkProfileLast.t_dit_end,
    dit_denoise_s: chunkProfileLast.dit_denoise_s, vae_encode_s: chunkProfileLast.vae_encode_s,
    vae_decode_s: chunkProfileLast.vae_decode_s, total_server_chunk_s: chunkProfileLast.total_server_chunk_s,
  } : null;
  return {
    at: performance.now(),
    mode: usingVideoFile ? "file" : "camera",
    active: fps.active,
    fps: { browser: fps.browser, ditInput: fps.ditInput, ditOutput: fps.ditOutput },
    codec: timing.codec,
    windowMs: timing.windowMs,
    frames: timing.frames,
    queues: timing.queues,
    stages: FILE_UPLOAD_TIMING_STAGES.map(stage => ({
      stage: t("file_timing_" + stage),
      key: stage,
      meanMs: timing.stages[stage].meanMs,
      p95Ms: timing.stages[stage].p95Ms,
      count: timing.stages[stage].count,
    })),
    waits: Object.fromEntries(Object.entries(timing.waitMs)
      .map(([stage, ms]) => [t("file_timing_" + stage), ms])),
    latency,
    server,
    timeline: timelineDebugSnapshot(),
  };
}

function emitTimelineDebugConsole(timeline) {
  if (typeof console === "undefined" || !timeline) return;
  const open = typeof console.groupCollapsed === "function" ? console.groupCollapsed
    : typeof console.group === "function" ? console.group : null;
  if (open) open.call(console, "[wan debug] 流水线相对时间轴 · ms");
  if (console.log) {
    console.log(timeline.status_text);
    if (timeline.axis) console.log("时间轴", timeline.axis);
    else console.log("尚无 timeline；不使用旧 profile 字段生成时间轴。");
    for (const note of timeline.notes || []) console.log(note);
  }
  const lanes = [];
  for (const chunk of timeline.chunks || []) {
    if (!chunk.present) {
      lanes.push({ chunk: chunk.chunk_number, lane: "等待 chunk " + chunk.chunk_number, state: "waiting" });
      continue;
    }
    for (const lane of chunk.lanes || []) {
      const spans = lane.intervals && lane.intervals.length > 1 ? lane.intervals : [lane];
      for (const span of spans) {
        lanes.push({ chunk: chunk.chunk_number, total_ms: chunk.total_ms, lane: lane.label,
          state: lane.state, note: lane.note || null, start_ms: span.start_rel_ms,
          end_ms: span.end_rel_ms, duration_ms: span.duration_ms });
      }
    }
  }
  const table = rows => {
    if (typeof console.table === "function") console.table(rows);
    else if (console.log) console.log(rows);
  };
  if (lanes.length) table(lanes);
  if (timeline.statistics && timeline.statistics.length) table(timeline.statistics);
  if (timeline.rows && timeline.rows.length) table(timeline.rows);
  if (typeof console.groupEnd === "function") console.groupEnd();
}

function emitFileDebugConsole(snapshot) {
  if (typeof console === "undefined" || !snapshot) return snapshot;
  const title = `[wan debug] ${t("file_fps_title")} · ${t("file_fps_browser")} ${formatDebugFps(snapshot.fps.browser)}`
    + ` · ${t("file_fps_dit_input")} ${formatDebugFps(snapshot.fps.ditInput)}`
    + ` → ${t("file_fps_dit_output")} ${formatDebugFps(snapshot.fps.ditOutput)}`;
  const open = typeof console.groupCollapsed === "function" ? console.groupCollapsed
    : typeof console.group === "function" ? console.group : null;
  if (open) open.call(console, title);
  else if (console.log) console.log(title);
  if (console.log) {
    console.log(`${snapshot.codec} · ${t("file_timing_queues")}:`, snapshot.queues);
    console.log(`${t("file_timing_waits")}:`, snapshot.waits);
  }
  if (typeof console.table === "function") console.table(snapshot.stages);
  else if (console.log) console.log(snapshot.stages);
  if (snapshot.latency && console.log) console.log(t("lat_title"), snapshot.latency);
  if (snapshot.server && console.log) console.log("server profile", snapshot.server);
  if (snapshot.timeline) emitTimelineDebugConsole(snapshot.timeline);
  if (typeof console.groupEnd === "function") console.groupEnd();
  return snapshot;
}

function renderDebugConsole() {
  if (!fileFpsDebugEnabled || !usingVideoFile) return null;
  const now = performance.now();
  if (now - fileUploadTiming.renderedAt < FILE_DEBUG_CONSOLE_INTERVAL_MS) return null;
  fileUploadTiming.renderedAt = now;
  return emitFileDebugConsole(fileDebugSnapshot());
}

function renderFileUploadTiming() {
  return renderDebugConsole();
}

function newFileFpsMeter() {
  return { first: null, last: null, receivedAt: 0, right: null, intervals: [], ready: false };
}

function resetFileFpsDebug() {
  fileDitInputMeter = newFileFpsMeter();
  fileDitOutputMeter = newFileFpsMeter();
  fileUploadTiming = newFileUploadTiming();
}

function setDebugPanelsVisible(enabled) {
  debugPanelsVisible = Boolean(enabled);
  if (typeof window !== "undefined" && window.wanPipelineTimeline &&
      typeof window.wanPipelineTimeline.setVisible === "function") {
    window.wanPipelineTimeline.setVisible(debugPanelsVisible);
  }
  if (typeof latPanel !== "undefined" && latPanel) {
    if (!debugPanelsVisible) latPanel.style.display = "none";
    else if (typeof renderLatencyBreakdown === "function") renderLatencyBreakdown();
  }
  if (typeof stageTimingsPanel !== "undefined" && stageTimingsPanel) {
    if (!debugPanelsVisible) stageTimingsPanel.style.display = "none";
    else if (typeof renderStageTimings === "function") renderStageTimings();
  }
  return debugPanelsVisible;
}

function setFileFpsDebugEnabled(enabled) {
  fileFpsDebugEnabled = Boolean(enabled);
  setDebugPanelsVisible(fileFpsDebugEnabled);
  resetFileFpsDebug();
  if (typeof console === "undefined") return;
  const say = typeof console.info === "function" ? console.info : console.log;
  if (say) say.call(console, fileFpsDebugEnabled
    ? "[wan debug] enabled: wanDebug.snapshot() / dump() / timeline() / setPanelsVisible(false) / disable()"
    : "[wan debug] disabled");
}

function installWanDebug() {
  if (typeof window === "undefined") return null;
  const api = {
    version: "2026-11-06",
    get enabled() { return fileFpsDebugEnabled; },
    get panelsVisible() { return debugPanelsVisible; },
    setPanelsVisible(enabled) { return setDebugPanelsVisible(enabled); },
    enable() { setFileFpsDebugEnabled(true); return fileDebugSnapshot(); },
    disable() { setFileFpsDebugEnabled(false); },
    toggle() { setFileFpsDebugEnabled(!fileFpsDebugEnabled); return fileFpsDebugEnabled; },
    snapshot() { return fileDebugSnapshot(); },
    dump() { return emitFileDebugConsole(fileDebugSnapshot()); },
    timeline() { return timelineDebugSnapshot(); },
    dumpTimeline() {
      const timeline = timelineDebugSnapshot();
      if (timeline) emitTimelineDebugConsole(timeline);
      return timeline;
    },
    help() {
      if (typeof console === "undefined" || typeof console.table !== "function") return api.version;
      console.table([
        { api: "wanDebug.enable()", desc: "开启 debug 并返回当前快照" },
        { api: "wanDebug.disable()", desc: "关闭 debug 并隐藏所有面板" },
        { api: "wanDebug.toggle()", desc: "切换 debug 开关" },
        { api: "wanDebug.snapshot()", desc: "返回 JSON 快照（含 timeline）" },
        { api: "wanDebug.dump()", desc: "立即打印一次完整 debug 信息" },
        { api: "wanDebug.timeline()", desc: "返回流水线时间轴快照" },
        { api: "wanDebug.dumpTimeline()", desc: "立即打印流水线时间轴" },
        { api: "wanDebug.setPanelsVisible(bool)", desc: "统一显示/隐藏所有 debug 面板" },
      ]);
      return api.version;
    },
  };
  // 页面可能残留旧版本对象：原地补全缺失方法，避免只更新一部分接口。
  const existing = window.wanDebug;
  if (existing && (typeof existing === "object" || typeof existing === "function")) {
    try {
      Object.defineProperties(existing, Object.getOwnPropertyDescriptors(api));
      return existing;
    } catch (err) {
      // 旧对象不可扩展时退回整体替换。
    }
  }
  window.wanDebug = api;
  return window.wanDebug;
}
installWanDebug();
// 防止其他脚本或旧版本页面在加载过程中覆盖/部分覆盖全局对象。
if (typeof document !== "undefined" && document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", installWanDebug);
}
if (typeof window !== "undefined") {
  window.addEventListener("load", installWanDebug);
}

function recordFileFpsSample(meter, timestamp, frames, now) {
  if (!Number.isFinite(timestamp) || timestamp < 0) return;
  if (meter.last !== null && timestamp <= meter.last) return;
  if (meter.last === null) {
    meter.first = timestamp;
  } else {
    meter.intervals.push({ start: meter.last, end: timestamp, frames });
    meter.ready = true;
  }
  meter.last = timestamp;
  meter.receivedAt = now;
  meter.right = Math.max(meter.right ?? timestamp, timestamp);
}

function fileFpsValue(meter, now) {
  if (!meter.ready) return null;
  const right = Math.max(meter.right, meter.last + Math.max(0, now - meter.receivedAt) / 1000);
  meter.right = right;
  const left = Math.max(meter.first, right - FILE_DIT_FPS_WINDOW_SECONDS);
  meter.intervals = meter.intervals.filter(interval => interval.end > left);
  const frames = meter.intervals.reduce((sum, interval) => {
    const overlap = Math.max(0, Math.min(right, interval.end) - Math.max(left, interval.start));
    return sum + interval.frames * overlap / (interval.end - interval.start);
  }, 0);
  return right > left ? frames / (right - left) : null;
}

function recordFileDitFps(profile) {
  if (!fileFpsDebugEnabled || !usingVideoFile || !sessionGranted || fileOutputComplete || !profile) return;
  const frames = profile.valid_input_frames;
  if (!Number.isInteger(frames) || frames < 0) return;
  const now = performance.now();
  recordFileFpsSample(fileDitInputMeter, profile.t_dit_start, frames, now);
  recordFileFpsSample(fileDitOutputMeter, profile.t_dit_end, frames, now);
  renderFileFpsDebug();
}

function renderFileFpsDebug() {
  return renderDebugConsole();
}

function updateMetrics() {
  renderLatencyBreakdown();
  renderStageTimings();
  renderFileFpsDebug();
  if (netReadoutEl) {
    const _rtt = netRttLastMs;
    const _hi = _rtt !== null && _rtt !== undefined && _rtt > 300;
    const _fd = flowDropAt > 0 && Date.now() - flowDropAt < 3000;
    const _ua = upAuto && !upAutoHigh && ws && ws.readyState === WebSocket.OPEN;
    let _tail = "";
    if (_hi) _tail = autoQuality ? (autoQTier < 2 ? t("q_downgrade_auto") : "") : t("q_downgrade_hint");
    if (_ua) _tail = t("up_auto_tail");
    if (_fd) _tail = t("flow_drop_tail");
    netReadoutEl.textContent = t("net_label") + " " + fmt(_rtt, "ms") + _tail;
    netReadoutEl.classList.toggle("net-warn", _hi || _fd || _ua);
  }
  if (dispLatencyEl) {
    dispLatencyEl.textContent = t("disp_label") + " " + fmt(editLatencyLastMs, "ms");
  }
  fpsReadoutEl.textContent = t("fps_label") + " " + sendActualFps.toFixed(1) + "/" + receiveActualFps.toFixed(1) + "/" + editActualFps.toFixed(1);
  updateResBanner();
}

function updateRateMeters() {
  const now = performance.now();
  const elapsed = Math.max((now - meterStartedAt) / 1000, 0.001);
  sendActualFps = sentFramesWindow / elapsed;
  receiveActualFps = receivedFramesWindow / elapsed;
  editActualFps = displayedFramesWindow / elapsed;
  sentFramesWindow = 0;
  receivedFramesWindow = 0;
  displayedFramesWindow = 0;
  meterStartedAt = now;
  ensureOutputPlaybackTimer();
  updateMetrics();
}

function disposeItem(item) {
  if (!item) return;
  if (item.bmp) { try { item.bmp.close(); } catch (e) {} item.bmp = null; }
  if (item.url) { try { URL.revokeObjectURL(item.url); } catch (e) {} item.url = null; }
}

function blankOutputPane() {
  if (lastObjectUrl) URL.revokeObjectURL(lastObjectUrl);
  lastObjectUrl = null;
  if (pendingRevokeUrl) { URL.revokeObjectURL(pendingRevokeUrl); pendingRevokeUrl = null; }
  outputImg.onload = outputImg.onerror = null;
  outputImg.removeAttribute("src");
  outputCanvasCtx.clearRect(0, 0, outputCanvas.width, outputCanvas.height);
  // Ambient repaints draw over old pixels, so a cleared output would keep the previous video's backdrop.
  const ambientCtx = outputAmbientCanvas && outputAmbientCanvas.getContext("2d");
  if (ambientCtx) ambientCtx.clearRect(0, 0, outputAmbientCanvas.width, outputAmbientCanvas.height);
  setOutputMediaAvailable(false);
}



function displayOutputFrame(item) {
  if (!item) return;
  const frameGeneration = usingVideoFile ? filePreview.generation : null;
  if (usingVideoFile && !item.sourcePaired) {
    const seq = Number(item.meta.source_seq);
    const source = fileSourceFrames.get(seq);
    if (!source && fileIngestServer) {
      item.sourcePaired = true;
      return displayOutputFrame(item);
    }
    if (!source) throw new Error(`Missing source frame ${seq}`);
    filePreview.paint(source, item.meta.t_capture_ms, () => {
      item.sourcePaired = true;
      outputCanvas.dataset.mediaTimeMs = String(item.meta.t_capture_ms);
      outputCanvas.dataset.sourceSeq = String(seq);
      filePreview.canvas.dataset.sourceSeq = String(seq);
      displayOutputFrame(item);
    });
    source.close();
    fileSourceFrames.delete(seq);
    return;
  }
  if (item.meta && item.meta.t_capture_ms) lastShownCaptureMs = Number(item.meta.t_capture_ms);
  if (outputWaitingFace) {
    outputWaitingFace = false;
    waitHintReason = null;
    if (!usingVideoFile && outputWaitOverlay) outputWaitOverlay.style.display = "none";
  }
  if (item.meta) item.meta.__decodedAtMs = item.receivedAtMs;
  if (item.bmp) {
    if (outputCanvas.width !== item.bmp.width || outputCanvas.height !== item.bmp.height) {
      outputCanvas.width = item.bmp.width;
      outputCanvas.height = item.bmp.height;
    }
    outputCanvasCtx.drawImage(item.bmp, 0, 0);
    if (usingVideoFile && outputWaitOverlay) outputWaitOverlay.style.display = "none";
    noteFileFramePresented(item.meta, frameGeneration);

    window.wanPipelineTimeline.present(item.meta, Date.now());
    item.bmp.close();
    item.bmp = null;
  } else {
    if (pendingRevokeUrl) { URL.revokeObjectURL(pendingRevokeUrl); pendingRevokeUrl = null; }
    pendingRevokeUrl = lastObjectUrl;
    lastObjectUrl = item.url;
    const finishImage = function() {
      if (pendingRevokeUrl) { URL.revokeObjectURL(pendingRevokeUrl); pendingRevokeUrl = null; }
      outputImg.onload = outputImg.onerror = null;
    };
    outputImg.onload = function() {
      finishImage();
      noteFileFramePresented(item.meta, frameGeneration);

      window.wanPipelineTimeline.present(item.meta, Date.now());
    };
    outputImg.onerror = function() {
      finishImage();
      if (usingVideoFile && frameGeneration === filePreview.generation) {
        filePlaybackError = true;
        syncFileDownloadAvailability();
      }
    };
    outputImg.src = item.url;
  }
  setOutputMediaAvailable(true);
  displayedFrames += 1;
  displayedFramesWindow += 1;
  const meta = item.meta;
  if (meta) {
    const latency = captureLatency(meta);
    editLatencyLastMs = latency;
    serverChunkLastSec = Number(meta.server_elapsed || 0);
    chunkProfileLast = meta.profile || chunkProfileLast;
    commitLatencySample(meta, Date.now());
  }
  if (usingVideoFile && item.meta) fileFrameSentAt.delete(Number(item.meta.source_seq));
  if (usingVideoFile && fileIngestServer && item.meta && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "playback_ack", seq: Number(item.meta.source_seq) }));
  }
  updateMetrics();
}

function playoutClockEnabled() {
  const d = (typeof SERVER_DEFAULTS !== "undefined" && SERVER_DEFAULTS) ? SERVER_DEFAULTS : {};
  return d.playout_clock === true || d.playout_clock === "true";
}

function playbackFps() {
  const fps = Number(outputPlaybackFps());
  return Number.isFinite(fps) && fps > 0 ? Math.min(60, fps) : 22;
}

// Legacy smooth playback: show a frame once its age reaches the worst observed
// frame age plus the configured target. Kept as the default trade-off.
function legacyAlignTargetMs() {
  return Math.min(2500, Math.max(200, alignMaxAgeMs + targetOutputQueueDelayMs()));
}

function pumpLegacyOutputFrame() {
  if (usingVideoFile || !smoothPlaybackEnabled() || playoutClockEnabled()) return;
  const T = legacyAlignTargetMs();
  const now = Date.now();
  if (outputFrameQueue.length > 0) {
    const head = outputFrameQueue[0];
    const tcap = head.meta && Number(head.meta.t_capture_ms);
    if (!tcap || (now - tcap) >= T) displayOutputFrame(outputFrameQueue.shift());
  }
  ensureLegacyPlaybackTimer();
}

function stopLegacyPlaybackTimer() {
  if (legacyPlaybackTimer) clearInterval(legacyPlaybackTimer);
  legacyPlaybackTimer = null;
  legacyPlaybackIntervalMs = null;
}

function stopAllOutputPlaybackTimers() {
  stopOutputPlaybackTimer();
  stopLegacyPlaybackTimer();
}

function ensureLegacyPlaybackTimer(force = false) {
  if (usingVideoFile || !smoothPlaybackEnabled() || playoutClockEnabled()) {
    stopLegacyPlaybackTimer();
    return;
  }
  const intervalMs = Math.max(16, Math.round(1000 / playbackFps()));
  if (!force && legacyPlaybackTimer && legacyPlaybackIntervalMs === intervalMs) return;
  stopLegacyPlaybackTimer();
  legacyPlaybackIntervalMs = intervalMs;
  legacyPlaybackTimer = setInterval(pumpLegacyOutputFrame, intervalMs);
}

function playbackTargetBufferFrames() {
  const configured = Math.ceil(playbackFps() * targetOutputQueueDelayMs() / 1000);
  return Math.max(PLAYBACK_BUFFER_MIN_FRAMES,
    Math.min(PLAYBACK_BUFFER_MAX_FRAMES, configured));
}

function playbackMaxBufferFrames() {
  const configured = Math.ceil(playbackFps() * maxOutputQueueDelayMs() / 1000);
  return Math.max(playbackTargetBufferFrames(),
    Math.min(PLAYBACK_BUFFER_MAX_FRAMES, configured));
}

function resetOutputPlaybackClock() {
  playbackFrameMs = 1000 / playbackFps();
  playbackNextDeadline = 0;
  playbackStarted = false;
  playbackIdle = false;
  playbackBufferFrames = 0;
  playbackBufferChangedAt = performance.now();
  playbackLastShownAt = 0;
}

function stopOutputPlaybackTimer() {
  if (outputPlaybackTimer) clearTimeout(outputPlaybackTimer);
  outputPlaybackTimer = null;
}

function ensureOutputPlaybackBuffer() {
  if (!playbackBufferFrames) {
    playbackBufferFrames = playbackTargetBufferFrames();
  } else {
    playbackBufferFrames = Math.max(PLAYBACK_BUFFER_MIN_FRAMES,
      Math.min(playbackMaxBufferFrames(), playbackBufferFrames));
  }
  return playbackBufferFrames;
}

function scheduleOutputPlayback(delayMs) {
  stopOutputPlaybackTimer();
  outputPlaybackTimer = setTimeout(pumpOutputFrame, Math.max(0, delayMs));
}

function pumpOutputFrame() {
  outputPlaybackTimer = null;
  if (usingVideoFile || !smoothPlaybackEnabled() || !playoutClockEnabled()) return;
  const now = performance.now();
  ensureOutputPlaybackBuffer();

  if (outputFrameQueue.length === 0) {
    // Keep the last painted frame; an empty queue only counts as an underrun
    // once the gap shows up in the presented cadence.
    playbackIdle = playbackStarted;
    playbackNextDeadline = now + playbackFrameMs;
    scheduleOutputPlayback(playbackFrameMs);
    return;
  }

  if (!playbackStarted) {
    if (outputFrameQueue.length < playbackBufferFrames) {
      scheduleOutputPlayback(5);
      return;
    }
    playbackStarted = true;
    playbackIdle = false;
    playbackNextDeadline = now;
  } else if (playbackIdle) {
    // Resume on the first available frame; re-priming would extend the stall.
    playbackIdle = false;
    playbackNextDeadline = now;
  }

  // Only trim beyond a full chunk's burst; a normal batch is supply, not backlog.
  if (outputFrameQueue.length > playbackBufferFrames + PLAYBACK_BURST_ALLOWANCE_FRAMES) {
    const dropped = outputFrameQueue.shift();
    if (dropped) { disposeItem(dropped); outputQueueDroppedFrames += 1; }
  }

  let shown = 0;
  // Drain sustained backlog at up to 1.25x so the display queue returns to the
  // 180 ms watermark instead of parking above it as permanent latency.
  const backlog = Math.max(0, outputFrameQueue.length - playbackBufferFrames);
  const drainScale = backlog > 0
    ? Math.max(0.8, 1 - Math.min(0.2, backlog / 40)) : 1;
  const targetInterval = playbackFrameMs * drainScale;
  while (outputFrameQueue.length > 0
      && shown < 2
      && performance.now() >= playbackNextDeadline) {
    const shownAt = performance.now();
    if (playbackLastShownAt && shownAt - playbackLastShownAt > playbackFrameMs * 1.5) {
      // Presented cadence actually broke: raise the watermark for the next
      // chunks, but never re-prime (that would extend the visible stall).
      playbackUnderruns += 1;
      playbackBufferFrames = Math.min(playbackMaxBufferFrames(), playbackBufferFrames + 1);
      playbackBufferChangedAt = shownAt;
    }
    playbackLastShownAt = shownAt;
    displayOutputFrame(outputFrameQueue.shift());
    shown += 1;
    // Anchor to the later of the schedule and the actual paint: a late timer
    // shortens the next gap instead of letting two frames bunch up.
    playbackNextDeadline = Math.max(playbackNextDeadline, shownAt) + targetInterval;
  }
  // A throttled timer can fall far behind; resync instead of fast-forwarding.
  if (playbackNextDeadline < now - targetInterval) {
    playbackNextDeadline = now + targetInterval;
  }
  if (playbackStarted && !playbackIdle &&
      now - playbackBufferChangedAt >= PLAYBACK_BUFFER_STABLE_MS) {
    // Never let the watermark decay below the 180 ms target: a lower floor
    // would trade the configured steady-state delay for extra underruns.
    playbackBufferFrames = Math.max(playbackTargetBufferFrames(),
      playbackBufferFrames - 1);
    playbackBufferChangedAt = now;
  }
  scheduleOutputPlayback(Math.max(1, playbackNextDeadline - performance.now()));
}

function ensureOutputPlaybackTimer(force = false) {
  if (usingVideoFile) {
    stopAllOutputPlaybackTimers();
    if (!filePlayback) {
      const generation = filePreview.generation;
      filePlayback = new StreamFileReader.BufferedPlayback({
        fps: outputPlaybackFps(),
        startSeq: filePlaybackStartSeq,
        getQueue: () => outputFrameQueue,
        getBufferFrames: filePlaybackBufferFrames,
        canPresentFirstFrame: frame => fileSourceFrames.has(Number(frame.meta.source_seq)),
        isComplete: () => fileOutputComplete,
        isCurrent: () => usingVideoFile && generation === filePreview.generation,
        present: displayOutputFrame,
        onEnded: ({ lastSeq }) => {
          if (!usingVideoFile || generation !== filePreview.generation) return;
          filePlaybackFinished = true;
          filePlaybackEndSeq = lastSeq;
          syncFileDownloadAvailability();
        },
        onError: error => {
          stopVideoPull();
          clearOutputQueue();
          filePlaybackError = true;
          showDownloadBubble(false);
          console.error("MP4 buffered playback", error);
          setSendBusy(false, String(error.message || error));
        },
      });
    }
    filePlayback.start();
    return;
  }
  if (filePlayback) { filePlayback.stop(); filePlayback = null; }
  if (!smoothPlaybackEnabled()) {
    stopAllOutputPlaybackTimers();
    resetOutputPlaybackClock();
    alignMaxAgeMs = 0;
    return;
  }
  if (!playoutClockEnabled()) {
    stopOutputPlaybackTimer();
    ensureLegacyPlaybackTimer(force);
    return;
  }
  stopLegacyPlaybackTimer();
  if (force) resetOutputPlaybackClock();
  if (!outputPlaybackTimer) scheduleOutputPlayback(0);
}

function clearOutputQueue() {
  fileResultReady = false;

  filePlaybackFinished = false;
  filePlaybackEndSeq = 0;
  fileLastPresentedSeq = 0;
  filePlaybackError = false;
  fileResultVideoEnded = false;
  if (usingVideoFile) showDownloadBubble(false);
  if (filePlayback) { filePlayback.stop(); filePlayback = null; }
  filePlaybackBuffer = null;
  filePreview.cancel();
  fileBitmapDecode = Promise.resolve();
  // Prompt enhancement consumes a probe frame without producing an output frame.
  filePlaybackStartSeq = sentFrames + 1;
  fileOutputComplete = false;
  for (const bitmap of fileSourceFrames.values()) bitmap.close();
  fileSourceFrames.clear();
  for (const item of outputFrameQueue) disposeItem(item);
  outputFrameQueue = [];
  resetOutputPlaybackClock();
  alignMaxAgeMs = 0;
}

function resetRunMetrics() {
  window.wanPipelineTimeline.reset();
  fileFrameSentAt.clear();
  uplinkTimings.clear();
  videoPullIdx = 0;
  videoPullTotal = 0;
  sentFrames = 0;
  backendAckedFrames = 0;
  backendOutFrames = 0;
  receivedFrames = 0;
  displayedFrames = 0;
  sendRealtimeSkips = 0;
  tickInFlight = false;
  sentFramesWindow = 0;
  receivedFramesWindow = 0;
  displayedFramesWindow = 0;
  sendActualFps = 0;
  receiveActualFps = 0;
  editActualFps = 0;
  meterStartedAt = performance.now();
  resetFileFpsDebug();
  editReceiveLatencyLastMs = null;
  editLatencyLastMs = null;
  netRttLastMs = null;
  upDelayMs = null;
  upDelayHist = [];
  downDelayMs = null;
  downSkewMin = null;
  downSkewAt = 0;
  upAutoHigh = true;
  upAutoClear = 0;
  syncUpQualityUi();
  upResumeKeyframe = false;
  serverChunkLastSec = null;
  chunkProfileLast = null;
  lastWsSendMs = null;
  lastServerResidenceMs = null;
  pendingOutputMeta = null;
  outputQueueDroppedFrames = 0;
  playbackUnderruns = 0;
  lastShownCaptureMs = 0;
  stopAllOutputPlaybackTimers();
  clearOutputQueue();
  hideOutputToast();
  if (lastObjectUrl) URL.revokeObjectURL(lastObjectUrl);
  lastObjectUrl = null;
  if (pendingRevokeUrl) { URL.revokeObjectURL(pendingRevokeUrl); pendingRevokeUrl = null; }
  outputImg.onload = outputImg.onerror = null;
  outputImg.removeAttribute("src");
  setOutputMediaAvailable(false);
  if (lastSourceObjectUrl) URL.revokeObjectURL(lastSourceObjectUrl);
  lastSourceObjectUrl = null;
  hidePeResult();
  updateSourceFrameVisibility();
  sessionProfileTimings = false;
  stageTimings.innerHTML = "";
  stageTimingsPanel.style.display = "none";
  // clockOffsetMs survives: it describes the connection, not the run, and
  // keeping it lets the panel be populated from the very first output frame.
  latStageEma = null;
  latTotalEma = null;
  latBar.innerHTML = "";
  latLegend.innerHTML = "";
  latTotalEl.textContent = "-";
  latPanel.style.display = "none";
}

// H.264 remains the default when the browser can use it. These flags belong
// only to this page: one browser failure never changes another client's codec.
const browserCodecFallback = { input: false, output: false };
let codecCompatibilityActive = false;
let codecRecoveryPending = false;
let codecRecoveryToken = 0;
function syncCodecFallbackNotice() {
  const notice = document.getElementById("codecFallbackNotice");
  const text = document.getElementById("codecFallbackNoticeText");
  if (!notice || !text) return;
  if (notice.parentElement) notice.parentElement.classList.toggle("codec-fallback-active", codecCompatibilityActive);
  if (!codecCompatibilityActive) { notice.style.display = "none"; return; }
  const message = t("codec_fallback_notice");
  if (text.textContent !== message) text.textContent = message;
  if (notice.style.display === "none") notice.style.display = "";
}
function codecSupportWithin(promise, timeoutMs = 1500) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => finish(null), timeoutMs);
    Promise.resolve(promise).then(finish, () => finish(null));
  });
}
let h264DecodeOk = false;
const h264DecoderSupport = (async () => {
  try {
    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return false;
    const result = await codecSupportWithin(VideoDecoder.isConfigSupported({ codec: "avc1.640028", optimizeForLatency: true }));
    h264DecodeOk = Boolean(result && result.supported);
  } catch (error) { h264DecodeOk = false; }
  return h264DecodeOk;
})();
function requestBrowserCodecFallback(direction, error, ownerSocket = ws) {
  if (!ownerSocket || ownerSocket !== ws || !sessionGranted || browserCodecFallback[direction]) return false;
  browserCodecFallback[direction] = true;
  codecCompatibilityActive = true;
  syncCodecFallbackNotice();
  console.warn("[codec] switching browser " + direction + " to MJPEG:", error);
  if (codecRecoveryPending) return true;
  codecRecoveryPending = true;
  const token = ++codecRecoveryToken, source = videoFile, fileMode = usingVideoFile;
  if (timer) clearInterval(timer);
  timer = null;
  stopVideoPull();
  resetUplinkEncoder();
  resetOutputDecoder();
  stopAllOutputPlaybackTimers();
  clearOutputQueue();
  pendingOutputMeta = null;
  startingRun = true;
  finalizeIsForResult = false;
  setSendBusy(true, t("codec_fallback_switching"));
  showOutputStart(true, t("codec_fallback_switching"));
  // Restart only this client's run over the existing socket. File input starts
  // again from frame zero, so no unmatched frames or mixed codec queues survive.
  Promise.resolve().then(async () => {
    if (token !== codecRecoveryToken || ws !== ownerSocket || usingVideoFile !== fileMode || videoFile !== source) return;
    startingRun = false;
    if (!await beginSession()) throw new Error(t("busy_conn_err"));
  }).catch(retryError => {
    if (token !== codecRecoveryToken) return;
    console.warn("[codec] compatibility restart failed:", retryError);
    stopActiveRun();
    startingRun = false;
    setSendBusy(false, t("codec_fallback_retry"));
    showOutputToast(t("codec_fallback_retry"), 6000);
  }).finally(() => { codecRecoveryPending = false; });
  return true;
}
let outCodecH264 = false;
let outDecoder = null;
let outDecSeq = 0;
const outMetaByTs = new Map();

let upCodecH264 = false;
let upEncoder = null;
const UPLINK_KEYFRAME_INTERVAL = 8;
// Socket-pressure drops already force a keyframe via upResumeKeyframe.
const UPLINK_HQ_KEYFRAME_INTERVAL = 48;
const UPLINK_HQ_CODECS = ["avc1.640028", "avc1.4D4028", "avc1.42E028"];
const UPLINK_HQ_BITS_PER_PIXEL = 0.6;
let upHqCodec = null;
let upSeq = 0;
const upPendingByTs = new Map();
let upCodecPng = false;
const PNG_UPLINK_MAX_INFLIGHT = 3;
const PNG_UPLINK_SOCKET_HIGH_WATER = 4 * 1024 * 1024;
let pngUplinkWorkers = null;
let pngUplinkNextJob = 0;
const pngUplinkJobs = new Map();
let pngUplinkInflight = 0;
let pngUplinkChain = Promise.resolve();
let pngUplinkError = null;

function effectiveUpQuality() {
  if (upAuto) return upAutoHigh ? 0.6 : 0.4;
  return Number(document.getElementById("quality").value) || 0.4;
}

function upEncoderBitrate(width, height) {
  if (uplinkHq()) return Math.round(UPLINK_HQ_BITS_PER_PIXEL * width * height * sendTargetFps());
  const REF_PX = 1248 * 720;
  const REF_BITRATE = effectiveUpQuality() * 4000000;
  const REF_FPS = 16;
  return Math.round(REF_BITRATE * (width * height / REF_PX) * Math.sqrt(sendTargetFps() / REF_FPS));
}

function uplinkCongestionTick() {
  if (cameraStopRequested) return;
  if (!upAuto) return;
  if (!(ws && ws.readyState === WebSocket.OPEN && sessionGranted)) return;
  if (usingVideoFile) return;
  if (upCodecPng || uplinkHq()) return;
  const buf = ws.bufferedAmount || 0;
  const upLow = upDelayHist.length
    ? Math.min.apply(null, upDelayHist.slice(-3))
    : null;
  if (upAutoHigh) {
    if ((upLow !== null && upLow > 350) || buf > 262144) {
      upAutoHigh = false;
      upAutoClear = 0;
      resetUplinkEncoder();
      highlightUpqTier("auto");
      updateMetrics();
    }
  } else {
    const clear = (upLow === null || upLow < 120) && buf < 65536;
    upAutoClear = clear ? upAutoClear + 1 : 0;
    if (upAutoClear >= 8) {
      upAutoHigh = true;
      upAutoClear = 0;
      resetUplinkEncoder();
      highlightUpqTier("auto");
      updateMetrics();
    }
  }
}

function upEncoderConfig(width, height) {
  return {
    codec: uplinkHq() ? (upHqCodec || UPLINK_HQ_CODECS[0]) : "avc1.42E028",
    width,
    height,
    bitrate: upEncoderBitrate(width, height),
    framerate: sendTargetFps(),
    latencyMode: "realtime",
    avc: { format: "annexb" },
  };
}

function resetUplinkEncoder() {
  for (const info of upPendingByTs.values()) { if (info.resolve) info.resolve(false); }
  if (upEncoder && upEncoder.state !== "closed") {
    try { upEncoder.close(); } catch (e) {}
  }
  upEncoder = null;
  upSeq = 0;
  upPendingByTs.clear();
  pngUplinkError = null;
}

function uplinkPngRequested() {
  if (!SERVER_DEFAULTS) return false;
  return (usingVideoFile ? SERVER_DEFAULTS.file_uplink_codec : SERVER_DEFAULTS.camera_uplink_codec) === "png";
}

function uplinkHq() {
  if (!SERVER_DEFAULTS) return false;
  return (usingVideoFile ? SERVER_DEFAULTS.file_uplink_codec : SERVER_DEFAULTS.camera_uplink_codec) === "h264-hq";
}

function uplinkSocketHighWater() {
  return upCodecPng ? PNG_UPLINK_SOCKET_HIGH_WATER : 262144;
}

// Runs inside each worker (stringified), so it may only use worker globals.
function pngUplinkWorkerMain() {
  let canvas = null, ctx = null;
  self.onmessage = async event => {
    const { id, bitmap } = event.data;
    try {
      if (!canvas || canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        ctx = canvas.getContext("2d", { alpha: false });
      }
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const buffer = await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer();
      self.postMessage({ id, buffer }, [buffer]);
    } catch (error) {
      self.postMessage({ id, error: String((error && error.message) || error) });
    }
  };
}

function pngUplinkWorkerPool() {
  if (pngUplinkWorkers !== null) return pngUplinkWorkers;
  pngUplinkWorkers = [];
  if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" ||
    typeof OffscreenCanvas.prototype.convertToBlob !== "function") return pngUplinkWorkers;
  try {
    const url = URL.createObjectURL(new Blob([`(${pngUplinkWorkerMain.toString()})();`], { type: "text/javascript" }));
    for (let i = 0; i < PNG_UPLINK_MAX_INFLIGHT; i++) {
      const worker = new Worker(url);
      worker.onmessage = event => {
        const job = pngUplinkJobs.get(event.data.id);
        if (!job) return;
        pngUplinkJobs.delete(event.data.id);
        if (event.data.error) job.reject(new Error(`PNG encode failed: ${event.data.error}`));
        else job.resolve(event.data.buffer);
      };
      worker.onerror = event => {
        for (const job of pngUplinkJobs.values()) job.reject(new Error(`PNG worker error: ${event.message || "unknown"}`));
        pngUplinkJobs.clear();
      };
      pngUplinkWorkers.push(worker);
    }
  } catch (error) {
    console.warn("PNG uplink workers unavailable; encoding on the main thread", error);
    for (const worker of pngUplinkWorkers) worker.terminate();
    pngUplinkWorkers = [];
  }
  return pngUplinkWorkers;
}

// Resolves once `capture` has been snapshotted, so the caller may redraw it; `encoded` settles later.
async function startPngUplinkEncode() {
  const workers = pngUplinkWorkerPool();
  if (!workers.length) {
    return { encoded: new Promise((resolve, reject) => capture.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG toBlob failed")), "image/png")) };
  }
  const bitmap = await createImageBitmap(capture);
  const id = ++pngUplinkNextJob;
  const encoded = new Promise((resolve, reject) => {
    pngUplinkJobs.set(id, { resolve, reject });
    workers[id % workers.length].postMessage({ id, bitmap }, [bitmap]);
  });
  return { encoded };
}

// Encodes overlap across workers while sends stay in seq order behind pngUplinkChain.
function queuePngUplinkFrame(seq, mediaTimeSec, targetWs, current, source, timing, encoded, encodeStartedAt) {
  encoded.catch(() => {});
  pngUplinkInflight += 1;
  pngUplinkChain = pngUplinkChain.then(async () => {
    let data;
    try {
      data = await encoded;
    } finally {
      pngUplinkInflight -= 1;
    }
    finishFileUploadStage(timing, "png_encode", encodeStartedAt);
    if (!current()) throw new Error("stale");
    const sendStartedAt = timing ? performance.now() : 0;
    targetWs.send(JSON.stringify({ type: "frame_meta", seq, t_capture_ms: Math.round(mediaTimeSec * 1000) }));
    targetWs.send(data);
    finishFileUploadStage(timing, "ws_send", sendStartedAt);
    fileFrameSentAt.set(seq, Date.now());
  }).catch(error => {
    if (fileSourceFrames.get(seq) === source) {
      fileSourceFrames.delete(seq);
      source.close();
    }
    if (current() && error.message !== "stale") pngUplinkError = error;
  });
}

function queueCameraPngFrame(targetWs, captureEpoch, tCaptureMs, encoded) {
  encoded.catch(() => {});
  const seq = ++upSeq;
  recordUplinkTiming(seq, "capture", tCaptureMs);
  recordUplinkTiming(seq, "encodeStart", tCaptureMs);
  const current = () => !cameraStopRequested && targetWs === ws && captureEpoch === resultEpoch &&
    targetWs.readyState === WebSocket.OPEN;
  pngUplinkInflight += 1;
  pngUplinkChain = pngUplinkChain.then(async () => {
    let data;
    try {
      data = await encoded;
    } finally {
      pngUplinkInflight -= 1;
    }
    recordUplinkTiming(seq, "encodeDone", Date.now());
    if (!current()) throw new Error("stale");
    targetWs.send(JSON.stringify({ type: "frame_meta", seq, t_capture_ms: tCaptureMs }));
    targetWs.send(data);
    recordUplinkTiming(seq, "sent", Date.now());
    sentFrames += 1;
    sentFramesWindow += 1;
    updateMetrics();
  }).catch(error => {
    uplinkTimings.delete(seq);
    if (error.message !== "stale") console.warn("Camera PNG uplink frame dropped", error);
  });
}

function streamRunGeneration() {
  return typeof runGeneration === "undefined" ? 0 : runGeneration;
}
function uplinkInfoCurrent(info) {
  return info && info.socket === ws && info.socket.readyState === WebSocket.OPEN && sessionGranted &&
    info.runGeneration === streamRunGeneration() && (!info.file ||
      (info.fileEpoch === fileSendEpoch && info.previewGeneration === filePreview.generation));
}
function recordUplinkTiming(seq, field, at) {
  if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isFinite(at)) return;
  let entry = uplinkTimings.get(seq);
  if (!entry) {
    entry = {};
    uplinkTimings.set(seq, entry);
    if (uplinkTimings.size > UPLINK_TIMING_LIMIT) {
      const oldest = uplinkTimings.keys().next().value;
      uplinkTimings.delete(oldest);
    }
  }
  entry[field] = at;
}
function takeUplinkTiming(seq) {
  const key = Number(seq);
  const entry = uplinkTimings.get(key);
  if (!entry) return null;
  uplinkTimings.delete(key);
  return Number.isFinite(entry.sent) ? entry : null;
}
function ensureUplinkEncoder(width, height) {
  if (upEncoder && upEncoder.state === "configured") return;
  const encoderSocket = ws;
  const encoder = new VideoEncoder({
    output: chunk => {
      if (encoder !== upEncoder) return;
      const info = upPendingByTs.get(chunk.timestamp);
      upPendingByTs.delete(chunk.timestamp);
      if (info && !info.file) recordUplinkTiming(info.seq, "encodeDone", Date.now());
      if (!uplinkInfoCurrent(info)) {
        if (info && !info.file) uplinkTimings.delete(info.seq);
        if (info && info.resolve) info.resolve(false);
        return;
      }
      if (!info.file && (info.socket.bufferedAmount || 0) > 786432) {
        upResumeKeyframe = true;
        if (uplinkTimings) uplinkTimings.delete(info.seq);
        return;
      }
      finishFileUploadStage(info.timing, "h264_encode", info.encodeStartedAt);
      const sendStartedAt = info.timing ? performance.now() : 0;
      const buffer = new ArrayBuffer(chunk.byteLength);
      chunk.copyTo(buffer);
      try {
        info.socket.send(JSON.stringify({ type: "frame_meta", seq: info.seq, t_capture_ms: info.t_capture_ms }));
        info.socket.send(buffer);
        if (!info.file) recordUplinkTiming(info.seq, "sent", Date.now());
        finishFileUploadStage(info.timing, "ws_send", sendStartedAt);
        if (info.file) fileFrameSentAt.set(info.seq, Date.now());
        sentFrames += 1;
        sentFramesWindow += 1;
        if (info.resolve) info.resolve(true);
        updateMetrics();
      } catch (error) { if (info.reject) info.reject(error); }
    },
    error: error => {
      if (encoder !== upEncoder) return;
      requestBrowserCodecFallback("input", error, encoderSocket);
    },
  });
  upEncoder = encoder;
  upEncoder.configure(upEncoderConfig(width, height));
}
function encodeUplinkFrame(width, height, targetWs = ws, targetRunGeneration = streamRunGeneration(), mediaTimeSec = null, timing = null, captureReady = false) {
  const file = Number.isFinite(mediaTimeSec);
  if (!targetWs || targetWs !== ws || targetWs.readyState !== WebSocket.OPEN || targetRunGeneration !== streamRunGeneration()) return file ? Promise.resolve(false) : false;
  const capturedAt = Date.now();
  if (!captureReady) {
    const drawStartedAt = timing ? performance.now() : 0;
    drawCaptureFrame(width, height);
    finishFileUploadStage(timing, "encode_draw", drawStartedAt);
  }
  const setupStartedAt = timing ? performance.now() : 0;
  try { ensureUplinkEncoder(width, height); }
  catch (error) {
    requestBrowserCodecFallback("input", error, targetWs);
    return file ? Promise.resolve(false) : false;
  }
  finishFileUploadStage(timing, "encoder_setup", setupStartedAt);
  const seq = file ? sentFrames + 1 : ++upSeq;
  if (!file) recordUplinkTiming(seq, "capture", capturedAt);
  const info = { seq, file, socket: targetWs, runGeneration: targetRunGeneration, fileEpoch: fileSendEpoch,
    previewGeneration: filePreview.generation, timing,
    t_capture_ms: file ? Math.round(mediaTimeSec * 1000) : capturedAt };
  const promise = file ? new Promise((resolve, reject) => { info.resolve = resolve; info.reject = reject; }) : null;
  upPendingByTs.set(seq, info);
  let forceKey = false;
  if (upResumeKeyframe && (targetWs.bufferedAmount || 0) < 131072) { forceKey = true; upResumeKeyframe = false; }
  if (timing) info.encodeStartedAt = performance.now();
  if (!file) recordUplinkTiming(seq, "encodeStart", Date.now());
  let frame = null;
  const keyInterval = uplinkHq() ? UPLINK_HQ_KEYFRAME_INTERVAL : UPLINK_KEYFRAME_INTERVAL;
  try {
    frame = new VideoFrame(capture, { timestamp: seq });
    upEncoder.encode(frame, { keyFrame: forceKey || seq === 1 || seq % keyInterval === 0 });
  } catch (error) {
    upPendingByTs.delete(seq);
    if (!file) uplinkTimings.delete(seq);
    if (info.resolve) info.resolve(false);
    requestBrowserCodecFallback("input", error, targetWs);
    return promise || false;
  } finally { if (frame) frame.close(); }
  return promise || true;
}

function resetOutputDecoder() {
  if (outDecoder && outDecoder.state !== "closed") {
    try { outDecoder.close(); } catch (e) {}
  }
  outDecoder = null;
  outDecSeq = 0;
  outMetaByTs.clear();
}

function feedOutputH264(buf, meta) {
  const decoderSocket = ws;
  try {
    if (!outDecoder || outDecoder.state === "closed") {
      const wasFile = usingVideoFile, previewGeneration = filePreview.generation;
      const decoder = new VideoDecoder({
        output: frame => {
          if (decoder !== outDecoder || decoderSocket !== ws || wasFile !== usingVideoFile ||
              (wasFile && previewGeneration !== filePreview.generation)) { frame.close(); return; }
          const info = outMetaByTs.get(frame.timestamp);
          outMetaByTs.delete(frame.timestamp);
          decodeOutputBitmap(frame).then(bitmap => {
            frame.close();
            if (decoder !== outDecoder || decoderSocket !== ws || wasFile !== usingVideoFile ||
                (wasFile && previewGeneration !== filePreview.generation)) { bitmap.close(); return; }
            enqueueOutputFrame(bitmap, info);
          }, error => {
            frame.close();
            if (decoder === outDecoder) requestBrowserCodecFallback("output", error, decoderSocket);
          });
        },
        error: error => {
          if (decoder === outDecoder) requestBrowserCodecFallback("output", error, decoderSocket);
        },
      });
      outDecoder = decoder;
      const config = { codec: "avc1.640028", optimizeForLatency: true };
      decoder.configure(window.WearActPreviewColor ? window.WearActPreviewColor.decoderConfig(config) : config);
      outDecSeq = 0;
      outMetaByTs.clear();
    }
    const key = Boolean(meta && meta.key);
    if (outDecSeq === 0 && !key) return;
    const timestamp = ++outDecSeq;
    if (meta) outMetaByTs.set(timestamp, meta);
    outDecoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: buf }));
  } catch (error) { requestBrowserCodecFallback("output", error, decoderSocket); }
}

function decodeOutputBitmap(frame) {
  const decode = () => window.WearActPreviewColor && typeof window.WearActPreviewColor.toBitmap === "function"
    ? window.WearActPreviewColor.toBitmap(frame) : createImageBitmap(frame);
  if (!usingVideoFile) return decode();
  const pending = fileBitmapDecode.then(decode);
  fileBitmapDecode = pending.catch(() => {});
  return pending;
}
function enqueueOutputFrame(frame, meta) {
  if (usingVideoFile && !(frame instanceof ImageBitmap)) {
    const generation = filePreview.generation;
    decodeOutputBitmap(frame).then(bitmap => {
      if (!usingVideoFile || generation !== filePreview.generation) { bitmap.close(); return; }
      enqueueOutputFrame(bitmap, meta);
    }, error => console.error("MP4 frame decode", error));
    return;
  }
  const item = frame instanceof ImageBitmap
    ? { bmp: frame, meta, receivedAtMs: Date.now() }
    : { url: URL.createObjectURL(frame), meta, receivedAtMs: Date.now() };
  if (usingVideoFile) {
    const seq = Number(meta && meta.source_seq);
    if (!Number.isSafeInteger(seq) || seq < 1) {
      disposeItem(item);
      stopVideoPull();
      setSendBusy(false, "Invalid output source frame index");
      return;
    }
    if (seq < (filePlayback ? filePlayback.nextSeq : filePlaybackStartSeq) ||
        outputFrameQueue.some(queued => Number(queued.meta.source_seq) === seq)) {
      disposeItem(item);
      return;
    }
    outputFrameQueue.push(item);
    outputFrameQueue.sort((a, b) => Number(a.meta.source_seq) - Number(b.meta.source_seq));
    ensureOutputPlaybackTimer();
    updateMetrics();
    return;
  }
  if (!smoothPlaybackEnabled()) {
    displayOutputFrame(item);
    return;
  }
  const tc = Number(item.meta && item.meta.t_capture_ms) || 0;
  if (tc && tc <= lastShownCaptureMs) {
    disposeItem(item); outputQueueDroppedFrames += 1;
    return;
  }
  const wasEmpty = outputFrameQueue.length === 0;
  if (!playoutClockEnabled() && meta && meta.t_capture_ms && !(meta.profile && meta.profile.passthrough)) {
    const age = Date.now() - Number(meta.t_capture_ms);
    if (age > 0 && age < 5000) alignMaxAgeMs = Math.max(age, alignMaxAgeMs * 0.95);
  }
  outputFrameQueue.push(item);
  if (tc) {
    let i = outputFrameQueue.length - 1;
    while (i > 0 && (Number(outputFrameQueue[i - 1].meta && outputFrameQueue[i - 1].meta.t_capture_ms) || 0) > tc) {
      outputFrameQueue[i] = outputFrameQueue[i - 1];
      i--;
    }
    outputFrameQueue[i] = item;
  }
  while (!usingVideoFile && outputFrameQueue.length > (outCodecH264 ? 32 : 120)) {
    const dropped = outputFrameQueue.shift();
    if (dropped) { disposeItem(dropped); outputQueueDroppedFrames += 1; }
  }
  if (!playoutClockEnabled()) {
    ensureLegacyPlaybackTimer();
  } else if (wasEmpty || !outputPlaybackTimer) {
    // Wake the playout clock now: a chunk that lands just after the queue
    // drained must not wait for the idle tick, which would add a frame of stall.
    scheduleOutputPlayback(0);
  }
  updateMetrics();
}

function flushOutputQueueToLatest() {
  if (usingVideoFile) { ensureOutputPlaybackTimer(); return; }
  while (outputFrameQueue.length > 1) {
    const dropped = outputFrameQueue.shift();
    disposeItem(dropped);
    outputQueueDroppedFrames += 1;
  }
  if (outputFrameQueue.length === 1) displayOutputFrame(outputFrameQueue.shift());
}

function measureCameraFrame(now) {
  cameraMeasuredFrames += 1;
  const elapsed = Math.max((now - cameraMeasureStartedAt) / 1000, 0.001);
  if (elapsed >= 1) {
    cameraMeasuredFps = cameraMeasuredFrames / elapsed;
    cameraMeasuredFrames = 0;
    cameraMeasureStartedAt = now;
    updateMetrics();
  }
  if (camera.requestVideoFrameCallback) {
    camera.requestVideoFrameCallback(measureCameraFrame);
  }
}

function measureCameraFallback() {
  if (!camera.getVideoPlaybackQuality) return;
  const quality = camera.getVideoPlaybackQuality();
  if (!quality || quality.totalVideoFrames === undefined) return;
  if (lastVideoQualityFrames === null) {
    lastVideoQualityFrames = quality.totalVideoFrames;
    return;
  }
  cameraMeasuredFps = Math.max(0, quality.totalVideoFrames - lastVideoQualityFrames);
  lastVideoQualityFrames = quality.totalVideoFrames;
  updateMetrics();
}

setInterval(updateRateMeters, 1000);
setInterval(measureCameraFallback, 1000);
updateMetrics();

async function ensureCamera() {
  if (usingVideoFile) {
    const source = videoFileUrl;
    await StreamFileReader.waitForMetadata(camera, () => usingVideoFile && source === videoFileUrl);
    cameraTrackFps = null;
    updateMetrics();
    return;
  }
  if (stream) {
    const settings = getCameraSettings();
    cameraTrackFps = settings.frameRate || null;
    updateMetrics();
    return;
  }
  if (window.isSecureContext === false) {
    throw new Error("Camera access requires HTTPS or localhost; public HTTP origins cannot use getUserMedia.");
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("navigator.mediaDevices.getUserMedia is unavailable");
  }
  // Drive the capture resolution from the server-provided target size so the
  // camera aspect ratio follows --width/--height passed in run_server_*.sh
  // instead of being hard-coded here. We keep the long edge high (1920) for a
  // crisp source and let the short edge follow the target aspect ratio.
  // Native mode skips the aspect-ratio hint: the camera picks its own mode and
  // the model size is derived from the negotiated dimensions below.
  const orientation = defaultCameraOrientation();
  const original = orientation === "original";
  const frameRate = { ideal: cameraTargetFps(), max: Math.max(cameraTargetFps(), 24) };
  let videoConstraints;
  if (original) {
    videoConstraints = { width: { ideal: 1920 }, height: { ideal: 1920 }, frameRate };
  } else {
    const desired = orientDims(orientation);
    const targetWidth = desired.width;
    const targetHeight = desired.height;
    const isPortraitTarget = targetHeight >= targetWidth;
    const longEdge = 1920;
    const shortEdge = Math.round(longEdge * (Math.min(targetWidth, targetHeight) / Math.max(targetWidth, targetHeight)));
    videoConstraints = {
      width: { ideal: isPortraitTarget ? shortEdge : longEdge },
      height: { ideal: isPortraitTarget ? longEdge : shortEdge },
      aspectRatio: { ideal: targetWidth / targetHeight },
      frameRate
    };
  }
  if (CAMERA_DEVICE_HINT) videoConstraints.deviceId = { exact: CAMERA_DEVICE_HINT };
  stream = await navigator.mediaDevices.getUserMedia({
    video: videoConstraints,
    audio: false
  });
  camera.muted = true;
  camera.playsInline = true;
  camera.srcObject = stream;
  const qualityTrack = stream.getVideoTracks()[0];
  if (qualityTrack) qualityTrack.addEventListener("ended", updateResBanner, { once: true });
  await new Promise((resolve) => {
    if (camera.readyState >= 2) resolve();
    else camera.onloadedmetadata = resolve;
    setTimeout(resolve, 2000);
  });
  await camera.play();
  const settings = getCameraSettings();
  cameraTrackFps = settings.frameRate || null;
  const camVW = camera.videoWidth || 0;
  const camVH = camera.videoHeight || 0;
  // Log the negotiated capture mode: getUserMedia only uses ideal constraints,
  // so the camera's real resolution/aspect can differ from the requested one.
  if (camVW && camVH) {
    console.info("[camera-probe]", JSON.stringify(cameraCaptureProbe()));
    if (original) {
      const native = CaptureGeometry.originalSize(SERVER_DEFAULTS || {}, camVW, camVH);
      if (native) applyInputGeometry(native);
    } else {
      // Hardware may return a smaller or landscape stream. Keep the selected
      // model framing and center-crop/upscale the capture instead of lowering
      // the inference size or switching the requested orientation.
      applyInputGeometry(CaptureGeometry.cameraSize(SERVER_DEFAULTS || {}, orientation));
    }
  }
  // The selected framing is explicit; camera hardware may ignore ideal constraints.
  updateMetrics();
  updateCropMask();
  if (camera.requestVideoFrameCallback) {
    camera.requestVideoFrameCallback(measureCameraFrame);
  }
}

function cameraCaptureProbe() {
  const vw = camera.videoWidth || 0;
  const vh = camera.videoHeight || 0;
  const track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
  const settings = track && track.getSettings ? track.getSettings() : {};
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  const tw = Number(document.getElementById("width").value) || 0;
  const th = Number(document.getElementById("height").value) || 0;
  const srcAr = vw && vh ? vw / vh : null;
  const dstAr = tw && th ? tw / th : null;
  let crop = null;
  if (srcAr && dstAr) {
    if (srcAr > dstAr) {
      const keepW = Math.round(vh * dstAr);
      crop = { axis: "horizontal", kept: keepW + "x" + vh,
        cropped_px: vw - keepW,
        cropped_pct: Number((((vw - keepW) / vw) * 100).toFixed(2)) };
    } else {
      const keepH = Math.round(vw / dstAr);
      crop = { axis: "vertical", kept: vw + "x" + keepH,
        cropped_px: vh - keepH,
        cropped_pct: Number((((vh - keepH) / vh) * 100).toFixed(2)) };
    }
  }
  return {
    video: vw && vh ? vw + "x" + vh : null,
    aspect: srcAr ? Number(srcAr.toFixed(4)) : null,
    target: tw && th ? tw + "x" + th : null,
    target_aspect: dstAr ? Number(dstAr.toFixed(4)) : null,
    track_resolution: settings.width && settings.height
      ? settings.width + "x" + settings.height : null,
    track_aspect: Number.isFinite(settings.aspectRatio)
      ? Number(settings.aspectRatio.toFixed(4)) : null,
    frame_rate: Number.isFinite(settings.frameRate) ? settings.frameRate : null,
    capabilities: {
      width_max: caps.width ? caps.width.max : null,
      height_max: caps.height ? caps.height.max : null,
      aspect_max: caps.aspectRatio ? caps.aspectRatio.max : null
    },
    cover_crop: crop,
    capture_plan: cameraCapturePlan()
  };
}
window.__cameraProbe = function() {
  const report = cameraCaptureProbe();
  console.info("[camera-probe]", JSON.stringify(report));
  return report;
};

function drawCaptureFrame(width, height) {
  capture.width = width;
  capture.height = height;
  const ctx = capture.getContext("2d");
  const selfieMirror = !usingVideoFile;
  ctx.save();
  if (selfieMirror) {
    ctx.translate(width, 0);
    ctx.scale(-1, 1);
  }
  const sw = camera.videoWidth || width;
  const sh = camera.videoHeight || height;
  const plan = CaptureGeometry.capturePlan(sw, sh, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(camera, plan.crop.x, plan.crop.y, plan.crop.width, plan.crop.height, 0, 0, width, height);
  ctx.restore();
}

function drawFileCaptureFrame(width, height, frame, rotation, target = capture) {
  if (target.width !== width) target.width = width;
  if (target.height !== height) target.height = height;
  const ctx = target.getContext("2d");
  const sw = frame.displayWidth, sh = frame.displayHeight;
  if (!rotation && sw === width && sh === height) {
    ctx.drawImage(frame, 0, 0);
    return;
  }
  const sideways = rotation === 90 || rotation === 270;
  const scale = Math.max(width / (sideways ? sh : sw), height / (sideways ? sw : sh));
  ctx.save();
  ctx.translate(width / 2, height / 2);
  ctx.rotate(rotation * Math.PI / 180);
  ctx.scale(scale, scale);
  ctx.drawImage(frame, -sw / 2, -sh / 2, sw, sh);
  ctx.restore();
}

let fileScaleCanvas = null;
function scaleFileFrame(frame, rotation) {
  const width = Number(document.getElementById("width").value);
  const height = Number(document.getElementById("height").value);
  if (!fileScaleCanvas) fileScaleCanvas = document.createElement("canvas");
  drawFileCaptureFrame(width, height, frame, rotation, fileScaleCanvas);
  return new VideoFrame(fileScaleCanvas, { timestamp: frame.timestamp });
}

function frameBlob(width, height, quality, timing = null, captureReady = false) {
  if (!captureReady) {
    const drawStartedAt = timing ? performance.now() : 0;
    drawCaptureFrame(width, height);
    finishFileUploadStage(timing, "encode_draw", drawStartedAt);
  }
  const encodeStartedAt = timing ? performance.now() : 0;
  return new Promise(resolve => capture.toBlob(blob => {
    finishFileUploadStage(timing, "jpeg_encode", encodeStartedAt);
    resolve(blob);
  }, "image/jpeg", quality));
}

async function tick() {
  if (cameraStopRequested) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const captureSocket = ws, captureEpoch = resultEpoch;
  if (pePausedSend) return;
  if (tickInFlight) {
    sendRealtimeSkips += 1;
    updateMetrics();
    return;
  }
  tickInFlight = true;
  try {
    if (backendPendingFrames() >= MAX_BACKEND_PENDING_FRAMES) {
      sendRealtimeSkips += 1;
      updateMetrics();
      return;
    }
    const width = Number(document.getElementById("width").value);
    const height = Number(document.getElementById("height").value);
    if (upCodecH264) {
      encodeUplinkFrame(width, height);
      updateMetrics();
      return;
    }
    if (upCodecPng) {
      if (pngUplinkInflight >= PNG_UPLINK_MAX_INFLIGHT ||
          (captureSocket.bufferedAmount || 0) >= uplinkSocketHighWater()) {
        sendRealtimeSkips += 1;
        updateMetrics();
        return;
      }
      const tCaptureMs = Date.now();
      drawCaptureFrame(width, height);
      const { encoded } = await startPngUplinkEncode();
      queueCameraPngFrame(captureSocket, captureEpoch, tCaptureMs, encoded);
      return;
    }
    const tCaptureMs = Date.now();
    const blob = await frameBlob(width, height, effectiveUpQuality());
    if (!blob || cameraStopRequested || captureSocket !== ws || captureEpoch !== resultEpoch ||
        captureSocket.readyState !== WebSocket.OPEN) return;
    const seq = sentFrames + 1;
    recordUplinkTiming(seq, "capture", tCaptureMs);
    recordUplinkTiming(seq, "encodeStart", tCaptureMs);
    recordUplinkTiming(seq, "encodeDone", Date.now());
    try {
      ws.send(JSON.stringify({ type: "frame_meta", seq, t_capture_ms: tCaptureMs }));
      if (ws.readyState !== WebSocket.OPEN) {
        uplinkTimings.delete(seq);
        return;
      }
      ws.send(blob);
      recordUplinkTiming(seq, "sent", Date.now());
    } catch (err) {
      uplinkTimings.delete(seq);
      return;
    }
    sentFrames += 1;
    sentFramesWindow += 1;
    updateMetrics();
  } finally {
    tickInFlight = false;
  }
}

async function sendCurrentVideoFrame(mediaTimeSec, targetWs = ws, targetRunGeneration = streamRunGeneration(), timing = null, decodedFrame, rotation = 0) {
  const epoch = fileSendEpoch, previewGeneration = filePreview.generation;
  const current = () => epoch === fileSendEpoch && previewGeneration === filePreview.generation && usingVideoFile && targetWs === ws &&
    targetWs && targetWs.readyState === WebSocket.OPEN && sessionGranted && targetRunGeneration === streamRunGeneration();
  if (!current()) return false;
  if (upCodecPng && pngUplinkError) {
    const error = pngUplinkError;
    pngUplinkError = null;
    throw error;
  }
  const highWater = uplinkSocketHighWater();
  while (current() && ((targetWs.bufferedAmount || 0) > highWater || (upEncoder && upEncoder.encodeQueueSize > 2) ||
    (upCodecPng && pngUplinkInflight >= PNG_UPLINK_MAX_INFLIGHT))) {
    const reason = (targetWs.bufferedAmount || 0) > highWater ? "wait_socket" : "wait_encoder";
    const waitStartedAt = timing ? performance.now() : 0;
    await new Promise(resolve => setTimeout(resolve, 20));
    if (current()) finishFileUploadStage(timing, reason, waitStartedAt);
  }
  if (!current()) return false;
  const width = Number(document.getElementById("width").value);
  const height = Number(document.getElementById("height").value);
  const drawStartedAt = timing ? performance.now() : 0;
  drawFileCaptureFrame(width, height, decodedFrame, rotation);
  finishFileUploadStage(timing, "source_draw", drawStartedAt);
  const bitmapStartedAt = timing ? performance.now() : 0;
  const source = await createImageBitmap(capture);
  if (!current()) { source.close(); return false; }
  finishFileUploadStage(timing, "bitmap", bitmapStartedAt);
  const seq = sentFrames + 1;
  fileSourceFrames.set(seq, source);
  let sent = false;
  try {
    if (upCodecH264) {
      sent = await encodeUplinkFrame(width, height, targetWs, targetRunGeneration, mediaTimeSec, timing, true);
      return sent;
    }
    if (upCodecPng) {
      const encodeStartedAt = timing ? performance.now() : 0;
      const { encoded } = await startPngUplinkEncode();
      if (!current()) { encoded.catch(() => {}); return false; }
      // Once queued the frame counts as sent (like the sync JPEG path), so a pump stop
      // after a probe frame must not drop it; only a run/socket change does.
      const runCurrent = () => usingVideoFile && targetWs === ws && targetWs.readyState === WebSocket.OPEN &&
        sessionGranted && targetRunGeneration === streamRunGeneration();
      sent = true;
      queuePngUplinkFrame(seq, mediaTimeSec, targetWs, runCurrent, source, timing, encoded, encodeStartedAt);
      sentFrames += 1;
      sentFramesWindow += 1;
      updateMetrics();
      return true;
    }
    const blob = await frameBlob(width, height, effectiveUpQuality(), timing, true);
    if (!blob || !current()) return false;
    const sendStartedAt = timing ? performance.now() : 0;
    targetWs.send(JSON.stringify({ type: "frame_meta", seq, t_capture_ms: Math.round(mediaTimeSec * 1000) }));
    targetWs.send(blob);
    finishFileUploadStage(timing, "ws_send", sendStartedAt);
    sent = true;
    fileFrameSentAt.set(seq, Date.now());
    sentFrames += 1;
    sentFramesWindow += 1;
    updateMetrics();
    return true;
  } finally {
    if (!sent && fileSourceFrames.get(seq) === source) {
      fileSourceFrames.delete(seq);
      source.close();
    }
  }
}
function storeFilePreviewFrame(seq, frame, rotation, current) {
  // Server-side ingest: keep a display-size bitmap for pairing, nothing is uploaded.
  const width = Number(document.getElementById("width").value);
  const height = Number(document.getElementById("height").value);
  drawFileCaptureFrame(width, height, frame, rotation);
  return createImageBitmap(capture).then(bitmap => {
    if (!current() || fileSourceFrames.has(seq) || seq < (filePlayback ? filePlayback.nextSeq : filePlaybackStartSeq)) {
      bitmap.close();
      return current();
    }
    fileSourceFrames.set(seq, bitmap);
    return true;
  });
}
function startVideoPull(probe = false) {
  if (!usingVideoFile || (filePump && filePump.active)) return;
  const epoch = fileSendEpoch, targetWs = ws, generation = streamRunGeneration();
  const previewOnly = fileIngestServer;
  const targetFile = previewOnly && fileIngestPreviewFile ? fileIngestPreviewFile : videoFile;
  filePump = new StreamFileDecoder.SequentialFramePump({
    getFile: () => targetFile,
    getFps: sendTargetFps,
    isCurrent: () => usingVideoFile && fileSendEpoch === epoch && ws === targetWs &&
      targetWs && targetWs.readyState === WebSocket.OPEN && sessionGranted && generation === streamRunGeneration(),
    isPaused: () => pePausedSend,
    canSend: previewOnly ? () => {
      const plan = filePlaybackBuffer || filePlaybackBufferPlan();
      const shown = filePlayback ? filePlayback.nextSeq : filePlaybackStartSeq;
      return fileSourceFrames.size < plan.sourceLimitFrames &&
        filePump.index + 1 - shown < Math.max(plan.sourceLimitFrames, plan.outputLimitFrames);
    } : () => {
      const plan = filePlaybackBuffer || filePlaybackBufferPlan();
      return backendPendingFrames() < MAX_BACKEND_PENDING_FRAMES && (targetWs.bufferedAmount || 0) < uplinkSocketHighWater() &&
        fileSourceFrames.size < plan.sourceLimitFrames && outputFrameQueue.length < plan.outputLimitFrames;
    },
    createTiming: createFileUploadTiming,
    isTimingCurrent: timing => fileFpsDebugEnabled && timing.meter === fileUploadTiming,
    onTiming: recordFileUploadTiming,
    onFrameTiming: commitFileUploadTiming,
    getWaitReason: () => fileUploadWaitReason(targetWs),
    sendFrame: previewOnly
      ? (time, current, timing, frame, rotation) => storeFilePreviewFrame(filePump.index + 1, frame, rotation, current)
      : (time, current, timing, frame, rotation) => sendCurrentVideoFrame(time, targetWs, generation, timing, frame, rotation),
    scaleFrame: scaleFileFrame,
    onProgress: (index, total) => {
      if (index === 0 && !filePlaybackBuffer) {
        filePlaybackBuffer = filePlaybackBufferPlan();
        console.log("MP4 startup buffer", filePlaybackBuffer);
        if (filePlaybackBuffer.memoryLimited) console.warn("MP4 startup buffer limited by bitmap memory budget", filePlaybackBuffer);
      }
      if (previewOnly) return;
      videoPullIdx = index;
      videoPullTotal = total;
      updateUploadProgress();
      if (probe && index === 1) stopVideoPull();
    },
    onEnd: previewOnly ? async () => {} : current => handleVideoEnded(current),
    onError: previewOnly ? error => {
      // The server keeps editing; outputs are shown unpaired from here on.
      console.error("MP4 preview", error);
    } : error => {
      videoPullActive = false;
      console.error("MP4 stream", error);
      stopActiveRun();
      setSendBusy(false, String(error.message || error));
      if (displayedFrames > 0 && outputWaitOverlay) outputWaitOverlay.style.display = "none";
    },
  });
  videoPullActive = true;
  filePump.start();
}
function stopVideoPull() {
  videoPullActive = false;
  fileSendEpoch += 1;
  if (filePump) filePump.stop();
  for (const [timestamp, info] of upPendingByTs) {
    if (info.file) { if (info.resolve) info.resolve(false); upPendingByTs.delete(timestamp); }
  }
}
function captureLatency(meta) {
  if (!meta) return null;
  if (!usingVideoFile) return Date.now() - Number(meta.t_capture_ms || Date.now());
  const started = fileFrameSentAt.get(Number(meta.source_seq));
  return started === undefined ? null : Math.max(0, Date.now() - started);
}

function serverFileIngestEnabled() {
  const mode = SERVER_DEFAULTS && SERVER_DEFAULTS.file_ingest;
  return mode === "server" || mode === "auto";
}
function notifyFileIngestFallback(reason) {
  console.warn("[file-ingest] falling back to browser uplink:", reason);
  if (fileIngestFallbackShown) return;
  fileIngestFallbackShown = true;
  showOutputToast(t("file_ingest_fallback"), 6000);
}
// The front proxy rejects large request bodies, so the MP4 goes up in parts of this size.
const FILE_UPLOAD_PART_BYTES = 64 * 1024 * 1024;
const FILE_UPLOAD_PART_ATTEMPTS = 3;
function fileUploadRequest(method, path, { token = null, body = null, contentType = null, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    fileIngestUploadXhr = xhr;
    xhr.open(method, new URL(path, window.location.href).toString());
    if (token) xhr.setRequestHeader("X-Upload-Token", token);
    if (contentType) xhr.setRequestHeader("Content-Type", contentType);
    xhr.responseType = "json";
    if (onProgress) xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.response || {} });
    xhr.onerror = () => reject(new Error("upload network error"));
    xhr.onabort = () => { const error = new Error("upload aborted"); error.aborted = true; reject(error); };
    xhr.onloadend = () => { if (fileIngestUploadXhr === xhr) fileIngestUploadXhr = null; };
    xhr.send(body);
  });
}
function deleteIngestUpload(upload) {
  if (!upload || !upload.file_id || !upload.token) return;
  fetch(new URL(`file-upload/${encodeURIComponent(upload.file_id)}`, window.location.href).toString(), {
    method: "DELETE", headers: { "X-Upload-Token": upload.token }, keepalive: true
  }).catch(() => {});
}
async function uploadFileForIngest(file, onProgress, isCurrent, onTransferred = () => {}) {
  const stale = () => { const error = new Error("upload superseded"); error.aborted = true; return error; };
  const begun = await fileUploadRequest("POST", "file-upload", {
    body: JSON.stringify({ size: file.size }), contentType: "application/json"
  });
  if (begun.status !== 200 || !begun.body.file_id || !begun.body.token) {
    throw new Error(begun.body.error || `HTTP ${begun.status}`);
  }
  const upload = { file_id: begun.body.file_id, token: begun.body.token };
  fileIngestUploadPending = upload;
  try {
    const path = `file-upload/${encodeURIComponent(upload.file_id)}`;
    let offset = 0, failures = 0;
    while (offset < file.size) {
      if (!isCurrent()) throw stale();
      const part = file.slice(offset, Math.min(file.size, offset + FILE_UPLOAD_PART_BYTES));
      const base = offset;
      let response;
      try {
        response = await fileUploadRequest("PUT", `${path}?offset=${offset}`, {
          token: upload.token, body: part, contentType: "application/octet-stream",
          onProgress: loaded => onProgress((base + loaded) / file.size)
        });
      } catch (error) {
        if (error.aborted) throw error;
        response = null;
      }
      const received = response && Number.isInteger(response.body.received) ? response.body.received : null;
      if (response && response.status === 200 && received !== null && received > offset) {
        offset = received;
        failures = 0;
        continue;
      }
      // A lost response to a part that did land comes back as a 409 with the server's byte count.
      if (response && response.status === 409 && received !== null && received !== offset) {
        offset = received;
        continue;
      }
      const retryable = !response || response.status >= 500 || response.status === 409 || response.status === 0;
      if (!retryable || ++failures >= FILE_UPLOAD_PART_ATTEMPTS) {
        throw new Error((response && response.body.error) || (response ? `HTTP ${response.status}` : "upload network error"));
      }
      console.warn("[file-ingest] part at", offset, "failed; retrying", response && response.status);
      await new Promise(resolve => setTimeout(resolve, 1000 * failures));
    }
    if (!isCurrent()) throw stale();
    onProgress(1);
    onTransferred();
    const done = await fileUploadRequest("POST", `${path}/complete`, { token: upload.token });
    if (done.status !== 200 || !done.body.file_id || !done.body.token) {
      throw new Error(done.body.error || `HTTP ${done.status}`);
    }
    return done.body;
  } catch (error) {
    deleteIngestUpload(upload);
    throw error;
  } finally {
    if (fileIngestUploadPending === upload) fileIngestUploadPending = null;
  }
}
function downloadIngestPreview(upload) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    fileIngestUploadXhr = xhr;
    xhr.open("GET", new URL(`file-upload/${encodeURIComponent(upload.file_id)}/preview`, window.location.href).toString());
    xhr.setRequestHeader("X-Upload-Token", upload.token);
    xhr.responseType = "blob";
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response) resolve(new File([xhr.response], "preview.mp4", { type: "video/mp4" }));
      else reject(new Error(`HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("preview network error"));
    xhr.onabort = () => reject(new Error("preview aborted"));
    xhr.onloadend = () => { if (fileIngestUploadXhr === xhr) fileIngestUploadXhr = null; };
    xhr.send();
  });
}
function cancelFileIngestUpload() {
  resetVideoProgress();
  deleteIngestUpload(fileIngestUpload);
  deleteIngestUpload(fileIngestUploadPending);
  fileIngestUpload = null;
  fileIngestUploadPending = null;
  fileUploadFraction = null;
  if (fileIngestUploadXhr) { try { fileIngestUploadXhr.abort(); } catch (err) {} }
  fileIngestUploadXhr = null;
}
// Upload before claiming the GPU session: a long upload must not hold the
// session gate. Returns false only if the selected file changed meanwhile.
async function prepareFileIngest() {
  deleteIngestUpload(fileIngestUpload);
  fileIngestUpload = null;
  fileUploadFraction = null;
  if (!usingVideoFile || !videoFile || !serverFileIngestEnabled()) return true;
  const file = videoFile;
  setSendBusy(true, "");
  // Counters left by the previous run would hide the overlay once the upload hits 100%,
  // and it would only reappear after the new session starts.
  displayedFrames = 0;
  backendOutFrames = 0;
  videoPullIdx = 0;
  videoPullTotal = 0;
  fileUploadFraction = 0;
  updateUploadProgress();
  try {
    const result = await uploadFileForIngest(file, fraction => {
      if (videoFile !== file) return;
      fileUploadFraction = Math.min(0.999, Math.max(fileUploadFraction, fraction));
      updateUploadProgress();
    }, () => videoFile === file && usingVideoFile, () => {
      fileUploadFraction = 1;
      updateUploadProgress();
    });
    if (videoFile !== file || !usingVideoFile) { deleteIngestUpload(result); return false; }
    fileUploadFraction = 1;
    updateUploadProgress();
    const upload = { file, file_id: result.file_id, token: result.token, probe: result.probe || null, previewFile: null };
    console.log("[file-ingest] uploaded", result.file_id, result.probe);
    if (result.preview) {
      try {
        upload.previewFile = await downloadIngestPreview(upload);
        console.log("[file-ingest] preview", upload.previewFile.size, "bytes");
      } catch (error) {
        // Still server ingest; only the paired preview falls back to decoding the original.
        console.warn("[file-ingest] preview download failed; decoding the original locally:", error);
      }
      if (videoFile !== file || !usingVideoFile) { deleteIngestUpload(upload); return false; }
    }
    fileIngestUpload = upload;
  } catch (error) {
    if (videoFile !== file || !usingVideoFile) return false;
    fileUploadFraction = null;
    notifyFileIngestFallback(String(error.message || error));
  }
  return true;
}

async function beginSession(cameraChange = false) {
  const beginSocket = ws, beginCodecToken = codecRecoveryToken;
  applyUploadBucket();
  if (garmentCaptionLoading) {
    showOutputToast(t("caption_running"));
    return false;
  }
  const refGeneration = garmentCaptionGeneration;
  stopVideoPull();
  resetUplinkEncoder();
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  resetRunMetrics();
  pePausedSend = false;
  clearResultVideo();
  if (usingVideoFile) {
    camera.loop = false;
    try { camera.pause(); } catch (err) {}
    try { camera.currentTime = 0; } catch (err) {}
    const source = videoFileUrl, socket = ws;
    try {
      if (!(await filePreview.prepare(source)) || !usingVideoFile || source !== videoFileUrl || socket !== ws) return false;
    } catch (error) {
      if (!usingVideoFile || source !== videoFileUrl || socket !== ws) return false;
      startingRun = false;
      setSendBusy(false, String(error.message || error));
      return false;
    }
  }
  updateSourceFrameVisibility();
  let refImage = null;
  try {
    refImage = await readRefImageDataUrl();
    if (refImage) applyRefImagePreview();
  } catch (err) {
  }
  if (refGeneration !== garmentCaptionGeneration || garmentCaptionLoading) return false;
  if (!refImage) {
    showOutputToast(t("need_reference"));
    return false;
  }
  const promptEl = document.getElementById("prompt");
  const rawPrompt = promptEl.value.trim() || t("default_tryon_prompt");
  promptEl.value = rawPrompt;
  suppressPeThisSend = false;
  const usePe = false;
  const width = Number(document.getElementById("width").value);
  const height = Number(document.getElementById("height").value);
  const cacheKey = peCacheKey(rawPrompt, refImage);
  pendingPeCacheKey = usePe ? cacheKey : null;
  let cachedEnhancedPrompt = null;
  peDeferThisSend = false;
  if (usePe && peCache && peCache.key === cacheKey && peCache.enhanced_prompt) {
    cachedEnhancedPrompt = peCache.enhanced_prompt;
    showPeResult(cachedEnhancedPrompt, peCache.model);
  } else if (usePe) {
    peDeferThisSend = true;
    hidePeResult();
  } else {
    pendingPeCacheKey = null;
    hidePeResult();
  }
  upCodecH264 = false;
  upCodecPng = false;
  upHqCodec = null;
  const browserInputRequired = !(usingVideoFile && fileIngestUpload && serverFileIngestEnabled());
  const pngRequested = uplinkPngRequested();
  if (browserInputRequired && !pngRequested && !browserCodecFallback.input &&
      typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined") {
    if (uplinkHq()) {
      for (const codec of UPLINK_HQ_CODECS) {
        try {
          const supported = await codecSupportWithin(VideoEncoder.isConfigSupported({ ...upEncoderConfig(width, height), codec }));
          if (supported && supported.supported) { upHqCodec = codec; break; }
        } catch (error) {}
      }
    }
    try {
      const supported = await codecSupportWithin(VideoEncoder.isConfigSupported(upEncoderConfig(width, height)));
      upCodecH264 = Boolean(supported && supported.supported);
    } catch (error) {}
  }
  if (browserInputRequired && !pngRequested && !upCodecH264) browserCodecFallback.input = true;
  const decoderSupported = await h264DecoderSupport;
  if (decoderSupported && !browserCodecFallback.output && window.WearActPreviewColor) {
    await window.WearActPreviewColor.prepare(width, height);
    if (beginSocket !== ws || beginCodecToken !== codecRecoveryToken) return false;
  }
  if (!decoderSupported) browserCodecFallback.output = true;
  const startPayload = {
    type: cameraChange ? "change_garment" : "start",
    timeline_start_chunk: window.wanPipelineTimeline.startChunk,
    prompt: rawPrompt,
    width,
    height,
    num_inference_steps: Number(document.getElementById("steps").value),
    use_pe: usePe,
    gate_enabled: faceGateDebugEnabled(),
    seed: SERVER_DEFAULTS.seed,
    kv_reset_frames: Math.max(0, Math.floor(Number(document.getElementById("kvResetFrames").value) || 0)),
    output_quality: Number(downQualityUi.value),
    fps: sendTargetFps(),
    output_codec: decoderSupported && !browserCodecFallback.output ? "h264" : "mjpeg",
    preview_color_profile: window.WearActPreviewColor ? window.WearActPreviewColor.report() : null,
    input_codec: pngRequested ? "png" : upCodecH264 && !browserCodecFallback.input ? "h264" : "mjpeg"
  };
  if (usingVideoFile) {
    startPayload.source = "file";
    startPayload.gate_enabled = false;
    const upload = fileIngestUpload;
    fileIngestUpload = null;
    fileIngestPreviewFile = null;
    if (upload && upload.file === videoFile && serverFileIngestEnabled()) {
      fileIngestPreviewFile = upload.previewFile;
      startPayload.ingest = "server";
      startPayload.file_id = upload.file_id;
      startPayload.token = upload.token;
      startPayload.max_ahead = filePlaybackBufferPlan().outputLimitFrames;
    }
  }
  if (cachedEnhancedPrompt) startPayload.enhanced_prompt = cachedEnhancedPrompt;
  if (refImage) startPayload.ref_image = refImage;
  const maxTemporalIds = maxTemporalIdsValue();
  if (maxTemporalIds !== null) startPayload.max_temporal_ids = maxTemporalIds;
  startPayload.freeze_kv_on_static = document.getElementById("freezeKvOnStatic").checked;
  const sdt = parseFloat(document.getElementById("staticDiffThresh").value);
  startPayload.static_diff_thresh = Number.isFinite(sdt) ? sdt : 0.5;
  startPayload.profile_timings = false;
  sessionProfileTimings = false;
  stageTimingsPanel.style.display = "none";
  if (refGeneration !== garmentCaptionGeneration || garmentCaptionLoading) return false;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  if (ws !== beginSocket || beginCodecToken !== codecRecoveryToken) return false;
  codecCompatibilityActive = startPayload.output_codec === "mjpeg" || (browserInputRequired && startPayload.input_codec === "mjpeg");
  syncCodecFallbackNotice();
  ws.send(JSON.stringify(startPayload));
  return true;
}

// ZeroGPU identity handshake (same protocol as gradio's frontend): when embedded on
// huggingface.co, the parent page can mint user-scoped quota headers for this space.
// No readiness gate — asking before the parent's ack just resolves via the timeout,
// whereas gating on the ack made a fast first click fall back to anonymous quota.
if (window.parent !== window) {
  try { window.parent.postMessage("supports-zerogpu-headers", "https://huggingface.co"); } catch (e) {}
}

function zgpuHeaders(timeoutMs = 2500) {
  if (window.parent === window) return Promise.resolve(null);
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => { ch.port1.close(); resolve(null); }, timeoutMs);
    ch.port1.onmessage = ({ data }) => { clearTimeout(timer); ch.port1.close(); resolve(data); };
    try { window.parent.postMessage("zerogpu-headers", "https://huggingface.co", [ch.port2]); }
    catch (e) { clearTimeout(timer); resolve(null); }
  });
}

async function start() {
  if (cameraOrientationBusy) return;

  recordingRecoveredAfterClose = false;
  cameraRecordingBaseline = usingVideoFile
    ? Promise.resolve({known: false}) : captureCameraRecordingBaseline();
  startingRun = true;
  setSendBusy(true, t("busy_starting"));
  showOutputStart(true, t("busy_starting"));
  try {
    await ensureCameraExclusive();
  } catch (err) {
    startingRun = false;
    setSendBusy(false, err.message === t("camera_in_use") ? err.message : t("busy_camera_err"));
    return;
  }
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  // Claim a user-scoped GPU identity before connecting: ask the huggingface.co parent
  // page for quota headers (zerogpu-headers handshake), relay them over a plain GET
  // (WS can't carry custom headers), then hand /ws the one-time claim ticket.
  let wsQuery = "";
  let zh = await zgpuHeaders();
  if (zh instanceof Map) zh = Object.fromEntries(zh);
  if (zh && typeof zh === "object" && Object.keys(zh).length) {
    const mintSid = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    try {
      const info = await (await fetch(`/mint/${mintSid}`, { headers: zh })).json();
      console.log("[quota] identity mint:", info);
      if (info.stashed) wsQuery = `?mint=${mintSid}`;
    } catch (err) {
      console.log("[quota] identity mint failed:", err);
    }
  } else {
    console.log("[quota] no parent handshake (direct access or logged-out) — anonymous quota");
  }
  const wsUrl = new URL("ws", window.location.href);
  const socket = new WebSocket(wsUrl);

  ws = socket;
  socket.binaryType = "arraybuffer";
  socket.onopen = async () => {
  };
  socket.onmessage = async (event) => {
    if (typeof event.data === "string") {
      const msg = JSON.parse(event.data);
      noteBackendAck(msg);
      if (msg.type === "queue_position") {
        const ahead = Number(msg.ahead != null ? msg.ahead : msg.position) || 0;
        setSendBusy(true, t("busy_queue") + ahead);
        return;
      }
      if (msg.type === "session_granted") {
        sessionGranted = true;
        setSendBusy(true, t("busy_starting"));
        showOutputStart(true, t("busy_starting"));
        beginSession();
        return;
      }
      if (msg.type === "started") {
        cameraSessionActive = !usingVideoFile;
        cameraStopRequested = false;
        window.wanPipelineTimeline.reset(window.wanPipelineTimeline.startChunk);
        fileIngestServer = usingVideoFile && msg.ingest === "server";
        if (fileIngestServer) videoPullTotal = Number(msg.ingest_total) || 0;
        else fileUploadFraction = null;
        videoStopRequested = false;
        backendInputBase = Number(msg.frames_in_base) || 0;
        backendOutputBase = Number(msg.frames_out_base) || 0;
        if (Number(msg.width) > 0 && Number(msg.height) > 0) {
          document.getElementById("width").value = msg.width;
          document.getElementById("height").value = msg.height;
          updateCropMask();
          updateResBanner();
        }
        outCodecH264 = msg.output_codec === "h264";
        resetOutputDecoder();
        outputImg.style.display = (usingVideoFile || outCodecH264) ? "none" : "";
        outputCanvas.style.display = (usingVideoFile || outCodecH264) ? "" : "none";
        upCodecH264 = msg.input_codec === "h264";
        upCodecPng = msg.input_codec === "png";
        codecCompatibilityActive = msg.output_codec === "mjpeg" || (!fileIngestServer && msg.input_codec === "mjpeg");
        syncCodecFallbackNotice();
        resetUplinkEncoder();
        if (usingVideoFile) {
          try { camera.pause(); } catch (err) {}
          try { camera.currentTime = 0; } catch (err) {}
        }
        startingRun = false;
        pePausedSend = false;
        setSendBusy(false, t("busy_running"));
        outputWaitingFace = false;
        waitHintReason = null;

        if (outputWaitOverlay) outputWaitOverlay.style.display = "none";
        showOutputIdle(false);
        if (usingVideoFile && peDeferThisSend) {
          ensureOutputPlaybackTimer(true);
          startNetPingTimer();
          startVideoPull(true);
        } else {
          startFrameTimer();
        }
        if (usingVideoFile) updateUploadProgress();
        return;
      }
      if (msg.type === "pong") {
        const t = Number(msg.t);
        if (Number.isFinite(t)) {
          netRttLastMs = Math.max(0, Date.now() - t);
        }
        const up = Number(msg.up_ms);
        upDelayMs = Number.isFinite(up) ? up : null;
        if (upDelayMs !== null) {
          upDelayHist.push(upDelayMs);
          if (upDelayHist.length > 4) upDelayHist.shift();
        }
        const ts = Number(msg.ts);
        window.wanPipelineTimeline.syncClock(msg.t, msg.ts, Date.now());
        if (Number.isFinite(t) && Number.isFinite(ts)) {
          const rtt = Math.max(0, Date.now() - t);
          // Let the incumbent sample decay so a changed route can be re-measured.
          if (clockOffsetRttMs !== null) clockOffsetRttMs += 2;
          if (clockOffsetRttMs === null || rtt <= clockOffsetRttMs) {
            clockOffsetRttMs = rtt;
            clockOffsetMs = ts - (t + rtt / 2);
          }
        }
        if (Number.isFinite(ts)) {
          let skew = Date.now() - ts;
          if (downSkewMin !== null) downSkewMin += 0.5 * Math.max(0, Date.now() - downSkewAt) / 1000;
          if (downSkewMin === null || skew < downSkewMin) downSkewMin = skew;
          downSkewAt = Date.now();
          downDelayMs = Math.max(0, skew - downSkewMin);
        }
        uplinkCongestionTick();
        updateMetrics();
        return;
      }
      if (msg.type === "flow_drop") {
        flowDropTotal = Number(msg.dropped_total) || (flowDropTotal + 1);
        flowDropAt = Date.now();
        updateMetrics();
        return;
      }
      if (msg.type === "pipeline_timeline") {
        window.wanPipelineTimeline.ingest(msg.profile);
        return;
      }
      if (msg.type === "output_frame") {
        window.wanPipelineTimeline.ingest(msg.profile);
        window.wanPipelineTimeline.trackFrame(msg);
        recordFileDitFps(msg.profile);
        pendingOutputMeta = msg;
        msg.__uplink = takeUplinkTiming(msg.source_seq);
        return;
      }
      if (msg.type === "garment_change_rejected") {
        startingRun = false;
        pePausedSend = false;
        setSendBusy(false, String(msg.message || t("busy_running")));
        startFrameTimer();
        showOutputToast(String(msg.message || ""), 5000);
        return;
      }

      if (msg.type === "recording_finalized") {
        onRecordingFinalized(msg);
        return;
      }
      if (msg.type === "ingest_rejected") {
        // Server could not take the uploaded file; restart this session on the browser uplink.
        notifyFileIngestFallback(msg.message);
        fileIngestUpload = null;
        fileIngestPreviewFile = null;
        fileIngestServer = false;
        fileUploadFraction = null;
        if (usingVideoFile && sessionGranted) {
          beginSession().then(ok => {
            if (!ok && ws === socket) { startingRun = false; setSendBusy(false, String(msg.message || "")); }
          });
        }
        if (usingVideoFile) updateUploadProgress();
        return;
      }
      if (msg.type === "ingest_progress") {
        if (fileIngestServer) {
          videoPullIdx = Number(msg.decoded) || 0;
          videoPullTotal = Number(msg.total) || videoPullTotal;
        }
        return;
      }
      if (msg.type === "file_complete") {
        // The server already drained and is finalizing; recording_finalized follows.
        if (fileIngestServer && usingVideoFile) {
          finalizeIsForResult = true;
          videoPullActive = false;
          syncSourceControls();
          if (finalizeWatchdog) clearTimeout(finalizeWatchdog);
          finalizeWatchdog = setTimeout(() => {
            if (ws !== socket) return;
            finalizeIsForResult = false;
            setSendBusy(false, currentLang === "zh" ? "等待剩余结果超时，请重试" : "Timed out waiting for remaining frames");
          }, 150000);
          updateUploadProgress();
        }
        return;
      }
      if (msg.type === "prompt_enhanced") {
        if (peWatchdog) { clearTimeout(peWatchdog); peWatchdog = null; }
        pePausedSend = false;
        if (!(usingVideoFile && fileIngestServer)) {
          clearOutputQueue();
          lastShownCaptureMs = usingVideoFile ? 0 : Date.now();
          resetOutputPlaybackClock();
          alignMaxAgeMs = 0;
          if (usingVideoFile) {
            try { camera.pause(); } catch (err) {}
            startVideoPull();
          }
        }
        const elapsed = Number(msg.elapsed_s || 0);
        const fallback = msg.fallback ? t("pe_fallback") : "";
        const error = msg.error ? t("pe_error") : "";
        const enhanced = msg.enhanced_prompt || msg.raw_prompt || "";
        showPeResult(msg.error ? "" : enhanced, msg.model);
        if (pendingPeCacheKey && msg.enhanced_prompt && !msg.error) {
          peCache = { key: pendingPeCacheKey, enhanced_prompt: msg.enhanced_prompt, raw_prompt: msg.raw_prompt || "", model: msg.model || "" };
        }
        return;
      }
      if (msg.type === "session_reset") {
        if (!usingVideoFile) {
          clearOutputQueue();
          pendingOutputMeta = null;
        }
        serverChunkLastSec = null;
        chunkProfileLast = null;
        lastWsSendMs = null;
        lastServerResidenceMs = null;
        const resetMsg = {
          person_count_changed: t("reset_count_changed"),
          person_returned:      t("reset_person_returned"),
          kv_reset_frames:      t("reset_kv"),
        }[msg.reason];
        if (resetMsg) {
          if (msg.reason === "person_count_changed") {
            showOutputToast(resetMsg);
          }
        } else {
        }
        updateMetrics();
        return;
      }
      if (msg.type === "accepted") {
        updateMetrics();
        return;
      }
      if (msg.type === "too_many_people") {
        showOutputToast(t("too_many_people"), 5000);
        stopActiveRun();
        sessionGranted = false;
        setSendBusy(false, t("too_many_people"));
        showOutputIdle(true);
        return;
      }
      if (msg.type === "no_person") {
        outputWaitingFace = true;
        clearOutputQueue();
        pendingOutputMeta = null;
        if (outputIdleOverlay) outputIdleOverlay.style.display = "none";
        if (outputWaitOverlay) outputWaitOverlay.style.display = "";
        const _noFace = (msg.reason === "no_face");
        if (outputWaitIco) outputWaitIco.textContent = _noFace ? "🙈" : "🚫";
        const _hint = _noFace ? t("hint_no_face") : t("hint_no_person");
        if (outputWaitHint) outputWaitHint.textContent = _hint;
        waitHintReason = msg.reason || "no_person"; waitHintAt = Date.now();
        return;
      }
      if (msg.type === "waiting_face") {
        outputWaitingFace = true;
        if (outputIdleOverlay) outputIdleOverlay.style.display = "none";
        if (outputWaitOverlay) outputWaitOverlay.style.display = "";
        const R = msg.reason || "no_face";
        const now = Date.now();
        if (waitHintReason === null || (R !== waitHintReason && now - waitHintAt >= WAIT_HINT_MIN_MS)) {
          const map = {
            too_close:  { ico: "👕", hint: t("gate_too_close") },
            too_small:  { ico: "🔍", hint: t("gate_too_small") },
            face_cut:   { ico: "🙂", hint: t("gate_face_cut") },
            off_center: { ico: "🎯", hint: t("gate_off_center") },
            settling:   { ico: "✋", hint: t("gate_settling") },
            no_face:    { ico: "👤", hint: t("gate_no_face_wait") },
          };
          const m = map[R] || map.no_face;
          if (outputWaitIco) outputWaitIco.textContent = m.ico;
          if (outputWaitHint) outputWaitHint.textContent = m.hint;
          waitHintReason = R; waitHintAt = now;
        }
        return;
      }
      if (msg.type === "pe_running") {
        pePausedSend = true;
        if (usingVideoFile) { try { camera.pause(); } catch (err) {} }
        outputWaitingFace = true;
        if (outputIdleOverlay) outputIdleOverlay.style.display = "none";
        if (outputWaitOverlay) outputWaitOverlay.style.display = "";
        if (outputWaitIco) outputWaitIco.textContent = "✨";
        if (outputWaitHint) outputWaitHint.textContent = t("pe_running");
        waitHintReason = "pe_running"; waitHintAt = Date.now();
        if (peWatchdog) clearTimeout(peWatchdog);
        peWatchdog = setTimeout(() => {
          peWatchdog = null;
          if (!pePausedSend) return;
          pePausedSend = false;
          if (usingVideoFile) {
            try { camera.pause(); } catch (err) {}
            startVideoPull();
          }
        }, 30000);
        return;
      }
      if (msg.type === "chunk_done") {
        try { ws.send(JSON.stringify({ type: "ack", recv: receivedFrames })); } catch (err) {}
        if (
          chunkProfileLast &&
          (msg.ws_send_s !== undefined || msg.server_residence_s !== undefined) &&
          (msg.chunk_idx === undefined || chunkProfileLast.chunk_idx === msg.chunk_idx)
        ) {
          if (msg.ws_send_s !== undefined) chunkProfileLast.ws_send_s = msg.ws_send_s;
          if (msg.server_residence_s !== undefined) chunkProfileLast.server_residence_s = msg.server_residence_s;
          if (msg.ws_send_s !== undefined && Number.isFinite(Number(msg.ws_send_s))) lastWsSendMs = Number(msg.ws_send_s) * 1000;
          if (msg.server_residence_s !== undefined && Number.isFinite(Number(msg.server_residence_s))) lastServerResidenceMs = Number(msg.server_residence_s) * 1000;
          updateMetrics();
        }
        return;
      }
      if (msg.type === "session_timeout") {
        stopVideoPull();
        stopRecordDrain();
        sessionGranted = false;
        resetFileFpsDebug();
        setSendBusy(false, t("busy_released"));
        return;
      }
      if (msg.type === "error") {
        lastServerError = String(msg.message || "server error");
        stopVideoPull();
        stopRecordDrain();
        sessionGranted = false;
        startingRun = false;
        resetFileFpsDebug();
        console.error("[server error]", msg.message || msg);
        setSendBusy(false, lastServerError);
        showOutputIdle(true);
        return;
      }
      return;
    }
    if (startingRun) return;
    const meta = pendingOutputMeta;
    pendingOutputMeta = null;
    if (meta) {
      window.wanPipelineTimeline.receive(meta, {
        capturedAt: usingVideoFile ? fileFrameSentAt.get(Number(meta.source_seq)) : Number(meta.t_capture_ms),
        receivedAt: Date.now(),
        file: usingVideoFile,
      });
    }
    receivedFrames += 1;
    if (receivedFrames % 4 === 0) {
      try { ws.send(JSON.stringify({ type: "ack", recv: receivedFrames })); } catch (err) {}
    }
    receivedFramesWindow += 1;
    if (meta) {
      const latency = captureLatency(meta);
      editReceiveLatencyLastMs = latency;
      serverChunkLastSec = Number(meta.server_elapsed || 0);
      chunkProfileLast = meta.profile || chunkProfileLast;
      recordLatencySample(meta);
      updateMetrics();
    }
    if (outCodecH264) {
      feedOutputH264(event.data, meta);
      return;
    }
    enqueueOutputFrame(new Blob([event.data]), meta);
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    // Final results may still be decoding after the server releases its slot.
    if (recordingCompletionSocket === socket) return;
    if (!usingVideoFile && cameraSessionActive && displayedFrames > 0) {
      recoverCameraRecordingAfterClose(socket);
      return;
    }
    if (timer) clearInterval(timer);
    timer = null;
    stopVideoPull();
    resetOutputDecoder();
    resetUplinkEncoder();
    if (netPingTimer) clearInterval(netPingTimer);
    netPingTimer = null;
    stopAllOutputPlaybackTimers();
    clearOutputQueue();
    stopRecordDrain();
    if (peWatchdog) { clearTimeout(peWatchdog); peWatchdog = null; }
    finalizeIsForResult = false;
    resultEpoch += 1;
    ws = null;
    startingRun = false;
    sessionGranted = false;
    resetFileFpsDebug();
    setSendBusy(false, lastServerError || t("busy_disconnected"));
    showOutputIdle(!outputMediaAvailable && displayedFrames <= 0);
    updateMetrics();
  };
  socket.onerror = () => {
    if (ws === socket) {
      startingRun = false;
      setSendBusy(false, t("busy_conn_err"));
    }
  };
}

function stopActiveRun({ preserveFilePlayback = false } = {}) {
  // Finishing inference releases the remote slot, while decoded file frames
  // still need to play locally. Explicit stops and new runs clear them as usual.
  const keepFilePlayback = preserveFilePlayback && usingVideoFile && fileOutputComplete;
  codecRecoveryToken += 1;
  codecCompatibilityActive = false;
  syncCodecFallbackNotice();
  cameraSessionActive = false;
  cameraStopRequested = false;
  videoStopRequested = false;
  syncSourceControls();
  if (timer) clearInterval(timer);
  timer = null;
  stopVideoPull();
  stopRecordDrain();
  try { if (usingVideoFile) camera.pause(); } catch (err) {}
  if (netPingTimer) clearInterval(netPingTimer);
  netPingTimer = null;
  if (!keepFilePlayback) {
    stopAllOutputPlaybackTimers();
    clearOutputQueue();
  }
  const currentWs = ws;
  ws = null;
  resetFileFpsDebug();
  if (currentWs) {
    try {
      if (currentWs.readyState === WebSocket.OPEN) currentWs.send(JSON.stringify({ type: "stop" }));
    } catch (err) {}
    currentWs.onopen = null;
    currentWs.onmessage = null;
    currentWs.onerror = null;
    currentWs.onclose = null;
    try { currentWs.close(); } catch (err) {}
  }
}

async function send() {
  const sendCodecToken = codecRecoveryToken;
  if (garmentSelectionLocked()) return;
  if (garmentCaptionLoading) {
    showOutputToast(t("caption_running"));
    return;
  }
  if (!refImageActive()) {
    showOutputToast(t("need_reference"));
    return;
  }
  if (!usingVideoFile && cameraSessionActive && sessionGranted && ws && ws.readyState === WebSocket.OPEN) {
    const socket = ws;
    startingRun = true;
    pePausedSend = true;
    if (timer) clearInterval(timer);
    timer = null;
    setSendBusy(true, currentLang === "zh" ? "正在更换服饰…" : "Changing garment…");
    try {
      if (upEncoder && upEncoder.state === "configured") await upEncoder.flush();
      await pngUplinkChain;
      if (socket !== ws || cameraStopRequested || finalizeIsForResult) return;
      if (await beginSession(false, true)) return;
    } catch (error) {
      showOutputToast(String(error.message || error), 5000);
    }
    if (socket === ws && cameraSessionActive && !cameraStopRequested && !finalizeIsForResult) {
      startingRun = false;
      pePausedSend = false;
      setSendBusy(false, t("busy_running"));
      startFrameTimer();
    }
    return;
  }
  if (usingVideoFile) {
    clearResultVideo();
    blankOutputPane();
    try { camera.currentTime = 0; } catch (err) {}
  }
  if (usingVideoFile && serverFileIngestEnabled()) {
    startingRun = true;
    syncGarmentSelectionControls();
    let uploaded = false;
    try { uploaded = await prepareFileIngest(); }
    finally { startingRun = false; syncGarmentSelectionControls(); }
    if (sendCodecToken !== codecRecoveryToken) return;
    if (!uploaded) { setSendBusy(false, ""); return; }
  }
  if (ws && ws.readyState === WebSocket.OPEN && sessionGranted) {
    const previous = ws;
    startingRun = true;
    setSendBusy(true, t("camera_stopping"));
    const released = await new Promise(resolve => {
      const done = () => { clearTimeout(timeout); resolve(true); };
      const timeout = setTimeout(() => {
        previous.removeEventListener("close", done);
        resolve(false);
      }, 15000);
      previous.addEventListener("close", done, {once: true});
      previous.send(JSON.stringify({type: "stop"}));
    });
    if (!released || (ws && ws !== previous)) { startingRun = false; return; }
  }
  stopActiveRun();
  await start();
}

function handleStylingButton() {
  if (!usingVideoFile && cameraSessionActive && sessionGranted) {
    stopCameraRecording();
    return;
  }
  suppressPeThisSend = false;
  send();
}
sendBtn.onclick = handleStylingButton;

const PROMPT_GROUPS = [
  {
    key: "ref_tryon",
    label: "参考图换装", label_en: "Reference Outfit Change",
    cases: [
      { title: "绿色卫衣", title_en: "Green Sweatshirt", desc: "换上参考图里的墨绿色半拉链卫衣", desc_en: "Dark green half-zip sweatshirt from the reference image", ref: "up", text: "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", text_en: "Dress the person in the top from [image1] while preserving the original motion, expression, and background." },
    ],
  },
];

function benchmarkTryonCases(category, ids, title, titleEn, text, textEn) {
  return ids.map((id, index) => ({
    title: `${title} ${index + 1}`,
    title_en: `${titleEn} ${index + 1}`,
    desc: `精选样例 · ${id}`,
    desc_en: `Selected sample · ${id}`,
    ref: `benchmark_${category}_${id}`,
    text,
    text_en: textEn,
  })).filter((item) => item.ref !== "benchmark_coat_b7ed4cb10befe532b5007e5e");
}

const refTryonGroup = PROMPT_GROUPS.find((group) => group.key === "ref_tryon");
if (refTryonGroup) {
  const existing = Object.fromEntries(refTryonGroup.cases.map((item) => [item.ref, item]));
  refTryonGroup.sections = [
    {
      key: "up", label: "上装", label_en: "Tops",
      cases: [
        {"title": "上装测试 07", "title_en": "Top Test 07", "desc": "换上参考图中的上装 · IMG_7537", "desc_en": "Top from the reference image · IMG_7537", "ref": "tight_IMG_7537", "text": "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", "text_en": "Dress the person in the top from [image1] while preserving the original motion, expression, and background."},
        {"title": "上装测试 08", "title_en": "Top Test 08", "desc": "换上参考图中的上装 · IMG_7538", "desc_en": "Top from the reference image · IMG_7538", "ref": "tight_IMG_7538", "text": "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", "text_en": "Dress the person in the top from [image1] while preserving the original motion, expression, and background."},
        {"title": "上装测试 14", "title_en": "Top Test 14", "desc": "换上参考图中的上装 · IMG_7544", "desc_en": "Top from the reference image · IMG_7544", "ref": "tight2_IMG_7544", "text": "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", "text_en": "Dress the person in the top from [image1] while preserving the original motion, expression, and background."},

        existing.up,
        { title: "绿色橄榄球Polo衫", title_en: "Green Rugby Polo", desc: "换上参考图里的白领绿色橄榄球Polo衫", desc_en: "Green rugby polo with a white collar from the reference image", ref: "rugby_polo", text: "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", text_en: "Dress the person in the top from [image1] while preserving the original motion, expression, and background." },
        { title: "藏青格纹衬衫", title_en: "Navy Check Shirt", desc: "换上参考图里的藏青色窗格纹衬衫", desc_en: "Navy windowpane-check shirt from the reference image", ref: "up1", text: "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", text_en: "Dress the person in the top from [image1] while preserving the original motion, expression, and background." },
        ...benchmarkTryonCases("up", ["afd581faf098e2d76c834060", "ce7baa512e4820b534943624", "9211e5fc94abe9e2ce5a5131", "bfab4de4adc24ee9e7f1cd8d", "04f20d87e0bade0bfa9672a0", "60841f6de1ae6dd5fa94da53", "412840e234baed3446faf1bd"], "上装", "Top", "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", "Dress the person in the top from [image1] while preserving the original motion, expression, and background."),
      ],
    },
    {
      key: "coat", label: "外套", label_en: "Coats",
      cases: [
        ...benchmarkTryonCases("coat", ["a6b65b1bf7e619f4d2f4a7e0", "d5a574443e4a0018df90091d", "1ff44b27d7836d4ac6f33bc1", "67cc43413de797ff327548a2", "b7ed4cb10befe532b5007e5e", "9720500549f47d042a50fb68", "7e276eed1000ded9ea04f420", "45cb1077d129fecedb5501a7", "25a092d375a9096b66a04772", "d52257b175dffcb42777b591", "b0aeb030912250d5025e5697", "7ece1ae0896f898ce7e209b2", "f25de54d1ef1a6a4aeba27a9"], "外套", "Coat", "让视频中人物换上[image1]中的外套，保持原有的动作、表情和背景不变。", "Dress the person in the coat from [image1] while preserving the original motion, expression, and background."),
      ],
    },
    {
      key: "pant", label: "裤子", label_en: "Pants",
      cases: benchmarkTryonCases("pant", ["210c63a77c267068c4081f5e", "5157c92b99d881e4f9483c61", "311f9ea884b5c4d7f13be774", "10acd60ed8ce9cf7e9f8810d", "a64463d386e2225161ecc976", "74335b351bc439665ef69ba2", "6de08f0ea85fa3f3a8a5c620", "ecd126a8d90ffb6e5c299336", "a001963c05cfb1afa4883028"], "裤子", "Pants", "让视频中人物换上[image1]中的裤子，保持原有的动作、表情和背景不变。", "Dress the person in the pants from [image1] while preserving the original motion, expression, and background."),
    },
    {
      key: "skirt", label: "裙子", label_en: "Skirts",
      cases: benchmarkTryonCases("skirt", ["6258d2c08a581a8991b92892", "9ae3587ebfb9f60db14fb092", "987c26371b493c3a1b27c432", "da4405b9fd6ddb7fc75d3a3e", "ec509fa10356734d2f7e9cdc", "cfc22940862a28b3537a494a", "b9695f2be380e790d8303ab0", "031cbd10e9f51c5d41ef6d31", "520acd46d5026c8676ac6454", "ea52c1e2186ed0240c5590e0", "0a1d5874c05121ee699386da", "1c3187c7c3951b1254c64c77", "d817c15c60eac4267047db3b", "4d891ff8d61a32b40dcd63ae", "000ee9fb8c5b03e70ed2dcf7", "c72fc47e14c543fece070c4d"], "裙子", "Skirt", "视频中的人物换穿[image1]里的下半身裙子，保留原始的姿态动作与环境。", "Dress the person in the skirt from [image1] while preserving the original motion, pose, and environment."),
    },
    {
      key: "dress", label: "连衣裙", label_en: "Dresses",
      cases: benchmarkTryonCases("dress", ["31544aa8db341ea83de0694f", "5fe8817e270891898b24b70b", "5e5de37e2f77fe696650ff04", "3e2944820c65a1ea2056285d", "4de07124a6c2a2561511d9db", "e6c9ca1a4b9cafbc44418d37", "5ca0884445c5246904cbea81", "3af44233b1691ec7c8083f59", "9f5f9f17d03ba24da5377ee2", "6293806cd398dcc6696220ac", "a943a7445af02ee9b78c0025"], "连衣裙", "Dress", "让视频中人物换上[image1]中的连衣裙，保持原有的动作、表情和背景不变。", "Dress the person in the dress from [image1] while preserving the original motion, expression, and background."),
    },
  ];
  // Curated by stable asset IDs: keep existing example numbers unchanged.
  const removedRefs = new Set([
    "benchmark_coat_f25de54d1ef1a6a4aeba27a9", // 外套 13
    "benchmark_coat_9720500549f47d042a50fb68", // 外套 6
    "benchmark_coat_7e276eed1000ded9ea04f420", // 外套 7
    "benchmark_coat_25a092d375a9096b66a04772", // 外套 9
    "benchmark_up_9211e5fc94abe9e2ce5a5131", // 上装 3
    "benchmark_pant_210c63a77c267068c4081f5e", // 裤子 1
    "benchmark_pant_ecd126a8d90ffb6e5c299336", // 裤子 8
    "benchmark_skirt_6258d2c08a581a8991b92892", // 裙子 1
    "benchmark_skirt_ec509fa10356734d2f7e9cdc", // 裙子 5
    "benchmark_skirt_4d891ff8d61a32b40dcd63ae", // 裙子 14
    "benchmark_dress_3e2944820c65a1ea2056285d", // 连衣裙 4
    "benchmark_dress_e6c9ca1a4b9cafbc44418d37", // 连衣裙 6
    "benchmark_dress_5ca0884445c5246904cbea81", // 连衣裙 7
    "benchmark_dress_a943a7445af02ee9b78c0025", // 连衣裙 11
  ]);
  for (const section of refTryonGroup.sections) {
    section.cases = section.cases.filter((item) => !removedRefs.has(item.ref));
  }
  const skirts = refTryonGroup.sections.find((section) => section.key === "skirt");
  const dresses = refTryonGroup.sections.find((section) => section.key === "dress");
  const movedRef = "benchmark_skirt_031cbd10e9f51c5d41ef6d31";
  const movedCase = skirts.cases.find((item) => item.ref === movedRef);
  if (movedCase) {
    skirts.cases = skirts.cases.filter((item) => item.ref !== movedRef);
    dresses.cases.push({
      ...movedCase,
      text: "让视频中人物换上[image1]中的连衣裙，保持原有的动作、表情和背景不变。",
      text_en: "Dress the person in the dress from [image1] while preserving the original motion, expression, and background.",
    });
  }
  // Restore the requested former skirt example in the dresses category.
  dresses.cases.push({
    title: "裙子 5", title_en: "Skirt 5",
    desc: "精选样例 · ec509fa10356734d2f7e9cdc",
    desc_en: "Selected sample · ec509fa10356734d2f7e9cdc",
    ref: "benchmark_skirt_ec509fa10356734d2f7e9cdc",
    text: "让视频中人物换上[image1]中的连衣裙，保持原有的动作、表情和背景不变。",
    text_en: "Dress the person in the dress from [image1] while preserving the original motion, expression, and background.",
  });
  delete refTryonGroup.cases;
}

// Keep reference examples compact and numbered in their displayed order.
function normalizeTryonExampleGroups(groups) {
  const tryon = groups.find((group) => group.key === "ref_tryon");
  if (!tryon || !tryon.sections) return groups;
  const tops = tryon.sections.find((section) => section.key === "up");
  if (tops) {
    tops.cases = (tops.cases || []).filter((item) => item.ref !== "tight_IMG_7537");
    for (const ref of ["shirt_1127", "shirt_161df04bd19990ce4a6ba083f8b21ad3", "shirt_455", "shirt_558", "shirt_601", "shirt_7", "shirt_890", "shirt_89b60090aecf026bab132a8eb1eb915b", "shirt_969"]) {
      if (!tops.cases.some((item) => item.ref === ref)) {
        tops.cases.push({ref, text: "让视频中人物换上[image1]中的上装，保持原有的动作、表情和背景不变。", text_en: "Dress the person in the top from [image1] while preserving the original motion, expression, and background."});
      }
    }
  }
  // Titles are concise phrases from the existing garment captions.
  const captionTitles = {
  "benchmark_coat_1ff44b27d7836d4ac6f33bc1": {
    "title": "棕色翻领拉链短外套",
    "title_en": "Brown lapel long-sleeve zip-up short jacket"
  },
  "benchmark_coat_25a092d375a9096b66a04772": {
    "title": "浅灰色毛绒翻领短外套",
    "title_en": "Light gray short jacket"
  },
  "benchmark_coat_45cb1077d129fecedb5501a7": {
    "title": "浅蓝色亮片牛仔外套",
    "title_en": "Light blue long-sleeved collared denim jacket with sequin details"
  },
  "benchmark_coat_67cc43413de797ff327548a2": {
    "title": "黑色白滚边双排扣毛呢大衣",
    "title_en": "Black textured bouclé double-breasted coat"
  },
  "benchmark_coat_7e276eed1000ded9ea04f420": {
    "title": "浅米色无领长袖针织外套",
    "title_en": "Light beige"
  },
  "benchmark_coat_7ece1ae0896f898ce7e209b2": {
    "title": "红色双排扣长款交领大衣",
    "title_en": "Long red"
  },
  "benchmark_coat_9720500549f47d042a50fb68": {
    "title": "粉色毛领连帽羽绒外套",
    "title_en": "Pink long hooded down coat"
  },
  "benchmark_coat_a6b65b1bf7e619f4d2f4a7e0": {
    "title": "白色拼色连帽拉链棉服",
    "title_en": "White stand-collar hooded zip-up padded jacket"
  },
  "benchmark_coat_b0aeb030912250d5025e5697": {
    "title": "红棕色V领长袖针织开衫",
    "title_en": "Reddish-brown V-neck long-sleeved knit cardigan"
  },
  "benchmark_coat_d52257b175dffcb42777b591": {
    "title": "黑色白树叶印花长袖衬衫",
    "title_en": "Black long-sleeved shirt featuring a large white leaf print and a shirt collar"
  },
  "benchmark_coat_d5a574443e4a0018df90091d": {
    "title": "浅绿色V领长袖针织开衫",
    "title_en": "Light green V-neck long-sleeve knit cardigan"
  },
  "benchmark_coat_f25de54d1ef1a6a4aeba27a9": {
    "title": "米白色红镶边麻花针织毛衣",
    "title_en": "Off-white V-neck long-sleeve cable-knit sweater"
  },
  "benchmark_dress_31544aa8db341ea83de0694f": {
    "title": "黑色西装风短袖连衣裙",
    "title_en": "Black short-sleeved blazer dress"
  },
  "benchmark_dress_3af44233b1691ec7c8083f59": {
    "title": "黑色双排扣收腰长袖外套",
    "title_en": "Black double-breasted long-sleeved coat"
  },
  "benchmark_dress_3e2944820c65a1ea2056285d": {
    "title": "黑色无袖收腰A字连衣裙",
    "title_en": "Black sleeveless dress"
  },
  "benchmark_dress_4de07124a6c2a2561511d9db": {
    "title": "白色西装领长袖百褶连衣裙",
    "title_en": "White long-sleeved blazer-style pleated dress"
  },
  "benchmark_dress_5ca0884445c5246904cbea81": {
    "title": "米色半高领长袖针织连衣裙",
    "title_en": "Beige mock-neck long-sleeve knit dress"
  },
  "benchmark_dress_5e5de37e2f77fe696650ff04": {
    "title": "深棕色长袖中长连衣裙",
    "title_en": "Dark brown long-sleeve midi dress"
  },
  "benchmark_dress_5fe8817e270891898b24b70b": {
    "title": "黑色银闪半透明长袖连衣裙",
    "title_en": "Black maxi dress"
  },
  "benchmark_dress_6293806cd398dcc6696220ac": {
    "title": "黑色黄色碎花旗袍连衣裙",
    "title_en": "Black"
  },
  "benchmark_dress_9f5f9f17d03ba24da5377ee2": {
    "title": "黑色水钻纽扣长袖收腰外套",
    "title_en": "Black"
  },
  "benchmark_dress_a943a7445af02ee9b78c0025": {
    "title": "黑色宽肩带修身连衣裙",
    "title_en": "Black wide-strap slim-fit dress"
  },
  "benchmark_dress_e6c9ca1a4b9cafbc44418d37": {
    "title": "白色蕾丝长袖百褶连衣裙",
    "title_en": "White lace long-sleeve dress"
  },
  "benchmark_pant_10acd60ed8ce9cf7e9f8810d": {
    "title": "白色高腰卷边短裤",
    "title_en": "White high-waisted cuffed shorts"
  },
  "benchmark_pant_210c63a77c267068c4081f5e": {
    "title": "黑白竖条纹高腰阔腿裤",
    "title_en": "Black and white vertically striped elastic high-waisted wide-leg pants"
  },
  "benchmark_pant_311f9ea884b5c4d7f13be774": {
    "title": "浅蓝色破洞卷边牛仔短裤",
    "title_en": "Light blue distressed denim shorts with cuffed hems"
  },
  "benchmark_pant_5157c92b99d881e4f9483c61": {
    "title": "黑白格纹高腰阔腿短裤",
    "title_en": "Black-and-white plaid high-waisted wide-leg shorts"
  },
  "benchmark_pant_6de08f0ea85fa3f3a8a5c620": {
    "title": "水洗蓝灰色高腰阔腿牛仔裤",
    "title_en": "Washed"
  },
  "benchmark_pant_74335b351bc439665ef69ba2": {
    "title": "紫色丝绒松紧腰阔腿长裤",
    "title_en": "Purple velvet wide-leg long pants with an elastic waistband"
  },
  "benchmark_pant_a001963c05cfb1afa4883028": {
    "title": "水洗灰蓝色抽绳宽松牛仔裤",
    "title_en": "Washed gray-blue drawstring loose denim pants"
  },
  "benchmark_pant_a64463d386e2225161ecc976": {
    "title": "浅蓝色水洗毛边牛仔短裤",
    "title_en": "Light-wash blue frayed-hem denim shorts"
  },
  "benchmark_pant_ecd126a8d90ffb6e5c299336": {
    "title": "浅蓝色抽绳开衩阔腿牛仔裤",
    "title_en": "Light blue washed wide-leg jeans"
  },
  "benchmark_skirt_000ee9fb8c5b03e70ed2dcf7": {
    "title": "米白色水彩印花高腰A字裙",
    "title_en": "High-waisted A-line midi skirt"
  },
  "benchmark_skirt_031cbd10e9f51c5d41ef6d31": {
    "title": "深蓝色白百褶长袖连衣裙",
    "title_en": "Dark navy blue round-neck high-waisted dress"
  },
  "benchmark_skirt_0a1d5874c05121ee699386da": {
    "title": "深棕色双排金扣A字半身裙",
    "title_en": "Dark brown A-line midi skirt"
  },
  "benchmark_skirt_1c3187c7c3951b1254c64c77": {
    "title": "深红色绒面A字半身裙",
    "title_en": "Dark red"
  },
  "benchmark_skirt_4d891ff8d61a32b40dcd63ae": {
    "title": "黑色无袖V领蕾丝连衣裙",
    "title_en": "Black sleeveless V-neck dress"
  },
  "benchmark_skirt_520acd46d5026c8676ac6454": {
    "title": "黑色网纱层叠A字半身裙",
    "title_en": "Black A-line midi skirt"
  },
  "benchmark_skirt_6258d2c08a581a8991b92892": {
    "title": "砖红色系带高腰A字半身裙",
    "title_en": "Brick-red high-waisted A-line midi skirt"
  },
  "benchmark_skirt_987c26371b493c3a1b27c432": {
    "title": "黑底白波点高腰A字半身裙",
    "title_en": "Black midi A-line skirt featuring white polka dots and a high-waisted flared umbrella hem"
  },
  "benchmark_skirt_9ae3587ebfb9f60db14fb092": {
    "title": "黑灰扎染百褶蕾丝半身裙",
    "title_en": "Black and grey tie-dye pleated patchwork lace skirt"
  },
  "benchmark_skirt_b9695f2be380e790d8303ab0": {
    "title": "黑色松紧腰三层蛋糕长裙",
    "title_en": "Solid black elastic-waist three-tier long skirt"
  },
  "benchmark_skirt_c72fc47e14c543fece070c4d": {
    "title": "橄榄绿色A字半身短裙",
    "title_en": "Olive-green A-line mini skirt"
  },
  "benchmark_skirt_cfc22940862a28b3537a494a": {
    "title": "深灰褐色缎面A字半身裙",
    "title_en": "Solid taupe satin-finish A-line midi skirt"
  },
  "benchmark_skirt_d817c15c60eac4267047db3b": {
    "title": "蓝色水洗毛边牛仔A字裙",
    "title_en": "Blue washed denim A-line skirt"
  },
  "benchmark_skirt_da4405b9fd6ddb7fc75d3a3e": {
    "title": "黑色银扣A字半身裙",
    "title_en": "Solid black A-line skirt"
  },
  "benchmark_skirt_ea52c1e2186ed0240c5590e0": {
    "title": "驼色仿麂皮银扣A字短裙",
    "title_en": "Camel faux suede A-line mini skirt featuring an asymmetrical row of silver snap buttons"
  },
  "benchmark_skirt_ec509fa10356734d2f7e9cdc": {
    "title": "白底绿色碎花泡泡袖连衣裙",
    "title_en": "White dress featuring green floral patterns"
  },
  "benchmark_up_04f20d87e0bade0bfa9672a0": {
    "title": "灰色双排扣短款针织开衫",
    "title_en": "Deep V-neck"
  },
  "benchmark_up_412840e234baed3446faf1bd": {
    "title": "黑色长袖收腰喇叭袖衬衫",
    "title_en": "Solid black long-sleeve waist-cinching blouse"
  },
  "benchmark_up_60841f6de1ae6dd5fa94da53": {
    "title": "亮蓝色卡通印花圆领毛衣",
    "title_en": "Bright blue long-sleeved crew-neck sweater"
  },
  "benchmark_up_9211e5fc94abe9e2ce5a5131": {
    "title": "浅灰绿色缎面系带长袖衬衫",
    "title_en": "Light sage-green satin long-sleeve blouse"
  },
  "benchmark_up_afd581faf098e2d76c834060": {
    "title": "白底细竖条纹长袖翻领衬衫",
    "title_en": "White"
  },
  "benchmark_up_bfab4de4adc24ee9e7f1cd8d": {
    "title": "浅裸粉色V领荷叶边短袖上衣",
    "title_en": "Light blush-nude V-neck short-sleeve blouse"
  },
  "benchmark_up_ce7baa512e4820b534943624": {
    "title": "黑色白细条纹长袖系带衬衫",
    "title_en": "Black long-sleeve white-pinstripe tie-neck shirt"
  },
  "rugby_polo": {
    "title": "深绿色白翻领拼条长袖上衣",
    "title_en": "Dark green long-sleeved top"
  },
  "shirt_1127": {
    "title": "纯白色尖领泡泡短袖衬衫",
    "title_en": "Pure white pointed collar puff sleeve short-sleeved shirt"
  },
  "shirt_161df04bd19990ce4a6ba083f8b21ad3": {
    "title": "黑色彩色涂鸦字母短袖T恤",
    "title_en": "Black crew-neck short-sleeved T-shirt"
  },
  "shirt_1714": {
    "title": "黑米菱格方领泡泡袖上衣",
    "title_en": "Black-and-beige diamond-lattice square-neck puff-sleeve slim top"
  },
  "shirt_455": {
    "title": "黑白横条纹圆领短袖T恤",
    "title_en": "Black and white horizontally striped crew-neck short-sleeve T-shirt"
  },
  "shirt_558": {
    "title": "白色修身T恤与浅蓝牛仔短裤",
    "title_en": "Solid white slim-fit round-neck short-sleeved t-shirt and light blue distressed low-waisted denim shorts"
  },
  "shirt_601": {
    "title": "黑色小V领修身短袖T恤",
    "title_en": "Fitted"
  },
  "shirt_7": {
    "title": "白色U型领修身短袖上衣",
    "title_en": "White U-neck slim short-sleeved top"
  },
  "shirt_890": {
    "title": "深灰色卡其翻领短袖Polo衫",
    "title_en": "Dark gray short-sleeved polo shirt"
  },
  "shirt_89b60090aecf026bab132a8eb1eb915b": {
    "title": "深蓝色圆领泡泡袖牛仔衬衫",
    "title_en": "Dark-blue denim short-sleeve shirt"
  },
  "shirt_969": {
    "title": "浅粉色黑插肩袖圆领T恤",
    "title_en": "Pale pink body and black raglan-sleeve crew-neck T-shirt"
  },
  "tight2_IMG_7544": {
    "title": "浅燕麦灰色罗纹长袖翻领针织衫",
    "title_en": "Light oatmeal-grey vertical rib-knit long-sleeve collared knit shirt"
  },
  "tight_IMG_7537": {
    "title": "黑白条纹深V领拉链短款上衣",
    "title_en": "Black and white striped"
  },
  "tight_IMG_7538": {
    "title": "深炭灰色镂空长袖紧身上衣",
    "title_en": "Dark charcoal-grey long-sleeve slim-fit cropped top"
  },
  "up": {
    "title": "深绿色长袖卫衣",
    "title_en": "Dark green long-sleeve sweatshirt"
  },
  "up1": {
    "title": "深蓝色白网格长袖衬衫",
    "title_en": "Dark blue long-sleeved shirt with a white grid pattern"
  }
};
  const excludedRefs = new Set(["shirt_1714", "benchmark_pant_5157c92b99d881e4f9483c61", "benchmark_skirt_000ee9fb8c5b03e70ed2dcf7", "benchmark_skirt_987c26371b493c3a1b27c432", "shirt_455"]);
  for (const section of tryon.sections) {
    section.cases = (section.cases || []).filter((item) => !excludedRefs.has(item.ref)).map((item) => ({
      ...item,
      ...(captionTitles[item.ref] || {}),
      desc: "", desc_en: "",
    }));
  }
  return groups;
}
normalizeTryonExampleGroups(PROMPT_GROUPS);

// Local demo collection: preserve existing cases and append curated garments.
const DEMO_WARDROBE_CASES = {
  "up": [
    {
      "title": "米白紫色字母圆领毛衣",
      "title_en": "Cream crew-neck sweater with purple lettering",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8595",
      "text": "将视频人物的上装更换为[image1]中的米白紫色字母圆领毛衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the cream crew-neck sweater with purple lettering shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "黑色圆领针织毛衣",
      "title_en": "Black crew-neck knit sweater",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8597",
      "text": "将视频人物的上装更换为[image1]中的黑色圆领针织毛衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the black crew-neck knit sweater shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "灰绿色字母圆领卫衣",
      "title_en": "Grey-green logo crew-neck sweatshirt",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8598",
      "text": "将视频人物的上装更换为[image1]中的灰绿色字母圆领卫衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the grey-green logo crew-neck sweatshirt shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "深藏青双口袋长袖衬衫",
      "title_en": "Dark navy long-sleeved shirt with two chest pockets",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8603",
      "text": "将视频人物的上装更换为[image1]中的深藏青双口袋长袖衬衫，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the dark navy long-sleeved shirt with two chest pockets shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "蓝色雪山图案圆领毛衣",
      "title_en": "Blue crew-neck sweater with a snowy mountain motif",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8604",
      "text": "将视频人物的上装更换为[image1]中的蓝色雪山图案圆领毛衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the blue crew-neck sweater with a snowy mountain motif shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "黑白拼色半拉链立领卫衣",
      "title_en": "Black-and-white half-zip stand-collar sweatshirt",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8607",
      "text": "将视频人物的上装更换为[image1]中的黑白拼色半拉链立领卫衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the black-and-white half-zip stand-collar sweatshirt shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "米白黑灰格纹圆领毛衣",
      "title_en": "Cream crew-neck sweater with black and grey checks",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8615",
      "text": "将视频人物的上装更换为[image1]中的米白黑灰格纹圆领毛衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the cream crew-neck sweater with black and grey checks shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "酒红色字母圆领毛衣",
      "title_en": "Burgundy logo crew-neck sweater",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8620",
      "text": "将视频人物的上装更换为[image1]中的酒红色字母圆领毛衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the burgundy logo crew-neck sweater shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "米白卡其拼色Polo领卫衣",
      "title_en": "Cream-and-khaki color-block polo sweatshirt",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8621",
      "text": "将视频人物的上装更换为[image1]中的米白卡其拼色Polo领卫衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the cream-and-khaki color-block polo sweatshirt shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "深藏蓝图案套头连帽卫衣",
      "title_en": "Dark navy graphic pullover hoodie",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8623",
      "text": "将视频人物的上装更换为[image1]中的深藏蓝图案套头连帽卫衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the dark navy graphic pullover hoodie shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "棕色字母套头连帽卫衣",
      "title_en": "Brown letter-print pullover hoodie",
      "desc": "",
      "desc_en": "",
      "ref": "demo_up_IMG_8628",
      "text": "将视频人物的上装更换为[image1]中的棕色字母套头连帽卫衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's top with the brown letter-print pullover hoodie shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    }
  ],
  "coat": [
    {
      "title": "棕色立领拉链针织外套",
      "title_en": "Brown zip-up stand-collar knit jacket",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8601",
      "text": "将视频人物的外套更换为[image1]中的棕色立领拉链针织外套，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the brown zip-up stand-collar knit jacket shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "深蓝翻领牛仔夹克",
      "title_en": "Dark blue collared denim jacket",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8605",
      "text": "将视频人物的外套更换为[image1]中的深蓝翻领牛仔夹克，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the dark blue collared denim jacket shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "蓝色绒领牛仔夹克",
      "title_en": "Blue denim jacket with a fleece collar",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8609",
      "text": "将视频人物的外套更换为[image1]中的蓝色绒领牛仔夹克，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the blue denim jacket with a fleece collar shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "军绿色翻领工装夹克",
      "title_en": "Olive-green collared utility jacket",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8610",
      "text": "将视频人物的外套更换为[image1]中的军绿色翻领工装夹克，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the olive-green collared utility jacket shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "卡其色菱格绗缝翻领棉服",
      "title_en": "Khaki diamond-quilted jacket with a contrast collar",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8611",
      "text": "将视频人物的外套更换为[image1]中的卡其色菱格绗缝翻领棉服，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the khaki diamond-quilted jacket with a contrast collar shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "米白立领短款棉服",
      "title_en": "Cream short stand-collar puffer jacket",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8612",
      "text": "将视频人物的外套更换为[image1]中的米白立领短款棉服，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the cream short stand-collar puffer jacket shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "橄榄绿连帽拉链外套",
      "title_en": "Olive-green zip-up hooded jacket",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8613",
      "text": "将视频人物的外套更换为[image1]中的橄榄绿连帽拉链外套，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the olive-green zip-up hooded jacket shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    },
    {
      "title": "浅灰色拉链连帽卫衣",
      "title_en": "Light grey zip-up hoodie",
      "desc": "",
      "desc_en": "",
      "ref": "demo_coat_IMG_8625",
      "text": "将视频人物的外套更换为[image1]中的浅灰色拉链连帽卫衣，动作、表情及背景均保持不变。",
      "text_en": "Replace the person's coat with the light grey zip-up hoodie shown in [image1], keeping their other clothing, motion, expression, and background unchanged."
    }
  ]
};
for (const section of refTryonGroup.sections) {
  for (const item of DEMO_WARDROBE_CASES[section.key] || []) {
    if (!section.cases.some((existing) => existing.ref === item.ref)) section.cases.push(item);
  }
}

// Clothing-only images first. Any visible face, hand or body marks a worn reference.
const PERSON_WORN_TOP_REFS = new Set(["tight_IMG_7538", "tight2_IMG_7544", "shirt_1127", "shirt_558", "shirt_601", "shirt_7", "shirt_89b60090aecf026bab132a8eb1eb915b"]);
const topsForDisplay = refTryonGroup.sections.find((section) => section.key === "up");
if (topsForDisplay) {
  topsForDisplay.cases = [
    ...topsForDisplay.cases.filter((item) => !PERSON_WORN_TOP_REFS.has(item.ref)),
    ...topsForDisplay.cases.filter((item) => PERSON_WORN_TOP_REFS.has(item.ref)),
  ];
}

function presetRefImageUrl(ref) {
  return new URL(`ref-image/${encodeURIComponent(ref)}`, window.location.href).toString();
}

async function loadPresetRefImageDataUrl(ref) {
  if (REF_IMAGES[ref]) return REF_IMAGES[ref];
  const response = await fetch(presetRefImageUrl(ref));
  if (!response.ok) throw new Error(`Reference image ${ref} unavailable`);
  const blob = await response.blob();
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Unable to read reference image"));
    reader.readAsDataURL(blob);
  });
  REF_IMAGES[ref] = dataUrl;
  return dataUrl;
}

async function applyCaseSelection(item, group) {
  if (blockGarmentSelection()) return;
  const selectionEpoch = garmentSelectionEpoch;
  resetGarmentCaption();
  const generation = garmentCaptionGeneration;
  const promptEl = document.getElementById("prompt");
  promptEl.value = item.ref ? "" : sceneField(item, "text");
  if (item.ref) {
    const el = document.getElementById("refImage");
    if (el) el.value = "";
    const dataUrl = await loadPresetRefImageDataUrl(item.ref);
    const caption = (await REF_CAPTIONS_READY)[item.ref];
    if (generation !== garmentCaptionGeneration || selectionEpoch !== garmentSelectionEpoch ||
        garmentSelectionLocked()) return;
    if (!captionShortText(caption)) {
      showOutputToast(t("caption_failed"));
      return;
    }
    showGarmentCaption(caption);
    injectedRefImageDataUrl = dataUrl;
    refImagePreviewDataUrl = injectedRefImageDataUrl;
    applyRefImagePreview();
  } else if (!refImageSelected()) {
    injectedRefImageDataUrl = null;
    refImagePreviewDataUrl = null;
  }
  updateSourceFrameVisibility();
  syncRefThumb();
  closeCardsPop();
  updateMetrics();
  suppressPeThisSend = false;
  send();
}

function syncRefThumb() {
  if (!refSlot) return;
  const url = refImagePreviewDataUrl || injectedRefImageDataUrl || null;
  if (url) {
    if (refThumbImg) refThumbImg.src = url;
    refSlot.classList.add("has-thumb");
    refSlot.style.display = "";
  } else {
    if (refThumbImg) refThumbImg.removeAttribute("src");
    refSlot.classList.remove("has-thumb");
    refSlot.style.display = "";
  }
  syncPeAvailability();
}

function refImageActive() {
  return refImageSelected() || !!injectedRefImageDataUrl || !!refImagePreviewDataUrl;
}

function syncPeAvailability() {
  const usePeEl = document.getElementById("usePe");
  const peAvailable = !(SERVER_DEFAULTS && SERVER_DEFAULTS.pe_available === false);
  const locked = refImageActive() || !peAvailable;
  if (usePeEl) {
    usePeEl.disabled = locked;
    if (!peAvailable) usePeEl.checked = false;
  }
  if (peToggleEl) {
    peToggleEl.setAttribute("aria-disabled", locked ? "true" : "false");
  }
}

let activeChipKey = null;
let activeWardrobeSectionKey = null;
function closeCardsPop() {
  // The inline wardrobe stays open when choosing garments or clicking elsewhere.
  if (cardsPop && cardsPop.dataset.inline === "true") return;
  if (cardsPop) { cardsPop.classList.remove("open", "has-tabs"); cardsPop.innerHTML = ""; }
  activeChipKey = null;
  if (sceneChipsEl) {
    for (const c of sceneChipsEl.querySelectorAll(".chip")) c.classList.remove("active");
  }
}
function renderCaseGrid(grid, cases, group) {
  grid.innerHTML = "";
  for (const item of cases) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "prompt-case";
    if (item.ref) btn.dataset.ref = item.ref;
    if (item.ref) {
      btn.classList.add("has-ref");
      const image = document.createElement("img");
      image.className = "pc-thumb";
      image.src = presetRefImageUrl(item.ref);
      image.alt = sceneField(item, "title");
      image.loading = "lazy";
      btn.appendChild(image);
    }
    const copy = document.createElement("span");
    copy.className = "pc-copy";
    const title = document.createElement("span");
    title.className = "pc-title";
    title.textContent = sceneField(item, "title");
    title.title = sceneField(item, "title");
    const desc = document.createElement("span");
    desc.className = "pc-desc";
    desc.textContent = sceneField(item, "desc");
    copy.appendChild(title);
    if (!item.ref) copy.appendChild(desc);
    btn.appendChild(copy);
    btn.addEventListener("click", async () => {
      if (blockGarmentSelection()) return;
      btn.dataset.selecting = "true";
      btn.disabled = true;
      try {
        await applyCaseSelection(item, group);
      } catch (err) {
        console.error("Reference image", err);
        setSendBusy(false, currentLang === "zh" ? "参考图加载失败，请重试" : "Failed to load reference image");
      } finally {
        delete btn.dataset.selecting;
        syncGarmentSelectionControls();
      }
    });
    grid.appendChild(btn);
  }
  syncGarmentSelectionControls();
}
function openCategory(group, chipEl) {
  if (!cardsPop) return;
  if (activeChipKey === group.key && cardsPop.dataset.inline !== "true") { closeCardsPop(); return; }
  activeChipKey = group.key;
  if (sceneChipsEl) {
    for (const c of sceneChipsEl.querySelectorAll(".chip")) c.classList.toggle("active", c === chipEl);
  }
  cardsPop.innerHTML = "";
  cardsPop.classList.toggle("has-tabs", Boolean(group.sections));
  const grid = document.createElement("div");
  grid.className = "pop-grid";
  if (group.sections) {
    const selectedSection = group.sections.find(section => section.key === activeWardrobeSectionKey) || group.sections[0];
    activeWardrobeSectionKey = selectedSection.key;
    const tabs = document.createElement("div");
    tabs.className = "pop-tabs";
    tabs.setAttribute("role", "tablist");
    group.sections.forEach((section, index) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "pop-tab";
      tab.textContent = sceneField(section, "label");
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(section === selectedSection));
      tab.classList.toggle("active", section === selectedSection);
      tab.addEventListener("click", () => {
        activeWardrobeSectionKey = section.key;
        for (const item of tabs.querySelectorAll(".pop-tab")) {
          const active = item === tab;
          item.classList.toggle("active", active);
          item.setAttribute("aria-selected", String(active));
        }
        renderCaseGrid(grid, section.cases, group);
      });
      tabs.appendChild(tab);
    });
    cardsPop.appendChild(tabs);
    renderCaseGrid(grid, selectedSection.cases, group);
  } else {
    renderCaseGrid(grid, group.cases, group);
  }
  cardsPop.appendChild(grid);
  cardsPop.classList.add("open");
}

function renderPromptCases() {
  if (!sceneChipsEl) return;
  const currentGroup = activeChipKey;
  sceneChipsEl.innerHTML = "";
  for (const group of PROMPT_GROUPS) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    const hasRef = group.sections
      ? group.sections.some((section) => section.cases.some((item) => item.ref))
      : group.cases.some((item) => item.ref);
    if (hasRef) chip.classList.add("chip-ref");
    chip.textContent = sceneField(group, "label");
    chip.addEventListener("click", () => openCategory(group, chip));
    chip.dataset.group = group.key;
    sceneChipsEl.appendChild(chip);
  }
  if (cardsPop && cardsPop.dataset.inline === "true") {
    const groupsRow = sceneChipsEl.closest(".wardrobe-groups");
    if (groupsRow) groupsRow.hidden = PROMPT_GROUPS.length <= 1;
    const group = PROMPT_GROUPS.find(group => group.key === currentGroup) || PROMPT_GROUPS[0];
    const chip = Array.from(sceneChipsEl.children).find(chip => chip.dataset.group === group.key);
    if (group) openCategory(group, chip);
  }
}
renderPromptCases();
syncPeAvailability();

function handleVideoFileChange(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  cancelFileIngestUpload();
  stopActiveRun();
  camera.onended = null;
  camera.onloadedmetadata = null;
  startingRun = false;
  sessionGranted = false;
  setSendBusy(false, "");
  clearResultVideo();
  showCameraOverlay(false);
  blankOutputPane();
  showOutputIdle(true);
  releaseCameraStream();
  releaseCameraLease();
  if (videoFileUrl) { try { URL.revokeObjectURL(videoFileUrl); } catch (err) {} }
  videoFile = file;
  videoFileUrl = URL.createObjectURL(file);
  usingVideoFile = true;
  camera.srcObject = null;
  camera.classList.add("no-mirror");
  camera.autoplay = false;
  camera.src = videoFileUrl;
  const fileStatus = document.getElementById("videoFileStatus");
  fileStatus.dataset.filename = file.name;
  fileStatus.textContent = file.name;
  fileStatus.style.display = "";
  updateUploadProgress();
  camera.loop = false;
  camera.muted = true;
  camera.playsInline = true;
  camera.onended = handleVideoEnded;
  camera.onloadedmetadata = applyUploadBucket;
  setSourceSeg("mp4");
  if (cropMaskEl) cropMaskEl.classList.remove("show");
  camera.pause();
  try { camera.currentTime = 0; } catch (err) {}
  updateMetrics();
}

async function handleVideoEnded(isCurrent = () => true) {
  if (!usingVideoFile || !sessionGranted || resultSyncActive || finalizeIsForResult) return;
  if (typeof isCurrent !== "function") isCurrent = () => true;
  const socket = ws, epoch = fileSendEpoch;
  const current = () => isCurrent() && socket === ws && epoch === fileSendEpoch && socket && socket.readyState === WebSocket.OPEN;
  if (!current()) return;
  finalizeIsForResult = true;
  videoPullActive = false;
  syncSourceControls();
  try {
    if (upEncoder && upEncoder.state === "configured") await upEncoder.flush();
    await pngUplinkChain;
    if (!current()) return;
    if (pngUplinkError) throw pngUplinkError;
    updateUploadProgress();
    if (finalizeWatchdog) clearTimeout(finalizeWatchdog);
    finalizeWatchdog = setTimeout(() => {
      if (!current()) return;
      finalizeIsForResult = false;
      setSendBusy(false, currentLang === "zh" ? "等待剩余结果超时，请重试" : "Timed out waiting for remaining frames");
    }, 150000);
    socket.send(JSON.stringify({ type: "finalize_recording" }));
  } catch (error) {
    if (current()) { finalizeIsForResult = false; setSendBusy(false, String(error.message || error)); }
  }
}

function switchToCamera() {
  camera.autoplay = true;
  document.getElementById("videoFileStatus").style.display = "none";
  cancelFileIngestUpload();
  stopActiveRun();
  startingRun = false;
  sessionGranted = false;
  setSendBusy(false, "");
  clearResultVideo();
  blankOutputPane();
  showOutputIdle(true);
  usingVideoFile = false;
  camera.classList.remove("no-mirror");
  if (videoFileUrl) { try { URL.revokeObjectURL(videoFileUrl); } catch (err) {} }
  videoFileUrl = null;
  videoFile = null;
  camera.onended = null;
  camera.onloadedmetadata = null;
  camera.loop = false;
  camera.removeAttribute("src");
  camera.load();
  document.getElementById("videoFile").value = "";
  setSourceSeg("camera");
  applyOrientation(defaultCameraOrientation());
  camera.srcObject = null;
  ensureCameraExclusive().then(() => {
    showCameraOverlay(false);
  }).catch((err) => {
    showCameraOverlay(true);
  });
}

document.getElementById("refImage").addEventListener("change", handleRefImageChange);
function setupReferenceUpload() {
  const button = document.getElementById("uploadReferenceBtn");
  const input = document.getElementById("refImage");
  if (!button || !input) return;
  button.addEventListener("click", () => {
    if (!blockGarmentSelection()) input.click();
  });
  const add = document.getElementById("refAdd");
  if (add) add.addEventListener("click", (event) => {
    if (blockGarmentSelection()) event.preventDefault();
  });
}
setupReferenceUpload();

document.getElementById("garmentCaptionRetry").addEventListener("click", handleRefImageChange);
document.getElementById("videoFile").addEventListener("change", handleVideoFileChange);
function setSourceSeg(src) {
  syncSourceControls(src);
  const segCam = document.getElementById("segCamera");
  const segM = document.getElementById("segMp4");
  if (segCam) segCam.classList.toggle("on", src === "camera");
  if (segM) segM.classList.toggle("on", src === "mp4");
  renderFileFpsDebug();
}
{
  const segCam = document.getElementById("segCamera");
  const segM = document.getElementById("segMp4");
  if (segCam) segCam.addEventListener("click", () => { if (!usingVideoFile) return; switchToCamera(); });
  if (segM) segM.addEventListener("click", () => { document.getElementById("videoFile").click(); });
}
const downloadBubble = document.getElementById("downloadBubble");
let downloadPending = false;
let recordingDownloadReadyUrl = null;
let recordingDownloadEpoch = 0;
let downloadChoiceEpoch = 0;
let recordingDownloadCheck = null;

let recordingRecoveredAfterClose = false;
let cameraRecordingBaseline = Promise.resolve({known: false});
function recordingDownloadUrl(view = "comparison") {
  const url = new URL("download_last", window.location.href);
  url.searchParams.set("view", view);
  return url.toString();
}
async function captureCameraRecordingBaseline() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const url = recordingDownloadUrl();
    const options = {cache: "no-store", signal: controller.signal};
    const response = await fetch(url, {...options, method: "HEAD"});
    if (response.status === 404) return {known: true};
    if (response.status === 202) {
      const pending = await fetch(url, {...options, method: "GET"});
      if (pending.status === 202) {
        const doc = await pending.json();
        if (typeof doc.recording_id === "string" && doc.recording_id) {
          return {known: true, recordingId: doc.recording_id};
        }
      }
      // A previous publish can finish between the HEAD and GET. Do not download
      // the video body merely to discover its identifier.
      if (pending.body && typeof pending.body.cancel === "function") await pending.body.cancel();
      const finished = await fetch(url, {...options, method: "HEAD"});
      const disposition = finished.headers.get("Content-Disposition");
      return finished.ok && disposition ? {known: true, disposition} : {known: false};
    }
    const disposition = response.headers.get("Content-Disposition");
    return response.ok && disposition ? {known: true, disposition} : {known: false};
  } catch (error) {
    return {known: false};
  } finally {
    clearTimeout(timeout);
  }
}

// Local recordings are finalized asynchronously, so a
// download request can answer 202 while a file is still being prepared.

const RECORDING_POLL_INTERVAL_MS = 2000;
function recordingPollDelay() {
  return new Promise(resolve => setTimeout(resolve, RECORDING_POLL_INTERVAL_MS));
}
async function prepareRecordingDownload() {
  if (!downloadBubble || recordingDownloadCheck) return;
  const epoch = recordingDownloadEpoch;
  const recovering = recordingRecoveredAfterClose;
  recordingDownloadReadyUrl = null;
  downloadBubble.disabled = true;
  downloadBubble.setAttribute("aria-busy", "true");
  downloadBubble.textContent = currentLang === "zh" ? "正在准备下载…" : "Preparing download…";
  const controller = new AbortController();
  recordingDownloadCheck = controller;
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const url = recordingDownloadUrl();
    const baseline = recovering ? await cameraRecordingBaseline : null;
    if (epoch !== recordingDownloadEpoch) return;
    if (recovering && !baseline.known) {
      throw new Error(currentLang === "zh" ? "无法确认本轮录制，请刷新页面后重试。" : "Could not identify this recording. Refresh the page and try again.");
    }
    for (;;) {
      const response = await fetch(url, { method: "HEAD", cache: "no-store", signal: controller.signal });
      if (epoch !== recordingDownloadEpoch) return;
      if (response.status === 202 || (recovering && response.status === 404)) {
        downloadBubble.textContent = currentLang === "zh" ? "正在生成并保存结果…" : "Preparing and saving results…";
        await recordingPollDelay();
        continue;
      }
      if (!response.ok) throw new Error(currentLang === "zh"
        ? `下载文件不可用（HTTP ${response.status}），请确认服务已更新且录制完成`
        : `Download unavailable (HTTP ${response.status}); check server update and recording completion`);
      if (recovering) {
        const disposition = response.headers.get("Content-Disposition") || "";
        if (!disposition) throw new Error(currentLang === "zh" ? "无法确认下载结果所属轮次。" : "Could not verify the recording identity.");
        if ((baseline.disposition && disposition === baseline.disposition) ||
            (baseline.recordingId && disposition.includes(baseline.recordingId))) {
          downloadBubble.textContent = currentLang === "zh" ? "正在等待本轮结果…" : "Waiting for this turn's results…";
          await recordingPollDelay();
          continue;
        }
      }
      break;
    }
    if (epoch !== recordingDownloadEpoch) return;
    recordingDownloadReadyUrl = url;
    downloadBubble.textContent = t("download_done");
  } catch (error) {
    if (epoch !== recordingDownloadEpoch) return;
    const message = error.name === "AbortError"
      ? (currentLang === "zh" ? "下载准备超时，请点击重试" : "Download preparation timed out; retry")
      : String(error.message || error);
    downloadBubble.textContent = currentLang === "zh" ? "下载失败 · 点击重试" : "Download failed · Retry";
    downloadBubble.title = message;
    if (!recovering) showOutputToast(message, 7000);
    else setSendBusy(false, message);
    console.error("Recording download", error);
  } finally {
    clearTimeout(timeout);
    if (epoch === recordingDownloadEpoch) {
      recordingDownloadCheck = null;
      downloadBubble.disabled = false;
      downloadBubble.setAttribute("aria-busy", "false");
    }
  }
}
function showCameraDownloadPending({ includeUploadedVideo = false } = {}) {
  if (!downloadBubble || (usingVideoFile && !includeUploadedVideo) || !(SERVER_DEFAULTS && SERVER_DEFAULTS.record_enabled)) return;
  recordingDownloadReadyUrl = null;
  downloadBubble.style.display = "";
  downloadBubble.disabled = true;
  downloadBubble.setAttribute("aria-busy", "true");
  downloadBubble.textContent = currentLang === "zh" ? "正在准备下载…" : "Preparing download…";
  const epoch = recordingDownloadEpoch;
  const generation = usingVideoFile ? filePreview.generation : null;
  requestAnimationFrame(() => {
    if (epoch !== recordingDownloadEpoch) return;
    if (generation === null ? usingVideoFile : (!usingVideoFile || generation !== filePreview.generation)) return;
    downloadBubble.classList.add("show");
  });
  // Poll only after the server publishes this turn's identity. Polling here
  // could enable a previous turn while the current recorder is still closing.
}

function showDownloadBubble(show) {
  if (!downloadBubble) return;
  if (show && usingVideoFile && !canDownloadUploadedVideo()) {
    downloadBubble.disabled = true;
    downloadBubble.classList.remove("show");
    downloadBubble.style.display = "none";
    closeDownloadChoice();
    return;
  }
  if (show && !(SERVER_DEFAULTS && SERVER_DEFAULTS.record_enabled)) return;
  if (show) {
    downloadBubble.style.display = "";
    const generation = usingVideoFile ? filePreview.generation : null;
    requestAnimationFrame(() => {
      if (generation !== null && (!usingVideoFile || generation !== filePreview.generation || !canDownloadUploadedVideo())) return;
      downloadBubble.classList.add("show");
    });
    prepareRecordingDownload();
  } else {
    closeDownloadChoice();
    recordingDownloadEpoch += 1;
    if (recordingDownloadCheck) recordingDownloadCheck.abort();
    recordingDownloadCheck = null;
    recordingDownloadReadyUrl = null;
    downloadBubble.disabled = false;
    downloadBubble.setAttribute("aria-busy", "false");
    downloadBubble.classList.remove("show");
    downloadBubble.style.display = "none";
  }
}
function resetVideoProgress() {
  videoProgressReady = true;

  if (outputWaitOverlay) outputWaitOverlay.classList.remove("file-startup-overlay");
}
function updateUploadProgress() {

  if (!usingVideoFile) return;
  if (fileUploadFraction !== null || videoPullActive || finalizeIsForResult) videoProgressReady = false;
  const progress = StreamFileReader.videoProgressSnapshot({
    ready: videoProgressReady, uploadFraction: fileUploadFraction,
    total: videoPullTotal, accepted: backendAckedFrames, processed: backendOutFrames,
    complete: fileOutputComplete, buffering: Boolean(filePlayback && filePlayback.buffering),
  });

  const phaseText = t("video_progress_" + progress.phase);


  if (videoProgressReady) return;
  const uploading = progress.transferPercent < 100;
  const status = document.getElementById("videoFileStatus");
  const overlayShown = displayedFrames <= 0 && (!fileOutputComplete || outputFrameQueue.length > 0);
  if (status && status.dataset.filename) status.textContent = status.dataset.filename;
  if (outputIdleOverlay) outputIdleOverlay.style.display = "none";
  if (uploading) showOutputStart(false);
  if (outputWaitOverlay) {
    outputWaitOverlay.classList.toggle("file-startup-overlay", overlayShown);
    outputWaitOverlay.style.display = overlayShown ? "" : "none";
  }
  if (outputWaitIco) outputWaitIco.textContent = "✨";
  if (outputWaitHint) {
    const uploadingFile = fileUploadFraction !== null && fileUploadFraction < 1;
    outputWaitHint.textContent = (uploadingFile ? t("video_progress_uploading") : phaseText) + " " +
      (uploading ? progress.transferPercent : progress.processPercent) + "%";
  }
}

function startResultSync() {
  if (!outputResult) return;
  stopResultSync();
  resultSyncActive = true;
  camera.muted = true;
  camera.loop = false;
  outputResult.loop = false;
  const mirror = () => { try { camera.currentTime = outputResult.currentTime; } catch (e) {} };
  const onPlay = () => { camera.play().catch(() => {}); };
  const onPause = () => { try { camera.pause(); } catch (e) {} };
  const onRate = () => { camera.playbackRate = outputResult.playbackRate; };
  const onTimeUpdate = () => {
    if (Math.abs(camera.currentTime - outputResult.currentTime) > 0.15) mirror();
  };
  const onEnded = () => {
    try { camera.currentTime = 0; } catch (e) {}
    try { outputResult.currentTime = 0; } catch (e) {}
    camera.play().catch(() => {});
    outputResult.play().catch(() => {});
  };
  resultSyncHandlers = { onPlay, onPause, onRate, onTimeUpdate, onEnded, mirror };
  outputResult.addEventListener("play", onPlay);
  outputResult.addEventListener("pause", onPause);
  outputResult.addEventListener("ratechange", onRate);
  outputResult.addEventListener("seeking", mirror);
  outputResult.addEventListener("seeked", mirror);
  outputResult.addEventListener("timeupdate", onTimeUpdate);
  outputResult.addEventListener("ended", onEnded);
  try { camera.currentTime = 0; } catch (e) {}
  try { outputResult.currentTime = 0; } catch (e) {}
  camera.play().catch(() => {});
  outputResult.play().catch(() => {});
}
function stopResultSync() {
  resultSyncActive = false;
  if (resultSyncHandlers && outputResult) {
    const h = resultSyncHandlers;
    outputResult.removeEventListener("play", h.onPlay);
    outputResult.removeEventListener("pause", h.onPause);
    outputResult.removeEventListener("ratechange", h.onRate);
    outputResult.removeEventListener("seeking", h.mirror);
    outputResult.removeEventListener("seeked", h.mirror);
    outputResult.removeEventListener("timeupdate", h.onTimeUpdate);
    outputResult.removeEventListener("ended", h.onEnded);
  }
  resultSyncHandlers = null;
  try { if (usingVideoFile) camera.pause(); } catch (e) {}
}
function clearResultVideo() {
  fileResultReady = false; filePlaybackFinished = false; filePlaybackEndSeq = 0;
  fileLastPresentedSeq = 0; filePlaybackError = false; fileResultVideoEnded = false;
  cameraSessionActive = false;
  cameraStopRequested = false;
  videoStopRequested = false;
  syncSourceControls();
  filePreview.reset();
  delete outputCanvas.dataset.mediaTimeMs;
  stopResultSync();
  finalizeIsForResult = false;
  resultEpoch += 1;
  if (typeof showDownloadBubble === "function") showDownloadBubble(false);
  if (outputResult) {
    try { outputResult.pause(); } catch (e) {}
    outputResult.removeAttribute("src");
    outputResult.load();
    outputResult.style.display = "none";
  }
  if (resultBlobUrl) { try { URL.revokeObjectURL(resultBlobUrl); } catch (e) {} resultBlobUrl = null; }
  setOutputMediaAvailable(false);
}
function showResultVideo(url) {
  if (!outputResult) return;
  outputResult.src = url;
  outputResult.style.display = "";
  if (outputWaitOverlay) outputWaitOverlay.style.display = "none";
  if (outputIdleOverlay) outputIdleOverlay.style.display = "none";
  setOutputMediaAvailable(true);
  outputResult.play().catch(() => {});
}
function triggerBrowserDownload(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "stream_edit_output.mp4";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
function fetchAndSaveRecording(kind = "comparison") {
  if (usingVideoFile && !canDownloadUploadedVideo()) return;
  if (kind !== "comparison" && kind !== "assets") return;
  if (!recordingDownloadReadyUrl) {
    showOutputToast(currentLang === "zh" ? "正在准备下载，请稍候…" : "Preparing download; please wait…", 4000);
    prepareRecordingDownload();
    return;
  }
  const url = new URL(recordingDownloadReadyUrl);
  url.searchParams.set("view", kind);
  const filename = kind === "assets" ? "stream_edit_assets.zip" : "stream_edit_comparison.mp4";
  // Keep the native download inside the user gesture, including on mobile.
  triggerBrowserDownload(url.toString(), filename);
  showOutputToast(currentLang === "zh" ? "已开始下载，请查看浏览器下载进度" : "Download started; check your browser progress", 2500);
}
function openDownloadChoice() {
  if (usingVideoFile && !canDownloadUploadedVideo()) return;
  if (!recordingDownloadReadyUrl) { prepareRecordingDownload(); return; }
  const dialog = document.getElementById("downloadChoiceDialog");
  if (dialog && !dialog.open) {
    dialog.showModal();
    refreshDownloadChoices(dialog, ++downloadChoiceEpoch, true);
  }
}
async function refreshDownloadChoices(dialog, token, initialize = false) {
  const epoch = recordingDownloadEpoch;
  const buttons = Array.from(dialog.querySelectorAll("[data-download-kind]"));
  for (const button of buttons) {
    if (initialize) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
    if (!button.dataset.readyLabel) {
      const label = button.querySelector ? button.querySelector(".download-choice-title") : null;
      button.dataset.readyLabel = (label || button).textContent;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
    }
  }
  let waiting = false;
  await Promise.all(buttons.map(async button => {
    const kind = button.dataset.downloadKind;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      let response;
      try { response = await fetch(recordingDownloadUrl(kind), {method: "HEAD", cache: "no-store", signal: controller.signal}); }
      finally { clearTimeout(timeout); }
      if (token !== downloadChoiceEpoch || epoch !== recordingDownloadEpoch || !dialog.open) return;
      button.disabled = !response.ok || response.status === 202;
      const pending = response.status === 202;
      waiting = waiting || pending;
      button.title = pending ? (currentLang === "zh" ? "正在准备，请稍候" : "Still preparing; please wait")
        : response.ok ? "" : (currentLang === "zh" ? "此文件暂不可用" : "This file is unavailable");
      const label = button.querySelector ? button.querySelector(".download-choice-title") : null;
      const readyLabel = label && label.dataset.i18n ? t(label.dataset.i18n) : button.dataset.readyLabel;
      (label || button).textContent = readyLabel + (pending
        ? (currentLang === "zh" ? " · 正在准备…" : " · Preparing…") : "");
      button.setAttribute("aria-busy", String(pending));
    } catch (error) {
      if (token !== downloadChoiceEpoch || epoch !== recordingDownloadEpoch || !dialog.open) return;
      button.title = currentLang === "zh" ? "暂时无法获取，请稍候" : "Could not check this file yet";
      waiting = true;
    }
  }));
  if (waiting && token === downloadChoiceEpoch && epoch === recordingDownloadEpoch && dialog.open) {
    setTimeout(() => {
      if (token === downloadChoiceEpoch && epoch === recordingDownloadEpoch && dialog.open) refreshDownloadChoices(dialog, token);
    }, RECORDING_POLL_INTERVAL_MS);
  }
}
function closeDownloadChoice() {
  downloadChoiceEpoch += 1;
  const dialog = document.getElementById("downloadChoiceDialog");
  if (dialog && dialog.open) dialog.close();
}
function setupDownloadChoice() {
  const dialog = document.getElementById("downloadChoiceDialog");
  if (!dialog) return;
  dialog.querySelectorAll("[data-download-kind]").forEach(button => {
    button.addEventListener("click", () => {
      closeDownloadChoice();
      fetchAndSaveRecording(button.dataset.downloadKind);
    });
  });
  document.getElementById("downloadChoiceCancel").addEventListener("click", closeDownloadChoice);
  dialog.addEventListener("click", event => { if (event.target === dialog) closeDownloadChoice(); });
}
setupDownloadChoice();
async function fetchAndShowResult() {
  const myEpoch = resultEpoch;
  try {
    const resp = await fetch(recordingDownloadUrl("output"), { cache: "no-store" });
    if (myEpoch !== resultEpoch) return;
    if (!resp.ok) {
      let detail = "";
      try { const j = await resp.json(); detail = j.error || ""; } catch (e) {}
      setSendBusy(false, "");
      return;
    }
    const blob = await resp.blob();
    if (myEpoch !== resultEpoch) return;
    if (resultBlobUrl) { try { URL.revokeObjectURL(resultBlobUrl); } catch (e) {} }
    resultBlobUrl = URL.createObjectURL(blob);
    showResultVideo(resultBlobUrl);
    if (usingVideoFile) {
      fileResultReady = true;
      fileResultVideoEnded = false;
      const generation = filePreview.generation;
      outputResult.addEventListener("ended", () => {
        if (!usingVideoFile || generation !== filePreview.generation || myEpoch !== resultEpoch) return;
        fileResultVideoEnded = true;
        syncFileDownloadAvailability();
      }, { once: true });
      startResultSync();
    }
    showDownloadBubble(true);
    showOutputToast(t("toast_done"), 4000);
    setSendBusy(false, "");
  } catch (err) {
  }
}
async function onRecordingFinalized(msg) {
  const socket = ws;
  recordingCompletionSocket = socket;
  try {
    if (cameraStopRequested && !usingVideoFile) {
      await completeCameraRecording(msg);
      return;
    }
    if (usingVideoFile && msg && typeof msg.stream_complete === "boolean") {
      const generation = filePreview.generation, epoch = resultEpoch;

      const stopped = videoStopRequested;
      videoStopRequested = false;
      if (finalizeWatchdog) { clearTimeout(finalizeWatchdog); finalizeWatchdog = null; }
      if (netPingTimer) { clearInterval(netPingTimer); netPingTimer = null; }
      finalizeIsForResult = false;
      downloadPending = false;
      if (outDecoder && outDecoder.state === "configured") { try { await outDecoder.flush(); } catch (error) { console.error(error); } }
      await fileBitmapDecode;
      if (ws !== socket || resultEpoch !== epoch || !usingVideoFile || generation !== filePreview.generation) return;
      fileOutputComplete = true;
      fileResultReady = Boolean(msg.ok);

      updateUploadProgress();
      resetFileFpsDebug();
      ensureOutputPlaybackTimer();
      syncFileDownloadAvailability();
      const summary = stopped
        ? t(msg.stream_complete ? "camera_stopped" : "camera_stopped_partial")
        : (msg.stream_complete ? t("toast_done") : (currentLang === "zh" ? "部分帧未完成，请重试" : "Some frames did not finish; please retry"));
      const status = document.getElementById("videoFileStatus");
      if (status && status.dataset.filename) status.textContent = status.dataset.filename + " · " + summary;
      setSendBusy(false, summary);
      return;
    }
    if (finalizeWatchdog) { clearTimeout(finalizeWatchdog); finalizeWatchdog = null; }
    downloadPending = false;
    if (msg && msg.ok === false) {
      finalizeIsForResult = false;
      stopResultSync();
      if (outputWaitOverlay) outputWaitOverlay.style.display = "none";
      showOutputIdle(true);
      setSendBusy(false, "");
      return;
    }
    finalizeIsForResult = false;
    if (outputWaitOverlay) outputWaitOverlay.style.display = "";
    if (outputWaitIco) outputWaitIco.textContent = "✨";
    if (outputWaitHint) outputWaitHint.textContent = t("toast_finalizing");
    setSendBusy(true, t("toast_finalizing"));
    fetchAndShowResult();
  } finally {
    if (recordingCompletionSocket === socket) recordingCompletionSocket = null;
  }
}
if (downloadBubble) {
  downloadBubble.addEventListener("click", () => {
    openDownloadChoice();
  });
}
if (startCameraBtn) {
  startCameraBtn.addEventListener("click", () => {
    startCameraBtn.disabled = true;
    ensureCameraExclusive().then(() => {
      showCameraOverlay(false);
    }).catch((err) => {
      startCameraBtn.disabled = false;
    });
  });
}
{
  const refClear = document.getElementById("refClear");
  if (refClear) refClear.addEventListener("click", (e) => {
    e.preventDefault();
    if (blockGarmentSelection()) return;
    const el = document.getElementById("refImage");
    if (el) el.value = "";
    injectedRefImageDataUrl = null;
    handleRefImageChange();
  });
}
{
  const lb = document.getElementById("refLightbox");
  const lbImg = document.getElementById("refLightboxImg");
  if (refThumbImg && lb && lbImg) {
    refThumbImg.addEventListener("click", () => {
      const src = refThumbImg.getAttribute("src");
      if (!src) return;
      lbImg.src = src;
      lb.classList.add("show");
    });
    lb.addEventListener("click", () => lb.classList.remove("show"));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") lb.classList.remove("show");
    });
  }
}
document.addEventListener("click", (e) => {
  if (!cardsPop || !cardsPop.classList.contains("open")) return;
  if (cardsPop.contains(e.target)) return;
  if (sceneChipsEl && sceneChipsEl.contains(e.target)) return;
  closeCardsPop();
});
document.getElementById("smoothPlayback").addEventListener("change", () => {
  if (smoothPlaybackEnabled()) ensureOutputPlaybackTimer(true);
  else {
    stopAllOutputPlaybackTimers();
    flushOutputQueueToLatest();
  }
  updateMetrics();
});
for (const id of ["targetQueueDelayMs", "maxQueueDelayMs"]) {
  document.getElementById(id).addEventListener("input", () => {
    playbackBufferFrames = playbackTargetBufferFrames();
    playbackBufferChangedAt = performance.now();
    updateMetrics();
  });
}
document.getElementById("useMaxTemporalIds").addEventListener("change", () => {
  updateMaxTemporalIdsVisibility();
  updateMetrics();
});
for (const id of ["width", "height", "cameraFps", "fps", "quality", "steps", "usePe", "refImage", "smoothPlayback", "targetQueueDelayMs", "maxQueueDelayMs", "kvResetFrames", "useMaxTemporalIds", "maxTemporalIds", "freezeKvOnStatic", "staticDiffThresh", "profileTimings", "dbgGateEnabled"]) {
  document.getElementById(id).addEventListener("input", updateMetrics);
  document.getElementById(id).addEventListener("change", updateMetrics);
}
var upqTierEl = document.getElementById("upqTier");
const qualityLegacyEl = document.getElementById("quality");
function highlightUpqTier(which) {
  for (const b of upqTierEl.querySelectorAll("button")) {
    b.classList.toggle("on", b.getAttribute("data-upq") === String(which));
    b.classList.remove("auto-active");
  }
  if (which === "auto") {
    const cur = upAutoHigh ? "0.6" : "0.4";
    for (const b of upqTierEl.querySelectorAll("button")) {
      if (b.getAttribute("data-upq") === cur) b.classList.add("auto-active");
    }
  }
}
function syncUpQualityUi() {
  highlightUpqTier(upAuto ? "auto" : qualityLegacyEl.value);
}
for (const b of upqTierEl.querySelectorAll("button")) {
  b.addEventListener("click", () => {
    const v = b.getAttribute("data-upq");
    if (v === "auto") {
      upAuto = true;
      upAutoHigh = true;
      upAutoClear = 0;
    } else {
      upAuto = false;
      qualityLegacyEl.value = v;
    }
    highlightUpqTier(v);
    resetUplinkEncoder();
    updateMetrics();
  });
}
const Q_TIERS = [20, 40, 60];
const downQualityUi = document.getElementById("downQualityUi");
const qtierEl = document.getElementById("qtier");
let autoQTier = 2;
let autoQLowStreak = 0;
let autoQHoldTicks = 0;
function sendOutputQuality(v) {
  if (ws && ws.readyState === WebSocket.OPEN && sessionGranted) {
    try { ws.send(JSON.stringify({ type: "set_output_quality", value: v })); } catch (err) {}
  }
}
function setDownQuality(v, opts) {
  const q = Math.max(1, Math.min(100, Math.floor(v)));
  if (downQualityUi) downQualityUi.value = String(q);
  if (opts && opts.live) sendOutputQuality(q);
  updateMetrics();
}
function highlightQTier(which) {
  if (!qtierEl) return;
  for (const b of qtierEl.querySelectorAll("button")) {
    b.classList.toggle("on", b.getAttribute("data-q") === String(which));
    b.classList.remove("auto-active");
  }
  if (which === "auto") {
    const cur = String(Q_TIERS[autoQTier]);
    for (const b of qtierEl.querySelectorAll("button")) {
      if (b.getAttribute("data-q") === cur) b.classList.add("auto-active");
    }
  }
}
if (qtierEl) {
  for (const b of qtierEl.querySelectorAll("button")) {
    b.addEventListener("click", () => {
      const d = b.getAttribute("data-q");
      if (d === "auto") {
        autoQuality = true; autoQTier = 2; autoQLowStreak = 0; autoQHoldTicks = 0;
        highlightQTier("auto");
        setDownQuality(Q_TIERS[autoQTier], { live: true });
      } else {
        autoQuality = false;
        highlightQTier(Number(d));
        setDownQuality(Number(d), { live: true });
      }
    });
  }
}
const fpsTierEl = document.getElementById("fpsTier");
const fpsInputEl = document.getElementById("fps");

if (fpsTierEl) {
  for (const b of fpsTierEl.querySelectorAll("button")) {
    b.addEventListener("click", () => {
      const v = b.getAttribute("data-fps");
      setSamplingFps(v, true);
      updateMetrics();
    });
  }
}

function autoQualityTick() {
  if (!autoQuality) return;
  if (!(ws && ws.readyState === WebSocket.OPEN && sessionGranted)) return;
  const rtt = (downDelayMs !== null && downDelayMs !== undefined) ? downDelayMs : netRttLastMs;
  if (rtt === null || rtt === undefined) return;
  if (autoQHoldTicks > 0) autoQHoldTicks--;
  let target = autoQTier;
  if (rtt > 300) {
    if (autoQHoldTicks === 0) target = Math.max(1, autoQTier - 1);
    autoQLowStreak = 0;
  } else if (rtt < 150) {
    autoQLowStreak++;
    if (autoQLowStreak >= 5 && autoQHoldTicks === 0) { target = Math.min(2, autoQTier + 1); autoQLowStreak = 0; }
  } else {
    autoQLowStreak = 0;
  }
  if (target !== autoQTier) {
    autoQTier = target;
    autoQHoldTicks = 2;
    setDownQuality(Q_TIERS[autoQTier], { live: true });
    highlightQTier("auto");
  }
}
function faceGateDebugEnabled() {
  const el = document.getElementById("dbgGateEnabled");
  return !el || el.checked;
}
function applyServerDefaults() {
  const d = SERVER_DEFAULTS || {};
  setDebugPanelsVisible(fileFpsDebugEnabled);
  const numMap = {
    width: "width", height: "height", steps: "num_inference_steps",
    fps: "fps",
    targetQueueDelayMs: "target_queue_delay_ms", maxQueueDelayMs: "max_queue_delay_ms",
    kvResetFrames: "kv_reset_frames", staticDiffThresh: "static_diff_thresh",
  };
  for (const [id, key] of Object.entries(numMap)) {
    const v = d[key];
    if (v !== null && v !== undefined) document.getElementById(id).value = v;
  }
  if (d.fps !== null && d.fps !== undefined) {
    setSamplingFps(d.fps);
  } else {
    setSamplingFps(document.getElementById("fps").value);
  }
  const boolMap = {
    smoothPlayback: "smooth_playback",
    freezeKvOnStatic: "freeze_kv_on_static",
    usePe: "use_pe",
    dbgGateEnabled: "online_gate",
    profileTimings: "profile_timings",
  };
  for (const [id, key] of Object.entries(boolMap)) {
    const v = d[key];
    if (v !== null && v !== undefined) document.getElementById(id).checked = !!v;
  }
  const maxIds = d.max_temporal_ids;
  if (maxIds !== null && maxIds !== undefined) {
    document.getElementById("useMaxTemporalIds").checked = true;
    document.getElementById("maxTemporalIds").value = maxIds;
  }
  if (d.output_quality !== undefined && d.output_quality !== "auto") {
    autoQuality = false;
    highlightQTier(Number(d.output_quality));
    setDownQuality(Number(d.output_quality), { live: false });
  } else {
    highlightQTier("auto");
    setDownQuality(Q_TIERS[autoQTier], { live: false });
  }
  syncUpQualityUi();
  if (typeof scheduleMediaFrameSync === "function") scheduleMediaFrameSync();
}

window.addEventListener("load", () => {
  applyServerDefaults();
  const langBtn = document.getElementById("langToggle");
  if (langBtn) {
    for (const b of langBtn.querySelectorAll("button")) {
      b.addEventListener("click", () => setLang(b.getAttribute("data-lang")));
    }
  }
  applyLang();
  applyOrientation(defaultCameraOrientation());
  updateMaxTemporalIdsVisibility();
  updateSourceFrameVisibility();
  syncRefThumb();
  showOutputIdle(true);
  updateMetrics();
  ensureCameraExclusive().then(() => {
    showCameraOverlay(false);
  }).catch((err) => {
    showCameraOverlay(true);
  });
});

// WearAct Streaming presentation state; the streaming protocol stays unchanged.
function updateStudioRunStatus(busy, hint) {
  const status = document.getElementById("studioRunStatus");
  if (status) {
    status.textContent = hint || t(busy ? "studio_generating" : "studio_ready");
    status.dataset.state = busy ? "busy" : "ready";
  }
  const label = document.getElementById("studioSendLabel");
  if (label) label.textContent = t(!usingVideoFile && cameraSessionActive && sessionGranted
    ? (cameraStopRequested || finalizeIsForResult ? "camera_stopping" : "camera_stop")
    : busy ? "studio_generating" : "studio_generate");
}
function syncStudioChrome() {
  syncSourceControls();
  updateStudioRunStatus(Boolean(document.getElementById("send")?.disabled));
}
document.addEventListener("DOMContentLoaded", syncStudioChrome);

// Presentation only: allow larger, wrapping controls while keeping the two
// desktop media frames aligned, including file-status and language changes.
(() => {
  const stage = document.querySelector(".stage");
  const heads = Array.from(document.querySelectorAll(".stage .vpanel-head"));
  if (!stage || heads.length !== 2) return;
  let raf = 0;
  function alignHeaders() {
    raf = 0;
    stage.style.removeProperty("--panel-head-height");
    if (window.matchMedia("(max-width:760px)").matches) return;
    const height = Math.ceil(Math.max(...heads.map(head => head.getBoundingClientRect().height)));
    if (height > 0) stage.style.setProperty("--panel-head-height", height + "px");
  }
  function schedule() {
    if (!raf) raf = requestAnimationFrame(alignHeaders);
  }
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(schedule);
    document.querySelectorAll(".source-heading, .src-controls").forEach(element => observer.observe(element));
  }
  window.addEventListener("resize", schedule);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  schedule();
})();

async function recoverCameraRecordingAfterClose(socket) {
 if (ws !== socket) return;
 if (timer) clearInterval(timer); timer = null;
 if (netPingTimer) clearInterval(netPingTimer); netPingTimer = null;
 stopRecordDrain(); startingRun = false; sessionGranted = false; cameraSessionActive = false; cameraStopRequested = false;
 ws = null; recordingRecoveredAfterClose = true;
 setSendBusy(false, t("busy_disconnected")); showOutputIdle(false); showDownloadBubble(true);
}
