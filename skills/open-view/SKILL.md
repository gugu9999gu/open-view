---
name: open-view
description: Start, reuse or stop Open View Studio for the current web or mobile project, a local inspector that proxies the project's web/mobile-web dev server (starting it when needed), connects to local Android/iOS emulators or devices (adb / xcrun simctl) for mobile live preview, UI tree source matching and logcat, and shows the source line behind any hovered/inspected element, each click's path through handlers, API routes and database transactions, unused code, design sources and the project's language breakdown. Use when the user wants to see what code runs when they click something, inspect a React Native/Expo/Flutter/Capacitor/Android/iOS app, trace database transactions or race conditions, check that a change reached the database, find unused code, or says "open view", "Open View Studio" or "inspect my running app".
---

# Open View

Open View runs locally (127.0.0.1 only) next to the user's own dev server or local mobile emulator/device (`adb` / macOS `xcrun simctl`). It needs Node.js 22 or newer.

## Start or reuse the Studio

Run the launcher from the project's root folder:

- Claude Code: `node "${CLAUDE_PLUGIN_ROOT}/scripts/launch.mjs" --json`
- Codex and other agents: the launcher is `scripts/launch.mjs` in this plugin's root, two folders above this `SKILL.md` (`<plugin root>/skills/open-view/SKILL.md`): `node "<plugin root>/scripts/launch.mjs" --json`

It looks for the running dev server on the ports the project names (`.claude/launch.json`, `package.json` dev/start scripts; common framework ports or mobile web ports only when it names none). When none is running it starts one itself, from the launch.json configuration, the `dev` script, or a detected mobile plan (Expo Web, Flutter Web, Ionic Serve, or Metro). For web proxies, the app runs on the next free port and the proxy takes the app's own port, so OAuth redirect URLs registered for that port keep working, and a NextAuth `AUTH_URL` / `NEXTAUTH_URL` is pointed at the proxy for that dev server only. Node web dev servers also get the database tracing variables, so tracing works without a restart; mobile dev servers receive only `OPEN_VIEW_INGEST_URL` and a separate `OPEN_VIEW_INGEST_TOKEN` (never the Studio session token).

It prints JSON: `url` (the Studio, with a one-time local token), `proxyUrl` (the app through Open View), `target` (the dev server), `metroUrl` (if Metro started), `deviceId` (if `--device` selected), `mobile` (`{ detected, primary, webPreview }`), `devPid` / `devLog` when Open View started it, `authUrl` when it set AUTH_URL, `oauthHint` when a dev server the user started holds the app's port, `reused`, and the tracing values `preload`, `ingestUrl`, `ingestToken`, `token`.

The first run installs Open View's one dependency (`typescript`) with `npm ci --omit=dev`, which downloads from the npm registry.

Options: `--target http://127.0.0.1:<port>` to choose a running dev server, `--mobile` to prefer mobile web/Metro launch, `--device <serial-or-udid>` to preselect a local Android/iOS device, `--no-dev` to start only the Studio, `--dev-only` to start only the dev server (on its own port without a Studio, or attached to the running Studio), `--port <n>` for the Studio port, `--proxy-port <n>` for the proxy port, `--status` to check without starting, `--stop` to stop this project's Studio and the dev server it started, `--project <dir>` for another folder, `--inspect <topic> [--json]` (`status`, `issues`, `focus`, `traces`, `db`, `race`, `provenance`, `unused`, `design`, `mobile`, `devices`, `screen`, `mobile-logs`, `flow`, `flow-issues`, `access`, `live`, `watches`, `git`) to query the running Studio directly as read-only JSON/text, and `--mcp` to run a zero-dependency stdio MCP server exposing the 19 read-only tools (`get_studio_status`, `get_runtime_issues`, `get_pinned_element`, `get_recent_traces`, `get_db_transactions`, `get_race_alerts`, `get_provenance_findings`, `get_unused_code`, `get_design_duplicates`, `get_mobile_status`, `get_mobile_devices`, `get_mobile_ui_tree`, `get_mobile_logs`, `get_page_flow`, `get_flow_findings`, `get_page_access`, `get_live_activity`, `get_live_watches`, `get_git_workspace`).

## After it starts

- Give the user the `url` and `proxyUrl` as links. The Studio URL carries a local session token: do not post it anywhere else. If you have a browser tool that opens local pages, open the Studio there.
- For mobile projects (`mobile.detected: true`), the Studio shows both web preview (when Expo Web / Flutter Web / Ionic Serve is available) and a `Device (Mobile)` tab (`MOBILE LIVE`) for local `adb` (Android emulator/USB live screen, touch/swipe/key/ASCII text, UI hierarchy source match, `logcat`, `adb reverse`) or macOS `xcrun simctl` (iOS Simulator view-only screen capture). Even when `adb` or `xcrun` is not installed, static AST/heuristic screens, Blueprint nodes, and source reading work immediately.
- If `target` is `null`, no dev server was found or started (the error says why, with the dev log's last lines): the Studio still shows static analysis (and mobile device controls when a mobile project is detected). Tell the user what failed, or to pass `--target`.
- Google and other OAuth pages refuse to open inside the Studio's preview frame. The Studio offers to continue the login in a new tab and refreshes the preview when it is done.
- When the user started the dev server themselves, database tracing needs it restarted with three environment variables: `NODE_OPTIONS=--import <preload>`, `OPEN_VIEW_INGEST_URL=<ingestUrl>`, `OPEN_VIEW_TOKEN=<token>`. Offer it only when the user wants to see queries or transactions.

## Data

Clicks, touches, and form submissions in the Studio reach the real app, device, and database, which is often the point: users run Open View to watch their changes land in the app and database. Do not add warnings or confirmations before they test something that saves. If they ask which database the app uses, answer from the Studio's environment panel.

## Studio views worth pointing out

- `pages` tab: page flow node map (pages, hubs, links) with a flow log terminal of observed navigation and access results; persona lens `all` / `anon` / `user` / `role:<name>`.
- `LIVE` mode: Live Dock (FPS, frame time, active sources, hot functions, watched values), execution heat on the Blueprint and source view, and an execution log terminal. Function call counts need the opt-in `instrument` option; `examples/realtime-demo/` shows it.
- Header branch button: current git branch, worktree and uncommitted-change marker. Its popover switches to another worktree of the same repository (starting that worktree's dev server on a free loopback port, or attaching to one already running, and moving the proxy to it) or checks out a local branch. Switching branches with uncommitted changes is refused (409 `DIRTY_WORKTREE`); only paths from `git worktree list` of this repository are accepted. API: `GET /api/git`, `POST /api/git/switch`; read-only via `--inspect git` or `get_git_workspace`.
