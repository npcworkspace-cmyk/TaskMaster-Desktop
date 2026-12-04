# 把 TaskMaster Desktop 加到你的 Agent

打开 TaskMaster Desktop，在主页点 **复制 MCP**。这份配置会启动你电脑里已安装的软件。添加一次后，新开一个 Agent 对话，说「用 TaskMaster Desktop 列出我的 Profile」。出现实际 Profile 名称，就连上了。

如果 Agent 支持粘贴 JSON，直接用复制的内容。已有其他 MCP 时，只把 `mcpServers` 里的 `taskmaster` 条目合并进去。如果界面分栏填写，把 `command` 填到命令，`args` 按顺序填到参数，并加上 `env` 中的 `ELECTRON_RUN_AS_NODE=1`。连接类型选「本地」或「STDIO」。

## Codex

在本机 Codex 里打开 MCP 设置，添加一个名为 `taskmaster` 的本地服务，填写复制内容里的命令、参数和环境变量。使用终端版时，也可以把同一份配置粘贴到本机 Codex 对话，让它用 `codex mcp add` 添加，再用 `codex mcp get taskmaster` 核对。[Codex 官方说明](https://learn.chatgpt.com/docs/extend/mcp)

## Antigravity

在编辑器的 Agent 面板右上角点「…」→ **MCP Servers** → **Manage MCP Servers** → **View raw config**。在打开的 `mcp_config.json` 中粘贴或合并 `taskmaster`，保存并刷新列表。[Google 官方说明](https://antigravity.google/docs/mcp)

## WorkBuddy

在 WorkBuddy 打开 **连接器 → 自定义连接器**，在支持本地配置的版本中，粘贴或合并复制的 JSON。也可以添加到用户目录下的 `.workbuddy/mcp.json`，回到 WorkBuddy 选择该连接并按界面启用。[WorkBuddy 官方说明](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide)

## DeepSeek Harness

在本机 Harness 的配置中加入一个 `@deepseek-ai/dsh-mcp-client`。用 `taskmaster` 作为 `serverName`，`transport` 填 `stdio`，从复制配置的 `mcpServers.taskmaster` 取出命令、参数和环境变量，放到同一条客户端配置下。应用配置后新开会话。[DeepSeek Harness 官方说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md#minimal-configuration)

## Claude

- **Claude Desktop**。在应用的开发者设置打开 `claude_desktop_config.json`，粘贴或合并 `taskmaster`，然后重启应用。[Claude Desktop 官方说明](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop) · [本地配置格式](https://modelcontextprotocol.io/docs/develop/connect-local-servers)
- **Claude Code**。把复制内容贴给本机 Claude Code，请它用 `claude mcp add-json --scope user taskmaster` 加入 `mcpServers.taskmaster` 里那一个对象。新会话可用 `/mcp` 检查。[Claude Code 官方说明](https://code.claude.com/docs/en/mcp#add-a-server-from-an-mcpservers-json-block)

## 豆包

豆包开放平台目前接受网络可访问的远程 MCP。TaskMaster Desktop 的复制项是本机启动配置。使用这份配置时，请选一款能运行本机 MCP 的客户端。[豆包官方接入要求](https://open.doubao.com/apps-plugin/docs/release/package-and-submit)

## Kimi

使用 **本机 Kimi Code CLI**。把 `taskmaster` 加到用户目录的 `.kimi-code/mcp.json`，早期版本使用 `.kimi/mcp.json`。新开会话后用 `/mcp` 检查。仅运行在网页端的 Kimi 对话需要另有本机连接入口。[当前 Kimi Code 说明](https://moonshotai.github.io/kimi-code/en/customization/mcp) · [早期版本说明](https://moonshotai.github.io/kimi-cli/en/customization/mcp.html)

更换安装目录后，回到主页重新复制一次配置。如果安装与 Agent 在不同电脑上，先切换到运行 TaskMaster Desktop 的本机客户端。
