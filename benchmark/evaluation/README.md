<div align="center">

# WearAct-Bench — Evaluation Protocol & Scoring Formulas

**English** | [**简体中文**](README_zh.md) | [**Benchmark Guide**](../README.md) | [**Repository Home**](../../README.md)

</div>

`benchmark/evaluation/` implements the two-track multimodal VLM evaluation suite described in Section 4 of the WearAct Technical Report:

1. **`frame/` — Frame-Pair Try-On Quality Judge** (`short_diversity` & `long_video`)
2. **`interaction/` — 8-FPS Video-Level Interaction Judge** (`interaction`)
3. **`suite.py` — Unified Runner, Validation & Overall Score Aggregator**

---

## 1. Track A: Try-On Quality (`General` & `Long-Horizon`)

- **Temporal Sampling**:
  - *General Try-On*: Samples 3 source–output frame pairs at the midpoints of the early, middle, and late temporal thirds of the source clip.
  - *Long-Horizon Try-On*: Applies the same 3-midpoint sampling to the **final 5 seconds** of the clip (where streaming drift is most pronounced).
- **Three Independent Dimensions** (each scored $s_{ikd} \in [0, 10]$):
  1. **Garment Fidelity**: Structure, pattern, material, and color agreement with the reference garment(s).
  2. **Non-Edit-Region Preservation**: Identity, pose, non-target clothing, and background consistency with the source frame.
  3. **Visual Quality**: Sharpness, absence of artifacts, and anatomical/physical plausibility.
- **Viewpoint-Weighted Aggregation**: Front, side, and back/indeterminate torso views carry fixed weights $w_{ik} \in \{0.9, 0.6, 0.3\}$:

$$
q_{id} = \frac{\sum_{k=1}^{3} w_{ik}\, s_{ikd}}{\sum_{k=1}^{3} w_{ik}}, \qquad Q_i = \sum_{d=1}^{3} q_{id} \in [0, 30].
$$

---

## 2. Track B: Garment Interaction (`Execution` & `Rejection`)

- **Video-Level Input**: Submits both source and generated videos over their full duration at **`8 fps`**, alongside garment references, editing instructions, and private event rubrics.
- **Dimensions & Evidence Requirement**:
  - Video-level try-on quality $(G_i, N_i, V_i) \in [0, 10]^3$.
  - Per-event **Action Appropriateness** $a_{ie} \in [0, 5]$ and **Garment Response** $r_{ie} \in [0, 5]$ (capturing physically plausible contact/deformation on *Execution* events, or clean suppression of prohibited structures on *Rejection* events).
  - Every numeric judgment must cite **at least two distinct timestamps** as visual evidence; responses are schema-validated automatically.
- **Video-Level Interaction Score** ($I_i \in [0, 5]$):

$$
T_i = \frac{0.5 G_i + 0.3 N_i + 0.2 V_i}{2}, \quad
A_i = \frac{1}{E_i}\sum_{e=1}^{E_i} a_{ie}, \quad
R_i = \frac{1}{E_i}\sum_{e=1}^{E_i} r_{ie}, \quad
I_i = 0.4 T_i + 0.3 A_i + 0.3 R_i.
$$

---

## 3. Overall Score (`/100`)

When all three subsets are evaluated, **Overall** is the equal-weight mean of the three subset Totals normalized by their respective maxima ($30$, $30$, and $5$), scaled to $100$:

$$
\mathrm{Overall} = \frac{100}{3} \left( \frac{\overline{Q}_{\mathrm{General}}}{30} + \frac{\overline{Q}_{\mathrm{Long}}}{30} + \frac{\overline{I}_{\mathrm{Interaction}}}{5} \right).
$$

---

## 4. Direct Submodule Invocation & Resume

Both tracks persist per-sample JSONL records incrementally and skip completed `task_id`s automatically when re-run with `--resume`:

```bash
# Run only the frame-quality judge
python -m benchmark.evaluation.frame \
  --tasks ./wearact-bench/tasks.jsonl \
  --outputs ./runs/wearact_480p/model_outputs.jsonl \
  --work-dir ./runs/wearact_480p/scores/frame \
  --resume --execute

# Run only the 8-fps interaction judge
python -m benchmark.evaluation.interaction \
  --tasks ./wearact-bench/tasks.jsonl \
  --outputs ./runs/wearact_480p/model_outputs.jsonl \
  --work-dir ./runs/wearact_480p/scores/interaction \
  --resume --execute
```
