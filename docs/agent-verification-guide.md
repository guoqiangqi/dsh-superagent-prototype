# AI Agent 代码检查、服务验证与内容质量确认指导手册

这份手册供验证社区 Agentic 研发协同网络的工程师和 Agent 使用。每次验证都要核实动作实际落在哪里、另一个角色看见了什么，以及按提示继续操作能否得到预期结果。

**先确定本轮能证明什么。** 在获授权的测试仓选一个能独立核对的小改动，例如只改一行文档、保持链接和命令不变。先从目标分支规范和实际 diff 写出预期，再看 Agent 的结论。具体操作见[双角色联调场景](#two-role-check)，判定示例见[评审内容对照](#review-examples)，记录格式见[验证报告](#verification-report)。

| 验证方式 | 可以确认的结果 | 还需单独核验 |
| --- | --- | --- |
| 真实账号访问当前服务 | 平台写入、事件同步、该版本的角色体验 | 新修复是否生效 |
| 本地前端连接线上只读接口 | 同一批服务数据下，鼠标操作和展示是否改善 | 线上前端版本、后端逻辑和实际写入 |
| 脱敏平台报文在本机完整回放 | 固定输入下，从平台适配、策略判定到浏览器展示能否一起复现或消除错误 | 生产鉴权、推送延迟、缓存、外发和重启恢复 |
| 部署后用真实角色复验 | 已核实版本、仓库、角色和场景内的实际结果 | 未覆盖的角色、平台及外部依赖 |

记录平台、`owner/repo`、事项类型与编号、基准分支、PR 头提交、策略快照、实际前后端版本和测试时间。未知值标为“未核实”。文档中的示例不授权写仓、审批、调开关、合入、部署或清理。可能错批、重复外发或触发生产作业的反例，优先在隔离实例用可计数的模拟出口验证。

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

上线验收必须按 Layer 0 → Layer 4 顺序逐层推进。前一层阻塞时停止放行，记录阻塞项。可独立执行的定位、回放和隔离测试分别标明环境，不能替代缺失的上线验收。

### Layer 0 · 静态契约、合规红线与双仓一致性检查

在启动任何服务前，先验证代码静态质量与产物正确性：

1. **双仓镜像一致性（0 差异）**
   - 分别记下主仓和独立镜像的远端提交、本地提交、未提交文件。先对比两个原始版本，再对比修复后的对应目录。主仓顶层 `docs/` 单独维护，镜像 `docs/` 对应主仓 `superagent/docs/`。
   - 镜像根目录下的 `src/`、`tests/`、`docs/`、`tsdown.config.ts` 对应主仓 `superagent/` 下的同名项目。
   - 相同相对路径还包括 `packages/mcp-gateway/{src,tests}`、`packages/policy-engine/{src,tests,package.json,tsconfig.json,vitest.config.ts}` 和 `extensions/community-collab-sidebar/`。
   - 对上述目录逐一执行 `diff -rq -x node_modules -x dist -x lib`，逐个比较配置文件，要求无差异。若只同步了临时副本，报告中保留两个远端版本的原始差异。补丁须包含新增文件，并在各自干净基线上试应用。
2. **合规与类型硬门禁**
   - 运行 `@community-workflows/policy-engine` 静态审计（`SA-COMP-01..09`），**必须为 `0 violations`**。
   - 运行全部受影响包的 `tsc --noEmit`（含 `policy-engine`、`mcp-gateway`、`dsh-superagent-prototype`）。
   - 核查不得随意修改受保护内核契约或跳过防投毒检查（`assertSlotAssetWriteSafety`）。
3. **打包产物与外部依赖白名单校验**
   - 主仓从根目录执行 `npm --prefix superagent run typecheck` 和 `npm --prefix superagent run build`。独立镜像在根目录执行 `npm run typecheck` 和 `npm run build`。两边都检查 `tsdown` 声明生成和静态审计实际扫描的源码目录，缺目录或扫描为空视为失败。
   - 分别确认 `@community-workflows/policy-engine` 及其 `issue-templates`、`review-conclusion` 子路径解析到当前被测仓的实现。复用了本机依赖或软链接时，另列干净安装的验证状态。
   - 主仓检查 `superagent/lib/client.js`，镜像检查 `lib/client.js`。外部 `require(...)` 去重排序后必须严格等于 `["react","react-dom","react/jsx-runtime"]`，不得混入 `yaml`、Node 内置模块或其他第三方包。
4. **代码卫生与硬编码污染扫描**
   - 确认通过 `tests/class-docs.spec.ts`（所有 `src/` 类具备 JSDoc）与 `tests/docs.spec.ts`（模块表完整匹配 `src/`）。
   - 全局扫描新增/改动代码，确认无硬编码 Demo PR 编号（如 `18312`）、测试用户名（如 `Nice_try` / `east_yang`）、调试 Token 或明文密钥。
   - 核查所有外部环境依赖特性开关（`COMMUNITY_ENABLE_*`）在默认配置下**全部为 `false`**，确保零副作用。

---

### Layer 1 · 自动化单测与永久护栏回归矩阵

运行全量测试套件（禁止只跑单个修改文件就放行）：

1. **`@community-workflows/policy-engine`**：`pnpm --filter @community-workflows/policy-engine check`（类型 + 全部单测 + `SA-COMP` 审计）。
2. **`@community-workflows/mcp-gateway`**：`pnpm --filter @community-workflows/mcp-gateway check`（类型 + 全部端到端与生产护栏单测）。
3. **SuperAgent** 在主仓根目录执行 `npm --prefix superagent test`，独立镜像在其根目录执行 `npm test`。
4. **侧边栏** 在两种布局下均单独运行 `node --test extensions/community-collab-sidebar/tests/sidebar-alerts.spec.mjs`，核对真实点击测试与跳过数。
5. **主仓配套套件** 运行 `npm --prefix packages/twin-studio test`。分别在 `packages/dsh-contributor-trust-gate` 和 `packages/dsh-maintainer-triage` 下执行 `python3 -B -m unittest discover -s tests/python`。
6. **必检核心护栏** 为新能力补齐自动化测试，覆盖可重复执行的正反例。核对[远端工作流实际执行的步骤](../.github/workflows/ci-mcp-superagent.yml)，分开记录本地和远端结果，避免重复统计子集。
   - 4 社区角色 + Admin 写边界越权矩阵；
   - 并发双击审批同一待决草稿的严格幂等（最多执行一次外发）；
   - `/gateway/api/workspace/summary` 缓存命中与写操作（如已读回执）后的即时失效；
   - SQLite 复合主键 `(repo_key, ...)` 隔离与无损升级迁移；
   - 用进程 A 创建待审草稿、接管冻结、已确认决定、卡片状态和已读回执。退出后用独立进程 B 重开同一测试库，核对原草稿 ID、接管范围、决定版本、卡片与已读 ID。冻结期间尝试写入，模拟出口计数须保持为零。记录两次进程标识，再对目标守护进程执行获准的冷重启，确认五类记录逐项完整恢复。
   - L1「三库一画像」防投毒边界（运行期拒绝写 `spec_skill.*`，拒绝非维护者直写 `criterion.*`，`policy_verification_evidence` 严格只追加不可篡改）；
   - 全部默认关闭的特性开关在关闭态零副作用、开启态行为正确。

---

### Layer 2 · 服务进程、持久层完整性与公网入口验证

代码部署/重启后，必须验证真实运行态，而不是假设“启动命令返回 0 就正常”：

1. **全组件健康检查（等待真正就绪）**
   - 在目标宿主机核对 `http://127.0.0.1:3082/orchestrator/api/health` 与 `http://127.0.0.1:3088/gateway/api/health`，逐一确认项目和目标仓。公网网关的 `ok: true` 只覆盖该入口。区分本机旧库、临时实例与正在服务的项目库。
   - **必须等到全部核心组件均为 `ready`**（`runtime`、`policy-engine`、`mcp-gateway`、`github`、`gitcode`、`relay`、`delivery`、`evals` 等），且 `errors` 对象为空；禁止在 `github`/`gitcode` 仍为 `starting` 时抢跑测试或直接放行。
2. **SQLite 持久层完整性检查**
   - 遍历全部在用项目的 `orchestrator.sqlite`，执行 `PRAGMA integrity_check`，**必须全部返回 `ok`**。
   - 核验关键表（含 `policy_card_states`、`policy_confirmed_decisions`、`policy_takeover_generations`、`policy_adoption_edges`、`policy_verification_evidence`、`policy_criterion_candidates`）已正确建表且无迁移残留临时表。
3. **运维审计接口基线校验**
   - 携带 `x-orchestrator-request: 1` 请求 `GET http://127.0.0.1:3082/orchestrator/api/policy/audit?limit=10`：
     - 验证无 CSRF 头时必返回 `403`（安全基线）；
     - 在全新默认实例确认 `featureFlags` 全部关闭。在用实例与已批准配置逐项比对，查清差异。
     - 验证 `adoptionEdges`、`verificationEvidence`、`criterionCandidates`、`retroactiveDiffs` 等结构体完整存在。
4. **公网反代与静态资源全量验证**
   - 通过公网域名（如 `https://governance-agent.oss-compass.io`）逐个请求 `/sidebar` 及所有前端引用的静态文件（`app.mjs`、`decision-visualizer.mjs`、`alert-engine.mjs`、`styles.css`、`icon.svg`）：
     - HTTP 状态码必须为 `200`；
     - `Content-Type` 必须匹配（`.mjs` 为 JavaScript，`.css` 为 CSS，绝不能掉进兜底 `application/octet-stream`）；
     - 文件大小与关键标识符正常，排除 3 字节兜底响应。对照本次候选构建逐项核验实际响应内容的 SHA-256 或可追溯的发布清单。检查浏览器实际加载的静态资源及缓存，尤其是入口模块导入的子模块。前端文件与服务端运行版本分开记录。

---

### Layer 3 · 真实平台（GitHub + GitCode）× 多角色 × MCP 全链路行为与内容验证

完整验收须覆盖真实 GitHub、GitCode 多仓和下列角色。分别用平台用户接口和 `/gateway/api/whoami` 核对账号、目标仓与角色。两个角色使用独立客户端或浏览器上下文。真实 PAT 仅在内存中使用，不放进 URL、终端输出、截图、请求日志、测试样本或归档。跨平台拒绝测试使用合成无效凭据或隔离适配器，不向其他平台转发真实凭据。

#### 3.1 多仓平等与双平台路由
- `GET /gateway/api/repos` 列出全部绑定仓库的 `platform` 和 `repository`。多仓模式下，单仓 REST 接口缺少选择器返回 `400 REPO_SELECTOR_REQUIRED`，同名仓歧义返回 `400 AMBIGUOUS_COMMUNITY_REPO`，不存在的目标返回 `404`。已明确选仓但未鉴权返回 `401`。只有一个绑定仓时单独验证自动选择。
- 无 `X-Community-Repo` 时完成 MCP 握手、`resources/list`、`tools/list`、`prompts/list`，再用 `prompts/get` 和 `tools/call` 实测内联选仓。严格客户端先按声明校验，防止服务接受了调用、客户端却因缺字段拦下。
- 在同一批请求中混用 `repo=平台:owner/repo` 和 `repository` 加 `platform`，加入过期请求头、同名异平台仓和一条无效选择器。显式目标优先，每项独立选仓、鉴权，按请求 ID 核对结果。无效或歧义目标检查 JSON-RPC `error.code = -32602` 和 `error.data.code`，即使 HTTP 返回 200 也要检查各项错误。见[路由与权限回归](../packages/mcp-gateway/tests/production-readiness-guardrails.spec.ts)。

#### 3.2 跨平台鉴权与 4+1 角色权限边界
- **跨平台 PAT 严格绑定** 在隔离适配器中模拟平台不匹配。GitHub 目标应返回 `401 INVALID_GITHUB_PAT`，GitCode 目标应返回 `401 INVALID_GITCODE_PAT`。全局无效凭据访问 `/gateway/api/workspace/summary` 应返回 `401`。
- **局部故障隔离**：仅持有单平台 PAT 调 `/gateway/api/workspace/summary` 或 MCP `community_list_repositories` 时，本平台全部仓库正常返回数据，另一平台仓库优雅标记 `accessible: false` / 明确中文错误提示且 `unreadNotifications: 0`，**绝不把整个工作台打挂或串漏通知**。
- **角色越权拦截**：
  - 贡献者读取维护者收件箱应返回 `403 MAINTAINER_OR_CANDIDATE_REQUIRED`，直接审批应返回 `403 EXPLICIT_MAINTAINER_AUTHORITY_REQUIRED`。`tools/list` 不得暴露维护者写工具，拒绝后确认平台与待决状态均无变化。
  - `Candidate Committer` 仅可只读陪审观察，不可直接审批拍板或改写平台状态。
  - `Committer` 仅在负责仓/目录内具备审订权，超出 `OWNERS` 目录范围降级为 `out_of_scope_readonly`。
  - `Admin` 在 `3088` 仅接收只读运维告警，所有写配置必须物理隔离在 `3082`。

#### 3.3 完整工作流流转与状态机准确性（`I0–I3` & `P0–P8`）
按[阶段判定逻辑](../packages/mcp-gateway/src/gateway/workflow-presentation.ts)从上往下核验。比较贡献者待办、维护者卡片和决策详情时，须对齐同一轮平台事实。

| 优先级 | 平台事实 | 应看到的结果 |
| --- | --- | --- |
| 1 | Issue 已关闭，PR 已关闭或已合入 | Issue 为 `I3`，PR 为 `P8`。区分关闭与合入，终态 `nextActions` 为空。保留历史证据，撤掉当前阻塞和操作提示。 |
| 2 | 开放事项仍带 `needs-human-review`、`issue-check-failed` 或 `pr-check-failed` | Issue 回到 `I0`，PR 回到 `P0`。复检通过后核对失败标签已移除，旧失败文字不能盖过新结果。 |
| 3 | 开放 PR 有有效的 `changes_requested`，无上述失败标签 | `P6` 整改复审。核对 `reviewFeedback` 的中文分类、阻塞项及已知文件路径和行号。 |
| 4 | PR 原阶段为兜底 `P1`，有 `pr-check-passed`，且正式评审能绑定当前头提交 | `P5` 代码评审。缺少任一条件均不能据此升到 P5，不覆盖已有构建、验证或待合入阶段。 |
| 5 | 其余开放事项 | 按真实工作流及工单证据核对。新 Issue 即使显示 `I1`，无分诊证据时也只能写“已提交”。有实际指派才写负责人，推进到 `I2` 需有对应修复活动。 |

- **预检与查重闭环（`community_get_precheck_contract` + `community_precheck_submission`）**：
  - 合规干净提交：`readyToSubmit === true`；
  - 含模拟密钥或 `.env` 敏感文件：`readyToSubmit === false`，命中 `PR_SENSITIVE_FILE_DETECTED` / 密钥规则，且**返回正文绝不回显原始密钥明文**；
  - 同根/同题查重碰撞列表（`collisions`）**绝不能包含 `closed` 或 `merged` 状态的历史单**。
- **Gate ③ 外发四态、人工接管与幂等防刷屏**：
  - `draft` 模式下写动作进入待决队列，不直写远端；审批通过后真实落地且并发重复审批仅落地一次；维护者改判/修改结论（如修改指派人、调整评审事件、跳过公开评论）按预期执行并级联解锁下游；
  - 人工接管冻结（`takeover`）精确按 `(repo_key, source, target)` 生效，不误冻其他仓库同编号工单；
  - 远端 Issue/PR 关闭或合入后，关联残留待决草稿自动结单、人工接管自动释放；
  - 同一 PR Commit 未变更时再次触发 `@review`，必须回复清晰说明（而非静默无反应或重复刷屏评论）。
- **多仓聚合与缓存一致性**
  - 同角色同仓连续读 `/gateway/api/workspace/summary`。在缓存有效期内确认命中，对一条未读通知执行 `ack`，再立即重读。核对该通知已读、其他仓未变，排除期间新增事件。记录请求耗时，命中与失效以实际读数、后端调用次数或缓存观测为准。

#### 3.4 协作通知与主会话信息同步

- 按 `decision`（待决）、`modify`（需修改）、`fyi`（知会）核对。未读数统计未确认且非静默的通知，待办按角色核对待决卡和在途事项。分别与明细对账，排除静默自审计、无权操作的卡片，两个数可以不同。
- 同条评论多次提及作者只提醒一次，已回复或已读后不可换成普通摘要再提醒。同一人在同一分钟发出的两条独立评论都要保留，另一次标签变更仍应进入摘要。正式行评已通过评审通知送达时，不再重复生成普通动态。见[通知回归](../packages/mcp-gateway/tests/issue-notification-state.spec.ts)。
- 贡献者动态知会和弹窗只展示事实，具体整改入口放在待办。确认正式评审已读后，追加维护者与机器人的讨论，原评审指纹和未读状态应保持稳定。直接提及作者的真实问题仍应送达。
- 主会话逐条核对平台、仓库、对象与 Gate ③ 回执。区分待审、影子记录、已拦截、已执行。草稿生成时平台写入数应为零，批准后回读平台对象再确认执行结果。

<a id="two-role-check"></a>

#### 3.5 用一条真实改动走完双角色协作

每步记录动作前状态、发起时间、平台回执与首次可见时间、网关首次可见时间和另一角色实际看到的内容。按被测环境约定的同步时限复查。超时先按目标和事件 ID 查重，避免靠反复发评论或重提单触发刷新。

| 步骤 | 操作 | 另一角色或独立数据源如何核对 |
| --- | --- | --- |
| 1. 验模板 | 贡献者从受保护分支取真实模板。用同一正文，只替换一个合法或非法下拉值。再试空标签文本框里的必填小节和仅含占位注释的空节。 | 对照预检、服务端检查和公开整改提示。阻断策略下非法值应拦截，提示指出字段和可选值。不能把 YAML 的 `description` 当成标题。只有明确允许负例的测试仓才实际提交不合规稿。 |
| 2. 更正与复检 | 在草稿模式下，维护者审订失败说明，贡献者编辑原帖纠正。维护者复检、改派，再跳过一条不适用的建议。 | 逐步回读失败和通过标签、原帖评论增量、实际指派账号。跳过的内容不得公开。纯文档用词问题应索要文档位置和依据，避免要求无关运行日志。 |
| 3. 跨轮审批 | 隔离复现同一事项的两轮草稿 A、B。处理 A 后生成 B，移走同短号的其他草稿并重启。再重放 A 的旧页面请求和短号请求。 | 持久化草稿的卡片、审批 `actionId`、回执及评论确认标记均指向各自的 `draftId`。A、B 不同号，B 的编号不随队列变化。旧请求不得外发或消耗 B，正确审批 B 仅外发一次。另测纯内存兼容路径。见[草稿身份回归](../packages/mcp-gateway/tests/draft-identity.spec.ts)。 |
| 4. 提交并关联 PR | 贡献者从核实过的基线建分支，只改选定一行。异名 GitCode fork 核对 `fork_path`、源分支和目标分支。 | 维护者从平台读取 PR 实际 diff、头提交、关联 Issue 和指派结果。比对全文链接、命令与包名。创建响应不明先查已有 PR。单独核对准入、评审、CI 与合入结果。 |
| 5. 评审与复审 | 维护者核实总评和行评后发布一次非阻塞评论。先保持头提交不变再次请求评审，再在获准的新提交上复审。 | 同一提交应有可理解的说明，无重复评审。新提交须重查评审归属，旧批准不得沿用。未实际推送新提交时，增量复审标记未测。 |
| 6. 终态与对照 | 选同模板不同问题、已有机器人讨论的 PR 和已关闭事项作对照。仅在另获授权后执行合入或关单。 | 同模板、同前缀、同号异类事项不能单独判重。真实同根开放单仍应命中。终态读回平台状态、接管释放与待决清理。只读历史样本仅能验证展示。 |

---

### Layer 4 · 真实浏览器 UI / DOM 交互与用户体验验证

用真实浏览器（可无头）加载目标 Sidebar 和获准访问的管理面板。DOM 单测用于补充检查。记录入口地址、前后端版本、角色、视口宽度和真实输入方式。

1. **零前端异常**：控制台无未捕获 JS 错误（`jsErrors.length === 0`）、无网络 404/500/MIME 失败。
2. **登录与切仓竞态** 点击登录后立即切仓，再切回原仓。核对会话、平台、角色徽章和新请求的目标，迟到响应不得覆盖当前仓。检查登录提示和切换后的页面，确保不会退回登录页。用占位凭据在隔离环境验证按平台独立保存和恢复，真实账号只记录操作结果。
3. **跨平台未鉴权体验**：切换到另一平台仓库（未配该平台 PAT）时，页面呈现清晰可操作的鉴权引导卡片，提示补充对应平台 PAT，而非空白或报技术堆栈。
4. **决策轨迹与结构化审订体验**：
   - 点击开放 PR（如 `#9`）卡片：卡片必须高亮激活，右侧/展开区完整渲染阶段泳道、`reviewFeedback` 行级意见（干净文件路径、中文分类、无内部插件原始 ID）；
   - 点击已合入 PR（如 `#5`）卡片：正确展示 `P8 · 已合入`，无残留阻塞提示；
   - **真实鼠标命中** 用长通知列表在常规与窄侧栏滚动后点击按钮中心，覆盖首行、中间行和末行。检查 `elementFromPoint` 命中按钮或其子元素、打开的是预期平台和事项，且只有当前节点高亮。键盘可用、脚本触发或强制点击均不能证明鼠标可用。
   - **初始卡片和详情都要看** 分别核对待办和决策抽屉的阶段、结论、中文分类、路径与行号。维护者审订卡应支持直接改判，避免重复段落。展开决策详情后再查画像与主审建议。收件箱摘要、候补和公开视图不得泄露内部画像。切换身份后复查旧内容是否清除。
   - **操作结果** 浏览器点击“复制修复指令”后核对剪贴板内容，拒绝权限时须明确提示失败。IDE 另查主会话实际收到的目标和指令。维护者改判或驳回后刷新，并从平台或重新打开的数据库核实结果。见[侧边栏回归](../extensions/community-collab-sidebar/tests/sidebar-alerts.spec.mjs)。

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
   - 用有权角色在同仓、同一 `snapshotId` 下比对 `/orchestrator/api/policy/effective`、`community_inspect_policy` 和面板。核对组织默认值、仓库请求值、实际生效值、`fieldComparisons`、`provenance` 和钳制原因。不同场景默认值不同时逐项核对，不得把组织上限当成统一默认值。
   - 旧版、过期、缺失或异仓快照不能拼出虚假对照。贡献者、候补和仅具运维权限的管理员不应经 MCP 读到私有配置。见[策略来源回归](../packages/mcp-gateway/tests/policy-inspection.spec.ts)。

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
   - 用有权角色分别试算合法、语法无效、请求低于组织底线、启用追溯的草稿。逐例核对 `valid`、校验错误、钳制提示及适用时的 `usedLkgFallback`、`retroactiveImpactWarning`。即便 HTTP 为 200，`valid: false` 仍表示草稿无效。对照前后主干提交与生效快照，试算不得写仓或更改运行策略。

### 3.3 规则二维分层、名册解析与纯文档豁免一致性
1. **服务规则（`service.*`）× 业务规则（`business.*`）清晰解耦**：
   - 修改 `service.egress` 四态（`off / shadow / draft / auto`）仅影响外发与待决队列，不破坏 `admission` / `orchestration` / `verification` 正交域快照哈希。
   - 面板上业务规则开关与出口四态联动徽章准确一致（例如插件未启用或出口为 `shadow/draft` 时，文案明确区分“关闭 / 仅影子记录 / 需维护者审订 / 自动执行”）。
2. **统一 4 角色 RBAC（`Admin / Maintainer / Committer / Contributor`）+ `Candidate Committer` 培养特性**：
   - 验证 `UnifiedRosterResolver` 对三种名册源均生效：本仓 `OWNERS` / `MAINTAINERS`（含 `## Modules` 目录路由）、跨仓单文件 `owner/repo:path@ref`、以及受保护 `CANN/sigs` 社区集中名册（含高并发读防 GitCode `429` 限流退避）。
   - 验证 `Maintainer` 跨 SIG 关联仓库生效；整仓 `Committer`（无 `OWNERS` 路径限制）仅治理其所属仓；路径受限 `Committer` 超出目录自动降级 `out_of_scope_readonly`；`Candidate Committer` 具备陪审观察视图但无直接拍板权。
   - 在 Policy Center RBAC 试算器输入各角色账号+路径+动作，校验返回判定与真实执行接口完全一致。
3. **纯文档豁免与必测清单一致**
   - 固定同一策略快照和目标分支，比较 Gate ②、MCP 提交前预检、待办输出与 `GovernanceSlotAdapters`。在有对应字段的接口逐项比较 `isDocOnlyExempt`、`requiredCiJobs` 和 `requiredHardwareLabels`。按输入独立写出期望，共用同一函数的多个输出可能一起出错。
   - 仅当 PR 路径已知、全部命中文档规则、`requireCiForMerge` 关闭且没有匹配的必测作业或硬件时才可豁免。用强制 CI 开关、目标分支匹配与不匹配、路径通配与空规则、必测与可选作业交叉验证。仅开启强制 CI 即可取消豁免，无须虚构一个任务名。
   - PR 路径未知时保留该分支所有可能命中的必测项。无文件的 Issue 不调度 PR 作业。加入一处高危代码后，复核作业与卡型均未削减。见[判定实现](../packages/policy-engine/src/gates/gate2-orchestrate.ts)与[测试矩阵](../packages/policy-engine/tests/doc-only-exemption.spec.ts)。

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
     - **冷启动新人零惩罚** 历史记录不足的新贡献者对应维度显示 `N/A`，优选项未命中不得扣分降权。
     - **推荐与实际指派分开核对** 让影子建议、确定性路由和维护者改派分别指向不同人，回读平台负责人和审计回执。影子建议不得覆盖真实指派，也不能用自身推荐值作为“与实际一致”的依据。过载备用人选和候补陪审不得误列为主审。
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
   - 在 3082 管理路由验证 `x-orchestrator-request: 1`。先核实开关作用域。当前开关按项目生效，在隔离环境核对同项目绑定仓的联动、不同项目的隔离和重启后的值。记录并恢复测试前配置。判据提报、确认和驳回另按目标仓及全部受影响目录验权，配置权限不能代替 Maintainer / Committer 的确认权。未绑定身份、纯管理员、候补或越界角色不得独立确认，伪造请求体身份无效。
   - 在自动化单测中分别验证开关**关闭态零副作用**与**显式开启态全路径行为准确**。

---

## 五、「预期内容」质量审核专项标准（Content Quality Contract）

> **核心要求**：Agent 不仅要验证“程序跑通了、字段非空”，更要**像一线社区维护者和贡献者一样通读实际输出内容**，逐条核对以下 6 条内容红线：

1. **工具名与交互指引 100% 可执行**
   - 提取所有 MCP Prompt、通知文案、`nextActions`、错误提示中提及的 `community_*` 工具名，逐一与当前角色 `tools/list` 比对：**未知/已改名/越权工具名数量必须为 `0`**。
   - 校验 `prompts/list` 的 `fix-my-pr-ci` 将 `prNumber` 声明为可选。实际省略后，`prompts/get` 应引导先用 `community_my_work_status` 查本人 PR，禁止编造编号。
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

<a id="review-examples"></a>

### 评审内容对照

先将同一头提交的**原始草稿、维护者改稿、平台实发内容**分开核对。维护者修正后发布成功，仍应记录草稿本身的错误。以下为改写示例，各行独立，默认没有更早的未解决阻塞项。

| 输入与反例 | 作者应该看到什么 | 需排查的误判 |
| --- | --- | --- |
| 总评肯定本次改动，另有一条“非阻塞，建议另行跟踪”的行评 | `commented`，一条总评和一条行评，一次评审通知。显示行号和中文分类。 | 自动批准、要求推送、出现修复按钮，或把行评再计入普通动态。 |
| “其他文件仍有旧写法，但超出本 PR 范围，不构成本次问题” | 保留范围说明，无整改要求。 | 只抓“仍有”就报错。把条件改成“本次改动仍有缺陷，必须修复”应转为阻塞。 |
| 同一评审既有可选建议又有明确的本次阻塞项 | 保留真实修改要求，明确指出要处理哪一项。 | 一句“非阻塞”覆盖其他阻塞项，或将全部建议列为强制。 |
| 维护者向机器人询问“为什么要求修改”，随后机器人回复 | 不新增作者整改、不重置已读、不改写正式评审。 | 引用文本、Markdown 提及或回复链被当成新裁决。主动直接提及作者时，另核对提醒。 |
| 旧提交获批，新提交未评，或评审仅有“尚未通过” | 不得宣称当前提交获批或可合入。 | 新到达的旧事件覆盖当前提交。时间缺失或相同时，不能仅凭接口数组顺序解除阻塞。 |

- 先看平台正式状态和提交归属，再看正文。普通评论不能清除已有明确修改要求。用同一 SHA 的后续有效评审、过期 SHA、待审草稿和失败事件分别检验。缺少绑定依据时保留未知，禁止沿用上轮路径、行号或批准。见[评审判定](../packages/mcp-gateway/src/gateway/review-verdict.ts)、[草稿回归](../superagent/tests/review.spec.ts)与[跨界面回归](../packages/mcp-gateway/tests/walkthrough-regressions.spec.ts)。
- GitCode 行评列表可能只有 `diff_position` 中的区间。按评论 ID 读取 `GET /api/v5/repos/{owner}/{repo}/pulls/comments/{id}`，核对 `position.head_sha`、新旧文件名和对应侧行号，并与实际 diff 对照。特意让行评正文提到另一文件，验证定位仍指向被评行。详情受限时保留可核实信息，不从正文猜位置。见[行评适配](../superagent/src/hosting/gitcode-review.ts)。

---

## 六、发现问题后的修复闭环与放行门槛（Go / No-Go）

### 6.1 强制修复闭环（禁止“修完即止”）
每当验证发现真实缺陷或内容异常，Agent 必须执行完整四步闭环：
1. **根因确认**：结合源码与真实执行记录确认问题确实存在（区分真 Bug、环境瞬态与预期设计）。
2. **修复并核对双仓** 保留变更前的版本和差异，修复代码及漂移文档。按授权范围分别记录候选副本、远端分支和运行版本，放行前核实双仓一致。
3. **保留可重复的反例** 在内存解析原始响应后，按字段白名单保留最小脱敏样本。保留能改变判定的状态、相对时间、回复关系、行评位置和提交对应关系。用原版复现失败，再用相同输入验证修复。将复现用例与一个预期相反的用例加入自动化回归套件。若脚本先替换文本再解析 JSON 报错，先核对采集器和原响应类型。
4. **全量复测** 重跑 Layer 0–4 及专项 A/B。对失败用例检查其断言是否仍对应当前界面，校正过时定位时保留原结果和原业务断言。部署后复查原样本，再用新事件验证写入和同步。历史平台评论不会随代码更新自动重写。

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
- 旧审批可作用于新草稿、评审归错提交、纯建议触发整改或自动批准、强制验证被豁免，或正常鼠标操作无法完成关键动作；
- 双仓存在未同步差异或工作区留有未提交改动。

缺少目标部署版本、必测角色、实际服务健康或关键外部回执时，明确列出未验证项及其影响，保留 No-Go。可以单独报告本次受控联调已通过的部分。

---

<a id="verification-report"></a>

## 七、标准验证报告输出模板

按实际证据填报，分项统计通过、失败和未测场景数。未执行的行保留“未测”和原因。分开统计真实环境与回放结果，不用接口请求数代替场景数。拒绝越权属于预期通过的反例。

```markdown
### 验证结论 [Go / No-Go]
- 验证范围 [时间与时区、实际平台与仓库、允许的角色和动作]
- 放行依据 [最高风险问题、影响对象、缺失证据、下一步复验条件]

#### 1. Layer 0 · 静态契约、合规与双仓一致性
- 版本 [两仓远端提交、本地候选、比较范围、修复前后差异、未提交项]
- 合规与构建 [SA-COMP 扫描范围及违规数、类型、声明、实际依赖列表、开关默认值]

#### 2. Layer 1 · 自动化测试与护栏结果
- 各仓各套件 [命令、文件数、通过、失败、跳过与原因、关键反例]
- 远端 CI [对应提交、实际执行项目、结果链接、本机另测项目]

#### 3. Layer 2 · 运行态、持久层与公网静态资源
- 服务 [实际部署版本、3082 与 3088 的就绪状态、未就绪组件和错误]
- 存储 [在用项目、完整性、关键表与主键、跨进程恢复证据]
- 公网 [入口与各资源的响应码、MIME、大小和版本比对结果]

#### 4. 专项 A · 规则配置与策略引擎验证
- 三层继承与底线钳制 (`L-Sys` / `L-Org` / `floor_skills` / `provenance`): [实测结果]
- 双形态协同与多仓独立快照 (`hybrid` / 无损合并 / 删 YAML 回退 / `master` 分支探测): [实测结果]
- 角色名册、候补陪审、纯文档豁免与必测清单 [实测结果]
- 熔断器、LKG 容错与反向路径 B `retroactiveDiffs`（含冷重启恢复）: [实测结果]

#### 5. 专项 B · 「三库一画像」与 10 大标准插槽验证
- 仓库规范与 Skill 库（单一真源 + 运行期只读 `L_SYS_SPEC_SKILL_RUNTIME_READONLY`）: [实测结果]
- 工程判据库（候选提议 + 维护者确认晋升 + 反向路径 A `AdoptionEdge` 改判失效）: [实测结果]
- 验证证据库（只追加不可篡改 + 在线 3 子库自动留痕 + NPU SHA 四要素开关态）: [实测结果]
- 开发者画像库（L1+L2 默认挂载 + 冷启动 `N/A` + 高可信不豁免严审 + `SA-COMP-05` 零泄露）: [实测结果]
- 10 大标准插槽泳道顺序 + `requiresWriteToken: false` 校验 + `policy/audit` 透出: [实测结果]

#### 6. Layer 3 & 4 · 真实环境全链路行为 + 内容质量 + 浏览器实测
- 每个场景一行，附可复查的公开链接或脱敏证据位置。

| 环境及版本 | 角色与动作 | 平台、仓库、事项与提交 | 独立预期 | 平台回读及时间 | 网关、通知与界面实况及时间 | 判定与证据 |
| --- | --- | --- | --- | --- | --- | --- |
| [实测或回放] | [填写] | [填写] | [填写] | [填写] | [填写] | [通过、失败或未测] |

- 分项记录路由及身份隔离、事件延迟、未读与待办、提示语义和脱敏、浏览器点击与控制台、IDE 真实交付。

#### 7. 发现的问题与闭环状态
- [现象和实际影响 → 根因及反例 → 修复提交与回归用例 → 本机回放 → 远端 CI → 部署后复验或剩余风险]
- [本次实际创建或修改的事项、分支及保留状态，未执行的操作]
```
