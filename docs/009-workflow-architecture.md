# 009 Community Workflow & System Architecture

本文档定义 `dsh-superagent` 面向 **GitHub 与 GitCode 双平台**、支持 **单仓核心引擎与多仓库社区统一托管** 的完整社区研发协作流程、前置治理与安全规范、角色权限矩阵、系统分层架构及插件配置体系。

---

## 1. 完整社区研发协作与治理全流程

系统遵循四项核心设计原则：
- **前置短路减负原则（Short-Circuit）**：在进入高成本的规范检查、分诊、多专家 AI Review 或 CI 算力之前，依次执行低成本的安全风控、查重归并与前置门禁；命中拦截或自动关闭时直接短路后续流程。
- **非 `@` 评论静默原则**：在 GitHub / GitCode 的 Issue 与 PR 评论区，不 `@superagent` 的普通人类讨论**不会**触发任何回复或自动建单。
- **阶段可跳过原则**：各阶段非强制串行，任意阶段创建者、责任人或管理员均可通过 `@superagent 关闭 / 拒绝` 终止 Issue 或 PR（且豁免规范检查门禁）。
- **失败放行原则（Fail-Open）**：所有辅助治理插件（风控、查重、首响、打标、PR 门禁、CI 诊断）在遇到模型不可用或瞬时接口异常时均默认放行并记录日志，不阻断社区正常研发协作。
- **公开评论脱敏原则**：对外评论保持中性、友好且可执行，仅展示整改项与放行标签（`guard-override` / `dedup-override`），**绝不在公开评论区暴露内部开发者信用分、信任分层或精确滑窗频控阈值**（此类明细仅在内部管理看板展示给维护者）。

```mermaid
%%{init: {'theme': 'neutral', 'flowchart': {'curve': 'stepAfter'}}}%%
flowchart LR
  subgraph IssueFlow["一、Issue 准入、整改与分诊协作链路"]
    direction TB
    IN_I["提交 / 编辑 Issue"] --> G_I["① 安全风控与开发者画像 (intake-guard)"]
    G_I -->|"Prompt 注入 / 垃圾 / 频控<br/>(可加 guard-override 放行)"| STOP_G["打 needs-human-review 隔离<br/>短路后续所有 LLM 流程"]
    G_I -->|"放行"| D_I["② 前置查重与归并 (intake-dedup)<br/>(可加 dedup-override 放行)"]
    D_I -->|"高置信 duplicate / consolidate"| STOP_D["标 duplicate / 归并摘要至主单<br/>自动关闭并短路"]
    D_I -->|"accept / related"| CHK["③ Issue 规范检查 (issue-check)"]
    CHK -->|"未通过: 打 issue-check-failed"| IN_I
    CHK -->|"通过: 切 issue-check-passed"| VER["④ 有效性验证与首响 (issue-verify / auto-responder)<br/>先完成有效性核验（只读源码归因 · 可选沙箱复现）<br/>核验未通过/待补证则停留在贡献者侧，不提前分诊、不打扰维护者"]
    VER -->|"needs_more_info / invalid"| IN_I
    VER -->|"valid（自动清理旧裁决标签）"| RESP["⑤ 打标与分诊分流 (issue-triage-label + triageIssue)<br/>MAINTAINERS 路由指派（指派失败自动推送维护者/Committer 待决改派）<br/>文档类 Issue 推送「文档类自动修复 · 启动审批」，非文档类说明暂不自动启动"]
    RESP -->|"文档类审批通过 (startAssistedFix)"| T_CODE
    RESP --> MNT["⑥ @superagent 交互协作<br/>先过 guardComment (防注入/隔离拦截/频控)<br/>再按角色权限矩阵校验"]
    MNT -->|"创建者/负责人: 解释"| T_EXP["只读 explain 工单"]
    MNT -->|"负责人/管理员: 方案"| T_DES["只读 design 工单"]
    MNT -->|"负责人/管理员: 转派 @xxx"| RESP
    MNT -->|"创建者/负责人/管理员: 关闭"| END_I["关闭 Issue"]
    MNT -->|"负责人/管理员: 启动开发"| T_CODE["代码开发工单 (code)<br/>自动编码、提交并开 PR"]
  end

  subgraph PRFlow["二、PR 门禁、评审、CI 自愈与合入链路"]
    direction TB
    EXT["外部 / Agent 提交 PR"] --> G_P["① 安全风控与开发者画像 (intake-guard)<br/>→ ② PR 查重关联 (intake-dedup)"]
    G_P -->|"拦截 / 高置信重复 PR<br/>(可加 guard-override / dedup-override 放行)"| STOP_P["打 needs-human-review / duplicate<br/>隔离并暂缓自动评审"]
    G_P -->|"放行"| PRC["⑥ PR 前置规范门禁 + 冲突预警 (pr-check)<br/>描述/关联Issue/密钥/DCO/并发冲突<br/>(受限画像强制严控)"]
    PRC -->|"Draft PR"| HOLD["静默暂缓 (无失败标签/不跑评审)<br/>待 Ready for review 重检"]
    PRC -->|"未通过且阻断"| STOP_PRC["打 pr-check-failed<br/>短路跳过多专家评审"]
    PRC -->|"通过 (Bot PR 自动豁免)"| TP["自动 PR 分诊 (triagePull)<br/>按改动路径指派模块维护人"]
    TP --> REV["⑦ 多专家自动 Code Review<br/>Correctness / Security / Maintainability"]
    REV --> ITER["⑧ PR 迭代与 CI 收敛"]
    ITER -->|"新 CI 失败事件"| CID["CI 自动诊断 (ci-doctor · gate-rules-db 440规则)<br/>三分类: 抖动自动 Re-run / 代码报错唤醒自愈<br/>工程或硬环境故障不重跑并提示 CI 维护者"]
    CID --> ITER
    ITER --> MNT_P["⑨ PR @superagent 交互协作<br/>先过 guardComment (防注入/隔离单拦截/滑窗频控)<br/>再按 PR 角色权限矩阵校验"]
    MNT_P -->|"创建者/负责人/维护者/管理员: 解释/方案"| H0["只读 explain / design 工单"]
    MNT_P -->|"负责人/维护者/管理员: 修改/优化"| H1["复用/引导 code 工单迭代修改<br/>(外部无权限 Fork 降级为 Patch 建议)"]
    H1 --> REV
    MNT_P -->|"负责人/维护者/管理员: 转派 @xxx"| TP
    MNT_P -->|"负责人/维护者/管理员: 关闭关联 Issue"| END_I_PR["关闭关联 Issue"]
    MNT_P -->|"创建者/负责人/维护者/管理员: 拒绝"| END_PR["仅关闭 PR (保留关联 Issue)"]
    MNT_P -->|"负责人/管理员: 合入"| CI_G{"CI 门禁校验<br/>(requireCiForMerge)"}
    CI_G -->|"通过 / 未开启"| MERGE["合并 PR + 自动关闭关联 Issue<br/>幂等累加作者 prsMerged 信用分"]
  end

  subgraph BgGov["三、后台长尾治理与量化运营"]
    direction TB
    BG["⑩ 后台周期治理与观测"] -.-> STALE["僵尸单巡检 (stale-lifecycle)<br/>两阶段提醒 → 宽限期自动关闭<br/>期间有人工动态自动 unstale 摘标"]
    BG -.-> RPT["社区运行周报 & 多仓 ROI 看板<br/>(community/insights & community/overview)"]
  end

  %% 三列横向排布：左 IssueFlow → 中 PRFlow → 右 BgGov
  T_CODE --> REV
  PRFlow ~~~ BgGov
```

