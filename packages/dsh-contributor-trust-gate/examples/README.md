# `dsh-contributor-trust-gate` 可重放典型用例集

本目录包含 7 条覆盖 `cann/ops-nn` 实仓样本与 12 月 7 日团队讨论关键场景的确定性重放用例：

1. `01-pr-karanocave-intercept.json`：`cann/ops-nn` 实仓 PR `#18226`（`KaranocaVe`：单日 526 单秒级洪峰、近 190 笔结项 PR 零合入、单 PR 累计 15 次 `/compile` 无新推送连刷峰值 9 次、36h 跨仓整点刷 `/compile`、`[docs] <OP>` 13 单模板簇 100% 未合入）→ **`intercept`**（`block_compile`）。
2. `02-issue-shiguangke-intercept.json`：`cann/ops-nn` 实仓 Issue `#10750`（`shiguangke` / 拾光客：单日 276 单、随包明确结论 24/24 条关闭 Issue 全部被实质驳回或触发 SIG 15 单配额限流、`fix(<OP>): <OP>` 27 单模板簇 55.56% 未合入、近 30 天单日 Fork 12 仓并跨竞赛仓秒刷 `/compile`）→ **`intercept`**（`block_compile`）。
3. `03-pr-cold-start-newcomer-admit.json`：`cann/ops-nn` 实仓冷启动新人 `zhangyujia77`（`T=N/A` 不扣分、零刷单信号）→ **`admit`**（`normal`）。
4. `04-pr-high-trust-external-expedite.json`：`cann/ops-nn` 实仓高履约外部开发者 `wangpengbo26`（只读挂载随包 SQLite 画像库，近 29 笔结项 PR 合入 28 笔 = 96.6%、`T=100`；因随包快照仅抽样了部分 PR 评论详情 `details_sampled_only=true`，命中采样禁自动优先保护而稳健放行）→ **`admit`**（`normal` / `standard_queue`；全量详情未抽样快照下为 `expedite`）。
5. `05-pr-low-trust-defer-hold-compile.json`：非刷单但历史完成度与评审跟进偏低（`T < 40`）且静态检查待修复的提交 → **`defer`**（置入 Maintainer 评审队列最末尾，暂缓自动触发 Compile）。
6. `06-pr-static-check-remediated-flywheel.json`：同一低信誉开发者主动修完 3 项静态检查问题并通过复检（`remediated_pass`）→ 触发静态检查履约加分飞轮，从 `defer` 升回 **`admit`**（`normal`）。
7. `07-issue-external-expert-probe-admit.json`：经核实的外部知名技术专家（“业界大拿”）提交非常规压力测试 Issue → **`admit`**（`expedite`，精准区分技术探索与刷分窃贼）。
