@AGENTS.md

# ArchClaude

This repo is two things: the code for an AI Dungeon Master (D&D 5e), and the table it plays at.

## Playing

Normally the game is played from the DM console (`pnpm play` → http://localhost:3300), which runs Claude headless with the same skills and MCP servers. Playing from this terminal is the fallback.

When the user wants to play, start, continue or run a D&D session (in any language, e.g. "arrancá la sesión", "continue"), load the `dm-orchestrator` skill before anything else and follow it. During combat, also load `combat-director`.

- The campaign is whatever the DM console or `pnpm play <dir>` last selected (`.archclaude/active-campaign`), default `examples/starter-campaign`. New campaigns go in `campaigns/<slug>/`. If the user switched campaigns after Claude Code started, the MCP servers are still on the old one: ask them to run `/mcp` and reconnect the archclaude servers.
- Players create new characters from their phones (the DM approves them in the console); don't hand-write a sheet for a player unless asked. Homebrew character options live in the campaign's `homebrew/character-options.json`.
- If the archclaude MCP tools are missing, the packages probably aren't built: run `pnpm build`.

## Developing

Monorepo (pnpm + turbo). `pnpm build`, `pnpm test`, `pnpm typecheck`. See README.md for the architecture.
