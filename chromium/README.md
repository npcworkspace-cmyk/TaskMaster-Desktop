# Chromium 无障碍快照补丁

任务大师桌面版固定使用 Electron `45.5.0`。这个 Electron 版本的 `DEPS` 固定了 Chromium `156.0.8078.109`。补丁添加实验性 CDP 命令 `Accessibility.getCompactAXTree`，由 Blink 在渲染进程中按角色保留节点，同时限制遍历、待处理队列和返回节点数量。保留节点之间通过父 ID 关联。快照只返回密码控件的结构和名称。原有 `Accessibility.getFullAXTree` 的行为照常受 Chromium 管理。 [Electron 发布记录](https://releases.electronjs.org/release/v45.5.0) · [Electron DEPS](https://github.com/electron/electron/blob/v45.5.0/DEPS)

应用启动时会探测这个命令。带补丁的二进制返回 `source: chromium-compact`。标准 Electron 发行包返回 `source: chromium-standard`，使用常规 AX 树并在应用内压缩输出。两条路径使用相同的任务和快照接口。

展开的浏览器用命中检查后的原生指针事件。收起的浏览器激活经检查的 DOM 控件，并以网页变化或实际下载事件验收。要求可信指针事件的控件需要展开浏览器后操作。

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
./chromium/apply.ps1 -ChromiumSrc $chromiumSrc -CheckOnly
./chromium/apply.ps1 -ChromiumSrc $chromiumSrc

# 以下示例使用 x64 Release 构建。保留构建产物中的 Electron 和 Chromium 许可证。
Set-Location $chromiumSrc
gn gen out/Release --args='import("//electron/build/args/release.gn") target_cpu="x64"'
ninja -C out/Release electron:electron_dist_zip
```

用补丁二进制直接启动任务大师仓库，运行一次页面快照并检查 `source`。替换安装包运行时要使用完整的 Electron ZIP，或解包后的完整发行目录。回到任务大师仓库执行打包。

在同一补丁二进制上对照时，设置 `TASKMASTER_AX_BACKEND=standard` 可以强制使用原始 AX 协议。开发期 `observe({metrics:true})` 返回 AX 读取耗时、原始 AX 字节数和精简载荷字节数。

```powershell
$customDist = 'C:/build/electron-45.5.0-taskmaster-win32-x64.zip'
npm run dist -- "--config.electronDist=$customDist"
```

## 当前验证

- 使用 Chromium `156.0.8078.109` 上游的三个实际文件运行 `git apply --check`，全部通过。
- 用模拟 CDP 响应验证了应用内标准路径回退、补丁路径解析、引用失效和增量快照。
- Chromium 补丁仍需在完整工具链下编译，并在安装包中验证原生路径和实页耗时。
