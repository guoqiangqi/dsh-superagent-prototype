# 贡献者可信画像准入拦截与评审分流插件 · 团队交付与 SA 接入指南（BUNDLE_GUIDE）

- **插件包名**：`dsh-community-contributor-trust-gate`（封版版本 **`0.3.0`**）
- **Cordis 插件 ID**：`community-contributor-trust-gate`
- **注册工具名**：`community_evaluate_contributor_trust_gate`
- **标准工作流插槽**：`issue.intake-dedup`（Issue 准入查重插件）、`pr.intake-dedup`（PR 准入查重插件）、`pr.eval-dispatch`（PR 评估调度插件）
- **指标与架构基线**：对齐 `oss-compass/community-agentic-workflows` L4 无状态只读规范与新版四维三级《可信画像设计》（**四大维度：`身份清晰度 T1–T2` · `参与态度 T3–T5` · `交付质量 T6` · `社区认可度 T7–T8`** × **三级机制：`红线项拦截` / `建议项调优` / `优选项加分`**，融合 Issue 双轨有效度、`S1~S6` 反刷单检测器、静态检查 `remediated_pass` 履约飞轮与高潜贡献者候补 Committer 培养提名）
- **安全与权限边界**：无状态 L4 只读插件，零平台写凭据、热路径零远程网络请求；所有输出标记 `authority: "Hypothesis"` 与 `egress_mode_recommended: "shadow"`。随包离线样本已全量脱敏，未携带任何发送方本机路径、会话记录、私人邮箱或 API 密钥。

---

## 1. 环境要求（零 Python 第三方依赖）

- 已安装 DeepSeek Harness CLI（实测 `dsh 0.2.2-rc.5`），终端可运行 `dsh --version`、`pnpm --version`、`node --version`（`>= 22.19` / CLI 推荐 `>= 24.9`）和 `python3 --version`（**Python 3.10+ 纯标准库即可，无需创建 `.venv` 或 `pip install`**）。
- 已通过 `dsh web` 初始化过目标配置（默认 profile 为 `web`；不支持桌面 App 保留的 `desktop` profile）。
- 若启用混合模式（`llmMode: "hybrid"`），插件默认独立使用 `deepseek-official / deepseek-v4-pro`（`reasoningEffort: "low"`），不受当前聊天窗口模型影响；若仅做离线确定性准入裁决，可传 `llm_mode: "deterministic"` 或在安装时加 `--disable-llm`。

---

## 2. 一键安装与配置

将压缩包解压到打算长期保留的目录（安装后 Harness 会引用该路径，请勿移动删除），在解压后的插件根目录执行：

### 方式 A：直接挂载随包附带的 `cann/ops-nn` 实仓脱敏画像库（推荐联调）

随包附带的 `data/cann_ops_nn-contributor-profiles.sqlite`（及同源 `.json`）采集自 `cann/ops-nn` 真实公开记录，覆盖两位典型高频刷分账号（`KaranocaVe`、`shiguangke` / 拾光客）与 6 位同仓对照贡献者（正式 Committer、高履约外部贡献者、CLI 批量提交开发者、冷启动新人）：

```sh
python3 scripts/install.py \
  --profile web \
  --store-path data/cann_ops_nn-contributor-profiles.sqlite
```

### 方式 B：启用生产级安全锁（面向受控网关或非受信调用方）

默认允许 SA 在工具参数里传入 `store_path / profile / profiles / owners_text / policy`。若希望把插件锁死在固定受信画像库与默认确定性策略上，安装时追加：

```sh
python3 scripts/install.py \
  --profile web \
  --store-path data/cann_ops_nn-contributor-profiles.sqlite \
  --lock-store \
  --lock-policy
# 如需彻底关闭辅助模型仅运行确定性规则引擎，再加 --disable-llm
```

安装前脚本会自动在 `.runtime/backups/` 备份原 profile 配置，并对自定义 `!!js` YAML 做安全预检。安装完成后重启或热加载 `dsh web` 即可在工具列表看到 `community_evaluate_contributor_trust_gate`。

---

## 3. SA 编排与跨角色联调契约速查

完整指标体系、实仓取证与数据表字段对齐清单见随包文档：[docs/贡献者可信画像与准入拦截指标对齐清单_v0.1.md](docs/贡献者可信画像与准入拦截指标对齐清单_v0.1.md)，更多说明见 [README.md](README.md)。

### 核心入参（`community_evaluate_contributor_trust_gate`）

```json
{
  "work_item": {
    "platform": "gitcode",
    "repository": "cann/ops-nn",
    "kind": "pr",
    "number": 19205,
    "author": "KaranocaVe",
    "title": "[docs] Acos 算子 README 格式微调",
    "body": "补充说明文字",
    "labels": [],
    "changed_files": ["math/acos/docs/aclnnAcos.md"],
    "static_check": {
      "status": "not_run",
      "findings_total": null,
      "findings_resolved": null,
      "findings_ignored": null,
      "skill_id": null
    }
  },
  "llm_mode": "deterministic"
}
```

