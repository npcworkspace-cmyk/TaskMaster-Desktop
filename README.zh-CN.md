# TaskMaster Desktop

**让 Agent 在本机真实 Chrome 与比特浏览器中认准目标、一次做对、确认结果。**

简体中文 · [English](README.md) · [下载安装包](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)

TaskMaster Desktop 是一款独立安装的 **纯 Profile 管理器 + AI Agent 指挥台**，采用 **双引擎真实 Chrome CDP 架构**：
- **本机真实 Chrome 引擎（`NativeChromeProvider`）**：自动发现并托管你电脑上的真实 Google Chrome（兼容 Edge / Chrome for Testing / 自定义路径），默认在当前专注窗口背面一层静默打开、不抢焦点；每个 Profile 拥有完全隔离的 `--user-data-dir`，支持带账密 SOCKS5h/HTTP/HTTPS 代理转发桥、免重启热换动态 IP、批量粘贴静态代理、CDP 批量热装/热卸/跨 Profile 同步扩展设置。
- **比特浏览器纯执行桥接（`BitBrowserProvider`）**：通过比特官方 Local API（`127.0.0.1:54345`）只读同步窗口列表、挂载执行与一键全内核扫描诊断（含按唯一内核去重的 10 项真机 CDP 探针）。**绝不修改比特浏览器的 IP、代理、指纹或扩展配置**；除广告投放等常驻白名单分组及用户已手开窗口外，Agent 任务完成后默认调用官方 `/browser/close` 干净关窗，防止进程堆积卡死。

由 **NPC 核子力文化科技** 开发。[NPC 官网 ↗](https://www.npctech.site/) · [NPC Press Bridge 媒介桥 ↗](https://npcpressbridge.com/)

## 核心亮点

### 1. 纯 Profile 管理器与多窗编排
- **双视图工作台**：支持同比例紧凑卡片视图与适合 300+ 窗口的紧凑列表视图，支持按名称/分组/备注/引擎/运行状态实时筛选、置顶运行中与待验证窗口、多选批量启动/关闭/分组/删除、纯净克隆模板（不复制 Cookie）。
- **不抢焦点 & 一键铺排**：默认背面静默启动保护专注工作区；顶部一键「铺排运行窗口」等比例铺排并拉到前台，「全部收拢」一键最小化。
- **可爱三态 SVG 小机器人 + 多窗人工验证队列**：实时模式（蓝）/ 批量采集（绿）/ 人工验证排队（琥珀波纹），多窗口同时触发验证码时集中排队展示、一键拉到前台与交还。
- **人工接管锁（`humanLock`）**：用户随时锁定单个窗口防止 Agent 写入冲突，操作完一键解锁。
- **代理中心**：支持本机 Chrome 独立代理桥（HTTP/HTTPS/带账密 SOCKS5h 远程 DNS）、一键动态代理免重启热换 IP、批量粘贴静态代理页（每行后置目标 Profile 下拉框）。
- **逐网站安全迁移密码**：解析 Chrome / Edge / 1Password CSV（纯内存 RFC 4180，界面绝不展示密码明文），按网站勾选生成 `0o600` 精简子集 CSV 打开 Chrome 原生密码管理器导入，完成后零字节覆写擦除临时文件。
- **登录态巡检 & 单站精准清缓存**：基于运行窗口 Cookie 检查核心站点登录状态，并支持对单个异常站点执行 `Storage.clearDataForOrigin` 不影响其他已登录网站。
- **桌面级按窗口手动宏录制（默认完全关闭）**：仅针对固定重复流程手动按窗口录制，自动拒绝录制密码/OTP 明文，停录后零钩子残留，本地零 LLM 确定性回放，不暴露任何 MCP 工具。

### 2. “一次做对”的高智能实时自动化（`interactive` 仅 24 个工具）
- **紧凑语义 Diff & 写接口回执**：`browser_act` 返回精简 `diff`（URL/标题/弹窗/Toast/表单值变化 + `POST/PUT/PATCH` 状态码）。
- **Portal 优先 & 挡路关闭按钮自指**：活动弹窗/下拉菜单控件自动浮顶；被遮挡时自动提示可见关闭按钮。
- **格式化金额 & 邮箱芯片智能校验**：`fill` 自动兼容 Google/Meta Ads `$50.00`、`50,000` 金额格式化与 Gmail 收件人标签芯片转化。
- **Closed Shadow DOM 穿透 + 10 步缓动平滑拖拽 + `dropFiles`**：支持无 `<input type="file">` 的现代拖放上传区，单次上传上限 `1 GiB`，等待超时上限 `180s`。
- **B2B 扩展侧边栏默认隔离**：自动过滤 `chrome-extension://` 干扰框架，需要读取时可传 `includeExtensions: true`。
- **SoM 编号叠层截图**：`browser_capture({ annotate: true })` 默认关闭，按需在可见控件叠加编号徽章并返回高 DPI 像素坐标，拍完立即清除零残留。
- **8 步可熔断微流水线 & 确定性接口等待**：`browser_batch` 最多串联 8 步（`fill`/`selectOption`/`setChecked`/`click`/`press`/`waitFor`），并支持 `waitFor.response` 精准等待后台接口状态码。
- **脱系统剪贴板富文本粘贴**：`pasteContent` 支持纯文本、清洗 HTML 与多列 TSV，通过隔离合成 `ClipboardEvent` 注入，绝不污染系统剪贴板；`readSelection` 自动屏蔽密码框。
- **增强数据直读 & 登录态受控并发提取**：
  - `browser_feed` 支持同根域 API 子域白名单、512KB 缓冲 + `pick` 字段投影、GraphQL `operationName` 过滤及 WS/SSE 实时流（保留凭据路径与密钥脱敏）。
  - `browser_extract` 新增无选择器 `mode: 'article' | 'table' | 'pdf'`（支持 `mailto:`/`tel:` 与 CDP `Page.printToPDF` 托管导出）。
  - `browser_fanout` 在同一已登录 Profile 内受控并发提取 1–25 页并自动关闭工作标签（严格仅放在 `crawl`/`full` 工具集，绝不污染 `interactive`）。

## 从源码启动、测试和打包

需要 Node.js 22 与本机 Google Chrome（或 Edge / 比特浏览器）。

```powershell
npm ci
npm test
npm start
```

在隔离目录运行真实 Electron + 本机 Chrome 冒烟测试：

```powershell
$localTestRoot = Join-Path $env:TEMP ('taskmaster-smoke-' + [guid]::NewGuid())
$env:TASKMASTER_DATA_DIR = $localTestRoot
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $localTestRoot 'endpoint.json'
npm run test:desktop
```

构建安装包：

```powershell
npm run dist       # Windows x64 NSIS
npm run dist:mac   # macOS DMG
```

## 给本机 Agent 接入

在应用顶部点击「复制 MCP 配置」或展开「设置 & 日志 → MCP Agent 接入」即可复制本机 stdio MCP 配置。开发模式下可使用：

```powershell
node tools/taskmaster.cjs list
node tools/taskmaster.cjs profiles
node tools/taskmaster.cjs open https://example.com --profile "默认资料"
node tools/taskmaster.cjs observe <窗口ID>
```

详见 [客户端接入文档](docs/connect-agent.md) 与 [扩展管理说明](docs/extensions.md)。
