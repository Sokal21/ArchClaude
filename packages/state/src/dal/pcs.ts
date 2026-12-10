import type { Database } from "better-sqlite3";
import type { PC, Senses, Saves, SpellSlots } from "@archclaude/shared";
import { fromJson, toJson, toBool, fromBool } from "./json-helpers.js";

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

export class PCDAL {
  constructor(private db: Database) {}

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

    let remaining = Math.max(0, Math.floor(amount));
    const absorbed = Math.min(pc.temp_hp, remaining);
    remaining -= absorbed;
    if (absorbed > 0) notes.push(`${absorbed} absorbed by temp HP`);

    const conditions = [...(pc.conditions_json ?? [])];
    const has = (c: string) => conditions.some((x) => x.split(":")[0] === c);
    let deathSaveFailures = pc.death_save_failures;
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
    const filtered = conditions.filter((c) => c.split(":")[0] !== "stable");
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
      concentrating_on,
    });
    return { pc: updated, hp_damage: remaining, temp_absorbed: absorbed, dropped_to_zero: droppedToZero, died, concentration_dc, notes };
  }

  /** Heals (capped at max HP). Healing from 0 HP wakes the PC and resets death saves. */
  applyHealing(id: number, amount: number): PC {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    if ((pc.conditions_json ?? []).includes("dead")) return pc;
    const newHp = Math.min(pc.max_hp, pc.current_hp + Math.max(0, Math.floor(amount)));
    const fields: Partial<PC> = { current_hp: newHp };
    if (pc.current_hp === 0 && newHp > 0) {
      fields.conditions_json = (pc.conditions_json ?? []).filter(
        (c) => !LONG_REST_CLEARS.has(c.split(":")[0]),
      );
      fields.death_save_successes = 0;
      fields.death_save_failures = 0;
    }
    return this.update(id, fields);
  }

  // ── Death saves ──

  recordDeathSave(id: number, success: boolean): PC {
    const field = success ? "death_save_successes" : "death_save_failures";
    this.db.prepare(`UPDATE pcs SET ${field} = ${field} + 1 WHERE id = ?`).run(id);
    return this.getById(id)!;
  }

  resetDeathSaves(id: number): PC {
    this.db
      .prepare("UPDATE pcs SET death_save_successes = 0, death_save_failures = 0 WHERE id = ?")
      .run(id);
    return this.getById(id)!;
  }

  // ── Rest mechanics ──

  longRest(id: number): PC {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);

    const updates: Partial<PC> = {
      current_hp: pc.max_hp,
      temp_hp: 0,
      death_save_successes: 0,
      death_save_failures: 0,
      // 5e: a long rest doesn't cure conditions in general. Only drop the
      // ones tied to being at 0 HP, since HP is restored.
      conditions_json: (pc.conditions_json ?? []).filter(
        (c) => !LONG_REST_CLEARS.has(c.split(":")[0].toLowerCase()),
      ),
      concentrating_on: null,
    };

    // Reset spell slots to max
    if (pc.spell_slots_json) {
      updates.spell_slots_json = {
        max: pc.spell_slots_json.max,
        current: { ...pc.spell_slots_json.max },
      };
    }

    return this.update(id, updates);
  }

  shortRest(id: number, hitDiceHealing: number): PC {
    const pc = this.getById(id);
    if (!pc) throw new Error(`PC ${id} not found`);
    const newHp = Math.min(pc.max_hp, pc.current_hp + hitDiceHealing);
    return this.update(id, { current_hp: newHp });
  }

  // ── Condition tick (for round-based durations) ──

  tickConditions(id: number): { removed: string[]; remaining: string[] } {
    const pc = this.getById(id);
    if (!pc || !pc.conditions_json) return { removed: [], remaining: [] };

    const removed: string[] = [];
    const remaining: string[] = [];

    for (const condition of pc.conditions_json) {
      const parts = condition.split(":");
      const duration = parts.length === 2 ? Number(parts[1]) : NaN;
      if (Number.isInteger(duration)) {
        if (duration <= 1) {
          removed.push(parts[0]);
        } else {
          remaining.push(`${parts[0]}:${duration - 1}`);
        }
      } else {
        // No duration — permanent until removed
        remaining.push(condition);
      }
    }

    this.update(id, { conditions_json: remaining });
    return { removed, remaining };
  }
}
