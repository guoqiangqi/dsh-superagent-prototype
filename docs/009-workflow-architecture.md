# 009 Community Workflow & System Architecture

本文档定义 `dsh-superagent` 面向 GitHub 与 GitCode 双平台的完整社区研发协作流程、权限矩阵、配置边界以及对应的系统分层架构与插件体系。

---

## 1. 完整业务流程设计

系统将**生命周期事件驱动的自动化动作**与**评论区显式 `@superagent` 交互**严格解耦：
- **非 `@` 评论静默原则**：在 GitHub / GitCode 的 Issue 与 PR 评论区，不 `@superagent` 的普通人类讨论**不会**触发任何回复或自动建单；
- **阶段可跳过原则**：各阶段非强制串行，例如任意阶段创建者、责任人或管理员均可通过 `@superagent 关闭 / 拒绝` 终止 Issue 或 PR（且豁免规范检查门禁）。

```mermaid
flowchart TD
  A["开发者提交 / 编辑 Issue"] --> B["自动触发 Issue 规范检查<br/>(IssueCheckDispatch)"]
  B -->|"未通过: 打失败 Tag + 评论提示"| A
  B -->|"通过: 切通过 Tag"| C["自动分诊<br/>(WorkflowDispatch.triageIssue)"]
  C --> C1["匹配模块维护人<br/>Label → 模板/语义模块 → 根 MAINTAINERS(可选) → 按平台兜底"]
  C1 --> C2["全部指派到 Assignees<br/>并评论 @ 全部负责人"]
  C2 --> D["需求讨论与方案设计阶段"]
  D -->|"创建者 @superagent 解释/分析"| D1["只读 explain 工单"]
  D -->|"责任人/管理员 @superagent 方案"| D2["只读 design 工单"]
  D -->|"责任人/管理员 @superagent 转派 @xxx"| C2
  D -->|"创建者/责任人/管理员 @superagent 关闭"| END1["关闭 Issue"]
  D -->|"责任人/管理员 @superagent 启动开发"| E["代码开发工单 (code)<br/>自动编码、提交并开 PR<br/>正文关联 Fixes #N 且复制责任人"]
  EXT["外部/直接提交 PR"] --> F["自动 PR 分诊 (triagePull)<br/>按改动路径匹配全部命中模块维护人"]
  E --> G["自动代码 Review (ReviewDispatch)<br/>同步 Review 意见与行内评论"]
  F --> G
  G --> H["PR 交流与迭代阶段"]
  H -->|"责任人/管理员 @superagent 修改/优化"| H1["复用/引导原 code 工单<br/>(无写权限外部 Fork PR 自动降级为 Patch 建议)"]
  H1 --> G
  H -->|"创建者/责任人/管理员 @superagent 拒绝"| END2["仅关闭 PR<br/>关联 Issue 保持 Open"]
  H -->|"责任人/管理员 @superagent 合入"| I{"CI 门禁校验<br/>(requireCiForMerge)"}
  I -->|"失败 / 运行中"| H
  I -->|"通过 / 关闭门禁"| J["合并 PR 并自动关闭关联 Issue (completed)"]
```

---

## 2. 角色与权限矩阵

