# TaskMaster Desktop 开发移交

## 基本信息

| 项目 | 当前基线 |
|---|---|
| 版本与分支 | `0.4.13` · `main` |
| 移交的业务代码提交 | `199dcbd69ea1b0de68a7e215aec0b280ff2bb74a` · Git 标签 `v0.4.13`。本文件可由后续文档提交单独维护。 |
| 本机项目根目录 | `C:/Users/eric/Documents/Codex/2026-12-01/nenb/outputs/taskmaster-desktop` |
| 远端 | `https://github.com/npcworkspace-cmyk/TaskMaster-Desktop.git` |
| 已发布安装包 | Windows x64、macOS Apple 芯片及 Intel，附 `SHA256SUMS`。[v0.4.13 发布页](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/tag/v0.4.13) · [构建记录](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/runs/47351375527) · [附件发布记录](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/runs/47352124304) |

TaskMaster Desktop 是独立桌面应用。正式安装包随 Electron `45.5.0` 分发标准 Chromium。仓库内 [Chromium 原生补丁](chromium/README.md) 是实验路径，正式构建使用锁定的上游二进制。

## 核心模块

| 模块 | 入口与职责 |
|---|---|
| 主进程与界面 | [main.cjs](src/main.cjs) 管理单实例、托盘、窗口生命周期、`WebContentsView`、受信 IPC 与外部命令分发。[preload.cjs](src/preload.cjs) 暴露桌面桥；[index.html](src/index.html)、[desktop.js](src/desktop.js)、[desktop.css](src/desktop.css)、[surface-ui.js](src/surface-ui.js) 管理主页、设置和浏览器界面。 |
| 实时浏览器控制 | [browser.cjs](src/browser.cjs) 负责页面观察、增量快照和动作回执；[dom-read.cjs](src/dom-read.cjs)、[frame-sessions.cjs](src/frame-sessions.cjs)、[focused-find.cjs](src/focused-find.cjs)、[action-evidence.cjs](src/action-evidence.cjs)、[realtime-input.cjs](src/realtime-input.cjs) 分担 DOM、跨进程框架、定向查找、动作后证据和输入。 |
| MCP、短 CLI 与唤醒 | [tools/taskmaster.cjs](tools/taskmaster.cjs) 同时实现命令行和 stdio MCP，定义工具 schema；[mcp-guides.cjs](tools/mcp-guides.cjs) 提供路由说明和资源；[gateway.cjs](src/gateway.cjs) 提供本机命令网关；[client-wake.cjs](src/client-wake.cjs) 负责安装版按需唤醒。[客户端接入文档](docs/connect-agent.md) |
| Profile 与多 Agent | [profiles.cjs](src/profiles.cjs)、[profile-data.cjs](src/profile-data.cjs) 维护持久资料及文件写入；[agent-profile-leases.cjs](src/agent-profile-leases.cjs) 管常规 Profile 的 MCP 独占；[temporary-profiles.cjs](src/temporary-profiles.cjs) 管连接和任务范围内的内存 Profile 与回收。 |
| 代理和出口验证 | [profile-proxies.cjs](src/profile-proxies.cjs) 管系统、固定、Kookeey 提取三种模式与加密配置；[profile-proxy-transport.cjs](src/profile-proxy-transport.cjs) 经对应 Electron Session 检查出口。IP 和国家是一次远端观测，查询失败时标为不可用。 |
| 采集与持久任务账本 | [crawl.cjs](src/crawl.cjs)、[crawl-browser.cjs](src/crawl-browser.cjs) 负责 HTTP/隔离 Chromium 采集、范围、策略、校验和结果恢复，状态及 NDJSON 位于 `userData/crawler/<id>/`。[jobs.cjs](src/jobs.cjs)、[job-worker.cjs](src/job-worker.cjs) 执行显式启用批量的 MJS，保存脚本副本、JSON 断点和产物到 `userData/jobs/<id>/`。Agent 用 `browser_jobs` → `browser_resume_job` 恢复。 |
| 人工验证 | [handoff.cjs](src/handoff.cjs)、[verification-watch.cjs](src/verification-watch.cjs)、[main.cjs](src/main.cjs) 负责阻止验证期间的自动输入、观察原标签、满足稳定条件后交还。自动观察最长 30 分钟，过期后由用户在 Agent 对话确认，再用 `browser_resume_verification`。 |
| 扩展、商店、CDP | [browser-library.cjs](src/browser-library.cjs) 管入库、Profile 关联、显式保存同步、卸载和运行状态；[extension-catalog.cjs](src/extension-catalog.cjs)、[chrome-store.cjs](src/chrome-store.cjs) 分别校验 GitHub 附件摘要和 Chrome 商店 CRX3。扩展侧 [extension-debugger-client.js](src/extension-debugger-client.js) 与主进程 [extension-debugger.cjs](src/extension-debugger.cjs) 提供受限 `chrome.debugger` 兼容。[兼容矩阵](docs/extensions.md) |
| UA Lab | [user-agent-lab.cjs](src/user-agent-lab.cjs) 提供桌面独立 HTTPS 预览。站点通过 `/.well-known/taskmaster-ua.txt` 证明归属，主文档回显 `X-TaskMaster-UA-Test` 与 `X-TaskMaster-UA-Received`。界面分别展示所选、发出、页面脚本读取、服务器回显及观测到的 Client Hints。[站点接入](docs/ua-lab.md) |
| 数据与排障 | [password-vault.cjs](src/password-vault.cjs)、[login-fill.cjs](src/login-fill.cjs) 负责凭据与私密填入；[browser-import.cjs](src/browser-import.cjs)、[browser-history.cjs](src/browser-history.cjs) 负责导入和共享历史；[activity-log.cjs](src/activity-log.cjs)、[operation-diagnostics.cjs](src/operation-diagnostics.cjs)、[failure-diagnostics.cjs](src/failure-diagnostics.cjs)、[managed-cleanup.cjs](src/managed-cleanup.cjs) 管本地日志、失败诊断及产物回收。 |

