# 任务大师桌面版

Windows 应用内置 Chromium。每个浏览器窗口独立保存登录状态，可以放大、最小化回到原位，也能在平铺总览里显示预览、运行状态和待接管提示。

日常交互通过内置 Agent、MCP 或短命令 CLI 将结构化动作送给常驻执行器。页面观察默认返回紧凑的语义控件和行级上下文。动作重新核验元素引用，执行后可在同一次请求内等待指定状态并回传增量快照。可选模型服务使用兼容 Chat Completions 的接口。安装后，首个内置销售报表演示可直接跑完，下载真实生成的测试 CSV。

## 启动与打包

```powershell
npm ci
npm run start
npm test
npm run dist
```

Windows x64 安装器输出到 `dist`。发行包含 Chromium 和运行时。需要打开真实网站时输入地址，使用云模型时在「模型设置」选择服务、模型和密钥。

开发模式可以在隔离目录运行真实 Electron smoke：

```powershell
$localTestRoot = Join-Path $env:TEMP ('taskmaster-smoke-' + [guid]::NewGuid())
$env:TASKMASTER_DATA_DIR = $localTestRoot
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $localTestRoot 'endpoint.json'
npm run test:desktop
```

## 给本机 Agent 接入

桌面应用打开后，MCP 和短 CLI 读取当前用户目录下的本机端点。开发时 MCP 配置的 command 为 `node`，args 为 `["绝对路径/tools/taskmaster.cjs", "mcp"]`。

安装包在 `resources` 中附带 `taskmaster.cmd`。MCP 宿主若要求可执行文件，可将 command 配为安装目录中的 `TaskMaster Desktop.exe`，args 配为 `["安装目录/resources/app.asar/tools/taskmaster.cjs", "mcp"]`，并设置 `ELECTRON_RUN_AS_NODE=1`。短命令示例：

```powershell
node tools/taskmaster.cjs list
node tools/taskmaster.cjs observe <窗口ID>
node tools/taskmaster.cjs click <窗口ID> <元素引用> --revision <快照版本> --wait-for "已请求 11 月销售报表"
```

CLI/MCP 共用窗口和引用版本。MCP 工具返回小结果，可用 `since` 请求增量。Windows 的端点路径默认为 `%APPDATA%/TaskMaster Desktop/endpoint.json`，设置 `TASKMASTER_ENDPOINT_FILE` 可切换到隔离实例。

## 后台批量

Agent 可以建议启用。客户在对应窗口点击「打开批量模式」后，调度器才接收该窗口的 MJS，并要求任务明确需要后台与自定义逻辑，同时填写目的、范围、停止条件、输出和恢复方式。关闭批量模式后，已经接受的任务继续跑，新的任务需要重新开启。后台任务面板支持停止和续跑。

MJS 导出 `run` 函数，通过受控的 `observe`、`act`、`checkpoint` 和 `progress` 操作本机执行器。持久任务数据在用户数据目录的 `jobs` 下。

## Chromium 深度改造

`chromium` 中保存精简快照协议的 Blink/Chromium 源码补丁和构建步骤。浏览器服务会自动探测新接口，实测返回结果可通过 `source` 区分原生精简构建和标准 Chromium。
