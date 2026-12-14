# CI/NPU 调度与合入验收

## 如何判断可上线

先跑本机隔离验证，再用获授权的测试仓、真实平台账号和真实硬件跑完整链路。两轮分别留证。本机脚本只验证协议和程序行为，不能据此认定 GitCode、GitHub、第三方流水线或 NPU 集群已验收。

### 本机隔离验证

在安装好项目依赖的 `superagent` 目录运行以下命令。需要支持 `--experimental-transform-types` 的 Node.js、Git 和支持 `req -addext` 的 OpenSSL。

```sh
node scripts/verify-production-ci.mjs
```

脚本仅监听 `127.0.0.1` 随机端口。临时 TLS 证书仅由子进程通过 `NODE_EXTRA_CA_CERTS` 信任。子进程使用单独的临时 HOME 和 Git 配置，生成临时 Ed25519 密钥对，创建一次性 Git 仓和 SQLite 库，退出时清理。无需平台令牌、系统证书修改或真实硬件。运行环境须允许本机回环监听。

预期结果为 `PASS`，包含两次派单、七次读取、两个 CPU 模拟作业和两次临时 Git 分支更新。重复触发不会重复派单。挂起和篡改签名均阻止合入。实际合入 SHA 与候选 SHA 不同但树和父提交完全相同时可核验通过。树不一致时记录 `unverified`。

## 配置与授权

由部署方在受信任的 SuperAgent 服务进程中设置以下配置。凭据不得写入仓库、PR、临时工作区、插件配置或工单。调度端应使用独立身份，按平台与仓库限制作用域，做好轮换和泄露响应。

| 配置 | 作用 |
| --- | --- |
| `COMMUNITY_ENABLE_EXTERNAL_CI_NPU` | 默认关闭。开启后，PR 通过上游流程及已启用的规范检查后，根据实际目标分支、改动目录和策略生成计划。命中必测作业或硬件时才联系外部调度端。 |
| `COMMUNITY_ENABLE_NPU_SHA_RECEIPT_GATE` | 默认关闭。开启后，必测硬件命中时在每次合入前主动只读拉取新回执。允许与调度开关分别配置，外部系统须已有对应计划。只开启调度不会强制合入验收。 |
| `COMMUNITY_CI_NPU_URL` | 固定的 HTTPS 服务基址，如 `https://ci.example.test/v1`。不得带用户名、密码、查询串或片段。禁止重定向。 |
| `COMMUNITY_CI_NPU_PUBLIC_KEY` | 可信 CI 签名方的 Ed25519 公钥，SPKI PEM 格式，支持真实换行或反斜线 n 转义。私钥仅留在 CI 签名服务，受测 PR 不得读到私钥或修改签名逻辑。 |
| `COMMUNITY_CI_NPU_TOKEN` | 可选，单独授权给 CI 服务的 Bearer 令牌，仅允许调度及查询目标仓作业。严禁复用托管平台写令牌。 |
| `COMMUNITY_ENABLE_DELIVERY_ASSET_FEEDBACK` | 控制内部交付记录与关联 Issue 回告。独立于验收开关，不能放行缺证合入。 |

配置开关时同时核对 3082 的生效值和持久化覆盖。仓库验证规则由策略引擎编译，实际输入包括目标分支通配符、路径通配符、必测作业和硬件标签。高可信账号同样适用。硬件规则应明确配置用例，回执必须包含对应设备的非空通过用例清单。

## 调度与回执契约 v1

规范实现见 `src/app/trusted-ci.ts`，可执行对端示例见 `scripts/verify-production-ci.mjs`。服务端必须自己拉取平台元数据并核对仓库、PR、授权、候选提交、父提交和实际检出树。禁止根据调用者传入的字段直接签发通过回执。

1. 服务端接收 `POST {基址}/runs`，JSON 请求体为 `buildCiPlan` 生成的对象附加 `priority`。`Idempotency-Key` 必须等于 `planId`。后者是固定字段顺序的 `JSON.stringify(binding)` 的 UTF-8 SHA-256 小写十六进制，排除 `priority` 与 `planId`。字段依次为 `version, source, repoKey, prNumber, headSha, baseSha, targetBranch, checkoutSha, treeSha, verificationHash, requiredCiJobs, hardware`。`source` 为 `github` 或 `gitcode`，`version` 为数字 1，硬件列表元素为 `{label, jobs}`，标签和作业字符串按 JavaScript 默认排序去重。
2. 调度端按该键持久化去重。重复请求必须返回同一任务，不能重复申请算力。客户端接受 2xx 或重复键 409，随后查询回执。单次派单及查询共用 8 秒超时。网络结果未知时，下次触发重用原键。重复 PR 轮询在 30 秒内复用调度缓存，强制重检和合入验收不依赖这层缓存。
3. `GET {基址}/runs/{planId}` 携带 `X-Community-CI-Nonce` 随机 UUID。未完成返回 HTTP 202。完成后返回 HTTP 200，正文是 UTF-8 JSON，最大 128 KiB。响应头 `X-Community-CI-Signature` 是 Ed25519 对**本次正文精确字节序列**签名后的标准 Base64。每次请求须回填本次随机数并重新签名，禁止缓存响应或对签名后的正文重新排版。
4. 同一计划的 `attempt` 必须从正整数单调递增，同一尝试除随机数外的结果必须固定。服务端返回最新一次尝试。示意结构如下，尖括号为占位符，Git 对象 ID 使用完整的 40 或 64 位小写十六进制。

