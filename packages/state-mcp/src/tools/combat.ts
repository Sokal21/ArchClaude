import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CampaignDB } from "@archclaude/state";
import { CombatDAL, SessionDAL, PCDAL, EventDAL, CombatEngine, loadMonsterTemplate } from "@archclaude/state";
import { EVENT_TYPES } from "@archclaude/shared";
import type { InitiativeEntry, CombatIntensity } from "@archclaude/shared";

export function registerCombatTools(server: McpServer, db: CampaignDB) {
  const combatDal = new CombatDAL(db.db);
  const sessionDal = new SessionDAL(db.db);
  const pcDal = new PCDAL(db.db);
  const eventDal = new EventDAL(db.db);
  const engine = new CombatEngine(db.db);

  server.registerTool(
    "start_combat",
    {
      description: "Start a new combat encounter. Creates a combat record and returns its ID. Call set_initiative next.",
      inputSchema: {
        intensity: z.enum(["terse", "normal", "tense", "climax"]).optional()
          .describe("Narration verbosity: terse (quick), normal, tense (dramatic), climax (boss fight)"),
        difficulty: z.enum(["easy", "medium", "hard", "deadly"]).optional(),
        narrative_context: z.string().optional().describe("What led to this fight"),
      },
    },
    async ({ intensity, difficulty, narrative_context }) => {
      const sessions = sessionDal.list();
      const currentSession = sessions[sessions.length - 1];
      if (!currentSession) {
        return { content: [{ type: "text", text: "No active session. Call start_session first." }] };
      }

      if (currentSession.ended_at) {
        return { content: [{ type: "text", text: `Session ${currentSession.number} has ended. Call start_session first.` }] };
      }
      const closed = combatDal.endAllActive("aborted");

      const combat = combatDal.createCombat({
        session_id: currentSession.id,
        intensity: intensity as CombatIntensity,
        difficulty,
        narrative_context,
      });

      eventDal.append({
        session_id: currentSession.id,
        source: "orchestrator",
        type: EVENT_TYPES.COMBAT_STARTED,
        payload: { combat_id: combat.id },
      });

      return {
        content: [{
          type: "text",
          text: `${closed ? `(Closed ${closed} combat(s) left open as "aborted".)\n` : ""}Combat #${combat.id} started (${combat.intensity}, ${combat.difficulty ?? "unrated"}).\nContext: ${narrative_context ?? "none"}\n\nNext: add monsters with add_combatant, then set_initiative.`,
        }],
      };
    },
  );

  server.registerTool(
    "add_combatant",
    {
      description:
        "Add monsters/NPCs to the active combat. With template_key (SRD slug like 'goblin' or 'homebrew:<slug>') the stat block is loaded and stored: HP, AC, resistances, attacks, save bonuses and save-based actions (breath weapons...). Then monster_attack and area_effect need no numbers. count adds several ('Goblin 1', 'Goblin 2'...).",
      inputSchema: {
        display_name: z.string().describe("Display name (e.g. 'Goblin', 'Mordax the Cruel'). With count > 1, numbers are appended."),
        template_key: z.string().optional().describe("SRD slug ('goblin', 'srd:young-red-dragon') or 'homebrew:<slug>' from the campaign"),
        count: z.number().int().min(1).max(20).optional(),
        max_hp: z.number().positive().optional().describe("Overrides the template (or required without one)"),
        ac: z.number().positive().optional().describe("Overrides the template (or required without one)"),
        npc_id: z.number().optional().describe("Link to a recurring NPC if applicable"),
        resistances: z.array(z.string()).optional().describe("Overrides the template's damage resistances"),
        immunities: z.array(z.string()).optional(),
        vulnerabilities: z.array(z.string()).optional(),
      },
    },
    async ({ display_name, template_key, count, max_hp, ac, npc_id, resistances, immunities, vulnerabilities }) => {
      const combat = combatDal.getActive();
      if (!combat) {
        return { content: [{ type: "text", text: "No active combat. Call start_combat first." }] };
      }
      const tpl = template_key ? loadMonsterTemplate(template_key, db.campaignDir) : null;
      if (template_key && !tpl && (max_hp === undefined || ac === undefined)) {
        return {
          content: [{ type: "text", text: `Error: monster "${template_key}" not found in the SRD cache or homebrew/monsters.json. Check the slug with find_monsters, or pass max_hp and ac.` }],
          isError: true,
        };
      }
      const hp = max_hp ?? tpl?.hp;
      const armor = ac ?? tpl?.ac;
      if (hp === undefined || armor === undefined) {
        return { content: [{ type: "text", text: "Error: max_hp and ac are required without a template_key." }], isError: true };
      }

      const n = count ?? 1;
      const lines: string[] = [];
      for (let i = 1; i <= n; i++) {
        const name = n > 1 ? `${display_name} ${i}` : display_name;
        const instance = combatDal.createInstance({
          combat_id: combat.id,
          display_name: name,
          max_hp: hp,
          current_hp: hp,
          ac: armor,
          template_key,
          npc_id,
          resistances: resistances ?? tpl?.resistances,
          immunities: immunities ?? tpl?.immunities,
          vulnerabilities: vulnerabilities ?? tpl?.vulnerabilities,
          stats: tpl?.stats,
        });
        lines.push(`Added ${name} (HP: ${hp}, AC: ${armor}, ID: ${instance.id})`);
      }
      if (tpl) {
        const st = tpl.stats;
        lines.push(`Stat block stored (${tpl.name}):`);
        if (st.multiattack) lines.push(`  Multiattack: ${st.multiattack}`);
        for (const a of st.attacks) lines.push(`  Attack ${a.name}: +${a.to_hit}, ${a.damage} ${a.damage_type}${a.extra_damage?.map((e) => ` + ${e.dice} ${e.type}`).join("") ?? ""}${a.ranged && !a.melee ? " (ranged)" : a.reach_ft && a.reach_ft > 5 ? ` (reach ${a.reach_ft} ft)` : ""}`);
        for (const a of st.save_actions) lines.push(`  Save action ${a.name}: DC ${a.dc} ${a.ability.toUpperCase()}${a.damage ? `, ${a.damage} ${a.damage_type}${a.half_on_save ? " (half on save)" : ""}` : ""}${a.condition ? `, ${a.condition}` : ""}${a.recharge ? ` [recharge ${a.recharge}]` : ""}`);
        const res = [...(tpl.resistances.length ? [`resists ${tpl.resistances.join(", ")}`] : []), ...(tpl.immunities.length ? [`immune ${tpl.immunities.join(", ")}`] : []), ...(tpl.vulnerabilities.length ? [`vulnerable ${tpl.vulnerabilities.join(", ")}`] : [])];
        if (res.length) lines.push(`  Damage: ${res.join("; ")}`);
        lines.push("  Special abilities and reactions aren't automated: check get_stat_block when they matter.");
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.registerTool(
    "set_initiative",
    {
      description: "Set the initiative order for the current combat. Provide an ordered list of combatants.",
      inputSchema: {
        order: z.array(z.object({
          actor_kind: z.enum(["pc", "npc_instance"]),
          actor_id: z.number(),
          init: z.number().describe("Initiative roll result"),
        })).describe("Initiative order, highest first"),
      },
    },
    async ({ order }) => {
      const combat = combatDal.getActive();
      if (!combat) {
        return { content: [{ type: "text", text: "No active combat." }] };
      }

      // Sort by initiative (highest first)
      const sorted = [...order].sort((a, b) => b.init - a.init) as InitiativeEntry[];
      combatDal.updateCombat(combat.id, { initiative_json: sorted, current_turn: 0, round_number: 1 });
      const first = sorted[0] ? engine.startTurn({ kind: sorted[0].actor_kind, id: sorted[0].actor_id }) : undefined;

      // Build a readable initiative list
      const lines = sorted.map((entry, i) => {
        const prefix = i === 0 ? ">>>" : "   ";
        if (entry.actor_kind === "pc") {
          const pc = pcDal.getById(entry.actor_id);
          return `${prefix} ${entry.init}: ${pc?.name ?? `PC#${entry.actor_id}`}`;
        } else {
          const inst = combatDal.getInstance(entry.actor_id);
          return `${prefix} ${entry.init}: ${inst?.display_name ?? `NPC#${entry.actor_id}`}`;
        }
      });

      return {
        content: [{
          type: "text",
          text: `Initiative set (Round 1):\n${lines.join("\n")}${first?.notes.length ? `\n\n${first.notes.join("\n")}` : ""}`,
        }],
      };
    },
  );

  server.registerTool(
    "get_combat_state",
    { description: "Get the full state of the active combat: initiative order, round, current turn, all combatants with HP/conditions." },
    async () => {
      const combat = combatDal.getActive();
      if (!combat) {
        return { content: [{ type: "text", text: "No active combat." }] };
      }

      const instances = combatDal.listInstances(combat.id);
      const pcs = pcDal.listActive();

      const combatantSummary = [
        ...pcs.map((pc) => ({
          kind: "pc" as const,
          id: pc.id,
          name: pc.name,
          hp: `${pc.current_hp}/${pc.max_hp}`,
          ac: pc.ac,
          conditions: pc.conditions_json ?? [],
        })),
        ...instances.map((inst) => ({
          kind: "npc_instance" as const,
          id: inst.id,
          name: inst.display_name,
          hp: `${inst.current_hp}/${inst.max_hp}`,
          ac: inst.ac,
          conditions: inst.conditions_json ?? [],
          defeated: inst.defeated,
          ...(inst.stats_json ? {
            attacks: inst.stats_json.attacks.map((a) => a.name),
            save_actions: inst.stats_json.save_actions.map((a) => a.name),
          } : {}),
        })),
      ];

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            combat_id: combat.id,
            round: combat.round_number,
            current_turn: combat.current_turn,
            intensity: combat.intensity,
            initiative: combat.initiative_json,
            combatants: combatantSummary,
          }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "advance_turn",
    { description: "Advance to the next turn. Skips dead PCs and defeated monsters, ticks the new creature's condition durations, and says what it must do (death save) or can't do (stunned...). Wraps to round+1." },
    async () => {
      const combat = combatDal.getActive();
      if (!combat || !combat.initiative_json) {
        return { content: [{ type: "text", text: "No active combat or initiative not set." }] };
      }

      const order = combat.initiative_json;
      let nextTurn = combat.current_turn;
      let round = combat.round_number;
      const skipped: string[] = [];

      // Skip defeated monsters and dead PCs (PCs at 0 HP still get a turn: death saves).
      for (let step = 0; step < order.length; step++) {
        nextTurn += 1;
        if (nextTurn >= order.length) {
          nextTurn = 0;
          round += 1;
        }
        const e = order[nextTurn];
        const out =
          e.actor_kind === "pc"
            ? (pcDal.getById(e.actor_id)?.conditions_json ?? []).includes("dead")
            : combatDal.getInstance(e.actor_id)?.defeated ?? false;
        if (!out) break;
        skipped.push(`${e.actor_kind} #${e.actor_id}`);
      }

      combatDal.updateCombat(combat.id, { current_turn: nextTurn, round_number: round });
      const current = order[nextTurn];
      const turn = engine.startTurn({ kind: current.actor_kind, id: current.actor_id });

      let actorName: string;
      if (current.actor_kind === "pc") {
        const pc = pcDal.getById(current.actor_id);
        actorName = pc?.name ?? `PC#${current.actor_id}`;
      } else {
        const inst = combatDal.getInstance(current.actor_id);
        actorName = inst?.display_name ?? `NPC#${current.actor_id}`;
      }

      const sessions = sessionDal.list();
      const sessionId = sessions[sessions.length - 1]?.id;
      eventDal.append({
        session_id: sessionId,
        source: "combat",
        type: EVENT_TYPES.TURN_STARTED,
        payload: { combat_id: combat.id, actor_kind: current.actor_kind, actor_id: current.actor_id },
      });

      return {
        content: [{
          type: "text",
          text: `Round ${round}, Turn: ${actorName} (${current.actor_kind} #${current.actor_id}, init ${current.init})${skipped.length ? `\nSkipped (defeated/dead): ${skipped.join(", ")}` : ""}${turn.notes.length ? `\n${turn.notes.join("\n")}` : ""}`,
        }],
      };
    },
  );

  server.registerTool(
    "end_combat",
    {
      description: "End the active combat with an outcome.",
      inputSchema: {
        outcome: z.enum(["victory", "defeat", "fled", "negotiated", "aborted"]),
      },
    },
    async ({ outcome }) => {
      const combat = combatDal.getActive();
      if (!combat) {
        return { content: [{ type: "text", text: "No active combat." }] };
      }

      combatDal.updateCombat(combat.id, {
        ended_at: new Date().toISOString(),
        outcome,
      });

      const sessions = sessionDal.list();
      const sessionId = sessions[sessions.length - 1]?.id;
      eventDal.append({
        session_id: sessionId,
        source: "orchestrator",
        type: EVENT_TYPES.COMBAT_ENDED,
        payload: { combat_id: combat.id, outcome },
      });

      return {
        content: [{
          type: "text",
          text: `Combat #${combat.id} ended: ${outcome}. Rounds: ${combat.round_number}.`,
        }],
      };
    },
  );
}