- **必填身份约束**：准入检查必须提供上游平台已确认的 `work_item.author` 规范账号（插件自动剥离前导 `@` 与空白）。
- **静态检查飞轮（`work_item.static_check`）**：可选传入 `status`（`"not_run" | "passed_first_try" | "remediated_pass" | "failed_pending" | "ignored_all_bot_findings"`）及发现/解决/忽略计数。**仅当 `status == "remediated_pass"` 且 `findings_total >= 1`、`findings_resolved == findings_total`、`findings_ignored == 0` 时**兑现履约加分飞轮（将非刷单 `defer` 恢复至 `admit/normal`，或助高信誉零预警开发者升至 `admit/expedite`）。
- **画像源组合**：支持只读挂载本地 `.sqlite` / `.json` 画像库（`store_path` 或安装默认 `profileStorePath`）、叠加 SA 实时增量 `profile` / `profiles`，以及传入 `owners_text`（仓内 `OWNERS` 或 `cann/community` 的 `sig-info.yaml`）锁定权威 `T1` 角色。

### 核心出参

- `verdict`：`"intercept"`（建议入口拦截）| `"defer"`（建议置入评审队列末尾、暂缓自动 Compile）| `"admit"`（正常准入）
- `queue_priority`：`"rejected_at_gate"` | `"lowest_defer"` | `"normal"` | `"expedite"`
- `compile_gate_recommendation`：`"block_compile"` | `"hold_manual_review"` | `"standard_queue"` | `"prioritize_compile"`
- `trust_profile`：四维三级可信画像（`redline_triggered`、`triggered_redlines`、`advisory_score`、`preferred_bonus`、`trust_score`、`review_depth_policy`、`talent_cultivation` 候补培养提名，以及 `D1_identity_clarity` / `D2_participation_attitude` / `D3_delivery_quality` / `D4_community_recognition` 四维 `T1~T8` 明细）
- `anti_abuse`：`risk_level`（`"none" | "watch" | "elevated" | "critical"`）及 `S1~S6` 触发明细与脱敏实证片段
- `maintainer_queue_digest`：供评审队列看板直接渲染的结构化汇聚卡片（静态检查修复状态 + 历史 `T` 履约摘要 + 建议排队动作）
- `data_freshness` & `trace` & `analysis`：含 `snapshot_fresh`、`author_evidence_complete`（失鲜/截断/仅抽样详情时自动取消外部优先直通）、`skill_feedback_observation`（记录高可信开发者忽略某项 Bot 建议的旁路观测信号）、`evaluation_sha256` 与 Token 用量。

---

## 4. 三个开箱即测体验案例

将 Harness 会话工作区设为**解压后的插件目录**，新建会话可直接复制以下提示词验证：

### 案例 1：识别并拦截实仓高频刷 PR + 整点定时刷 `/compile` 的社区窃贼（`KaranocaVe`）

> 请读取 `examples/01-pr-karanocave-intercept.json` 中的 `input` 对象，原样传给 `community_evaluate_contributor_trust_gate` 调用一次，展示最终 `verdict`、`compile_gate_recommendation`、命中的 `S1~S5` 反刷单信号以及推送给 Maintainer 的汇聚摘要。

### 案例 2：识别并拦截实仓批量刷算子脚本 Issue 的社区窃贼（`shiguangke` / 拾光客）

> 请读取 `examples/02-issue-shiguangke-intercept.json` 中的 `input` 对象，原样传给 `community_evaluate_contributor_trust_gate` 调用一次，展示插件在 GitCode 默认关单标 `已完成` 的情况下如何识别出 24/24 条驳回/限流废单及跨仓刷赛特征并给出 `intercept` 建议。

### 案例 3：冷启动新人公平放行 vs 低信誉开发者修完静态检查触发履约加分飞轮

> 请分别读取 `examples/03-pr-cold-start-newcomer-admit.json`、`examples/05-pr-low-trust-defer-hold-compile.json` 和 `examples/06-pr-static-check-remediated-flywheel.json` 的 `input` 调用 `community_evaluate_contributor_trust_gate`，对比展示：① 冷启动新人 `@zhangyujia77` 如何按 `T=N/A` 正常放行（绝不误杀）；② 低履约账号未修静态检查时如何进入 `defer / hold_manual_review`；③ 真实修完全部 3/3 项静态检查（`remediated_pass`）后如何触发飞轮恢复 `admit / normal`。

---

## 5. 随包目录结构

- `index.mjs` / `bridge.mjs` / `plugin-manifest.json` / `cordis.patch.yml`：Harness 插件入口、JSONL 桥接与静态契约清单（`0.3.0`）
- `python/`：零外部依赖 Python 确定性四维 `T1~T8` 三级评估、`S1~S6` 反刷单检测、两阶段 YAML AST 解析与 GitCode v5 只读同步核心
- `data/cann_ops_nn-contributor-profiles.sqlite` & `.json`：`cann/ops-nn` 8 位实仓账号脱敏画像双库（逐字段一致、零邮箱/Token 残留）
- `examples/`：7 条覆盖两类实仓窃贼拦截、冷启动新人保护、采样快照稳健放行、低信誉暂缓、静态检查加分飞轮与外部知名专家试水的标准用例（详见 [examples/README.md](examples/README.md)）
- `docs/贡献者可信画像与准入拦截指标对齐清单_v0.1.md`：指标体系、三档裁决矩阵与跨角色（红韵/升保/国强/霞姐）对接说明
- `scripts/install.py` / `scripts/uninstall.py` / `scripts/sync-gitcode-contributors.py`：安装、卸载与 GitCode v5 只读画像同步脚本

---

## 6. 卸载

退出对应 Harness 实例后，在解压后的插件目录执行：

```sh
python3 scripts/uninstall.py --profile web
```

脚本会移除本插件配置补丁，使 `dsh --dump-config` 合成运行配置恢复到安装前基线，保留你的其他插件、模型设置与历史会话。
