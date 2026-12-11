/**
 * Combat engine — "Claude decides, the code resolves".
 *
 * Claude picks what a monster does and narrates; this module does every
 * mechanical consequence in one call: dice for monsters, attack resolution
 * with conditions/cover, resistances on every damage path, death saves,
 * concentration, defeated monsters, condition durations. The Campaign State
 * MCP and the combat resolver (Player UI) both go through it, so a rule is
 * applied the same way whoever triggers it.
 */

import type { Database } from "better-sqlite3";
import type { AbilityName, PC, NPCInstance, CombatantStats, MonsterAttack, MonsterSaveAction } from "@archclaude/shared";
import { PCResourceDAL } from "./dal/pc-resources.js";
import { PCDAL } from "./dal/pcs.js";
import { CombatDAL } from "./dal/combats.js";
import { PCEquipmentDAL } from "./dal/pc-equipment.js";
import { hasCondition } from "./dal/conditions.js";
import { cryptoRng, rollDice, formatRoll, type Rng } from "./dice.js";
import {
  resolveAttack, resolveDamage, resolveSave, resolveRawSave,
  parseConditions, incapacitatingConditions, exhaustionEffects,
  type AttackResult, type DamageResult, type SaveResult, type Cover,
} from "./rules-calculator.js";

export type TargetKind = "pc" | "npc_instance";
export interface TargetRef { kind: TargetKind; id: number }

export interface Combatant {
  ref: TargetRef;
  name: string;
  ac: number;
  hp: number;
  max_hp: number;
  conditions: string[];
  resistances: string[];
  immunities: string[];
  vulnerabilities: string[];
  /** Dead PC or defeated monster. */
  out: boolean;
  /** Parsed stat block (monsters added from a template). */
  stats: CombatantStats | null;
}

export interface DamagePart { amount: number; type: string; magical?: boolean }

export interface DamageReport {
  target: string;
  ref: TargetRef;
  parts: DamageResult[];
  total: number;
  hp: number;
  max_hp: number;
  defeated: boolean;
  dropped_to_zero: boolean;
  died: boolean;
  concentration_dc: number | null;
  notes: string[];
}

export interface MonsterAttackReport {
  attacker: string;
  target: string;
  attack: string;
  d20: [number, number];
  result: AttackResult;
  damage_rolls: string[];
  damage?: DamageReport;
  lines: string[];
}

export interface AreaTargetInput {
  target: TargetRef;
  /** Player's d20 for PCs (required). Monsters: rolled by the engine if omitted. */
  d20?: number;
  second_d20?: number;
  /** Monster's save bonus from its stat block. */
  save_bonus?: number;
  advantage?: boolean;
  disadvantage?: boolean;
}

export interface AreaTargetReport {
  target: string;
  save: SaveResult;
  damage_taken: number;
  damage?: DamageReport;
  condition_applied?: string;
}

export class CombatEngine {
  readonly pcs: PCDAL;
  readonly combats: CombatDAL;
  readonly equipment: PCEquipmentDAL;
  readonly resources: PCResourceDAL;

  constructor(db: Database, private rng: Rng = cryptoRng) {
    this.pcs = new PCDAL(db);
    this.combats = new CombatDAL(db);
    this.equipment = new PCEquipmentDAL(db);
    this.resources = new PCResourceDAL(db);
  }

  /** A stored attack by name ("scimitar", "Bite"); lists the options when missing. */
  findAttack(c: Combatant, name: string): MonsterAttack {
    const attacks = c.stats?.attacks ?? [];
    const n = name.trim().toLowerCase();
    const found = attacks.find((a) => a.name.toLowerCase() === n) ?? attacks.find((a) => a.name.toLowerCase().startsWith(n));
    if (!found) {
      throw new Error(
        attacks.length
          ? `${c.name} has no attack "${name}". Attacks: ${attacks.map((a) => a.name).join(", ")}`
          : `${c.name} has no stored stat block: pass to_hit, damage and damage_type (or add it with template_key)`,
      );
    }
    return found;
  }

  findSaveAction(c: Combatant, name: string): MonsterSaveAction {
    const actions = c.stats?.save_actions ?? [];
    const n = name.trim().toLowerCase();
    const found = actions.find((a) => a.name.toLowerCase() === n) ?? actions.find((a) => a.name.toLowerCase().startsWith(n));
    if (!found) {
      throw new Error(
        actions.length
          ? `${c.name} has no save action "${name}". Has: ${actions.map((a) => a.name).join(", ")}`
          : `${c.name} has no stored save-based actions: pass ability, dc and damage yourself`,
      );
    }
    return found;
  }

