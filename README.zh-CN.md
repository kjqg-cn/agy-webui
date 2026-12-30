<div align="center">
  <img src="public/icon.svg" alt="AGY WebUI" width="64" height="64" />
  <h1>AGY WebUI</h1>
  <p><strong>基于官方 ACP 协议的 Google Antigravity CLI (<code>agy</code>) 自托管响应式远程控制台。</strong></p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%7C%2024%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.13+ / 24+" />
    <img src="https://img.shields.io/badge/Protocol-Official%20ACP-4f46e5?style=flat-square" alt="Official ACP Protocol" />
    <img src="https://img.shields.io/badge/License-MIT-0ea5e9?style=flat-square" alt="MIT License" />
  </p>
</div>

一个可自托管的远程 Web 控制台，基于 Google Antigravity CLI（`agy`）官方公开的 ACP 协议与命令行子命令，让你可以在手机、平板或其他电脑的浏览器中操控本机的 `agy`。

> **合规边界与使用约束**：根据现行 *Google Antigravity Additional Terms of Service*（`https://antigravity.google/terms`），官方已明确允许通过官方支持接口运行未修改的 Antigravity harness（包括通过 **ACP / Agent Client Protocol** 封装第三方 UI 及以 headless 模式调用 CLI）。本项目严格遵守官方条款：仅调用原版 **`agy acp`** 标准 stdio 接口与官方 CLI 命令（只读查询 `agy --version` / `agy models` / `agy conversations list` / `agy mcp list` / `agy agents` / `agy plugin list` / `agy changelog` / `agy -p "/<cmd>" --output-format json`，以及仅在用户手动二次/三次确认后触发的官方 `agy mcp enable/disable`、`agy plugin enable/disable`、`agy conversations clean` 与 `agy update`），绝不读取、解析或转发任何 OAuth 凭证，不修改/绕过官方运行时与权限审批，也不存在自定义模型代理循环。请务必将本项目限定为**本人单人私有远程操控本机环境**，严禁多用户共享、汇集（pooling）或转售个人订阅配额，严禁公开暴露未认证端口；如需官方托管方案或企业级 API 计费条款，可同时参考官方 `agy remote-control` 或 `GEMINI_API_KEY` / Vertex AI。

---

## 界面预览

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/desktop-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/desktop-light.png" />
    <img src="docs/assets/desktop-light.png" alt="AGY WebUI 桌面端界面（自动适配 GitHub 深/浅主题）" width="100%" />
  </picture>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/workspace-sidechat.png" alt="右侧统一工作区面板与只读侧聊（/btw）及会话分叉" width="100%" />
      <br />
      <sub><strong>右侧工作区面板与只读侧聊（<code>/btw</code>）&amp; 会话分叉（<code>/fork</code>）</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/media-preview.png" alt="多模态媒体与内置 PDF.js Canvas 预览灯箱" width="100%" />
      <br />
      <sub><strong>多模态媒体与内置 PDF.js Canvas 预览灯箱</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/file-drawer.png" alt="侧滑文件预览抽屉与逐行语法高亮" width="100%" />
      <br />
      <sub><strong>文件预览抽屉（语法高亮、<code>file://</code> 与相对链接）</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/git-diff.png" alt="工作区 Git 变更与单文件 Diff 审查" width="100%" />
      <br />
      <sub><strong>工作区 Git 变更与单文件 Diff 审查（<code>/diff</code>）</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/appearance-studio.png" alt="三层渐进式外观与主题工作台（视觉风格、工作区色标、切换动效与自定义 CSS）" width="100%" />
      <br />
      <sub><strong>外观与主题工作台（风格、色标、切换动效与自定义 CSS）</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/updates-modal.png" alt="信息与更新中心（MCP/插件管理与 GitHub Release Note）" width="100%" />
      <br />
      <sub><strong>信息与更新中心（MCP、插件与 GitHub 更新日志）</strong></sub>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/assets/mobile-sidebar.png" alt="移动端侧边栏抽屉（工作区、会话列表与配额监控）" width="240" />
      <br />
      <sub><strong>移动端侧边栏（工作区、会话与配额）</strong></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/assets/mobile-permission.png" alt="移动端 PWA 与实时权限审批" width="240" />
      <br />
      <sub><strong>移动端 PWA 与实时权限审批</strong></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/assets/mobile-workspace.png" alt="移动端全屏工作区面板与文件树" width="240" />
      <br />
      <sub><strong>移动端全屏工作区面板与文件树</strong></sub>
    </td>
  </tr>
