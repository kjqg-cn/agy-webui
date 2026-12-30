<div align="center">
  <img src="public/icon.svg" alt="AGY WebUI" width="64" height="64" />
  <h1>AGY WebUI</h1>
  <p><strong>Self-hosted, responsive WebUI for Google Antigravity CLI (<code>agy</code>) via the official ACP stdio protocol.</strong></p>
  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%7C%2024%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.13+ / 24+" />
    <img src="https://img.shields.io/badge/Protocol-Official%20ACP-4f46e5?style=flat-square" alt="Official ACP Protocol" />
    <img src="https://img.shields.io/badge/License-MIT-0ea5e9?style=flat-square" alt="MIT License" />
  </p>
</div>

Control your local `agy` coding agent from your phone, tablet, or desktop browser—with full session interoperability, real-time permission approvals, file/diff preview drawers, quota monitoring, and built-in release updates.

> **Compliance & Personal-Use Notice**: Under the *Google Antigravity Additional Terms of Service* (`https://antigravity.google/terms`), running an unmodified Antigravity harness through officially supported interfaces (including third-party UIs built on **ACP / Agent Client Protocol** and headless CLI commands) is permitted. AGY WebUI strictly invokes the stock **`agy acp`** stdio interface and official CLI commands (read-only queries plus user-confirmed `agy mcp enable/disable`, `agy plugin enable/disable`, `agy conversations clean`, and `agy update`). It **never** reads, parses, or forwards OAuth credentials, never bypasses runtime guardrails, and runs no custom model proxy loop. Restrict deployment strictly to **single-user personal remote access** to your own machine; never pool/share/resell personal quotas or expose an unauthenticated port publicly.

> **UI Language Note**: Front-end UI labels and prompts are currently primarily in Simplified Chinese (contributions for English/i18n localization are welcome).

---

