---
description: Start or reuse Open View Studio for this project and show its URL (--stop stops it, --target picks the dev server)
argument-hint: "[--target http://127.0.0.1:3000] [--stop]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/launch.mjs" $ARGUMENTS`

Tell the user the result above in one or two lines: the Studio URL as a link (it carries a local session token, so do not paste it anywhere else) and the dev server it is attached to. If no dev server was detected, say to start it and run `/open-view` again, or pass `--target`. Mention the database tracing variables only if the user asked about queries or transactions.