  // ── Lookup ──

  /** A PC by name, else a monster in the active combat by display name (case-insensitive). */
  findTarget(name: string): TargetRef {
    const wanted = name.trim().toLowerCase();
    const pc = this.pcs.listAll().find((p) => p.name.toLowerCase() === wanted);
    if (pc) return { kind: "pc", id: pc.id };
    const combat = this.combats.getActive();
    const insts = combat ? this.combats.listInstances(combat.id) : [];
    const inst = insts.find((i) => i.display_name.toLowerCase() === wanted);
    if (inst) return { kind: "npc_instance", id: inst.id };
    const known = [...this.pcs.listActive().map((p) => p.name), ...insts.map((i) => i.display_name)];
    throw new Error(`No PC or combatant named "${name}". Known: ${known.join(", ") || "none"}`);
  }

  get(ref: TargetRef): Combatant {
    if (ref.kind === "pc") {
      const pc = this.pcs.getById(ref.id);
      if (!pc) throw new Error(`PC #${ref.id} not found`);
      return fromPC(pc);
    }
    const inst = this.combats.getInstance(ref.id);
    if (!inst) throw new Error(`Combatant #${ref.id} not found`);
    return fromInstance(inst);
  }

  /** Throws if the creature can't act (dead, defeated, stunned, unconscious...). */
  assertCanAct(ref: TargetRef): Combatant {
    const c = this.get(ref);
    if (c.out) throw new Error(`${c.name} is ${ref.kind === "pc" ? "dead" : "defeated"} and can't act`);
    const blockers = incapacitatingConditions(c.conditions);
    if (blockers.length) throw new Error(`${c.name} can't take actions (${blockers.join(", ")})`);
    return c;
  }

  // ── Damage ──

  /**
   * Applies damage from one source (an attack, a spell, a trap). Each part
   * goes through the target's immunities/resistances/vulnerabilities, then
   * the total is applied once (one concentration save per source).
   */
  dealDamage(target: TargetRef, parts: DamagePart[], opts: { critical?: boolean } = {}): DamageReport {
    const c = this.get(target);
    if (c.out) throw new Error(`${c.name} is already ${target.kind === "pc" ? "dead" : "defeated"}`);
    const resolved = parts.map((p) =>
      resolveDamage({
        damage_roll: p.amount,
        damage_bonus: 0,
        damage_type: p.type,
        is_critical: false,
        target_resistances: c.resistances,
        target_immunities: c.immunities,
        target_vulnerabilities: c.vulnerabilities,
        target_conditions: c.conditions,
        magical: p.magical,
      }),
    );
    const total = resolved.reduce((a, r) => a + r.final_damage, 0);
    const notes = resolved.flatMap((r) => r.notes.filter((n) => !n.startsWith("Critical hit")));

    if (target.kind === "pc") {
      const out = this.pcs.applyDamage(target.id, total, { critical: opts.critical });
      return {
        target: c.name, ref: target, parts: resolved, total,
        hp: out.pc.current_hp, max_hp: out.pc.max_hp, defeated: out.died,
        dropped_to_zero: out.dropped_to_zero, died: out.died, concentration_dc: out.concentration_dc,
        notes: [...notes, ...out.notes],
      };
    }
    const out = this.combats.applyDamage(target.id, total);
    if (out.defeated) notes.push(`${c.name} is defeated`);
    return {
      target: c.name, ref: target, parts: resolved, total,
      hp: out.instance.current_hp, max_hp: out.instance.max_hp, defeated: out.defeated,
      dropped_to_zero: out.defeated, died: out.defeated, concentration_dc: null, notes,
    };
  }

  heal(target: TargetRef, amount: number): Combatant {
    if (target.kind === "pc") this.pcs.applyHealing(target.id, amount);
    else this.combats.healInstance(target.id, amount);
    return this.get(target);
  }

  // ── Monster attacks ──

