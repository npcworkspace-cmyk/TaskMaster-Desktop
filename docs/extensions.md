# 浏览器扩展

从主页打开「扩展和书签」。可以在精选里下载，也可以粘贴公开 GitHub 仓库、Release 标签页或 Release 内的 ZIP / CRX 下载链接。输入仓库链接时会读取最新正式发布。选择明确的安装包后，应用会校验 GitHub 发布的 SHA‑256 和文件长度，再导入扩展库。下一步可选应用到哪些 Profile。

GitHub 导入支持 16 MiB 以内、具有公开校验信息的发布附件。GitHub API 限流时，应用会从官方发布页面读取附件校验值，再核对下载地址和精确文件长度。也可以从发布页下载扩展文件后手动导入。导入成功后，可从扩展行打开设置，按需要同步到其他 Profile。[GitHub Release 附件说明](https://docs.github.com/en/rest/releases/assets)

## 精选和兼容性

目前精选包含 **uBlacklist 10.1.2**。已在本机 Chromium 中验证安装、保存设置，以及通过规则隐藏指定搜索结果。设置可从一个已应用的 Profile 同步到另一个。扩展自己的云账号同步取决于浏览器支持的接口。[uBlacklist 官方发布](https://github.com/iorate/ublacklist/releases/tag/v10.1.2)

扩展出现在库里或能打开设置页，代表对应步骤成功。Chromium 部分 Chrome 扩展接口在 Electron 中不可用，后台处理可能因此失败。脚本猫 1.5.2、Violentmonkey 2.50.0 MV3 和 uBlock Origin Lite 2026.1127.1828 的官方包在本机测试中均未完成后台启动。SingleFile 1.44.1 的官方 source 附件包含 Firefox 配置，在本机应用时未能通过快捷键校验。[Electron 扩展接口](https://www.electronjs.org/docs/latest/api/extensions)

## 更新精选

维护者可更新仓库中的 [catalog/extensions.json](../catalog/extensions.json)。版本 `1` 的每个条目填写 `id`、`name`、`version`、`description`、`sourceUrl`、`packageUrl`、`bytes` 和 `sha256`。提交前，使用官方附件验证安装、设置和网页效果。应用打开目录时会在后台刷新，先核对确切版本的 GitHub 附件摘要及字节数，再展示通过校验的目录。离线或校验失败时会继续使用内置目录或上次成功读取的目录。

已下载的同一份安装包会复用。选取其他已发布版本会下载一份独立安装包，应用到哪些 Profile 仍由用户选择。
