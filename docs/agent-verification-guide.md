# AI Agent 代码检查、服务验证与内容质量确认指导手册

- **文档定位**：面向执行代码评审、功能回归、服务上线前检查的 AI Agent 与工程人员的标准作业程序（SOP）。
- **核心目标**：沉淀多轮真实环境（GitHub + GitCode + SuperAgent `3082` + MCP Gateway `3088` + IDE/Web Sidebar）排障与回归验证的实战经验，建立**「行为正确性 × 内容合理性 × 边界安全性 × 真实交互体验」**四维闭环标准，彻底杜绝“单测全绿但线上出问题”的遗漏。

---

## 一、为什么过去会出现遗漏：8 大高频盲区复盘（举一反三）

在开展任何检查前，Agent 必须牢记以下 8 类真实踩过的坑，并在设计验证用例时主动举一反三：

| 盲区类别 | 真实典型遗漏案例 | 防漏铁律 |
| --- | --- | --- |
| **1. 只看 HTTP 200，不审返回内容** | 接口返回 `200 OK`，但公开评论泄露内部日志（“因权限限制改以评论通知”）；Prompt 引用了已废弃工具名（`community_preflight_check`）或硬编码 Demo PR `#18312`；已合入 PR 错标为 `P4` 而非 `P8` | **行为与内容必须双检**：除状态码/Schema 外，必须逐项检查自然语言正文、工具名引用、阶段编号、文案精炼度与脱敏合规 |
| **2. 只测默认单仓，忽略多仓与双平台隔离** | 隐藏“默认仓库”偏见；GitHub 与 GitCode 同名仓库（`owner/repo`）未报 400 歧义；SQLite 单列主键导致双仓互相覆盖；GitCode PAT 误访问 GitHub 仓未明确返回 `401`；`takeover` 接管冻结跨仓串扰 | **所有仓库平等**：必须同时覆盖无 repo 参数拒访、多仓聚合、跨平台 PAT 严格隔离、同名双平台歧义拒绝、复合 `(repo_key, ...)` 持久层隔离 |
| **3. 只测单次理想态，忽略时序、并发与冷重启** | Sidebar 刚输完 PAT 立刻切仓导致凭证丢失竞态；并发双击草稿审批触发重复评论；远端关闭/合入后待决草稿与人工接管残留；服务冷重启后内存态丢失或旧库迁移失败；并发拉取名册触发 GitCode `429` | **必须测动态生命周期**：覆盖快速连点/竞态、并发幂等、终态清理、服务冷重启恢复、缓存命中与写后失效 |
| **4. 只跑代码单测，忽略打包产物与公网网关** | Vitest 全绿，但 `tsdown` 打出的 `lib/client.js` 漏打依赖（如 `require("yaml")`）导致 Web 面板激活失败；新增前端模块（如 `alert-engine.mjs`）但公网 Nginx 正则未放行，线上返回 3 字节 `ok` | **产物与公网入口必验**：每次构建必查 `lib/client.js` 外部 `require` 白名单；每次发版必用公网 HTTPS 逐个拉取静态资源核对 `200` + `Content-Type` + 内容非兜底 |
| **5. 只测正常角色，忽略 4+1 角色越权与防投毒** | 贡献者可看到维护者内部反刷单/信誉分细节；`Candidate Committer` 越权拍板；`Committer` 越界修改 `OWNERS` 外目录；运行期插件直写 `spec_skill.*` / `criterion.*`；预检拦截密钥却把明文原样回显 | **负向安全矩阵必测**：按 `Contributor / Candidate Committer / Committer / Maintainer / Admin` 全角色跑正向与越权用例，验证 `SA-COMP-05` 脱敏与防投毒边界 |
| **6. 只测后端 API，忽略真实浏览器 DOM 渲染** | API 返回正常，但前端页面出现未翻译英文分类、裸插件 ID、点击卡片不展开/无激活态高亮、控制台报错，或单个跨平台仓库报错把整个工作台打白 | **端到端必须走真实渲染**：通过浏览器/DOM 自动化校验零 JS 报错、真实点击交互、卡片高亮、中文展示与局部故障容错 |
| **7. 只改主仓，忽略双仓同步与合规/文档契约** | 修改 `dsh-superagent-prototype` 后未镜像至 `community-agentic-workflows/superagent/`；新增类/模块破坏 `class-docs.spec.ts` / `docs.spec.ts`；破坏 `SA-COMP-01..09`；代码与 `docs/architecture.md` 命名漂移 | **双仓与契约零漂移**：必跑跨仓 `diff -rq`、`SA-COMP-01..09` 静态审计及设计文档关键命名核对 |
| **8. 只看“是否触发”，忽略状态真实性与防刷屏** | Gate ③ 实际把动作拦截进草稿箱，主会话却播报“已执行”；PR 提交未变时再次 `@review` 静默无回复；已关闭/已合入历史单混入新提交查重碰撞列表；同目标重复评论刷屏 | **核对真实状态跃迁与幂等**：动作描述必须与真实出口状态一致，无变化/重复触发必须有清晰可预期的幂等反馈 |

---

## 二、五层递进验证漏斗（强制执行顺序）

