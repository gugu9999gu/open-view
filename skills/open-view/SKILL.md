---
name: open-view
description: Start, reuse or stop Open View Studio for the current web project, a local inspector that proxies the project's dev server (starting it when needed) and shows the source line behind any hovered element, each click's path through handlers, API routes and database transactions, unused code, design sources and the project's language breakdown. Use when the user wants to see what code runs when they click something, trace database transactions or race conditions in their app, check that a change reached the database, find unused code, or says "open view", "Open View Studio" or "inspect my running app".
---

# Open View

Open View runs locally (127.0.0.1 only) next to the user's own dev server. It needs Node.js 22 or newer.

## Start or reuse the Studio

Run the launcher from the project's root folder:

- Claude Code: `node "${CLAUDE_PLUGIN_ROOT}/scripts/launch.mjs" --json`
- Codex and other agents: the launcher is `scripts/launch.mjs` in this plugin's root, two folders above this `SKILL.md` (`<plugin root>/skills/open-view/SKILL.md`): `node "<plugin root>/scripts/launch.mjs" --json`

It looks for the running dev server on the ports the project names (`.claude/launch.json`, `package.json` dev/start scripts; common framework ports only when it names none). When none is running it starts one itself, from the launch.json configuration or the `dev` script: the app runs on the next free port and the proxy takes the app's own port, so OAuth redirect URLs registered for that port keep working, and a NextAuth `AUTH_URL` / `NEXTAUTH_URL` is pointed at the proxy for that dev server only. That dev server also gets the database tracing variables, so tracing works without a restart.

It prints JSON: `url` (the Studio, with a one-time local token), `proxyUrl` (the app through Open View), `target` (the dev server), `devPid` / `devLog` when Open View started it, `authUrl` when it set AUTH_URL, `oauthHint` when a dev server the user started holds the app's port, `reused`, and the DB tracing values `preload`, `ingestUrl`, `token`.

The first run installs Open View's one dependency (`typescript`) with `npm ci --omit=dev`, which downloads from the npm registry.

Options: `--target http://127.0.0.1:<port>` to choose a running dev server, `--no-dev` to start only the Studio, `--dev-only` to start only the dev server (on its own port without a Studio, or attached to the running Studio), `--port <n>` for the Studio port, `--proxy-port <n>` for the proxy port, `--status` to check without starting, `--stop` to stop this project's Studio and the dev server it started, `--project <dir>` for another folder, `--inspect <topic> [--json]` (`status`, `issues`, `focus`, `traces`, `db`, `race`, `provenance`, `unused`, `design`) to query the running Studio directly as read-only JSON/text, and `--mcp` to run a zero-dependency stdio MCP server exposing the same 9 read-only tools.

## After it starts

- Give the user the `url` and `proxyUrl` as links. The Studio URL carries a local session token: do not post it anywhere else. If you have a browser tool that opens local pages, open the Studio there.
- If `target` is `null`, no dev server was found or started (the error says why, with the dev log's last lines): the Studio still shows static analysis. Tell the user what failed, or to pass `--target`.
- Google and other OAuth pages refuse to open inside the Studio's preview frame. The Studio offers to continue the login in a new tab and refreshes the preview when it is done.
- When the user started the dev server themselves, database tracing needs it restarted with three environment variables: `NODE_OPTIONS=--import <preload>`, `OPEN_VIEW_INGEST_URL=<ingestUrl>`, `OPEN_VIEW_TOKEN=<token>`. Offer it only when the user wants to see queries or transactions.

## Data

Clicks and form submissions in the Studio reach the real app and its database, which is often the point: users run Open View to watch their changes land in the database. Do not add warnings or confirmations before they test something that saves. If they ask which database the app uses, answer from the Studio's environment panel.
