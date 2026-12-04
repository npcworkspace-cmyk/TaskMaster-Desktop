# TaskMaster Desktop

**让 Agent 在你电脑上的浏览器里认准目标、操作一步、确认结果。**

简体中文 · [English](README.md) · [下载安装包](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)

TaskMaster Desktop 是一个内置标准 Chromium 的本地浏览器工作台。你可以看着 Agent 操作，随时用自己的鼠标接手。要处理一批网页时，把对应 Profile 切到「批量采集」，任务就可以留在后台运行。

由 **NPC 核子力文化科技** 开发。我们为品牌提供全球公关与传播服务，也做自己日常用的工具。**NPC Press Bridge（NPC 媒介桥）** 是我们的海外媒体采购与自助发稿工作台，品牌和代理商可以在同一个地方查找媒体、比较投放选项、审批方案和跟进发布。[NPC 官网 ↗](https://www.npctech.site/) · [NPC Press Bridge 媒介桥 ↗](https://npcpressbridge.com/)

## 可以拿它做什么

- **看报表、处理后台操作。** 让 Agent 在多个月份的「导出」按钮中找到你指定的报表。找到对应记录后再点，回执可带上点击后出现的状态或导出结果。
- **按条件盯住一个页面。** 让 Agent 等待订单状态变化或报表可下载。条件在本机持续检查，等到结果再回来处理。
- **批量整理网页数据。** 指定页面、范围和采集字段，把结果和来源保存下来。任务中断后可以从已记录的断点续跑。

## 三步开始

1. **下载安装。** 安装包自带浏览器和运行环境。各平台可下载的版本以发布页为准。[最新发布](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)
2. **新建 Profile。** 给工作账号或项目建独立的浏览环境并登录。也可以先跑内置销售报表演示，下载一份实际生成的测试 CSV。
3. **接上 Agent。** 外部 Agent 可用「连接 Agent」复制 MCP 配置，在对应客户端添加一次。直接用右侧对话栏时，在「模型设置」填入自己的 API Key 就能使用预填的 DeepSeek 模型，也可以选兼容 Chat Completions 的模型服务。

## 浏览器怎么和 Agent 配合

- **实时看屏。** Agent 可以按任务读取控件名称、业务行和同一行的字段。执行单步点击前，浏览器检查目标和实际命中。有预期结果时，同一条调用可返回核验后的证据。
- **批量采集。** 每个 Profile 有自己的模式开关。项目可保留采集进度、输出和断点，需要定制离线逻辑时可以使用 MJS。
- **人工接管。** 验证或登录需要你参与时，可在同一窗口处理，再点击「交还 Agent」。正在等待交还的 Agent 会立即收到回执。

## 和 Eric Task Master 一起使用

TaskMaster Desktop 与 Eric Task Master 可以装在同一台电脑上。两款工具各自保存 Profile、登录状态和任务记录。Agent 可以通过 MCP 使用桌面版，同时通过原来的 CLI 路径运行 Eric Task Master 的任务。如果两款工具都提供 `taskmaster.cmd`，用相应安装目录里的完整路径来调用。[Eric Task Master](https://github.com/npcworkspace-cmyk/eric-task-master)

## 从源码启动、测试和打包

使用 Node.js 22。安装依赖后可启动开发版，运行自动化测试，也可在对应系统生成安装包。

```powershell
npm ci
npm run start
npm test
npm run test:frames
npm run dist
```

Windows 的 `npm run dist` 和 macOS 的 `npm run dist:mac` 都把安装包输出到 `dist`。GitHub Actions 为 Windows x64、Apple 芯片 Mac 和 Intel Mac 配置了独立的构建和启动检查。发布页提供已发布的安装包，自动构建的临时文件可以登录 GitHub 后在当次运行的 Artifacts 中下载。macOS 构建使用临时签名。[自动构建记录](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml)

## 日常使用

总览按 Profile 平铺预览、运行状态和待接管提示。「新建 Profile」会创建独立的浏览环境并打开第一个标签页。进入 Profile 后，标签栏右侧的「＋」添加共享该登录状态的标签页。Profile 可以命名、设为默认或清理缓存。关掉最后一个标签页后，可以从总览重新打开。

地址栏接受域名、完整网址和 Google 搜索词，网页加载失败时会显示原因。内置 Agent 的右侧对话栏默认预填 DeepSeek Flash，初次使用只需要在「模型设置」填写 API Key。可以展开「模型地址和名称」更换模型。账号密码中心用系统提供的本机加密，按 Profile 和网站来源管理，可通过界面确认填入当前网站的登录表单。

关闭主窗口会收进系统托盘。托盘可以打开软件，也可以选择「退出并保存断点」。退出后，下次由 Agent 唤醒软件时，已中断任务会留在后台任务列表。继续任务需要用户重新开启对应模式并下达续跑，任务会使用已保存断点。

开发模式可以在隔离目录运行真实 Electron smoke：

```powershell
$localTestRoot = Join-Path $env:TEMP ('taskmaster-smoke-' + [guid]::NewGuid())
$env:TASKMASTER_DATA_DIR = $localTestRoot
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $localTestRoot 'endpoint.json'
npm run test:desktop
```

## 给本机 Agent 接入

MCP 和短 CLI 用当前用户的本机端点。安装版首次实际调用可以静默启动后台进程。开发时 MCP 配置的 command 为 `node`，args 为 `["绝对路径/tools/taskmaster.cjs", "mcp"]`，并先启动桌面应用。

在安装版中使用「连接 Agent」可复制当前系统适用的 MCP 配置。Windows 安装包的 `resources` 目录也附带 `taskmaster.cmd`。开发模式下可以直接用 Node 执行短命令。

```powershell
node tools/taskmaster.cjs list
node tools/taskmaster.cjs profiles
node tools/taskmaster.cjs open https://example.com --new-profile "项目资料"
node tools/taskmaster.cjs observe <窗口ID>
node tools/taskmaster.cjs click <窗口ID> <元素引用> --revision <快照版本> --wait-for "已请求 11 月销售报表"
```

CLI/MCP 共用窗口和引用版本。安装版可运行 `taskmaster.cmd wake` 查询或静默启动后台服务。`browser_profiles` 列出资料，`browser_open` 可指定 `profile` 或 `newProfile`，打开页面时无需切换前台。MCP 工具返回小结果，可用 `since` 请求增量。Windows 的端点路径默认为 `%APPDATA%/TaskMaster Desktop/endpoint.json`，设置 `TASKMASTER_ENDPOINT_FILE` 可切换到隔离实例。支持本地 stdio MCP 的 Agent 客户端可以接入这套浏览器；客户端已有浏览器工具的默认路由由客户端配置管理。

在软件点击「连接 Agent」可复制本机 MCP 配置或 Codex 命令。每个客户端添加一次，可分别填写名称。软件收到已验证的浏览器请求后，会显示来访 Agent、动作、Profile 和窗口状态。多个 Agent 可各用自己的 Profile 并行操作。活动不包含请求参数、密钥或页面正文。

打开页面后可以直接使用鼠标和键盘。「接管 Agent」用于暂时接管当前窗口的 Agent 操作。遇到人工验证时，页面上直接完成验证，再点「交还 Agent」。内置 Agent 对话框提供软件单独运行时的入口，外部 Agent 可以直接通过 MCP 驱动同一个窗口。

内置 Agent 可以连续在后台盯屏。把要等的具体文字、元素或页面状态写进任务，浏览器会在本机等待这项条件，期间无需让模型反复读取页面。单次盯屏默认 3 分钟，最长 30 分钟，可通过「停止」取消。收起窗口到托盘时可以继续盯屏，退出应用进程会结束当前盯屏任务。

验证码或安全核验由用户处理。Agent 可以用 `browser_request_verification` 标记窗口，再用 `browser_wait_handoff` 等待实际交还。软件会显示红色卡片提示，交还时立即完成等待，返回事件游标。若请求时关联了当前窗口内可从断点恢复的任务，交还会尝试自动恢复并返回已恢复任务号。外部客户端要在当前会话中保持等待，才能立即收到回执。

`find` 按当前任务查找少量候选，带回控件所在行的上下文和页面版本。`click --op` 可携带调用方生成的动作 ID，超时重连时同一 ID 只重放已有回执。近期回执保存在当前执行器内。`wait` 可等待文本、页面地址、元素状态或文件完成。`capture` 给出按元素或视口矩形裁切的 JPEG。`extract` 按 CSS 选择器和字段类型读当前页的数据，支持分批读取。

`observe` 和 `find` 支持 `--frame`，MCP 使用 `frameId`。页面语义包含可见对话框、其中的操作控件和子框架来源。一次点击实际被遮挡时，回执会尽量返回命中的元素或对话框、对应框架，以及可以重新验证的控件引用。浏览器判定或 DOM 证据匹配的疑似广告框架也会带上置信度和证据代码，供 Agent 判断是否相关。

`find` 会结合控件名称、表格行、外层业务区域、iframe 名称和无障碍说明查找。候选的 `matchedOn` 列出匹配依据，`ambiguous: true` 表示并列首选，需要更多限定条件。关闭弹窗后，`dialogClosed` 可以单独回报已经确认的关闭结果，原始 `waitFor` 的验证状态仍由 `verified` 表示。

MCP 和 CLI 默认保留遮挡等异常命中证据，省略正常命中控件的坐标。需要浏览器能提供的完整坐标时，可在 `observe`、`find`、`wait`、单步动作或整组 `batch` 请求中使用 `--geometry`（MCP 为 `geometry: true`）。首次读取当前全部坐标时使用 `observe --geometry`。继续传入 `since` 时仍按原有版本返回增量。

定位同名控件时，`find --exact --context "12 月报表"` 可以同时匹配完整的控件名称和页面分组名称。MCP 参数为 `exact: true` 和 `context: "12 月报表"`。若仍有多个匹配项，读取分组和其他证据后再点击。

已知控件名称、类型和操作结果时，可以用 `click-match <窗口ID> "导出 CSV" --role button --context "12 月报表" --wait-for "已请求 12 月销售报表"`。MCP 使用 `browser_act`，传入 `type: "click"`、`match: {name, role, context?, frameId?}` 和 `waitFor`。浏览器用最新页面核对候选，只有唯一匹配、预期结果尚未出现并通过命中检查时才点击一次。遇到重名或页面证据不足，先读取页面再选择。已有元素引用时继续使用 `click`。

改变表格里的业务状态时，可以在单步点击中使用 `waitFor: { recordId: "A-821", targetField: "活动状态", targetText: "已暂停" }`。`recordId` 和 `targetField` 取自页面查找的记录和列名。多个状态列并存时必须指定目标列。若已经是目标状态，直接回报且跳过点击。成功时 `outcome` 提供行、字段和状态证据。内置 Agent 点击同一任务的确认框后，会核对原业务行和字段。

`find --task` 适合用户的整句任务，MCP 对应用 `task: true`。页面返回相关记录的列名、字段值和少量上下文。结果中的 `cacheKey` 可用于等待同一查找范围发生变化。指定 `frameId` 时，读取以它和所属文档为限。

单步操作支持 `press <窗口ID> Enter --ref <元素引用>`、`press <窗口ID> Escape`、`select-option <窗口ID> <元素引用> <值或标签>` 和 `hover <窗口ID> <元素引用>`。按显示标签选原生下拉选项时用 `--label`。MCP 对应 `type: "press"`、`"selectOption"` 和 `"hover"`。打开详情或新标签页时，从 `openedDetail` 或 `openedWindowId` 读取实际结果。

浏览器将网页原生折叠区的展开控件标为 `disclosuretriangle` 时，使用该角色和页面返回的控件名称。预期结果可指定展开后才出现的文字。

复选框可以用 `set-checked <窗口ID> --name "只显示有库存" --checked true --receipt`。MCP 使用 `type: "setChecked"`、`match: {name, role: "checkbox", context?, frameId?}` 和布尔值 `checked`。浏览器确认唯一控件和当前选中状态，必要时点击一次，并回传核验过的状态。控件已经处于目标状态时，回传 `changed: false`。

只需确认结果时，可在单步动作或 `wait` 上使用 `--receipt`，MCP 参数为 `receiptOnly: true`。已验证结果返回页面网址、标题和当前版本。遇到未验证、遮挡或弹窗时，回复保留可用的页面证据。下一步还要判断页面内容时，使用默认回包。

准备点击主框架内的按钮或链接时，`find --focused --role button` 或 MCP `focused: true` 可以只读取命中候选的布局。定向结果的 `revision` 与返回的控件引用一起用于点击。截图和结构化提取用 `observe` 的整页版本。MCP `browser_wait` 可使用 `condition: { sceneChanged: true }`，并传入上次 `observe` 的 `cacheKey` 作为 `since`，等待相同范围的页面变化。

跨站 iframe 的观察和输入走对应 Chromium 调试会话。可用 `--frame` 指定字段读取范围或等待对象。截图的矩形使用顶层视口坐标。跨进程子框架中的元素可通过覆盖该子框架的顶层矩形截图。

```powershell
node tools/taskmaster.cjs find <窗口ID> "下载 11 月销售报表" --role button --limit 3
node tools/taskmaster.cjs capture <窗口ID> <元素引用> --revision <快照版本> --output target.jpg
```

## 批量采集与后台任务

Agent 可以用 `browser_request_collection` 留下应用内提醒，回执会指出要切换的准确 Profile。内置 Agent 会等着用户点该 Profile 的「批量采集」，然后接着执行原任务。外部 Agent 可以用 `browser_wait_collection` 等模式变化。同一 Profile 下的窗口共享模式，其他 Profile 独立。已有任务运行时，先停止或等它完成，再切回「实时看屏」。

常规采集切换模式即可运行。需要自定义离线逻辑时，同一模式下可选用受控 MJS。MJS 导出 `run` 函数，通过 `observe`、`act`、`checkpoint` 和 `progress` 操作本机执行器，仍需说明任务范围、停止条件、输出和恢复方式。旧任务若直接依赖 Playwright 的 `page` 或 `context`，应迁移到这个接口后验收。

「后台任务」里的「最近 MJS 版本」按 Profile 和任务保留最多五个不同的可用版本。任务结束 30 天后可以清理已归档的脚本副本。清理会保留任务记录、采集结果及仍用于恢复断点的脚本。可以从选中的版本重新启动，也可以用 `script-versions` 和 `rerun-script` 操作。

对应 Profile 开启「批量采集」后，可用一次 `browser_resume_job`（参数 `id` 和 `jobId`）恢复有保存断点的任务。短命令为 `taskmaster.cmd resume-job <窗口ID> <任务ID>`。

Agent 选择 `render:"http"` 并指定 URL，就能直接处理 HTML、JSON 和文本。对必须执行 JavaScript 的网页可选 `render:"browser"`，设 `readySelector` 来等待数据就绪。Chromium 采集用独立会话，省去图片、字体和媒体请求。两个路径都记录逐页来源、结果与错误。完整内容保存在 NDJSON。`crawl-rows` 使用行游标分页，每一页约束在 64 KiB，并用字节位置索引重复寻址。

```powershell
$crawlConfig = @{ seeds = @('https://your-site.example/feed.json'); render = 'http'; maxPages = 10; concurrency = 4 } | ConvertTo-Json -Compress
node tools/taskmaster.cjs crawl <窗口ID> $crawlConfig
node tools/taskmaster.cjs crawl-rows <窗口ID> <任务ID> --limit 20
```

只操作网页的 MCP 客户端可在 `mcp` 参数后加 `--toolset interactive`。只跑内置采集用 `--toolset crawl`。需要浏览器交互和 MJS 后台任务时，用默认的完整工具集。

页面已经通过 XHR 或 Fetch 收到数据时，`feed` 可以按当前页面同源路径收集原始 JSON。先启动观察，再让网站执行原有操作，之后分页读结果。其作用域和缓存随当前文档结束，观察期间只收指定路径下已完成的 JSON 响应。

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。Electron、Chromium 和其他第三方组件适用各自的许可证。
