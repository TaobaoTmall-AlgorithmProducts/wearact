<div align="center">

# WearAct Streaming — 实时 480p 交互试衣工作台

[**English**](README.md) | **简体中文** | [**返回仓库首页**](../README_zh.md)

</div>

`demo/` 提供低延迟交互式 **`WearAct Streaming`** 实时虚拟试衣网页应用，支持 **本地摄像头自拍实时试穿**、**上传 MP4 视频流**、**随时上传自定义服饰参考图** 以及 **内置 88 款分类衣橱**，界面原生支持 `中文` / `EN` 双语一键切换。

<div align="center">
  <img src="../assets/posters/web_demo_ui_zh.jpg" width="98%" alt="WearAct Streaming 中文网页工作台界面">
</div>

---

## 1. 工作台界面导览

服务启动后访问 `http://localhost:7997`，工作台由四大直观模块组成：
1. **`01 原始画面`**：支持在 **摄像头实时自拍采集**（可选 `竖屏` / `横屏` / `原始尺寸` 及采样 FPS）与 **上传本地视频** 之间自由切换。
2. **`02 换装结果`**：实时渲染 `WearAct-480p` 逐块因果流式换装画面（每块 `2` 步因果去噪 + `window_chunk_sink` 滑动 KV 缓存 + 持久化因果 3D VAE 解码），支持全屏对比模式及录制完成后一键导出拼接对比 MP4 或独立素材包。
3. **`03 服饰与指令`**：随时上传任意服饰平铺图/模特图或微调换装描述（通过 `[image1]` 指代参考图），切换服装时自动刷新流式状态开启新造型。
4. **`04 衣橱`**：内置涵盖 `上装`、`外套`、`裤子`、`裙子`、`连衣裙` 五大品类的 **88 款精选服饰模板**，点击即自动填入对应中英文试衣指令。

---

## 2. 启动命令

在仓库根目录下直接运行（权重目录结构参见 [`../README_zh.md#quickstart`](../README_zh.md#quickstart)）：

### 方式 A — 5 卡序列并行全速模式（论文标准部署，推荐）

与技术报告一致的 **5 卡部署架构（`4` 卡 Ulysses 序列并行推理 DiT + `1` 卡独立异步执行因果 VAE 编码）**，`480p` 下端到端流式吞吐可达 **`35.2 FPS`**：

```bash
bash demo/run.sh --multi-gpu --gpus 0,1,2,3,4 --sp-size 4 --weights-dir ./weights
```

### 方式 B — 单卡 480p 轻量体验模式

在单张 GPU（`cuda:0`）单进程内完成因果 VAE 编解码与两步因果 DiT 推理：

```bash
bash demo/run.sh --single-gpu --gpus 0 --weights-dir ./weights
# 或使用精简快捷脚本：
WAN_DEMO_GPU=0 WAN_DEMO_PORT=7997 bash demo/demo.sh single
```

---

## 3. 远程访问与可选配置

- **SSH 本地端口转发（开启摄像头必看）**：浏览器安全策略要求仅在 `http://localhost` 或 `https://` 域名下开放摄像头权限。若后端运行在远端 GPU 服务器，请在本地电脑执行 SSH 隧道转发：
  ```bash
  ssh -N -L 7997:127.0.0.1:7997 user@your-gpu-server
  ```
  随后在本地 Chrome / Edge 打开 `http://localhost:7997` 即可正常调用本地摄像头自拍试衣。
- **可选在线人脸/人体在场检测**：若在 `./weights/detectors/` 下放入 `face_detection_yunet_2023mar.onnx` 与 `yolov8n.onnx`，系统会在画面无人时自动暂停编辑；未放置时自动平滑放行，不影响正常试衣。
- **可选自定义服装自动描述**：未配置 `OPENAI_API_KEY` 时默认离线运行（内置 88 款衣橱自带离线双语描述）；如需对用户新上传的参考图自动生成描述，配置兼容 OpenAI 接口的 `OPENAI_API_KEY` 与 `OPENAI_BASE_URL` 即可启用。