Agent 执行验证时，**必须按 Layer 0 → Layer 4 顺序逐层推进**；前一层存在阻塞性失败时，必须先定位修复，禁止跳过直接宣称验证通过。

### Layer 0 · 静态契约、合规红线与双仓一致性检查

在启动任何服务前，先验证代码静态质量与产物正确性：

1. **双仓镜像一致性（0 差异）**
   - 检查 `dsh-superagent-prototype` 与 `community-agentic-workflows` 对应目录：
     - `src` ↔ `superagent/src`
     - `tests` ↔ `superagent/tests`
     - `docs` ↔ `superagent/docs`
     - `packages/mcp-gateway/src` & `tests`
     - `extensions/community-collab-sidebar`
   - 要求：`diff -rq -x node_modules -x dist -x lib` 输出必须为空。
2. **合规与类型硬门禁**
   - 运行 `@community-workflows/policy-engine` 静态审计（`SA-COMP-01..09`），**必须为 `0 violations`**。
   - 运行全部受影响包的 `tsc --noEmit`（含 `policy-engine`、`mcp-gateway`、`dsh-superagent-prototype`）。
   - 核查不得随意修改受保护内核契约或跳过防投毒检查（`assertSlotAssetWriteSafety`）。
3. **打包产物与外部依赖白名单校验**
   - 执行 `npm run build`（`tsdown`），验证无报错。
   - 检查 `lib/client.js` 的 `require(...)` 列表：**必须严格等于 `["react", "react-dom", "react/jsx-runtime"]`**，严禁混入 `yaml`、Node 内置模块或未打包的第三方包。
4. **代码卫生与硬编码污染扫描**
   - 确认通过 `tests/class-docs.spec.ts`（所有 `src/` 类具备 JSDoc）与 `tests/docs.spec.ts`（模块表完整匹配 `src/`）。
   - 全局扫描新增/改动代码，确认无硬编码 Demo PR 编号（如 `18312`）、测试用户名（如 `Nice_try` / `east_yang`）、调试 Token 或明文密钥。
   - 核查所有外部环境依赖特性开关（`COMMUNITY_ENABLE_*`）在默认配置下**全部为 `false`**，确保零副作用。

---

### Layer 1 · 自动化单测与永久护栏回归矩阵

运行全量测试套件（禁止只跑单个修改文件就放行）：

1. **`@community-workflows/policy-engine`**：`pnpm --filter @community-workflows/policy-engine check`（类型 + 全部单测 + `SA-COMP` 审计）。
2. **`@community-workflows/mcp-gateway`**：`pnpm --filter @community-workflows/mcp-gateway check`（类型 + 全部端到端与生产护栏单测）。
3. **`dsh-superagent-prototype`**：`npm test`（全量 Vitest 测试文件）。
4. **必检核心护栏项（如有新增能力，必须补充对应单测后再收尾）**：
   - 4 社区角色 + Admin 写边界越权矩阵；
   - 并发双击审批同一待决草稿的严格幂等（最多执行一次外发）；
   - `/gateway/api/workspace/summary` 缓存命中与写操作（如已读回执）后的即时失效；
   - SQLite 复合主键 `(repo_key, ...)` 隔离与无损升级迁移；
   - 守护进程冷重启后待决草稿、人工接管冻结、已确认决策、卡片状态与已读回执的 100% 恢复；
   - L1「三库一画像」防投毒边界（运行期拒绝写 `spec_skill.*`，拒绝非维护者直写 `criterion.*`，`policy_verification_evidence` 严格只追加不可篡改）；
   - 全部默认关闭的特性开关在关闭态零副作用、开启态行为正确。

---

### Layer 2 · 服务进程、持久层完整性与公网入口验证

代码部署/重启后，必须验证真实运行态，而不是假设“启动命令返回 0 就正常”：

1. **全组件健康检查（等待真正就绪）**
   - 检查 `http://127.0.0.1:3082/orchestrator/api/health` 与 `3088` MCP Gateway 健康状态。
   - **必须等到全部核心组件均为 `ready`**（`runtime`、`policy-engine`、`mcp-gateway`、`github`、`gitcode`、`relay`、`delivery`、`evals` 等），且 `errors` 对象为空；禁止在 `github`/`gitcode` 仍为 `starting` 时抢跑测试或直接放行。
2. **SQLite 持久层完整性检查**
   - 遍历全部在用项目的 `orchestrator.sqlite`，执行 `PRAGMA integrity_check`，**必须全部返回 `ok`**。
   - 核验关键表（含 `policy_card_states`、`policy_confirmed_decisions`、`policy_takeover_generations`、`policy_adoption_edges`、`policy_verification_evidence`、`policy_criterion_candidates`）已正确建表且无迁移残留临时表。
3. **运维审计接口基线校验**
   - 携带 `x-orchestrator-request: 1` 请求 `GET http://127.0.0.1:3082/orchestrator/api/policy/audit?limit=10`：
     - 验证无 CSRF 头时必返回 `403`（安全基线）；
     - 验证返回 `featureFlags` 全部外部开关为 `false`；
     - 验证 `adoptionEdges`、`verificationEvidence`、`criterionCandidates`、`retroactiveDiffs` 等结构体完整存在。
