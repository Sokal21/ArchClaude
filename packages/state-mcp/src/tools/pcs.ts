import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CampaignDB } from "@archclaude/state";
import { PCDAL, PCResourceDAL, hitDiceLeft } from "@archclaude/state";

export function registerPCTools(server: McpServer, db: CampaignDB) {
  const dal = new PCDAL(db.db);
  const resources = new PCResourceDAL(db.db);

  server.registerTool(
    "get_pc",
    {
      description: "Get a player character by name. Returns full combat stats, conditions, spell slots.",
      inputSchema: { name: z.string().describe("PC name") },
    },
    async ({ name }) => {
      const pc = dal.getByName(name);
      if (!pc) {
        return { content: [{ type: "text", text: `PC "${name}" not found.` }] };
      }
      const extra = {
        hit_dice: `${hitDiceLeft(pc)}/${pc.level}${pc.hit_die ? ` ${pc.hit_die}` : ""}`,
        resources: resources.list(pc.id).map((r) => `${r.name}: ${r.current}/${r.max} (${r.recharge} rest)`),
      };
      return { content: [{ type: "text", text: JSON.stringify({ ...pc, ...extra }, null, 2) }] };
    },
  );

  server.registerTool(
    "list_pcs",
    { description: "List all active player characters with their current HP, AC, and conditions." },
    async () => {
      const pcs = dal.listActive();
      // Return a compact summary for token efficiency
      const summary = pcs.map((pc) => ({
        id: pc.id,
        name: pc.name,
        player: pc.player_name,
        class: pc.class,
        level: pc.level,
        hp: `${pc.current_hp}/${pc.max_hp}`,
        ac: pc.ac,
        conditions: pc.conditions_json ?? [],
      }));
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    },
  );

  server.registerTool(
    "update_spell_slots",
    {
      description: "Update a PC's spell slot usage. Provide the current slots remaining.",
      inputSchema: {
        name: z.string().describe("PC name"),
        current: z.record(z.string(), z.number()).describe("Current spell slots remaining, e.g. {'1': 2, '2': 1}"),
      },
    },
    async ({ name, current }) => {
      const pc = dal.getByName(name);
      if (!pc) {
        return { content: [{ type: "text", text: `PC "${name}" not found.` }] };
      }
      const slots = pc.spell_slots_json ?? { max: {}, current: {} };
      slots.current = current;
      const updated = dal.update(pc.id, { spell_slots_json: slots });
      return {
        content: [{
          type: "text",
          text: `${name} spell slots updated: ${JSON.stringify(updated.spell_slots_json)}`,
        }],
      };
    },
  );

  // ── Death saves ──

  server.registerTool(
    "reset_death_saves",
    {
      description: "Reset a PC's death save counters (after stabilizing, healing, or long rest).",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      const pc = dal.getByName(name);
      if (!pc) return { content: [{ type: "text", text: `PC "${name}" not found.` }] };
      dal.resetDeathSaves(pc.id);
      return { content: [{ type: "text", text: `${name} death saves reset.` }] };
    },
  );

  // ── Rest ──

  server.registerTool(
    "long_rest",
    {
      description: "Apply a long rest to a PC (5e 2014): needs at least 1 HP; restores HP and spell slots, lowers exhaustion by 1, resets death saves, ends concentration. Other conditions stay. Hit dice aren't tracked.",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      const pc = dal.getByName(name);
      if (!pc) return { content: [{ type: "text", text: `PC "${name}" not found.` }] };
      try {
        const { pc: updated, notes } = dal.longRest(pc.id);
        const conds = updated.conditions_json?.length ? ` Conditions still active: ${updated.conditions_json.join(", ")}.` : "";
        return {
          content: [{
            type: "text",
            text: [`${name} long rest complete. HP: ${updated.current_hp}/${updated.max_hp}. Spell slots restored.${conds}`, ...notes].join("\n"),
          }],
        };
      } catch (err) {
        return { content: [{ type: "text", text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    "short_rest",
    {
      description: "Short rest for a PC (5e 2014). The player chooses how many hit dice to spend and rolls them; pass the raw rolls. Each heals roll + CON modifier. Restores short-rest resources (Channel Divinity, Ki, Second Wind...) and warlock slots. Empty rolls = rest without spending dice.",
      inputSchema: {
        name: z.string(),
        hit_dice_rolls: z.array(z.number().int().min(1)).describe("The player's raw hit die rolls, e.g. [7, 3]"),
      },
    },
    async ({ name, hit_dice_rolls }) => {
      const pc = dal.getByName(name);
      if (!pc) return { content: [{ type: "text", text: `PC "${name}" not found.` }] };
      try {
        const out = dal.shortRest(pc.id, hit_dice_rolls);
        return {
          content: [{
            type: "text",
            text: [`${name} short rest: +${out.healed} HP → ${out.pc.current_hp}/${out.pc.max_hp}.`, ...out.notes].join("\n"),
          }],
        };
      } catch (err) {
        return { content: [{ type: "text", text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  // ── Condition tick ──

  // ── Concentration ──

  server.registerTool(
    "set_concentration",
    {
      description: "Set or clear what a PC is concentrating on.",
      inputSchema: {
        name: z.string(),
        spell: z.string().nullable().describe("Spell name, or null to clear concentration"),
      },
    },
    async ({ name, spell }) => {
      const pc = dal.getByName(name);
      if (!pc) return { content: [{ type: "text", text: `PC "${name}" not found.` }] };
      dal.update(pc.id, { concentrating_on: spell });
      return {
        content: [{
          type: "text",
          text: spell ? `${name} is concentrating on ${spell}.` : `${name} concentration cleared.`,
        }],
      };
    },
  );
}
