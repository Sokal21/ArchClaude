#!/usr/bin/env node

/**
 * Map MCP Server
 *
 * Owns spatial battle map state. Runs both:
 * 1. MCP stdio transport (for Claude tool calls)
 * 2. Publishes map/narration events to the event hub on port 3100 (TV display,
 *    Player UI). Joins the hub `pnpm play` started, or hosts one itself.
 *
 * Usage:
 *   archclaude-map-mcp [--port 3100] [--campaign /path/to/campaign]
 */

import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { resolveCampaignDir, findRepoRoot } from "@archclaude/shared";
import { connectOrHost, getOrCreateHubToken, type HubMessage } from "@archclaude/hub";

const AUTOSAVE_ID = "_autosave";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MapStore } from "./map-store.js";
import type { MapEvent, AoeShape, TokenSize, TerrainType, CoverType } from "./types.js";

function getArgs(): { port: number; campaignDir?: string } {
  let port = 3100;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = parseInt(args[i + 1], 10);
  }
  const campaignDir = resolveCampaignDir({ fromUrl: import.meta.url });
  return { port, campaignDir };
}

async function main() {
  const { port, campaignDir } = getArgs();

  // Open the campaign DB (read-only use: broadcast_initiative / party status)
  let campaignDb: InstanceType<typeof Database> | null = null;
  if (campaignDir) {
    try {
      campaignDb = new Database(join(campaignDir, "campaign.db"));
      campaignDb.pragma("journal_mode = WAL");
      console.error("Campaign DB connected (broadcast reads).");
    } catch {
      console.error("Warning: Could not open campaign DB. DB-backed broadcasts unavailable.");
    }
  }

  // Join the event hub (started by `pnpm play`), or host it if none is running.
  // The map only publishes; player input reaches Claude through the combat
  // resolver's action queue, never through this socket.
  const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url))) ?? process.cwd();
  const hub = await connectOrHost({
    port,
    token: getOrCreateHubToken(repoRoot),
    onSync: () => sendMapSync(),
  });

  function sendMapSync(): void {
    const map = store.getMap();
    if (!map) return;
    hub.publish({
      type: "map_sync",
      payload: {
        id: map.id,
        name: map.name,
        width: map.width,
        height: map.height,
        cell_size: map.cell_size,
        terrain: Array.from(map.terrain.values()),
        tokens: Array.from(map.tokens.values()),
      },
    });
  }

  // Every change is autosaved to <campaign>/maps/_autosave.json and restored
  // on startup, so the battle map survives restarts of Claude or this server.
  let autosaveTimer: NodeJS.Timeout | null = null;
  function scheduleAutosave(): void {
    if (!campaignDir) return;
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      try {
        store.saveMap(campaignDir, AUTOSAVE_ID);
      } catch (err) {
        console.error("[map] autosave failed:", (err as Error).message);
      }
    }, 500);
  }

  function broadcastEvent(event: MapEvent): void {
    hub.publish(event as unknown as HubMessage);
    scheduleAutosave();
  }

  const store = new MapStore(broadcastEvent);
  if (campaignDir && existsSync(join(campaignDir, "maps", `${AUTOSAVE_ID}.json`))) {
    try {
      store.loadMap(AUTOSAVE_ID, campaignDir);
      console.error("[map] restored the last battle map from the autosave");
    } catch (err) {
      console.error("[map] could not restore the autosave:", (err as Error).message);
    }
  }

  // MCP server
  const server = new McpServer({
    name: "archclaude-map",
    version: "0.1.0",
  });

  // ── Map lifecycle tools ──

  server.registerTool(
    "create_map",
    {
      description: "Create a new battle map for a combat encounter.",
      inputSchema: {
        name: z.string().describe("Map name (e.g. 'Forest Clearing')"),
        width: z.number().int().positive().describe("Grid width in cells"),
        height: z.number().int().positive().describe("Grid height in cells"),
        combat_id: z.string().describe("Combat ID from start_combat"),
      },
    },
    async ({ name, width, height, combat_id }) => {
      store.createMap(name, width, height, combat_id);
      return { content: [{ type: "text", text: `Map "${name}" created (${width}x${height} grid, combat ${combat_id}).` }] };
    },
  );

  server.registerTool(
    "get_map",
    { description: "Get the current active map state — all terrain and tokens." },
    async () => {
      const map = store.getMap();
      if (!map) return { content: [{ type: "text", text: "No active map." }] };
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            id: map.id,
            name: map.name,
            size: `${map.width}x${map.height}`,
            tokens: Array.from(map.tokens.values()).map((t) => ({
              id: t.id,
              label: t.label,
              pos: `(${t.x},${t.y})`,
              size: t.size,
              conditions: t.conditions,
              visible: t.visible,
            })),
            terrain_count: map.terrain.size,
          }, null, 2),
        }],
      };
    },
  );

  server.registerTool("clear_map", { description: "Remove all tokens and terrain." }, async () => {
    store.clearMap();
    return { content: [{ type: "text", text: "Map cleared." }] };
  });

  server.registerTool("save_map", { description: "Save the current map to disk (campaign maps/ folder). Maps live in memory, so save before ending a session if you want to resume the fight." }, async () => {
    const path = store.saveMap(campaignDir);
    return { content: [{ type: "text", text: path ? `Map saved to ${path}` : "No map or no campaign dir." }] };
  });

  server.registerTool("list_maps", { description: "List saved maps (newest first) that load_map can restore." }, async () => {
    const maps = store.listSavedMaps(campaignDir);
    return { content: [{ type: "text", text: maps.length ? JSON.stringify(maps, null, 2) : "No saved maps." }] };
  });

  server.registerTool(
    "load_map",
    {
      description: "Restore a saved map (terrain and tokens) as the active map and show it on every screen. Use after a restart or to resume a fight from a previous session.",
      inputSchema: { id: z.string().describe("Map id from list_maps") },
    },
    async ({ id }) => {
      try {
        const map = store.loadMap(id, campaignDir);
        return { content: [{ type: "text", text: `Loaded map "${map.name}" (${map.width}x${map.height}, ${map.tokens.size} tokens).` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  // ── Token tools ──

  server.registerTool(
    "place_token",
    {
      description: "Place a token on the battle map. Returns the token ID for future reference.",
      inputSchema: {
        label: z.string().describe("Display name"),
        x: z.number().int(),
        y: z.number().int(),
        size: z.enum(["tiny", "small", "medium", "large", "huge", "gargantuan"]).default("medium"),
        color: z.string().default("#cc0000").describe("Hex color"),
        actor_kind: z.enum(["pc", "npc_instance"]),
        actor_id: z.number().int(),
        visible: z.boolean().optional().default(true),
      },
    },
    async ({ label, x, y, size, color, actor_kind, actor_id, visible }) => {
      const token = store.placeToken({
        label, x, y,
        size: size as TokenSize,
        color, actor_kind, actor_id, visible,
      });
      return { content: [{ type: "text", text: `Token "${label}" placed at (${x},${y}), ID: ${token.id}` }] };
    },
  );

  server.registerTool(
    "move_token",
    {
      description: "Move a token to a new grid position.",
      inputSchema: {
        token_id: z.string(),
        x: z.number().int(),
        y: z.number().int(),
      },
    },
    async ({ token_id, x, y }) => {
      try {
        const token = store.moveToken(token_id, x, y);
        return { content: [{ type: "text", text: `${token.label} moved to (${x},${y}).` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `Move failed: ${(err as Error).message}` }] };
      }
    },
  );

  server.registerTool("remove_token", {
    description: "Remove a token from the map.",
    inputSchema: { token_id: z.string() },
  }, async ({ token_id }) => {
    const removed = store.removeToken(token_id);
    return { content: [{ type: "text", text: removed ? "Token removed." : "Token not found." }] };
  });

  server.registerTool("set_token_visibility", {
    description: "Show or hide a token (for invisible creatures).",
    inputSchema: { token_id: z.string(), visible: z.boolean() },
  }, async ({ token_id, visible }) => {
    try {
      store.setTokenVisibility(token_id, visible);
      return { content: [{ type: "text", text: `Token ${visible ? "revealed" : "hidden"}.` }] };
    } catch (err) {
      return { content: [{ type: "text", text: (err as Error).message }] };
    }
  });

  server.registerTool("update_token_conditions", {
    description: "Update visual condition indicators on a token.",
    inputSchema: { token_id: z.string(), conditions: z.array(z.string()) },
  }, async ({ token_id, conditions }) => {
    try {
      store.updateTokenConditions(token_id, conditions);
      return { content: [{ type: "text", text: `Conditions updated: [${conditions.join(", ")}]` }] };
    } catch (err) {
      return { content: [{ type: "text", text: (err as Error).message }] };
    }
  });

  // ── Terrain tools ──

  server.registerTool(
    "set_terrain",
    {
      description: "Set terrain for specific cells. Use for walls, difficult terrain, cover, etc.",
      inputSchema: {
        cells: z.array(z.object({
          x: z.number().int(),
          y: z.number().int(),
          type: z.enum(["open", "difficult", "wall", "water", "pit", "elevation"]),
          cover: z.enum(["none", "half", "three_quarter", "full"]).optional(),
          elevation: z.number().optional(),
          notes: z.string().optional(),
        })),
      },
    },
    async ({ cells }) => {
      store.setTerrain(cells as Array<{ x: number; y: number; type: TerrainType; cover?: CoverType }>);
      return { content: [{ type: "text", text: `${cells.length} terrain cell(s) set.` }] };
    },
  );

  server.registerTool(
    "set_terrain_rect",
    {
      description: "Fill a rectangle with a terrain type (quick wall/water placement).",
      inputSchema: {
        x: z.number().int(), y: z.number().int(),
        width: z.number().int().positive(), height: z.number().int().positive(),
        type: z.enum(["open", "difficult", "wall", "water", "pit", "elevation"]),
        cover: z.enum(["none", "half", "three_quarter", "full"]).optional(),
      },
    },
    async ({ x, y, width, height, type, cover }) => {
      store.setTerrainRect(x, y, width, height, type as TerrainType, cover as CoverType | undefined);
      return { content: [{ type: "text", text: `Terrain rect ${width}x${height} of ${type} set at (${x},${y}).` }] };
    },
  );

  // ── Spatial query tools ──

  server.registerTool(
    "measure_distance",
    {
      description: "Measure distance in feet between two tokens (Chebyshev/5e diagonal).",
      inputSchema: {
        from_token: z.string().describe("Token ID"),
        to_token: z.string().describe("Token ID"),
      },
    },
    async ({ from_token, to_token }) => {
      try {
        const dist = store.measureDistance(from_token, to_token);
        const a = store.getToken(from_token);
        const b = store.getToken(to_token);
        return { content: [{ type: "text", text: `${a?.label ?? from_token} → ${b?.label ?? to_token}: ${dist}ft` }] };
      } catch (err) {
        return { content: [{ type: "text", text: (err as Error).message }] };
      }
    },
  );

  server.registerTool(
    "get_visible",
    {
      description: "List tokens visible from a position (checks line-of-sight through walls).",
      inputSchema: { from_token: z.string() },
    },
    async ({ from_token }) => {
      try {
        const visible = store.getVisible(from_token);
        const from = store.getToken(from_token);
        const summary = visible.map((t) => `${t.label} at (${t.x},${t.y})`);
        return {
          content: [{
            type: "text",
            text: `${from?.label ?? from_token} can see: ${summary.length > 0 ? summary.join(", ") : "nobody"}`,
          }],
        };
      } catch (err) {
        return { content: [{ type: "text", text: (err as Error).message }] };
      }
    },
  );

  server.registerTool(
    "query_in_range",
    {
      description: "Find all tokens within a range (feet) from a token.",
      inputSchema: {
        from_token: z.string(),
        range_ft: z.number().positive(),
      },
    },
    async ({ from_token, range_ft }) => {
      try {
        const tokens = store.queryInRange(from_token, range_ft);
        const from = store.getToken(from_token);
        const summary = tokens.map((t) => {
          const dist = store.measureDistance(from_token, t.id);
          return `${t.label} (${dist}ft)`;
        });
        return {
          content: [{
            type: "text",
            text: `Within ${range_ft}ft of ${from?.label ?? from_token}: ${summary.length > 0 ? summary.join(", ") : "nobody"}`,
          }],
        };
      } catch (err) {
        return { content: [{ type: "text", text: (err as Error).message }] };
      }
    },
  );

  server.registerTool(
    "apply_aoe",
    {
      description: "Apply an area of effect and find affected tokens. Shape: circle, cone, line, cube.",
      inputSchema: {
        shape: z.enum(["circle", "cone", "line", "cube"]),
        origin_x: z.number().int(),
        origin_y: z.number().int(),
        size_ft: z.number().positive().describe("Radius/length in feet"),
        direction: z.number().optional().describe("Direction in degrees (0=north) — for cone and line"),
      },
    },
    async ({ shape, origin_x, origin_y, size_ft, direction }) => {
      try {
        const result = store.applyAoe(shape as AoeShape, origin_x, origin_y, size_ft, direction);
        const affected = result.affectedTokens.map((t) => t.label);
        return {
          content: [{
            type: "text",
            text: `${shape} AoE (${size_ft}ft) at (${origin_x},${origin_y}): ${result.cells.length} cells affected. Tokens hit: ${affected.length > 0 ? affected.join(", ") : "none"}`,
          }],
        };
      } catch (err) {
        return { content: [{ type: "text", text: (err as Error).message }] };
      }
    },
  );

  // ── HUD forwarding tool ──

  server.registerTool(
    "broadcast_narration",
    {
      description: "Send narration text to the TV display via WebSocket.",
      inputSchema: {
        text: z.string(),
        intensity: z.enum(["terse", "normal", "tense", "climax"]).optional(),
      },
    },
    async ({ text, intensity }) => {
      store.forwardEvent("narration_text", { text, intensity: intensity ?? "normal" });
      return { content: [{ type: "text", text: "Narration broadcast to display." }] };
    },
  );

  server.registerTool(
    "broadcast_initiative",
    {
      description: "Read initiative from the active combat in the DB and broadcast to the TV. Requires an active combat created via start_combat + set_initiative. WILL FAIL if no combat exists — you MUST call start_combat and set_initiative first.",
    },
    async () => {
      if (!campaignDb) {
        return { content: [{ type: "text", text: "No campaign DB connected. Cannot read initiative." }] };
      }
      const combat = campaignDb.prepare("SELECT * FROM combats WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1").get() as Record<string, unknown> | undefined;
      if (!combat) {
        return { content: [{ type: "text", text: "ERROR: No active combat in database. You MUST call start_combat first, then add_combatant for each enemy, then set_initiative. Do NOT skip these steps." }] };
      }
      if (!combat.initiative_json) {
        return { content: [{ type: "text", text: "ERROR: Combat exists but no initiative set. Call set_initiative first." }] };
      }
      const initiative = JSON.parse(combat.initiative_json as string) as Array<{ actor_kind: string; actor_id: number; init: number }>;
      // Resolve names
      const order = initiative.map((entry) => {
        let name = `${entry.actor_kind}#${entry.actor_id}`;
        if (entry.actor_kind === "pc") {
          const pc = campaignDb!.prepare("SELECT name FROM pcs WHERE id = ?").get(entry.actor_id) as { name: string } | undefined;
          if (pc) name = pc.name;
        } else {
          const inst = campaignDb!.prepare("SELECT display_name FROM npc_instances WHERE id = ?").get(entry.actor_id) as { display_name: string } | undefined;
          if (inst) name = inst.display_name;
        }
        return { name, actor_kind: entry.actor_kind, actor_id: entry.actor_id, init: entry.init };
      });
      store.forwardEvent("initiative_update", { order, current_index: combat.current_turn as number });
      return { content: [{ type: "text", text: `Initiative broadcast (${order.length} combatants, round ${combat.round_number}).` }] };
    },
  );

  server.registerTool(
    "broadcast_party_status",
    {
      description: "Read party HP/conditions from the DB and broadcast to the TV. Reads live data — no input needed.",
    },
    async () => {
      if (!campaignDb) {
        return { content: [{ type: "text", text: "No campaign DB connected." }] };
      }
      const pcs = campaignDb.prepare("SELECT name, current_hp, max_hp, conditions_json FROM pcs WHERE active = 1").all() as Array<{
        name: string; current_hp: number; max_hp: number; conditions_json: string | null;
      }>;
      const data = pcs.map((pc) => ({
        name: pc.name,
        hp: pc.current_hp,
        max_hp: pc.max_hp,
        conditions: pc.conditions_json ? JSON.parse(pc.conditions_json) : [],
      }));
      store.forwardEvent("party_status_update", { pcs: data });
      return { content: [{ type: "text", text: `Party status broadcast (${pcs.length} PCs).` }] };
    },
  );

  // Start MCP transport
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(`Map MCP server running (event hub ${hub.mode()} on port ${port}).`);

  process.on("SIGINT", () => {
    void hub.close().then(() => process.exit(0));
  });
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