4. **公网反代与静态资源全量验证**
   - 通过公网域名（如 `https://governance-agent.oss-compass.io`）逐个请求 `/sidebar` 及所有前端引用的静态文件（`app.mjs`、`decision-visualizer.mjs`、`alert-engine.mjs`、`styles.css`、`icon.svg`）：
     - HTTP 状态码必须为 `200`；
     - `Content-Type` 必须匹配（`.mjs` 为 JavaScript，`.css` 为 CSS，绝不能掉进兜底 `application/octet-stream`）；
     - 文件大小与关键标识符正常（绝不能返回 3 字节 `ok`）。

---

### Layer 3 · 真实平台（GitHub + GitCode）× 多角色 × MCP 全链路行为与内容验证

必须基于真实接入的多仓库、双平台与真实 PAT（内存中临时加载，**严禁在日志、终端或代码里打印或落盘明文 PAT**）逐项核验：

#### 3.1 多仓平等与双平台路由
- `GET /gateway/api/repos` 返回全部绑定仓库且显式标注 `platform`（`github` / `gitcode`）与 `repository`，无“默认仓库”概念。
- 不传仓库选择器调用单仓 API 必返回 `400 REPO_SELECTOR_REQUIRED`；未鉴权调用必返回 `401`。
- 标准 MCP 握手（不带 `X-Community-Repo`）调用 `resources/list`、`prompts/list`、`prompts/get`（内联 `repository`/`platform`）必须成功。
- MCP 工具调用传入内联 `repository` / `platform` 时，必须覆盖 Header 并准确路由至目标仓（跨仓读写验证）。
- 双平台同名仓库缺 `platform` 时必须显式报 `400` / MCP `-32602` 歧义错误；错误平台必须报 `404`。

#### 3.2 跨平台鉴权与 4+1 角色权限边界
- **跨平台 PAT 严格绑定**：GitCode PAT 访问 GitHub 仓必返 `401 INVALID_GITHUB_PAT`；GitHub PAT 格式访问 GitCode 仓必返 `401 INVALID_GITCODE_PAT`；全局非法 PAT 调 `/gateway/api/workspace/summary` 必返 `401`。
- **局部故障隔离**：仅持有单平台 PAT 调 `/gateway/api/workspace/summary` 或 MCP `community_list_repositories` 时，本平台全部仓库正常返回数据，另一平台仓库优雅标记 `accessible: false` / 明确中文错误提示且 `unreadNotifications: 0`，**绝不把整个工作台打挂或串漏通知**。
- **角色越权拦截**：
  - `Contributor` 访问维护者收件箱/审订接口必返 `403 MAINTAINER_OR_CANDIDATE_REQUIRED`；其 `tools/list` 仅暴露贡献者工具，绝不暴露维护者写工具。
  - `Candidate Committer` 仅可只读陪审观察，不可直接审批拍板或改写平台状态。
  - `Committer` 仅在负责仓/目录内具备审订权，超出 `OWNERS` 目录范围降级为 `out_of_scope_readonly`。
  - `Admin` 在 `3088` 仅接收只读运维告警，所有写配置必须物理隔离在 `3082`。

#### 3.3 完整工作流流转与状态机准确性（`I0–I3` & `P0–P8`）
- **阶段判定准确**：
  - 已合入（`merged`）与已关闭（`closed`）PR 必须统一解析为 `P8`（如 `P8 · 已合入`），且 `nextActions` 为空（无误导性“待处理”按钮）；
  - 待修改 PR（`changes_requested`）解析为 `P6`，结构化 `reviewFeedback` 包含准确的文件路径、行号与中文分类摘要；
  - 开放 Issue 按实际所处环节准确映射 `I0` / `I1` / `I2` / `I3`。
- **预检与查重闭环（`community_get_precheck_contract` + `community_precheck_submission`）**：
  - 合规干净提交：`readyToSubmit === true`；
  - 含模拟密钥或 `.env` 敏感文件：`readyToSubmit === false`，命中 `PR_SENSITIVE_FILE_DETECTED` / 密钥规则，且**返回正文绝不回显原始密钥明文**；
  - 同根/同题查重碰撞列表（`collisions`）**绝不能包含 `closed` 或 `merged` 状态的历史单**。
- **Gate ③ 外发四态、人工接管与幂等防刷屏**：
  - `draft` 模式下写动作进入待决队列，不直写远端；审批通过后真实落地且并发重复审批仅落地一次；维护者改判/修改结论（如修改指派人、调整评审事件、跳过公开评论）按预期执行并级联解锁下游；
  - 人工接管冻结（`takeover`）精确按 `(repo_key, source, target)` 生效，不误冻其他仓库同编号工单；
  - 远端 Issue/PR 关闭或合入后，关联残留待决草稿自动结单、人工接管自动释放；
  - 同一 PR Commit 未变更时再次触发 `@review`，必须回复清晰说明（而非静默无反应或重复刷屏评论）。
- **多仓聚合与缓存一致性**：
  - `/gateway/api/workspace/summary` 二次命中 8s TTL 缓存耗时显著下降（毫秒级）；执行已读回执（`ack`）等写操作后缓存立即失效，重查即反映最新未读数。

