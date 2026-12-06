# TaskMaster Desktop

[![Release](https://img.shields.io/github/v/release/npcworkspace-cmyk/TaskMaster-Desktop?label=正式版&color=2563eb)](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)
[![Build Installers](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml/badge.svg)](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Platforms](https://img.shields.io/badge/支持平台-Windows%20x64%20%7C%20macOS%20Apple%20Silicon%20%7C%20macOS%20Intel-334155)](#三步快速开始)

**让 AI Agent 直接驾驭你电脑上的真实 Chrome、Edge 与比特浏览器——认准目标、一次做对、回传真凭实据。**

简体中文 · [English](README.md) · [下载 v1.0.0 正式版安装包](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest) · [Agent 接入完整教程](docs/connect-agent.md)

---

## 这个项目是做什么的？

绝大多数 AI 浏览器自动化工具都在跑一个脆弱的无头沙箱：一进广告后台或社交平台就被风控拦截、登录态留不住、遇到 Shadow DOM / 跨域 iframe / 弹出层就卡死，面对表格里十几个一模一样的「暂停 / 导出」按钮更是经常点错行。

**TaskMaster Desktop v1.0.0** 彻底重构为 **轻量桌面 Profile 管理器 + AI Agent 指挥台**，采用 **双引擎真实 Chrome CDP 架构**：

1. **托管本机真实 Chrome / Edge**：直接驱动你电脑里原本的 Google Chrome（兼容 Edge 与自定义 Chromium），每个 Profile 独立隔离数据目录、独立代理桥与扩展库；默认在你当前专注窗口的背面一层静默启动，**绝不抢走你的键盘和鼠标焦点**。
2. **原生桥接比特浏览器（BitBrowser）**：通过比特官方本地 API 只读同步窗口列表、一键接管执行，跨越 **Chromium 104 / 134 / 158 多代内核** 全能力真机打通——**绝不修改你在比特里配置好的任何 IP、代理、指纹或扩展**；任务结束自动按规则干净关窗，防进程堆积卡死。

简单说：它把你平时已经登录好的真实浏览器环境，安全、可控地交给本机 AI Agent（Claude、Codex、Antigravity、Cursor 等），你随时可以看、随时锁窗接管，再一键交还。

---

## 能帮你干哪些实战工作？

- **海外广告投放与复杂 SaaS 后台操作**：直接操作 Google Ads、Meta Ads、Shopify、HubSpot 等重交互后台。面对 12 行全叫「Pause / Boost / Export」的表格，Agent 按行上下文与 `recordId` 精准锁定目标行，自动兼容 `$1,250.50` 金额格式化，并校验后端 `POST` 接口返回状态后才算完成。
- **海外红人 / KOC 批量开发与 Gmail 建联**：在同一登录态 Profile 内受控并发抓取红人主页、联系方式（`mailto:` / `tel:`）与列表数据；自动填入 Gmail 收件人标签芯片，并把清洗后的富文本 / TSV 报价表**脱系统剪贴板直接粘贴进正文**（完全不干扰你电脑正在复制的东西）。
- **全球 PR 监测、竞品追踪与 VOC 原声采集**：让 Agent 盯着指定页面等待报表就绪或状态变更；直读页面 JSON / GraphQL / WebSocket / SSE 实时数据流（自动屏蔽密钥与 Token）；一键提取正文、规范化表格或导出标准 PDF。
- **百号矩阵与多窗协同管理**：一套界面同时管本机 Chrome + 300+ 比特浏览器窗口，支持卡片/列表双视图、按备注让 Agent 防选错号、一键等比铺排窗口、多窗验证码集中排队处理。
- **长链路断点续跑 & 零模型成本本地宏**：长时间批量任务支持离线 `.mjs` 沙箱脚本与断点续跑（重启软件不断点）；固定重复点击流程还可在桌面端手动录制本地宏，零 LLM Token 消耗确定性回放。

---

## 三步快速开始 & 怎么连接你的 AI Agent

### 第 1 步：下载安装 `v1.0.0` 正式版

前往 [GitHub Releases 最新版本](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest) 下载对应平台安装包（由云端 CI 三平台自动构建校验，附带 `SHA256SUMS`）：

- **Windows (x64)**：`TaskMaster-Desktop-1.0.0-x64-Setup.exe`
- **macOS (Apple Silicon / M 芯片)**：`TaskMaster-Desktop-1.0.0-mac-arm64.dmg`
- **macOS (Intel 芯片)**：`TaskMaster-Desktop-1.0.0-mac-x64.dmg`

> 运行前提：本机已安装 Google Chrome（或 Microsoft Edge），以及可选安装比特浏览器。

### 第 2 步：建一个环境，或一键同步比特浏览器

- **本机 Chrome / Edge**：点击「新建环境」，给不同项目或账号建立完全隔离的 Profile，可配独立代理（HTTP/HTTPS/带账密 SOCKS5h）、时区语言与「账号备注（Agent 可读取，防选错号）」。
- **比特浏览器**：打开「设置 → 比特浏览器」，填入比特本地 API 地址和 Token（使用系统密钥链 / DPAPI 加密存储），即可只读同步你的比特环境列表，并运行内置的多内核 10 项 CDP 体检。

### 第 3 步：一键接入本机 AI Agent（MCP / CLI）

TaskMaster Desktop 提供标准本机 **STDIO MCP 协议** 与 **极简 CLI 命令**，主流本机 AI 客户端均可分钟级连通：

1. **最省事的方式（推荐）**：打开软件，在顶部点击 **「复制 MCP 配置」**，或在「设置 & 日志 → MCP Agent 接入」点 **「复制一键接入提示词」**，直接粘贴发给同一台电脑上运行的 Agent，让它自动写入配置。
2. **手动配置方式**：点 **「仅复制 JSON」**，将 `mcpServers.taskmaster` 合并进你的客户端配置文件即可。
3. **验证连通**：给 Agent 发一句 **「用 TaskMaster Desktop 列出我的 Profile」**，能正确返回你的环境列表即表示连通成功。

| AI Agent 客户端 | 接入方式 |
|---|---|
| **Claude Code** | 粘贴一键接入提示词，或执行 `claude mcp add-json --scope user taskmaster '<JSON>'` |
| **Claude Desktop** | 在 `Settings → Developer → Edit Config` 中合并 `mcpServers.taskmaster` 并重启 |
| **OpenAI Codex** | 粘贴一键接入提示词，或执行 `codex mcp add taskmaster --env ELECTRON_RUN_AS_NODE=1 -- <命令> <参数...>` |
| **Google Antigravity** | 粘贴一键接入提示词自动合并至 `~/.gemini/config/mcp_config.json`（或工作区 `.agents/mcp_config.json`） |
| **Cursor** | 在 `.cursor/mcp.json` 或全局 MCP 设置中添加 `STDIO` 服务 |
| **WorkBuddy / DeepSeek Harness / Kimi Code CLI** | 均支持一键提示词自动写入或手动合并 JSON（详见 [各 Agent 接入详细指引](docs/connect-agent.md)） |

**MCP 配置结构示例**（具体路径请以软件内一键复制结果为准）：

```json
{
  "mcpServers": {
    "taskmaster": {
      "command": "<本机 TaskMaster Desktop 可执行文件路径>",
      "args": ["<app.asar 路径>/tools/taskmaster.cjs", "mcp"],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1"
      }
    }
  }
}
```

**CLI 快捷命令示例**（适合终端 Agent 或自定义脚本直接调用）：

```powershell
node tools/taskmaster.cjs service
node tools/taskmaster.cjs profiles
node tools/taskmaster.cjs open https://example.com --profile "默认资料"
node tools/taskmaster.cjs observe <窗口ID>
```

---

## 核心硬核能力一览

### 1. 双引擎真浏览器托管（Chrome / Edge + 比特多内核全兼容）
- **真 Chrome 静默运行**：告别魔改内核与风控特征，背面一层启动不打断工作，多窗支持一键等比铺排与一键收拢。
- **比特浏览器安全边界**：只读同步、热挂载你手开的窗口、默认调用官方 `/browser/close` 防止后台进程堆积，同时自动保护用户手开窗和广告投放常驻白名单分组；已在 **Chromium 104 / 134 / 158 三代内核** 上实测通过 66/66 全量原子检查与 54 步超长复杂任务压测。
- **后台防丢点击**：内置焦点模拟，即使标签页在后台或被比特欢迎页抢去焦点，鼠标与键盘事件依然 100% 精准送达。

### 2. “一次做对”的高精度实时自动化（`interactive` 仅 24 个精炼工具）
- **复杂表格精准定位**：支持 `match: { name, role, context }` 精确区分同名按钮，并用 `recordId` + `targetField` 二次确认状态变更。
- **语义 Diff & 写接口回执**：每次操作自动返回精简状态变化（URL、弹窗、Toast、表单值）以及后台 `POST / PUT / PATCH / DELETE` 状态码。
- **硬核复杂 DOM 全穿透**：
  - **Closed Shadow DOM** 与 **嵌套 Open → Closed Shadow DOM** 穿透定位点击；
  - **跨域 OOPIF iframe** 填表与点击（含嵌套在模态框内或滚动区外的跨域账单/支付 iframe）；
  - **Portal 弹出菜单优先置顶**、**全遮挡自动提示 `Close` 按钮**、**局部插件浮标自动偏心避让点击**；
  - **智能表单核验**：自动识别 `$1,250.50` / `50,000` 金额格式化与 Gmail 收件人标签芯片；
  - **SoM 编号叠层视觉点击（`annotate: true`）**：按需在可见控件叠加编号徽章，返回高 DPI 坐标供 `clickAt` 精确打击，拍完即清零残留；
  - **8 步可熔断微流水线（`browser_batch`）+ `waitFor.response`**：一步串联填表、下拉、勾选、提交与后端接口等待；
  - **零系统剪贴板富文本粘贴（`pasteContent`）+ 密码框防泄密读取（`readSelection`）**；
  - **原生上传与 HTML5 `dropFiles`（最高 1 GiB）**、**10 步缓动平滑拖拽**、**原生 `alert/confirm/prompt` 防死锁安全接管**。

### 3. 代理、扩展、密码与账号安全工作台
- **独立代理桥**：本机 Chrome 支持 HTTP / HTTPS / **带账密 SOCKS5h（远程 DNS 防泄漏）**，断线 Fail-Closed 绝不走直连；支持批量粘贴静态代理与**同 PID 免重启热换动态 IP**。
- **真实 Chrome 扩展管理**：免重启批量热装、跨 Profile 同步扩展设置（自动剥离 `password` / `token` / `cookie` / `secret` 等凭据键）、一键热卸载，并默认隔离 B2B 扩展侧边栏防干扰（详见 [扩展管理说明](docs/extensions.md)）。
- **逐网站零残留密码迁移**：纯内存解析 Chrome / Edge / 1Password CSV，按站勾选生成受保护精简子集交由 Chrome 原生密码管理器导入，完成后立即零字节覆写擦除。
- **登录态巡检 & 单站精准清缓存**：巡检核心站点登录健康度，支持仅清理单个异常站点缓存而不波及其他登录态。

### 4. 高吞吐数据采集、并发提取与人机协同
- **`browser_feed`**：直读同根域 API、512KB JSON + `pick` 字段投影、GraphQL 按 `operationName` 过滤、WebSocket 与 SSE 实时流（内置凭据与敏感字段脱敏）。
- **`browser_extract`**：无选择器智能提取 `article`（保留 `mailto:`/`tel:`）、规范化 `table`（自动处理无表头与重名列）以及标准 `pdf` 导出（老内核自动无损封装标准 `%PDF-1.4`）。
- **`browser_fanout` & `browser_crawl`**：已登录态多标签受控并发提取（1–25 页，零标签泄漏）与无痕隔离采集池。
- **人工验证队列 & 桌面级手动宏**：可爱三态状态机器人 + 多窗验证码集中排队接管与一键交还；人工接管锁防 Agent 误写；桌面端可选手动宏录制（拒绝录制密码与 OTP，零钩子残留，不暴露 MCP）。

---

## 关于我们：NPC 核子力文化科技（NUCLEAR POWER CREATIVE）

TaskMaster Desktop 由 **NPC 核子力文化科技** 研发并开源。我们是一支**甲方操盘手出身的全球精品公关、广告与品牌增长执行团队**。

> **让品牌值得被选择。**
> 我们用新鲜创意与一线工程能力，把搜索、AI、全球媒体、创作者与本土线下现场连成一条持续生长的链路——让出海与全球化品牌不止被看见，更有被信任、被选择的理由。

### 我们的核心广告与全球化品牌业务

| 核心业务板块 | 我们帮品牌解决什么问题 |
|---|---|
| **SEO × GEO（搜索与 AI 呈现增长）** | 从官网抓取与收录基础出发，构建产品深度内容、真实第三方可信证据，并持续监测复盘品牌在 Google 搜索及 ChatGPT / Gemini / Claude / Perplexity 等主流 AI 引擎中的引用呈现。 |
| **全球 PR 与自助发稿：[NPC Press Bridge（媒介桥）](https://npcpressbridge.com/)** | 面向中国出海品牌、企业市场部与营销代理商打造的海外媒体采购与自助发稿工作台：**10 万+ 全球一手媒体方案、源头透明报价**，在同一平台完成媒体筛选、方案提案与客户审批、发稿下单、交付回链复核与 AI 导流数据参考。 |
| **全球 KOL / KOC 营销与红人自动化** | 覆盖海外创作者筛选、内容策划与合作执行，并结合 TaskMaster 自动化工作流实现高效 KOC / 红人开发与 Gmail 建联台账管理。 |
| **高性价比海外电视节目植入 & 本土线下活动** | 匹配适合产品与预算的海外电视节目内容植入，结合发布会、海外国际展会策划与本土线下品牌体验活动，让品牌真正走进当地生活。 |
| **Reddit 社区代运营 & VOC 用户原声洞察** | 尊重海外社区规则的长期 Reddit 内容与口碑运营，配合 VOC 用户原声采集分析，把真实买家的反馈与痛点转化为下一轮产品迭代与传播打法。 |

**为什么我们把 TaskMaster Desktop 免费开源？**
它诞生于我们自己每天跑海外投放、发稿复核、红人开发与社区洞察的一线刚需。我们把团队打磨成熟的 AI 浏览器基础设施以 MIT 协议开源出来，希望帮更多出海品牌、营销团队和 AI 开发者省掉重复机械劳动，把精力留给真正的创意与策略。

- **NPC 核子力文化科技官网**：[https://www.npctech.site/](https://www.npctech.site/)
- **NPC Press Bridge（海外媒体自助发稿平台）**：[https://npcpressbridge.com/](https://npcpressbridge.com/)
- **品牌合作与商务咨询**：`eric@npctech.site`

---

## 从源码启动、测试与构建

需要 **Node.js 22** 以及本机 Chrome（或 Edge / 比特浏览器）。

```powershell
npm ci
npm test          # 全量单测 + 真机 Chrome 端到端测试（162 项）
npm start         # 启动开发版 TaskMaster Desktop
```

隔离目录运行完整 Electron + 本机 Chrome 冒烟测试：

```powershell
$tmp = Join-Path $env:TEMP ('taskmaster-smoke-' + [guid]::NewGuid().ToString('N'))
$env:TASKMASTER_DATA_DIR = $tmp
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $tmp 'endpoint.json'
npm run test:desktop
```

本地构建安装包：

```powershell
npm run dist       # Windows x64 NSIS 安装包 -> dist/
npm run dist:mac   # macOS DMG 安装包 -> dist/
```

每次推送到 `main` 时，GitHub Actions 会自动在 **Windows x64、macOS Apple Silicon、macOS Intel** 三大平台执行全量测试、打包与真机启动验收。详见 [云端 CI 构建记录](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml) 与 [开发架构文档](HANDOFF.md)。

---

## 开源协议

TaskMaster Desktop 源代码基于 [MIT License](LICENSE) 开源。Electron、Chromium 及其他第三方组件遵循其各自许可协议。
