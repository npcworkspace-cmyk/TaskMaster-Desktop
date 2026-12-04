# TaskMaster Desktop

**Give your AI agent a browser it can read, control, and verify on your computer.**

English · [简体中文](README.zh-CN.md) · [Download installers](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)

TaskMaster Desktop is a standalone browser workspace for AI agents. The installer includes standard Chromium and its runtime. You can watch your agent work, take over a window yourself, or give a profile a batch collection job to run in the background.

Built by **NPC**, a global PR and brand communications team. We also make **NPC Press Bridge (NPC 媒介桥)**, a workspace where brands and agencies can discover media across markets, compare placements, approve plans, and track publication. [NPC website ↗](https://www.npctech.site/) · [NPC Press Bridge ↗](https://npcpressbridge.com/)

## Use your imagination

- **Find the right report and export it.** When a page shows the same Export button on ten rows, the agent can locate the one in the month or account you named and verify the resulting page state.
- **Watch for something specific.** Leave a page open until a report is ready or an order changes status. The browser can wait on a local condition and report the result to the agent.
- **Collect a set of pages.** Choose which pages and fields to collect, save the data with its sources, and resume a stopped job from its saved checkpoint.

## Deploy in three steps

1. **Download and install.** The installer includes Chromium and its runtime. Choose the installer for your platform from the published assets. [Latest release](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)
2. **Create a profile.** Give a project or account its own browser profile and sign in there. You can also try the built-in sales report demo and export a sample CSV.
3. **Connect your agent.** Select **Copy for Agent** on the home screen, then paste the whole message into an agent running on the same computer. A compatible agent can add the local connection and verify it by listing profiles. Expand the home-screen guide for manual setup. [Connection guide](docs/connect-agent.md)

## How it works

- **Live control.** The browser can read task-relevant controls and their surrounding rows, check the target and hit area before clicking, then return evidence about the requested outcome. Agents can use MCP or short CLI commands.
- **Default browser.** Use the home-screen button to choose TaskMaster Desktop in the operating system. HTTP and HTTPS links from other apps open in your default Profile.
- **Files.** Agents can select explicitly supplied local files in a native file input. Verified downloads return the absolute saved path and byte count.
- **Task cleanup.** Successful background jobs close their task tabs. For live MCP work, use one `taskId` across the task's opens and call `browser_finish_task` before replying. Tabs awaiting work, verification, or an unsaved-page decision are protected.
- **Temporary Profiles.** Start live MCP work with `browser_open({taskId, ephemeral: true})` to give a task its own in-memory browser session. The task's tabs share this session. Finishing the task or disconnecting its MCP client closes the temporary tabs and clears the session. Use a regular Profile for saved logins, manual verification, and resumable background jobs.
- **Activity log.** Open **操作日志** on the home screen to see recent browser, Agent, and background job events with timestamps, outcomes, and durations. The app keeps up to 16 MiB of local diagnostic history without recording form values, credentials, or full URLs.
- **Batch collection.** Switch a profile to batch mode when approving a new collection job. Agents select the collection policy, manage jobs, and resume previously approved tasks from a checkpoint in the original Profile after an app restart. Custom offline jobs can use MJS.
- **Human handoff.** Handle sign-in or verification in the same window. Returning control to the agent immediately notifies a client that is waiting for the handoff.

Use the profile overview to see active jobs, reopen tabs, and find windows that need attention. Closing the main window keeps the service in the tray. The tray also offers a full exit that saves supported job checkpoints.

The home screen imports local extension packages and bookmark files. It also accepts public GitHub Release links and signed Chrome Web Store links or IDs. Downloads go into the library first, where you choose the profiles that will load them. Edge Add-ons, Greasy Fork, and OpenUserJS open their official sites.

Open an extension's settings from the home screen, make and save your changes in the extension, then select **Save and sync**. The app sends changed settings to profiles that use the extension and remembers them as defaults when you apply the extension to another profile. Sync covers supported extension storage and extension-local storage. IndexedDB is outside that sync. Extensions can depend on APIs unavailable in Electron. [Electron extension support](https://www.electronjs.org/docs/latest/api/extensions)

## Develop and build

Use Node.js 22.

```sh
npm ci
npm test
npm start
```

Run `npm run dist` on Windows or `npm run dist:mac` on macOS to put installers in `dist`. GitHub Actions is configured to build and check Windows x64, Apple silicon Mac, and Intel Mac packages. Use the latest release for published installers. [Installer build runs](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml)

The Chinese guide includes MCP and CLI examples, frame and dialog handling, collection modes, and recovery commands. [Read the full guide](README.zh-CN.md)

## License

TaskMaster Desktop source code is available under the [MIT License](LICENSE). Electron, Chromium, and other third-party components carry their own licenses.