#### 3.4 协作通知与主会话信息同步
- 核对 Sidebar 通知明确区分**决策（需人工拍板）**与**知会（关键进展/指派/评审结论/终态同步）**。
- 跨仓未读计数与可操作卡片数量口径一致（排除静默自审计项）。
- 主会话中继消息必须真实反映 Gate ③ 状态（待审草稿 / 影子记录 / 已拦截 / 已执行）及仓库平台标识，严禁把未发出的草稿播报成“已执行”。

---

### Layer 4 · 真实浏览器 UI / DOM 交互与用户体验验证

必须使用真实浏览器/无头 DOM 环境加载线上 Sidebar 与管理面板页面，验证以下项：

1. **零前端异常**：控制台无未捕获 JS 错误（`jsErrors.length === 0`）、无网络 404/500/MIME 失败。
2. **登录与切仓竞态**：输入 PAT 点击登录，并在响应返回前后立刻切换仓库，确认 PAT 立即持久化（含分平台独立记忆）、Toast 反馈清晰、角色徽章准确展示、不会闪退回未登录态。
3. **跨平台未鉴权体验**：切换到另一平台仓库（未配该平台 PAT）时，页面呈现清晰可操作的鉴权引导卡片，提示补充对应平台 PAT，而非空白或报技术堆栈。
4. **决策轨迹与结构化审订体验**：
   - 点击开放 PR（如 `#9`）卡片：卡片必须高亮激活，右侧/展开区完整渲染阶段泳道、`reviewFeedback` 行级意见（干净文件路径、中文分类、无内部插件原始 ID）；
   - 点击已合入 PR（如 `#5`）卡片：正确展示 `P8 · 已合入`，无残留阻塞提示；
   - 维护者审订卡片信息精炼、字段结构清晰、支持直接审订改判，无重复冗余段落。

---

## 三、专项检查 A · 规则配置与策略引擎能力全链路核验

凡涉及策略引擎（`packages/policy-engine`）、SuperAgent 策略桥接（`PolicyEngineBridge`）、Policy Center（`3082`）或 MCP 策略查看/草稿校验的变更，必须逐项完成以下检查：

### 3.1 三层继承、单调底线钳制与字段溯源（`L-Sys > L-Org > L-Repo`）
1. **红线层（`L-Sys`）不可绕过**：
   - 验证试图跳过 `P8` Commit SHA 核验、绕过 `intake-guard` 红线、伪造 `Mandate` 或放行 `requiresWriteToken !== false` 插件的输入均被硬拒绝。
2. **组织底线（`L-Org` `community-policy.yaml` + `locked_floors`）单调生效**：
   - 验证 `locked_floors`（如 `floor_plugins`、`floor_skills`、`max_egress_mode`、`max_burst_limit_per_10m`、`require_ci_for_merge`、`enforce_guard_enabled`、`locked_admins`）对所有仓库生效，仓库级配置**只能收严，绝不能削弱或删除**。
   - 验证当仓库缺失 `.community-workflow/policy.yaml` 或省略某字段时，自动回落到 `L-Org` `defaults`（无报错、无空字段崩溃）。
   - 验证 `L-Org` 锁定的 `floor_skills` 不会被 `L-Repo` 覆盖丢弃。
3. **字段级溯源（`provenance`）与钳制提示准确**：
   - 核对 `/orchestrator/api/policy/effective` 与 MCP `community_inspect_policy` 返回的 `fieldComparisons` / `provenance`，每个字段的来源标签（`L-Sys` / `L-Org` / `L-Repo` / `panel` / `clamped`）必须与实际生效值 100% 吻合，且界面展示清晰凝练、无误导性内部合规水印泄露。

### 3.2 双形态配置协同（GitOps YAML × 面板/API）与多仓独立快照
1. **三种权威模式（`hybrid` / `repo-strict` / `sa-panel`）行为准确**：
   - `hybrid`（默认）：仓库受保护主干 `.community-workflow/policy.yaml` 优先于面板兜底，且受 `L-Org` 钳制；
   - 无损增量合并：在面板修改单个字段或保存 `L-Org` YAML 时，**绝不能擦除未编辑的其他区块、注释结构或默认值**；
   - **GitOps 删文件/恢复回退**：当远端 `.community-workflow/policy.yaml` 从存在变为删除后执行 `refreshBaseline({ force: true })`，生效配置必须干净回落至面板/社区默认值，绝不能残留在旧仓库值（防止幽灵配置粘滞）。
2. **默认分支探测与受保护分支只读加载**：
   - 真实仓库默认分支为 `master`（而非 `main`）时，`resolveDefaultBranchForRepo` 必须准确探测到 `master` 并读取其配置，严禁写死 `main` 导致配置漏加载。
   - 仅读取受保护主干分支配置，严禁读取 PR 分支里的未合入 `.community-workflow/policy.yaml`（防止 PR 自改规约绕过门禁）。
3. **多仓/双平台对等独立编译**：
   - 同一项目同时绑定 GitHub + GitCode 仓库（或多仓并存）时，每个仓库必须拥有**独立 `PolicySnapshot`、独立 `repoPolicy` 同步状态与独立刷新时间戳**，互不覆盖、无默认仓偏见。
