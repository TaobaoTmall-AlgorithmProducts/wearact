<div align="center">

# WearAct-Bench — 评测协议与计分公式详解

[**English**](README.md) | **简体中文** | [**返回 Benchmark 指南**](../README_zh.md) | [**返回仓库首页**](../../README_zh.md)

</div>

`benchmark/evaluation/` 完整实现了 WearAct 技术报告第 4 节提出的双轨多模态自动化评测体系：

1. **`frame/` — 抽帧配对试衣质量裁判**（负责 `short_diversity` 与 `long_video` 子集）
2. **`interaction/` — 8-FPS 全视频人衣交互裁判**（负责 `interaction` 子集）
3. **`suite.py` — 统一调度、证据校验与 Overall 总分聚合器**

---

## 1. 轨道 A：试衣质量评测（常规试衣 & 超长时序）

- **时间点采样策略**：
  - *General Try-On*：将源视频等分为前、中、后三段，分别取各段中点时刻配对源视频帧与生成帧（共 3 对）。
  - *Long-Horizon Try-On*：仅针对视频 **最后 5 秒** 执行相同的三等分中点采样，重点考察长流末端的稳定度。
- **三项独立评分维度**（每项满分 $10$ 分，$s_{ikd} \in [0, 10]$）：
  1. **服装还原度（Garment Fidelity）**：版型结构、印花图案、材质质感与色彩同参考图的一致性。
  2. **非编辑区保持度（Non-Edit Preservation）**：人物五官身份、姿态、非目标衣物与背景环境的一致性。
  3. **视觉质量（Visual Quality）**：画面清晰度、无伪影残影以及人体解剖与衣褶结构的合理性。
- **朝向加权聚合**：正面、侧面、背面/不确定视角分别赋予固定权重 $w_{ik} \in \{0.9, 0.6, 0.3\}$：

$$
q_{id} = \frac{\sum_{k=1}^{3} w_{ik}\, s_{ikd}}{\sum_{k=1}^{3} w_{ik}}, \qquad Q_i = \sum_{d=1}^{3} q_{id} \in [0, 30].
$$

---

## 2. 轨道 B：人衣物理交互评测（执行 `Execution` & 抑制 `Rejection`）

- **全时序视频输入**：将源视频与生成视频按 **`8 fps`** 全程采样，连同参考服装图、试衣指令及私有事件标注一并送入多模态裁判。
- **评分维度与时间戳证据约束**：
  - 视频级整体试衣质量 $(G_i, N_i, V_i) \in [0, 10]^3$。
  - 逐事件评估 **动作合理性（Action Appropriateness）** $a_{ie} \in [0, 5]$ 与 **服装响应度（Garment Response）** $r_{ie} \in [0, 5]$：对 *Execution* 事件考察目标部件是否随接触产生自然物理响应；对 *Rejection* 事件考察是否正确抑制了目标服装不存在的结构幻觉。
  - 每项数值评分均须附带 **至少两个不同时间点的画面证据时间戳**，代码自动完成结构合法性校验。
- **单视频交互总分计算**（$I_i \in [0, 5]$）：

$$
T_i = \frac{0.5 G_i + 0.3 N_i + 0.2 V_i}{2}, \quad
A_i = \frac{1}{E_i}\sum_{e=1}^{E_i} a_{ie}, \quad
R_i = \frac{1}{E_i}\sum_{e=1}^{E_i} r_{ie}, \quad
I_i = 0.4 T_i + 0.3 A_i + 0.3 R_i.
$$

---

## 3. 综合总分 Overall（`/100`）

当三个子集全部完成评分后，将三项子集总分按各自满分（$30 / 30 / 5$）归一化后等权平均并缩放到 $100$ 分制：

$$
\mathrm{Overall} = \frac{100}{3} \left( \frac{\overline{Q}_{\mathrm{General}}}{30} + \frac{\overline{Q}_{\mathrm{Long}}}{30} + \frac{\overline{I}_{\mathrm{Interaction}}}{5} \right).
$$

---

## 4. 独立运行单轨评测与断点续评

两条评测轨道均支持增量落盘 JSONL 记录，传入 `--resume` 时会自动跳过已完成校验的 `task_id`：

```bash
# 仅运行抽帧质量裁判
python -m benchmark.evaluation.frame \
  --tasks ./wearact-bench/tasks.jsonl \
  --outputs ./runs/wearact_480p/model_outputs.jsonl \
  --work-dir ./runs/wearact_480p/scores/frame \
  --resume --execute

# 仅运行 8-fps 人衣交互裁判
python -m benchmark.evaluation.interaction \
  --tasks ./wearact-bench/tasks.jsonl \
  --outputs ./runs/wearact_480p/model_outputs.jsonl \
  --work-dir ./runs/wearact_480p/scores/interaction \
  --resume --execute
```
