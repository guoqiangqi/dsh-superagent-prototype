# Harness 贡献者可信画像准入拦截与资源调度插件（`dsh-community-contributor-trust-gate`，v0.3.0）

面向开源社区 **Issue 准入查重（`issue.intake-dedup` / `I0`）**、**PR 准入查重（`pr.intake-dedup` / `P0`）** 与 **PR 评估调度（`pr.eval-dispatch` / `P2`）** 的无状态 DeepSeek Harness 插件。完整实现新版四维三级《可信画像设计》（**四大维度：`身份清晰度 T1–T2` · `参与态度 T3–T5` · `交付质量 T6` · `社区认可度 T7–T8`** × **三级评估机制：`红线项直接拦截` / `建议项调整资源优先级` / `优选项纯正向加分`**），融合 Issue/PR 双轨行为指标、6 维反刷单机器检测器（`S1~S6`）与**高潜贡献者候补 Committer 长期培养识别**。

配套指标体系、实仓取证与跨角色对齐清单见：[贡献者可信画像与准入拦截指标对齐清单_v0.1.md](docs/贡献者可信画像与准入拦截指标对齐清单_v0.1.md)；团队交付包安装与 SA 接入速查见：[BUNDLE_GUIDE.md](BUNDLE_GUIDE.md)。

## 接入 SuperAgent 主流程

`COMMUNITY_ENABLE_PROFILE_PLUGINS` 默认关闭。启用后，GitCode 和 AtomGit 读取 `CANN_CONTRIBUTOR_STORE_PATH`，GitHub 独立读取 `CANN_GITHUB_CONTRIBUTOR_STORE_PATH`。请分别指定只读 JSON 或 SQLite 快照，按实际平台分库存放，仓库名须与目标单匹配。未配置或读取失败时沿用内置规则，不加载演示样本。主流程以确定性模式调用，只记录准入建议，不据此执行隔离或放宽检视。

## 架构定位与安全边界

- **所属层级**：v1.0 架构 **L4 无状态领域插件**（静态契约清单见 [plugin-manifest.json](plugin-manifest.json)，标准插槽绑定 `issue.intake-dedup`、`pr.intake-dedup`、`pr.eval-dispatch`）。
- **零平台写权限**：不持有任何 AtomGit / GitCode / GitHub 写凭据，不直接关单、封号、贴标签或触发流水线。
- **双端信息可见性分层**：所有裁决均为 `authority: "Hypothesis"`，默认建议运行于 `egress_mode_recommended: "shadow"` 后台对照模式；内部画像分维明细与风险信号**仅在鉴权后的 Maintainer / Committer Coding Agent 插件端呈现，严禁泄露至 AtomGit 公开原帖**。
- **高可信绝不放宽审核深度**：`review_depth_policy = "determined_by_change_impact_only"`——可信画像仅决定红线拦截与资源排队次序，代码审核严格度与真机必测要求仅由改动本身的影响面（高危目录规约）决定。
- **零外部 Python 依赖**：Python 引擎 100% 使用标准库（`json` / `sqlite3` / `re` / `urllib`），无需 `pip install`。

## 核心机制

