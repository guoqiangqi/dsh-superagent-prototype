# 示例样例说明

每个示例 JSON 包含 `description`、`input`（可直接传给工具 `community_recommend_triage_assignees`）和 `expected`（预期断言要点）：

| 文件 | 覆盖场景 | 验证核心 |
|---|---|---|
| [01-issue-burnout-avoidance.json](01-issue-burnout-avoidance.json) | Issue 分诊（`I1`） | 专家近 2 日处理 30 单触发防过载降为 `C` 档；同模块近 2 日 0 单 Committer 升至 `A` 档首推 |
| [02-issue-unlabeled-hybrid.json](02-issue-unlabeled-hybrid.json) | 无标签口语化 Issue（混合模式） | 缺标签时触发大模型模块推断 + 原文引用校验（或关键词回退），再走确定性打分 |
| [03-pr-changed-files-self-review.json](03-pr-changed-files-self-review.json) | PR 派审（`P5`） | `changed_files` 路径精确匹配；硬规则排除 PR 作者本人；优先避开高待审 PR 队列 |
| [04-high-potential-backup.json](04-high-potential-backup.json) | 正式 Committer 全员饱和/休假 + 观察期陪审 | SIG Maintainer 兜底升级主责 + `candidate_committers` 导师优先与非计票 `co_reviewers` 配对 |
| [05-owners-yaml-cold-start.json](05-owners-yaml-cold-start.json) | 仅传 `sig-info.yaml` 冷启动 | 校验纯标准库解析 CANN SIG YAML，且无画像数据的正式维护者不被丢弃而是标注 `profile_missing` |
