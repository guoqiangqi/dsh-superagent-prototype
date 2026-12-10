# 维护者画像分诊推荐插件 · 团队交付与 SA 接入指南（BUNDLE_GUIDE）

- **插件包名**：`dsh-community-maintainer-triage`（版本 **`0.6.1`**）
- **Cordis 插件 ID**：`community-maintainer-triage`
- **注册工具名**：`community_recommend_triage_assignees`
- **适用工作流节点**：**Issue 分诊（`I1`）** 与 **PR 派审（`P5`）** 共用单插件
- **架构对齐基线**：已同步 `oss-compass/community-agentic-workflows` 最新策略引擎契约（`37b7ca39`：跨仓 `cann/community` SIG 名册 + `roster_commit_sha` 版本锚定 + `strict_case_gitcode_id` 大小写契约 + 候补观察期 `candidate_committers` 导师同单优先与非计票 `co_reviewers` 陪审闭环）
- **安全与权限边界**：无状态 L4 只读插件，零平台写凭据、热路径零远程网络请求（拒绝外部 URL 名册源）；返回 `authority: "Hypothesis"` 与 `egress_mode_recommended: "shadow"`。未携带任何发送方本机配置、会话记录或 API 密钥。

---

## 1. 环境要求（零 Python 第三方依赖）

- 已安装 DeepSeek Harness CLI（实测 `dsh 0.2.2-rc.5`），终端可运行 `dsh --version`、`pnpm --version`、`node --version`（`>= 22.19` / CLI 推荐 `>= 24.9`）和 `python3 --version`（**Python 3.10+ 纯标准库即可，无需创建 `.venv` 或 `pip install`**）。
- 已通过 `dsh web` 初始化过目标配置（默认 profile 为 `web`；不支持桌面 App 保留的 `desktop` profile）。
- 若启用混合模式（`llmMode: "hybrid"`），插件默认独立使用 `deepseek-official / deepseek-v4-pro`（`reasoningEffort: "low"`），不受当前聊天窗口所选模型影响；若仅做离线确定性验证，可传 `llm_mode: "deterministic"` 或在安装时加 `--disable-llm`。

---

## 2. 一键安装与配置

将压缩包解压到打算长期保留的目录（安装后 Harness 会引用该路径，请勿移动删除），在解压后的插件根目录执行：

### 方式 A：直接挂载随包附带的 `cann/catlass` 真实公开仓离线画像库（推荐联调）

随包附带的 `data/samples/cann_catlass-profiles.sqlite` 由免 `--sig` 自动全量扫描 `cann/community` 36 个 SIG 目录生成（自动识别归属 `catlass` 与 `security` 双 SIG，锚定 `cann/community@master` 提交 `7e4e8541c0e6cb06becd21b90fea2a825f1e4486`，构建 45 份真实画像）：

```sh
python3 scripts/install.py \
  --profile web \
  --store-path data/samples/cann_catlass-profiles.sqlite
```

### 方式 B：挂载内置仿真库（`cann/ops-nn`，含 `candidate_committers` 观察期陪审演示）

```sh
python3 scripts/install.py \
  --profile web \
  --store-path data/mock-profile-store.json
```

### 可选安全锁参数（面向非受信调用方时启用）

默认允许 SA 在工具参数里传入 `sig_roster / candidate_committers / scope / profiles / owners_text / policy`。若希望把插件锁死在固定受信画像库与默认策略上，安装时可追加：

```sh
python3 scripts/install.py \
  --profile web \
  --store-path data/samples/cann_catlass-profiles.sqlite \
  --lock-store \
  --lock-policy
# 如需彻底禁用插件内辅助模型调用，再加 --disable-llm
```

安装前脚本会自动在 `.runtime/backups/` 备份原 profile 配置。安装完成后重启或热加载 `dsh web` 即可在工具列表看到 `community_recommend_triage_assignees`。

---

## 3. SA 编排调用契约速查（对齐 `37b7ca39`）

完整指标说明与数据表字段对齐清单见随包文档：[docs/维护者画像指标体系与数据对齐清单_v0.1.md](docs/维护者画像指标体系与数据对齐清单_v0.1.md)，技术细节见 [README.md](README.md)。

### 核心入参（`community_recommend_triage_assignees`）

```json
{
  "work_item": {
    "platform": "atomgit",
    "repository": "cann/catlass",
    "kind": "pr",
    "number": 2166,
    "title": "fix(gemm): update block mmad layout",
    "body": "PR description...",
    "author": "CheaterAbec",
    "labels": [],
    "changed_files": ["include/catlass/gemm/block/block_mmad.hpp"]
  },
  "llm_mode": "hybrid"
}
```

- **PR 硬约束**：`kind: "pr"` 时**必须提供上游平台规范 `work_item.author`**（插件自动去 `@`/空白并**始终忽略大小写**执行 `self_review_forbidden` 硬排除；缺失 `author` 直接返回 `input_error`）。
- **名册与画像传法（支持组合）**：
  1. **直接传上游 `PolicyEngine` 的 `sig_roster`（`ResolvedRepoSigRoster`）**：支持 `sourceRepo`、`sourceBranch`、`rosterCommitSha`（7～64 位十六进制提交 SHA）、`strictCaseGitcodeId`、`matchedSigs`、`maintainers`、`committers`、`contributors`、`candidateCommitters`、`pathOwners`（驼峰/下划线均可；若同时传单文件扁平仓内 `owners_text`，仓内扁平 `OWNERS` 优先覆盖已声明的根角色及显式 `candidate_committers`，多目录规则由 `sig_roster.pathOwners` 或完整 `sig-info.yaml` 承载；传含 `repositories:` 的完整 `sig-info.yaml` 则整表替换全部正式角色）；
  2. **传候补观察期 `candidate_committers`**：每项须含 `gitcode_id`、`mentor`、`paths`、`expires_at`（可选 `started_at`、`source`；旧版扁平 `scope.potential_candidates` 已下线）；
  3. **挂载 `store_path`（或安装默认 `profileStorePath`）**：只读加载本地 `.sqlite` / `.json` 快照（可叠加内联 `profiles` 传实时动态负荷）。