### 1.1 全局流程与角色协同总览图

下图从**外部开发者 / 贡献者**、**SuperAgent 自动化治理与执行层**、**仓库维护者 / 模块负责人**与**社区管理者 / 平台管理员**四个角色视角，展示各角色与 12 项关键治理/检查/执行能力的协同链路及主会话统一可观测同步机制：

```mermaid
flowchart TD
  subgraph DEV["外部开发者 / 贡献者（Author & Bystander）"]
    D1["提交 Issue / PR & 编辑补全模板"]
    D2["受限 @ 智能体（explain / close / reject / stop）"]
    D3["响应门禁修复 / 互动保活解除 stale"]
  end

  subgraph AGENT["SuperAgent 自动化治理与执行层（GitHub / GitCode / Feishu 统一引擎）"]
    A1["1. intake-guard：信用动态限流 / 反垃圾 / 注入隔离"]
    A2["2. intake-dedup：FTS5+LLM 语义查重（自动关单/关联提示）"]
    A3["3. issue-check：模板结构校验 + blockAccept 门禁"]
    A4["4. issue-verify & auto-responder：AI 核验 + 脱敏沙箱复现 + 首响"]
    A5["5. issue-triage-label & workflow-triage：智能打标 + MAINTAINERS 路由"]
    A6["6. WorkflowDispatch：8 类 @ 意图识别 + 角色鉴权"]
    A7["7. DshExecutor Worker：隔离 worktree 编码/单测/提 PR + steer 追问"]
    A8["8. pr-check：diff 密钥扫描 / 敏感文件 / 并发冲突预警 / 阻断评审"]
    A9["9. ReviewDispatch：同提交去重 + 3-Agent 独立评审"]
    A10["10. ci-doctor + gate-rules-db（440 规则）：抖动重跑 / 唤醒自愈 / 工程告警"]
    A11["11. requireCiForMerge 合入 + 自动关 Fixes #N + 信用升级"]
    A12["12. stale-lifecycle：两阶段预警 → 互动 unstale / 到期自动关闭"]
  end

  subgraph MAINT["仓库维护者 / 模块负责人（MAINTAINERS & Assignee）"]
    M1["隔离区安全穿透排查 / 添加 override 豁免"]
    M2["确认核验结论 / 转派负责人 / 委派 design 与 code / 随时 stop"]
    M3["复核 3-Agent Review / 接管 CI 工程故障 / 批准 @ 合入"]
  end

  subgraph ADMIN["社区管理者 / 平台管理员（policy.allowed & 控制面板）"]
    G1["Web 面板热更新策略与插件 + CommunityManager 多仓隔离"]
    G2["全阶段管理员兜底干预（无 Assignee / 紧急处置）"]
    G3["Main Session 统一事件同步 & communityInsights 洞察大盘"]
  end

  D1 --> A1
  A1 -- "注入/频控拦截" --> M1
  A1 -- "放行" --> A2
  A2 -- "重复自动关闭" --> D3
  A2 -- "放行/关联" --> A3
  A3 -- "未通过：引导整改 & blockAccept" --> D1
  A3 -- "通过（时间线保序发布）" --> A4
  A4 --> A5
  A5 --> M2

  D2 --> A6
  M2 --> A6
  G2 --> A6
  A6 -- "越权拒绝 / 空指令引导" --> D2
  A6 -- "授权 design / code / explain" --> A7
  A7 -- "自动提 PR（Fixes #N）" --> A8
  D1 -- "外部提交 PR" --> A8

  A8 -- "密钥/规范失败：阻断评审" --> D3
  A8 -- "通过（含并发冲突提醒）" --> A9
  A9 --> M3
  A10 -- "代码报错：wakeWorker 自愈" --> A7
  A10 -- "工程/配置故障" --> M3

  M3 -- "@ 合入" --> A11
  G2 -- "@ 合入" --> A11
  A11 -- "关闭关联 Issue & 升级信用" --> D3
  A12 -- "stale 预警" --> D3
  D3 -- "回复自动 unstale" --> A12

  G1 -. "热生效配置" .-> AGENT
  A1 -. "governance_report" .-> G3
  A6 -. "workflow_relay" .-> G3
  A9 -. "review_summary" .-> G3
  A10 -. "CI 诊断上报" .-> G3
  A12 -. "巡检上报" .-> G3
```