4. **策略草稿校验与 `SA-COMP-06` 写边界**：
   - 维护者在 Sidebar / MCP 提交拟修改的 `.community-workflow/policy.yaml` 做预检时，校验接口必须返回 Schema 错误、`L-Org` 钳制提示及 `retroactiveImpactWarning`，且**严禁自动向仓库提交或推送修改**（必须走人工 PR）。

### 3.3 规则二维分层、名册解析与纯文档豁免一致性
1. **服务规则（`service.*`）× 业务规则（`business.*`）清晰解耦**：
   - 修改 `service.egress` 四态（`off / shadow / draft / auto`）仅影响外发与待决队列，不破坏 `admission` / `orchestration` / `verification` 正交域快照哈希。
   - 面板上业务规则开关与出口四态联动徽章准确一致（例如插件未启用或出口为 `shadow/draft` 时，文案明确区分“关闭 / 仅影子记录 / 需维护者审订 / 自动执行”）。
2. **统一 4 角色 RBAC（`Admin / Maintainer / Committer / Contributor`）+ `Candidate Committer` 培养特性**：
   - 验证 `UnifiedRosterResolver` 对三种名册源均生效：本仓 `OWNERS` / `MAINTAINERS`（含 `## Modules` 目录路由）、跨仓单文件 `owner/repo:path@ref`、以及受保护 `CANN/sigs` 社区集中名册（含高并发读防 GitCode `429` 限流退避）。
   - 验证 `Maintainer` 跨 SIG 关联仓库生效；整仓 `Committer`（无 `OWNERS` 路径限制）仅治理其所属仓；路径受限 `Committer` 超出目录自动降级 `out_of_scope_readonly`；`Candidate Committer` 具备陪审观察视图但无直接拍板权。
   - 在 Policy Center RBAC 试算器输入各角色账号+路径+动作，校验返回判定与真实执行接口完全一致。
3. **纯文档豁免三端一致**：
   - 验证纯文档变更（如 `docs/*.md`）与高危路径（如 `kernels/**`）的豁免/必测规则在 **Gate ②（`policy-engine`）**、**MCP 呈现层（`mcp-gateway`）** 与 **`GovernanceSlotAdapters`** 三处口径完全一致；当 `requireCiForMerge === true` 或命中目标分支必测 `rule.paths` 时，**绝不能错误豁免**。

### 3.4 运行期容错、熔断与反向重核路径 B
1. **双级 LKG 容错与 Single-Flight 并发合并**：
   - 远端读取失败/超时或远端 YAML 语法非法时，必须无缝回退至最近有效 LKG 快照并在健康面板/同步状态中明确暴露错误原因，绝不导致服务崩溃或清空现行规则。
2. **运行期熔断（`CircuitBreaker`）**：
   - 即使在 `gate3Enforced: false`（观察模式）下，触发紧急熔断至 `draft` 或 `shadow` 也必须立即截停对应场景外发；解除熔断需满足权限校验与冷却期约束。
3. **反向重核路径 B（主干策略变更 Diff）**：
   - 当主干 `.community-workflow/policy.yaml` 新增或修改 `retroactive: true` 规则并完成 `refreshBaseline` 后，验证 `PolicyEngineBridge` 自动计算 `diffPolicySnapshots` 并在 `GET /orchestrator/api/policy/audit` 的 `retroactiveDiffs` 中留痕（且冷重启后可从持久化审计回执恢复、畸形 JSON 容错不崩溃）；
   - 验证 `COMMUNITY_ENABLE_RETROACTIVE_RECHECK_DISPATCH` 默认关闭（`false`），未显式开启时不对存量工单触发自动重跑风暴。

---

## 四、专项检查 B ·「三库一画像」（4 大底座 × 15 子库）与 10 大标准插槽全链路核验

必须围绕 `SHARED_ASSET_SUB_STORE_REGISTRY`（15 项子库）与 `WORKFLOW_PLUGIN_SLOT_REGISTRY`（10 大标准工作流插槽 + 端侧前置预检 Skill），逐库核验读写权限、防投毒边界、数据内容与脱敏隔离：

### 4.1 库 1：仓库规范与 Skill 库（`repo_spec_skill_store` · 4 子库）
- **覆盖子库**：`spec_skill.issue_precheck_skill`、`spec_skill.pr_precheck_skill`、`spec_skill.coding_design_spec`、`spec_skill.high_risk_verification_rule`。
- **必检行为与内容**：
  1. **主干只读与单一真源**：端侧 MCP `community_get_precheck_contract` / `community_precheck_submission` 读取的模板与规则，必须与云端 SA `issue-check`（`.gitcode/.github/ISSUE_TEMPLATE`）、`pr-check`（`cleanBody` 注释剥离 + `ISSUE_REF_RE`）及 `L-Org` `floor_skills` 保持单一真源一致。
  2. **运行期绝对只读防投毒**：尝试通过运行期账本接口或插件 Manifest 写入任意 `spec_skill.*` 子库，**必须抛出 `L_SYS_SPEC_SKILL_RUNTIME_READONLY`**。

