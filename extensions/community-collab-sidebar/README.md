# Community Collab Sidebar Extension (`oss-compass.community-collab-sidebar`)

面向开源社区贡献者与维护者的 IDE 原位协同侧边栏扩展（兼容 VS Code / Cursor / Antigravity / OpenCode），通过后端 `@community-workflows/mcp-gateway`（支持公网 HTTPS、本机回环及局域网 `http://<IP>:PORT` 访问）提供透明待办追踪、动态知会、CI 诊断、Draft 审发、Decision 拍板与人工接管能力。

## 视图与交互说明
- **贡献者视图**：聚焦 **「待办追踪」** 与 **「动态知会」** 两个标签页（提交前预检与仓规校验由 IDE / Agent 通过 MCP 工具按需调用）；针对规范整改与有效性验证待补证（`needs_info` / `invalid`）分别给出精准状态说明，支持一键 **「确定 / 交给 Agent 处理」**（在 Twin Studio 模式下直连左侧 DeepSeek CLI）与 **「查看原帖」** 直跳仓库原始 Issue / PR 页面。
- **维护者 / Committer 视图**：
  - 分诊分流完成前仅推送需维护者决策的审批卡，不对普通前置变动发送多余知会；
  - 支持同根重复处置、**分诊指派失败改派负责人**、**文档类自动修复 · 启动审批**、PR 代码评审及 CI 诊断等 4 段结构化决策卡；
  - 严格按目录范围鉴权：路径受限 Committer 可审批授权子目录内的 PR 草稿及已路由给本人的 Issue 治理草稿，跨目录 PR 自动只读隔离。

## 安全说明
- 个人 GitCode / GitHub PAT 仅保存在宿主 IDE 的 `SecretStorage` 中，**绝不写入仓库文件或插件配置**。
- 侧边栏只连接 `3088` 用户网关，不提供运维台 `/orchestrator/*` 入口（管理面仅在 `3082` 本机访问）。
- 兼容非 HTTPS 局域网地址：内部请求 ID 与剪贴板复制均内置安全降级，不依赖浏览器安全上下文专属 API。

## 打包为 `.vsix` 安装包
```bash
cd extensions/community-collab-sidebar
npm run package:vsix
# 输出: dist/community-collab-sidebar-0.2.4.vsix
```

## 安装与配置
1. 在 VS Code / Cursor / Antigravity 中执行 **Extensions: Install from VSIX...** 选择生成的 `.vsix`（或直接以开发扩展目录加载本目录）。
2. 在设置中配置 `communityCollab.gatewayUrl` 为团队部署的 HTTPS 网关地址（例如 `https://<YOUR_PUBLIC_DOMAIN>`）。
3. 执行命令面板 `社区协同：设置 GitCode 个人访问令牌 (PAT)` 录入个人 PAT 即可自动识别角色并加载对应视图。