### 1.2 开源社区全生命周期角色能力图谱（四角色 × 五阶段）

> 可直接在浏览器打开离线交互版图谱：[community-workflow-architecture.html](./community-workflow-architecture.html)（支持按角色高亮泳道、点击任意节点查看工具与门禁详情、切换权限矩阵与明暗主题）。

下表将四大角色在社区全生命周期五个阶段中的职责边界、关键动作与协同接口做结构化展开：

| 角色泳道 | ① 提报与准入门禁 | ② 核验、打标与分诊 | ③ `@` 协作与自动开发 | ④ PR 治理、评审与 CI | ⑤ 合入闭环与持续巡检 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **外部开发者 / 贡献者**<br/>（Issue/PR 作者、旁观者） | 提交 Issue/PR；若缺模板或触发频控，按指引编辑原文触发自动复检 | 阅读查重关联提示、AI 源码归因与自助排查方案，补充缺失上下文 | 作者可 `@` 请求 `explain`、`close`、`stop`（PR 下可 `design`）；越权 `code` 或旁观者操作被拒 | 按 `pr-check`/CI 报错修复重推；可 `@ 拒绝` 自撤回 PR，**严禁自合 `merge`** | 收到 `stale` 预警后回复评论自动摘标保活；PR 合入累积信用晋升 `trusted` |
| **SuperAgent 自动化引擎**<br/>（7 大治理插件 + Worker + 3-Agent 评审团） | `intake-guard`（信用动态限流/注入隔离）→ `intake-dedup`（查重关单/关联）→ `issue-check`（模板校验 + `blockAccept`） | `issue-verify`（AI Hypothesis + 脱敏沙箱复现）+ `auto-responder` 合并首响 → `issue-triage-label` + `MAINTAINERS` 自动指派 | `WorkflowDispatch` 8 类意图路由鉴权 → `DshExecutor` 隔离 worktree 编码/单测/提 PR（`Fixes #N`）、支持 `steer` 追问与 `stopTicket` 中止 | `pr-check`（diff 密钥扫描/并发冲突预警/阻断评审）→ `ReviewDispatch`（同提交去重 + 3-Agent 独立评审）→ `ci-doctor` + `gate-rules-db`（重跑/唤醒自愈） | `requireCiForMerge` 门禁合入 → 自动关关联 Issue → `recordMergedPull` 计信用；`stale-lifecycle` 两阶段巡检与 `unstale` 摘标 |
| **仓库维护者 / 模块负责人**<br/>（`MAINTAINERS` / Assignee） | 穿透 `needs-human-review` 隔离区安全排查；误判时添加 `guard-override` / `dedup-override` 豁免 | 复核 AI 核验结论做最终裁决；通过 `@ 转派给 @成员` 调整负责人，维护 `MAINTAINERS` | 掌握研发授权闸门：委派 `design` / `code`、多轮追问细化约束或随时 `@ 停止` 叫停 | 复核 3-Agent Review 结论（正确性/安全/可维护性）；接管 `eng_infra_fault` CI 工程故障 | 批准 `@ 合入` 或 `@ 拒绝`；为长期议题加 `pinned`/`security`/`keep-open` 豁免陈旧关闭 |
| **社区管理者 / 平台管理员**<br/>（`policy.allowed` + 控制面板） | Web 管理面板热配置风控限额、查重、模板、PR 门禁、CI 与 `stale` 策略；`CommunityManager` 多仓独立隔离托管 | 配置 `allowed` 终极介入白名单与各平台 `fallback` 兜底负责人，保障分诊零卡死 | 拥有全阶段兜底干预权（无 Assignee 或协作者权限受限时可直接委派开发与合入） | 通过 **Main Session** 低噪汇聚 `governance_report`、`workflow_relay`、`review_summary` 与异常告警 | 查看 `communityInsights` 洞察大盘（拦截率、节省算力、热点冲突文件、开发者信用分布）并支持手动 `stale sweep` |

### 1.3 核心工具与检查门禁能力清单（12 项）

