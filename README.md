# TaskMaster Desktop

[![Release](https://img.shields.io/github/v/release/npcworkspace-cmyk/TaskMaster-Desktop?label=Release&color=2563eb)](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest)
[![Build Installers](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml/badge.svg)](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20x64%20%7C%20macOS%20Apple%20Silicon%20%7C%20macOS%20Intel-334155)](#quick-start)

**Turn your real Google Chrome, Edge, and BitBrowser profiles into a precision-controlled AI Agent browser workspace—via MCP or CLI.**

English · [简体中文](README.zh-CN.md) · [Download v1.0.0 Installers](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest) · [Agent Connection Guide](docs/connect-agent.md)

---

## What Is TaskMaster Desktop?

Most browser automation tools launch a fragile headless sandbox that instantly gets flagged by logins, loses your cookies, breaks on complex dashboards, or clicks the wrong row when ten buttons share the same label.

**TaskMaster Desktop v1.0.0** takes a completely different approach. It is a lightweight desktop **Profile Manager + AI Agent Command Center** built on a **Dual-Engine Real Chrome CDP architecture**:

1. **Native Real Chrome / Edge Engine** — Automatically discovers and manages real Chrome (or Edge / custom Chromium) on your computer with fully isolated profiles, authenticated SOCKS5h/HTTP/HTTPS proxy bridges, live IP hot-rotation, and batch Chrome extension syncing.
2. **BitBrowser Execution Bridge** — Connects cleanly to BitBrowser's local API so AI Agents can run across your existing anti-detect profiles (verified across Chromium **104, 134, and 158** kernels) **without ever touching your BitBrowser IP, proxy, fingerprint, or extension settings**.

Your Agent gets a reliable, verifiable pair of hands inside real logged-in browsers—while you stay in full visual control and can jump in with your mouse at any second.

---

## What You Can Do With It

- **Ad Ops & SaaS Dashboard Automation** — Operate Google Ads, Meta Ads, Shopify, HubSpot, and B2B admin panels with confidence. When a table has 12 identical **Pause** or **Export** buttons, the Agent matches exact row context (`Campaign #07` + `recordId`), handles formatted `$1,250.50` currency fields, and confirms the backend `POST` status before moving on.
- **KOL / KOC Prospecting & Gmail Outreach** — Collect creator profiles, contacts (`mailto:` / `tel:`), and structured tables across logged-in tabs in parallel, fill Gmail recipient chips, and paste clean TSV/HTML pitches **without ever touching your OS clipboard**.
- **Global PR, Media Monitoring & VOC Collection** — Monitor live pages, wait on specific status changes or downloads, intercept structured JSON/GraphQL/WebSocket/SSE feeds (with automatic credential redaction), and export articles, tables, or PDFs.
- **Multi-Account Operations Without Friction** — Manage 300+ local Chrome and BitBrowser profiles in one clean workbench, tile windows with one click, watch live Agent status, and resolve captchas/2FA from a single verification queue.
- **Resumable Batch Workflows** — Run long-running offline `.mjs` sandbox jobs with durable checkpoints that survive app restarts, or record deterministic local macros for fixed repetitive clicks (zero LLM cost).

---

## Quick Start

### 1. Download & Install (`v1.0.0`)

Grab the pre-built installer for your platform from [GitHub Releases](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/releases/latest) (verified by 3-platform Cloud CI with `SHA256SUMS`):

- **Windows (x64)**: `TaskMaster-Desktop-1.0.0-x64-Setup.exe`
- **macOS (Apple Silicon / M1–M4)**: `TaskMaster-Desktop-1.0.0-mac-arm64.dmg`
- **macOS (Intel x64)**: `TaskMaster-Desktop-1.0.0-mac-x64.dmg`

> Prerequisite: Local Google Chrome (or Microsoft Edge) and/or BitBrowser installed on the same machine.

### 2. Create or Sync Profiles

- **Local Chrome / Edge**: Click **New Profile** to create an isolated browser environment with its own data directory, optional proxy (HTTP/HTTPS/authenticated SOCKS5h), timezone/language, and notes (readable by your Agent so it never picks the wrong account).
- **BitBrowser**: Open **Settings → BitBrowser**, enter your local API address & token (encrypted via OS keychain/DPAPI), sync your profile list read-only, and run the built-in multi-kernel compatibility diagnostic.

### 3. Connect Your AI Agent (MCP or CLI)

TaskMaster Desktop speaks standard local **stdio MCP** and **short CLI commands**—working seamlessly with every major local AI Agent client:

| AI Agent Client | Recommended Setup |
|---|---|
| **Claude Code** | Click **复制 MCP 配置** (Copy MCP Config) or **复制一键接入提示词** (Copy Agent Prompt) in the app and paste into Claude Code, or run `claude mcp add-json --scope user taskmaster '<json>'` |
| **Claude Desktop** | Merge `mcpServers.taskmaster` into `claude_desktop_config.json` and restart |
| **OpenAI Codex** | Paste the one-click prompt, or run `codex mcp add taskmaster --env ELECTRON_RUN_AS_NODE=1 -- <command> <args...>` |
| **Google Antigravity** | Paste the one-click prompt to merge into `~/.gemini/config/mcp_config.json` (or `.agents/mcp_config.json`) |
| **Cursor** | Paste into `.cursor/mcp.json` or global MCP settings (`STDIO`) |
| **WorkBuddy / DeepSeek Harness / Kimi Code CLI** | Paste the one-click prompt or merge the `STDIO` block ([Full step-by-step guide](docs/connect-agent.md)) |

**Example MCP configuration (`STDIO`)**:

```json
{
  "mcpServers": {
    "taskmaster": {
      "command": "<path-to-TaskMaster-Desktop-executable>",
      "args": ["<path-to-app.asar>/tools/taskmaster.cjs", "mcp"],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1"
      }
    }
  }
}
```

> Always click **Copy MCP Config** inside the app to get the exact paths for your machine. Once connected, ask your Agent: *"List my TaskMaster Desktop profiles"* (`browser_profiles`) to verify the link.

**CLI quick reference** (great for shell-first agents and scripts):

```sh
node tools/taskmaster.cjs service
node tools/taskmaster.cjs profiles
node tools/taskmaster.cjs open https://example.com --profile "Main Work"
node tools/taskmaster.cjs observe <window-id>
```

---

## Core Capabilities

### Dual-Engine Real Browser Control
- **Real Chrome / Edge Hosting**: Zero custom Chromium patches; launches real Chrome behind your active window so it never steals focus while you work.
- **BitBrowser Pure Execution Bridge**: Read-only profile sync, live attach to manually opened windows, automatic `/browser/close` cleanup after Agent tasks (protecting whitelisted permanent groups and user-opened windows), and verified parity across Chromium **104, 134, and 158** kernels.
- **Focus-Resilient Execution**: Emulated focus keeps CDP pointer/keyboard input reliable even on backgrounded tabs or when BitBrowser opens a startup tab.

### Precision "One-Shot" Web Automation (`24` Compact Interactive MCP Tools)
- **Exact Row-Context Disambiguation**: Target identical controls inside dense data tables using `match: { name, role, context }` and verify mutations by `recordId` and `targetField`.
- **Semantic Diff & API Receipts**: Every `browser_act` returns a compact semantic diff (URL, title, dialogs, toasts, form changes) plus captured `POST / PUT / PATCH / DELETE` status codes.
- **Complex Modern DOM Mastery**:
  - **Closed Shadow DOM** piercing & **Cross-Origin OOPIF iframe** control (including nested billing/checkout frames inside modals and scrolled legacy frames).
  - **Portal Dropdown Priority** & **Blocker Auto-Hint** (automatically surfaces the `Close` button when a modal/toast covers a target, and probes interior offsets to click around partial floating extension badges).
  - **Smart Form Verification**: Accepts currency/number formatting (`50` → `$50.00`, `1250.5` → `$1,250.50`) and Gmail-style recipient chips.
  - **Set-of-Mark (`annotate: true`) Visual Clicking**: Overlays crisp numbered badges on visible controls on demand, returns exact high-DPI coordinates for `clickAt`, and removes the overlay cleanly before returning.
  - **8-Step Micro-Batch (`browser_batch`) & `waitFor.response`**: Chain up to 8 form/click steps with fail-fast circuit breaking and deterministic network response waits.
  - **Zero-Clipboard Paste & File Ops**: Inject sanitized HTML, plain text, or TSV via isolated synthetic `ClipboardEvent` without touching the OS clipboard; native `<input type="file">` upload & HTML5 `dropFiles` (up to `1 GiB`).
  - **Native Dialog Anti-Deadlock**: Safely intercepts `alert()` / `confirm()` / `prompt()` without freezing CDP input.

### Structured Data, Feeds & Resumable Jobs
- **`browser_feed`**: Tap same-root-domain JSON, GraphQL (`operationName` filter), WebSocket, and SSE streams (512 KiB buffer + `pick` field projection) with automatic secret/token redaction.
- **`browser_extract`**: Selector-free `article` (preserving `mailto:`/`tel:`), smart `table` (headerless/duplicate header normalization), and managed `pdf` export (with automatic `%PDF-1.4` fallback on legacy headed Chromium).
- **`browser_fanout` & `browser_crawl`**: Controlled logged-in multi-tab extraction (1–25 pages, zero leaked tabs) and isolated incognito crawling with pre-network scope guards.
- **Offline `.mjs` Sandbox Jobs**: Checkpointed background scripts that resume cleanly from saved state.

### Multi-Account Operations, Security & Human-in-the-Loop
- **Profile Proxy Bridge**: Local loopback bridge supporting HTTP, HTTPS, and authenticated **SOCKS5h (remote DNS)**, fail-closed `503` protection, batch static paste, and **same-PID live IP hot-rotation** without restarting Chrome.
- **Extension Manager**: Batch hot-install (`Extensions.loadUnpacked`), cross-profile storage sync with automatic credential stripping (`password`, `token`, `cookie`, `secret`), and hot-uninstall. [Extension docs](docs/extensions.md)
- **Zero-Trace Password Migration**: Parse Chrome / Edge / 1Password CSV strictly in memory, export a `0o600` site-filtered subset for Chrome's native password manager, and zero-wipe immediately after import.
- **Human Handoff & Verification Queue**: Live 3-state robot indicators, centralized multi-window captcha/2FA queue, one-click `humanLock` takeover, and instant handback notification to waiting Agents.
- **Desktop Manual Macro Recorder**: Opt-in per-window local recording (refuses password/OTP fields, zero hooks at rest, zero MCP exposure) for deterministic zero-LLM replay.

---

## Built by NPC — Global PR, Advertising & Brand Growth Agency

TaskMaster Desktop is built and open-sourced by **NPC (核子力文化科技 / Nuclear Power Creative)**—a boutique global PR, advertising, and brand communications agency founded by former brand-side operators.

> **Make brands worth choosing.**
> We connect search, AI, global media, creators, and local cultural moments into one coherent growth engine—so global brands aren't just seen, they are trusted and chosen.

### Our Core Agency Services & Platforms

| Practice Area | What We Deliver |
|---|---|
| **SEO × GEO (Search & AI Growth)** | Full technical SEO foundations, deep buyer-intent content, verifiable third-party proof, and ongoing visibility tracking across Google and AI answer engines (ChatGPT, Gemini, Claude, Perplexity). |
| **Global PR & [NPC Press Bridge](https://npcpressbridge.com/)** | Self-serve global PR & media buying platform (**100,000+ first-hand global media outlets** with source pricing) for outbound brands, in-house teams, and agencies—covering media discovery, proposal & client approval, order placement, live publication/backlink verification, and AI-referral traffic analytics. |
| **Global KOL / KOC Marketing** | End-to-end creator scouting, creative strategy, campaign execution, and scalable KOC/KOL outreach automation powered by TaskMaster + local AI Agents. |
| **TV Placement & Local Offline Events** | High-ROI overseas TV program matching & product placement, product launches, international trade shows, and localized brand experiences. |
| **Reddit Operations & VOC Insights** | Authentic, rule-respecting Reddit community management and Voice-of-Customer (VOC) research that feeds real buyer language directly back into product and campaign strategy. |

**Why we built TaskMaster Desktop**: Running real global campaigns across ad platforms, media portals, creator lists, and community dashboards taught us what breaks in ordinary browser automation. We built TaskMaster Desktop for our own operators and AI workflows first—and open-sourced it under MIT so brands, marketers, and developers everywhere can use the same battle-tested infrastructure.

- **NPC Official Website**: [https://www.npctech.site/](https://www.npctech.site/)
- **NPC Press Bridge (Global Media Platform)**: [https://npcpressbridge.com/](https://npcpressbridge.com/)
- **Business & Partnership Inquiries**: `eric@npctech.site`

---

## Develop & Build From Source

Requires **Node.js 22** and local Google Chrome (or Edge / BitBrowser).

```sh
npm ci
npm test          # Full unit + live Chrome E2E suite (162 tests)
npm start         # Launch TaskMaster Desktop in dev mode
```

Build installers locally:

```sh
npm run dist      # Windows x64 NSIS installer -> dist/
npm run dist:mac  # macOS DMG -> dist/
```

GitHub Actions automatically tests, builds, and verifies installers across **Windows x64**, **macOS Apple Silicon**, and **macOS Intel** on every push to `main`. See [Build Installers Workflow](https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/actions/workflows/build-installers.yml) and [Architecture Handoff](HANDOFF.md).

---

## License

TaskMaster Desktop is open-source under the [MIT License](LICENSE). Electron, Chromium, and third-party dependencies retain their respective licenses.
