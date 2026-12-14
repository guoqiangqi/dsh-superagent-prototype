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
   - 通过公网域名（如 `https://governance-agent.oss-compass.io`）逐个请求 `/sidebar` 及所有前端引用的静态文件（`app.mjs`、`decision-view.mjs`、`alert-engine.mjs`、`styles.css`、`icon.svg`）：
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

## 三、「预期内容」质量审核专项标准（Content Quality Contract）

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

## 四、发现问题后的修复闭环与放行门槛（Go / No-Go）

### 4.1 强制修复闭环（禁止“修完即止”）
每当验证发现真实缺陷或内容异常，Agent 必须执行完整四步闭环：
1. **根因确认**：结合源码与真实执行记录确认问题确实存在（区分真 Bug、环境瞬态与预期设计）。
2. **修复并双仓对齐**：在主开发仓修复后同步镜像至双仓（确保 `diff -rq` 零差异），并同步修正漂移文档。
3. **沉淀永久护栏测试**：将本次踩坑抽象为自动化单测写入测试套件，确保未来永不回归。
4. **全量复测而非局部抽测**：重新跑完 Layer 0 → Layer 4 关键检查项，确认修复未引入新回归。

### 4.2 一票否决（No-Go）红线
出现以下任一情况，**一律判定 No-Go（禁止宣称生产可用或直接放行）**：
- `SA-COMP-01..09` 存在任意 1 条违规，或任意单测/类型检查/构建失败；
- `lib/client.js` 出现白名单外的 `require` 依赖；
- 存在角色越权漏洞、跨平台 PAT 混用放行、密钥/内部画像/内部日志泄露；
- 守护进程任一核心健康项非 `ready`，或任一项目 SQLite `PRAGMA integrity_check !== 'ok'`；
- 公网静态资源出现 404、错误 MIME 或 3 字节兜底响应；
- 真实端到端验证存在阶段错判、未注册工具名、重复评论刷屏、假状态播报或浏览器 JS 报错；
- 双仓存在未同步差异或工作区留有未提交改动。

---

## 五、标准验证报告输出模板

完成全部层级检查后，Agent 必须按以下结构向用户或上游汇报，做到**证据可核验、结论不模糊**：

```markdown
### 验证结论：PASS (Go) / FAIL (No-Go)

#### 1. Layer 0 · 静态契约、合规与双仓一致性
- 双仓 parity (`diff -rq`): 0 差异（已同步 commit: `<repoA_sha>` / `<repoB_sha>`）
- `SA-COMP-01..09`: 0 违规（扫描 N 个 TS 文件）
- 构建与产物检查: `tsdown` PASS；`lib/client.js` requires = `["react","react-dom","react/jsx-runtime"]`
- 默认开关审计: 全部 `COMMUNITY_ENABLE_*` 均为 `false`

#### 2. Layer 1 · 自动化测试与护栏结果
- `@community-workflows/policy-engine`: X/X PASS
- `@community-workflows/mcp-gateway`: X/X PASS（含 6 项生产护栏）
- `dsh-superagent-prototype`: X/X files, Y/Y tests PASS

#### 3. Layer 2 · 运行态、持久层与公网静态资源
- 服务健康 (`3082` + `3088`): 全部组件 `ready`，`errors: {}`
- SQLite `PRAGMA integrity_check`: N/N 项目均为 `ok`
- 公网 HTTPS `/sidebar` 与静态资源 (`app.mjs`, `decision-view.mjs`, `alert-engine.mjs`, `styles.css`, `icon.svg`): 全部 200 且 MIME/体积正常

#### 4. Layer 3 & 4 · 真实环境全链路行为 + 内容质量 + 浏览器实测
- 实测项通过率: X/X PASS
- 多仓与跨平台鉴权隔离: [列出实测结果]
- 角色权限边界（4+1 角色）: [列出实测结果]
- 工作流阶段与流转（Issue/PR 关键样例）: [列出实测结果]
- 内容质量核查（工具名/脱敏/无硬编码/无内部日志/文案精炼度）: [列出核查结论与异常数]
- 浏览器 DOM 交互（登录切仓竞态、卡片激活、JS 报错数）: [列出实测结果]

#### 5. 发现的问题与闭环状态
- [无，或逐条列出：现象 -> 根因 -> 修复文件 -> 新增护栏测试 -> 复测结果]
```
