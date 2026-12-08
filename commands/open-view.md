---
description: Start or reuse Open View Studio for this project, starting its dev server too, and show the Studio and app URLs (--stop stops both, --no-dev starts only the Studio, --dev-only only the dev server, --target picks a running one, --inspect <topic> queries read-only runtime state, --mcp runs stdio MCP)
argument-hint: "[--target http://127.0.0.1:3000] [--no-dev] [--dev-only] [--inspect status] [--mcp] [--stop]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/launch.mjs" $ARGUMENTS`

Tell the user the result above in a few short lines: the Studio URL as a link (it carries a local session token, so do not paste it anywhere else), the app through Open View (the proxy URL) as a link, and the dev server with its port, saying when Open View started it. If an AUTH_URL line or an OAuth hint is printed, pass it on in one line. If no dev server was found or started, say why from the output (for example the dev server's last log lines). Mention the database tracing variables only if the user asked about queries or transactions and Open View did not start the dev server.