| 操作 | 管理员（`allowed` 终极介入账号） | 有效责任人（平台已分配 Assignee 且非越权外部作者） | `MAINTAINERS` 维护人（未分诊时） | Issue / PR 创建者（非责任人） | 其他人 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Issue：`explain`（解释/分析）** | 允许（豁免检查） | 允许 | 仅在分配后 | 允许（需检查通过） | 拒绝 |
| **Issue：`design`（方案设计）** | 允许（豁免检查） | 允许 | 仅在分配后 | 拒绝 | 拒绝 |
| **Issue：`code`（启动代码开发）** | 允许（豁免检查） | 允许 | 仅在分配后 | 拒绝 | 拒绝 |
| **Issue：`assign`（转派/指定负责人）** | 允许（豁免检查） | 允许 | 允许 | 允许 | 拒绝 |
| **Issue：`close`（关闭 Issue）** | 允许（豁免检查） | 允许 | 允许 | 允许（豁免检查） | 拒绝 |
| **PR：`explain / design / code`** | 允许 | 允许 | 仅在分配后 | 拒绝 | 拒绝 |
| **PR：`assign`（转派）** | 允许 | 允许 | 允许 | 拒绝 | 拒绝 |
| **PR：`reject`（关闭 PR，不关 Issue）** | 允许 | 允许 | 允许 | 允许（撤回自己的 PR） | 拒绝 |
| **PR：`merge`（合入 PR 并关关联 Issue）** | 允许（受 CI 门禁） | 允许（受 CI 门禁） | 仅在分配后 | 拒绝 | 拒绝 |

关键约束：
1. **平台指派强校验**：`GithubForge.addAssignee` 与 `GitcodeForge.addAssignee` 均会校验 API 返回体中的 `assignees` 列表；若平台静默拒绝指派（如账号无仓库协作权限），系统**不会**把该账号视为有效责任人，并明确评论提示指派失败。
2. **终极介入账号**：看板 `Policy > 来源策略` 中各平台配置的「终极介入 / 管理员账号」（`policy.sources.<github|gitcode|feishu>.allowed`）在 GitHub、GitCode、Feishu 上均拥有最高介入权，任何阶段均可 `@superagent` 直接指挥。
3. **分诊回退链**：
   - **PR**：改动路径命中全部模块维护人（`prByPath=true`）→ 标签命中全部模块维护人 → 根级 `MAINTAINERS`（`fallbackToRoot=true` 时）→ 看板对应平台兜底负责人（`workflow.fallback.github` / `workflow.fallback.gitcode`）。
   - **Issue**：标签命中全部模块维护人 → 模板 `所属模块`/`Module` 字段与标题关键词匹配 → 模型语义分类匹配 → 根级 `MAINTAINERS`（可选）→ 看板对应平台兜底负责人。

---

## 3. 系统架构与插件分层

```mermaid
flowchart TB
  subgraph Plugins["Cordis 插件层 (可独立启停)"]
    P_GH["github-watch<br/>src/plugins/github-watch/github.ts"]
    P_GC["gitcode-watch<br/>src/plugins/gitcode-watch/gitcode.ts"]
    P_FS["feishu-watch<br/>src/plugins/feishu-watch/feishu.ts"]
    P_IC["issue-check<br/>src/plugins/issue-check/plugin.ts"]
    P_RV["review + reviewer ×3<br/>src/plugins/review/plugin.ts, reviewer.ts"]
  end

  subgraph App["应用编排层 (src/app/)"]
    RT["Runtime 组合根<br/>runtime.ts"]
    IC_D["IssueCheckDispatch<br/>issue-check-dispatch.ts"]
    WF_D["WorkflowDispatch<br/>workflow-dispatch.ts"]
    RV_D["ReviewDispatch<br/>review-dispatch.ts"]
    CFG["Settings / Setup / HTTP<br/>settings.ts, setup.ts, http.ts"]
    SES["Sessions & Tools<br/>sessions.ts, tools/"]
  end

  subgraph Core["领域核心与执行器 (src/core/, src/executor/)"]
    ENG["Engine / Tickets / Queue<br/>core/engine.ts"]
    EXE["DshExecutor<br/>executor/dsh.ts"]
    WF_PURE["纯规则引擎<br/>workflow/task.ts"]
  end

  subgraph Hosting["统一代码托管抽象层 (src/hosting/)"]
    REG["ForgeRegistry & Forge 契约<br/>forge.ts"]
    GH_F["GithubForge<br/>github-forge.ts (gh CLI)"]
    GC_F["GitcodeForge<br/>gitcode-forge.ts (API v5)"]
  end

  subgraph Infra["基础设施与客户端"]
    ENV["worker-bin / worker-gitconfig<br/>infra/environment.ts"]
    DB["SQLite Store & KV<br/>app/store.ts, kv.ts"]
    UI["Web 管理看板<br/>src/client/*.tsx"]
  end

  P_GH & P_GC & P_FS --> RT
  P_IC --> IC_D
  P_RV --> RV_D
  RT --> IC_D & WF_D & RV_D & ENG & EXE & CFG & SES
  WF_D --> WF_PURE
  IC_D & WF_D & RV_D --> REG
  REG --> GH_F & GC_F
  EXE --> ENV
  RT --> DB
  UI <--> CFG
```

