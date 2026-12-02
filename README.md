# 任务大师桌面版

Windows 应用内置 Chromium。每个浏览器窗口独立保存登录状态，可以放大、最小化回到原位，也能在平铺总览里显示预览、运行状态和待接管提示。

日常交互通过内置 Agent、MCP 或短命令 CLI 将结构化动作送给常驻执行器。页面观察默认返回紧凑的语义控件和行级上下文。动作重新核验元素引用，执行后可在同一次请求内等待指定状态并回传增量快照。可选模型服务使用兼容 Chat Completions 的接口。安装后，首个内置销售报表演示可直接跑完，下载真实生成的测试 CSV。

## 启动与打包

```powershell
npm ci
npm run start
npm test
npm run test:frames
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

`find` 按当前任务查找少量候选，带回控件所在行的上下文和页面版本。`click --op` 可携带调用方生成的动作 ID，超时重连时同一 ID 只重放已有回执。近期回执保存在当前执行器内。`wait` 可等待文本、页面地址、元素状态或文件完成。`capture` 给出按元素或视口矩形裁切的 JPEG。`extract` 按 CSS 选择器和字段类型读当前页的数据，支持分批读取。

`observe` 和 `find` 支持 `--frame`，MCP 使用 `frameId`。页面语义包含可见对话框、其中的操作控件和子框架来源。一次点击实际被遮挡时，回执会尽量返回命中的元素或对话框、对应框架，以及可以重新验证的控件引用。浏览器判定或 DOM 证据匹配的疑似广告框架也会带上置信度和证据代码，供 Agent 判断是否相关。

`find` 会结合控件名称、表格行、外层业务区域、iframe 名称和无障碍说明查找。候选的 `matchedOn` 列出匹配依据，`ambiguous: true` 表示并列首选，需要更多限定条件。关闭弹窗后，`dialogClosed` 可以单独回报已经确认的关闭结果，原始 `waitFor` 的验证状态仍由 `verified` 表示。

准备点击主框架内的按钮或链接时，`find --focused --role button` 或 MCP `focused: true` 可以只读取命中候选的布局。定向结果的 `revision` 与返回的控件引用一起用于点击。截图和结构化提取用 `observe` 的整页版本。MCP `browser_wait` 可使用 `condition: { sceneChanged: true }`，并传入上次 `observe` 的 `cacheKey` 作为 `since`，等待相同范围的页面变化。

跨站 iframe 的观察和输入走对应 Chromium 调试会话。可用 `--frame` 指定字段读取范围或等待对象。截图的矩形使用顶层视口坐标。跨进程子框架中的元素可通过覆盖该子框架的顶层矩形截图。

```powershell
node tools/taskmaster.cjs find <窗口ID> "下载 11 月销售报表" --role button --limit 3
node tools/taskmaster.cjs capture <窗口ID> <元素引用> --revision <快照版本> --output target.jpg
```

## 后台批量

Agent 可以建议启用。客户在对应窗口点击「打开批量模式」后，调度器才接收该窗口的 MJS，并要求任务明确需要后台与自定义逻辑，同时填写目的、范围、停止条件、输出和恢复方式。关闭批量模式后，已经接受的任务继续跑，新的任务需要重新开启。后台任务面板支持停止和续跑。

MJS 导出 `run` 函数，通过受控的 `observe`、`act`、`checkpoint` 和 `progress` 操作本机执行器。持久任务数据在用户数据目录的 `jobs` 下。

内置采集也使用当前窗口的「打开批量模式」。Agent 选择 `render:"http"` 并指定 URL，就能直接处理 HTML、JSON 和文本。对必须执行 JavaScript 的网页可选 `render:"browser"`，设 `readySelector` 来等待真实数据就绪。Chromium 采集用独立会话，省去图片、字体和媒体请求。两个模式都记录逐页来源、结果与错误。完整内容保存在 NDJSON。`crawl-rows` 使用行游标分页，每一页约束在 64 KiB，并用字节位置索引重复寻址。

```powershell
$crawlConfig = @{ seeds = @('https://your-site.example/feed.json'); render = 'http'; maxPages = 10; concurrency = 4 } | ConvertTo-Json -Compress
node tools/taskmaster.cjs crawl <窗口ID> $crawlConfig
node tools/taskmaster.cjs crawl-rows <窗口ID> <任务ID> --limit 20
```

只操作网页的 MCP 客户端可在 `mcp` 参数后加 `--toolset interactive`。只跑内置采集用 `--toolset crawl`。需要浏览器交互和 MJS 后台任务时，用默认的完整工具集。

页面已经通过 XHR 或 Fetch 收到数据时，`feed` 可以按当前页面同源路径收集原始 JSON。先启动观察，再让网站执行原有操作，之后分页读结果。其作用域和缓存随当前文档结束，观察期间只收指定路径下已完成的 JSON 响应。

## Chromium 深度改造

`chromium` 中保存 Blink/Chromium 和 Electron 的源码补丁、构建步骤与原生验收。浏览器服务会探测 APC、精简 AX 和原生命中校验接口，快照的 `source` 区分原生路径与标准 Chromium。默认安装器使用标准 Electron。
