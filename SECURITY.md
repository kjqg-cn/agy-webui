# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch (`0.3.x`).

## Security Design & Deployment Boundaries

AGY WebUI controls a local coding agent (`agy`) on your workstation and enforces the following defaults:

- **Loopback by default**: Listens on `127.0.0.1:3080` unless explicitly configured otherwise.
- **Mandatory authentication & CSRF protection**: Generates a high-entropy random token (`.agy-webui.token`, `0o600`) if `AUTH_TOKEN` is unset, signs per-device `v3` session cookies with a fresh per-startup 256-bit random HMAC key (so no cookie survives restarts even if logout disk writes fail), supports both single-device session revocation (`scope: 'current'`) and global epoch/key revocation (`scope: 'all'`) on logout, enforces per-IPv4 / IPv6 `/64` plus global authentication rate limiting, and validates trusted `Origin`/`Referer`/`Sec-Fetch-Site` on all Cookie-authenticated HTTP write routes (blocking same-site cross-origin CSRF while leaving `Authorization: Bearer` clients unaffected).
- **Workspace & command isolation**: Enforces live `trustedWorkspaces` validation across primary workspaces and multi-directory `additionalDirectories` (8-directory cap per session, automatic shrinkage on live trust revocation, `PUT /api/sessions/:id/directories` protected by Cookie CSRF validation, background stream/ACP request revocation, and WebSocket snapshot authorization), blocks sensitive/VCS (`.git`/`.hg`/`.svn`), internal transient (`.agy-update-*`/`.agy-build-*`), Windows drive-relative, and cross-workspace file reads, directory tree traversal/hidden targets/cyclic symlinks (`GET /api/workspaces/tree`), image/media previews (verifying upload magic headers, binding uploaded/replayed attachments to workspace & session with `private, no-store` on non-PDF uploads, opening streamed media atomically via `fsp.open`/`fstat`, and applying strict `DENY`/no-script CSP on inline images and `Content-Security-Policy: sandbox` on SVG/downloads), and Git diffs (fail-closed), evaluates `settings.json` `permissions` fail-closed across `primary ∪ additionalDirectories`, executes subprocesses with `shell: false`, validates user-confirmed MCP/Plugin toggles against live allowlists with Cookie CSRF checks, guards session metadata updates (`PATCH /api/sessions/:id/meta`) and permanent local CLI deletions (`DELETE /api/sessions/:id/permanent`, running `agy conversations clean` with `shell: false`) with live workspace trust, Cookie CSRF, strict ID validation, running/pending-approval blocks, and exact `confirmSessionId` matching, validates custom CSS after comment stripping & escape decoding (blocking `@import`, external/API `url()`, `image-set()`, and `</style>`, with `?safe-theme=1` recovery), renders Markdown without `rehype-raw`, and restricts update requests strictly to allowlisted GitHub HTTPS (`:443`) hosts.
- **Personal single-user scope**: Do **not** expose AGY WebUI directly to the public Internet via port forwarding or share one host/account across multiple users. Always place remote access behind Tailscale/ZeroTier or Cloudflare Tunnel + Access.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub Issues.

Instead, use GitHub's **Private Vulnerability Reporting** (**Security** tab → **Report a vulnerability**) on this repository and include reproduction steps, affected versions, and impact details.
