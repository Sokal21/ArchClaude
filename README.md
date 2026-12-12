# ArchClaude

An AI Dungeon Master for in-person D&D 5e. Claude narrates, voices NPCs, runs monsters and adjudicates, driven from a web console (it runs Claude Code headless with your own login). The campaign's mechanical state (HP, conditions, initiative, quests, memory) lives in a SQLite database Claude reaches through MCP servers. A TV shows the map and narration; players act from their phones.

## How a session works

```
 Players' phones ──/api + PIN──▶ Combat resolver :3500 ──▶ campaign.db ◀── Campaign State MCP ◀── Claude Code
   (Player UI :3400)                    │                      ▲                                  (the DM)
                                        ▼                      │                                     │
 TV display :3200 ◀──────────── Event hub :3100 ◀──────── Map MCP ◀───────────────────────────────────┘
```

1. Players roll real dice and enter the results in the Player UI. Attacks, saves, checks and damage are resolved with the PC's real modifiers and applied right away; spells and free actions are queued.
2. A few seconds after players act, the DM server wakes Claude (Auto mode). Claude reads the queue, narrates what happened, runs the monsters and updates the state through MCP tools. The human DM steers from the DM console: talk to Claude, start/end the session, pause Auto, stop a turn.
3. Narration, initiative, HP and the battle map appear on the TV and the phones; they show "The DM is thinking…" while Claude works.

## Quick start

Requirements: Node 20+, pnpm 10, Claude Code.

```bash
pnpm install
pnpm build
pnpm play                      # or: pnpm play ./path/to/your-campaign
```

`pnpm play` starts the event hub, the combat resolver, the Player UI, the TV display and the **DM console**, and prints the phone URL and the **table PIN**.