### 核心模块与插件职责

| 层级 | 模块 / 插件 | 职责说明 |
| --- | --- | --- |
| **Source 插件** | `github-watch` / `gitcode-watch` / `feishu-watch` | 轮询各平台事件；GitHub/GitCode 自动触发规范检查、分诊、PR Review，仅将 `@superagent` 评论委托给 `WorkflowDispatch`，普通评论静默 |
| **能力插件** | `issue-check` | 提供 Issue 规范性检查模型调用服务；默认继承 DSH 默认模型（回退到 `eval/executor` 模型） |
| **能力插件** | `review` + `reviewer` | 注册 Correctness / Security / Maintainability 评审专家；由 `ReviewDispatch` 按 `pr_bound` / `head_advanced` 调度，支持继承 DSH 默认模型 |
| **应用调度层** | `WorkflowDispatch` / `IssueCheckDispatch` / `ReviewDispatch` | 全部依赖 `ForgeRegistry`，零平台分支；一套代码同时驱动 GitHub 与 GitCode，支持双活与单平台运行 |
| **统一托管层** | `Forge` / `ForgeRegistry` / `GithubForge` / `GitcodeForge` | 封装 Issue/PR 读取、评论、标签、指派校验、CI 状态检查（`checkStatus`）、合并、文件/目录读取与 Review Worktree |
| **执行与隔离层** | `DshExecutor` / `Sessions` / `environment.ts` | 每个工单独立 worktree 与 Worker Session；凭据统一收口在 `stateDir` 下的 `worker-gitconfig` / `worker-bin` / `gitcode-auth`，不污染仓库局部 `.git/config` 与模型上下文 |
| **管理看板** | `src/client/*` | 提供 Sources（双平台配置与脱敏 Token）、Policy（按平台分诊兜底、CI 合入开关、管理员介入名单）、Execution（默认代码托管平台切换 `defaultForge`）、Review、Issue Check、Prompts 配置界面 |

---

## 4. 看板配置项精简说明

随着上述完整流程确立，以下旧版冗余配置已从看板界面移除（Schema 中保留向后兼容默认值以兼容历史数据）：
- **已移除 UI**：`Policy > 维护者确认` 三开关（`maintainer.accept / implement / merge`）——已由「角色权限矩阵 + `requireCiForMerge`」完整替代，避免责任人发起操作后还需二次回复"确认"的冗余阻塞；
- **已移除 UI**：GitHub / GitCode 来源策略中的旧「准入表（Admission Table）」——GitHub / GitCode 评论区人类讨论已严格收敛为仅响应 `@superagent`，飞书群聊保留独立准入表；三平台均保留「评论可以成为候选的机器人（`bots`）」名单，名单内机器人评论经 `Policy.machineGate` 作为推断候选进入评估，不会误触发人类工作流；
- **新增 / 拆分配置**：
  - `Policy > 分诊与工作流`：按平台拆分 **GitHub 兜底负责人** 与 **GitCode 兜底负责人**，新增 **无匹配模块回退到根级 MAINTAINERS** 与 **合入 PR 前要求 CI 通过** 开关；
  - `Policy > 来源策略`：GitHub / GitCode 名单升级为 **终极介入 / 管理员账号**；
  - `Execution`：新增 **默认代码托管平台（`defaultForge`）** 显式切换开关。