| 阶段 | 工具 / 组件名称 | 能力定位 | 核心检查与执行能力 |
| :--- | :--- | :--- | :--- |
| **准入安全** | `intake-guard` | 安全阻断 | 开发者信用画像动态频控 + 反垃圾 + Prompt Injection 隔离（`needs-human-review`）+ 隔离区非维护者 `@` 静默拦截 |
| **语义查重** | `intake-dedup` | 去重收敛 | SQLite FTS5 本地语料检索 + LLM 判重；重复单自动打标关闭指向旧主单（防互关链），关联单输出上下文提示 |
| **规范门禁** | `issue-check` | 质量把关 | 解析 `.github/ISSUE_TEMPLATE` 表单，分段核对必填项与陈述矛盾，未通过时借 `blockAccept` 阻断无效派单 |
| **核验首响** | `issue-verify` & `auto-responder` | 先验证后分诊 | 只读源码定位 + 脱敏隔离沙箱复现（剥离环境变量与凭据，原始输出不外发）+ 知识库首响；**开启验证时必须 `verdict === 'valid'` 才进入打标与分诊**（复验通过自动清理旧裁决标签，核验未通过停留在贡献者侧补证，不向维护者发非决策知会） |
| **打标分诊** | `issue-triage-label` & `workflow-triage` | 自动路由与审批闭环 | 自动打 `kind/*`、`priority/*`、`area/*`、`good-first-issue`，按 `MAINTAINERS` 路由指派；**指派失败自动向维护者/Committer「待决审批」推送改派卡**；分诊完成后对**文档类 Issue**自动推送「文档类自动修复 · 启动审批」卡片（批准后直接拉起 `code-<N>` 修复 Worker），非文档类明确提示暂不自动修复 |
| **协同执行** | `WorkflowDispatch` & `DshExecutor` | 自主研发 | 8 类 `@` 意图识别鉴权 + 隔离 `git worktree` 编码/跑单测/提 PR + `engine.steer` 多轮追问 + `stopTicket` 实时中止 |
| **PR 门禁** | `pr-check` | 前置拦损 | 检查描述长度、Issue 关联、敏感文件、**代码 diff 新增行（`+`）硬编码密钥扫描（零明文回显）**与并发开放 PR 冲突预警，失败即阻断评审 |
| **多专家评审** | `ReviewDispatch`（3-Agent） | 深度审查 | 只读 `review-worktree` 并行运行 `Correctness` / `Security` / `Maintainability` 三视角评审，自动触发跨 `pr_bound`/`head_advanced` 同提交去重 |
| **CI 自愈** | `ci-doctor` + `@local/gate-rules-db` | 440 条规则 | 拉取脱敏 Actions 失败日志（含首轮快速失败），三路归因：`flaky_infra` 自动重跑 / `code_failure` 直接 `wakeWorker` 自愈 / `eng_infra_fault` 转维护者 |
| **生命周期** | `stale-lifecycle` | 队列整洁 | 分层阈值两阶段预警 → 宽限期自动关闭；人工互动自动 `unstale` 摘除 `stale` 并保留其余标签，豁免 `pinned`/`security`/`keep-open` |
| **评论体验** | `formatGovernanceReport` & `publishMarkedComment` | 统一规范 | 全部检查评论统一「标题 + 检查表 + 结论 + 详情 + 下一步建议」结构，并严格保持时间线因果顺序（存在后续评论时底部追加而非改写历史） |
| **管理控制面** | Web 面板 & Main Session & `CommunityManager` | 多仓可观测 | 乐观锁热更新全部策略插件、多仓独立 SQLite 隔离运行、低噪同步高价值事件至主会话与社区周报洞察大盘 |

---

## 2. 治理插件能力与规则规范

所有治理能力均采用**独立插件 + 独立开关（默认关闭）**设计，社区可按需分阶段启用。

### 2.1 开发者画像与安全风控网关（`intake-guard`）
- **开发者画像模型**（持久化于 `corpus.sqlite` 的 `developer_profile` 表）：
  - 基于历史 `issuesOpened`、`prsOpened`、`prsMerged`、`duplicates`、`checkFailures`、`spamHits`、`injectionHits` 动态计算 **信用分（0–100）** 与 **五级信任分层**：
    - `maintainer`（仓库维护者 / 管理员 / 显式信任名单，100 分）：豁免频控与垃圾启发式检查；
    - `trusted`（合入 PR ≥ 2 或信用分 ≥ 75 且零违规）：享有 **3×** 频控配额，豁免垃圾启发式检查；
    - `regular`（累计有效参与 ≥ 3 且信用分 ≥ 45）：享有 **1.5×** 频控配额；
    - `newcomer`（首次或低历史贡献者）：执行 **1×** 基础配额；
    - `restricted`（命中注入 ≥ 1、垃圾 ≥ 2 或信用分 < 25）：收紧至 **0.4×** 配额。
- **安全与频控规则**：
  - **Prompt Injection 防护与显式放行**：检测试图覆盖系统指令、套取密钥/系统提示词、绕过 CI/评审门禁的中英文攻击特征；命中后打 `quarantineLabel`（默认 `needs-human-review`）并阻断后续所有 LLM 环节，转交人工审核。维护者核验为误判时，可添加 `guard-override` 标签显式放行（与 `dedup-override` 一致，避免标签写入失败意外绕过隔离）。
  - **`@mention` 评论防护（`guardComment`）**：所有 `@superagent` 评论同样经过 Prompt Injection、垃圾与滑窗频控检查（且不虚增 `issuesOpened`/`prsOpened` 计数）；处于 `quarantineLabel` 隔离且未加 `guard-override` 的 **Issue / PR** 均禁止非维护者通过跟评 `@superagent` 绕过隔离。
  - **反垃圾灌水**：检测推广广告、多外链低技术密度、极短无意义噪音，命中后隔离并扣减画像信用分。
  - **双窗口滑动频控、公开脱敏与正向成长闭环**：按 10 分钟突发窗口（`burstLimitPerTenMin`）与 1 小时窗口（`rateLimitPerHour`）乘以画像倍率执行限流；对外频控/复核评论统一脱敏，不暴露内部信用分、分层或精确配额；PR 合入（Agent 自动合入或人工合入同步）后幂等累加作者 `prsMerged`，支持贡献者自动晋升至 `trusted`。

### 2.2 前置查重、归并与关联分析（`intake-dedup`）
- **四分类判定与确定性安全护栏**：
  - `duplicate`（高置信度完全重复）：Issue 标 `duplicate` 并自动关闭（`not_planned`），阻断 `issue-check` 与分诊；PR 默认保守模式（`autoCloseDuplicatePull=false`），仅标重复并暂缓自动评审，不误关 PR。
  - `consolidate`（高置信度同根因含增量信息，仅限 Issue → Open Issue）：提炼增量摘要追加评论至目标主 Issue，同时标 `duplicate` 并关闭当前次要 Issue。
  - `related`（相关但不重复）：发表关联上下文提示，不阻断后续流程。
  - `accept`（全新独立）：静默放行。
