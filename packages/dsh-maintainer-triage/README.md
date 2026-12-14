# Harness 维护者画像分诊推荐插件（`dsh-community-maintainer-triage`，v0.6.1）

面向开源社区 **Issue 分诊派单（`I1` · 标准插槽 `issue.triage-assign` / `③ Issue 分诊派单插件`）** 与 **PR 合入验收派审（`P5` · 标准插槽 `pr.merge-acceptance` / `⑤ PR 合入验收插件`）** 的无状态 DeepSeek Harness 插件。作为“三库一画像”中 **`开发者画像库 · 维护者画像`** 的核心消费与推荐引擎，**统一涵盖 `Maintainer`（SIG 跨仓维护者）与 `Committer`（单仓或指定目录审核人）双角色**，对齐 `oss-compass/community-agentic-workflows` 策略引擎统一四角色 RBAC、跨仓 SIG 名册与候补观察期陪审规约（`37b7ca39`），根据权威名册、可验证负荷余量/防过载状态（burnout）、模块履历与候补观察期导师配对规则，输出带优先级（`A / B / C`）的主推荐清单（`recommended_list`）及非放行计票的观察期陪审清单（`co_reviewers`）。

配套指标体系与升保/国强对齐清单见：[维护者画像指标体系与数据对齐清单_v0.1.md](docs/维护者画像指标体系与数据对齐清单_v0.1.md)。

## 接入 SuperAgent 主流程

`COMMUNITY_ENABLE_PROFILE_PLUGINS` 默认关闭。启用后，GitCode 和 AtomGit 读取 `CANN_MAINTAINER_STORE_PATH`，GitHub 独立读取 `CANN_GITHUB_MAINTAINER_STORE_PATH`。请分别指定只读 JSON 或 SQLite 快照，按实际平台分库存放，仓库名须与目标单匹配。未配置或读取失败时沿用内置规则，不加载演示样本。主流程以确定性模式调用，只记录派审建议，不据此改派，观察期陪审不计放行票。

## 架构定位与安全边界

- **所属层级**：v1.0 架构 **L4 无状态领域插件**（附静态清单 [plugin-manifest.json](plugin-manifest.json)）。
- **零写权限 & 热路径零外部请求**：不持有任何 AtomGit / GitCode / GitHub 写凭据，插件热路径不发起任何远程治理拉取（拒绝任何外部 HTTP URL 名册源，`SA-COMP-04`）。
- **输出属性**：所有推荐均为 `authority: "Hypothesis"`，默认建议运行于 `egress_mode_recommended: "shadow"` 后台对照模式（外层是否强制锁定 shadow 与权限网关由宿主编排层与写入网关控制）。
- **零外部 Python 依赖**：Python 引擎 100% 使用标准库（Python 3.10+，`json` / `sqlite3` / `re` / `urllib`），无需创建 `.venv` 或执行 `pip install`。

## 混合增强 3 步机制与 `v0.6.1` 治理闭环

1. **第 1 步 · 模块意图补齐（按需触发模型）**：
   - 若已命中已知模块标签、目录通配模式（支持中间 `*`、`**` 与末尾 `/` 目录通配，拒绝 `../`、绝对路径及误吃 `.dir`）或负责人路径 → **直接跳过模型**，零延迟。
   - 仅当未命中确定性信号且 `llm_mode` 允许时，调用独立固定辅助模型提取模块候选，强制校验 **`known_modules` 白名单 + 原始未裁剪字段（`work_item.<evidence_field>`）区分大小写的连续原文子串 + 同步输出 Unicode 码点区间（`evidence_span`）与 UTF-16 区间（`evidence_span_utf16`）+ 有限置信度**。模型模块线索是否影响排序在 `trace.ranking_affected_by_llm_module_hint` 透明记录。
2. **第 2 步 · 跨仓 SIG 名册、确定性打分、过载护栏与候补观察期陪审配对（永不调模型）**：
   - **跨仓 `sig_roster` 与仓内 `OWNERS` 合并优先级**：兼容上游 `PolicyEngine` 编译的 `ResolvedRepoSigRoster`（驼峰/下划线双格式，绑定 7～64 位十六进制 `roster_commit_sha`）。当同时提供单文件仓内 `owners_text`（扁平 `OWNERS`）与跨仓 `sig_roster` 时，仓内扁平 `OWNERS` 显式声明的根角色（及显式 `candidate_committers`，含空数组 `[]` 清空）优先，多目录规则由 `sig_roster.pathOwners` 或完整 `sig-info.yaml` 承载；若 `owners_text` 为含 `repositories:` 的完整 `sig-info.yaml`，则整表替换全部正式角色并清除旧名册锚点。
   - **`strict_case_gitcode_id` 大小写契约**：启用 `sig_roster`（或显式 `strict_case_gitcode_id: true`）时，正式名册与候补名册按 `cann-robot` 口径**严格区分 `gitcode_id` 大小写**；同时 **PR 作者自审排除（`self_review_forbidden`）始终保持大小写不敏感硬过滤**，杜绝大小写差异导致自己审自己。
   - **候补观察期 `candidate_committers` 陪审闭环（下线旧扁平 `potential_candidates`）**：
     - 统一要求结构化字段：`gitcode_id` + `mentor`（正式带教导师）+ `paths`（`1..50` 条限定路径通配，缺失时若父仓库节点亦未限定路径则拒绝回退全仓）+ `expires_at`（观察期截止日，可选 `started_at`）；同一账号配置多条目录规则时按条目独立校验观察期与路径。
     - **导师同单优先 + 非独立放行 `co_reviewers`**：在有效观察期内且路径/模块命中、未休假未过载时，同档位（`A` 或 `B`）内优先排序其正式导师（标记 `mentor_co_review_paired`），并将候补人输出至顶层 **`co_reviewers`**（`non_binding: true`，仅供同单陪审，不计正式放行票）。
     - **零越权兜底 & 自动升降级**：`candidate_committers` **永不进入 `recommended_list`**；当正式维护者全员过载（`fallback_only`）或无正式 `A/B` 档把关人时，`co_reviewers` 强制为空数组 `[]`，绝不让候补人单飞兜底。到期（`evaluated_at > expires_at`）无需改配置自动失效（记入 `excluded: candidate_expired`）；转正进入正式 `committers`/`maintainers` 后自动解除观察期限制。
   - **容量完成证据与已观测过载下界**：文件快照要求 12 项集合覆盖计数与详情子集链自洽且 `synced_at` 新鲜合法，否则一律标 `capacity_verified = false`、上限 `B` 档；直接观测值超阈值（`pressure >= 1.0`）单向维持 `C` 档并列入 `avoided_overloaded`。