### 4.2 库 2：工程判据库（`engineering_criterion_store` · 5 子库）与反向路径 A
- **覆盖子库**：`criterion.issue_root_cause`、`criterion.pr_same_topic`、`criterion.low_value_pattern`、`criterion.code_review_rule`、`criterion.ci_fault_boundary`。
- **必检行为与内容**：
  1. **防投毒二阶段准入（Candidate → Confirmed）**：
     - 插件在运行期仅可调用 `proposeCriterionCandidate` 写入 `status = 'pending'` 候选判据；
     - 任何插件尝试用 `auto_append_fact` 直写 `criterion.*`，**必须抛出 `L_SYS_CRITERION_DIRECT_WRITE_FORBIDDEN`**；
     - 调用 `confirmCriterionCandidate` 时若 `confirmedByMaintainer !== true`，**必须抛出 `L_SYS_CRITERION_CONFIRMATION_REQUIRED`**；仅维护者确认后方可晋升 `status = 'confirmed'`。
  2. **显式采信边（`policy_adoption_edges`）与反向路径 A 精准追回**：
     - `ConfirmedDecisionRecord` 必须携带真实 `targetKind` / `targets` 与主单采信边，按 `(repo_key, ...)` 隔离持久化；
     - 当维护者对已确认判据改判升版（`revision > 1`）时，系统必须自动将依赖旧版本的 `AdoptionEdge` 精准置为 `invalidated`，同时保留/刷新当前仍属于新版本的 `active` 边，且绝不误伤其他仓库或无关工单；
     - 混合批次风控覆写/草稿审批或申诉结单时，仅作用于实际放行的目标，不得连带误结未放行工单。

### 4.3 库 3：验证证据库（`verification_evidence_store` · 4 子库）
- **覆盖子库**：`evidence.sandbox_reproduction`、`evidence.ci_build_log`、`evidence.npu_hardware_receipt`、`evidence.review_closure_record`。
- **必检行为与内容**：
  1. **只追加、不可篡改（Append-Only Immutability）**：对已落库的 `evidenceId` 重复写入不同摘要/载荷时，底层 `INSERT OR IGNORE` 必须静默忽略篡改，原客观物证 100% 保持不变。
  2. **在线 3 子库自动留痕**：验证 `issue-verify`、`ci-doctor`、`pr.code-review` 执行完成后均能 best-effort 追加对应子库物证且不阻塞主流程，并可在 `GET /orchestrator/api/policy/audit` 的 `verificationEvidence` 中查验。
  3. **真机 NPU SHA 回执四要素门禁（开关态测试）**：
     - 默认关闭（`COMMUNITY_ENABLE_NPU_SHA_RECEIPT_GATE=false`）时 O(1) 返回 `{ enabled: false, skipped: true }`，零副作用；
     - 开启后逐项缺失卡型、必测作业、签名或当前提交时须拦截，检查 `missingHardwareLabels`。HMAC 上传接口只提供独立证据。实际合入还需可信调度器的 Ed25519 回执，绑定计划、当前请求、候选合入提交及代码树。按基线和 PR 头提交的顺序核对父提交。合入后回读树与父提交，若不一致必须标记未验证，禁止自动关闭关联 Issue。

### 4.4 库 4：开发者画像库（`developer_profile_store` · 2 角色双画像）
- **覆盖视图**：`profile.contributor`（L1 语料画像 + L2 `dsh-contributor-trust-gate` 四维 `T1–T8` × 三级机制 + `S1–S6` 反刷单）与 `profile.maintainer`（L2 `dsh-maintainer-triage` 覆盖 `Maintainer` + `Committer` 专长、待审负荷与 `candidate_committers` 导师陪审）。
- **必检行为与内容**：
  1. **L1 + L2 默认挂载与冷启动公平性**：
     - 核对默认环境下 L1 语料画像与 L2 `trust-gate` / `maintainer-triage` 读取适配器均已挂载。另查 `externalProfilePlugins` 默认关闭，不得把读取能力记作已执行外部影子评估。Sidebar 维护者视图正确渲染四维标签、混合 `N/A` 指标、可为空的负荷字段与雷达视图；
     - **冷启动新人零惩罚**：历史记录不足的新贡献者对应维度必须显示 `N/A`，优选项未命中**绝不扣分降权**。
  2. **高可信不豁免严审硬护栏**：
     - 验证 `contributorTrustTier === 'high'` 命中高危目录规则时，`highRiskProtected` 仍为 `true`，必测 CI Job 与硬件标签**绝不因高可信而被豁免或削减**。
  3. **双端可见性物理隔离（`SA-COMP-05`）**：
     - 维护者鉴权端可查看完整画像上下文与导师陪审建议；
     - 贡献者端（`contributor_public`）及 GitCode / GitHub 公开评论中，**严禁泄露任何内部信誉分值、四维原始评分、反刷单内部规则（`S1–S6`）或维护者内部负荷数据**。

### 4.5 10 大标准插件插槽、泳道排序与 10 项默认关闭特性开关
1. **标准插槽与泳道排序一致**：
   - 验证 Issue 决策视图泳道与 PR 决策视图泳道严格遵循 `WORKFLOW_PLUGIN_SLOT_REGISTRY` 规范顺序，默认插件映射准确、无乱序或重复泳道。