- **生产防误杀护栏**：
  - **严格锚定候选**：过滤 LLM 幻觉编号与自引用；中低置信度 `duplicate`/`consolidate` 自动降级为 `related` 不关单。
  - **同仓库串行队列**：同一仓库内并发到达的重复单串行判别，并实时 Write-through 入库，彻底杜绝“两条重复单互判双双关闭”。
  - **执行前目标单实时校验（`verifyLiveTarget`）**：关闭或归并前向平台实时 `forge.load(target)` 确认目标单最新状态；若目标单已关闭，自动将 `consolidate` 降级为 `duplicate` 或 `related`，避免向已关闭单追加评论。
  - **人工干预豁免与误杀统计**：带 `dedup-override` 标签直接豁免；被自动关闭后若由人工重新打开，记录 `reopened` 误杀指标且不再二次自动关闭。

### 2.3 Issue 有效性验证与分析、知识库统一首响与结构化打标
- **前置整改门槛**：`issue-verify`、`auto-responder` 与 `issue-triage-label` 均在 **`issue-check` 通过后**（或 `issueCheck.enabled=false` 时）才执行；未通过规范检查（`issue-check-failed`）的 Issue 须先由作者整改补全，不提前进入社区响应与分诊流程。
- **验证与分析（`issue-verify`，默认全部关闭、独立可配）**：
  - `verifyValidity`（默认 `false`）：基于仓库文档知识库（`README.md` / `SETUP.md` / `FAQ.md`）、历史已解决单、近期关联已合入 PR，对新 Issue 做实质有效性判定（`valid` → `confirmed`、`already_fixed` → `already-fixed`、`expected_behavior` → `question`、`out_of_scope` → `invalid`、`needs_more_info` → `needs-confirmation`）；
  - `sourceAttribution`（默认 `false`）：只读拉取 Issue 提及的疑似源码文件（最多 4 个），输出文件/函数级初步归因（不执行代码）；
  - `sandboxVerify`（默认 `false`）：在超时保护（`sandboxTimeoutSeconds`，默认 60s）下执行可配置的沙箱复现命令（`sandboxCommand`），输出「已复现 / 当前主干未复现」结论与脱敏日志摘要。
- **统一首响出口（`auto-responder`）**：
  - 当 **验证开启 + 首响开启** 时，`auto-responder` 接收验证结论与知识库资料，**合并输出一条完整首响评论**（上半段为有效性核验与归因，下半段为自助排查方案与参考来源），避免评论刷屏；
  - 当 **验证关闭 + 首响开启**（默认）时，无缝回退为轻量知识库/历史已解决单自动首响；当 **仅验证开启** 时，独立输出验证与归因评论。
- **结构化打标（`issue-triage-label`）**：
  - 自动补充结构化标签：`kind/bug` | `kind/feature` | `kind/docs` | `kind/question`、`priority/P0`~`P2`（严格词边界防误判）、`area/<module>`（先剥离 URL 防域名误提取，对齐 `MAINTAINERS` 与代码路径）、`good-first-issue`；
  - 若开启 `rootCauseHints` 且未启用深度验证分析，则为 Bug 单附带静态「缺陷初诊上下文」评论；若深度验证分析已输出源码归因，则**自动抑制**重复的静态初诊评论。

### 2.4 PR 前置门禁、并发冲突预警与 CI 自动诊断自愈
- **`pr-check`**：零 LLM 成本的确定性门禁，检查描述完整度、关联 Issue（可选）、敏感文件（`.env` / 私钥 / 凭据）与明文密钥阻断、DCO 签署（可选）、大 PR 拆分提示；同时利用 `corpus.sqlite` 的 Open PR `changedPaths` 倒排索引检测文件重叠，输出**并发 PR 冲突预警**，并与开发者画像联动（`restricted` 受限账号提交的 PR 附加风控提醒并在检查未通过时强制阻断评审；PR 命中 `intake-guard` 隔离时与 Issue 对齐打 `needs-human-review` 标签并拦截非维护者跟评 `@superagent`）。**Draft PR 静默暂缓，Agent 自身提交的 PR 自动豁免**；未通过且阻断时短路跳过所有路径触发的多专家 AI Review（含 `WorkflowDispatch` 触发的 `gatedReviewPull`）。
- **`ci-doctor`**：仅响应新入库（`res === 'stored'`）的 PR CI 失败事件，并将诊断指纹与 `headSha` 重跑额度持久化于 `plugin_cache`（重启不丢计数）；运行时可选自动接入 `@local/gate-rules-db`（`ctx.gateRules`，3 大类 / 31 小类 / 440 条门禁判据，优先日志精确命中 `via !== 'job'`，未安装或未命中时平滑回退内置正则），实现三分类精准分流：
  - `flaky_infra`（网络超时、502/503、镜像/依赖下载失败、Runner/NPU 设备抖动、GitCode 限流等可重试子类）：在 `maxReruns` 上限内自动调用 `forge.rerunFailedChecks` 触发重跑；
  - `code_failure`（编译、静态检查、LLT/冒烟测试、覆盖率等 `code` 14 小类）：提取错误特征、涉事文件与门禁规则说明，结合可选 LLM 给出修复建议；若为 Agent 提交的 PR 且开启 `autoWakeWorker`，携带 `gateHit` 精准根因唤醒执行器修复（Worker 同时可通过可选工具 `orchestrator_classify_gate_log` 零 Token 查规则库）；
  - `eng_infra_fault`（CI 脚本/配置错误、存量基线问题、OOM/磁盘满/依赖缺失等不可重试工程或硬环境故障）：不盲目重跑、不误唤醒代码 Worker，直接输出精准归因并提示 CI/工程维护者介入。

### 2.5 Issue & PR 生命周期防腐化巡检（`stale-lifecycle`）
- 后台按 `scanIntervalMinutes` 定时巡检全部托管仓库的 Open Issue 与 Open PR（受 `paused()` 与单次 `maxActionsPerRun` 保护，巡检前按 60s 冷却按需增量刷新语料），支持差异化阈值：
  - `issue-check-failed` 待补充单：默认 5 天提醒 / 10 天关闭；
  - 普通 Open Issue：默认 14 天提醒 / 21 天关闭；
  - Open PR：默认 14 天提醒 / 30 天关闭。