</table>

---

## 系统拓扑

```mermaid
flowchart LR
  Client["浏览器 / 手机 PWA\n(React + Vite + Tailwind)"]
  Server["AGY WebUI 服务端\n(Express + WebSocket\n鉴权 / 工作区沙箱)"]
  Acp["官方 agy acp\n(stdio JSON-RPC)"]
  Cli["官方 agy CLI\n(只读查询 &\n手动确认 agy update)"]
  Gh["GitHub Releases\n(仅手动检查)"]

  Client <-->|"HTTPS / WSS\n(Cookie 或 Bearer)"| Server
  Server <-->|"ACP stdio\n(shell: false)"| Acp
  Server -->|"白名单 execFile"| Cli
  Server -.->|"可选手动更新检查\n(仅 HTTPS :443 白名单)"| Gh
```

---

## 核心特性

- **工作空间白名单、多目录工作区与本机 CLI 完全互通**：自动读取 `~/.gemini/antigravity-cli/settings.json` 中的 `trustedWorkspaces`，强制阻止越权访问白名单以外的目录、Git 与文件/图片；原生支持多目录工作区（ACP `additionalDirectories`，草稿页勾选、空闲会话通过 `PUT /api/sessions/:id/directories` / `/add-dir` 热增删、跨重启持久化、多目录权限沙箱、`@` 跨目录文件检索与右侧面板文件树/Git 目录切换）；可新建会话或续聊本机历史会话，回到终端用 `agy -c` / `agy -r <id>` / `/resume` 无缝衔接完整对话与改动。
- **实时流式、上下文压缩横幅与权限审批**：流式展示思考过程（可折叠）、按需懒加载的 28 种语言代码语法高亮（亮暗双主题同步）、Mermaid 图表渲染（`strict` 安全模式 + 图表/源码切换 + 全屏缩放）、工具调用与每轮折叠式变更文件汇总条（跨中途自动压缩自动去重合并并仅在最终回复底部显示一次）、居中低噪的 `/compact` 与自动压缩分割线（摘要步数、压缩前/后与摘要 token、耗时、重启回放精准按触发点拆段对齐，以及压缩后清晰标识待刷新的顶栏 `CTX 已压缩` 状态提示），附带消息时间与实时/定稿耗时明细；侧边栏实时呈现并发会话「运行中」与「后台已完成未读」标记；触发 `ask` 规则时实时弹出 **Allow / Reject** 审批卡片，支持 4 档提示音量、试听与桌面通知。
- **完整指令、快捷短语与三态输入框**：
  - `/` 自动补全 ACP 原生指令（`/plan`、`/compact`、`/goal`、`/boost`、`/swarm` 及 Skills 等）与 WebUI 桥接指令（`/new`、`/clear`、`/resume`、`/fork`、`/btw`、`/add-dir`、`/files`、`/diff`、`/outline`、`/search`、`/context`、`/theme`、`/copy`、`/model`、`/effort`、`/usage`、`/credits`、`/mcp`、`/config`、`/permissions`、`/skills`、`/agents`、`/plugin`、`/hooks`、`/changelog`、`/update`、`/help`，以及纯 `/plan` 往返切换 Plan 模式；完整输入指令名按 `Enter` 可直接执行）；
  - `⚡` 贴按钮弹层整合横向常用 `/` 指令条与跨端同步快捷短语（支持弹窗增删改排序/JSON 导入导出、有草稿或附件时直发自动降级为插入）；
  - 统一三态滞回输入框（单行胶囊 → 双行全宽卡片 + 底栏 `⤢` 放大/还原）、当前会话 `↑`/`↓` 历史回显、运行中插话纠偏（Steering）、一键中断（Cancel），以及图片、音频、视频、PDF 与文件多模态附件上传（原生 ACP 视觉/音频/PDF/视频直传与降级、`embeddedContext` 文本注入、临时隔离目录防污染 Git、历史多模态附件还原、HTTP `Range` 流式播放、内置 PDF.js Canvas 渲染器含移动端按需加载同意卡与 `ETag`/`304` 校验缓存，以及支持滚轮/拖拽/双指捏合/双击缩放与关闭返回闪烁定位的图片灯箱）。
