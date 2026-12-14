# Issue 沙箱复现与辅助修复的隔离验收

运行前须区分两种约束。DSH 的 `full` 表示该后端满足文件写入策略。macOS 本地提供方仍允许默认读取和网络访问。主流程会先过策略引擎的工具规则，再核对 DSH 选定的后端和原始命令，最后用该平台的严格配置运行。缺少其中任一项，禁止直接调用普通 shell。

## 接入条件

1. 宿主向 DSH 注入可信的 `sandbox.confine` 服务。macOS 要有 `/usr/bin/sandbox-exec` 及系统 `dyld-support.sb`。执行前在目标 OS 和 DSH 版本运行下方验收。
2. 按仓库启用 `COMMUNITY_ENABLE_SANDBOX_REPRO=true`，将 `autoResponder.verifyValidity`、`autoResponder.sandboxVerify` 设为 `true`。设置受托的 `sandboxCommand` 和 `sandboxTimeoutSeconds`。命令仅接受管理员配置的 `/bin/sh -c` 脚本，禁止把 Issue 正文、模型输出或未审核的附件拼入命令。
3. 将 `COMMUNITY_SANDBOX_INPUT_ROOT` 指向宿主独占的绝对路径。宿主按 `<root>/<forge.source>/<owner>/<repo>/<Issue号>/` 预置经过审查的最小复现材料。例如 `<root>/github/acme/demo/42/input`。以只读目录原子发布，运行期间禁止其他用户修改。按实际配置的 `forge.source` 选择目录。脚本可读取 `ISSUE_NUMBER`，不能依赖原始主仓、宿主 HOME、网络或平台凭据。
4. 脚本的退出码 `0` 表示该输入未复现，`1` 专用于已确认的断言失败，其他错误请返回 `2` 以上。依赖缺失、网络失败、权限错误及测试未运行不得折算为断言失败。只有受托脚本能保证这个语义，禁止忽略错误或压制拒绝信息。该结论只覆盖此次复现材料，不能推断主干当前版本已修复。
5. 在 `issue.sandbox-repro` 中核对仓库、单号、来源、`inputSha256`、`commandSha256`、隔离类型和退出码。缺失输入、非缺陷、隔离不完整、检测到拒绝、超时或启动失败时均不追加复现结果。原始标准输出和错误流不发给模型，也不进入公开评论。

## 隔离边界

- 仅向一次性临时副本复制普通文件。拒绝符号链接、硬链接、设备、常见私密文件名和 `.git`。上限 64 MiB、10,000 个条目、深度 32。文件名检查无法识别源码中的密钥，宿主须事先移除所有敏感资料。
- macOS 采用默认拒绝的 Seatbelt 配置，仅允许所需系统工具、动态加载、有限的系统读取及副本读取，禁止网络。Issue 与辅助修复均使用只读模式。可写模式仅供明确要求在副本内写文件的受托任务。子进程采用固定 `PATH=/usr/bin:/bin`，HOME 和 TMPDIR 指向副本。标准输入上限 1 MiB，输出合计上限 256 KiB。
- Linux 默认不运行。受控宿主须明确设置 `COMMUNITY_SANDBOX_LINUX_BWRAP=/usr/bin/bwrap`，并由 DSH 选中 bwrap。程序检查二进制的属主和写权限，要求独立命名空间、无网络、去除能力，仅挂载系统程序库、必要的进程和设备目录及副本。Landlock 回退、普通 shell、自定义未识别后端和其他平台均拒绝。Linux 必须在目标机另行验收。
- 这是受托命令的最小权限边界。对任意第三方代码，仍须使用独立低权限账号和一次性虚拟机，并限制 CPU、磁盘、内存、进程数。进程组超时终止无法替代这些宿主限额。

## 本机实测

在 `superagent` 目录执行 `node scripts/verify-production-sandbox.mjs`。需要支持 TypeScript 转换的 Node 和本机安装的 DSH。默认从 `/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai` 加载真实 Cordis 和 LocalSandboxProvider，其他安装位置可设置 `DSH_MODULES` 指向相同层级的可信绝对目录。

脚本只在本机创建一次性目录、SQLite 和 127.0.0.1 动态监听端口。依次核验标准输入、环境隔离、只读拒写、允许修改副本且原始材料不变、越界读写拒绝、回环连接被拒绝、超时和符号链接。最后通过 `CommunityDispatch.autoRespondIssue` 验证真实策略引擎和验证证据库，使用合成仓库及 Issue，不访问托管平台。只有 `result=PASS`、`connections=0`、`issueEvidence=1` 且 `deniedEvidence=0` 才通过。此脚本针对 macOS 环境，其他平台需对相同场景单独实测。