- **安全护栏与活跃摘标**：命中 `exemptLabels`（默认 `pinned`、`security`、`keep-open`）永久豁免；两阶段执行「① 打 `stale` 标签发提醒并回写本地语料 → ② 基于提醒时间 `warnedAt` 计算宽限期（`closeDays - warnDays`），并通过 `forge.load()` 实时复核最新 `updatedAt`」——若提醒后出现人工新动态则自动执行 **`unstale` 摘除 `stale` 标签**并清空提醒记录；若宽限期满仍无新动态才自动关闭。

---

## 3. 角色与权限矩阵

| 操作 | 管理员（`allowed` 终极介入账号） | 有效责任人（平台已分配 Assignee 且非越权外部作者） | `MAINTAINERS` 维护人（未分诊时） | Issue / PR 创建者（非责任人） | 其他人 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Issue：`explain`（解释/分析）** | 允许（豁免检查） | 允许 | 仅在分配后 | 允许（需检查通过） | 拒绝 |
| **Issue：`design`（方案设计）** | 允许（豁免检查） | 允许 | 仅在分配后 | 拒绝 | 拒绝 |
| **Issue：`code`（启动代码开发）** | 允许（豁免检查） | 允许 | 仅在分配后 | 拒绝 | 拒绝 |
| **Issue：`assign`（转派/指定负责人）** | 允许（豁免检查） | 允许 | 允许 | 允许 | 拒绝 |
| **Issue：`close`（关闭 Issue）** | 允许（豁免检查） | 允许 | 允许 | 允许（豁免检查） | 拒绝 |
| **PR：`explain / design`（解释 / 方案）** | 允许 | 允许 | 允许 | 允许 | 拒绝 |
| **PR：`code`（代码修改 / 优化）** | 允许 | 允许 | 允许 | 拒绝 | 拒绝 |
| **PR：`assign`（转派）** | 允许 | 允许 | 允许 | 拒绝 | 拒绝 |
| **PR：`reject`（关闭 PR，不关 Issue）** | 允许 | 允许 | 允许 | 允许（撤回自己的 PR） | 拒绝 |
| **PR：`merge`（合入 PR 并关关联 Issue）** | 允许（受 CI 门禁） | 允许（受 CI 门禁） | 仅在分配后 | 拒绝 | 拒绝 |
| **Issue / PR：`stop`（实时中止运行中工单）** | 允许（豁免检查） | 允许 | 允许 | 允许（己单） | 拒绝 |
| **隔离区穿透（`needs-human-review`）** | 允许安全穿透 | 需维护者/管理员 | 允许安全穿透 | 静默拦截 | 静默拦截 |

关键约束：
1. **平台指派强校验**：`GithubForge.addAssignee` 与 `GitcodeForge.addAssignee` 均会校验 API 返回体中的 `assignees` 列表；若平台静默拒绝指派（如账号无仓库协作权限），系统**不会**把该账号视为有效责任人，并明确评论提示指派失败。
2. **终极介入账号**：看板 `Policy > 来源策略` 中各平台配置的「终极介入 / 管理员账号」（`policy.sources.<github|gitcode|feishu>.allowed`）在 GitHub、GitCode、Feishu 上均拥有最高介入权，任何阶段均可 `@superagent` 直接指挥。
3. **分诊回退链**：
   - **PR**：改动路径命中全部模块维护人（`prByPath=true`）→ 标签命中全部模块维护人 → 根级 `MAINTAINERS`（`fallbackToRoot=true` 时）→ 看板对应平台兜底负责人（`policy.sources.<source>.fallback`）。
   - **Issue**：标签命中全部模块维护人 → 模板 `所属模块`/`Module` 字段与标题关键词匹配 → 模型语义分类匹配 → 根级 `MAINTAINERS`（可选）→ 看板对应平台兜底负责人。

---

## 4. 面向整个社区的多仓库系统架构与插件分层

系统采用 **「社区多仓库控制平面（`CommunityManager`）+ 嵌入式单仓库核心引擎（`Runtime`）+ 公共分析底座（`src/analysis/`）+ 独立 Cordis 插件生态（`src/plugins/`）」** 四层解耦架构。

```mermaid
flowchart TB
  subgraph ControlPlane["社区多仓库控制平面 (单进程 · 单端口统一托管)"]
    UI["Web 管理面板 (src/client/*.tsx)<br/>多仓切换器 · 社区总览/周报 · 12 个独立配置块"]
    MUX["统一 HTTP 路由器 (registerCommunityHttp)<br/>社区级 API + x-orchestrator-project 透明路由"]
    CM["CommunityManager (community-manager.ts)<br/>projects.json · 热增删启停 · 模板克隆 · 跨仓聚合"]
  end

  subgraph RepoEngine["单仓库核心引擎实例 × N (按 stateDir 完全隔离)"]
    RT["Runtime 核心引擎 (runtime.ts)<br/>default → <stateDir>/ · 其他 → <stateDir>/projects/<id>/"]
    DISP["应用调度层 (src/app/)<br/>CommunityDispatch · DedupDispatch · IssueCheckDispatch<br/>WorkflowDispatch · ReviewDispatch"]
    CORE["领域与执行核心 (src/core/, src/executor/)<br/>Engine · Tickets · Passes · Effects · DshExecutor · Sessions"]
  end

  subgraph Analysis["可复用公共分析底座 (src/analysis/)"]
    NORM["normalize.ts (清洗/中英分词/路径/错误/引用)"]
    RET["retrieve.ts (多信号评分与 RRF 融合)"]
    CORP["corpus.ts (独立 corpus.sqlite · WAL)<br/>FTS5 rowid 精确索引 · signal 倒排 · 画像 · 事件 · stale"]
    SYNC["sync.ts (启动免重建 · 水位线增量 · 断点续传回填)"]
    JUDGE["judge.ts (统一模型继承与结构化 JSON 调用)"]
  end

  subgraph Plugins["独立 Cordis 插件层 (src/plugins/* · 均支持独立打包与开关)"]
    P_SRC["Source 插件: github-watch · gitcode-watch · feishu-watch"]
    P_GOV["前置与治理插件: intake-guard · intake-dedup · auto-responder<br/>issue-triage-label · pr-check · ci-doctor · stale-lifecycle"]
    P_CORE["检查与评审插件: issue-check · review + reviewer ×3"]
  end

  subgraph Hosting["统一代码托管抽象层 (src/hosting/)"]
    REG["ForgeRegistry & Forge 契约 (forge.ts)"]
    GH_F["GithubForge (gh CLI · listPage · rerunFailedChecks)"]
    GC_F["GitcodeForge (API v5 · listPage)"]
  end

  UI <--> MUX
  MUX --> CM
  CM --> RT
  RT --> DISP & CORE
  DISP --> Analysis
  Plugins --> DISP & RT
  DISP --> REG
  REG --> GH_F & GC_F
```

