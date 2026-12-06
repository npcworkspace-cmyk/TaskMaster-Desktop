# 把 TaskMaster Desktop 加到你的 Agent

## 把配置交给 Agent

1. 在安装了 TaskMaster Desktop 的电脑上打开软件，点右上角 **复制 MCP 配置**（或在「设置 & 日志 → MCP Agent 接入」点 **复制一键接入提示词**）。
2. 在同一台电脑的 Agent 客户端里新开一个对话，把刚复制的整段消息粘贴进去并发送。消息会带上本机程序路径和连接信息。客户端如果弹出添加本地工具或写入配置的请求，确认这次操作是在添加 `taskmaster`。
3. 配置完成后，让 Agent 实际调用 TaskMaster Desktop 的 `browser_profiles`。看到软件中现有的 Profile 名称，或看到工具明确返回空列表，才算连通。如果当前对话还看不到新工具，按客户端提示刷新或新开对话，再说「用 TaskMaster Desktop 列出我的 Profile」。

在本机执行的 Agent 可以按消息添加配置，前提是客户端允许它配置本地 MCP 或运行本机命令。配置成功和工具连通是两步。如果 Agent 只能给出操作说明，或对话在云端运行，可以按下文改用对应的本机客户端或手动设置。

## 手动添加时，先复制配置

在 TaskMaster Desktop 中打开 **设置 & 日志 → MCP Agent 接入**，点 **仅复制 JSON**。如果客户端接受 JSON，把复制内容中的 `mcpServers.taskmaster` 合并到已有的 `mcpServers`，保留其他连接。如果有分栏表单，名称填 `taskmaster`，类型选「本地」或 `STDIO`，将 `command` 填到命令、`args` 按原顺序一项项填到参数，再填 `env` 中的环境变量。保留完整路径和 `ELECTRON_RUN_AS_NODE=1`。

## Codex