## Screenshots

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/desktop-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/desktop-light.png" />
    <img src="docs/assets/desktop-light.png" alt="AGY WebUI Desktop Interface (adapts to GitHub light/dark theme)" width="100%" />
  </picture>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/workspace-sidechat.png" alt="Unified Right Workspace Panel with Read-Only Side Chat (/btw) and Session Forking" width="100%" />
      <br />
      <sub><strong>Docked Workspace Panel, Read-Only Side Chat (<code>/btw</code>) &amp; Fork (<code>/fork</code>)</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/media-preview.png" alt="Multimodal Media Lightbox with Built-in PDF.js Canvas Viewer" width="100%" />
      <br />
      <sub><strong>Multimodal Media &amp; Built-in PDF.js Canvas Lightbox</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/file-drawer.png" alt="Slide-Over File Preview Drawer with Syntax & Line Highlighting" width="100%" />
      <br />
      <sub><strong>File Preview Drawer (Syntax Highlighting &amp; <code>file://</code> Links)</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/git-diff.png" alt="Workspace Git Status & Single-File Diff Review" width="100%" />
      <br />
      <sub><strong>Workspace Git Status &amp; Single-File Diff Review (<code>/diff</code>)</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/appearance-studio.png" alt="3-Tier Appearance Studio with Presets, Workspace Accents & Switch Transitions" width="100%" />
      <br />
      <sub><strong>Appearance Studio (Themes, Accents, Switch Motion &amp; Custom CSS)</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/updates-modal.png" alt="Unified Info & Updates Center with MCP Controls and GitHub Release Notes" width="100%" />
      <br />
      <sub><strong>Info &amp; Updates Center (MCP, Plugins &amp; Release Notes)</strong></sub>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/assets/mobile-sidebar.png" alt="Mobile Slide-Over Sidebar with Workspaces, Sessions & Quota" width="240" />
      <br />
      <sub><strong>Mobile Sidebar (Workspaces, Sessions &amp; Quota)</strong></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/assets/mobile-permission.png" alt="Mobile PWA & Real-Time Permission Approval" width="240" />
      <br />
      <sub><strong>Mobile PWA &amp; Live Approval</strong></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/assets/mobile-workspace.png" alt="Mobile Full-Screen Workspace Panel & File Tree" width="240" />
      <br />
      <sub><strong>Mobile Full-Screen Workspace Panel &amp; File Tree</strong></sub>
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart LR
  Client["Browser / Mobile PWA\n(React + Vite + Tailwind)"]
  Server["AGY WebUI Server\n(Express + WebSocket\nAuth / Workspace Guard)"]
  Acp["Official agy acp\n(JSON-RPC over stdio)"]
  Cli["Official agy CLI\n(Read-only queries &\nmanual agy update)"]
  Gh["GitHub Releases\n(Manual check only)"]

  Client <-->|"HTTPS / WSS\n(Cookie or Bearer)"| Server
  Server <-->|"ACP stdio\n(shell: false)"| Acp
  Server -->|"Allowlisted execFile"| Cli
  Server -.->|"Optional manual check\n(HTTPS :443 allowlist)"| Gh
```

---

## Core Features

- **Workspace Sandboxing, Multi-Directory Workspaces & Local CLI Interoperability**: Automatically loads `trustedWorkspaces` from `~/.gemini/antigravity-cli/settings.json` and enforces workspace boundaries across sessions, Git status/diff, and file/image previews; supports native ACP multi-directory workspaces (`additionalDirectories` on draft creation, idle hot add/remove via `/add-dir` & TopBar details popover, atomic cross-restart persistence, multi-root permission sandboxing, cross-directory `@` file mentions, and right-panel Files/Git directory switching). Create or resume native sessions seamlessly and continue in your terminal anytime with `agy -c` / `agy -r <id>` / `/resume`.
- **Real-Time Streaming, Compaction Dividers & Permission Approvals**: Live collapsible thoughts, syntax-highlighted Markdown code blocks (28 languages, lazy-loaded, light/dark synchronized), strict-mode Mermaid diagrams (diagram/source toggle + fullscreen zoom), per-turn collapsed changed-files summary bars (consolidated once at turn end even across mid-turn auto-compactions), centered `/compact` & auto-compaction divider banners (steps summarized, before/after/summary token counts, duration, accurate mid-turn placement across reloads, and honest `CTX` compressed/pending-refresh indicator), message timestamps & live/frozen elapsed timings (turns, thoughts, tools, and wait-time breakdown), sidebar live running & background-completed unread indicators, and real-time **Allow / Reject** cards with 4-level notification chime + test-play & browser notifications.
- **Slash Commands, Quick Snippets & Adaptive 3-State Composer**:
  - `/` autocomplete for native ACP commands (`/plan`, `/compact`, `/goal`, `/boost`, `/swarm`, Skills) and WebUI bridged commands (`/new`, `/clear`, `/resume`, `/fork`, `/btw`, `/add-dir`, `/files`, `/diff`, `/outline`, `/search`, `/context`, `/theme`, `/copy`, `/model`, `/effort`, `/usage`, `/credits`, `/mcp`, `/config`, `/permissions`, `/skills`, `/agents`, `/plugin`, `/hooks`, `/changelog`, `/update`, `/help`, plus bare `/plan` mode toggle; exact command names submit directly on `Enter`);
  - Compact `⚡` quick popover anchored above the trigger button combining a horizontally scrollable `/` command strip and cross-device server-synced prompt snippets (with CRUD/JSON import-export modal and draft-safe send downgrade);
  - Unified 3-state hysteresis composer (compact pill → dual-row card with bottom `⤢` expand/restore), per-session `↑`/`↓` prompt history recall, live mid-turn steering, one-click cancel, and multimodal image/audio/video/PDF/file attachments (native ACP vision/audio/PDF/video blocks with safe fallback, `embeddedContext` for text files, isolated OS temp storage for binaries, historical multimodal attachment hydration, HTTP `Range` streaming, in-app PDF.js canvas viewer with mobile opt-in consent & `ETag`/`304` revalidation, and continuous image zoom/pan/pinch lightbox with return-flash).
- **Session Forking (`/fork`), Sidebar Session Management, Unified Right Workspace Panel & Side Chat (`/btw`)**:
  - Non-destructive native ACP `session/fork` from TopBar, `/fork [prompt]`, the sidebar `...` session menu, or any completed assistant turn (**Fork from here**, available even while a later turn is still running), preserving conversation context while sharing the local workspace without rolling back files on disk;
  - Hover-revealed sidebar `...` session action menu + desktop quick-pin button (permanently visible at low contrast on touchscreens) supporting cross-device **Pin**, **Custom Rename** (with one-click restore to original CLI title), **Fork**, **Copy Session ID**, **Archive** (with a dedicated compact `归档 N` toggle), and **3-step confirmed permanent Delete** (irreversible warning + exact full Session ID match + running/pending guard, synced to local CLI via official `agy conversations clean`), paired with **resizable desktop sidebars** (drag left/right edges with double-click reset, dynamic wide/standard right-panel toggle, and drag-past-threshold auto-collapse) and a collapsed **`56px` left Mini Rail** (hover logo-to-expand swap, `↔` click-blank-area expand, and floating quick popovers for workspaces and recent sessions);
  - Single docked desktop side panel (zero chat overlap, adaptive wide mode scaling up to `860px` on large screens without compressing full-width chat columns, remembered active tab) / mobile full-screen drawer consolidating four tabs: **Files** (lazy-loaded read-only workspace file tree with whole-workspace debounced search, Git dirty/status badges, inline Diff jump, direct image/audio/video/PDF media lightbox with HTTP `Range` streaming, and symlink-cycle/sensitive-file protection), **Outline & Search** (full-session turn outline and cross-page literal search with on-demand centered history-window jumping and one-click return to latest), **Git** (workspace status and single-file diff review), and **Side Chat (`/btw`)** (quick context-inheriting side questions running in read-only `Plan` mode, supporting concurrent mid-turn asks after the first completed turn, hidden from the main sidebar/draft list by default with a compact toggle + live activity dot, and one-click promotion to a regular main session);
  - `@` workspace file search and floating slide-over `FileViewerDrawer` for tree clicks, `file://`, and relative Markdown links (preserves file-tree expansion state, supports multi-level back/forward history with `Alt+←`/`Alt+→`, relative path copy, line-by-line syntax highlighting, safe whitelist GitHub-style HTML/badge/theme-aware `<picture>` rendering without `rehype-raw`, read-only workspace image/media preview with lightbox zoom, and return-link flash highlight).
- **Structured Info Center, MCP/Plugin Controls & Updates Center**:
  - Searchable structured cards for `Permissions`, `Skills`, `Agents`, `Plugins`, `Hooks`, and `Config` (with raw-text fallback), plus inline-confirmed **MCP server & Plugin enable/disable** toggles with credential redaction;
  - Click the sidebar version badge (or run `/update`) to manually check WebUI Git updates and official `google-antigravity/antigravity-cli` GitHub Releases with collapsible Release Notes; opt-in `ENABLE_SELF_UPDATE=true` builds in an isolated `git worktree` with `--self-check` probing and rollback protection.
- **3-Tier Appearance Studio & Smooth Switch Transitions**: 5 built-in visual personas (`Classic`, `Paper`, `Terminal`, `OLED`, `Aura`) × 6 accents, device-local color mode (`System` / `Light` / `Dark`) + font size + content width, bubble/document-stream chat layouts, per-workspace accent colors tinted on sidebar workspace icons (auto-entering a fresh draft session on workspace switch), 6 local switch transition presets (`zoom`, `slide`, `curtain`, `ripple`, `fade`, `none`) with customizable duration (`150–2000ms`) unified across workspace, session, and draft switches (paired with zero-delay top progress bar, target-title switching pill, dimmed stage feedback, and reduced-motion / overlay protection), JSON Theme Pack import/export, and security-validated custom CSS with a 10-second auto-rollback preview safeguard and `?safe-theme=1` escape mode.
- **Large-Session Performance, Live Quota & Mobile PWA**: Adaptive viewport pagination, lazy tool-detail fetching, context-window meter (`tokens / 1M`), **Gemini & 3P 5H / 7D model quotas + reset countdown** (auto-refreshing periodically during long-running turns with active clients and settling cleanly on completion), AI Credits balance, light/dark PWA manifests with status-bar/safe-area adaptation, and resilient mobile reconnect recovery.

---

## Quick Start (Windows / macOS / Linux)

### Prerequisites

1. **Node.js `22.13+` / `24+`** (`^22.13.0 || >=24.0.0`)
2. Installed and authenticated **Antigravity CLI** (`agy --version` succeeds and `agy` is logged in; `agy >= 1.6.4` recommended for live multi-directory workspaces, older versions degrade gracefully)
3. At least one trusted directory configured under `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json` (falls back to the project root, or add directories via `EXTRA_WORKSPACES`)

### Install & Run

```bash
# 1. Clone the repository
git clone https://github.com/kjqg-cn/agy-webui.git
cd agy-webui

# 2. Install dependencies
npm install

# 3. (Optional) Copy environment template and customize
cp .env.example .env

# 4. Build client & server
npm run build

# 5. Start the server
npm start          # Binds to 127.0.0.1:3080 by default (safest for local or tunnel access)
# Or bind to LAN / Tailscale for phone & tablet access:
npm run start:lan  # Equivalent to: node dist/server/server/index.js --host 0.0.0.0
```

When `AUTH_TOKEN` is unset on first start, AGY WebUI generates a high-entropy random token saved to `.agy-webui.token` (`0o600`) and prints it to the terminal.

---

## Recommended Remote Access

**Never** expose this service directly to the public Internet via raw router port forwarding. Use a private channel:

1. **Tailscale / ZeroTier (Recommended)**: Install Tailscale on your workstation and phone/tablet, bind to your Tailscale IP or run `npm run start:lan`, and open `http://<Tailscale-IP>:3080`.
2. **Cloudflare Tunnel**: Keep the default `127.0.0.1:3080` binding, publish via `cloudflared`, set `TRUST_PROXY=cloudflare` in `.env` (enables `CF-Connecting-IP` / `CF-IPCountry` audit logs and IPv4 + IPv6 `/64` rate limiting), and layer Cloudflare Access Email OTP or WAF rules. See [docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md) *(Chinese)*.
3. **Trusted Home LAN**: Connect both devices to the same Wi-Fi, run `npm run start:lan`, and visit the LAN IP printed on startup.

**Install as Mobile PWA**:
- **iOS Safari**: Share → **Add to Home Screen**
- **Android Chrome**: Menu → **Add to Home Screen / Install App**

---

## Configuration (`.env`)

Copy [`.env.example`](.env.example) to `.env` and adjust as needed:

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` or Tailscale IP for remote access) |
| `PORT` | `3080` | HTTP/WebSocket listen port |
| `AUTH_TOKEN` | Auto-generated | Login token; auto-generates to `.agy-webui.token` when empty (warns on weak tokens) |
| `ALLOWED_ORIGINS` | Empty | Comma-separated extra `Origin` allowlist for WebSocket upgrades and Cookie-authenticated HTTP write APIs behind a reverse proxy (same-host always allowed) |
| `TRUST_PROXY` | `loopback` | Proxy header policy (`off` / `loopback` / `cloudflare`); `loopback` trusts only rightmost `X-Forwarded-For` from loopback; set `cloudflare` for Cloudflare Tunnel |
| `AUTH_GLOBAL_MAX_FAILURES` | `60` | Global auth failure cap across all IPs (min `15`, protects against distributed brute-force without affecting logged-in cookies) |
| `AUTH_GLOBAL_WINDOW_SEC` | `60` | Global auth rate-limit window in seconds (min `10`) |
| `SESSION_SIZE_WAIT_MS` | `500` | Max wait budget (ms, `0`–`8000`) for conversation disk-size enrichment on `GET /api/sessions` (`0` = non-blocking background refresh) |
| `SESSION_SIZE_REFRESH_WAIT_MS` | `2000` | Max wait budget (ms, `0`–`8000`) when manually refreshing sessions (`refresh=1`) |
| `AGY_BIN` | `agy.exe` / `agy` | Explicit path to `agy` binary if not on `PATH` |
| `AGY_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | Path to Antigravity CLI `settings.json` |
| `APPLY_CLI_PERMISSIONS` | `true` | Evaluates `settings.json` `permissions` (`deny > ask > allow`, fail-closed to manual popup); set `false` to prompt on every tool |
| `EXTRA_WORKSPACES` | Empty | Comma-separated extra workspace directories appended to `trustedWorkspaces` |
| `EXTRA_LOG_DIRS` | Empty | Comma-separated read-only log directories allowed for `.log`/`.txt` preview only (never exposed as workspaces) |
| `AGY_ACP_PROCESS_PER_SESSION` | `false` | Passes `--process-per-session` to `agy acp` when `true` |
| `QUOTA_CACHE_TTL_SEC` | `300` | 5H/7D quota cache TTL & long-turn refresh cadence in seconds (min `60`; refreshes on manual click, turn completion, and periodically while a turn is running with active clients, plus a post-turn final settle; zero polling when idle or unattended) |
| `UPDATE_CHECK_CACHE_TTL_SEC` | `1800` | Update check cache TTL in seconds (default 30 min, min `60`; manual "Re-check" bypasses cache) |
| `AGY_PROXY` | Auto-detect | Proxy URL for `agy` subprocesses & GitHub release checks (e.g. `http://127.0.0.1:7890`); auto-detects Windows WinINET system proxy when unset; set `direct` to bypass |
| `ENABLE_SELF_UPDATE` | `false` | Enables one-click WebUI self-update (`POST /api/updates/webui`); requires clean tracked Git tree, fast-forwardable upstream, and no active sessions |
| `SELF_UPDATE_RESTART_MODE` | `exit` | Post-update restart strategy (`exit` / `spawn`); `exit` exits with code `0` for **unconditional** supervisors (`pm2`, `systemd` `Restart=always`, Docker `--restart=always`, or daemon loop scripts—never `on-failure`); `spawn` launches a detached helper with 15s readiness probing and auto-rollback on boot failure |

---

## Development & Verification

```bash
npm run dev         # Backend dev server with hot reload (:3080)
npm run dev:client  # Frontend Vite dev server (:5173, proxies /api and /ws)
npm run lint        # ESLint across client, server, shared, and tests
npm run typecheck   # Full-stack TypeScript checks (client + server + tests)
npm test            # Run unit & HTTP/WS integration tests (node --test)
npm run build       # Build production bundles (dist/client + dist/server)
```

---

## Documentation & Security

- **Architecture & ACP Wire Reference**: [docs/ARCHITECTURE_FOR_AI.md](docs/ARCHITECTURE_FOR_AI.md)
- **Cloudflare Tunnel Setup *(Chinese)***: [docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md)
- **Security Policy**: [SECURITY.md](SECURITY.md)
- **License**: [MIT](LICENSE)