```json
{
  "version": 1,
  "planId": "<64 位计划摘要>",
  "nonce": "<请求中的 UUID>",
  "runId": "run-123",
  "attempt": 1,
  "headSha": "<PR 头提交>",
  "checkoutSha": "<候选合入提交>",
  "treeSha": "<实际检出树>",
  "passed": true,
  "passedJobs": ["smoke-npu"],
  "hardware": [
    {
      "label": "npu:A2",
      "device": "<受信执行器采集的真实设备标识>",
      "passed": true,
      "passedJobs": ["smoke-npu"]
    }
  ]
}
```

只有签名、随机数、计划、头提交、候选提交、树、物理卡型、必测作业与通过结果全部匹配才放行。普通插件向证据库追加同名记录、旧版无签名记录或旧的成功回执均无法代替本次读取。调度端需要隔离执行环境和签名环境，实际设备标识及运行日志由签名方负责证明和保留，客户端不能独立证明硬件真实性。

## 合入后核对与故障处置

- 平台应提供 PR 的 `merge_commit_sha` 和按 SHA 查询提交的 `commit.tree.sha` 与 `parents`。候选合并提交必须恰好包含按顺序排列的基线和 PR 头提交。平台未提供候选提交、仅支持变基或压缩合入、父提交顺序不符合约定时，先核实平台能力和合入策略。不得用 PR 头提交冒充候选合入树。
- 已启用真机门禁的必测路径中，签名失败、服务不可用、回执缺失、策略变化或提交变化会阻止本次合入。排障时检查证据中的 `planId`、平台、仓库、单号和策略版本。在 CI 侧按原计划查询或重试，避免另行重复派单。
- 平台返回合入成功后，系统按实际合入 SHA 复读树和父提交。读回失败或不匹配时，已发生的合入无法由本次检查撤销。系统记录 `ci-final-reconciliation` 为 `unverified`，工作流不主动关闭关联 Issue。平台自身的自动关单规则仍可能生效。维护者应立即复验实际合入提交，按仓库发布制度冻结后续发布并决定修复或回退。
- 本机账本使用受限容量和不可变追加记录。远端调度服务须持久保留幂等键、每次尝试的作业清单、设备证明及原始日志，保障跨进程和长周期追溯。多副本间不能依赖单机内存锁消除重复请求。

## 真实联调验收清单

1. 在获授权的测试仓固定策略版本，分别验证 GitHub 和 GitCode 的读提交、候选合并提交、实际合入 SHA、预期头提交保护及权限撤销行为。缺一项不得扩大开放范围。
2. 验证纯文档不申请卡，高风险变更提交一次真实作业。核对设备型号、作业 ID、必测用例、检出树以及 CI 持有的签名私钥与服务端公钥是否匹配。
3. 复测重复事件、进程重启、网络超时、暂不可用、过期尝试、签名错误、漏测卡型、基线推进与 PR 追加提交。核实错误不能凭旧成功记录放行。
4. 由授权维护者在测试仓合入，复核最终 SHA、树、父提交、证据和关联单回告。保留脱敏结果，确认可追溯后再决定是否上线。

## 旧版 HMAC 回执兼容接口

保留 `POST /orchestrator/api/policy/evidence/npu-receipt` 作为独立的机器观测入口。请使用仅供该服务使用的强随机密钥配置 `COMMUNITY_NPU_RECEIPT_HMAC_SECRET`，请求头 `x-community-receipt-signature` 传入 `sha256=` 加原始 JSON 字节的 HMAC-SHA256 小写十六进制值。继续遵循管理端的本机访问和请求头要求，勿向公网开放。未配置密钥、签名错误或缺少签名时返回 403，运维身份不能代替机器签名。

签名正文必须包含已绑定的 `repoKey` 和 `source`（`github` 或 `gitcode`），以及 `prNumber`、`commitSha`、`hardwareLabels` 和 `passed`。保留 `evidenceId`、`executedJobs`、`passedJobs`、`pluginId` 和 `summary` 可选字段。请使用完整 SHA。兼容接口仍可存储旧版短 SHA，但不做前缀匹配。提供方不可使用保留的 `trusted-ci` 身份。

- 每次新执行使用新的外部 `evidenceId`。服务端按仓、来源、PR、SHA 隔离该标识。相同请求重试返回原记录，相同作用范围和标识对应不同内容时返回 409。未指定外部标识时按签名字段生成稳定标识。
- `legacyNpuReceiptStatus` 仅报告同一作用范围及卡型的 HMAC 观测。旧协议没有可信执行序号，出现失败后，重复或迟到的成功都不能撤销同一版本的失败。更换密钥后旧记录仍留存，但无法通过新密钥复核。
- HMAC 回执不能证明候选树、父提交、实际物理设备和作业计划。它独立于合入授权。合入流程必须通过 Ed25519 新鲜回执验证，并在合入后核对实际提交及代码树。可信回执按调度器与计划精确查询，大量其他观测不会把新失败挤出查询范围。