## 必须保留的边界

- 常规网页沿用上游 Electron 的默认 UA，`browser_service` 如实返回版本与默认 UA。自定义值限定在已验证同源的内存预览，站外子资源使用默认 UA。只有本次主文档响应原样回显请求标记才认定实收值，缺失时显示「无法确认」。保留真实 Chromium 引擎与实际 Client Hints。
- MCP/CLI 经随机端口的 `127.0.0.1` 网关访问。保留精确 Host、拒绝带 Origin 的请求、256 位 Bearer、本机端点文件及输入输出上限。桌面设置由主窗口顶层 IPC 单独授权。Agent 名称和连接身份用于路由、租约与归属，鉴权仍由 Bearer 承担。端点文件按本机账户数据保护，移交文件只包含代码与可公开证据。
- 密码、代理服务器凭据及提取链接必须经 Electron `safeStorage` 加密。加密不可用或退回 `basic_text` 时拒绝保存。本地密码索引有账户名和来源元数据，密码按 Profile 和来源读取，网页填入走桌面授权。配置了代理但启用失败时保持失败状态，禁止直连回退。
- 常规 Profile 的登录态保留在自身持久分区。MCP 连接持有租约时，其他连接收到 `profile_busy`。临时 Profile 由连接和 `taskId` 隔离，完成或断开后回收，访问记录排除在共享历史外。独立采集使用隔离会话，登录态采集走用户授权的常规 Profile。
- 实时动作依赖引用版本、活动文档身份及实际命中。人工验证期间冻结自动输入，观察限于允许的读取。首次提交离线 MJS 或独立采集要求用户启用原 Profile 的批量模式。恢复已批准任务可沿用原批准，依赖原 Profile、可恢复标签及已保存的断点。保留脚本静态契约、沙箱和主进程参数复核。主动取消需要用户确认，已采结果保留。
- 扩展 CDP 限于已关联并声明 `debugger` 的扩展，同一 Profile Session 内可控的 HTTP(S) 标签及显式命令、事件白名单。保留 `Runtime.evaluate` 参数约束、验证窗口和后台任务的控制门禁，以及关闭、卸载后的解绑。扩展与 Agent 共享标签执行队列，扩展权限由自身信任门禁约束。扩展设置同步过滤凭据类键值，按变更同步支持的存储区。
- 保留日志字段白名单、URL 来源级脱敏、密钥与令牌清理、滚动上限。故障卡片在内存保留 15 分钟，截图需显式请求，并在私密输入、登录或验证等场景受到限制。通过网关读取诊断 ID 的调用处于同一 Bearer 信任边界。移交时使用隔离测试页面和脱敏证据。

