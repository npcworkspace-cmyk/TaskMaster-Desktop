# TaskMaster Desktop

**让 Agent 在你电脑上的浏览器里认准目标、操作一步、确认结果。**

简体中文 · [English](README.md) · [下载安装包](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)

TaskMaster Desktop 是一款独立安装的本地浏览器工作台，安装包内置标准 Chromium 和运行环境。你可以看着 Agent 操作，随时用自己的鼠标接手。要处理一批网页时，把对应 Profile 切到「批量采集」，任务就可以留在后台运行。

由 **NPC 核子力文化科技** 开发。我们为品牌提供全球公关与传播服务，也做自己日常用的工具。**NPC Press Bridge（NPC 媒介桥）** 是我们的海外媒体采购与自助发稿工作台，品牌和代理商可以在同一个地方查找媒体、比较投放选项、审批方案和跟进发布。[NPC 官网 ↗](https://www.npctech.site/) · [NPC Press Bridge 媒介桥 ↗](https://npcpressbridge.com/)

## 可以拿它做什么

- **看报表、处理后台操作。** 让 Agent 在多个月份的「导出」按钮中找到你指定的报表。找到对应记录后再点，回执可带上点击后出现的状态或导出结果。
- **按条件盯住一个页面。** 让 Agent 等待订单状态变化或报表可下载。条件在本机持续检查，等到结果再回来处理。
- **批量整理网页数据。** 指定页面、范围和采集字段，把结果和来源保存下来。任务中断后可以从已记录的断点续跑。

## 三步开始

1. **下载安装。** 安装包自带浏览器和运行环境。各平台可下载的版本以发布页为准。[最新发布](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)
2. **新建 Profile。** 给工作账号或项目建独立的浏览环境并登录。也可以先跑内置销售报表演示，下载一份实际生成的测试 CSV。
3. **接上 Agent。** 在主页点「复制给 Agent」，把整段消息粘贴到同一台电脑上的 Agent 对话框并发送。可以操作本机配置的 Agent 会尝试接入，并用 Profile 列表验证连接。同页也可展开手动添加方法。[各 Agent 接入指引](docs/connect-agent.md)

## 浏览器怎么和 Agent 配合

- **实时看屏。** Agent 可以按任务读取控件名称、业务行和同一行的字段。执行单步点击前，浏览器检查目标和实际命中。有预期结果时，同一条调用可返回核验后的证据。
- **任务自动收尾。** 批量任务成功后，软件会关闭任务创建的标签。实时任务由 Agent 使用同一个 `taskId` 打开页面，并在回复前调用 `browser_finish_task` 关闭。这些操作会保留正在执行、等待验证或有未保存内容的标签。
- **批量采集。** 每个 Profile 有自己的模式开关。项目可保留采集进度、输出和断点，需要定制离线逻辑时可以使用 MJS。
- **操作日志。** 从主页打开「操作日志」，可查看最近 100 条记录的时间、来源、Profile、操作结果、耗时和错误码，也可直接打开日志文件夹。日志在本机滚动保留，最多 16 MiB。密码、表单输入原文和网址查询参数会省略。
- **人工接管。** 验证或登录需要你参与时，可在同一窗口处理，再点击「交还 Agent」。正在等待交还的 Agent 会立即收到回执。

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

地址栏接受域名、完整网址和 Google 搜索词，网页加载失败时会显示原因。账号密码中心用系统提供的本机加密，按 Profile 和网站来源管理，可通过界面确认填入当前网站的登录表单。

主页的「UA 调试」可以用不同的 UA 预览自己控制的线上 HTTPS 页面，并核对网站实际收到的值。[UA 调试接入说明](docs/ua-lab.md)

使用 1Password 时，先打开目标 Profile 的登录页，再点浏览器工具栏的「1Password」，让 Agent 暂停读取和操作该标签。Windows 在 1Password 8 的设置里开启快速访问中的 Auto-Type。确认地址栏的网站后，点账号栏，按 `Ctrl + Shift + 空格`，选择登录项并使用 Auto-Type。Mac 可用 1Password 的通用自动填充，在账号栏按 `⌘ + 反斜杠`，首次需在系统设置中给 1Password 开启辅助功能权限。网页登录成功后，点「登录完成，继续」。网站会话保存在当前 Profile 内，由网站决定有效期。[Windows Auto-Type](https://support.1password.com/windows-auto-type/) · [Mac 通用自动填充](https://support.1password.com/mac-universal-autofill/)

主页可拖入扩展 ZIP、CRX、文件夹及书签 HTML 或 JSON。扩展按 Profile 应用，导入的书签直接加入共享书签。Profile 卡片支持打开、关闭和重启。名称、工作模式、默认 Profile 和扩展管理各有独立页面，通过左上角返回。关闭和重启 Profile 时保留可重新打开的标签页。

从主页打开「扩展和书签」可以看到每款扩展关联的 Profile。进入「详情」后，勾选或取消 Profile，再点「保存关联」。也可以在某个 Profile 的「扩展管理」中只解除这一条关联。扩展库里的「删除」会卸载所有关联并移除安装包。

「导入浏览器数据」可从 Chrome、Microsoft Edge 等 Chromium 资料导入书签和历史。其他使用相同格式的浏览器可选择资料文件夹，例如含 `Bookmarks` 或 `History` 的 360 资料目录。「继续登录网站」在选定的 Profile 中打开站点，由你完成登录。书签和历史在常规 Profile 间共享，内存临时 Profile 的访问记录不会写入共享历史。

顶部可以打开全部标签、Gmail、书签和历史。在 Windows，`Ctrl+D` 加入书签，`Ctrl+Shift+O` 打开书签，`Ctrl+H` 打开历史。在 Mac 对应 `⌘D`、`⌘⌥B` 和 `⌘Y`。

扩展行的「设置」会打开独立设置页。从这里打开扩展自己的窗口并保存，再回到设置页点「保存并同步」。正常关闭扩展设置窗口或退出软件也会同步。已同步的改动和删除项会作为以后新关联 Profile 的默认配置。支持扩展的 `chrome.storage.local`、本机的 `chrome.storage.sync` 和扩展页面的 `localStorage`。IndexedDB 同步仍需具体扩展支持。[Electron 支持的扩展能力](https://www.electronjs.org/docs/latest/api/extensions)

扩展商店提供 uBlacklist，也支持粘贴公开的 GitHub 仓库、Release 或安装包链接，以及 Chrome 网上应用店链接或扩展 ID。扩展下载入库后，再选择应用到哪些 Profile。Edge Add-ons、Greasy Fork 和 OpenUserJS 可从主页打开官网。本地 ZIP、CRX 或扩展文件夹仍可导入。侧栏、临时站点授权和扩展账号登录依赖 Electron 支持情况。[扩展安装与兼容性](docs/extensions.md) · [Electron 扩展支持范围](https://www.electronjs.org/docs/latest/api/extensions)

「清理文件」清理预览图、浏览缓存、过期脚本副本和任务临时文件。可以再勾选清理已完成任务的本地结果。恢复所需的脚本和断点会保留。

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

在安装版主页展开 Agent 添加指引，再点「复制 MCP 配置」即可取得当前电脑的配置。Windows 安装包的 `resources` 目录也附带 `taskmaster.cmd`。开发模式下可以直接用 Node 执行短命令。

```powershell
node tools/taskmaster.cjs list
node tools/taskmaster.cjs profiles
node tools/taskmaster.cjs open https://example.com --new-profile "项目资料"
node tools/taskmaster.cjs observe <窗口ID>
node tools/taskmaster.cjs click <窗口ID> <元素引用> --revision <快照版本> --wait-for "已请求 11 月销售报表"
```

CLI/MCP 共用窗口和引用版本。安装版可运行 `taskmaster.cmd wake` 查询或静默启动后台服务。`browser_profiles` 列出资料，`browser_open` 可指定 `profile` 或 `newProfile`，打开页面时无需切换前台。MCP 工具返回小结果，可用 `since` 请求增量。Windows 的端点路径默认为 `%APPDATA%/TaskMaster Desktop/endpoint.json`，设置 `TASKMASTER_ENDPOINT_FILE` 可切换到隔离实例。支持本地 stdio MCP 的 Agent 客户端可以接入这套浏览器；客户端已有浏览器工具的默认路由由客户端配置管理。

短时任务可用 `browser_open({taskId:"research", ephemeral:true, url:"https://example.org"})`。同一 MCP 连接和 `taskId` 下的临时标签共享独立内存会话。并行开页完成后用 `browser_finish_task` 清理，MCP 断开时也会自动回收。需要保存登录、人工验证或断点续跑时使用常规 Profile。

需要确认页面兼容性时，`browser_service` 会回传当前安装包的 Chromium 和 Electron 版本以及默认 User-Agent。

多 Agent 并行时，`browser_profiles` 会显示每份常规 Profile 的占用状态和 Agent 名称。正在占用的 Profile 只供该 Agent 的本机连接使用。其他 Agent 会得到 `profile_busy` 并看到空闲选项，或可用临时无痕 Profile。任务完成或连接断开后会释放占用。

Profile 的「网络代理」可保存 Kookeey HTTPS 提取链接，也可填固定代理地址。打开或重启 Profile 时连接配置的代理，同次打开中的标签共用出口。保存的链接和代理凭据仅保存在本机加密设置中。已保存代理无法连接时，软件会提示检查设置。

代理成功应用后，应用通过该 Profile 的浏览器会话抽查一次公网出口。IP 和国家或地区显示在 Profile 卡片与设置里。固定代理填「代理主机和端口」，如 `proxy.example.com:8080`，账密使用下方独立字段。重启会重新检测出口。

每个客户端添加一次。软件收到已验证的浏览器请求后，会在主页的添加指引下显示来访 Agent、动作、Profile 和窗口状态。多个 Agent 可各用自己的 Profile 并行操作。窗口较多时，`browser_list` 可按 `profile`、`offset` 和 `limit` 分页。完成后可用 `browser_close` 按 ID 关闭闲置窗口。

打开页面后可以直接使用鼠标和键盘。遇到人工验证时，在页面上完成验证，再点「验证完成，继续」。通过 MCP 接入的 Agent 也可以用 `browser_wait` 等待具体文字、元素或页面状态变化。

验证码或安全核验由用户在原窗口处理。Agent 用 `browser_request_verification` 暂停控制，再用 `browser_wait_handoff` 等待交还。软件最多只读观察 30 分钟，确认原页面恢复后自动交还。超时回执会返回 `expired: true`。此时完成验证后在 Agent 对话中说「验证好了，继续」，Agent 用 `browser_resume_verification` 恢复同一窗口。若请求关联了可恢复的后台任务，交还时会尝试从断点恢复，并返回相应任务号。

操作打开新标签时，回执的 `openedWindow` 提供 `id`、落地网址及标题。延迟打开的页面可用 `waitFor: {openedWindow: true}` 等待。在用户原有标签上操作时，可传本次 `taskId`，让明确关联的子标签在任务收尾时一起关闭。

实时动作失败和后台任务失败时，可凭回执里的 `diagnostic.id` 调用 `browser_diagnostic`，读取最近五步动作摘要。记录在本机保留 15 分钟，也会在退出软件时清除。对允许采集的普通页面，可传 `diagnostics: true` 生成小截图，再按需读取图片。

怀疑网页脚本或接口报错时，先用 `browser_page_errors` 的 `start` 开启记录，重做需要检查的操作，再用 `read` 取回控制台错误类别和同源 HTTP 错误状态。刷新同一网址会清掉旧记录并继续采集本次加载的错误，跳转到其他页面会结束记录。继续读取时把返回的 `next` 传给 `after`，结束时用 `stop`。回包只含排障所需的元数据。

`find` 按当前任务查找少量候选，带回控件所在行的上下文和页面版本。`click --op` 可携带调用方生成的动作 ID，超时重连时同一 ID 只重放已有回执。近期回执保存在当前执行器内。`wait` 可等待文本、页面地址、元素状态或文件完成。`capture` 给出按元素或视口矩形裁切的 JPEG。`extract` 按 CSS 选择器和字段类型读当前页的数据，支持分批读取。

`observe` 和 `find` 支持 `--frame`，MCP 使用 `frameId`。页面语义包含可见对话框、其中的操作控件和子框架来源。一次点击实际被遮挡时，回执会尽量返回命中的元素或对话框、对应框架，以及可以重新验证的控件引用。浏览器判定或 DOM 证据匹配的疑似广告框架也会带上置信度和证据代码，供 Agent 判断是否相关。

`find` 会结合控件名称、表格行、外层业务区域、iframe 名称和无障碍说明查找。候选的 `matchedOn` 列出匹配依据，`ambiguous: true` 表示并列首选，需要更多限定条件。关闭弹窗后，`dialogClosed` 可以单独回报已经确认的关闭结果，原始 `waitFor` 的验证状态仍由 `verified` 表示。

MCP 和 CLI 默认保留遮挡等异常命中证据，省略正常命中控件的坐标。需要浏览器能提供的完整坐标时，可在 `observe`、`find`、`wait`、单步动作或整组 `batch` 请求中使用 `--geometry`（MCP 为 `geometry: true`）。首次读取当前全部坐标时使用 `observe --geometry`。继续传入 `since` 时仍按原有版本返回增量。

定位同名控件时，`find --exact --context "12 月报表"` 可以同时匹配完整的控件名称和页面分组名称。MCP 参数为 `exact: true` 和 `context: "12 月报表"`。若仍有多个匹配项，读取分组和其他证据后再点击。

信息流卡片有明确标题时，所属操作会带上卡片标题。找同名按钮时可以用该标题限定 `context`。卡片或标题在读取后发生替换时，点击会回传 `stale_ref`，需要重新定位。

已知控件名称、类型和操作结果时，可以用 `click-match <窗口ID> "导出 CSV" --role button --context "12 月报表" --wait-for "已请求 12 月销售报表"`。MCP 使用 `browser_act`，传入 `type: "click"`、`match: {name, role, context?, frameId?}` 和 `waitFor`。浏览器用最新页面核对候选，只有唯一匹配、预期结果尚未出现并通过命中检查时才点击一次。遇到重名或页面证据不足，先读取页面再选择。已有元素引用时继续使用 `click`。

改变表格里的业务状态时，可以在单步点击中使用 `waitFor: { recordId: "A-821", targetField: "活动状态", targetText: "已暂停" }`。`recordId` 和 `targetField` 取自页面查找的记录和列名。多个状态列并存时必须指定目标列。若已经是目标状态，直接回报且跳过点击。成功时 `outcome` 提供行、字段和状态证据。

`find --task` 适合用户的整句任务，MCP 对应用 `task: true`。页面返回相关记录的列名、字段值和少量上下文。结果中的 `cacheKey` 可用于等待同一查找范围发生变化。指定 `frameId` 时，读取以它和所属文档为限。

单步操作支持 `press <窗口ID> Enter --ref <元素引用>`、`press <窗口ID> Escape`、`select-option <窗口ID> <元素引用> <值或标签>` 和 `hover <窗口ID> <元素引用>`。按显示标签选原生下拉选项时用 `--label`。MCP 对应 `type: "press"`、`"selectOption"` 和 `"hover"`。打开详情或新标签页时，从 `openedDetail` 或 `openedWindowId` 读取实际结果。

评论和发帖编辑器可能在打开后才出现。先等目标编辑框进入页面，再用 `fill` 填写并检查正文与提交按钮。获授权提交后，用实际出现的正文、帖子链接或同源响应中明确的结果核验发布。结果不明时先重新读取，避免重复提交。

浏览器将网页原生折叠区的展开控件标为 `disclosuretriangle` 时，使用该角色和页面返回的控件名称。预期结果可指定展开后才出现的文字。

复选框可以用 `set-checked <窗口ID> --name "只显示有库存" --checked true --receipt`。MCP 使用 `type: "setChecked"`、`match: {name, role: "checkbox", context?, frameId?}` 和布尔值 `checked`，省略 `ref` 和 `waitFor`。同名复选框可按快照中的同行文字填写 `context`。浏览器确认唯一控件和当前选中状态，必要时点击一次，并回传核验过的状态。控件已经处于目标状态时，回传 `changed: false`。

已经看清同一表单的各个字段时，可用 `browser_batch` 连续执行 2–5 个动作。每步用 `match` 指明唯一字段，支持 `fill`、`selectOption` 和 `setChecked`。出现重名、弹窗、导航或结果无法核验时停在原处，回传已核验步数 `completed` 和逐步结果 `results`。遇到需要重新判断的页面时继续用 `browser_act` 单步操作。

为原生文件选择框选文件时，用 `browser_act` 的 `type: "upload"`，传当前的 `ref`、`revision` 和本机绝对路径数组 `files`。一次最多 10 个文件，总大小不超过 100 MiB。单选输入框可选一个文件。回执会核对文件名称和大小，提交表单是下一步操作。下载可以用 `waitFor: {download: "report.csv"}` 核验，完成回执含 `download.path` 和 `download.bytes`。

上传区在普通快照中带有 `fileChooser: true` 时，用 `type: "uploadChooser"` 和同一套参数。浏览器会拦截这个控件实际打开的文件选择器，并核对它是否属于目标上传区。

画布或只在悬停时展开的页面可用 `browser_capture` 获取带 `captureId` 的 JPEG。用 `clickAt`、`hoverAt` 或 `drag`，传该 ID 和 `point: {x, y}`。点位从 JPEG 左上角按像素计算，拖拽还需要 `to`。双击 `dblclick` 和右键 `rightClick` 也支持元素引用。截图过期就重新拍，操作后通过 `waitFor` 核验预期变化。扩展键盘输入支持方向键、Tab、退格和常用编辑快捷键。

用 `browser_set_viewport` 指定 `width` 和 `height`，可以查看网页的窄屏布局。回执的 `requested` 是设定尺寸，`viewport` 是考虑滚动条后的可用区域。传 `reset: true` 恢复窗口尺寸。`browser_capture` 的 `fullPage: true` 可查看整页，长页面受截图高度上限约束。坐标操作前重新拍当前视口。

点击或双击进入编辑区后，回执中的 `focus.focusId` 可直接用于 `type`，在当前光标或选区插入文字。已有人工焦点可用 `browser_observe({focus: true})` 获取。焦点移动后旧 ID 会失效。`pasteImage` 用同一焦点和一个明确的本机图片路径，把图片交给页面的粘贴处理，系统剪贴板保持原样。用 `waitFor` 核验图片出现在编辑区。

滚动独立列表或弹窗时，用 `wheelAt`、当前 `captureId`、目标 `point`，以及非零 `deltaY` 或 `deltaX`。画布内的虚拟滚动可用 `waitFor` 核验新内容。

Agent 操作触发原生 `alert`、`confirm` 或 `prompt` 时，软件会取消弹窗并回传 `native_dialog` 和弹窗文字。拿到回执后先重新读取页面。网页的未保存内容提示仍由关闭标签的保护流程处理。

任务收尾时，`browser_finish_task` 会在 `skipped` 里返回未关闭标签及原因。`beforeunload` 表示网页收到离开操作后要求保留页面，`close_busy` 表示还有浏览器指令在执行，`close_timeout` 表示浏览器没有及时确认关闭。重试之前先刷新标签列表。

只需确认结果时，可在单步动作或 `wait` 上使用 `--receipt`，MCP 参数为 `receiptOnly: true`。已验证结果返回页面网址、标题和当前版本。遇到未验证、遮挡或弹窗时，回复保留可用的页面证据。下一步还要判断页面内容时，使用默认回包。

准备点击主框架内的按钮或链接时，`find --focused --role button` 或 MCP `focused: true` 可以只读取命中候选的布局。定向结果的 `revision` 与返回的控件引用一起用于点击。截图和结构化提取用 `observe` 的整页版本。MCP `browser_wait` 可使用 `condition: { sceneChanged: true }`，并传入上次 `observe` 的 `cacheKey` 作为 `since`，等待相同范围的页面变化。

跨站 iframe 的观察和输入走对应 Chromium 调试会话。可用 `--frame` 指定字段读取范围或等待对象。截图的矩形使用顶层视口坐标。跨进程子框架中的元素可通过覆盖该子框架的顶层矩形截图。

```powershell
node tools/taskmaster.cjs find <窗口ID> "下载 11 月销售报表" --role button --limit 3
node tools/taskmaster.cjs capture <窗口ID> <元素引用> --revision <快照版本> --output target.jpg
```

## 批量采集与后台任务

Agent 可以用 `browser_request_collection` 留下应用内提醒，回执提供要切换的 Profile 和 `after` 游标。把游标传给 `browser_wait_collection`，用户选择「批量采集」并保存工作模式后继续原任务。同一 Profile 下的窗口共享模式，其他 Profile 独立。已有任务运行时，先停止或等它完成，再切回「实时看屏」。

先用 MCP 的路由指引判断采集方式。当前页面的字段用 `browser_extract`，用返回的 `next` 作为下一次 `offset`。页面自己加载的 JSON 用 `browser_feed`。多张公开网页优先用 `browser_crawl`。仅复杂离线步骤使用 MJS。MCP 资源 `taskmaster://docs/job-contract` 提供可运行模板、参数及断点契约。提交后用 `browser_wait_job` 等待，再用 `browser_job_result` 读可分页的 JSON 结果。

最近 MJS 版本按 Profile 和任务保留最多五个不同的可用版本，Agent 可以用 `browser_script_versions` 查看。任务结束 30 天后可以清理已归档的脚本副本。清理会保留任务记录、采集结果及仍用于恢复断点的脚本。

软件重启后，在 Agent 对话中说「继续某个采集任务」即可。Agent 用 `browser_jobs` 找到匹配的任务，再用 `browser_resume_job` 传入 `jobId`，在原 Profile 恢复已批准任务的断点。

断点账本保存在本机后台。Agent 找到多个可能匹配的任务时，会列出任务名、Profile 和已完成进度，让你选继续或取消哪一个。暂停保留续跑能力。确认取消后，已经采到的结果仍可读取。

Agent 选择 `render:"http"` 并指定 URL，就能直接处理公开 HTML、JSON 和文本。对必须执行 JavaScript 的网页可选 `render:"browser"`，设 `readySelector` 来等待数据就绪。两种采集都使用独立会话。登录页面可在已有 Profile 的标签页直接用 `extract` 和 `feed`。完整结果保存在 NDJSON，`crawl-rows` 用行游标分页。

采集默认使用快速策略。Chromium 快速档跳过顶层网页的音视频请求，保留脚本、样式、图片和内嵌页面。明确的数据就绪信号遗漏且本次确实过滤过媒体时，软件会用完整资源重试一次。指定「只能快速采集」会固定快速策略，「谨慎采集」会保留网页资源并降低并发。可见的人工验证会在原 Chromium 采集窗口打开，由用户操作。

```powershell
$crawlConfig = @{ seeds = @('https://your-site.example/feed.json'); render = 'http'; maxPages = 10; concurrency = 4 } | ConvertTo-Json -Compress
node tools/taskmaster.cjs crawl <窗口ID> $crawlConfig
node tools/taskmaster.cjs crawl-rows <窗口ID> <任务ID> --limit 20
```

只操作网页的 MCP 客户端可在 `mcp` 参数后加 `--toolset interactive`。只跑内置采集用 `--toolset crawl`。需要浏览器交互和 MJS 后台任务时，用默认的完整工具集。

页面通过 XHR 或 Fetch 收到数据时，`feed` 可按当前页面同源路径收集返回 2xx 的 JSON。先启动观察，再让网站执行原有操作，之后分页读结果。其作用域和缓存随当前文档结束。用响应核验发帖或发评论时，还要检查返回的业务结果或内容 ID。

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。Electron、Chromium 和其他第三方组件适用各自的许可证。
