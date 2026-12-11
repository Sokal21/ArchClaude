# ArchClaude — Implementation Status

> Where the project stands. Use this to resume work in a new session.
> Open work lives in beads: `bd ready`, `bd list --status=open`.

## Done

- **Core (v1, Phases 0–5):** monorepo, SQLite DAL, markdown indexer, Campaign State MCP, Bestiary MCP, Map MCP, TV display, Player UI, starter campaign "The Hollow Wood".
- **v2 Phases 1–4:** MCP wiring, campaign init/reindex/check CLI, death saves / rests / concentration, integration tests, Player UI action queue, Metabase dashboard (`docs/metabase-setup.md`).
- **Combat resolver** (`packages/combat-resolver`, :3500): the Player UI resolves attacks, damage, saves, checks and spells over HTTP. Every roll it applies is queued as `resolved_<type>` so Claude narrates it without applying it twice.
- **Audit fixes (Dec 2026):**
  - PC sheets: ability scores, saves, skills/expertise, senses, resistances and spell slots are parsed from `characters/*.md`; reindexing keeps live HP and spent slots.
  - Claude Code loads the skills from `.claude/skills/`; `CLAUDE.md` routes play requests to `dm-orchestrator`.
  - Portable `.mcp.json`; every service picks the campaign the same way (`--campaign` → env → `.archclaude/active-campaign` written by `pnpm play <dir>` → starter campaign).
  - Atomic migrations (`BEGIN IMMEDIATE`).
  - Event hub (`packages/hub`, :3100) started by `pnpm play`; publishers authenticate with a local token, browsers only receive. Resolver results now reach the TV and Player UI.
  - Table PIN on every write to the resolver.
  - 5e rules: invisible, prone by range, auto-crits, adv/dis with two d20s, restrained/poisoned/frightened, exhaustion; shared damage rules (temp HP, unconscious, massive damage, death save failures, concentration DC); monster resistances.
  - Event log covers every state-changing tool.
  - `list_maps` / `load_map`; `/api/spell`; tolerant `recall_memory`.
  - eslint + GitHub Actions CI.
  - Player UI over HTTPS (:3443, self-signed cert made by `pnpm play`) so phones can use voice input; UIs reach the resolver and hub through same-origin `/api` and `/ws` proxies.

- **Web DM console** (`packages/dm-server`, :3300): one long-lived headless Claude Code process (`claude -p`, stream-json, the user's login, project skills + MCP, `dontAsk` permissions limited to the archclaude tools and the campaign folder). Player actions trigger turns automatically (debounced); the DM chats, pauses Auto or stops a turn from the browser; TV/phones show when the DM is thinking. Battle maps autosave.
- **Combat engine** (code resolves, Claude decides): monster attacks and area effects rolled by the engine, stored stat blocks, hit dice and class resources, 5e 2014 rules.

## Pending

See beads. The main ones:

- **Real playtest session** end to end (no full session with combat has been played yet).
- **Voice package** (`packages/voice`) is a stub: `stt_bridge.py` doesn't exist and nothing starts it. Browser speech recognition in the Player UI is the working voice path.
- **Per-player identity:** the table PIN keeps outsiders out, but any player can pick any PC.

## Architecture

```
archclaude/
├── packages/
│   ├── shared/           Types, events, campaign layout, campaign-dir resolver
│   ├── state/            SQLite DAL, migrations, indexer, rules calculator
│   ├── state-mcp/        Campaign State MCP (~75 tools) — Claude's main interface
│   ├── bestiary/         Bestiary MCP (Open5e SRD cache + homebrew)
│   ├── map/              Map MCP (spatial engine); publishes to the hub
│   ├── hub/              Event hub WebSocket on :3100
│   ├── combat-resolver/  HTTP API on :3500 for the Player UI
│   ├── cli/              archclaude init | doctor | reindex | check
│   ├── tv-display/       Battle map + narration for the TV (:3200)
│   ├── player-ui/        Phone UI for players (:3400)
│   └── voice/            STT/TTS bridge (stub)
├── .claude/skills/       DM skills loaded by Claude Code
├── examples/starter-campaign/
└── docs/
```

## Key decisions

- **Claude is the DM; code tracks state.** Narration, tactics and adjudication live in the skills. Code does the math that must be exact (modifiers, damage rules, slots) and stores everything.
- **Claude runs when the DM prompts it.** Player input waits in the SQLite action queue until the DM says "continue".
- **The hub is not a command channel.** Only the map MCP and resolver can publish; player input goes through the resolver's PIN-protected HTTP API.
