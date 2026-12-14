# 在受信宿主接入第三方插件与交付画像

本页说明当前已有真实执行路径的 Issue 分诊插槽，以及 PR 交付记录如何进入双画像。操作示例在本地临时仓库验证，生产变更仍需仓库和平台各自的授权。

## 一、先在本地验证参考插件

在仓库根目录运行下列命令。测试使用本地 SQLite、模拟平台、真实策略编译器、真实 Node 子进程和两款 Python 画像插件。无需平台令牌、联网或付费模型。

```sh
pnpm --dir packages/policy-engine exec vitest run tests/workflow-topology.spec.ts
pnpm --dir superagent exec vitest run tests/profile-delivery-and-slot-execution.spec.ts tests/profile-plugin-bridge.spec.ts
pnpm --dir superagent run build
```

检查构建目录同时包含 `superagent/lib/index.js` 和 `superagent/lib/slot-worker.js`。以下命令只运行参考插件，输入是 Issue 编号和合规候选人数。

```sh
worker="$PWD/superagent/lib/slot-worker.js"
printf '%s' '{"number":42,"candidateCount":2}' | env -i "$(command -v node)" --permission --allow-fs-read="$worker" "$worker"
```

预期返回 `{"slotId":"issue.triage-assign","pluginId":"reference-owner-rotation","version":"1.0.0","index":1}`。索引从 0 开始，表示选取原候选列表的第二人。该测试不触发指派。

## 二、在目标仓库试运行

1. 宿主随版本安装了 `reference-owner-rotation@1.0.0`。在受保护目标分支的 `.community-workflow/policy.yaml` 中合并下列声明。示例为 v1，v2 对应入口是 `business.slot_plugins`。保留原有仓库规则和出口设置，先确认 `reviewer_recommendation` 的实际出口为 `shadow`。
2. 在目标项目策略管理界面开启 `thirdPartySlotManifestLoader`，或在未被持久化开关覆盖的独立实例设置 `COMMUNITY_ENABLE_3P_SLOT_PLUGINS=true`。刷新受保护基线。运维台接口要求受权身份和 `x-orchestrator-request: 1`。
3. 在 `GET /orchestrator/api/policy/audit` 的 `registeredSlotPlugins` 核对插槽、标识和版本。这里能证明声明通过校验。要确认执行，另查下文的 `slot_execution` 回执。
4. 使用本地模拟平台创建尚无人认领且通过前置检查的 Issue。已有负责人、已关闭事项和未结束的新人认领期不会触发这个替换。核对自动化测试中的 #42，在两名负责人 Alice、Bob 中选出第二名。
5. 确认影子结果后，再由有权限的维护者决定是否将 `reviewer_recommendation` 调至 `auto`。此变更会影响整个场景。仅在 `auto` 时参考插件可缩小本次派单的候选集合，实际写入仍由原工作流通过出口策略执行。`draft` 和 `shadow` 只演算，沿用原候选集合。`off` 不执行该插件。三者与关闭第三方插件开关的区别在于，关闭开关还会清空已注册的仓库清单。

```yaml
version: 1
orchestration:
  slot_plugins:
    issue.triage-assign:
      plugin_id: reference-owner-rotation
      version: "1.0.0"
      requires_write_token: false
egress:
  scenarios:
    reviewer_recommendation: shadow
```

### 接入团队自己的实现

- 宿主维护者先审查源代码和依赖，再把独立入口加入 `superagent/tsdown.config.ts`。参照 `src/app/slot-worker.ts`，只读取标准输入中的两个正整数，标准输出仅允许一个 JSON 对象，包含准确的 `slotId`、`pluginId`、`version` 和合法整数 `index`。候选人的身份、平台令牌、工单正文、评分、目录和仓库策略均不会传入。候选身份只能由宿主从既有维护者列表解析。
- 在 `src/app/trusted-slot-executors.ts` 的宿主目录构造函数中，用 `install(manifest, moduleUrl)` 安装固定的本地入口。沿用 `REFERENCE_OWNER_MANIFEST` 的分诊插槽、阶段 `I1`、出口场景、空数据源和零写凭据声明，为团队指定独立 ID 和版本。入口 URL 由宿主源码指定，开发态使用对应的 `.ts`，构建态使用同目录的 `.js`。升级时登记新版本，保留旧版本供回滚。仓库 YAML 不能指定路径、命令、环境变量或下载源。
- 每次调用创建独立进程，清空继承环境，启用 Node 权限模型，仅授权读取指定入口文件。输出缓冲上限为 4096 字节，运行超时取声明时限与 5 秒中较小值。Node 权限模型不构成不受信任代码的安全沙箱。宿主仅安装经审核的实现，需要更强隔离时另行配置操作系统和网络隔离。
- 此参考执行器不挂载共享子库，`reads_from` 和 `writes_to` 应为空。其他插槽已有清单和选择校验，要启用实际替换，仍须为相应业务动作实现独立的输入、返回校验及工作流调用点。不能把分诊返回的索引当作代码检视、合入或 CI 结论。

### 观察、熔断与回滚

从项目的本地运维上下文执行 `bridge.stateStore.listAuditReceipts(repoKey, 20, 'slot_execution')`，或在同一项目的 SQLite 只读连接核查最近执行记录。