- **让 Agent 配置**。把整段消息发到本机 Codex 对话。能使用终端时，它可以从消息取出原始值，按 `codex mcp add taskmaster --env ELECTRON_RUN_AS_NODE=1 -- <命令> <参数…>` 添加。`codex mcp get taskmaster` 可以核对配置，之后用真实的 `browser_profiles` 调用验收。
- **手动配置**。打开设置中的 **MCP servers → Add server**，按上面的分栏方式选 `STDIO` 并填写。保存后按提示重启或开新对话。终端版可用 `/mcp` 看连接状态。[Codex 官方说明](https://learn.chatgpt.com/docs/extend/mcp#configure-with-the-cli)

## Antigravity

- **让 Agent 配置**。在本机 App、IDE 或 CLI 的对话里发送整段消息，允许它编辑当前客户端使用的 `mcp_config.json`。IDE 和 CLI 的用户级路径为 `~/.gemini/config/mcp_config.json`，也支持工作区的 `.agents/mcp_config.json`。
- **手动配置**。App 从 **Customizations → Installed → MCP Servers** 的区块标题点 **Copy Config File Path**，打开该文件并合并 `taskmaster`。IDE 在 Agent 侧栏点 **⋯ → MCP Servers → Manage MCP Servers → View raw config**，合并后刷新。CLI 使用 `/mcp` 查看连接及重新加载配置。[Google 官方说明](https://antigravity.google/docs/mcp#getting-started-by-surface)

## Cursor

- **让 Agent 配置**。把一键接入提示词发到本机 Cursor Agent 对话，让它把 `taskmaster` 合并进 `~/.cursor/mcp.json`（全局）或项目根目录的 `.cursor/mcp.json`。
- **手动配置**。打开 **Cursor Settings → Tools & MCP → Add new global MCP server**，将 `mcpServers.taskmaster` 合并进去并保存，确认状态灯变绿后即可调用 `browser_profiles`。

## WorkBuddy

- **让 Agent 配置**。把整段消息发到本机 WorkBuddy 对话，请它将 `taskmaster` 合并到 `~/.workbuddy/mcp.json`。用户级配置可供多个项目使用。
- **手动配置**。在侧栏打开 **插件 → MCP 服务器 → 配置 MCP**，在打开的文件中合并 JSON 并保存。回到 MCP 列表检查 `taskmaster` 状态，再在对话中读取 Profile。[WorkBuddy 官方说明](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide)

## DeepSeek Harness

- **让 Agent 配置**。把消息发给本机运行的 DeepSeek Harness 会话。请它在当前使用的 Harness Profile 下加入 `taskmaster` 这一条 MCP 客户端，并按该版本的方式刷新或重启。
- **手动配置**。如果 Web 或桌面版设置里有 **MCP 服务器**，添加 `taskmaster` 并选 `stdio`，填写命令、参数和环境变量。也可以在当前 Harness Profile 的 `cordis.patch.yml` 中加入一个 `@deepseek-ai/dsh-mcp-client` 条目，`serverName` 填 `taskmaster`，`transport` 填 `stdio`，把复制的 `command`、`args`、`env` 放进该条目的 `config`。文件通常在 `$DSH_HOME/profiles/<当前使用的 Profile>/`。应用配置后开一个新会话测试。[DeepSeek MCP 指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/mcp.md) · [配置示例](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md#minimal-configuration) · [配置文件位置](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md)

## Claude

- **Claude Code**。把消息发到本机对话。Claude Code 可用 `claude mcp add-json --scope user taskmaster` 添加 `mcpServers.taskmaster` 内部的对象，再用 `claude mcp get taskmaster` 或 `/mcp` 检查，最后实际调用 `browser_profiles`。[Claude Code 官方说明](https://code.claude.com/docs/en/mcp#add-a-server-from-an-mcpservers-json-block)
- **Claude Desktop**。如果对话没有权限写本机配置，打开 **Settings → Developer → Edit Config**，合并 `taskmaster` 后退出并重新打开 Claude Desktop。Windows 对应 `%APPDATA%\Claude\claude_desktop_config.json`，macOS 对应 `~/Library/Application Support/Claude/claude_desktop_config.json`。新对话可从输入框的 **＋ → Connectors** 查看。[本地配置说明](https://modelcontextprotocol.io/docs/develop/connect-local-servers) · [Claude Desktop 连接检查](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

## Kimi

- **让 Agent 配置**。用本机 **Kimi Code CLI** 打开对话，粘贴整段消息。它可以在权限允许时把 `taskmaster` 合并到 `~/.kimi-code/mcp.json`。如果设置了 `KIMI_CODE_HOME`，使用该目录中的 `mcp.json`。早期 Kimi CLI 使用 `~/.kimi/mcp.json`。
- **手动配置**。新版 Kimi Code CLI 可以在终端对话输入 `/mcp-config`，手动加文件后要新开会话。用 `/mcp` 检查连接。普通 Kimi 网页对话需要另外提供本机执行能力。[Kimi Code CLI 官方说明](https://moonshotai.github.io/kimi-code/en/customization/mcp) · [早期 Kimi CLI 配置](https://moonshotai.github.io/kimi-cli/en/customization/mcp.html)

## 豆包

豆包应用插件的发布流程要求网络可访问的 MCP 服务地址。这份配置用于本机启动 TaskMaster Desktop。普通豆包对话没有对应的本机连接入口，使用这份配置时请选上面支持本机 MCP 的客户端。[豆包官方接入要求](https://open.doubao.com/apps-plugin/docs/release/package-and-submit)

## 已配置，还是连不上

- **显示命令找不到**。确认 Agent 在安装 TaskMaster Desktop 的那台电脑上运行。软件安装位置变更后，回到主页重新复制消息，让 Agent 更新 `taskmaster` 这一条。
- **设置里能看见，当前对话没工具**。刷新连接或新开会话，然后发「用 TaskMaster Desktop 列出我的 Profile」。
- **客户端只接受网址**。它提供的是远程服务入口。请切换到同一台电脑上支持 `STDIO` 的客户端。