### 4.1 社区多仓库统一托管机制
- **零迁移兼容**：`CommunityManager` 首次启动在 `<stateDir>/projects.json` 自动注册 `default` 项目并直接复用原 `<stateDir>`，已有单仓数据库、语料索引与配置无缝接管。
- **完全隔离的单仓引擎**：每个新增项目 `<id>` 分配独立目录 `<stateDir>/projects/<id>`（独立 `orchestrator.sqlite`、`corpus.sqlite`、工单目录与目录锁）及递增唯一 Cordis 服务名 `orchestrator:<id>:<seq>`（支持热重启/启停/修改仓库绑定零冲突），互不干扰。
- **模板克隆与热插拔**：通过 `POST /orchestrator/api/community/projects`（支持 `cloneFrom: "default"`）可在不重启服务的情况下热新增仓库项目并一键继承模型、规则与治理插件开关；通过 `PATCH /orchestrator/api/community/projects/:id` 支持在线重命名、启停以及**主仓/子仓 GitHub & GitCode 仓库绑定修改**；通过 `DELETE` 可动态卸载非默认项目。
- **透明路由**：所有既有单仓管理 API 自动读取 `x-orchestrator-project` 请求头（或 `?project=` 参数，默认 `default`）并转发到目标 `Runtime`，前端面板切换项目后直接复用全部单仓视图。

### 4.2 生产级本地语料库、持久化幂等与增量同步机制（`corpus.sqlite`）
- **写锁与性能隔离**：独立于主状态库 `orchestrator.sqlite` 运行在 WAL 模式；`corpus_fts`（SQLite FTS5，写入英文词元 + 中文 bigram）与 `corpus_item.rowid` 严格绑定，实现 $O(\log N)$ 删除与更新；`corpus_signal` 通过复合 B-Tree 索引精确反查文件路径、报错指纹与 `#number` 引用；`plugin_cache`（Schema `user_version = 4`）为 `intake-guard`、`auto-responder`、`issue-triage-label`、`pr-check`、`ci-doctor` 及 `profile-merged` 提供持久化指纹幂等缓存，杜绝 60s 轮询与服务重启导致的重复执行或重复计数。
- **解耦增量同步与启动免重建**：
  - **独立触发**：只要 `dedup`、`autoResponder`、`triageLabel`、`prCheck.conflictWarning`、`stale` 中任意一项启用（含面板运行时热开启），即自动启动后台同步并支持各插件按 60s 冷却按需调用 `ensureFresh()`，不再绑定 `dedup.enabled`；
  - **首次冷启动（`watermark = null`）**：先拉取最近更新第 1 页立即可用，记录 `backfillPage = 2` 并启动低频后台回填定时器（每 2 分钟步进最多 2 页，完成后自动停止）；
  - **热重启与日常运行**：复用磁盘持久化的 `corpus.sqlite`，60 秒冷却期内零请求，冷却期后仅按 `since = watermark`（UTC 归一化）增量拉取变更；新单到达时实时 Write-through 入库；
  - **容量有界与原地迁移**：同步后自动裁剪超出 `lookbackLimit` 的最老 `closed`/`merged` 条目（永久保留全部 `open` 条目）；Schema 升级（当前 `user_version = 4`）原地本地迁移，无需重拉远端 API。

### 4.3 核心模块与插件职责总表