2. **第三方开放插槽安全校验**：
   - 开启 `COMMUNITY_ENABLE_3P_SLOT_PLUGINS` 测试时，验证第三方插件 `Manifest` 必须声明 `requiresWriteToken: false`（与 `policy-engine` `PluginManifest` 对齐），且全部 `writesTo` 均通过 `assertSlotAssetWriteSafety` 校验；越权直写 `spec_skill.*` 或 `criterion.*`、或尝试声明写令牌必须抛出 `L-Sys` 错误。
   - 默认关闭态下注册接口直接返回 `{ enabled: false, skipped: true }`，零副作用。
3. **10 项默认关闭特性开关与 `3082` 审批接口全量审计**：
   - 在线上 `GET /orchestrator/api/policy/audit` 与 `GET /orchestrator/api/policy/feature-flags` 中确认全部 **10 项开关**默认均为 `false`：`sandboxReproExecution`、`assistedFixAutoClaim`、`externalCiNpuOrchestrator`、`npuShaHardwareReceiptGate`、`deliveryClosureAssetFeedback`、`thirdPartySlotManifestLoader`、`retroactiveSpecRecheckDispatch`、`externalProfilePlugins`、`strictWriteLeaseGuard`、`livePlatformPermissionCheck`；
   - 在 3082 的管理路由验证 `x-orchestrator-request: 1`。按仓库分别测试开关读写、提报、候选列表、确认和驳回。管理权限和判据确认权分开验证，配置编辑权限不能替代 Maintainer / Committer 在目标目录的确认权。未绑定身份、纯管理员或无目标范围权限者不得独立确认，伪造请求体身份无效。
   - 在自动化单测中分别验证开关**关闭态零副作用**与**显式开启态全路径行为准确**。

---

## 五、「预期内容」质量审核专项标准（Content Quality Contract）

> **核心要求**：Agent 不仅要验证“程序跑通了、字段非空”，更要**像一线社区维护者和贡献者一样通读实际输出内容**，逐条核对以下 6 条内容红线：

1. **工具名与交互指引 100% 可执行**
   - 提取所有 MCP Prompt、通知文案、`nextActions`、错误提示中提及的 `community_*` 工具名，逐一与当前角色 `tools/list` 比对：**未知/已改名/越权工具名数量必须为 `0`**。
   - 当可选参数（如 `prNumber`）省略时，Prompt 必须引导先调用 `community_my_work_status` 查本人真实 PR，严禁编造假单号。
2. **零内部信息与敏感信息外泄（`SA-COMP-05`）**
   - 面向贡献者的视图（`contributor_public`）与公开仓库评论中，**严禁出现**：
     - 内部运行日志或平台降级实现细节（如“因平台仓库成员权限限制改以评论通知”）；
     - 内部信誉分、反刷单判定明细（`S1–S6` / 内部权重）、未公开草稿正文；
     - 内部合规/去重水印标签（面向人类阅读的正文不得裸露无解释的内部标记）；
     - 明文 PAT、API Key、敏感环境变量值。
3. **平台与仓库上下文无歧义**
   - 多仓场景下的仓库列表、待办卡片、通知条目、主会话播报、Prompt 指引中，**必须清晰标明平台（GitHub / GitCode）与 `owner/repo`**，避免同名或同编号 Issue/PR 混淆。
4. **表达精炼、结构清晰、无重复噪音**
   - 核查 PR/Issue 评论、Sidebar 决策卡片与通知摘要：核心结论置顶、字段结构化、无多轮重复评论刷屏、无超长未截断的原始日志堆砌。
   - 核查面向用户的文案是否为准确自然的中文（或与仓库主语言一致），避免中英混杂的内部枚举值裸露（如直接显示 `changes_requested` 而不配“需修改”）。
5. **事实准确性与真实状态对齐**
   - 结论文案与底层数据必须一致（例如 `pr-check-passed` 标签生效后，不得仍被旧负向文本覆盖成“阻塞”；已合入 PR 不得仍提示“等待合入”）。
   - 否定语义与最新评审结论优先（如“Do not APPROVE yet / 尚未评审通过”绝不能被误判为 `approved`）。
6. **异常提示具象且可操作**
   - 遇到 401/403/404/400 或平台受限时，文案必须明确告诉用户**原因是什么、下一步如何处理**（例如“该仓库托管在 GitHub，请切换/配置 GitHub PAT”），禁止返回笼统的 `Internal Error` 或 `Request failed`。

---

## 六、发现问题后的修复闭环与放行门槛（Go / No-Go）

### 6.1 强制修复闭环（禁止“修完即止”）
每当验证发现真实缺陷或内容异常，Agent 必须执行完整四步闭环：
1. **根因确认**：结合源码与真实执行记录确认问题确实存在（区分真 Bug、环境瞬态与预期设计）。
2. **修复并双仓对齐**：在主开发仓修复后同步镜像至双仓（确保 `diff -rq` 零差异），并同步修正漂移文档。
3. **沉淀永久护栏测试**：将本次踩坑抽象为自动化单测写入测试套件，确保未来永不回归。
4. **全量复测而非局部抽测**：重新跑完 Layer 0 → Layer 4 及专项 A/B 关键检查项，确认修复未引入新回归。

