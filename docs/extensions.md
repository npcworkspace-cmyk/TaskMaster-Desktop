# 浏览器扩展管理（真实 Chrome CDP 模式）

自 `v1.0.0` 起，TaskMaster Desktop 直接托管本机真实 Google Chrome，不再受 Electron 内置扩展 API 限制。扩展管理通过真实 Chrome 的 `--enable-unsafe-extension-debugging` 与 CDP `Extensions.*` 协议实现：

- **批量热装（免重启）**：已运行中的本机 Chrome Profile 通过 `Extensions.loadUnpacked` 立即热加载，未启动的 Profile 在下次启动时按严格时序（先装齐扩展，再打开业务 URL）自动挂载。
- **跨 Profile 设置同步**：通过扩展 Service Worker 或扩展页 CDP Session 调用 `Extensions.getStorageItems` / `Extensions.setStorageItems` 同步 `local` 与 `sync` 存储，并自动剥离 `password`、`token`、`apiToken`、`cookie`、`secret`、`authorization` 等敏感凭据键。
- **热卸载与批量分配**：支持在扩展库中将扩展一键分配到全部本机 Profile、解除单个 Profile 关联或全局卸载。
- **B2B 扩展侧边栏隔离**：Chrome 扩展在网页中注入的 `chrome-extension://` 侧边栏（如 Apollo / Lusha / Snov 等）默认从 Agent 的 `browser_observe` 快照中隔离以防干扰主业务操作；若确实需要读取扩展侧边栏，可显式传入 `includeExtensions: true`。
- **比特浏览器边界**：扩展库仅管理本机 Chrome Profile，绝不干涉比特浏览器内的任何扩展配置。

## 安装来源

- 本地解包扩展文件夹（保留 `manifest.key` 确保跨重启扩展 ID 稳定）
- 本地 `.zip` / `.crx` 扩展包
- Chrome 网上应用店链接或扩展 ID（CRX3 校验入库）
- 公开 GitHub 仓库 / Release 附件（校验 SHA-256 与文件长度）
- 内置精选目录 [catalog/extensions.json](../catalog/extensions.json)