### 核心出参

- `recommendation_status`：`"recommended"`（有 A/B 档可用人选）| `"fallback_only"`（全员过载或无匹配模块，需人工协调）| `"no_eligible_candidate"`（候选池为空或全被硬排除）
- `recommended_list`：**仅含可独立承接的正式责任人（或启用时的历史相关人）** 的严格 Top-K 列表；当命中有效观察期候补人的负责路径时，其未过载正式导师在同档位内自动获 `mentor_co_review_paired` 优先排序
- `co_reviewers`：**候补观察期陪审列表（`non_binding: true`，不计正式放行票）**，含 `handle`、`mentor`、`mentor_recommended`、`paths`、`matched_paths`、`expires_at`、`reason`；**仅在 `recommendation_status == "recommended"` 且至少有 1 名 A/B 档正式责任人把关时输出**（正式池全员过载时强制为 `[]`）
- `avoided_overloaded`：因过载护栏被自动避让的相关维护者明细（不挤占 `recommended_list` Top-K 名额）
- `excluded`：硬过滤名单（`self_review_forbidden`、`maintainer_unavailable`、`candidate_expired`、`candidate_not_started`、`policy_role_disabled`）
- `executive_summary` & `llm_advisory_note`：100% 确定性主摘要 + 可选零自由文本闭合槽位建议
- `data_freshness` & `trace` & `analysis`：含 `roster_commit_sha`、`matched_sigs`、`strict_case_gitcode_id`、快照覆盖状态、策略与评估 SHA-256 指纹及 Token 用量，直接对接 `Eval-L1` 埋点。

---

## 4. 三个开箱即测体验案例

将 Harness 会话工作区设为**解压后的插件目录**，新建会话可直接复制以下提示词验证：

### 案例 1：真实 `cann/catlass` 跨仓自动名册 PR 派审（自审排除 + 过载避让 + `roster_commit_sha` 溯源）

> 请读取 `data/samples/cann_catlass-sample-replay.json`，取出 `cases` 中 `id` 为 `"real_pr_2166"` 的 `input` 对象（可去掉 `evaluated_at` 按当前时间评估，或保留 `evaluated_at` 做精确重放），原样传给 `community_recommend_triage_assignees` 调用一次。请展示自动命中的跨仓 SIG（`matched_sigs` 与 `roster_commit_sha`）、首选与次选推荐人、为什么 `@CheaterAbec` 被排除、为什么 `@yuantao_` 进入过载避让名单。

### 案例 2：正式 Committer 全员过载/休假 + 候补观察期 `co_reviewers` 同单陪审闭环

> 请读取 `examples/04-high-potential-backup.json` 中的 `input` 对象并原样调用 `community_recommend_triage_assignees`，展示为什么 A/B 档可用正式主责人仅保留兜底升级的 SIG Maintainer `@chen_ming`（带 `mentor_co_review_paired`，过载的 `@zhang_san` 被降为 C 档并列入 `avoided_overloaded`），而观察期内的 `@zhao_liu` 只进入 `co_reviewers`（`non_binding: true`）且绝不单独顶替正式主审。

### 案例 3：真实 `cann/catlass` 目录级 `entry_configs` 精准命中（`tools/` 子树）

> 请读取 `data/samples/cann_catlass-sample-replay.json` 中 `id` 为 `"synthetic_tools_probe"` 的 `input` 对象并调用 `community_recommend_triage_assignees`，展示 `tools/` 改动文件命中的 3 位专属目录 Committer 清单与路径匹配证据。

---

## 5. 随包目录结构

- `index.mjs` / `bridge.mjs` / `plugin-manifest.json` / `cordis.patch.yml`：Harness 插件入口、桥接与静态契约清单（`0.6.1`）
- `python/`：零外部依赖 Python 确定性评分、跨仓 SIG 名册合并、观察期陪审配对、YAML AST 解析与 GitCode v5 同步核心
- `data/mock-profile-store.json`：内置 `cann/ops-nn` 仿真画像库（含 `candidate_committers` 示例）
- `data/samples/`：免 `--sig` 自动扫描 `cann/community` 全量 SIG 同步的 `cann/catlass` 45 人画像库（`.sqlite` & `.json`）及 6 条可重放样例
- `examples/`：5 组覆盖过载避让、无标签混合推断、PR 自审排除、导师陪审闭环与 `OWNERS` 冷启动的标准输入输出样例
- `docs/维护者画像指标体系与数据对齐清单_v0.1.md`：指标体系、打分规则与跨团队对接说明
- `scripts/install.py` / `scripts/uninstall.py` / `scripts/sync-gitcode-profiles.py`：安装、卸载与免 `--sig` 全量名册同步脚本

---

## 6. 卸载

退出对应 Harness 实例后，在解压后的插件目录执行：

```sh
python3 scripts/uninstall.py --profile web
```

脚本会移除本插件配置补丁，使 `dsh --dump-config` 合成运行配置恢复到安装前状态（不强行覆盖安装期间用户对其他 profile 物理文件的无关修改），保留你的其他插件、模型设置与历史会话。
