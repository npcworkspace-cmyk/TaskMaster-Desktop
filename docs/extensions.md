# 浏览器扩展

从主页打开「扩展和书签」，再进入「扩展商店」。可以在精选里下载，也可以粘贴公开 GitHub 仓库、Release 标签页或 Release 内的 ZIP / CRX 下载链接。输入仓库链接时会读取最新正式发布。选择安装包后，应用会校验 GitHub 发布的 SHA‑256 和文件长度，再导入扩展库。

GitHub 导入支持 16 MiB 以内、具有公开校验信息的发布附件。GitHub API 限流时，应用会从官方发布页面读取附件校验值，再核对下载地址和精确文件长度。也可以从发布页下载扩展文件后手动导入。导入成功后，可从扩展行打开设置，按需要同步到其他 Profile。[GitHub Release 附件说明](https://docs.github.com/en/rest/releases/assets)

## 管理关联和卸载

在 Profile 的浏览器工具栏点「扩展」，可以查看本资料已关联的插件，并打开插件提供的弹窗或设置。绿点表示浏览器检测到扩展后台正在运行，普通状态不亮，检测到加载失败或后台脚本异常时显示红点。每个 Profile 单独显示自己的状态。

扩展库逐项显示已关联的 Profile。点击「详情」可以勾选或取消关联，点「保存关联」后生效。某个 Profile 的「扩展管理」也可单独移除关联并保存。扩展库中的「删除」会卸载所有关联并移除安装包。网页上已经发生的样式或内容变化，刷新标签后才会清除。

## 精选和兼容性

目前精选包含 **uBlacklist 10.1.2**。已在本机 Chromium 中验证安装、保存设置，以及通过规则隐藏指定搜索结果。设置可从一个已应用的 Profile 同步到另一个。扩展自己的云账号同步取决于浏览器支持的接口。[uBlacklist 官方发布](https://github.com/iorate/ublacklist/releases/tag/v10.1.2)

扩展出现在库里或能打开设置页，代表对应步骤成功。精选上架前还会验证扩展的主要功能。Chromium 部分 Chrome 扩展接口在 Electron 中不可用，后台处理可能因此失败。[Electron 扩展接口](https://www.electronjs.org/docs/latest/api/extensions)

Stylus 的官方 2.4.19 MV3 包在隔离测试中无法启动后台，MV2 包的样式导入也未生效。它的 IndexedDB 含样式、草稿和运行状态，现阶段的 Profile 设置同步使用扩展自己的普通存储区。[Stylus 存储说明](https://github.com/openstyles/stylus/wiki/FAQ#where-are-my-styles-stored)

这轮使用 Windows 安装包的扩展模块，在隔离测试页面复验了四个官方附件。

- **Dark Reader 4.9.136** 的两个 Chrome 包都能让网页套上基础深色样式。设置窗口一直停留在加载状态，MV3 后台报告缺少 `isAllowedFileSchemeAccess`。[官方发布](https://github.com/darkreader/darkreader/releases/tag/v4.9.136)
- **Violentmonkey 2.50.0** 的 MV3 包能入库，后台在启动时报告缺少 `isAllowedIncognitoAccess`，尚未验证脚本执行。[官方发布](https://github.com/violentmonkey/violentmonkey/releases/tag/v2.50.0)
- **uBlock Origin 1.77.4** 的 Chromium CRX 能加载，扩展弹窗也能打开。装有扩展的测试资料和对照资料都加载了模拟广告请求，尚未验证拦截效果。[官方发布](https://github.com/gorhill/uBlock/releases/tag/1.77.4)
- **SingleFile 1.44.1** 的 source 附件能入库，应用至资料时未通过 Chromium 的快捷键校验。[官方发布](https://github.com/gildas-lormeau/SingleFile/releases/tag/v1.44.1)

脚本猫 1.5.2 和 uBlock Origin Lite 2026.1127.1828 的官方包在此前测试中也未完成后台启动。

## 更新精选

维护者可更新仓库中的 [catalog/extensions.json](../catalog/extensions.json)。版本 `1` 的每个条目填写 `id`、`name`、`version`、`description`、`sourceUrl`、`packageUrl`、`bytes` 和 `sha256`。提交前，使用官方附件验证安装、设置和网页效果。应用打开目录时会在后台刷新，先核对确切版本的 GitHub 附件摘要及字节数，再展示通过校验的目录。离线或校验失败时会继续使用内置目录或上次成功读取的目录。

安装并关联到常规 Profile 的扩展，如果在清单里声明 `debugger`，可通过 `chrome.debugger` 连接同一 Profile 的浏览标签。当前兼容范围包括连接、断开、标签查询、部分页面和 DOM 读写、鼠标键盘、截图及对应事件。浏览标签进入人工验证或被后台任务使用时，扩展端会收到不可操作的回执。依赖其他 Chrome 扩展 API 的插件仍需要逐项验证。

安装包的回归测试包含一个普通网页用例。页面打开后，测试扩展自行连接 CDP、读取页面标题和按钮位置、点击一次，再断开。验收同时检查扩展无法连接别的 Profile。

已下载的同一份安装包会复用。选取其他已发布版本会下载一份独立安装包，应用到哪些 Profile 仍由用户选择。
