---
name: open-view
description: Start, reuse or stop Open View Studio for the current web project, a local inspector that proxies the running dev server and shows the source line behind any hovered element, each click's path through handlers, API routes and database transactions, unused code and the project's language breakdown. Use when the user wants to see what code runs when they click something, trace database transactions or race conditions in their app, find unused code, or says "open view", "Open View Studio" or "inspect my running app".
---

# Open View

Open View runs locally (127.0.0.1 only) next to the user's own dev server. It needs Node.js 22 or newer.

## Start or reuse the Studio

Run the launcher from the project's root folder:

- Claude Code: `node "${CLAUDE_PLUGIN_ROOT}/scripts/launch.mjs" --json`
- Codex and other agents: the launcher is `scripts/launch.mjs` in this plugin's root, two folders above this `SKILL.md` (`<plugin root>/skills/open-view/SKILL.md`): `node "<plugin root>/scripts/launch.mjs" --json`

It finds the dev server port (`.claude/launch.json`, `package.json` scripts, then common framework ports that are actually open), starts the Studio in the background, and prints JSON: `url` (the Studio, with a one-time local token), `target` (the dev server it proxies, or `null`), `proxyUrl`, `reused` (true when a Studio for this project was already running), and the DB tracing values `preload`, `ingestUrl`, `token`.

The first run installs Open View's one dependency (`typescript`) with `npm ci --omit=dev`, which downloads from the npm registry.

Options: `--target http://127.0.0.1:<port>` to choose the dev server, `--port <n>` for the Studio port, `--status` to check without starting, `--stop` to stop this project's Studio, `--project <dir>` for another folder.

## After it starts

- Give the user the `url` as a link. It carries a local session token: do not post it anywhere else. If you have a browser tool that opens local pages, open it there.
- If `target` is `null`, no dev server was found: the Studio still shows static analysis (unused code, languages, the code graph). Tell the user to start their dev server and run the launcher again, or pass `--target`.
- Database tracing is optional and needs the dev server restarted with three environment variables: `NODE_OPTIONS=--import <preload>`, `OPEN_VIEW_INGEST_URL=<ingestUrl>`, `OPEN_VIEW_TOKEN=<token>`. Offer it only when the user wants to see queries or transactions. Restarting Open View changes the token, so the dev server must be restarted with the new one.

## Safety

Clicks and form submissions in the Studio reach the real app. If the dev server's environment points at a production database, every write the user makes in the Studio changes production data: say so before they test anything that saves.