- **会话分叉（`/fork`）、侧边栏会话管理、右侧统一工作区面板与侧聊（`/btw`）**：
  - 原生对接 ACP `session/fork`，支持通过顶栏按钮、`/fork [追问]`、侧边栏 `...` 菜单或任意已完成助手回合底部的「**从此分叉**」（即使后续回合仍在运行中亦可直接从过往已完成回合分叉）创建保留上下文的平行会话，不污染原会话也不回滚本地磁盘文件；
  - 侧边栏会话项支持桌面端悬停浮现（移动端低对比常显）的 `...` 管理菜单与右侧快捷置顶入口：跨设备同步**置顶**、**重命名**（支持清空一键恢复原 CLI 标题）、**分叉会话**、**复制 Session ID**、**归档**（配合侧栏顶部紧凑「归档 N」视图切换）及**三重确认永久删除**（不可逆警示 + 手动输入完整 Session ID 强核验 + 拦截运行中/待审批会话，调用官方 `agy conversations clean` 同步删除本地 CLI 会话）；同时支持**桌面端左右双栏自由拖拽调宽**（含双击复位、保底中间聊天宽度、右栏右上角动态切换「加宽 / 恢复标准宽度」与拖窄过阈值自动收起）及左侧 **`56px` 迷你图标条收起态**（鼠标移入左栏切换 Logo/展开图标与 `↔` 光标、点空白一键展开，点图标直接弹出工作空间与最近会话快捷小窗）；
  - 统一整合「**文件**（只读工作区文件树，支持按需懒加载、全工作区防抖搜索、Git 变更角标、行内 Diff 跳转、图片与音视频/PDF 媒体直开灯箱及 HTTP `Range` 流式预览、以及目录软链环路与敏感文件过滤）」、「**目录/搜索**（全会话提问目录与跨分页字面搜索，支持按需居中窗口跳转、双向翻页与一键回到最新）」、「**Git**（工作区状态与单文件 Diff 审查）」与「**侧聊（`/btw`）**（默认以只读 `Plan` 模式继承主会话上下文顺手追问，主会话运行中自动按上一已完成回合并发执行且互不干扰，未转正侧聊默认隐藏于侧栏与草稿页并通过紧凑开关及动态小圆点按需展开，有价值时支持一键「转为主会话」）」四大页签，桌面端并排停靠零遮挡（大屏加宽模式按富余空白自适应放宽至最高 `860px` 且不挤压满宽聊天列，记忆上次页签），移动端自动切换为全屏抽屉；
  - `@` 快速检索工作区文件并插入引用；从文件树、对话 `file://` 或 Markdown 相对链接打开独立覆盖层文件预览抽屉（不打断目录树与 Git 视图状态），支持多级返回/前进（`Alt+←`/`Alt+→`）、相对路径复制、逐行语法高亮、零 `rehype-raw` 的白名单安全 HTML / 离线徽章 / 跟随明暗主题 `<picture>` 与受控工作区图片/媒体灯箱预览、以及返回闪烁定位。
- **结构化信息中心、MCP/插件控制与更新中心**：
  - `Permissions`、`Skills`、`Agents`、`Plugins`、`Hooks`、`Config` 支持可搜索结构化卡片与原文回退视图，内置行内二次确认的 **MCP 服务器与插件启停开关**（敏感凭据自动脱敏）；
  - 点击侧边栏版本号（或 `/update`）手动检查 WebUI 远端提交与官方 Antigravity CLI GitHub Releases；确认后执行更新（CLI 更新排空进程后再替换；可选开启 `ENABLE_SELF_UPDATE=true` 在隔离 `git worktree` 中构建并通过 `--self-check` 与失败回滚保障）。
