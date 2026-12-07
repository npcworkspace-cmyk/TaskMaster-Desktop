# TaskMaster Desktop 架构与开发移交

## 基本信息

| 项目 | 当前状态 |
|---|---|
| 正式版本 | `v1.3.0`（`main` 分支） |
| 远端仓库 | `https://github.com/npcworkspace-cmyk/TaskMaster-Desktop.git` |
| 架构模式 | 纯 Profile 管理器（Electron 轻量壳）+ **双引擎真实 Chrome CDP**（`NativeChromeProvider` + `BitBrowserProvider`） |

## 核心模块总览

| 模块 | 入口与职责 |
|---|---|
| 本机真 Chrome 引擎 | [chrome-locator.cjs](src/chrome-locator.cjs)（FS 零 spawn 发现 Chrome/Edge/CfT，支持纯比特模式）、[chrome-runtime.cjs](src/chrome-runtime.cjs)（`CdpBrowserConnection` 单次解析 O(1) 多路复用 + `NativeChromeProvider` + 隐身无痕上下文池 + 扩展启动时序 + 锁自愈 + 唤醒探活）、[cdp-page-adapter.cjs](src/cdp-page-adapter.cjs)（扁平 CDP Target 适配器）、[window-zorder.cjs](src/window-zorder.cjs)（背面一层不抢焦点 + 混合 DPI/负坐标铺排）。 |
| 代理转发桥 | [proxy-bridge.cjs](src/proxy-bridge.cjs)（`127.0.0.1:0` HTTP/HTTPS/带账密 SOCKS5h 远程 DNS、fail-closed 503、免重启热换上游 IP、双探针出口校验）与 [profile-proxies.cjs](src/profile-proxies.cjs)（批量粘贴解析与热轮换）。 |
| 比特浏览器纯执行桥接 | [bitbrowser-provider.cjs](src/bitbrowser-provider.cjs)（仅回环官方 Local API、`x-api-key` 加密存储、QPS 节流 + 429 退避、只读同步、热挂载手开窗、默认 `/browser/close` 防堆积 + 常驻白名单 + 云同步关窗冷却、退出仅 detach 绝不杀进程）与 [cdp-compat-probe.cjs](src/cdp-compat-probe.cjs)（全内核静态扫描诊断 + 按唯一内核去重 10 项真机探针）。 |
| 管理器主进程与界面 | [main.cjs](src/main.cjs)、[preload.cjs](src/preload.cjs)、[index.html](src/index.html)、[desktop.css](src/desktop.css)、[desktop.js](src/desktop.js)、[profiles.cjs](src/profiles.cjs)、[profile-data.cjs](src/profile-data.cjs)（原子写 + `.bak` 断电自动恢复）、[password-csv-import.cjs](src/password-csv-import.cjs)（RFC 4180 逐站勾选 + `0o600` 精简导出 + 零字节覆写擦除）、[session-watchdog.cjs](src/session-watchdog.cjs)、[macro-recorder.cjs](src/macro-recorder.cjs)（桌面级手动宏录制，零 MCP 暴露）。 |
| 实时自动化与数据读取 | [browser.cjs](src/browser.cjs)、[native-dialogs.cjs](src/native-dialogs.cjs)（原生 `beforeunload`/`alert`/`confirm`/`prompt` 显式策略 `dialogAction`/`promptText` 防 CDP 死锁）、[action-evidence.cjs](src/action-evidence.cjs)（紧凑语义 Diff + 写接口回执）、[frame-sessions.cjs](src/frame-sessions.cjs)（`chrome-extension://` 默认隔离）、[realtime-input.cjs](src/realtime-input.cjs)（10 步缓动平滑拖拽 + 修饰键点击 + 全快捷键）、[visual.cjs](src/visual.cjs)（`annotate: true` SoM 叠层截图）、[form-batch.cjs](src/form-batch.cjs)（8 步可熔断微流水线）、[dom-read.cjs](src/dom-read.cjs)（`article`/`table` + `mailto:`/`tel:`）、[network-json.cjs](src/network-json.cjs)（512KB + 同根域子域 + `pick` 投影 + GraphQL + WS/SSE）、[crawl-chrome.cjs](src/crawl-chrome.cjs)（真 Chrome 无痕隔离采集池）、[fanout.cjs](src/fanout.cjs)（登录态受控并发多标签提取，仅限 `crawl`/`full`）；支持冻结列水平自动避让、React 受控金额框弹回兜底、无名图标语义增强、全局 Portal/`.pane`/`ul/li` 下拉、消失与响应级等待（`textGone`/`selectorGone`/`responseUrlIncludes`）、无损多行粘贴（CodeMirror/Monaco）、一次性 `readClipboard` 与文本下载首 6 行安全预览。 |
| 统一凭据保险箱与自进化站点技能 | [profile-credentials.cjs](src/profile-credentials.cjs)（OS `safeStorage` 加密多站点凭据与记住密码底座、RFC 6238 TOTP 生成、跨 Shadow DOM 与跨源 OOPIF iframe 无明文自动回填 + 老旧站 OTP 词表，兼容比特 `/browser/detail` 与 `/browser/update/partial` 双向适配器）与 [site-skills.cjs](src/site-skills.cjs)（按域名自动激活、默认**自动生效 + 一键回滚**的双层自进化 Site Skill 引擎、4 重安全护栏、支持 `.json`/`.zip` 导入与导出，内置 6 大高频站：[reddit.json](src/site-skills/reddit.json)、[meta-ads.json](src/site-skills/meta-ads.json)、[google-ads.json](src/site-skills/google-ads.json)、[cloudflare.json](src/site-skills/cloudflare.json)、[namecheap.json](src/site-skills/namecheap.json)、[github.json](src/site-skills/github.json)）。 |
| MCP 与网关 | [tools/taskmaster.cjs](tools/taskmaster.cjs)（`interactive` 严格保持 25 个工具 ≤ 25，含 `browser_credentials` 与 `browser_site_skill`；`crawl` 含 `browser_fanout` 与 `browser_wait_collection`；`full` 38 个工具；动态暴露 `taskmaster://site-skills/<id>` MCP 资源）、[gateway.cjs](src/gateway.cjs)（回环 Bearer 鉴权与严格参数校验）。 |

## 已清理的废弃模块

以下旧模块已在 M4 中彻底移除：`user-agent-lab.cjs`、`docs/ua-lab.md`、`extension-debugger*`、`surface-input.cjs`、`surface-ui.js`、`password-vault.cjs`、`login-fill.cjs`、`browser-history.cjs`、`browser-import.cjs`、`crawl-browser.cjs`、`build/default-browser.nsh` 及 `chromium/` C++ 补丁目录。

## 开发与验证命令

```powershell
npm test                                    # 全量单测 + 真机 Chrome 158 端到端测试
# 隔离目录运行 Electron 管理器 + 真机 Chrome 冒烟：
$tmp = Join-Path $env:TEMP ('tm-smoke-' + [guid]::NewGuid().ToString('N'))
$env:TASKMASTER_DATA_DIR = $tmp
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $tmp 'endpoint.json'
npm run test:desktop
```
