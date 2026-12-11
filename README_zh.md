# WearAct：实时流式、高保真且支持人衣交互的视频虚拟试衣框架
<div align="center">

<p>
  <a href="https://wearact-streaming-demo.alibaba-inc.com/"><img src="assets/badges/demo_720p.svg" height="22" alt="Try It: 720p Live"></a>&nbsp;
  <a href="https://taobaotmall-algorithmproducts.github.io/wearact/"><img src="assets/badges/homepage.svg" height="22" alt="Project: Homepage"></a>&nbsp;
  <a href="https://arxiv.org/abs/2612.13700"><img src="assets/badges/arxiv.svg" height="22" alt="arXiv: 2612.13700"></a>
  <br>
  <a href="https://huggingface.co/TaobaoTmall-AlgorithmProducts/WearAct-480p"><img src="assets/badges/hf_model.svg" height="22" alt="Model: Hugging Face"></a>&nbsp;
  <a href="https://huggingface.co/datasets/TaobaoTmall-AlgorithmProducts/WearAct-Bench"><img src="assets/badges/hf_bench.svg" height="22" alt="Benchmark: Hugging Face"></a>&nbsp;
  <a href="https://modelscope.cn/models/TaoTianGroup/WearAct-480p"><img src="assets/badges/ms_model.svg" height="22" alt="Model: ModelScope"></a>&nbsp;
  <a href="https://modelscope.cn/datasets/TaoTianGroup/WearAct-Bench"><img src="assets/badges/ms_bench.svg" height="22" alt="Benchmark: ModelScope"></a>
</p>

<p>
  <a href="README.md"><b>English</b></a> &nbsp;|&nbsp; <b>简体中文</b>
</p>

<p>
  <a href="#resources">开源资源</a> &bull;
  <a href="#news">最新动态</a> &bull;
  <a href="#highlights">核心亮点</a> &bull;
  <a href="#showcase">精选演示</a> &bull;
  <a href="#quickstart">快速开始</a> &bull;
  <a href="#benchmark">WearAct-Bench</a> &bull;
  <a href="#method">方法概览</a> &bull;
  <a href="#citation">引用</a>
</p>


https://github.com/user-attachments/assets/1dd10027-d54e-4975-b640-fe2c795cf4f3

<p>
  <sub>
    <b>🎬 首页演示视频（1080p 高清原画，含配乐）：</b> 点击画面中心按钮即可原页播放 &nbsp;|&nbsp;
    <a href="https://cloud.video.taobao.com/vod/-hHpvEMEHK2lcnuMxdTsPWjrZeTOkGTUsZbQ9E99pTo.mp4"><b>▶ 观看 7 分钟完整技术导览视频 (7:00)</b></a> &nbsp;&bull;&nbsp;
    <a href="https://taobaotmall-algorithmproducts.github.io/wearact/"><b>🌐 访问项目主页查看更多交互案例</b></a>
  </sub>
</p>

</div>

---

<h2 id="resources">🚀 开源与开放资源</h2>

> *说明：**在线交互体验 Demo 为 `720p` 高清版本**，本仓库开源的模型权重为 **`WearAct-480p`**。*