- **三层渐进式外观工作台与切换动效引擎**：内置 5 套视觉风格（经典现代 / 暖纸阅读 / 极客终端 / OLED 极黑 / 柔光玻璃）× 6 种强调色、本机明暗模式（跟随系统 / 浅色 / 深色）与字号/宽屏、气泡/文档流布局、工作区专属强调色（直接着色侧栏工作区图标，切换工作区自动进入新草稿态）、6 套本机工作区/会话切换动效预设与自定义时长（`150–2000ms`，统一覆盖跨工作区/同工作区切会话与新建会话，配合零延迟顶部强调色进度条、目标标题浮层提示、旧内容微淡化与侧栏/卡片切换态标识，遵循减弱动态与弹层互斥保护）、主题包 JSON 导入导出，以及经解码安全校验的自定义 CSS（支持 10 秒未确认自动回滚与 `?safe-theme=1` 逃生模式）。
- **大会话性能、实时额度与移动端 PWA**：首屏自适应分页与工具详情懒加载，实时展示 `agy` 版本、上下文进度条（`tokens / 1M`）、**Gemini & 3P 模型 5H / 7D 额度与倒计时**（长任务运行中自动定期刷新并在结束后收口）、AI Credits 余额、明暗双 PWA Manifest 与状态栏/全面屏安全区适配，以及手机 PWA 切后台/断网自动恢复。

---

## 快速开始（Windows / macOS / Linux）

### 环境要求

1. **Node.js `22.13+` / `24+`**（`^22.13.0 || >=24.0.0`）；
2. 已安装并登录 **Antigravity CLI**（终端运行 `agy --version` 正常，且已通过 `agy` 完成账号登录；多目录工作区热更新推荐 `agy >= 1.6.4`，旧版自动降级隐藏）；
3. 已在 `~/.gemini/antigravity-cli/settings.json` 的 `trustedWorkspaces` 中配置至少一个工作目录（未配置时默认回退到项目根目录，也可通过 `EXTRA_WORKSPACES` 追加）。

### 安装与启动

```bash
# 1. 克隆仓库
git clone https://github.com/kjqg-cn/agy-webui.git
cd agy-webui

# 2. 安装依赖
npm install

# 3. （可选）复制环境变量模板并按需修改
cp .env.example .env

# 4. 构建前后端
npm run build

# 5. 启动服务
npm start          # 默认仅监听 127.0.0.1:3080（最安全，适合本地或隧道转发）
# 或监听局域网 / Tailscale 网卡，供手机/平板访问：
npm run start:lan  # 等价于 node dist/server/server/index.js --host 0.0.0.0
```

首次启动时，若未设置 `AUTH_TOKEN`，程序会自动生成高强度随机口令并保存至项目根目录的 `.agy-webui.token`（同时打印在启动终端中），打开浏览器输入口令即可登录。

---

## 推荐远程访问方式（安全实践）

**强烈不建议**将本服务通过端口映射直接暴露在公网。推荐以下任意一种私有通道：

1. **Tailscale / ZeroTier（最推荐）**：宿主机和手机/平板安装 Tailscale 登录同一账号，启动时指定 Tailscale IP 或 `npm run start:lan`，手机直接访问 `http://<Tailscale-IP>:3080`。
2. **Cloudflare Tunnel**：宿主机保持默认 `127.0.0.1:3080`，通过 `cloudflared` 发布到私有域名（在 `.env` 配置 `TRUST_PROXY=cloudflare` 即可启用 `CF-Connecting-IP` 与 `CF-IPCountry` 日志，按 IPv4 / IPv6 `/64` 独立限流，推荐优先叠加 Cloudflare Access 邮箱 OTP 或免费 WAF + Rate Limiting 规则）。完整配置步骤参见 [docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md)。
3. **局域网直连**：手机和电脑连同一 Wi-Fi，运行 `npm run start:lan`，访问启动日志打印的局域网 IP 地址。

**手机端 PWA 安装**：
- iOS Safari：分享按钮 →「添加到主屏幕」
- Android Chrome：菜单 →「添加到主屏幕 / 安装应用」

---

## 配置项（`.env`）