| 层级 | 模块 / 插件 | 职责说明 |
| --- | --- | --- |
| **社区控制平面** | `CommunityManager`（`src/app/community-manager.ts`） | 托管多个隔离的 `Runtime` 引擎，提供项目注册表、热增删启停、模板克隆与全社区聚合总览 |
| **Source 插件** | `github-watch` / `gitcode-watch` / `feishu-watch` | 轮询各平台事件；GitHub/GitCode 自动触发前置治理、规范检查、分诊与 PR Review；仅 `@superagent` 评论委托给 `WorkflowDispatch` |
| **前置风控插件** | `intake-guard` | 开发者画像信用分层、差异化滑动窗口频控、反垃圾灌水与 Prompt Injection 隔离 |
| **查重归并插件** | `intake-dedup` | 基于混合多路召回 + LLM 精排执行重复关闭、增量归并与关联提示 |
| **提效辅助插件** | `auto-responder` / `issue-triage-label` | 历史已解决单与仓库文档自动首响；结构化打标（`kind/priority/area/good-first-issue`）与 Bug 根因初诊 |
| **PR 与 CI 插件** | `pr-check` / `ci-doctor` / `review` + `reviewer` | PR 前置规范门禁与并发文件冲突预警；CI 失败分类、Flaky 自动重跑与 Worker 自愈；多专家代码评审 |
| **生命周期插件** | `stale-lifecycle` | 定时巡检 Open Issue / Open PR / `issue-check-failed`，两阶段提醒与实时校验关闭 |
| **规范检查插件** | `issue-check` | 对照仓库 Issue 模板检查必填项并打 `issue-check-passed` / `issue-check-failed` |
| **公共分析底座** | `src/analysis/{normalize,retrieve,corpus,sync,judge}.ts` | 跨插件复用的文本清洗分词、RRF 混合召回、持久化 SQLite 索引、增量同步与统一模型调用 |
| **应用调度层** | `CommunityDispatch` / `DedupDispatch` / `IssueCheckDispatch` / `WorkflowDispatch` / `ReviewDispatch` | 统一依赖 `ForgeRegistry`，零平台硬编码分支，同时驱动 GitHub 与 GitCode |
| **统一托管层** | `Forge` / `ForgeRegistry` / `GithubForge` / `GitcodeForge` | 封装读写、评论、标签、指派强校验、分页增量拉取（`listPage`）、CI 状态检查与失败重跑（`rerunFailedChecks`）、合并与 Worktree |
| **执行与隔离层** | `DshExecutor` / `Sessions` / `environment.ts` | 每工单独立 worktree 与 Worker Session；凭据统一收口在 `stateDir` 隔离目录，不污染仓库与模型上下文 |

---

## 5. 配置体系、独立开关与可观测看板

### 5.1 独立配置块一览（均支持版本并发校验与独立保存）
- **核心协作块**：`sources`（GitHub / GitCode / Feishu 源配置，并统一维护各来源的 `maintainersFile` / `ownersFile` 路径，支持本仓相对路径及同平台外部社区仓库路径如 `org/community:sigs/ops/OWNERS@main`）、`policy`（规则、终极介入管理员名单、按平台分诊兜底、工作流遵循名单 `workflow.roster`、`requireCiForMerge`）、`eval`、`executor`（含 `defaultForge`）、`review`（选择遵循名单 `ownership` 及 3-Agent 开关）、`issueCheck`。
- **社区治理块（均含独立 `enabled` 开关，默认 `false`）**：
  - `dedup`（查重与归并开关、自动关闭/归并策略、本地语料索引上限 20–5000、`duplicateLabel`）；
  - `guard`（频控阈值、反垃圾、Prompt Injection 防护、自动信任来源名单 `trustRoster`、额外信任账号、隔离标签）；
  - `autoResponder`（首响模型、最多引用数、是否扫描仓库文档；以及默认关闭的 Issue 有效性验证 `verifyValidity`、只读源码归因 `sourceAttribution`、沙箱复现验证 `sandboxVerify` / `sandboxTimeoutSeconds` / `sandboxCommand`）；
  - `triageLabel`（自动优先级、`good-first-issue`、Bug 根因初诊开关）；
  - `prCheck`（关联 Issue、最小描述长度、敏感文件阻断、DCO、大 PR 阈值、冲突预警、失败阻断评审开关）；
  - `ciDoctor`（诊断模型、Flaky 自动重跑开关与上限、自动唤醒 Worker 自愈开关）；
  - `stale`（Issue / PR / `issue-check-failed` 各自提醒与关闭天数、豁免标签、巡检间隔与单次操作上限）。

### 5.2 统一管理与可观测看板（看监控与做配置分离）
- **概览页（`tab.overview`，纯监控观测视图）**：
  - **服务看板（默认）**：待处理工单、系统问题、过去 24 小时流量漏斗比例条、执行器并发负载进度条；
  - **社区看板**：6 项核心 KPI 指标卡、3 张 SVG 环形分布图（治理事件拦截分布 / 下游算力节省占比 / 待处理 Issue-PR 占比）、各插件 ROI 双轨柱状图、高频热点路径、开发者信任等级分布条与画像表、**本地历史语料库与运行统计**（6 维迷你 KPI 卡 + 分布条 +「立即同步 / 重建索引」）、`7d / 30d` 窗口切换及「立即巡检僵尸单」按钮。
- **设置页（`tab.settings`，3 大纯净配置维度）**：
  - **基础接入与核心引擎**：
    - `来源`：彻底解耦为 **「平台接入」**（仅配置 GitHub CLI / GitCode Token / 飞书机器人凭据与群）与 **「托管仓库」**（统一管理主仓与子仓的 GitHub/GitCode 绑定、语料对比柱状图、接入新仓库与热启停）；
    - `评估`（纯研判模式、研判模型、来源名单/准入矩阵与主动接单规则）；`执行`（并发上限、默认托管平台、工作区准备命令）。
  - **社区治理流水线**（全部 9 个治理阶段平级排列，并在顶部统一常驻交互式 **「治理流程」** 状态条，且各模块均提供一键 **「恢复推荐默认」**）：
    - `① 准入风控` → `② 查重与归并` → `③ 规范检查`（合并 Issue 规范检查 + PR 规范门禁）→ `[ ④ 验证与分析 | ④ 首响与打标 | ④ 分诊分流 ]` → `⑤ 代码评审` → `⑥ CI 诊断与自愈` → `⑦ 僵尸巡检`。
  - **系统与高级**：`提示词`、`部署`。

### 5.3 历史冗余配置清理说明
- **已移除 UI**：`Policy > 维护者确认` 三开关（`maintainer.accept / implement / merge`）已由「角色权限矩阵 + `requireCiForMerge`」替代；GitHub / GitCode 来源策略中的旧「准入表」已收敛为仅响应 `@superagent`（飞书群聊保留独立准入表；三平台保留 `bots` 候选机器人名单）。
