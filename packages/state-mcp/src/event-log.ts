/**
 * Automatic event logging for state-changing tools.
 *
 * The event log feeds recaps, session summaries and get_session_events, so
 * every meaningful change should land there. Instead of sprinkling
 * eventDal.append() through every tool, this wraps server.registerTool():
 * after a mapped tool succeeds, it appends one event with the tool's
 * arguments and its result text.
 *
 * Tools that already log their own events (start_combat, advance_turn,
 * end_combat, advance_clock, set_party_location) are not mapped here.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EventDAL, SessionDAL, type CampaignDB } from "@archclaude/state";
import { EVENT_TYPES, type EventSource, type EventType } from "@archclaude/shared";

const TOOL_EVENTS: Record<string, { type: EventType; source: EventSource }> = {
  start_session: { type: EVENT_TYPES.SESSION_STARTED, source: "orchestrator" },
  end_session: { type: EVENT_TYPES.SESSION_ENDED, source: "orchestrator" },
  apply_damage: { type: EVENT_TYPES.DAMAGE_DEALT, source: "combat" },
  monster_attack: { type: EVENT_TYPES.NPC_ACTION_RESOLVED, source: "combat" },
  area_effect: { type: EVENT_TYPES.DAMAGE_DEALT, source: "combat" },
  death_save: { type: EVENT_TYPES.PC_ACTION_SUBMITTED, source: "combat" },
  spend_spell_slot: { type: EVENT_TYPES.PC_ACTION_SUBMITTED, source: "combat" },
  use_resource: { type: EVENT_TYPES.PC_ACTION_SUBMITTED, source: "combat" },
  arcane_recovery: { type: EVENT_TYPES.PC_ACTION_SUBMITTED, source: "orchestrator" },
  apply_healing: { type: EVENT_TYPES.HEALING_APPLIED, source: "combat" },
  apply_condition: { type: EVENT_TYPES.CONDITION_APPLIED, source: "combat" },
  remove_condition: { type: EVENT_TYPES.CONDITION_REMOVED, source: "combat" },
  create_npc: { type: EVENT_TYPES.NPC_INTRODUCED, source: "orchestrator" },
  create_location: { type: EVENT_TYPES.LOCATION_DISCOVERED, source: "orchestrator" },
  create_quest: { type: EVENT_TYPES.QUEST_STARTED, source: "orchestrator" },
  update_quest_state: { type: EVENT_TYPES.QUEST_STATE_CHANGED, source: "orchestrator" },
  add_item: { type: EVENT_TYPES.INVENTORY_ADDED, source: "orchestrator" },
  remove_item: { type: EVENT_TYPES.INVENTORY_REMOVED, source: "orchestrator" },
  inject_dm_secret: { type: EVENT_TYPES.DM_INJECT_SECRET, source: "dm" },
  plant_seed: { type: EVENT_TYPES.SEED_PLANTED, source: "dm" },
  trigger_seed: { type: EVENT_TYPES.SEED_TRIGGERED, source: "orchestrator" },
  long_rest: { type: EVENT_TYPES.LONG_REST, source: "orchestrator" },
  short_rest: { type: EVENT_TYPES.SHORT_REST, source: "orchestrator" },
};

/** Result texts that mean the tool refused or found nothing. */
const FAILURE = /not found|^no active|^error|call start_|has ended/i;

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };

/** Must be called before any tool is registered. */
export function installEventLog(server: McpServer, db: CampaignDB): void {
  const events = new EventDAL(db.db);
  const sessions = new SessionDAL(db.db);
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;

  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (
    name: unknown,
    config: unknown,
    handler: unknown,
  ) => {
    const mapping = TOOL_EVENTS[name as string];
    if (!mapping || typeof handler !== "function") return original(name, config, handler);

    const wrapped = async (args: Record<string, unknown>, extra: unknown) => {
      const result = (await (handler as (a: unknown, e: unknown) => Promise<ToolResult>)(args, extra)) ?? {};
      const text = result.content?.find((c) => c.type === "text")?.text ?? "";
      if (!result.isError && !FAILURE.test(text.trim())) {
        try {
          const all = sessions.list();
          const session = all[all.length - 1];
          events.append({
            session_id: session?.id ?? null,
            source: mapping.source,
            type: mapping.type,
            payload: { tool: name, args, result: text.slice(0, 500) },
          } as never);
        } catch (err) {
          console.error(`[event-log] could not log ${String(name)}:`, (err as Error).message);
        }
      }
      return result;
    };
    return original(name, config, wrapped);
  };
}
