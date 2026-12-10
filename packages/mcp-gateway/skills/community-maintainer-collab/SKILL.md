---
name: community-maintainer-collab
description: 面向开源社区仓库维护者（Maintainer / Committer）与观察期候补 Committer 的原位协同 Skill。支持按注意力配额聚合审阅洪峰拦截与同根归并卡片、原位审发 PolicyGatedForge 待审 Draft 草稿、拍板跨单复用 Decision、第 1 抢占通道紧急接管，以及只读检视三层 Policy 并预检生成 policy.yaml 草稿。
---

# 社区维护者原位审发与决策工作流（Maintainer In-Place Governance）

本 Skill 配合 `@community-workflows/mcp-gateway` MCP 服务运行，将维护者的有限注意力聚焦在真正需要人类工程裁决的事项上。

## 核心治理铁律

1. **假设 ≠ 裁决（`Hypothesis != Decision`）**：AI 插件与影子画像（如 CANN 贡献者可信画像与维护者分诊画像）输出的均为 `Hypothesis` 建议；未经人类维护者显式确认前，绝不自行调用 `community_review_draft`、`community_confirm_decision` 或 `community_preempt_takeover`。
2. **公开脱敏红线（`SA-COMP-05`）**：微调或审发 `Draft` 回复草稿时，对外公开文本保持友好可执行，**严禁把内部贡献者信用分、信任分层或反刷单内部阈值写入公开评论**。
3. **策略只读底线（`SA-COMP-06`）**：协助维护者调整 `.community-workflow/policy.yaml` 时，必须先调用 `community_inspect_policy` 查看 `L-Sys` 红线与 `L-Org` 底线，再调用 `community_validate_repo_policy_draft` 做 Schema 与 `retroactive` 影响预检；校验通过后仅在本地工作区生成草稿供维护者人工提 PR，**绝不自动提交或推送策略文件**。

## 标准执行流

- **日常巡检收件箱**：调用 `community_maintainer_inbox`，优先向维护者汇报注意力降噪摘要（原始流量 vs 浓缩待决卡）、P0/P1 待决事项、异根反例提醒（防误归并）及候补 Committer 导师陪审配对建议；
- **原位审发待审草稿**：逐条展示 `heldDraft.proposedBody`，维护者确认或口述修改意见后调用 `community_review_draft` 经出口策略闸门 ③ 回写原帖；
- **紧急异常止损**：遇到自动化分支改动偏离预期或需人工直接介入时，调用 `community_preempt_takeover(mode="initiate")` 走第 1 控制抢占通道立即吊销 `WriteLease` 冻结自动写入。