  /**
   * A monster attacks: the engine rolls the d20s and the damage, applies the
   * attacker's and target's conditions, cover, crits (auto-crit vs
   * paralyzed/unconscious within 5 ft), resistances, death save failures and
   * concentration — and writes the result.
   */
  monsterAttack(p: {
    attacker_id: number;
    target: TargetRef;
    attack_name: string;
    /** Omit to use the attack stored from the monster's stat block. */
    to_hit?: number;
    /** Damage dice with modifier, e.g. "1d6+2". */
    damage?: string;
    damage_type?: string;
    /** Extra damage riders, e.g. [{dice: "2d6", type: "poison"}]. */
    extra_damage?: { dice: string; type: string }[];
    /** Ranged attack (default: from the stored attack, else melee). */
    ranged?: boolean;
    magical?: boolean;
    advantage?: boolean;
    disadvantage?: boolean;
    within_5ft?: boolean;
    cover?: Cover;
    bonus?: number;
  }): MonsterAttackReport {
    const attacker = this.assertCanAct({ kind: "npc_instance", id: p.attacker_id });
    const target = this.get(p.target);
    if (target.out) throw new Error(`${target.name} is already ${p.target.kind === "pc" ? "dead" : "defeated"}`);

    const stored = p.to_hit === undefined || p.damage === undefined || p.damage_type === undefined ? this.findAttack(attacker, p.attack_name) : undefined;
    const toHit = p.to_hit ?? stored!.to_hit;
    const damage = p.damage ?? stored!.damage;
    const damageType = p.damage_type ?? stored!.damage_type;
    const extra = p.extra_damage ?? stored?.extra_damage;
    const ranged = p.ranged ?? (stored ? stored.ranged && !stored.melee : false);
    // Melee within 5 ft unless it's a reach attack (could be from farther) or ranged.
    const within5 = p.within_5ft ?? (ranged ? false : stored?.reach_ft && stored.reach_ft > 5 ? undefined : true);

    const d20: [number, number] = [this.rng(20), this.rng(20)];
    const result = resolveAttack({
      d20_roll: d20[0],
      second_d20_roll: d20[1],
      to_hit_modifier: toHit,
      target_ac: target.ac,
      attacker_conditions: attacker.conditions,
      target_conditions: target.conditions,
      has_advantage: p.advantage,
      has_disadvantage: p.disadvantage,
      within_5ft: within5,
      cover: p.cover,
      bonus: p.bonus,
    });

    const rollText = result.advantage || result.disadvantage
      ? `d20 [${d20[0]}, ${d20[1]}] → ${result.roll}`
      : `d20 ${result.roll}`;
    const lines = [
      `${attacker.name} → ${target.name} (${p.attack_name}): ${rollText} + ${result.modifier} = ${result.total} vs AC ${result.target_ac} — ${
        result.critical ? "CRITICAL HIT" : result.hit ? "HIT" : result.critical_miss ? "natural 1, miss" : "miss"
      }`,
    ];
    if (result.notes.length) lines.push(`Notes: ${result.notes.join("; ")}`);

    const report: MonsterAttackReport = {
      attacker: attacker.name, target: target.name, attack: stored?.name ?? p.attack_name, d20, result, damage_rolls: [], lines,
    };
    if (!result.hit) return report;
    if (!damage) {
      if (stored?.rider) lines.push(`On hit (you adjudicate): ${stored.rider}`);
      return report;
    }

    const rolls = [
      { roll: rollDice(damage, { critical: result.critical, rng: this.rng }), type: damageType },
      ...(extra ?? []).map((e) => ({ roll: rollDice(e.dice, { critical: result.critical, rng: this.rng }), type: e.type })),
    ];
    report.damage_rolls = rolls.map((r) => `${formatRoll(r.roll)} ${r.type}`);
    lines.push(`Damage: ${report.damage_rolls.join(" + ")}`);
    report.damage = this.dealDamage(
      p.target,
      rolls.map((r) => ({ amount: r.roll.total, type: r.type, magical: p.magical })),
      { critical: result.critical },
    );
    lines.push(...damageLines(report.damage));
    if (stored?.rider && !report.damage.died) lines.push(`On hit (you adjudicate): ${stored.rider}`);
    return report;
  }

  // ── Area effects / save-for-damage ──