```sql
SELECT created_at, repo_key, json_extract(payload,'$.source') AS platform,
       json_extract(payload,'$.number') AS issue,
       json_extract(payload,'$.pluginId') AS plugin,
       json_extract(payload,'$.version') AS version,
       json_extract(payload,'$.outcome') AS outcome
FROM policy_audit_receipts
WHERE json_extract(payload,'$.kind') = 'slot_execution'
ORDER BY seq DESC LIMIT 20;
```

`auto` 表示选中执行器并采纳候选索引，是否成功派单另查出口回执及平台负责人。`shadow` / `draft` 表示运算完成但未替换候选。版本缺失、熔断关闭、策略更新等情况记为 `fallback`，超时、崩溃或非法返回记为 `failed`。两者均回到原候选。无仓库绑定或开关关闭时不会新增执行记录。

如遇异常，在策略管理界面选择熔断目标 `plugin:reference-owner-rotation`、级别 `off` 并填写原因。对应 API 为 `POST /orchestrator/api/policy/circuits/trip`，请求字段是 `targetKey`、`targetMode`、`reason`。这会限制该插件 ID 的所有版本。核查 `GET /orchestrator/api/policy/circuits` 后，按需回滚仓库版本或关闭开关。修复后先运行回归，由有权限的维护者在冷却期结束后执行 `policy/circuits/reset` 并填写审计理由。

## 三、核验交付记录进入双画像

### 交付事实与画像建议各自受控

- `deliveryClosureAssetFeedback` 对应 `COMMUNITY_ENABLE_DELIVERY_ASSET_FEEDBACK`。开启后，平台确认合入或明确关闭未合入的 PR 会写入 `delivery_profile_feedback` 审计和持久化待消费记录。两者使用同一 SQLite 保存点。平台、仓库、正整数 PR 编号、受审提交和作者缺一时，记录不进入画像统计。
- `externalProfilePlugins` 对应 `COMMUNITY_ENABLE_PROFILE_PLUGINS`。开启后，真实插件按平台读取受授权快照。GitCode 使用 `CANN_CONTRIBUTOR_STORE_PATH` 和 `CANN_MAINTAINER_STORE_PATH`，GitHub 使用 `CANN_GITHUB_CONTRIBUTOR_STORE_PATH` 和 `CANN_GITHUB_MAINTAINER_STORE_PATH`。没有对应仓库的快照时不使用演示数据。
- 两个开关都开启时，宿主在可信度和分诊返回值的 `deliveryHistory` 中附带本项目的交付事实。贡献者查看合入和关闭未合入数量，维护者处理数仅表示办结操作，不能代替代码评审记录或当前负荷。画像仍只作影子对照。独立快照可能已经包含这些 PR，因此不会重复加分、改动准入、派单、审核深度或必测要求。公开帖及贡献者端不展示这些内部信息。

### 读回与重试

在获授权的本地维护者调试上下文，以已有的 `PolicyEngineBridge` 实例读取当前项目。以下使用测试账号。

```ts
const profiles = bridge.stateStore.deliveryProfiles
const rows = profiles.read('github', 'fixtures/widgets', ['writer', 'alice'])
const recovery = profiles.replay()
```

使用测试中的 PR #17。第一次确认合入后，作者 `writer` 的 `merged` 为 1，办结人 `alice` 的 `handled` 为 1。同一平台、仓库和 PR 重放不会重复累计。GitHub 对登录名忽略大小写，GitCode 保持精确匹配。关闭后重新打开并最终合入，以最终合入为准。迟到的关闭记录不能覆盖已合入事实。

查询 `SELECT count(*) FROM policy_profile_pending` 可以检查当前数据库积压。每次交付、画像查询或显式 `replay()` 最多处理 64 个待消费记录，失败项移至队尾以便重试。修复数据库写入问题后核查 `pending` 是否回落到 0，再用 `read` 核对具体账号。不要删除待消费记录或直接修改外部画像快照。若保存点本身提交失败，本地没有可重放记录，需要先用平台事实对账。升级时从仍保留的审计、待消费记录及画像投影恢复交付流。已淘汰且无其他记录的数据需要平台对账。

`tests/profile-delivery-and-slot-execution.spec.ts` 模拟 SQLite 消费写入失败，验证重试、去重、同名仓库隔离、审计滚动淘汰后的读取和真实 Python 插件联读。测试不代表真实平台写入验收。


## 交付流的外部消费与确认

用宿主绑定的运维身份访问 `GET /orchestrator/api/policy/delivery-feedback`，每次传同一 `repoKey`、`consumerId` 和 `onlyUnacked=true`。请求头须含 `x-orchestrator-request: 1`。按返回的 `nextCursor` 填入下一次的 `cursor`。消费方在自己的数据库中按仓库和 `receiptId` 去重并提交，提交成功后再调用 `POST /orchestrator/api/policy/delivery-feedback/ack`，传入同一仓库、消费者及 `receiptIds` 数组。若中断则从首个未确认项重读，重复确认不重复入账。跨仓、冒名、身份未绑定及无运维权限均应拒绝。

宿主进程内的通用执行器只用于已经审核的受信适配器。重新注册声明会使先前绑定失效，须按仓库重新绑定。超时回退不能中止任意进程内代码。第三方代码要在无凭据、受限资源的进程或独立执行环境运行。