### 6.2 一票否决（No-Go）红线
出现以下任一情况，**一律判定 No-Go（禁止宣称生产可用或直接放行）**：
- `SA-COMP-01..09` 存在任意 1 条违规，或任意单测/类型检查/构建失败；
- `lib/client.js` 出现白名单外的 `require` 依赖；
- `L-Sys` / `L-Org`（含 `locked_floors` / `floor_skills`）被下层配置削弱或绕过，或 GitOps 删文件后出现幽灵配置残留；
- 三库一画像防投毒边界被击穿（运行期可写 `spec_skill.*`、非维护者可直写 `criterion.*`、`evidence.*` 可被覆盖篡改，或高可信贡献者错误豁免高危目录必测规约）；
- 存在角色越权漏洞、跨平台 PAT 混用放行、密钥/内部画像/内部日志泄露；
- 守护进程任一核心健康项非 `ready`，或任一项目 SQLite `PRAGMA integrity_check !== 'ok'`；
- 公网静态资源出现 404、错误 MIME 或 3 字节兜底响应；
- 真实端到端验证存在阶段错判、泳道错序、未注册工具名、重复评论刷屏、假状态播报或浏览器 JS 报错；
- 双仓存在未同步差异或工作区留有未提交改动。

---

## 七、标准验证报告输出模板

完成全部层级与专项检查后，Agent 必须按以下结构向用户或上游汇报，做到**证据可核验、结论不模糊**：

```markdown
### 验证结论：PASS (Go) / FAIL (No-Go)

#### 1. Layer 0 · 静态契约、合规与双仓一致性
- 双仓 parity (`diff -rq`): 0 差异（已同步 commit: `<repoA_sha>` / `<repoB_sha>`）
- `SA-COMP-01..09`: 0 违规（扫描 N 个 TS 文件）
- 构建与产物检查: `tsdown` PASS；`lib/client.js` requires = `["react","react-dom","react/jsx-runtime"]`
- 默认开关审计: 全部 10 项 `COMMUNITY_ENABLE_*` 均为 `false`

#### 2. Layer 1 · 自动化测试与护栏结果
- `@community-workflows/policy-engine`: X/X PASS
- `@community-workflows/mcp-gateway`: X/X PASS（含 6 项生产护栏）
- `dsh-superagent-prototype`: X/X files, Y/Y tests PASS

#### 3. Layer 2 · 运行态、持久层与公网静态资源
- 服务健康 (`3082` + `3088`): 全部组件 `ready`，`errors: {}`
- SQLite `PRAGMA integrity_check`: N/N 项目均为 `ok`（含复合主键与 L1 三张账本表）
- 公网 HTTPS `/sidebar` 与静态资源 (`app.mjs`, `decision-visualizer.mjs`, `alert-engine.mjs`, `styles.css`, `icon.svg`): 全部 200 且 MIME/体积正常

#### 4. 专项 A · 规则配置与策略引擎验证
- 三层继承与底线钳制 (`L-Sys` / `L-Org` / `floor_skills` / `provenance`): [实测结果]
- 双形态协同与多仓独立快照 (`hybrid` / 无损合并 / 删 YAML 回退 / `master` 分支探测): [实测结果]
- 4 角色 + Candidate Committer 培养特性名册路由与纯文档豁免三端一致性: [实测结果]
- 熔断器、LKG 容错与反向路径 B `retroactiveDiffs`（含冷重启恢复）: [实测结果]

#### 5. 专项 B · 「三库一画像」与 10 大标准插槽验证
- 仓库规范与 Skill 库（单一真源 + 运行期只读 `L_SYS_SPEC_SKILL_RUNTIME_READONLY`）: [实测结果]
- 工程判据库（候选提议 + 维护者确认晋升 + 反向路径 A `AdoptionEdge` 改判失效）: [实测结果]
- 验证证据库（只追加不可篡改 + 在线 3 子库自动留痕 + NPU SHA 四要素开关态）: [实测结果]
- 开发者画像库（L1+L2 默认挂载 + 冷启动 `N/A` + 高可信不豁免严审 + `SA-COMP-05` 零泄露）: [实测结果]
- 10 大标准插槽泳道顺序 + `requiresWriteToken: false` 校验 + `policy/audit` 透出: [实测结果]

#### 6. Layer 3 & 4 · 真实环境全链路行为 + 内容质量 + 浏览器实测
- 实测项通过率: X/X PASS
- 多仓与跨平台鉴权隔离: [列出实测结果]
- 工作流阶段与流转（Issue/PR 关键样例）: [列出实测结果]
- 内容质量核查（工具名/脱敏/无硬编码/无内部日志/文案精炼度）: [列出核查结论与异常数]
- 浏览器 DOM 交互（登录切仓竞态、卡片激活、JS 报错数）: [列出实测结果]

#### 7. 发现的问题与闭环状态
- [无，或逐条列出：现象 -> 根因 -> 修复文件 -> 新增护栏测试 -> 复测结果]
```
