---
name: community-contributor-collab
description: 面向开源社区外部贡献者与日常开发者的原位协同 Skill。在用户准备向社区仓库提交 Issue、推送 PR、查询在途等待进度或排查本人 PR 的 CI 门禁失败时调用 @community-workflows/mcp-gateway 工具集，实现提交前仓规预检、敏感密钥自查、在途查重避撞与相邻开放 GoalTicket 导流。
---

# 社区贡献者原位协同工作流（Contributor In-Place Collaboration）

本 Skill 配合 `@community-workflows/mcp-gateway` MCP 服务运行，帮助贡献者在不离开当前 IDE / Coding Agent 的前提下一次交齐高质量贡献，避免盲目等待或重复撞车。

## 标准协同步骤

1. **确认身份与拉取生效仓规契约**
   - 调用 `community_whoami` 核实当前 GitCode 登录身份与目标仓库；
   - 调用 `community_get_precheck_contract` 拉取目标受保护主干分支生效的公开只读契约快照（必填模板项、按目录挂载的 `enforced / advisory` 设计规格 SDD 与必测 `npu:*` 标签）。
2. **提交 Issue / 推送 PR 前必做原位预检与避撞**
   - 采集拟提交的标题、描述、本地改动路径（`git diff --name-only`）与新增代码行（`git diff -U0`），调用 `community_precheck_submission`；
   - 若存在 `blocking` 项（如缺 CANN 环境版本、未关联目标 Issue、命中硬编码密钥或敏感文件），**先在本地协助用户补齐或移除凭据**，再发起远端提交；
   - 若 `collisions` 命中已确认的同根 `Decision` 或高重叠在途 PR，向用户展示 `redirectGoalTicket`，优先建议认领相邻开放 `GoalTicket` 的缺失交付（如补充回归测试），避免无效重复跑 CI。
3. **非刷屏进度查询与门禁故障原位修复**
   - 用户询问“我的 PR 为什么还没合入 / 卡在哪”时，调用 `community_my_work_status`，直接告知透明等待原因、差额审批角色与缺失实机回执，**不要去原帖重复发评论催办**；
   - 当本人 PR 出现门禁失败时，调用 `community_diagnose_my_pr_ci` 读取 `gate-rules-db` 脱敏归因与涉事文件，结合挂载的目录 SDD 规格在本地工作区修复并运行单测。