3. **第 3 步 · 确定性主摘要 + 受控结构化槽位建议（零自由文本、输出字节上界）**：
   - `executive_summary` 100% 由程序模板生成（含配对的 `co_reviewers` 与导师说明）。
   - 可选 Stage 3 模型仅返回闭合枚举 `primary_action`、`candidate_angles` 及已核实 `handle`（`co_review_with_backup` 支持指向 `co_reviewers` 陪审人或次选正式人，指向 `co_reviewers` 时强制校验主责 `focus_handle` 具备正式 `committer / maintainer` 身份），由确定性代码填数渲染，附独立阶段超时、实时流式 `usage` 保留与 `<= 1.4 MB` 总 UTF-8 字节硬预算。
   - **受信配置锁定**：`allowCallerStoreOverride: false` 一并锁定 `store_path`、`scope`、`profiles`、`owners_text`、`sig_roster`、`candidate_committers`、`strict_case_gitcode_id`、`known_modules`、`module_aliases`、`module_paths` 与 `evaluated_at`。

## 数据源适配器（方案 A v0.6.1）

通过 [python/triage/adapter.py](python/triage/adapter.py) 提供只读适配器，将 `roster_commit_sha`、`sig_roster`、`candidate_committers`、`strict_case_gitcode_id`、画像内容与策略全量纳入 `snapshot_sha256` / `evaluation_sha256` 指纹：

1. **跨仓 `sig_roster` + 内联 `profiles`**：直接接收上游 `PolicyEngine` 传入的 `ResolvedRepoSigRoster` 与实时负荷画像；
2. **本地 JSON / 只读 SQLite 画像库**：传 `store_path`（只读 `mode=ro` 打开 SQLite，完整持久化 `sig_roster_json`、`candidate_committers_json`、`strict_case_gitcode_id` 与 `scope_authoritative`，保持 JSON/SQLite 语义逐字段一致）；
3. **权威 `OWNERS` / CANN `sig-info.yaml` 文本**：传 `owners_text`，两阶段块级 YAML AST 解析，同时支持 `repositories[*].entry_configs[*].path`、`repositories[*].paths / file_list` 与 `candidate_committers`。

## 从真实 GitCode / AtomGit 仓自动扫描全量 SIG 名册并同步画像

只读同步脚本 [scripts/sync-gitcode-profiles.py](scripts/sync-gitcode-profiles.py) 通过环境变量 `GITCODE_API_TOKEN`（绝不落盘）自动解析 `cann/community` 受保护分支 `master` 最新提交 `roster_commit_sha`，固定 `ref=<commit_sha>` 读取 `CANN/org-info.yaml`、扫描 `CANN/sigs/*/sig-info.yaml` 自动发现归属目标仓的全部 SIG（无需手传 `--sig`）并合并匹配 SIG 的 `README.md` Maintainer 名单，随后采集目标仓 Issue/PR 负荷生成 SQLite 与 JSON 快照：

```sh
GITCODE_API_TOKEN="<你的只读Token>" python3 scripts/sync-gitcode-profiles.py \
  --repo cann/catlass \
  --days 30 \
  --max-open-issues 200 \
  --max-recent-issues 200 \
  --max-issue-comments 400 \
  --max-open-prs 200 \
  --max-recent-prs 150 \
  --max-pr-details 160 \
  --output .runtime/cann_catlass-profiles.sqlite \
  --json-out .runtime/cann_catlass-profiles.json
```

## 本地测试与验证（完整源码工程仓库）

> 说明：本包当前随仓附带完整 Python 单元测试套件（`tests/python/`）；如需离线回放验证，可配合 `BUNDLE_GUIDE.md` 的开箱案例与 `data/samples/cann_catlass-sample-replay.json` 执行。

```sh
# Python 核心测试（跨仓 sig_roster 合并、候补分条目观察期与主池隔离、严格大小写、容量链、YAML AST 与待审状态机）
python3 -B -m unittest discover -s tests/python -v
```

## 安装到本机 Harness（可选）

```sh
python3 scripts/install.py --profile web --store-path data/mock-profile-store.json
python3 scripts/uninstall.py --profile web
```
