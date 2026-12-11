import type { Database } from "better-sqlite3";
import type { PC, Senses, Saves, SpellSlots } from "@archclaude/shared";
import { fromJson, toJson, toBool, fromBool } from "./json-helpers.js";
import { conditionKey, hasCondition, withCondition, withoutCondition, tickConditionList } from "./conditions.js";
import { CONDITION_EFFECTS, exhaustionEffects, exhaustionLevel, parseConditions } from "../rules-calculator.js";
import { PCResourceDAL } from "./pc-resources.js";

/** Hit dice the PC has left (all of them, = level, until some are spent). */
export function hitDiceLeft(pc: PC): number {
  return Math.min(pc.level, pc.hit_dice_current ?? pc.level);
}

function hitDieSides(pc: PC): number | null {
  const m = (pc.hit_die ?? "").match(/d(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

interface PCRow {
  id: number;
  name: string;
  player_name: string | null;
  class: string | null;
  subclass: string | null;
  level: number;
  max_hp: number;
  current_hp: number;
  temp_hp: number;
  ac: number;
  initiative_bonus: number;
  speed_walk: number;
  speed_fly: number;
  speed_swim: number;
  senses_json: string | null;
  saves_json: string | null;
  spell_slots_json: string | null;
  resistances_json: string | null;
  immunities_json: string | null;
  conditions_json: string | null;
  dossier_file: string | null;
  voice_profile: string | null;
  active: number;
  notes: string | null;
  death_save_successes: number;
  death_save_failures: number;
  concentrating_on: string | null;
  str: number;
  dex: number;
  con: number;
  int: number;
  wis: number;
  cha: number;
  proficiency_bonus: number;
  hit_die: string | null;
  hit_dice_current: number | null;
}

function rowToPC(row: PCRow): PC {
  return {
    ...row,
    senses_json: fromJson<Senses>(row.senses_json),
    saves_json: fromJson<Saves>(row.saves_json),
    spell_slots_json: fromJson<SpellSlots>(row.spell_slots_json),
    resistances_json: fromJson<string[]>(row.resistances_json),
    immunities_json: fromJson<string[]>(row.immunities_json),
    conditions_json: fromJson<string[]>(row.conditions_json),
    active: toBool(row.active),
  };
}

const LONG_REST_CLEARS = new Set(["unconscious", "stable", "dying"]);

export interface DamageOutcome {
  pc: PC;
  hp_damage: number;
  temp_absorbed: number;
  dropped_to_zero: boolean;
  died: boolean;
  /** CON save DC to keep concentration, or null if not needed. */
  concentration_dc: number | null;
  notes: string[];
}

export interface DeathSaveOutcome {
  pc: PC;
  result: "success" | "failure" | "nat20" | "nat1";
  stable: boolean;
  dead: boolean;
  regained_hp: boolean;
  notes: string[];
}

/** HP maximum after exhaustion 4+ (halved). */
export function effectiveMaxHp(pc: PC): number {
  return exhaustionEffects(parseConditions(pc.conditions_json)).hp_max_halved ? Math.floor(pc.max_hp / 2) : pc.max_hp;
}

export class PCDAL {
  private resources: PCResourceDAL;
  constructor(private db: Database) {
    this.resources = new PCResourceDAL(db);
  }

  getById(id: number): PC | undefined {
    const row = this.db.prepare("SELECT * FROM pcs WHERE id = ?").get(id) as
      | PCRow
      | undefined;
    return row ? rowToPC(row) : undefined;
  }

  getByName(name: string): PC | undefined {
    const row = this.db
      .prepare("SELECT * FROM pcs WHERE name = ?")
      .get(name) as PCRow | undefined;
    return row ? rowToPC(row) : undefined;
  }

  listActive(): PC[] {
    return (
      this.db.prepare("SELECT * FROM pcs WHERE active = 1").all() as PCRow[]
    ).map(rowToPC);
  }

  listAll(): PC[] {
    return (this.db.prepare("SELECT * FROM pcs").all() as PCRow[]).map(rowToPC);
  }

  create(data: {
    name: string;
    player_name?: string;
    class?: string;
    subclass?: string;
    level: number;
    max_hp: number;
    current_hp: number;
    ac: number;
    initiative_bonus?: number;
    speed_walk?: number;
    senses_json?: Senses;
    saves_json?: Saves;
    dossier_file?: string;
  }): PC {
    const info = this.db
      .prepare(
        `INSERT INTO pcs (name, player_name, class, subclass, level, max_hp, current_hp, ac,
         initiative_bonus, speed_walk, senses_json, saves_json, dossier_file)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        data.name,
        data.player_name ?? null,
        data.class ?? null,
        data.subclass ?? null,
        data.level,
        data.max_hp,
        data.current_hp,
        data.ac,
        data.initiative_bonus ?? 0,
        data.speed_walk ?? 30,
        toJson(data.senses_json),
        toJson(data.saves_json),
        data.dossier_file ?? null,
      );
    return this.getById(info.lastInsertRowid as number)!;
  }

  update(id: number, fields: Partial<Omit<PC, "id">>): PC {
    const sets: string[] = [];
    const values: unknown[] = [];

    const simple: (keyof Omit<PC, "id" | "active" | "senses_json" | "saves_json" | "spell_slots_json" | "resistances_json" | "immunities_json" | "conditions_json">)[] = [
      "name", "player_name", "class", "subclass", "level",
      "max_hp", "current_hp", "temp_hp", "ac", "initiative_bonus",
      "speed_walk", "speed_fly", "speed_swim", "dossier_file",
      "voice_profile", "notes",
      "str", "dex", "con", "int", "wis", "cha", "proficiency_bonus",
      "death_save_successes", "death_save_failures", "concentrating_on",
      "hit_die", "hit_dice_current",
    ];

    for (const key of simple) {
      // concentrating_on may be explicitly set to null to clear it
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(fields[key]);
      }
    }

    const jsonFields: (keyof Pick<PC, "senses_json" | "saves_json" | "spell_slots_json" | "resistances_json" | "immunities_json" | "conditions_json">)[] = [
      "senses_json", "saves_json", "spell_slots_json",
      "resistances_json", "immunities_json", "conditions_json",
    ];

    for (const key of jsonFields) {
      if (fields[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(toJson(fields[key]));
      }
    }

    if (fields.active !== undefined) {
      sets.push("active = ?");
      values.push(fromBool(fields.active));
    }

    if (sets.length > 0) {
      values.push(id);
      this.db
        .prepare(`UPDATE pcs SET ${sets.join(", ")} WHERE id = ?`)
        .run(...values);
    }
    return this.getById(id)!;
  }

  delete(id: number): boolean {
    return this.db.prepare("DELETE FROM pcs WHERE id = ?").run(id).changes > 0;
  }

  // ── Damage & healing (5e rules) ──

  /**
   * Applies damage that has already been through resistance/immunity.
   * Temp HP absorbs first. Dropping to 0 adds "unconscious" (or kills on
   * massive damage: leftover damage >= max HP). Damage while already at 0 HP
   * is a death save failure (two on a critical). If concentrating, returns
   * the CON save DC the player must make.
   */
  applyDamage(id: number, amount: number, opts: { critical?: boolean } = {}): DamageOutcome {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    const notes: string[] = [];

    if (hasCondition(pc.conditions_json, "dead")) throw new Error(`${pc.name} is dead`);
    let remaining = Math.max(0, Math.floor(amount));
    const absorbed = Math.min(pc.temp_hp, remaining);
    remaining -= absorbed;
    if (absorbed > 0) notes.push(`${absorbed} absorbed by temp HP`);

    const conditions = [...(pc.conditions_json ?? [])];
    const has = (c: string) => hasCondition(conditions, c);
    // A stable creature that takes damage starts dying again from scratch.
    const wasStable = has("stable") && remaining > 0;
    let deathSaveFailures = wasStable ? 0 : pc.death_save_failures;
    let died = false;
    let droppedToZero = false;
    let newHp = pc.current_hp;

    if (remaining > 0 && pc.current_hp === 0) {
      deathSaveFailures += opts.critical ? 2 : 1;
      notes.push(`Damage at 0 HP: ${opts.critical ? 2 : 1} death save failure(s)`);
      if (remaining >= pc.max_hp) died = true;
    } else if (remaining > 0) {
      newHp = Math.max(0, pc.current_hp - remaining);
      if (newHp === 0) {
        droppedToZero = true;
        const overflow = remaining - pc.current_hp;
        if (overflow >= pc.max_hp) {
          died = true;
          notes.push(`Massive damage (${overflow} past 0 ≥ max HP ${pc.max_hp}): instant death`);
        } else {
          notes.push("Drops to 0 HP: unconscious, making death saves");
        }
      }
    }
    if (deathSaveFailures >= 3) died = true;

    if ((droppedToZero || pc.current_hp === 0) && !has("unconscious") && !died) conditions.push("unconscious");
    const filtered = wasStable ? withoutCondition(conditions, "stable") : conditions;
    if (died) {
      if (!filtered.includes("dead")) filtered.push("dead");
      notes.push(`${pc.name} is dead`);
    }

    let concentration_dc: number | null = null;
    let concentrating_on = pc.concentrating_on;
    // Damage absorbed by temp HP still counts as taking damage.
    const taken = Math.max(0, Math.floor(amount));
    if (pc.concentrating_on && taken > 0) {
      if (newHp === 0 || died) {
        notes.push(`Concentration on ${pc.concentrating_on} ends (incapacitated)`);
        concentrating_on = null;
      } else {
        concentration_dc = Math.min(30, Math.max(10, Math.floor(taken / 2)));
        notes.push(`Concentrating on ${pc.concentrating_on}: CON save DC ${concentration_dc}`);
      }
    }

    const updated = this.update(id, {
      current_hp: newHp,
      temp_hp: pc.temp_hp - absorbed,
      conditions_json: filtered,
      death_save_failures: Math.min(3, deathSaveFailures),
      ...(wasStable ? { death_save_successes: 0 } : {}),
      concentrating_on,
    });
    return { pc: updated, hp_damage: remaining, temp_absorbed: absorbed, dropped_to_zero: droppedToZero, died, concentration_dc, notes };
  }

  /** Heals (capped at max HP). Healing from 0 HP wakes the PC and resets death saves. */
  applyHealing(id: number, amount: number): PC {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    if (hasCondition(pc.conditions_json, "dead")) return pc;
    const newHp = Math.min(effectiveMaxHp(pc), pc.current_hp + Math.max(0, Math.floor(amount)));
    const fields: Partial<PC> = { current_hp: newHp };
    if (pc.current_hp === 0 && newHp > 0) {
      fields.conditions_json = (pc.conditions_json ?? []).filter(
        (c) => !LONG_REST_CLEARS.has(conditionKey(c)),
      );
      fields.death_save_successes = 0;
      fields.death_save_failures = 0;
    }
    return this.update(id, fields);
  }

  // ── Conditions ──

  /**
   * Adds a condition (replacing one with the same name). Incapacitating
   * conditions end concentration; exhaustion 6 kills.
   */
  addCondition(id: number, condition: string): { pc: PC; notes: string[] } {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    const notes: string[] = [];
    let conditions = withCondition(pc.conditions_json, condition);
    const key = conditionKey(condition);
    const fields: Partial<PC> = {};
    if (pc.concentrating_on && (CONDITION_EFFECTS[key]?.cant_take_actions || key === "dead")) {
      notes.push(`Concentration on ${pc.concentrating_on} ends (${key})`);
      fields.concentrating_on = null;
    }
    if (key === "exhaustion" && exhaustionLevel(parseConditions(conditions)) >= 6) {
      conditions = withCondition(conditions, "dead");
      notes.push(`Exhaustion 6: ${pc.name} dies`);
      fields.concentrating_on = null;
    }
    if (key === "exhaustion" && exhaustionEffects(parseConditions(conditions)).hp_max_halved) {
      const cap = Math.floor(pc.max_hp / 2);
      if (pc.current_hp > cap) {
        fields.current_hp = cap;
        notes.push(`Exhaustion 4+: HP maximum halved (HP ${pc.current_hp} → ${cap})`);
      }
    }
    fields.conditions_json = conditions;
    return { pc: this.update(id, fields), notes };
  }

  removeCondition(id: number, name: string): PC {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    return this.update(id, { conditions_json: withoutCondition(pc.conditions_json, name) });
  }

  // ── Death saves ──

  /**
   * A death saving throw from the player's d20 (5e): 10+ success, nat 20
   * regains 1 HP, nat 1 is two failures; 3 successes = stable, 3 failures = dead.
   */
  deathSave(id: number, d20: number): DeathSaveOutcome {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    if (hasCondition(pc.conditions_json, "dead")) throw new Error(`${pc.name} is dead`);
    if (pc.current_hp > 0) throw new Error(`${pc.name} is at ${pc.current_hp} HP and doesn't make death saves`);
    if (hasCondition(pc.conditions_json, "stable")) throw new Error(`${pc.name} is stable and doesn't make death saves`);
    if (!Number.isInteger(d20) || d20 < 1 || d20 > 20) throw new Error("d20 must be 1-20");

    if (d20 === 20) {
      const healed = this.applyHealing(id, 1);
      return { pc: healed, result: "nat20", stable: false, dead: false, regained_hp: true, notes: [`Natural 20: ${pc.name} regains 1 HP and wakes up`] };
    }
    const result = d20 === 1 ? "nat1" : d20 >= 10 ? "success" : "failure";
    const updated = result === "success" ? this.recordDeathSave(id, true) : this.recordDeathSave(id, false, result === "nat1" ? 2 : 1);
    const dead = hasCondition(updated.conditions_json, "dead");
    const stable = hasCondition(updated.conditions_json, "stable");
    const notes = [`Death saves: ${updated.death_save_successes} success, ${updated.death_save_failures} failure`];
    if (result === "nat1") notes.unshift("Natural 1: two failures");
    if (dead) notes.push(`${pc.name} dies`);
    if (stable) notes.push(`${pc.name} is stable (unconscious at 0 HP, no more death saves)`);
    return { pc: updated, result, stable, dead, regained_hp: false, notes };
  }

  /** Records a success or failure(s); marks stable at 3 successes and dead at 3 failures. */
  recordDeathSave(id: number, success: boolean, count = 1): PC {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    const successes = Math.min(3, pc.death_save_successes + (success ? count : 0));
    const failures = Math.min(3, pc.death_save_failures + (success ? 0 : count));
    let conditions = pc.conditions_json ?? [];
    if (failures >= 3) {
      conditions = withCondition(withoutCondition(conditions, "stable"), "dead");
    } else if (successes >= 3) {
      conditions = withCondition(conditions, "stable");
    }
    return this.update(id, {
      death_save_successes: successes,
      death_save_failures: failures,
      conditions_json: conditions,
      ...(failures >= 3 ? { concentrating_on: null } : {}),
    });
  }

  resetDeathSaves(id: number): PC {
    this.db
      .prepare("UPDATE pcs SET death_save_successes = 0, death_save_failures = 0 WHERE id = ?")
      .run(id);
    return this.getById(id)!;
  }

  // ── Rest mechanics ──

  /**
   * Long rest (5e 2014): needs at least 1 HP. Restores HP and spell slots,
   * reduces exhaustion by 1, ends concentration. Doesn't cure other
   * conditions. Regains half the hit dice and every rest resource.
   */
  longRest(id: number): { pc: PC; notes: string[] } {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    if (hasCondition(pc.conditions_json, "dead")) throw new Error(`${pc.name} is dead`);
    if (pc.current_hp <= 0) throw new Error(`${pc.name} is at 0 HP: a creature needs at least 1 HP to benefit from a long rest`);
    const notes: string[] = [];

    let conditions = (pc.conditions_json ?? []).filter((c) => !LONG_REST_CLEARS.has(conditionKey(c)));
    const exhaustion = exhaustionLevel(parseConditions(conditions));
    if (exhaustion > 0) {
      conditions = exhaustion === 1 ? withoutCondition(conditions, "exhaustion") : withCondition(conditions, `exhaustion-${exhaustion - 1}`);
      notes.push(`Exhaustion ${exhaustion} → ${exhaustion - 1} (requires food and water)`);
    }
    const updates: Partial<PC> = {
      temp_hp: 0,
      death_save_successes: 0,
      death_save_failures: 0,
      conditions_json: conditions,
      concentrating_on: null,
    };
    updates.current_hp = effectiveMaxHp({ ...pc, conditions_json: conditions });

    if (pc.spell_slots_json) {
      updates.spell_slots_json = {
        max: pc.spell_slots_json.max,
        current: { ...pc.spell_slots_json.max },
      };
    }

    // Regain spent hit dice up to half the total (minimum 1).
    const left = hitDiceLeft(pc);
    if (left < pc.level) {
      const regained = Math.min(pc.level - left, Math.max(1, Math.floor(pc.level / 2)));
      updates.hit_dice_current = left + regained;
      notes.push(`Hit dice: ${left} → ${left + regained} of ${pc.level}`);
    }
    const restored = this.resources.restore(id, "long");
    if (restored.length) notes.push(`Restored: ${restored.map((r) => `${r.name} (${r.max})`).join(", ")}`);

    return { pc: this.update(id, updates), notes };
  }

  /**
   * Short rest (5e 2014): the player rolls any number of hit dice they have
   * left; each heals its roll + CON modifier (min 0). Restores short-rest
   * resources, and warlock pact slots.
   */
  shortRest(id: number, hitDiceRolls: number[] = []): { pc: PC; healed: number; notes: string[] } {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    if (hasCondition(pc.conditions_json, "dead")) throw new Error(`${pc.name} is dead`);
    const notes: string[] = [];
    const left = hitDiceLeft(pc);
    if (hitDiceRolls.length > left) throw new Error(`${pc.name} has only ${left} hit dice left (${pc.level} total)`);
    const sides = hitDieSides(pc);
    for (const r of hitDiceRolls) {
      if (!Number.isInteger(r) || r < 1 || (sides !== null && r > sides)) {
        throw new Error(`Invalid hit die roll ${r}${sides ? ` (1-${sides} on a ${pc.hit_die})` : ""}`);
      }
    }
    if (hitDiceRolls.length && pc.current_hp === 0) notes.push("At 0 HP: spending hit dice still heals");
    const con = Math.floor((pc.con - 10) / 2);
    const healing = hitDiceRolls.reduce((sum, r) => sum + Math.max(0, r + con), 0);
    const before = pc.current_hp;
    const fields: Partial<PC> = {};
    if (hitDiceRolls.length) {
      fields.hit_dice_current = left - hitDiceRolls.length;
      notes.push(`Spent ${hitDiceRolls.length} hit dice [${hitDiceRolls.join(", ")}] ${con >= 0 ? "+" : ""}${con} CON each → ${healing} HP; ${left - hitDiceRolls.length} left`);
    }
    if ((pc.class ?? "").toLowerCase() === "warlock" && pc.spell_slots_json) {
      fields.spell_slots_json = { max: pc.spell_slots_json.max, current: { ...pc.spell_slots_json.max } };
      notes.push("Pact Magic slots restored");
    }
    this.update(id, fields);
    const healed = healing > 0 ? this.applyHealing(id, healing) : this.getById(id)!;
    const restored = this.resources.restore(id, "short");
    if (restored.length) notes.push(`Restored: ${restored.map((r) => `${r.name} (${r.max})`).join(", ")}`);
    return { pc: healed, healed: healed.current_hp - before, notes };
  }

  /**
   * Wizard Arcane Recovery (2014): once per day after a short rest, recover
   * expended slots totalling up to half the wizard level (rounded up), none
   * of 6th level or higher.
   */
  arcaneRecovery(id: number, slots: Record<string, number>): { pc: PC; notes: string[] } {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    const budget = Math.ceil(pc.level / 2);
    const cur = { ...(pc.spell_slots_json?.current ?? {}) };
    const max = pc.spell_slots_json?.max ?? {};
    let total = 0;
    for (const [lvl, n] of Object.entries(slots)) {
      const l = parseInt(lvl, 10);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid count for level ${lvl}`);
      if (l >= 6) throw new Error("Arcane Recovery can't recover slots of 6th level or higher");
      if ((cur[lvl] ?? 0) + n > (max[lvl] ?? 0)) throw new Error(`Only ${(max[lvl] ?? 0) - (cur[lvl] ?? 0)} level ${lvl} slots are spent`);
      total += l * n;
      cur[lvl] = (cur[lvl] ?? 0) + n;
    }
    if (total > budget) throw new Error(`Arcane Recovery recovers up to ${budget} slot levels at level ${pc.level} (asked for ${total})`);
    this.resources.use(id, "arcane_recovery");
    const updated = this.update(id, { spell_slots_json: { max, current: cur } });
    return { pc: updated, notes: [`Recovered ${total} slot levels. Slots: ${JSON.stringify(cur)}`] };
  }

  // ── Condition tick (for round-based durations) ──

  tickConditions(id: number): { removed: string[]; remaining: string[] } {
    const pc = this.getById(id);
    if (!pc || !pc.conditions_json) return { removed: [], remaining: [] };
    const out = tickConditionList(pc.conditions_json);
    this.update(id, { conditions_json: out.remaining });
    return out;
  }
}