  /**
   * One effect that makes several creatures save (Fireball, a dragon's
   * breath, a trap): rolls monsters' saves, uses the players' d20s for PCs,
   * rolls the damage once if no total is given, halves on a success when the
   * effect says so, then applies damage (with resistances) and an optional
   * condition on a failed save.
   */
  areaEffect(p: {
    targets: AreaTargetInput[];
    /** A monster using one of its stored save actions (breath weapon...): fills ability, dc, damage, half, condition. */
    source?: TargetRef;
    action?: string;
    ability?: AbilityName;
    dc?: number;
    /** Damage already rolled (e.g. by the player casting it)... */
    damage_total?: number;
    /** ...or dice for the engine to roll once for everyone. */
    damage_dice?: string;
    damage_type?: string;
    half_on_save?: boolean;
    condition_on_fail?: string;
  }): { damage_roll?: string; damage_amount: number; results: AreaTargetReport[]; lines: string[] } {
    if (p.action) {
      if (!p.source) throw new Error("action needs source (the monster using it)");
      const src = this.assertCanAct(p.source);
      const a = this.findSaveAction(src, p.action);
      p = {
        ...p,
        ability: p.ability ?? a.ability,
        dc: p.dc ?? a.dc,
        damage_dice: p.damage_total === undefined ? p.damage_dice ?? a.damage : p.damage_dice,
        damage_type: p.damage_type ?? a.damage_type,
        half_on_save: p.half_on_save ?? a.half_on_save,
        condition_on_fail: p.condition_on_fail ?? a.condition,
      };
    }
    if (!p.ability || p.dc === undefined) throw new Error("ability and dc are required (or a stored action with source)");
    const ability = p.ability;
    const dc = p.dc;
    const missing = p.targets
      .filter((t) => t.target.kind === "pc" && t.d20 === undefined)
      .map((t) => this.get(t.target).name);
    if (missing.length) throw new Error(`Ask ${missing.join(", ")} to roll a ${ability.toUpperCase()} save (d20) and pass it as d20`);
    if ((p.damage_total !== undefined || p.damage_dice) && !p.damage_type) throw new Error("damage_type is required with damage");

    let damageAmount = p.damage_total ?? 0;
    let damageRoll: string | undefined;
    if (p.damage_total === undefined && p.damage_dice) {
      const r = rollDice(p.damage_dice, { rng: this.rng });
      damageAmount = r.total;
      damageRoll = formatRoll(r);
    }
    const lines = [
      `${ability.toUpperCase()} save DC ${dc}${damageAmount || damageRoll ? ` — ${damageRoll ?? damageAmount} ${p.damage_type ?? ""} damage${p.half_on_save ? ", half on a success" : ""}` : ""}`,
    ];

    const results: AreaTargetReport[] = [];
    for (const t of p.targets) {
      const c = this.get(t.target);
      if (c.out) {
        lines.push(`${c.name}: already ${t.target.kind === "pc" ? "dead" : "defeated"}, skipped`);
        continue;
      }
      let save: SaveResult;
      if (t.target.kind === "pc") {
        const pc = this.pcs.getById(t.target.id)!;
        save = resolveSave({
          d20_roll: t.d20!, second_d20_roll: t.second_d20, ability, pc,
          proficient_saves: this.equipment.listSaveProficiencies(pc.id), dc,
          active_conditions: c.conditions, has_advantage: t.advantage, has_disadvantage: t.disadvantage,
        });
      } else {
        const first = t.d20 ?? this.rng(20);
        const second = t.d20 === undefined ? this.rng(20) : t.second_d20;
        const bonus = t.save_bonus ?? c.stats?.saves[ability];
        save = resolveRawSave({
          d20_roll: first, second_d20_roll: second, ability, bonus: bonus ?? 0, dc,
          active_conditions: c.conditions, has_advantage: t.advantage, has_disadvantage: t.disadvantage,
        });
        if (bonus === undefined) save.notes.push("No save_bonus given and no stat block: used +0");
      }

      const taken = save.success ? (p.half_on_save ? Math.floor(damageAmount / 2) : 0) : damageAmount;
      const report: AreaTargetReport = { target: c.name, save, damage_taken: taken };
      let line = `${c.name}: ${save.roll} + ${save.modifier} = ${save.total} → ${save.auto_fail ? "AUTO-FAIL" : save.success ? "success" : "failure"}`;
      if (save.notes.length) line += ` (${save.notes.join("; ")})`;
      lines.push(line);
      if (taken > 0 && p.damage_type) {
        report.damage = this.dealDamage(t.target, [{ amount: taken, type: p.damage_type }]);
        lines.push(...damageLines(report.damage).map((l) => `  ${l}`));
      }
      const immune = p.condition_on_fail && c.stats?.condition_immunities.includes(p.condition_on_fail.split(":")[0].toLowerCase());
      if (!save.success && p.condition_on_fail && immune) lines.push(`  ${c.name} is immune to ${p.condition_on_fail.split(":")[0]}`);
      if (!save.success && p.condition_on_fail && !immune && !report.damage?.died) {
        const notes = this.addCondition(t.target, p.condition_on_fail);
        report.condition_applied = p.condition_on_fail;
        lines.push(`  ${c.name} is now ${p.condition_on_fail}`, ...notes.map((n) => `  ${n}`));
      }
      results.push(report);
    }
    return { damage_roll: damageRoll, damage_amount: damageAmount, results, lines };
  }

  // ── Class resources ──

