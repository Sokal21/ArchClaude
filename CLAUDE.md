@AGENTS.md

# ArchClaude

This repo is two things: the code for an AI Dungeon Master (D&D 5e), and the table it plays at.

## Playing

When the user wants to play, start, continue or run a D&D session (in any language, e.g. "arrancá la sesión", "continue"), load the `dm-orchestrator` skill before anything else and follow it. During combat, also load `combat-director`.

- The campaign is whatever `pnpm play <dir>` last selected (`.archclaude/active-campaign`), default `examples/starter-campaign`. If the user switched campaigns after Claude Code started, the MCP servers are still on the old one: ask them to run `/mcp` and reconnect the archclaude servers.
- If the archclaude MCP tools are missing, the packages probably aren't built: run `pnpm build`.

## Developing

Monorepo (pnpm + turbo). `pnpm build`, `pnpm test`, `pnpm typecheck`. See README.md for the architecture.
