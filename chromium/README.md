# Chromium 和 Electron 原生补丁

任务大师桌面版固定使用 Electron `45.5.0`。这个 Electron 版本的 `DEPS` 固定了 Chromium `156.0.8078.109`。补丁添加实验性 CDP 命令 `Accessibility.getCompactAXTree`，由 Blink 在渲染进程中按角色保留节点，同时限制遍历、待处理队列和返回节点数量。保留节点之间通过父 ID 关联。快照只返回密码控件的结构和名称。原有 `Accessibility.getFullAXTree` 的行为照常受 Chromium 管理。 [Electron 发布记录](https://releases.electronjs.org/release/v45.5.0) · [Electron DEPS](https://github.com/electron/electron/blob/v45.5.0/DEPS)

应用启动时会探测这个命令。原生融合采样覆盖当前候选时返回 `source: chromium-scene`。覆盖不足时，带补丁的二进制使用 APC 或精简 AX 结合常规布局，标准 Electron 使用常规 AX 和布局。

## 原生接口

- `webContents.getTaskmasterPageContent({ limit, visibleOnly, includeText })` 从 Chromium 原生 APC 取交互节点，按窗口返回可见边界、行上下文、状态、DOM ID 和文档身份。Blink 限制每个本地渲染根的布局节点遍历，Electron 主进程限制整个结果。达到任一遍历或输出上限时返回 `truncated: true`。可传 `includeText: true` 读取有 DOM 身份的正文和标题，用于读取页面。APC 通过原有 Mojo 提取路径合并跨进程子框架，按活动文档校验并带回对应的 CDP frame ID。返回 JSON 文本，`source` 为 `chromium-apc`，表单值留在浏览器中。 [Chromium APC](https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.109/components/optimization_guide/content/browser/page_content_proto_provider.h)
- APC 节点边界的 `coordinateSpace` 是 `top-viewport-device-pixels`，`viewport` 的 `viewportCoordinateSpace` 是 `top-viewport-dips`。边界用于理解和裁图。执行点击时，以目标 renderer 最新的命中检查和 Chromium 的输入路径为准。
- `DOM.validateTaskmasterTarget({ backendDOMNodeId, frameId, x, y })` 使用目标 renderer 的 `DOM.getNodeForLocation` 坐标约定，验证当前节点、所属框架、是否禁用和实际命中。返回 `ready`、`reason`、`hitBackendDOMNodeId`、`hitFrameId`。命令只校验目标。代码在发送输入前继续验证活动会话和文档。
- `Accessibility.getCompactAXTree` 提供稳定的小 AX 结构，并在 APC 不适用时提供原生读取路径。
- `Accessibility.getCompactAXTree({ includeVisualEvidence: true })` 在同次 renderer 读取中为候选附加 AX 语义、CSS 视口布局和 Blink 绘制层命中证据。每次最多采样 48 个候选，范围和预算由 `visualEvidenceAvailable`、`visualEvidenceTruncated` 反馈。中心命中来自 renderer 当前视口，点击时继续验证活动文档和父框架。应用按页内变化信号触发重新采样，并通过 `observe` 或 `browser_wait` 回传增量。

## 在 Windows 构建

按 Electron 官方文档准备 Visual Studio、Windows SDK 和 Electron build-tools。在源码根目录选择 Electron `v45.5.0`，同步组件后再应用补丁。 [Electron 构建](https://www.electronjs.org/docs/latest/development/build-instructions-gn) · [Windows 构建](https://www.electronjs.org/docs/latest/development/build-instructions-windows)

```powershell
# 在 Electron build-tools 中初始化名为 testing 的工作区。
$electronRoot = 'C:/src/taskmaster-electron'
e init "--root=$electronRoot" testing
git -C (Join-Path $electronRoot 'src/electron') checkout --detach v45.5.0
e sync

# 在任务大师仓库中执行，传入 build-tools 同步的 Chromium 源码路径。
$chromiumSrc = Join-Path $electronRoot 'src'
$electronSrc = Join-Path $chromiumSrc 'electron'
./chromium/apply.ps1 -ChromiumSrc $chromiumSrc -ElectronSrc $electronSrc -CheckOnly
./chromium/apply.ps1 -ChromiumSrc $chromiumSrc -ElectronSrc $electronSrc

# 以下示例使用 x64 Release 构建。保留构建产物中的 Electron 和 Chromium 许可证。
Set-Location $chromiumSrc
gn gen out/Release --args='import("//electron/build/args/release.gn") target_cpu="x64"'
ninja -C out/Release electron:electron_dist_zip
```

回到任务大师仓库，用补丁二进制执行独立测试，确认原生 APC 跨站 iframe、命中检查、精简 AX 和预算截断。测试页由本机临时 HTTP 服务提供。替换安装包运行时要使用完整的 Electron ZIP，或解包后的完整发行目录。

在同一补丁二进制上对照时，设置 `TASKMASTER_AX_BACKEND=standard` 可以强制使用原始 AX 协议。开发期 `observe({metrics:true})` 返回 AX 读取耗时、原始 AX 字节数和精简载荷字节数。

```powershell
$nativeElectron = 'C:/build/electron-taskmaster/electron.exe'
$env:TASKMASTER_DATA_DIR = 'C:/build/native-smoke-state'
& $nativeElectron ./chromium/native-smoke.cjs

$customDist = 'C:/build/electron-45.5.0-taskmaster-win32-x64.zip'
npm run dist -- "--config.electronDist=$customDist"
```

## 当前验证

- 使用 Chromium `156.0.8078.109` 和 Electron `45.5.0` 的上游原始文件运行 `git apply --check`，三份补丁全部通过。
- 模拟 CDP 响应验证了标准路径回退、AX 补丁路径解析、引用失效和增量快照。
- 原生补丁仍需在完整工具链下编译。`native-smoke.cjs` 用来验收编译产物，标准 Electron 运行时会在缺少原生接口时显式退出。