复制 [`.env.example`](.env.example) 为 `.env` 按需修改：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；远程访问设为 `0.0.0.0` 或你的 Tailscale IP |
| `PORT` | `3080` | 监听端口 |
| `AUTH_TOKEN` | 自动生成 | 登录口令；留空自动生成高熵口令并保存到 `.agy-webui.token`（弱口令会打印安全警告） |
| `ALLOWED_ORIGINS` | 空 | 反向代理场景下额外允许的 `Origin` 白名单（逗号分隔，同时作用于 WebSocket 握手与 Cookie 认证的 HTTP 写接口）；同 Host 默认放行 |
| `TRUST_PROXY` | `loopback` | 反代请求头信任模式（`off` / `loopback` / `cloudflare`）；`loopback` 仅认本机回环代理追加的最右端 `X-Forwarded-For`，Cloudflare Tunnel 请显式设为 `cloudflare` 以信任 `CF-Connecting-IP` / `CF-IPCountry` |
| `AUTH_GLOBAL_MAX_FAILURES` | `60` | 全站认证失败全局限流阈值（最小 `15`，防止多 IP 分布式爆破，不影响已登录 Cookie 会话） |
| `AUTH_GLOBAL_WINDOW_SEC` | `60` | 全站认证失败限流时间窗口（秒，最小 `10`） |
| `SESSION_SIZE_WAIT_MS` | `500` | `GET /api/sessions` 冷启动时等待会话磁盘体积查询的最大预算（毫秒，`0`–`8000`；`0` 表示纯非阻塞后台刷新） |
| `SESSION_SIZE_REFRESH_WAIT_MS` | `2000` | 手动刷新历史会话（`refresh=1`）时等待体积查询的最大预算（毫秒，`0`–`8000`） |
| `AGY_BIN` | `agy.exe` / `agy` | 若 `agy` 不在 `PATH` 中，可填绝对路径 |
| `AGY_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | Antigravity CLI 配置文件路径 |
| `APPLY_CLI_PERMISSIONS` | `true` | 是否按 `settings.json` 的 `permissions`（`deny > ask > allow`，异常默认回退人工弹窗）评估 ACP 权限请求；设为 `false` 则全部人工弹窗 |
| `EXTRA_WORKSPACES` | 空 | 额外允许的工作目录（逗号分隔），追加到 `trustedWorkspaces` |
| `EXTRA_LOG_DIRS` | 空 | 额外允许只读预览的日志目录（逗号分隔，仅放行 `.log`/`.txt`，不会作为工作空间加载） |
| `AGY_ACP_PROCESS_PER_SESSION` | `false` | 设为 `true` 时传 `--process-per-session` 给 `agy acp` |
| `QUOTA_CACHE_TTL_SEC` | `300` | 5H/7D 额度缓存 TTL 与长任务定时刷新周期（秒，默认 300s / 最小 60s；支持手动刷新、回合结束收口刷新，以及存在在线客户端且任务运行中的周期刷新；空闲或无人观看时不轮询） |
| `UPDATE_CHECK_CACHE_TTL_SEC` | `1800` | 版本更新检查缓存 TTL（秒，默认 1800s 即 30 分钟 / 最小 60s；点击「重新检查」可强制跳过缓存） |
| `AGY_PROXY` | 自动检测 | 为 `agy` 子进程及更新检查指定代理（如 `http://127.0.0.1:7890`）；Windows 未设置 `HTTP_PROXY`/`HTTPS_PROXY` 时会自动读取系统代理，设为 `direct` 可强制直连 |
| `ENABLE_SELF_UPDATE` | `false` | 是否启用网页端一键自更新 WebUI（`POST /api/updates/webui`）；要求项目 Git 已追踪工作区干净、可 `--ff-only` 快进且当前无运行中会话 |
| `SELF_UPDATE_RESTART_MODE` | `exit` | WebUI 自更新完成后的重启策略（`exit` / `spawn`）；`exit` 以退出码 `0` 退出，要求外部守护进程使用**无条件重启**策略（如循环守护脚本 / `pm2` / `systemd` `Restart=always` / Docker `--restart=always`，切勿用 `on-failure`）；`spawn` 由分离辅助进程等待旧进程退出后拉起，并在 15s 未就绪时自动回滚恢复旧版 |

---

## 开发与验证命令

```bash
npm run dev         # 启动后端热重载（:3080）
npm run dev:client  # 另开终端启动前端 Vite 开发服（:5173，自动代理 /api 和 /ws）
npm run lint        # ESLint 静态检查
npm run typecheck   # 全栈 TypeScript 类型检查（含测试）
npm test            # 运行单元测试
npm run build       # 构建生产包（dist/client + dist/server）
```

---

## 架构与安全文档

- **系统架构与 ACP 线协议规范**：[docs/ARCHITECTURE_FOR_AI.md](docs/ARCHITECTURE_FOR_AI.md)
- **Cloudflare Tunnel 部署指南**：[docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md)
- **安全策略**：[SECURITY.md](SECURITY.md)
- **开源协议**：[MIT](LICENSE)
