<div align="center">

# WearAct-Bench — 数据集、分布式批推与自动打分

[**English**](README.md) | **简体中文** | [**评分协议详解**](evaluation/README_zh.md) | [**返回仓库首页**](../README_zh.md)

</div>

**WearAct-Bench** 面向 **实时流式、长时序与人衣物理交互** 视频虚拟试衣任务设计，包含三个互补评测子集：

- **General Try-On（常规试衣，`short_diversity`）**：涵盖电商展示、对镜自拍、舞蹈与运镜视频及五大服装品类（上装、外套、裤装、半裙、连衣裙），均衡控制 15 项视频属性与 11 项服装属性。
- **Long-Horizon Try-On（超长时序，`long_video`）**：专门在长视频的 **最后 5 秒** 抽帧评测，检验流式模型在长序列末端的累积退化与漂移情况。
- **Garment Interaction（人衣交互，`interaction`）**：标注细粒度交互事件，区分要求服装产生物理响应的 **执行事件（Execution）** 与要求抑制不支持结构的 **拒绝事件（Rejection）**（事件评判标准仅提供给裁判模型，绝不泄露给待测模型）。

---

## 1. 下载数据集（支持 ModelScope / Hugging Face）

```bash
# 国内高速通道（ModelScope 魔搭社区）
python benchmark/download_dataset.py \
  --hub modelscope \
  --repo-id TaoTianGroup/WearAct-Bench \
  --output ./wearact-bench

# 海外通道（Hugging Face）
python benchmark/download_dataset.py \
  --hub hf \
  --repo-id TaobaoTmall-AlgorithmProducts/WearAct-Bench \
  --output ./wearact-bench
```

下载完成后的目录结构：

```text
wearact-bench/
├── tasks.jsonl           # 中文换装指令清单
├── tasks.en.jsonl        # 英文换装指令清单（task_id 与媒体路径完全一致）
└── media/
    ├── short_diversity/{videos,reference_images}/
    ├── long_video/{videos,reference_images}/
    └── interaction/{videos,reference_images}/
```

> 若已在本地准备好数据集，可通过 `python benchmark/download_dataset.py --output ./wearact-bench --verify-only` 离线校验全部媒体文件完整性。

---

## 2. 分布式流式批量推理（`infer_bench.py`）

`benchmark/infer_bench.py` 支持多卡 `torchrun` 自动均匀切分任务与单卡直接运行，采用原子写盘、默认开启断点续跑（`--resume`），并在推理结束后自动汇总生成 `<output-dir>/model_outputs.jsonl` 供打分程序直接读取。

```bash
# 8 卡并行流式批推（若测英文指令可将 tasks.jsonl 替换为 tasks.en.jsonl）
torchrun --nproc_per_node=8 benchmark/infer_bench.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --model-path ./weights/Wan2.2-TI2V-5B \
  --checkpoint ./weights/WearAct-480p/model.safetensors \
  --output-dir ./runs/wearact_480p \
  --save-compare

# 或使用便捷封装脚本（通过 GPUS 环境变量自动选择单卡或多卡）：
GPUS=0,1,2,3,4,5,6,7 bash benchmark/run_bench.sh \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --output-dir ./runs/wearact_480p
```

常用可选参数：
- `--benchmarks short_diversity long_video interaction`：仅运行指定子集。
- `--max-tasks N` / `--max-frames N`：限制评测样本条数或单视频最大帧数用于快速冒烟验证。
- `--no-resume`：忽略已有输出并强制重新生成。

---

## 3. 自动化多模态裁判打分（`evaluate.py`）

> 若在无 GPU 的纯评测机器上仅对已生成的视频打分，可单独使用轻量依赖 `pip install -r benchmark/requirements-score.txt`（需确保系统 `PATH` 中有 `ffmpeg` 与 `ffprobe`）。

### 第一步：Dry-Run 离线校验样本覆盖率（零 API 调用）

```bash
python benchmark/evaluate.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --outputs-jsonl ./runs/wearact_480p/model_outputs.jsonl \
  --output ./runs/wearact_480p/scores \
  --model gemini-3-flash-preview \
  --dry-run
```

### 第二步：执行正式多模态评测

```bash
export GEMINI_API_KEY="YOUR_GEMINI_API_KEY"

python benchmark/evaluate.py \
  --input-jsonl ./wearact-bench/tasks.jsonl \
  --outputs-jsonl ./runs/wearact_480p/model_outputs.jsonl \
  --output ./runs/wearact_480p/scores \
  --model gemini-3-flash-preview \
  --execute
```

评测输出目录 `./runs/wearact_480p/scores/` 包含：
- `summary.json` 与 `results.jsonl`：各子集汇总得分（`short_diversity` `/30`、`long_video` `/30`、`interaction` `/5`）及逐样本评测记录。
- `short_diversity/` 与 `long_video/`：常规与长视频子集的逐帧及单视频聚合记录（支持中断续评）。
- `interaction/`：人衣交互子集的 `8 fps` 带时间戳证据评测记录。

具体数学聚合公式与裁判提示词细节请参阅 [`evaluation/README_zh.md`](evaluation/README_zh.md)。
