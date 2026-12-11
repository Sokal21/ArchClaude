import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CampaignDB } from "@archclaude/state";
import {
  PCDAL, PCEquipmentDAL, CombatEngine,
  resolveAttack, resolveSave, resolveCheck,
  parseConditions, getAbilityMod, defaultWithin5ft,
  CONDITION_EFFECTS,
} from "@archclaude/state";
import { run } from "./engine.js";
import type { AbilityName } from "@archclaude/shared";

export function registerRulesTools(server: McpServer, db: CampaignDB) {
  const pcDal = new PCDAL(db.db);
  const equipDal = new PCEquipmentDAL(db.db);
  const engine = new CombatEngine(db.db);

  server.registerTool(
    "resolve_attack",
    {
      description: "Resolve a PC's weapon attack from the player's d20. Adds the weapon's bonus and applies both sides' conditions, exhaustion, cover and auto-crits. Give the target's name so its AC and conditions come from the database. On a hit, ask for damage and call apply_damage.",
      inputSchema: {
        attacker_name: z.string().describe("PC name"),
        weapon_id: z.number().describe("Weapon ID from get_attack_options"),
        d20_roll: z.number().min(1).max(20).describe("The player's d20 roll (raw, no modifiers)"),
        second_d20_roll: z.number().min(1).max(20).optional().describe("Second d20 when rolling with advantage/disadvantage"),
        target: z.string().optional().describe("Target name (monster display name or PC) — preferred"),
        target_ac: z.number().optional().describe("Only if the target isn't in the database"),
        target_conditions: z.array(z.string()).optional().describe("Only if the target isn't in the database"),
        advantage: z.boolean().optional().describe("Advantage from something the database can't see (Reckless Attack, hidden, help)"),
        disadvantage: z.boolean().optional().describe("Disadvantage from something the database can't see (long range, enemy adjacent to a ranged attacker)"),
        within_5ft: z.boolean().optional().describe("Attacker within 5 ft (default: true for melee weapons without reach)"),
        cover: z.enum(["none", "half", "three_quarters", "full"]).optional(),
        bonus: z.number().optional().describe("Situational bonus already rolled (Bless d4, Sacred Weapon +CHA)"),
      },
    },
    async (a) =>
      run(() => {
        const pc = pcDal.getByName(a.attacker_name);
        if (!pc) throw new Error(`PC "${a.attacker_name}" not found`);
        engine.assertCanAct({ kind: "pc", id: pc.id });
        const weapon = equipDal.listWeapons(pc.id).find((w) => w.id === a.weapon_id);
        if (!weapon) throw new Error(`Weapon #${a.weapon_id} not found for ${pc.name}`);

        let targetAc = a.target_ac;
        let targetConditions = (a.target_conditions ?? []).map((c) => c.split(":")[0].toLowerCase());
        let targetName = "the target";
        if (a.target) {
          const t = engine.get(engine.findTarget(a.target));
          if (t.out) throw new Error(`${t.name} is already ${t.ref.kind === "pc" ? "dead" : "defeated"}`);
          targetAc = t.ac;
          targetConditions = t.conditions;
          targetName = t.name;
        }
        if (targetAc === undefined) throw new Error("Give target (name) or target_ac");

        const result = resolveAttack({
          d20_roll: a.d20_roll,
          second_d20_roll: a.second_d20_roll,
          within_5ft: a.within_5ft ?? defaultWithin5ft(weapon),
          to_hit_modifier: weapon.to_hit,
          target_ac: targetAc,
          attacker_conditions: parseConditions(pc.conditions_json),
          target_conditions: targetConditions,
          has_advantage: a.advantage,
          has_disadvantage: a.disadvantage,
          cover: a.cover,
          bonus: a.bonus,
        });

        const lines = [
          `**${pc.name}** attacks ${targetName} with **${weapon.name}**`,
          `Roll: ${result.roll} + ${result.modifier} = **${result.total}** vs AC ${result.target_ac}`,
          result.critical ? "**CRITICAL HIT!**" : result.critical_miss ? "**Natural 1 — miss.**" : result.hit ? "**HIT!**" : "**Miss.**",
        ];
        if (result.notes.length > 0) lines.push(`Notes: ${result.notes.join("; ")}`);
        if (result.hit) {
          lines.push(
            `→ Ask the player to roll ${result.critical ? `${weapon.damage_dice} twice (crit doubles the dice)` : weapon.damage_dice}, then call apply_damage(target: "${a.target ?? "<target>"}", amount: <dice total> + ${weapon.damage_bonus}, damage_type: "${weapon.damage_type}"${result.critical ? ", critical: true" : ""}). Add sneak attack/smite dice to the total or as extra.`,
          );
        }
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "resolve_save",
    {
      description: "Resolve a PC's saving throw from the player's d20 (and second d20 with advantage/disadvantage). Adds ability + proficiency, applies conditions (auto-fail, disadvantage), exhaustion and situational bonuses. For several creatures saving against one effect, use area_effect.",
      inputSchema: {
        pc_name: z.string(),
        ability: z.enum(["str", "dex", "con", "int", "wis", "cha"]),
        d20_roll: z.number().min(1).max(20),
        second_d20_roll: z.number().min(1).max(20).optional(),
        dc: z.number().describe("Difficulty class to beat"),
        advantage: z.boolean().optional().describe("e.g. Fey Ancestry vs charm, Dodge on DEX saves, Magic Resistance"),
        disadvantage: z.boolean().optional(),
        bonus: z.number().optional().describe("Situational bonus already rolled (Bless d4, Aura of Protection)"),
      },
    },
    async ({ pc_name, ability, d20_roll, second_d20_roll, dc, advantage, disadvantage, bonus }) =>
      run(() => {
        const pc = pcDal.getByName(pc_name);
        if (!pc) throw new Error(`PC "${pc_name}" not found`);
        const result = resolveSave({
          d20_roll, second_d20_roll, ability: ability as AbilityName, pc,
          proficient_saves: equipDal.listSaveProficiencies(pc.id), dc,
          active_conditions: parseConditions(pc.conditions_json),
          has_advantage: advantage, has_disadvantage: disadvantage, bonus,
        });
        const lines = [
          `**${pc_name}** ${ability.toUpperCase()} save vs DC ${dc}`,
          `Roll: ${result.roll} + ${result.modifier} = **${result.total}**`,
          result.auto_fail ? "**AUTO-FAIL** (condition effect)" : result.success ? "**SUCCESS!**" : "**FAILURE.**",
        ];
        if (result.notes.length > 0) lines.push(result.notes.join("; "));
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "resolve_check",
    {
      description: "Resolve a PC's skill or ability check from the player's d20 (and second d20 with advantage/disadvantage). Adds ability + proficiency/expertise, applies conditions and exhaustion.",
      inputSchema: {
        pc_name: z.string(),
        skill: z.string().describe("Skill name (e.g. 'perception', 'sleight of hand') or ability name for raw checks"),
        d20_roll: z.number().min(1).max(20),
        second_d20_roll: z.number().min(1).max(20).optional(),
        advantage: z.boolean().optional(),
        disadvantage: z.boolean().optional().describe("e.g. Stealth in heavy armor"),
        bonus: z.number().optional().describe("Situational bonus (Guidance d4, Bardic Inspiration)"),
      },
    },
    async ({ pc_name, skill, d20_roll, second_d20_roll, advantage, disadvantage, bonus }) =>
      run(() => {
        const pc = pcDal.getByName(pc_name);
        if (!pc) throw new Error(`PC "${pc_name}" not found`);
        const result = resolveCheck({
          d20_roll, second_d20_roll, skill, pc,
          proficient_skills: equipDal.listSkills(pc.id),
          active_conditions: parseConditions(pc.conditions_json),
          has_advantage: advantage, has_disadvantage: disadvantage, bonus,
        });
        const lines = [
          `**${pc_name}** ${skill} check (${result.ability.toUpperCase()})`,
          `Roll: ${result.roll} + ${result.ability_mod} (ability)${result.proficiency > 0 ? ` + ${result.proficiency} (prof)` : ""}${bonus ? ` + ${bonus} (bonus)` : ""} = **${result.total}**`,
        ];
        if (result.notes.length > 0) lines.push(result.notes.join("; "));
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "get_condition_effects",
    {
      description: "Get the mechanical effects of one or more conditions. Returns what modifiers they apply to attacks, saves, movement, etc.",
      inputSchema: {
        conditions: z.array(z.string()).describe("Condition names (e.g. ['poisoned', 'prone'])"),
      },
    },
    async ({ conditions }) => {
      const results = conditions.map((name) => {
        const key = name.split(":")[0].toLowerCase();
        const effects = CONDITION_EFFECTS[key];
        if (!effects) return { condition: name, known: false, description: "Unknown condition" };
        return {
          condition: name,
          known: true,
          ...effects,
        };
      });
      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    },
  );

  server.registerTool(
    "get_pc_modifiers",
    {
      description: "Get a PC's ability modifiers, save bonuses, and skill bonuses — a complete modifier reference sheet.",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      const pc = pcDal.getByName(name);
      if (!pc) return { content: [{ type: "text", text: `PC "${name}" not found.` }] };

      const profSaves = equipDal.listSaveProficiencies(pc.id);
      const skills = equipDal.listSkills(pc.id);
      const weapons = equipDal.listWeapons(pc.id);

      const abilities = (["str", "dex", "con", "int", "wis", "cha"] as AbilityName[]).map((a) => ({
        ability: a.toUpperCase(),
        score: pc[a],
        modifier: getAbilityMod(pc, a),
        save: getAbilityMod(pc, a) + (profSaves.includes(a) ? pc.proficiency_bonus : 0),
        save_proficient: profSaves.includes(a),
      }));

      const skillMods = skills.map((s) => {
        const ability = s.ability as AbilityName;
        const mod = getAbilityMod(pc, ability) + pc.proficiency_bonus * s.proficient;
        return { skill: s.skill, modifier: `+${mod}`, expertise: s.proficient === 2 };
      });

      const attackOptions = weapons.map((w) => ({
        weapon: w.name,
        to_hit: `+${w.to_hit}`,
        damage: `${w.damage_dice}+${w.damage_bonus} ${w.damage_type}`,
      }));

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            name: pc.name,
            level: pc.level,
            proficiency_bonus: `+${pc.proficiency_bonus}`,
            hp: `${pc.current_hp}/${pc.max_hp}`,
            ac: pc.ac,
            abilities,
            skills: skillMods,
            attacks: attackOptions,
            conditions: pc.conditions_json ?? [],
            concentrating_on: pc.concentrating_on,
          }, null, 2),
        }],
      };
    },
  );
}