| 资源 | 链接 | 说明 |
| :--- | :--- | :--- |
| **▶ Try It (720p Live)** | [`wearact-streaming-demo.alibaba-inc.com`](https://wearact-streaming-demo.alibaba-inc.com/) | 点击即用的 **720p 高清**实时摄像头流式虚拟试衣在线交互体验。 |
| **🌐 Project Homepage** | [`taobaotmall-algorithmproducts.github.io/wearact`](https://taobaotmall-algorithmproducts.github.io/wearact/) | 官方项目主页，提供 100+ 完整交互演示案例与基线方法同步对比。 |
| **📄 Paper (arXiv)** | [`arXiv:2612.13700`](https://arxiv.org/abs/2612.13700) | WearAct 技术报告（详解流式架构、WearAlign 与事件引导流式强化学习）。 |
| **🤗 Model (Hugging Face)** | [`TaobaoTmall-AlgorithmProducts/WearAct-480p`](https://huggingface.co/TaobaoTmall-AlgorithmProducts/WearAct-480p) | `WearAct-480p` 开源流式模型权重的国际下载仓库。 |
| **🤗 Benchmark (Hugging Face)** | [`TaobaoTmall-AlgorithmProducts/WearAct-Bench`](https://huggingface.co/datasets/TaobaoTmall-AlgorithmProducts/WearAct-Bench) | `WearAct-Bench` 评测数据集与中英文任务清单的国际下载仓库。 |
| **📦 Model (ModelScope)** | [`TaoTianGroup/WearAct-480p`](https://modelscope.cn/models/TaoTianGroup/WearAct-480p) | 面向国内用户的 `WearAct-480p` 魔搭社区高速权重镜像。 |
| **📦 Benchmark (ModelScope)** | [`TaoTianGroup/WearAct-Bench`](https://modelscope.cn/datasets/TaoTianGroup/WearAct-Bench) | 面向国内用户的 `WearAct-Bench` 魔搭社区评测数据集镜像。 |

---

<h2 id="news">🔥 最新动态</h2>

- **2026.12.11** — 修复了 `WanDiffusionWrapper` 初始化时未正确合并因果窗口与 `tokencat_y_timestep_zero` 配置的 Bug（[#3](https://github.com/TaobaoTmall-AlgorithmProducts/wearact/pull/3)）；**此前 clone 仓库并遇到推理报错或生成质量下降（偏色/人脸漂移）的同学，请 `git pull` 更新至最新代码**。
- **2026.12.09** — 正式开源 **`WearAct-480p`** 流式模型权重、单一统一环境的推理 / 批推打分 / 实时 Web 工作台代码以及 **`WearAct-Bench`** 评测基准（同步支持 Hugging Face 与 ModelScope），并上线 **720p 高清在线交互体验 Demo**。
- **2026.12.09** — 发布 [**WearAct 技术报告（`arXiv:2612.13700`）**](https://arxiv.org/abs/2612.13700) 与 [**官方项目主页**](https://taobaotmall-algorithmproducts.github.io/wearact/)，提出免动作提示词的人衣物理交互建模、**WearAlign** 图文视频首帧对齐以及 **事件引导流式强化学习（Event-Guided Streaming RL）**。

---

<h2 id="highlights">✨ 项目简介与核心亮点</h2>

**WearAct** 是基于 `Wan2.2-5B` 构建的实时因果流式视频虚拟试衣框架，无需动作提示词即可响应拉帽、敞衣、插兜等**真实人衣物理交互**，并保持分钟级长视频流零漂移：

- **⚡ 实时流式生成（`35.2 FPS` @ 480p）**：每块仅需 `2` 步因果去噪，端到端延迟 **537 ms**，依托滑动 KV / 因果 VAE 缓存保持恒定显存（5 卡部署）。
- **🤲 免提示词人衣交互**：根据目标服装结构自动**执行**合理交互（如戴上虚拟连帽），并自然**拒绝**无对应结构的虚假形变（如圆领 T 恤保持平整）。
- **👗 高保真质感与分钟级稳定**：精准还原蕾丝、粗花呢与多层礼裙等复杂廓形，在数分钟连续视频流中保持零色彩漂移与零身份退化。
- **🏆 全面领先的评测表现**：在 **WearAct-Bench** 取得 **90.02** 总分（超越最强商业流式系统 Decart Lucy VTON3.6 的 `84.84`），**ViViD** 最低 VFID（`8.41`），人类偏好净胜率达 **50.0%–71.5%**。

<div align="center">
  <img src="assets/figures/teaser.jpg" width="96%" alt="WearAct 论文首页概览图">
  <br><sub><b>免提示词人衣交互与多分钟流式稳定性：</b> 虚拟外套开合、虚拟连帽拉起，以及 3 分钟连续舞蹈零漂移流式试衣。</sub>
</div>

---

<h2 id="showcase">🎬 精选视频演示</h2>

### 1. 单流百变高定衣橱（*Try on Anything in Your Closet*）

在同一段连续高动态舞蹈中无缝切换丝绒连帽斗篷礼裙、哥特束腰裙、墨绿羽毛大摆礼服、酒红缎面鱼尾裙与液态金属连体衣等 12 款高定造型，精准保持舞者身份、动作节拍与舞台光影。

<div align="center">

https://github.com/user-attachments/assets/b36ecf64-96fa-4e45-be4f-c164788f15ca

<p><sub><b>高动态舞蹈多款换装合集（0:19，1080p 高清）</b> &nbsp;&bull;&nbsp; 单条连续舞蹈流演绎 12 套高定礼服与舞台造型</sub></p>
</div>

### 2. 真实摄像头用户实测（*Step into Character*）

真实用户在室内外自然逆光、手持镜头、双人同框及大幅度肢体动作下的实时流式试衣实录（同步展示 `SOURCE` 原视频、`GARMENT` 参考图与 `WearAct` 实时输出）。

<div align="center">

https://github.com/user-attachments/assets/46ac2796-c818-400b-bf23-05f3b84b432d

<p><sub><b>真实用户实时摄像头试衣合集（1:23，1080p 高清含配乐）</b></sub></p>
</div>

### 3. 核心能力精选概览

<table width="100%">
<tr>
<th width="50%">⚔️ 超高复杂度服饰精细还原</th>
<th width="50%">🤲 免提示词人衣交互（执行与拒绝）</th>
</tr>
<tr>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/21281206-eedf-443b-aa85-af19028cf439

<sub>精准还原中世纪金属板甲肩甲、刺客风多层交叉皮带搭扣、维多利亚哥特大摆礼裙及洛丽塔连帽斗篷。</sub>
</td>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/075dfa7e-6920-4b72-a6af-ca0af7d39935

<sub>准确<b>执行</b>虚拟毛领拉帽与插兜交互，同时在无帽/无兜 T 恤上自然<b>拒绝</b>不支持的动作形变。</sub>
</td>
</tr>
<tr>
<th width="50%">💃 高动态街舞旋转与实时切衣</th>
<th width="50%">⏱️ 分钟级连续流式一致性</th>
</tr>
<tr>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/c7cd6c9c-0431-4912-b99e-ce6d36e9d3d2

<sub>30 FPS 高速街舞旋转下精准生成多层弗拉门戈红裙摆动、地面倒影及舞蹈中段实时平滑换装。</sub>
</td>
<td width="50%" valign="top" align="center">

https://github.com/user-attachments/assets/85ad050b-f588-47f9-aca0-0a6f1df80e51

<sub>60 秒连续舞蹈流前段（<code>00:04</code>）与末段最后 5 秒（<code>00:53</code>）同屏对比，黑色镂空蕾丝长裙与香槟花苞裙零漂移。</sub>
</td>
</tr>
</table>

> 🌐 **查看更多案例与基线对比：** 更多百余组完整交互试衣案例及与商业流式系统的同屏对比，请访问 [**WearAct 官方项目主页**](https://taobaotmall-algorithmproducts.github.io/wearact/)。

---

<h2 id="quickstart">🚀 快速开始</h2>

本仓库已将 **单视频流式推理（`inference/`）**、**WearAct-Bench 分布式批推与打分（`benchmark/`）** 以及 **实时交互网页工作台（`demo/`）** 聚合至**同一个统一 Python 环境**，一次安装即可运行全部模块。

### 1. 环境安装

```bash
git clone https://github.com/TaobaoTmall-AlgorithmProducts/WearAct.git
cd WearAct

conda create -n wearact python=3.11 -y
conda activate wearact

# 安装与本机 CUDA 匹配的 PyTorch（推荐 2.6+）
pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124

# 一键安装统一依赖
pip install -r requirements.txt
```

> **可选加速**：安装 [`flash-attn`](https://github.com/Dao-AILab/flash-attention) 可进一步加速因果注意力计算（未安装时 `inference/` 与 `demo/` 均会自动平滑回退至 PyTorch 原生 SDPA）。运行 Benchmark 自动打分需确保系统 `PATH` 中包含 `ffmpeg`。

---

### 2. 下载模型权重与 WearAct-Bench（ModelScope / Hugging Face）

#### 方式 A — 国内用户推荐（ModelScope 魔搭社区高速镜像）

```bash
pip install modelscope

# 1) 下载 Wan2.2-TI2V-5B 基础组件与 WearAct-480p 模型权重 -> ./weights/
python scripts/download_weights.py \
  --hub modelscope \
  --base-repo Wan-AI/Wan2.2-TI2V-5B \
  --model-repo TaoTianGroup/WearAct-480p \
  --output ./weights

# 2) 下载 WearAct-Bench 评测数据集 -> ./wearact-bench/
python benchmark/download_dataset.py \
  --hub modelscope \
  --repo-id TaoTianGroup/WearAct-Bench \
  --output ./wearact-bench
```

#### 方式 B — 海外用户（Hugging Face）

```bash
# 1) 从 Hugging Face 下载基础组件与 WearAct-480p 权重 -> ./weights/
python scripts/download_weights.py \
  --hub hf \
  --base-repo Wan-AI/Wan2.2-TI2V-5B \
  --model-repo TaobaoTmall-AlgorithmProducts/WearAct-480p \
  --output ./weights

# 2) 从 Hugging Face 下载 WearAct-Bench 评测数据集 -> ./wearact-bench/
python benchmark/download_dataset.py \
  --hub hf \
  --repo-id TaobaoTmall-AlgorithmProducts/WearAct-Bench \
  --output ./wearact-bench
```

<details>
<summary><b>展开查看下载完成后的本地目录结构</b></summary>

```text
WearAct/
├── weights/
│   ├── Wan2.2-TI2V-5B/
│   │   ├── config.json
│   │   ├── Wan2.2_VAE.pth
│   │   ├── models_t5_umt5-xxl-enc-bf16.pth
│   │   └── google/umt5-xxl/
│   └── WearAct-480p/
│       ├── config.json
│       └── model.safetensors
└── wearact-bench/
    ├── tasks.jsonl        # 中文换装指令清单
    ├── tasks.en.jsonl     # 英文换装指令清单
    └── media/{short_diversity,long_video,interaction}/...
```
</details>

---

### 3. 单视频流式推理（`inference/`）

仓库在 [`assets/examples/`](assets/examples) 下内置了两条可直接运行的 **15 秒竖屏舞蹈测试视频**（`dance_01` 与 `dance_02`，`22 fps`，无水印）及配套参考服装图与中英文提示词：

<div align="center">
  <img src="assets/posters/quick_examples_preview.jpg" width="98%" alt="内置 15 秒舞蹈推理示例预览">
</div>

```bash
# 示例 01：15 秒练习室舞蹈视频 + 粉白粗花呢圆领外套
python inference/main.py \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --input-video ./assets/examples/dance_01/input.mp4 \
  --reference-image ./assets/examples/dance_01/reference.png \
  --prompt "$(cat ./assets/examples/dance_01/prompt_zh.txt)" \
  --output-video ./outputs/dance_01.mp4 \
  --save-compare-video ./outputs/dance_01_compare.mp4

# 示例 02：15 秒舞台舞蹈视频 + 藏青色荷叶边 V 领针织开衫
python inference/main.py \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --input-video ./assets/examples/dance_02/input.mp4 \
  --reference-image ./assets/examples/dance_02/reference.png \
  --prompt "$(cat ./assets/examples/dance_02/prompt_zh.txt)" \
  --output-video ./outputs/dance_02.mp4 \
  --save-compare-video ./outputs/dance_02_compare.mp4
```

也可以在 Python 中直接调用 `.stream()` 生成器，在每个流式块（Chunk）完成因果 VAE 解码的瞬间实时获取 RGB 帧：

```python
from PIL import Image
from inference.pipeline_wan import WanVideoEditPipeline

pipe = WanVideoEditPipeline.from_pretrained(
    "./weights/Wan2.2-TI2V-5B",
    checkpoint="./weights/WearAct-480p/model.safetensors",
).to("cuda:0")

for chunk in pipe.stream(prompt, video_rgb_np, Image.open(ref_path).convert("RGB"), seed=42):
    # chunk.frames -> float32 RGB [N_chunk, H, W, 3]，范围 [0, 1]，逐块实时返回
    handle_live_frames(chunk.chunk_index, chunk.frames)
```

> 更多流式落盘参数（`--stream-chunks-dir`、`--save-stream-showcase`、自适应画幅桶说明）详见 [`inference/README_zh.md`](inference/README_zh.md)。

---

### 4. WearAct-Bench 批量推理与自动评测（`benchmark/`）

```bash
# 1) 多卡分布式流式批推（支持断点续跑，自动汇总生成 model_outputs.jsonl）
torchrun --nproc_per_node=8 benchmark/infer_bench.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --output-dir ./runs/wearact_480p \
  --save-compare

# 2) 多模态裁判自动打分（常规+长视频抽帧质量裁判 & 8fps 人衣交互视频裁判）
export GEMINI_API_KEY="YOUR_API_KEY"
python benchmark/evaluate.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --outputs-jsonl ./runs/wearact_480p/model_outputs.jsonl \
  --output ./runs/wearact_480p/scores \
  --model gemini-3-flash-preview \
  --execute
```

> 单卡/多卡封装脚本 `benchmark/run_bench.sh`、英文测试集 `tasks.en.jsonl` 与详细评分细则请参阅 [`benchmark/README_zh.md`](benchmark/README_zh.md) 与 [`benchmark/evaluation/README_zh.md`](benchmark/evaluation/README_zh.md)。

---

### 5. 启动实时交互网页 Demo（`demo/`）

一键拉起本地 **`WearAct Streaming`** 实时虚拟试衣工作台，支持 **本地摄像头自拍实时试衣**、**本地 MP4 上传流式试穿**、**实时更换目标服装** 与 **内置 88 款精选衣橱**：

```bash
# 5 卡全速部署模式（4 卡 DiT 序列并行 + 1 卡独立 VAE 编码，可达 35.2 FPS @ 480p）
bash demo/run.sh --multi-gpu --gpus 0,1,2,3,4 --sp-size 4 --weights-dir ./weights

# 单卡 480p 轻量体验模式（单卡同时运行 VAE 与两步因果 DiT，默认端口 7997）
bash demo/run.sh --single-gpu --gpus 0 --weights-dir ./weights
```

若服务运行在远程 GPU 服务器上，在本地笔记本建立 SSH 端口转发（`ssh -N -L 7997:127.0.0.1:7997 user@remote-host`）后，用 Chrome / Edge 打开 `http://localhost:7997` 即可看到如下工作台界面并直接开启本地摄像头自拍试衣：

<div align="center">
  <img src="assets/posters/web_demo_ui_zh.jpg" width="98%" alt="WearAct Streaming 网页 Demo 真实界面展示">
  <br><sub><b>WearAct Streaming 网页工作台真实自拍试衣界面：</b> <code>01 原始画面</code>（摄像头自拍 / 上传视频） &bull; <code>02 换装结果</code>（2 步因果流式实时生成） &bull; <code>03 服饰与指令</code> &bull; <code>04 内置 88 款分类衣橱</code>（右上角支持中文/EN 一键切换）。</sub>
</div>

> 多卡序列并行拓扑、摄像头浏览器安全域转发及可选人体/人脸在场检测说明详见 [`demo/README_zh.md`](demo/README_zh.md)。

---

<h2 id="benchmark">📊 WearAct-Bench 评测基准与定量结果</h2>

现有视频试衣数据集普遍局限于被动展示的短视频片段。**WearAct-Bench** 从三个互补维度系统评估流式交互视频试衣能力：
- **常规试衣（General Try-On）**：覆盖上装、外套、裤装、半裙、连衣裙五大品类，均衡控制 15 项视频属性与 11 项服装属性，从服装还原度、非编辑区保持度与视觉质量三项指标打分（满分 `/30`）。
- **超长时序试衣（Long-Horizon Try-On）**：在长视频流的 **最后 5 秒** 抽帧评测，精准度量流式自回归累积漂移（满分 `/30`）。
- **人衣物理交互（Garment Interaction）**：精细标注需要产生物理形变的 **执行事件（Execution）** 与需要抑制虚假形变的 **拒绝事件（Rejection）**，以 `8 fps` 视频流输入评估动作合理性、服装响应准确度与试衣质量（满分 `/5`）。

<div align="center">
  <img src="assets/figures/benchmark.png" width="96%" alt="WearAct-Bench 数据集构成与属性分布">
</div>

### WearAct-Bench 主实验定量对比

| 方法 | 推理模式 | 常规试衣总分 $\uparrow$ (`/30`) | 长时序总分 $\uparrow$ (`/30`) | 交互响应分 $\uparrow$ (`/5`) | 交互总分 $\uparrow$ (`/5`) | **综合总分** $\uparrow$ (`/100`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| MiniMax H3 *(50步, Qwen PE)* | 离线双向 | 28.27 | — | 2.73 | 3.98 | — |
| JoyAI-Video-Edit | 开源流式 | 21.90 | 19.49 | 2.42 | 3.73 | 70.86 |
| Vidu S2-Editing | 商业 API | 25.05 | 24.06 | 1.61 | 3.28 | 76.44 |
| XMax-X2.1 | 商业 API | 23.18 | 24.64 | 2.56 | 3.57 | 76.95 |
| Decart Lucy VTON3.6 | 商业 API | 26.84 | 25.49 | 2.85 | 4.00 | 84.84 |
| **WearAct-720p (Ours)** | **两步因果流式** | **28.39** | **27.61** | **3.09** | **4.17** | **90.02** |

<div align="center">
  <img src="assets/figures/human_preference.png" width="92%" alt="21 人双盲人类偏好评测 GSB 结果">
  <br><sub><b>21 人双盲人类偏好评测（GSB）：</b> 与所有开源及商业流式基线相比，WearAct 在 <b>50.0%–71.5%</b> 的对比样本中胜出（基线最高胜率不超过 23.7%）。</sub>
</div>

---

<h2 id="method">🧠 方法架构概览</h2>

<div align="center">
  <img src="assets/figures/framework.png" width="98%" alt="WearAct 训练与流式蒸馏整体框架">
</div>

1. **富含交互的三元组数据构建**：从真实人衣交互视频出发，利用图像编辑模型抹除首帧被操作服装结构并修正手部姿态，再由微调后的双向视频编辑模型传播至全片，同时构造 **执行对** $(v_{\mathrm{edit}}, g_{\mathrm{real}}) \to v_{\mathrm{real}}$ 与 **拒绝对** $(v_{\mathrm{real}}, g_{\mathrm{edit}}) \to v_{\mathrm{edit}}$。
2. **多任务双向 SFT 与 WearAlign 首帧对齐**：联合图像/视频试衣、通用编辑与静态图合成运镜片段训练双向教师模型，并通过 KL 散度与皮尔逊相关系数对齐视频首帧与图像分支的潜空间预测（**WearAlign**）。
3. **三阶段渐进式因果流式蒸馏**：每次仅消除单一训练-推理鸿沟：**阶段一** 滑动 `[r, z_1, z_{j-1}]` 因果上下文下的 Teacher Forcing 因果适配 → **阶段二** 学生自展开两步因果 DMD → **阶段三** 分钟级长展开非对称双向 DMD，彻底消除长时序累积漂移。
4. **事件引导流式强化学习（Event-Guided Streaming RL）**：将探索锚点精准置于交互事件发生前，在共享历史前缀下分叉采样多条两步因果轨迹，联合 `[当前块 + 未来块]` 窗口计算服装条件化交互奖励，并仅回传更新分叉锚点块。

<div align="center">
  <img src="assets/figures/streaming_rl.png" width="84%" alt="事件引导流式强化学习示意图">
</div>

---

## 🗂️ 仓库目录导览

```text
WearAct/
├── requirements.txt             # 推理、Benchmark 批推与 Web Demo 共用的统一依赖文件
├── scripts/
│   └── download_weights.py      # 支持 Hugging Face 与 ModelScope 双平台的权重下载脚本
├── inference/                   # 逐 Chunk 流式推理管线与单视频 CLI（含中英文档）
│   ├── pipeline_wan.py          # WanVideoEditPipeline 流式 (.stream()) 与离线接口
│   └── main.py                  # 单视频流式推理命令行入口
├── benchmark/                   # WearAct-Bench 数据集、分布式批推与自动打分（含中英文档）
│   ├── download_dataset.py      # 支持 Hugging Face 与 ModelScope 双平台的数据集下载脚本
│   ├── infer_bench.py           # 单卡/多卡 torchrun 流式批量推理器
│   ├── evaluate.py              # Gemini 多模态裁判自动化评测入口
│   └── evaluation/              # 抽帧试衣质量裁判与 8fps 视频交互裁判子模块
├── demo/                        # WearAct Streaming 实时交互网页工作台（含中英文档）
│   ├── run.sh                   # 5 卡 Ulysses 序列并行及单卡一键启动器
│   └── src/streamedit/          # FastAPI WebSocket 实时流式后端与前端工作台
└── assets/                      # 顶栏徽标、15s 舞蹈示例、高清视频封面与论文配图
```

---

## 🙏 致谢

本项目基于并参考借鉴了众多优秀开源项目与研究工作，包括 [**Wan2.2**](https://github.com/Wan-AI/Wan2.2)、[**JoyAI-Video-Edit**](https://github.com/jd-opensource/JoyAI-Video-Edit)、[**Causal-Forcing++**](https://github.com/thu-ml/Causal-Forcing)、[**Self-Gradient-Forcing**](https://github.com/zhuang2002/Self_Gradient_Forcing)、[**Diffusers**](https://github.com/huggingface/diffusers)、[**FlashAttention**](https://github.com/Dao-AILab/flash-attention) 与 [**PyTorch**](https://pytorch.org/) 等；WearAct-Bench 自动化评测使用了 Gemini 多模态模型接口。谨向相关作者与开源社区致以诚挚感谢。

---

<h2 id="citation">📝 引用</h2>

```bibtex
@misc{chen2026wearactstreaminghighqualityinteractive,
      title={WearAct: Streaming, High-Quality and Interactive Video Virtual Try-On}, 
      author={Mengting Chen and Zuan Gao and Taihang Hu and Yefeng Shen and Xingjian Wang and Zhao Wang and Zhengtao Wu and Hao Yan and Ge Wu and Hao Sun and Tao Liu and Yaqi Cai and Wei Li and Bo Zheng},
      year={2026},
      eprint={2612.13700},
      archivePrefix={arXiv},
      primaryClass={cs.CV},
      url={https://arxiv.org/abs/2612.13700}, 
}
```
