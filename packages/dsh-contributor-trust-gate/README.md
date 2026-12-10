# Harness 贡献者可信画像准入拦截与评审分流插件（`dsh-community-contributor-trust-gate`，v0.2.1）

面向开源社区 **Issue 入口准入（`I0`）**、**PR 入口准入（`P0`）** 与 **外部 PR 静态检查后 Compile 门禁/评审队列汇聚（`P2`）** 的无状态 DeepSeek Harness 插件。基于贡献者可信画像（对齐红韵《可信画像设计》与升保《VIT 审核分流指标体系》中的 `T1~T6`，并扩展 Issue 双轨口径）与 6 维反刷单窃贼检测器（`S1~S6`），输出三档准入裁决（`intercept` / `defer` / `admit`）、队列优先级与 Compile 门禁建议。

配套指标体系、实仓取证与跨角色对齐清单见：[贡献者可信画像与准入拦截指标对齐清单_v0.1.md](docs/贡献者可信画像与准入拦截指标对齐清单_v0.1.md)；团队交付包安装与 SA 接入速查见：[BUNDLE_GUIDE.md](BUNDLE_GUIDE.md)。

## 架构定位与安全边界

- **所属层级**：v1.0 架构 **L4 无状态领域插件**（清单见 [plugin-manifest.json](plugin-manifest.json)）。
- **零平台写权限**：不持有任何 AtomGit / GitCode / GitHub 写凭据，不直接关单、封号、贴标签或触发流水线。
- **输出属性**：所有裁决均为 `authority: "Hypothesis"`，默认建议运行于 `egress_mode_recommended: "shadow"` 后台对照或人工确认网关模式。
- **零外部 Python 依赖**：Python 引擎 100% 使用标准库（Python 3.10+，`json` / `sqlite3` / `re` / `urllib`），无需 `pip install`。

## 核心机制

1. **双轨 `T1~T6` 可信画像计分（防冷启动误杀）**：
   - 完整支持 `T1 身份归属 (0.15)`、`T2 交付表现 (0.25，含 PR 交付完成度、回归残留与扩展的 Issue 报告有效度)`、`T3 协作与跟进 (0.20)`、`T4 诚信与守规 (0.20)`、`T5 社区活动 (0.10)`、`T6 社区互助 (0.10)`；
   - 样本不足（`< 3`）或数据源未接入记 `N/A`，不进入分母、绝不按低分误杀普通新人；
   - 支持指数时间衰减（默认半衰期 `180` 天），亦可通过 `policy.time_decay_half_life_days: null` 切换等权计算；
   - 针对 GitCode 默认关单将 `issue_state` 置为 `已完成` 的平台特性，同步层结合关联 PR 合入状态与维护者关单驳回/限流评论判定真实有效度。
2. **6 维反刷单窃贼检测器（`S1~S6`，源自 `cann/ops-nn` 实仓样本提炼）**：
   - `S1_machine_burst`：单日高频洪峰与 `< 2 分钟` 秒级连续提交、自提 Issue 秒配微改 PR；
   - `S2_quota_throttled`：触发 SIG 在途配额限流关单记录（如 `nn-sig` Open Issue 15 单 / Open PR 10 单上限）；
   - `S3_low_yield_graveyard`：带最小样本保护的批量未合入 PR / 维护者实质驳回（如“请不要引入冗余过度测试导致 CI 资源占用”）废单坟场；
   - `S4_compile_command_abuse`：单 PR 无新代码提交连刷 `/compile` 与跨仓整点定时（cron）轮询刷 `/compile`；
   - `S5_template_cloning`：归一化标题骨架批量克隆刷单簇；
   - `S6_cross_repo_farming`：跨仓集中批量 Fork 与积分大赛秒刷门禁扩散佐证（仅作放大佐证，不单独误判多仓正规开发者）。
3. **三档准入裁决与静态检查履约加分飞轮**：
   - `intercept`（`rejected_at_gate` / `block_compile`）：拦截低可信违规者与复合型刷分窃贼（如 `KaranocaVe`、`shiguangke`）；
   - `defer`（`lowest_defer` / `hold_manual_review`）：低履约（`T < 40`）或单维风险预警账号置入评审队列最末尾并暂缓自动触发 Compile；若本次主动修过静态检查（`static_check.status = "remediated_pass"`），触发履约加分飞轮恢复常规待审队列；
   - `admit`（细分 `expedite` 优先与 `normal` 常规）：保护冷启动新人（`normal`），对本仓核心成员、高可信开发者（`T >= 80`）、经认证外部知名专家及完成静态检查主动修复履约的良好贡献者给予优先评审/Compile 提示（`expedite`）。
4. **可选受控 LLM 辅助（零自由文本、裁决事实锁定）**：
   - Stage 1 仅提取区分大小写逐字原文子串 + Unicode 码点与 UTF-16 双坐标校验的语义线索（决不降级确定性 `intercept` 红线）；
   - Stage 3 仅输出闭合动作与信号枚举槽位，程序核对与确定性裁决一致后模板渲染；支持独立阶段超时与流式实时 token 记账。

## 从真实 GitCode / AtomGit 仓同步贡献者画像

```sh
GITCODE_API_TOKEN="<你的只读Token>" python3 scripts/sync-gitcode-contributors.py \
  --repo cann/ops-nn \
  --sig ops-nn \
  --handles KaranocaVe,shiguangke,east_yang,qianzehong,wangpengbo26,liangyuhua,zhangyujia77 \
  --output data/cann_ops_nn-contributor-profiles.sqlite \
  --json-out data/cann_ops_nn-contributor-profiles.json
```

## 本地测试与隔离 Harness 验收

```sh
# 1. Python 核心计分、双轨退化、反刷单信号、静态检查飞轮、只读适配器与同步聚合单测
python3 -B -m unittest discover -s tests/python -v

# 2. Node 桥接、配置锁、流挂起实时用量、阶段超时、双坐标切片与宿主出站 Schema 校验测试
node --test tests/*.test.mjs

# 3. 隔离 Harness 环境安装 / Cordis Schema 加载 / 实仓样本重放 / 卸载恢复验收（不调用远程 LLM）
python3 scripts/verify-isolated-harness.py
```
