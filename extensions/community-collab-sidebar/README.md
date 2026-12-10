# Community Collab Sidebar Extension (`oss-compass.community-collab-sidebar`)

面向开源社区贡献者与维护者的 IDE 原位协同侧边栏扩展（兼容 VS Code / Cursor / Antigravity / OpenCode），通过后端 `@community-workflows/mcp-gateway`（默认支持公网 HTTPS 或本机回环地址）提供提交前预检、透明进度、CI 诊断、Draft 审发、Decision 拍板与人类接管能力。

## 安全说明
- 个人 GitCode / GitHub PAT 仅保存在宿主 IDE 的 `SecretStorage` 中，**绝不写入仓库文件或插件配置**。
- 严禁通过该侧边栏访问运维台 `/orchestrator/*`（服务端与 Nginx 双重物理隔离 `403`）。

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
