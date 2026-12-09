<div align="center">

# WearAct-480p — 逐块因果流式推理说明

[**English**](README.md) | **简体中文** | [**返回仓库首页**](../README_zh.md)

</div>

`inference/` 提供 **WearAct-480p** 独立的逐 Chunk 因果流式虚拟试衣管线（[`pipeline_wan.py`](pipeline_wan.py)）与单视频命令行脚本（[`main.py`](main.py)），在底层因果 `TokenCat` 模型封装、动态参考帧 RoPE 时间偏置与因果 3D VAE 缓存逻辑上与实时 Web Demo 完全对齐。

---

## 1. 流式推理流程

给定输入视频流与参考服装图像，`WanVideoEditPipeline` 严格按因果顺序逐块处理，不依赖未来帧信息：

1. **自适应 480p 画幅分桶与预处理**：根据源视频宽高比自动匹配最近的 `480p` 分桶（`(480, 832)`、`(544, 736)`、`(640, 640)`、`(736, 544)` 或 `(832, 480)`），对源视频执行等比缩放居中裁剪，对参考服装图执行等比白底填充。
2. **增量因果 3D VAE 编码**：首个 **Chunk 0** 编码 `5` 帧像素（对应 `2` 个潜空间帧）并初始化编码器时序缓存；后续每个 Chunk 增量编码 **`8` 帧像素**（同样对应 `2` 个潜空间帧）。
3. **滑动 `Sink + Recent` 因果去噪**：Chunk 0 执行 `4` 步去噪锚定服装纹理与人物身份，后续所有 Chunk 仅需 **`2` 步因果去噪**。注意力 KV 缓存始终保留参考图 Token $r$、首块生成 Token $z_1$（Sink）与最近窗口块，长视频推理显存恒定不增长。
4. **即时因果 3D VAE 解码输出**：每个潜空间块去噪完成后立即送入带持久化缓存的因果 3D VAE 解码器，实时 `yield` 当前块的 RGB 像素帧（`StreamingChunkOutput`）。

---

## 2. 命令行用法

在仓库根目录下运行（权重下载详见 [`../README_zh.md#quickstart`](../README_zh.md#quickstart)）：

```bash
# 运行内置 15s 舞蹈示例 dance_01，并同步保存三联并排对比视频
python inference/main.py \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --input-video ./assets/examples/dance_01/input.mp4 \
  --reference-image ./assets/examples/dance_01/reference.png \
  --prompt "$(cat ./assets/examples/dance_01/prompt_zh.txt)" \
  --output-video ./outputs/dance_01.mp4 \
  --save-compare-video ./outputs/dance_01_compare.mp4
```

### 核心参数说明

| 参数 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `--model-path` | *必填* | `Wan2.2-TI2V-5B` 基座目录（含 `config.json`、`Wan2.2_VAE.pth`、T5 权重与分词器）。 |
| `--checkpoint` | *必填* | `WearAct-480p` 模型目录或 `WearAct-480p/model.safetensors` 权重路径。 |
| `--input-video` | *必填* | 输入源视频路径（MP4 / MOV）。 |
| `--reference-image` | *必填* | 目标服装参考图路径（`PNG` / `JPG` / `WEBP`）。 |
| `--prompt` | *必填* | 换装指令文本（支持中文或英文，通过 `[image1]` 指代参考图）。 |
| `--output-video` | *必填* | 生成的试衣视频输出路径。 |
| `--save-compare-video` | `None` | 可选：保存 `源视频 | 参考图 | WearAct 输出` 三联对比 MP4。 |
| `--stream-chunks-dir` | `None` | 可选：按解码顺序逐块单独保存每个 Chunk 的 MP4（`chunk_000_*.mp4` 等）。 |
| `--save-stream-showcase` | `None` | 可选：保存带逐块进度条 HUD 的三联流式解码演示视频。 |
| `--height`, `--width` | 自动分桶 | 显式指定输出分辨率（需为 `16` 的倍数）。 |
| `--max-frames` | `None` | 仅截取前 $N$ 帧用于快速冒烟验证。 |
| `--seed` | `42` | 固定随机种子（`noise_gen` 与 `step_gen` 独立可控）。 |

---

## 3. Python 流式与离线调用接口

```python
from PIL import Image
from inference.pipeline_wan import WanVideoEditPipeline

pipe = WanVideoEditPipeline.from_pretrained(
    "./weights/Wan2.2-TI2V-5B",
    checkpoint="./weights/WearAct-480p/model.safetensors",
).to("cuda:0")

# 1) 逐块流式生成器接口（推荐：每个 Chunk 解码后立即返回）
for chunk in pipe.stream(
    prompt="将视频中人物的上衣替换为[image1]中的粉白粗花呢外套，保持其余不变。",
    video=video_rgb_uint8,                         # np.ndarray [T, H, W, 3]
    reference_image=Image.open("ref.png").convert("RGB"),
    seed=42,
):
    # chunk.frames: np.ndarray [N_chunk, H, W, 3]，取值范围 [0, 1]
    print(f"已完成第 {chunk.chunk_index + 1}/{chunk.total_chunks} 块: 帧 {chunk.frame_start}..{chunk.frame_end - 1}")

# 2) 完整视频一次性调用接口
result = pipe(prompt, video_rgb_uint8, Image.open("ref.png").convert("RGB"), seed=42)
frames_float = result.frames  # [T_out, H, W, 3]
```