1. **四维 `T1~T8` × 三级分层评估机制（防冷启动误杀）**：
   - **维度一 · `D1_identity_clarity`（身份清晰度，`0.15`）**：`T1 个人身份`（`T1.1 个人实名`[优选]、`T1.2 参与性质`[优选]、**`T1.3 个人禁令`[红线]**、**`T1.4 身份造假`[红线]**）与 `T2 所属单位`（`T2.1 单位身份`[优选]、`T2.2 单位与项目关系`[优选]、**`T2.3 单位禁令`[红线]**）；
   - **维度二 · `D2_participation_attitude`（参与态度，`0.35`）**：`T3 响应跟进`（`T3.1 响应及时性`[建议]、`T3.2 跟进落实`[建议]）、`T4 诚信守规`（`T4.1 陈述真实性`[建议]、`T4.2 开发规范遵守`[建议]、`T4.3 社区文化遵守`[优选]、**`T4.4 恶意行为`[红线]**）与 `T5 社区投入`（`T5.1 交付数量`、`T5.2 参与持续性`、`T5.3 社区互助`、`T5.4 活动投入`，均为**优选项，具备加分、不具备记 `N/A` 绝不扣分**）；
   - **维度三 · `D3_delivery_quality`（交付质量，`0.30`，不设红线）**：`T6 交付可靠性`（`T6.1 交付达成` 含 PR 达成率与 Issue 有效度双轨、`T6.2 测试首次通过`、`T6.3 评审返工`、`T6.4 交付后缺陷`，全部为**建议项**，交付瑕疵仅调低资源优先级，绝不触发红线拦截）；
   - **维度四 · `D4_community_recognition`（社区认可度，`0.20`，不设红线）**：`T7 正式评价`（`T7.1 社区席位`[优选]、`T7.2 社区荣誉`[优选]、`T7.3 正式处分`[建议]）与 `T8 成员反馈`（`T8.1 交付评价`[建议]、`T8.2 互助评价`[建议]）。
2. **6 维反刷单机器检测器（`S1~S6`，源自 `cann/ops-nn` 实仓样本提炼并锚定 `T4.4` 红线证据）**：
   - `S1_machine_burst`：单日高频洪峰与 `< 2 分钟` 秒级连续提交、自提 Issue 秒配微改 PR；
   - `S2_quota_throttled`：触发 SIG 在途配额限流关单记录（如 `nn-sig` Open Issue 15 单 / Open PR 10 单上限）；
   - `S3_low_yield_graveyard`：带最小样本保护的批量未合入 PR / 维护者实质驳回废单坟场；
   - `S4_compile_command_abuse`：单 PR 无新代码提交连刷 `/compile` 与跨仓整点定时（cron）轮询刷 `/compile`；
   - `S5_template_cloning`：归一化标题骨架批量克隆刷单簇；
   - `S6_cross_repo_farming`：跨仓集中批量 Fork 与竞赛秒刷门禁扩散佐证（仅作放大佐证，不单独误判多仓正规开发者）。
3. **五大应用场景（含三档准入分流、静态检查飞轮与高潜长期培养识别）**：
   - **初筛红线拦截（`intercept`）**：**唯一直接拦截依据是命中 `T1.3 / T1.4 / T2.3 / T4.4` 四项已确认红线**（正向得分绝不抵消红线）；
   - **CI 与人工审核资源优先级调度（`defer` / `admit:normal` / `admit:expedite`）**：未触红线时，按建议项表现与优选项加成调整排队次序；若因建议项偏低落入 `defer`，本次主动全量修完静态检查（`remediated_pass`）可触发履约飞轮恢复常规队列；冷启动新人记 `N/A` 正常准入不降权；
   - **合入综合研判与高潜长期培养提名（`talent_cultivation`）**：对零红线、零异常信号、持续稳定高质量交付（如合入 PR `>= 10` 且 `D3 >= 80`）的外部贡献者自动标记 `eligible_for_candidate_committer: true`，辅助 SIG Maintainer 提名纳入观察期候补 Committer 导师带教。

## 从真实 GitCode / AtomGit 仓同步贡献者画像

```sh
GITCODE_API_TOKEN="<你的只读Token>" python3 scripts/sync-gitcode-contributors.py \
  --repo cann/ops-nn \
  --sig ops-nn \
  --handles KaranocaVe,shiguangke,east_yang,qianzehong,wangpengbo26,liangyuhua,zhangyujia77 \
  --output data/cann_ops_nn-contributor-profiles.sqlite \
  --json-out data/cann_ops_nn-contributor-profiles.json
```

## 本地测试验收

```sh
python3 -B -m unittest discover -s tests/python -v
```
