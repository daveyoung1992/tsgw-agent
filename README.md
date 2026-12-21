# Pi Agent Router

Pi extension for shared skills, role diagnostics, orchestration, and optional subagent model routing.

## Install

Use Node.js 22 or newer and a compatible Pi installation.

```sh
pi install npm:@youngwawapro/pi-agent-router@next
```

Restart Pi or run `/reload`. Use `/toolkit` for extension status and `/toolkit-skills` for skill discovery status.

## Configure

Pi's default user configuration directory is `~/.pi/agent/`.

- For a configured Notion adapter, use `/toolkit-mcp login <name>` to sign in, `test` to check discovery, `reconnect` to refresh tools and `logout` to clear local authorization. Paste redirects only into the dedicated dialog. These commands require the Node Pi MCP runtime (tested with Pi 1.10.0). Version 0.15.2 accepts up to 96 explicitly listed Notion tools. Writes require interactive approval by default. Since 0.15.3, setting `autoApproveWrites` to true on the Notion entry allows reviewed writes including edits, comments, moves and calendar invites without prompts, including unattended calls. Deletion, cancellation and version restoration still prompt. Set notion-create-pages and notion-update-page to direct for frequent edits.
- Set toolkit options in `pi-toolkit.json` in that directory. Start with `{"schemaVersion": 1}`.
- Configure optional routing in `agent-router.json` in the same directory. Choose models available in your Pi host and use `/agent-router` to check routing status.
- For optional Magpie telemetry, set `MAGPIE_BASE_URL` to your gateway's HTTPS base URL ending in `/v1`. Supply MAGPIE_GATEWAY_KEY through the service environment. Without a configured endpoint no gateway requests are made. Optional policy fields include preferences.longContext, preferences.vision and parallelToolProvider.

## Role templates

See `profiles/` for role templates. On Pi hosts that support subagents, choose templates to copy into the `agents/` directory under your Pi user configuration and review their tool access. Use `/toolkit-agents doctor` to inspect role discovery and permissions.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party attribution and [SOURCE.md](skills/toolkit-design-docs/SOURCE.md) for the design skill's provenance.