  /**
   * Spends a limited-use feature (Channel Divinity, Ki...) or points from a
   * pool (Lay on Hands HP). With heal_target, the amount heals that creature.
   */
  useResource(pc: TargetRef, resource: string, amount = 1, healTarget?: TargetRef): string[] {
    if (pc.kind !== "pc") throw new Error("Resources are tracked for PCs only");
    const user = this.assertCanAct(pc);
    if (healTarget) {
      const t = this.get(healTarget);
      if (t.out) throw new Error(`${t.name} is ${healTarget.kind === "pc" ? "dead" : "defeated"}: healing has no effect`);
    }
    const r = this.resources.use(pc.id, resource, amount);
    const lines = [`${user.name} uses ${r.name}${amount > 1 ? ` (${amount})` : ""}: ${r.current}/${r.max} left`];
    if (healTarget) {
      const before = this.get(healTarget);
      const after = this.heal(healTarget, amount);
      lines.push(`${after.name} heals ${after.hp - before.hp}. HP: ${after.hp}/${after.max_hp}`);
    }
    return lines;
  }

  // ── Conditions ──

  addCondition(target: TargetRef, condition: string): string[] {
    if (target.kind === "pc") return this.pcs.addCondition(target.id, condition).notes;
    this.combats.addCondition(target.id, condition);
    return [];
  }

  removeCondition(target: TargetRef, name: string): void {
    if (target.kind === "pc") this.pcs.removeCondition(target.id, name);
    else this.combats.removeCondition(target.id, name);
  }

  // ── Turns ──

  /**
   * Start-of-turn bookkeeping for whoever's turn it is: ticks condition
   * durations and says what that creature must or can't do.
   */
  startTurn(target: TargetRef): { expired: string[]; notes: string[]; needs_death_save: boolean } {
    const ticked = target.kind === "pc" ? this.pcs.tickConditions(target.id) : this.combats.tickConditions(target.id);
    const c = this.get(target);
    const notes: string[] = [];
    if (ticked.removed.length) notes.push(`Expired: ${ticked.removed.join(", ")}`);
    let needsDeathSave = false;
    if (target.kind === "pc" && c.hp === 0 && !c.out) {
      if (hasCondition(c.conditions, "stable")) notes.push(`${c.name} is stable at 0 HP: no death save, no actions`);
      else {
        needsDeathSave = true;
        notes.push(`${c.name} is dying: ask for a death save (d20) and call death_save`);
      }
    } else {
      const blockers = incapacitatingConditions(c.conditions);
      if (blockers.length) notes.push(`${c.name} can't take actions or reactions (${blockers.join(", ")})`);
      const ex = exhaustionEffects(c.conditions);
      if (ex.level) notes.push(`Exhaustion ${ex.level}: speed ×${ex.speed_factor}${ex.check_disadvantage ? ", disadvantage on checks" : ""}${ex.attack_save_disadvantage ? ", attacks and saves" : ""}`);
    }
    if (c.conditions.length) notes.push(`Conditions: ${c.conditions.join(", ")}`);
    return { expired: ticked.removed, notes, needs_death_save: needsDeathSave };
  }
}

export function damageLines(d: DamageReport): string[] {
  const lines = [`${d.target} takes ${d.total} damage → HP ${d.hp}/${d.max_hp}`];
  lines.push(...d.notes);
  if (d.concentration_dc) lines.push(`→ ${d.target} must make a CON save DC ${d.concentration_dc} to keep concentration (player rolls; then resolve_save)`);
  return lines;
}

function fromPC(pc: PC): Combatant {
  return {
    ref: { kind: "pc", id: pc.id },
    name: pc.name,
    ac: pc.ac,
    hp: pc.current_hp,
    max_hp: pc.max_hp,
    conditions: parseConditions(pc.conditions_json),
    resistances: pc.resistances_json ?? [],
    immunities: pc.immunities_json ?? [],
    vulnerabilities: [],
    out: hasCondition(pc.conditions_json, "dead"),
    stats: null,
  };
}

function fromInstance(inst: NPCInstance): Combatant {
  return {
    ref: { kind: "npc_instance", id: inst.id },
    name: inst.display_name,
    ac: inst.ac,
    hp: inst.current_hp,
    max_hp: inst.max_hp,
    conditions: parseConditions(inst.conditions_json),
    resistances: inst.resistances_json ?? [],
    immunities: inst.immunities_json ?? [],
    vulnerabilities: inst.vulnerabilities_json ?? [],
    out: inst.defeated,
    stats: inst.stats_json,
  };
}