- **DM console** (this computer only): `http://localhost:3300`. Pick or create the campaign, press *Abrir la mesa*, let each player take a character from their phone (until then phones show *Esperando al DM* and rolls are refused), then press *Empezar sesión*. Claude runs there as the DM, using your Claude Code login (`claude` must be installed and logged in); it counts against your plan like the terminal does.
- **TV**: `http://localhost:3200`.
- **Narrator voice**: the TV reads each narration aloud with Microsoft Edge's free neural voices (`uv tool install edge-tts` once). Turn it on with the speaker button in the TV's corner; pick and preview the voice in the DM console (saved in `.archclaude/narrator-voice`; default `es-ES-AlvaroNeural`). Needs internet: the narration text is sent to Microsoft's speech service.
- **New characters**: with the table open, a player taps "Crear un personaje nuevo" in the phone lobby and builds one from scratch (5e 2014 rules: race, class, background, ability scores by standard array / point buy / 4d6, every level 1-20 choice, spells, equipment). The DM console checks every step; the player sends it, the DM approves it under "Personajes nuevos", and it is written to `characters/<name>.md`, indexed, and the player is seated at it. Races, subraces and classes are shown as illustrated cards (`packages/player-ui/public/art/`, generated with SpriteCook; asset IDs in `art/spritecook-assets.json`). Options beyond the SRD (your book's subclasses, backgrounds, feats, races) go in the campaign's `homebrew/character-options.json` — format in `packages/rules/src/homebrew.ts`.
- **Level up**: in the console's "Personajes" list, "Subir nivel" grants a level. For a character made with the wizard, the player gets a banner on their phone and picks only what the new level brings (HP average or roll, ability score improvement or feat, new spells and swaps, subclass…); earlier choices stay locked, and the dossier's DM-written sections are kept. A hand-written sheet is leveled on the spot (level, average HP, spell slots); add its new features by hand.
- **Phones**: the printed LAN URL, `http://<your-ip>:3400`, or `https://<your-ip>:3443` for voice input (accept the self-signed certificate once). Players enter the PIN once.

You can still play from the terminal instead (`ARCHCLAUDE_NO_DM=1 pnpm play`, then `claude` in this repo and "Start a D&D session"); don't run both DMs at once. If the archclaude tools are missing in the terminal, run `pnpm build` and `/mcp` to reconnect.

## Campaigns

A campaign is a folder of markdown files plus a `campaign.db` the tools generate:

```
my-campaign/
├── campaign.json
├── characters/*.md   PCs: frontmatter (max_hp, ac, saves, resistances, spell_slots, resources…) + ability table + skills + equipment (weapons)
├── npcs/*.md
├── locations/*.md
├── lore/*.md
├── sessions/         session summaries
├── homebrew/         monsters.json, items.json
├── seeds.json        foreshadowing
└── secrets.md        DM-only secrets
```

```bash
node packages/cli/dist/index.js init ./my-campaign     # create folders + DB
node packages/cli/dist/index.js reindex ./my-campaign  # after editing markdown
node packages/cli/dist/index.js check ./my-campaign    # session readiness check
```

See `examples/starter-campaign/` for a complete example, and `docs/campaign-state-schema.md` for the formats. The `campaign-import` skill can turn free-form notes into these files.

Every service picks the campaign the same way: `--campaign` flag → `CAMPAIGN_DIR` env → the last campaign chosen in the DM console or with `pnpm play <dir>` → the starter campaign. Switching campaigns in the console moves everything (Claude's MCP servers, the combat resolver, phones, TV) and frees every seat. If you switch campaigns while Claude Code is open, run `/mcp` and reconnect the archclaude servers.

## Packages

| Package | What it does |
|---|---|
| `state` | SQLite DAL, migrations, markdown indexer, 5e rules calculator |
| `rules` | Character building: vendored SRD 5.1 data + homebrew, an engine that turns choices into a validated sheet, the sheet writer |
| `state-mcp` | Campaign State MCP: sessions, PCs, combat, world, memory, events, rules |
| `bestiary` | Bestiary MCP: SRD monsters, spells, conditions, equipment (Open5e cache) + homebrew |
| `map` | Map MCP: grid, tokens, line of sight, AoE; publishes to the hub |
| `hub` | WebSocket event hub on :3100 for the screens |
| `dm-server` | DM console on :3300: runs Claude headless as the DM, auto-turns on player actions |
| `combat-resolver` | HTTP API on :3500 used by the Player UI |
| `player-ui` | Phone UI: pick PC, attack, cast, save, check, free actions, voice input |
| `tv-display` | Battle map, initiative, party HP and narration log for the TV |
| `cli` | `init`, `doctor`, `reindex`, `check` |
| `shared` | Types, event catalog, campaign layout |
| `voice` | STT/TTS bridge — **stub**, not wired in |

DM behaviour lives in `.claude/skills/` (`dm-orchestrator`, `combat-director`, `encounter-builder`, `bestiary`, `lore-memory`, `campaign-import`, `recap-generator`, `session-summary`).

## Security at the table

Everything listens on your LAN.

- The **table PIN** (in `.archclaude/table-pin`; delete it to rotate) is required for every write to the resolver.
- The event hub only relays messages from the local map MCP and resolver, which authenticate with `.archclaude/hub-token`. Browsers can only listen.
- There is no per-player login: anyone with the PIN can act as any PC.

## Known limitations

- Voice input on phones needs the HTTPS URL (`:3443`, self-signed certificate from `.archclaude/tls/`). iOS Safari's speech recognition support is limited.
- The `voice` package (Whisper STT / ElevenLabs-Piper TTS) isn't functional yet; the working narrator voice is `scripts/lib/tts.mjs` (edge-tts) served by the TV.
- The battle map is autosaved to `<campaign>/maps/_autosave.json` and restored on restart; `save_map` / `load_map` keep named maps.
- The DM console listens on localhost only: whoever opens it controls the game.

## Development

```bash
pnpm build && pnpm test      # ~130 tests
pnpm lint && pnpm typecheck
```

Issues are tracked with [beads](https://github.com/steveyegge/beads) (`bd ready`). See `AGENTS.md` for the workflow and `docs/` for design docs: `campaign-state-schema.md`, `map-mcp-contract.md`, `mcp-setup.md`, `metabase-setup.md`, `implementation-roadmap.md`, `v2-status.md`.