## 开发和测试

采用 Node.js 22、npm 和 Git。首次执行 `npm ci` 安装锁定依赖，需要可获取 npm 和 Electron 分发文件。桌面、帧及交互测试需要图形会话。以下 PowerShell 命令在仓库根目录运行。开发配置用临时数据目录，避免读取本机安装版的资料。默认 MCP 端点在 Windows 为 `%APPDATA%/TaskMaster Desktop/endpoint.json`，macOS 为 `~/Library/Application Support/TaskMaster Desktop/endpoint.json`。

```powershell
npm ci
npm test
$env:TASKMASTER_DATA_DIR = Join-Path ([IO.Path]::GetTempPath()) ('taskmaster-dev-' + [guid]::NewGuid())
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $env:TASKMASTER_DATA_DIR 'endpoint.json'
npm start
```

关闭开发窗口及托盘实例后，另开 PowerShell，用新隔离目录运行自动检查。

```powershell
$env:TASKMASTER_DATA_DIR = Join-Path ([IO.Path]::GetTempPath()) ('taskmaster-test-' + [guid]::NewGuid())
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $env:TASKMASTER_DATA_DIR 'endpoint.json'
npm run test:desktop
# 为发行回归另外准备一个目录。运行对象为本地源码。
$env:TASKMASTER_DATA_DIR = Join-Path ([IO.Path]::GetTempPath()) ('taskmaster-release-test-' + [guid]::NewGuid())
$env:TASKMASTER_ENDPOINT_FILE = Join-Path $env:TASKMASTER_DATA_DIR 'endpoint.json'
$env:TASKMASTER_SMOKE_RELEASE_CHECKS = '1'
npm run test:desktop
Remove-Item Env:TASKMASTER_SMOKE_RELEASE_CHECKS
```

定向检查可运行 `npm run test:frames`、`npm run test:semantic`、`npm run test:editors`、`npm run test:focused`、`npm run test:upload`。UA 完整回显检查用 `npx --no-install electron test/ua-lab-smoke.cjs`，需要 OpenSSL，Windows 脚本也会查找 Git for Windows 附带的版本。

**MCP schema 同步。** schema 由 `tools/taskmaster.cjs` 按工具集在运行时返回。修改工具时同时更新这里的定义和命令映射、`src/gateway.cjs` 的允许动作与校验、`src/main.cjs` 的处理、相关 `tools/mcp-guides.cjs` 文案和测试。执行 `node --test test/gateway.test.cjs`，再用以下只读命令查看实际发布的 schema。工具集可换成 `interactive` 或 `crawl`。

```powershell
@(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}'
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
) | node tools/taskmaster.cjs mcp --toolset full
```

开发版的 MCP 客户端以 `node` 为命令，参数为 `<绝对路径>/tools/taskmaster.cjs` 和 `mcp`。实际调用浏览器工具前先启动对应开发实例并传相同的 `TASKMASTER_ENDPOINT_FILE`。安装版从主页复制本机配置，使用随包运行时，保留 `ELECTRON_RUN_AS_NODE=1`。

## 构建和发版

