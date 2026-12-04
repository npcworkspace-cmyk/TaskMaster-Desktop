# Chromium 和 Electron 原生补丁

TaskMaster Desktop 的公开安装包使用标准 Electron Chromium。此目录记录基于 Electron `45.5.0` 和 Chromium `156.0.8078.109` 的实验性原生补丁。补丁添加实验性 CDP 命令 `Accessibility.getCompactAXTree`，由 Blink 在渲染进程中按角色保留节点，同时限制遍历、待处理队列和返回节点数量。保留节点之间通过父 ID 关联。快照只返回密码控件的结构和名称。原有 `Accessibility.getFullAXTree` 的行为照常受 Chromium 管理。 [Electron 发布记录](https://releases.electronjs.org/release/v45.5.0) · [Electron DEPS](https://github.com/electron/electron/blob/v45.5.0/DEPS)

应用在读取时探测原生接口。原生融合覆盖当前候选时返回 `source: chromium-scene`。覆盖不足时，带补丁的二进制使用 APC 或精简 AX 结合常规布局，标准 Electron 使用常规 AX 和布局。

## 原生接口

- `webContents.getTaskmasterPageContent({ limit, visibleOnly, includeText })` 从 Chromium 原生 APC 取交互节点，按窗口返回可见边界、行上下文、状态、DOM ID 和文档身份。Blink 限制每个本地渲染根的布局节点遍历，Electron 主进程限制整个结果。达到任一遍历或输出上限时返回 `truncated: true`。可传 `includeText: true` 读取有 DOM 身份的正文和标题，用于读取页面。APC 通过原有 Mojo 提取路径合并跨进程子框架，按活动文档校验并带回对应的 CDP frame ID。返回 JSON 文本，`source` 为 `chromium-apc`，表单值留在浏览器中。 [Chromium APC](https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.109/components/optimization_guide/content/browser/page_content_proto_provider.h)
- APC 节点边界的 `coordinateSpace` 是 `top-viewport-device-pixels`，`viewport` 的 `viewportCoordinateSpace` 是 `top-viewport-dips`。边界用于理解和裁图。执行点击时，以目标 renderer 最新的命中检查和 Chromium 的输入路径为准。
- `webContents.getTaskmasterFrameTopology()` 读取 Chromium 浏览器进程的活动框架和文档身份，返回 `frameId`、`loaderId` 和父框架。达到遍历上限或无法确认全部框架时返回 `complete: false`。应用用完整结果核对快照读取期间的框架版本，并在派发输入前再次核对文档。
- `DOM.validateTaskmasterTarget({ backendDOMNodeId, frameId, loaderId, x, y })` 使用目标 renderer 的 `DOM.getNodeForLocation` 坐标约定，验证当前节点、所属文档、是否禁用和实际命中。可省略 `loaderId` 以兼容现有调用。返回 `ready`、`reason`、`hitBackendDOMNodeId`、`hitFrameId`。命令只校验目标。应用继续通过 Chromium 的输入路径发送事件。
- `Accessibility.getCompactAXTree` 提供稳定的小 AX 结构，并在 APC 不适用时提供原生读取路径。
- `Accessibility.getCompactAXTree({ includeVisualEvidence: true })` 在同次 renderer 读取中为候选附加 AX 语义、CSS 视口布局和 Blink 预绘制命中证据。每次最多采样 48 个候选，范围和预算由 `visualEvidenceAvailable`、`visualEvidenceTruncated` 反馈。点击时继续验证活动文档和父框架。
- `Accessibility.getTaskmasterScene({ roles, maxNodes, maxVisited, frameId, sinceRevision })` 第一次读取后，由 Blink 为当前 renderer 根框架保留融合状态。无障碍或渲染生命周期变化触发合并刷新。状态变化后，`Accessibility.taskmasterSceneChanged` 只通知新版本和所属框架。后续读取按 `sinceRevision` 返回全量、改动节点及删除 ID，或空的未变化结果。节点次序变化时附带新次序。过期版本重新获取基线，文档变化隔离旧基线。
- 应用按 CDP 会话、框架和活动文档缓存原生基线，使用原生通知唤醒等待。跨进程框架各自提供状态。原生刷新待处理或输出截断时，应用仍可直接读取当前树。点击、填写及其结果确认继续使用实时校验。

## 在 Windows 构建

先运行 `./chromium/preflight.ps1`，用标准 Chromium 验证自动测试、定向查找、页面语义、跨站 iframe 和桌面应用。每组测试使用独立 Profile。传入 `-ChromiumSrc` 和 `-ElectronSrc` 时，脚本会同时对传入的干净源码执行补丁预检。这一步不需要生成安装包。

按 Electron 官方文档准备 Visual Studio、Windows SDK 和 Electron build-tools。在源码根目录选择 Electron `v45.5.0`，同步组件后再应用补丁。 [Electron 构建](https://www.electronjs.org/docs/latest/development/build-instructions-gn) · [Windows 构建](https://www.electronjs.org/docs/latest/development/build-instructions-windows)

```powershell
# 在 Electron build-tools 中初始化名为 testing 的工作区。
$electronRoot = 'C:/src/taskmaster-electron'
e init "--root=$electronRoot" testing
git -C (Join-Path $electronRoot 'src/electron') checkout --detach v45.5.0
e sync

# 在 TaskMaster Desktop 仓库中执行，传入 build-tools 同步的 Chromium 源码路径。
$chromiumSrc = Join-Path $electronRoot 'src'
$electronSrc = Join-Path $chromiumSrc 'electron'
./chromium/apply.ps1 -ChromiumSrc $chromiumSrc -ElectronSrc $electronSrc -CheckOnly
./chromium/apply.ps1 -ChromiumSrc $chromiumSrc -ElectronSrc $electronSrc

# 以下示例使用 x64 Release 构建。保留构建产物中的 Electron 和 Chromium 许可证。
Push-Location $chromiumSrc
try {
    gn gen out/Release --args='import("//electron/build/args/release.gn") target_cpu="x64"'
    if ($LASTEXITCODE -ne 0) { throw 'GN generation failed' }
} finally {
    Pop-Location
}
```

先从 TaskMaster Desktop 仓库运行 `./chromium/check-native-objects.ps1 -BuildDirectory C:/src/taskmaster-electron/src/out/Release`，从 GN 生成的 Ninja 图定位五个直接修改的对象目标，及早检查 C++ 类型、头文件和接口签名。随后在 Chromium 源码目录构建 `electron` 目标，直接用生成的 Windows 可执行文件在本机跑原生协议和桌面烟测。通过后在同一个 `out/Release` 目录生成分发 ZIP，再用完整的 ZIP 或解包发行目录制作安装包。安装包生成后运行对应的解包程序，确认实际启用了原生后端。测试页由本机临时 HTTP 服务提供。

在同一补丁二进制上对照时，设置 `TASKMASTER_AX_BACKEND=standard` 可以强制使用原始 AX 协议。开发期 `observe({metrics:true})` 返回 AX 读取耗时、原始 AX 字节数和精简载荷字节数。

```powershell
# 从 TaskMaster Desktop 仓库执行，复用上一步的 $chromiumSrc。
$taskmasterRepo = (Get-Location).Path
$output = Join-Path $chromiumSrc 'out/Release'
./chromium/check-native-objects.ps1 -BuildDirectory $output
autoninja -C $output --offline electron
if ($LASTEXITCODE -ne 0) { throw 'Native Electron build failed' }
$nativeElectron = Join-Path $output 'electron.exe'
$nativeSmoke = Join-Path $taskmasterRepo 'chromium/native-smoke.cjs'
$oldProfile = $env:TASKMASTER_DATA_DIR
$oldBackend = $env:TASKMASTER_AX_BACKEND
try {
    $env:TASKMASTER_DATA_DIR = Join-Path ([IO.Path]::GetTempPath()) ('taskmaster-native-' + [guid]::NewGuid())
    $env:TASKMASTER_AX_BACKEND = $null
    $protocol = Start-Process -FilePath $nativeElectron -ArgumentList ('"' + $nativeSmoke + '"') -WindowStyle Hidden -Wait -PassThru
    if ($protocol.ExitCode -ne 0) { throw 'Native protocol smoke failed' }
    $env:TASKMASTER_DATA_DIR += '-desktop'
    $desktop = Start-Process -FilePath $nativeElectron -ArgumentList @(('"' + $taskmasterRepo + '"'), '--smoke') -WindowStyle Hidden -Wait -PassThru
    if ($desktop.ExitCode -ne 0) { throw 'Native desktop smoke failed' }
} finally {
    $env:TASKMASTER_DATA_DIR = $oldProfile
    $env:TASKMASTER_AX_BACKEND = $oldBackend
}

# 生成分发 ZIP 和安装包。
autoninja -C $output --offline electron:electron_dist_zip
if ($LASTEXITCODE -ne 0) { throw 'Electron distribution build failed' }
$customDist = Join-Path $output 'dist.zip'
npm run dist -- "--config.electronDist=$customDist"
```

## 当前验证

- 使用 Chromium `156.0.8078.109` 和 Electron `45.5.0` 的上游原始文件运行 `git apply --check`，三份补丁全部通过。
- 模拟 CDP 响应验证了标准路径回退、AX 补丁路径解析、引用失效和增量快照。
- 原生补丁仍需在完整工具链下编译。`native-smoke.cjs` 用来验收编译产物，标准 Electron 运行时会在缺少原生接口时显式退出。
