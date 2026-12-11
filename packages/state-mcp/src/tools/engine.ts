/**
 * Combat engine tools: Claude decides what happens, these apply every rule.
 *
 * Replaces the old low-level tools (damage_combatant, resolve_damage,
 * record_death_save, apply_combatant_condition, tick_conditions) that let
 * mechanics be skipped. Targets are referred to by name: a PC, or a monster
 * in the active combat by its display name ("Goblin 2").
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CampaignDB } from "@archclaude/state";
import { CombatEngine, damageLines, rollDice, formatRoll } from "@archclaude/state";
import type { AbilityName } from "@archclaude/shared";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Runs a handler; thrown rule violations come back as tool errors Claude can read. */
export function run(fn: () => string): ToolResult {
  try {
    return { content: [{ type: "text", text: fn() }] };
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${(err as Error).message}` }], isError: true };
  }
}

const cover = z.enum(["none", "half", "three_quarters", "full"]).optional()
  .describe("Target's cover: half +2 AC, three_quarters +5 AC, full = can't be targeted");
const ability = z.enum(["str", "dex", "con", "int", "wis", "cha"]);

export function registerEngineTools(server: McpServer, db: CampaignDB) {
  const engine = new CombatEngine(db.db);

  server.registerTool(
    "roll_dice",
    {
      description: "Roll dice for a monster, NPC or hidden DM roll (initiative, recharge, random tables). Never invent a roll in your head. Players roll their own dice.",
      inputSchema: {
        expression: z.string().describe("Dice expression, e.g. '1d20+3', '2d6', '4d6+1d8-1'"),
        reason: z.string().optional().describe("What the roll is for"),
      },
    },
    async ({ expression, reason }) =>
      run(() => `${reason ? `${reason}: ` : ""}${formatRoll(rollDice(expression))}`),
  );

  server.registerTool(
    "monster_attack",
    {
      description:
        "A monster/NPC makes one attack. The engine rolls the d20s and damage, applies conditions (prone, invisible, unconscious auto-crit...), cover, the target's resistances, death save failures and concentration, and writes the result. Monsters added with a template only need attacker, target and attack_name. Call once per attack (multiattack = several calls). Narrate from the output.",
      inputSchema: {
        attacker: z.string().describe("Monster display name in the active combat (e.g. 'Goblin 2')"),
        target: z.string().describe("Target name (PC or another combatant)"),
        attack_name: z.string().describe("Attack name, e.g. 'Scimitar'. If the monster was added with a template, that's all you need."),
        to_hit: z.number().optional().describe("Only for monsters without a stored stat block"),
        damage: z.string().optional().describe("Only without a stored stat block: dice with modifier, e.g. '1d6+2'"),
        damage_type: z.string().optional().describe("Only without a stored stat block"),
        magical: z.boolean().optional().describe("Magical attack (bypasses 'nonmagical' resistances)"),
        extra_damage: z.array(z.object({ dice: z.string(), type: z.string() })).optional()
          .describe("Extra damage riders, e.g. [{dice: '2d6', type: 'poison'}]"),
        ranged: z.boolean().optional().describe("Ranged attack (default: from the stored attack, else melee)"),
        within_5ft: z.boolean().optional().describe("Override: attacker within 5 ft of the target (reach attacks from 10 ft: false)"),
        advantage: z.boolean().optional().describe("Advantage from something the engine can't see (pack tactics, help, hidden attacker)"),
        disadvantage: z.boolean().optional().describe("Disadvantage from something the engine can't see (long range, enemy adjacent to a ranged attacker)"),
        cover,
        bonus: z.number().optional().describe("Situational bonus to hit"),
      },
    },
    async (a) =>
      run(() => {
        const attacker = engine.findTarget(a.attacker);
        if (attacker.kind !== "npc_instance") throw new Error(`${a.attacker} is a PC: players roll their own attacks (resolve_attack)`);
        const report = engine.monsterAttack({
          attacker_id: attacker.id,
          target: engine.findTarget(a.target),
          attack_name: a.attack_name,
          to_hit: a.to_hit,
          damage: a.damage,
          damage_type: a.damage_type,
          extra_damage: a.extra_damage,
          advantage: a.advantage,
          disadvantage: a.disadvantage,
          ranged: a.ranged,
          magical: a.magical,
          within_5ft: a.within_5ft,
          cover: a.cover,
          bonus: a.bonus,
        });
        return report.lines.join("\n");
      }),
  );

  server.registerTool(
    "apply_damage",
    {
      description:
        "Apply damage from one source to a PC or monster. Always applies immunities, resistances and vulnerabilities (pass the raw total). Handles temp HP, unconscious at 0, massive damage, death save failures, concentration DC and defeated monsters. For a PC's weapon hit: the player's damage roll + the weapon's bonus.",
      inputSchema: {
        target: z.string().describe("PC name or monster display name"),
        amount: z.number().min(0).describe("Raw damage before resistances"),
        damage_type: z.string().describe("slashing, fire, radiant..."),
        extra: z.array(z.object({ amount: z.number().min(0), type: z.string() })).optional()
          .describe("Other damage types from the same source, e.g. Divine Smite radiant on a slashing hit"),
        critical: z.boolean().optional().describe("From a critical hit (2 death save failures on a PC at 0 HP)"),
        magical: z.boolean().optional().describe("Magical source: spells, magic weapons (bypasses 'nonmagical' resistances like a ghost's)"),
      },
    },
    async ({ target, amount, damage_type, extra, critical, magical }) =>
      run(() => {
        const report = engine.dealDamage(
          engine.findTarget(target),
          [{ amount, type: damage_type, magical }, ...(extra ?? []).map((e) => ({ ...e, magical }))],
          { critical },
        );
        return damageLines(report).join("\n");
      }),
  );

  server.registerTool(
    "area_effect",
    {
      description:
        "Resolve an effect that makes one or more creatures save (Fireball, Burning Hands, breath weapon, trap, Hold Person). Monsters' saves are rolled by the engine (save bonus from their stored stat block, or save_bonus); PCs need the player's d20. A monster's own breath weapon: source + action and nothing else. Damage is rolled once (or pass the caster's total), halved on success if half_on_save, then applied with resistances. Optional condition on a failed save.",
      inputSchema: {
        targets: z.array(z.object({
          name: z.string(),
          d20: z.number().min(1).max(20).optional().describe("Player's d20 (required for PCs)"),
          second_d20: z.number().min(1).max(20).optional().describe("Player's second d20 with advantage/disadvantage"),
          save_bonus: z.number().optional().describe("Monster's save bonus (only if it has no stored stat block)"),
          advantage: z.boolean().optional(),
          disadvantage: z.boolean().optional(),
        })),
        source: z.string().optional().describe("Monster using a stored save action (with action)"),
        action: z.string().optional().describe("Stored save action, e.g. 'Fire Breath': fills ability, dc, damage, half_on_save, condition"),
        ability: ability.optional().describe("Required unless using a stored action"),
        dc: z.number().optional().describe("Required unless using a stored action"),
        damage_total: z.number().min(0).optional().describe("Damage already rolled (a player's spell)"),
        damage_dice: z.string().optional().describe("Or dice for the engine to roll once (a monster's effect), e.g. '8d6'"),
        damage_type: z.string().optional(),
        half_on_save: z.boolean().optional(),
        condition_on_fail: z.string().optional().describe("e.g. 'paralyzed', 'frightened:10' (rounds)"),
      },
    },
    async (a) =>
      run(() =>
        engine.areaEffect({
          targets: a.targets.map((t) => ({
            target: engine.findTarget(t.name), d20: t.d20, second_d20: t.second_d20,
            save_bonus: t.save_bonus, advantage: t.advantage, disadvantage: t.disadvantage,
          })),
          source: a.source ? engine.findTarget(a.source) : undefined,
          action: a.action,
          ability: a.ability as AbilityName | undefined,
          dc: a.dc,
          damage_total: a.damage_total,
          damage_dice: a.damage_dice,
          damage_type: a.damage_type,
          half_on_save: a.half_on_save,
          condition_on_fail: a.condition_on_fail,
        }).lines.join("\n"),
      ),
  );

  server.registerTool(
    "death_save",
    {
      description: "Record a dying PC's death saving throw from the player's d20. Handles nat 20 (regain 1 HP), nat 1 (two failures), stable at 3 successes and dead at 3 failures.",
      inputSchema: {
        name: z.string().describe("PC name"),
        d20: z.number().min(1).max(20).describe("The player's raw d20"),
      },
    },
    async ({ name, d20 }) =>
      run(() => {
        const ref = engine.findTarget(name);
        if (ref.kind !== "pc") throw new Error("Only PCs make death saves; monsters at 0 HP are defeated");
        const out = engine.pcs.deathSave(ref.id, d20);
        return [`${name} death save: ${d20} → ${out.result}`, ...out.notes].join("\n");
      }),
  );

  server.registerTool(
    "apply_healing",
    {
      description: "Heal a PC or monster (capped at max HP; exhaustion 4+ halves a PC's max). Healing a PC at 0 HP wakes them and resets death saves. The dead can't be healed.",
      inputSchema: {
        target: z.string().describe("PC name or monster display name"),
        amount: z.number().positive(),
      },
    },
    async ({ target, amount }) =>
      run(() => {
        const ref = engine.findTarget(target);
        const before = engine.get(ref);
        if (before.out) throw new Error(`${before.name} is ${ref.kind === "pc" ? "dead" : "defeated"}: healing has no effect`);
        const after = engine.heal(ref, amount);
        return `${after.name} heals ${after.hp - before.hp} (rolled ${amount}). HP: ${after.hp}/${after.max_hp}${before.hp === 0 && after.hp > 0 ? " — conscious again" : ""}`;
      }),
  );

  server.registerTool(
    "apply_condition",
    {
      description: "Apply a condition to a PC or monster. Add ':N' for a duration in rounds (ticked at the start of that creature's turn), e.g. 'poisoned:10'. Exhaustion: 'exhaustion-2'. Incapacitating conditions end concentration automatically.",
      inputSchema: {
        target: z.string().describe("PC name or monster display name"),
        condition: z.string(),
      },
    },
    async ({ target, condition }) =>
      run(() => {
        const ref = engine.findTarget(target);
        const notes = engine.addCondition(ref, condition);
        const c = engine.get(ref);
        const raw = (ref.kind === "pc" ? engine.pcs.getById(ref.id)?.conditions_json : engine.combats.getInstance(ref.id)?.conditions_json) ?? [];
        return [`${c.name} is now ${condition}. Conditions: [${raw.join(", ")}]`, ...notes].join("\n");
      }),
  );

  server.registerTool(
    "remove_condition",
    {
      description: "Remove a condition from a PC or monster ('exhaustion' removes all levels).",
      inputSchema: {
        target: z.string().describe("PC name or monster display name"),
        condition: z.string(),
      },
    },
    async ({ target, condition }) =>
      run(() => {
        const ref = engine.findTarget(target);
        engine.removeCondition(ref, condition);
        const c = engine.get(ref);
        return `Removed ${condition} from ${c.name}. Conditions: [${c.conditions.join(", ")}]`;
      }),
  );

  server.registerTool(
    "spend_spell_slot",
    {
      description: "Spend one spell slot of the given level for a PC (refuses if none are left). Use for spells cast through you rather than the Player UI.",
      inputSchema: {
        name: z.string(),
        level: z.number().int().min(1).max(9),
      },
    },
    async ({ name, level }) =>
      run(() => {
        const ref = engine.findTarget(name);
        if (ref.kind !== "pc") throw new Error("Spell slots are tracked for PCs only");
        const pc = engine.pcs.getById(ref.id)!;
        const slots = pc.spell_slots_json;
        const key = String(level);
        const left = slots?.current?.[key] ?? 0;
        if (!slots || left <= 0) throw new Error(`${pc.name} has no level ${level} slots left (${JSON.stringify(slots?.current ?? {})})`);
        const current = { ...slots.current, [key]: left - 1 };
        engine.pcs.update(pc.id, { spell_slots_json: { max: slots.max, current } });
        return `${pc.name} spends a level ${level} slot. Left: ${JSON.stringify(current)}`;
      }),
  );

  server.registerTool(
    "use_resource",
    {
      description: "Spend a PC's limited-use feature: Channel Divinity, Divine Sense, Ki, Rage, Second Wind... or points from a pool (Lay on Hands: amount = HP). With heal_target, the amount heals that creature (Lay on Hands). Refuses if not enough is left. get_pc lists the resources.",
      inputSchema: {
        name: z.string().describe("PC using it"),
        resource: z.string().describe("e.g. 'Lay on Hands', 'channel_divinity'"),
        amount: z.number().int().min(1).optional().describe("Uses or points (default 1)"),
        heal_target: z.string().optional().describe("Creature healed by the amount (Lay on Hands)"),
      },
    },
    async ({ name, resource, amount, heal_target }) =>
      run(() => engine.useResource(engine.findTarget(name), resource, amount ?? 1, heal_target ? engine.findTarget(heal_target) : undefined).join("\n")),
  );

  server.registerTool(
    "arcane_recovery",
    {
      description: "Wizard Arcane Recovery (once per day, after a short rest): recover spent slots totalling up to half the wizard level rounded up, none 6th+. slots = {level: count}.",
      inputSchema: {
        name: z.string(),
        slots: z.record(z.string(), z.number().int().min(1)).describe("e.g. {'2': 1} or {'1': 2}"),
      },
    },
    async ({ name, slots }) =>
      run(() => {
        const ref = engine.findTarget(name);
        if (ref.kind !== "pc") throw new Error("Only PCs");
        return engine.pcs.arcaneRecovery(ref.id, slots).notes.join("\n");
      }),
  );
}