1. 用 `npm version <新版本> --no-git-tag-version` 同步 `package.json` 与锁文件，检查 diff，跑测试后提交。已有正式版本的 Git 标签与附件保持不动。
2. 对应系统本地构建至 `dist`。Windows x64 用 `npm run dist -- --publish never`；macOS 分别用 `npm run dist:mac -- --arm64 --publish never` 和 `npm run dist:mac -- --x64 --publish never`。使用 Windows 和对应架构的 macOS 做启动验收。Windows 当前发行未配置签名证书；macOS 采用 `build.identity: "-"` 的临时签名，正式分发签名与公证需另行配置。
3. 推送 `main` 触发 [build-installers.yml](.github/workflows/build-installers.yml)。该流程跑 Node 22、单测、三平台打包和打包后回归；macOS 还挂载 DMG 检查架构和签名。Windows 本地可用 `node test/packaged-startup.cjs 'dist/win-unpacked/TaskMaster Desktop.exe' 'dist/win-unpacked/resources/app.asar' --regressions`。确认 CI 构建对应待发提交，并且 Windows x64、macOS Apple 芯片、macOS Intel 全部成功。
4. 用 `git tag v<版本> <构建提交>` 和 `git push origin refs/tags/v<版本>` 固定构建提交。将发布说明保存成文件，再用 `gh release create v<版本> --draft --verify-tag --title "TaskMaster Desktop v<版本>" --notes-file <说明文件>` 建草稿。用 `gh workflow run publish-installers.yml --ref main -f build_run=<CI运行ID> -f release_tag=v<版本>` 附加安装包。该工作流支持分批附加成功的附件，发布前必须核对三份安装包及 `SHA256SUMS`。
5. 用 `gh release edit v<版本> --draft=false --latest --verify-tag` 公开发布。用未登录下载核对可用性和摘要。GitHub CLI 需要目标仓库的推送、工作流执行及 Release 权限。正式发版使用新版本标签。

## 已知问题与下一步

- **UA Lab 生产验收**。隔离 HTTPS 站已经覆盖 Chromium 预设、实收 UA 一致/不一致/缺失及过期回执。待用实际受控线上站点接通回显，验证经 CDN 的响应标记。独立 UA HTTPS smoke 目前未接进三平台 CI，安装包回归覆盖主页入口与归属提示。
- **扩展兼容**。测试扩展已经覆盖 MV3、同 Profile 的 CDP 连接和普通网页输入。实装包仍要按功能验收；已知失败的后台 API、规则、快捷键测试结果见 [扩展兼容矩阵](docs/extensions.md)。普通配置同步覆盖 `chrome.storage.local/sync` 和 `localStorage`，IndexedDB 数据需扩展自身提供导入导出能力或后续适配。
- **迁移和文档说明**。浏览器导入当前覆盖书签和历史，登录迁移使用选定 Profile 重登。中文 README 的人工验证、跨重启批准说明需要与当前自动观察、30 分钟过期和已批准任务续跑流程对齐。命名客户端的连接测试脚本位于 `test/clients/`，依赖各自的宿主和授权，属于独立验收。
- **性能与回归**。正式版继续按标准 Chromium 的实时控制路径测准确率、首读数据量和动作回执。建议优先把此次 UA 实测与扩展兼容复现纳入自动验收。可选原生补丁的编译与性能结果独立看待。[原生实验说明](chromium/README.md)

## 接手前基线

2026-12-04 · Windows · Node `22.22.3` / npm `10.9.8`。桌面检查使用独立数据目录和端点。开始移交时工作区干净，`main` 与 `origin/main`、`v0.4.13` 一致。

| 检查 | 结果 | 耗时 |
|---|---|---:|
| `npm test` | 136 通过，0 失败、0 跳过 | 14.83 秒 |
| `npm run test:desktop` | 通过。使用标准 Chromium `156.0.8078.109`，覆盖实时交互、任务回收、MJS 续跑及 HTTP/Chromium 采集。 | 43.21 秒 |
| `TASKMASTER_SMOKE_RELEASE_CHECKS=1` 下的 `npm run test:desktop` | 通过。覆盖多 Agent 租约、扩展 CDP、日志和诊断、原生弹窗、代理、人工验证、UA 页面入口等。 | 47.30 秒 |
| `npx --no-install electron test/ua-lab-smoke.cjs` | 通过。隔离 TLS 测试站覆盖 Chromium 预设、服务器回显、站外请求及普通 Profile 隔离。 | 3.60 秒 |
| stdio `initialize` + `tools/list` | 通过。协议 `2025-11-25`，full 34、interactive 24、crawl 21 项。 | 0.67 秒 |

发行回归中的扩展 ZIP 拖放需另外指定 `TASKMASTER_SMOKE_EXTENSION_FILE`，本轮该专项未运行。测试扩展加载出现 Electron 原生 `Permission 'debugger' is unknown` 提示，应用兼容层的同 Profile CDP 断言通过。默认烟测中出现的 `ERR_EMPTY_RESPONSE` 来自故意断开连接的本机错误页。

测试结束后按进程路径和命令行复查，未发现指向本仓库的构建、开发运行或监听进程。独立安装版保留原运行状态。
