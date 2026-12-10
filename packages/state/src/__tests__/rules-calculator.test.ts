import { describe, it, expect } from "vitest";
import type { PC } from "@archclaude/shared";
import {
  resolveAttack, resolveDamage, resolveSave, resolveCheck, exhaustionLevel, abilityModifier,
} from "../rules-calculator.js";

const pc = {
  name: "Kira", str: 8, dex: 18, con: 14, int: 13, wis: 12, cha: 10, proficiency_bonus: 3,
} as PC;

const attack = (o: Partial<Parameters<typeof resolveAttack>[0]>) =>
  resolveAttack({ d20_roll: 10, to_hit_modifier: 5, target_ac: 15, attacker_conditions: [], target_conditions: [], ...o });

describe("abilityModifier", () => {
  it("follows the 5e table", () => {
    expect([1, 8, 9, 10, 11, 18, 20].map(abilityModifier)).toEqual([-5, -1, -1, 0, 0, 4, 5]);
  });
});

describe("resolveAttack", () => {
  it("hits on total >= AC, nat 20 always hits, nat 1 always misses", () => {
    expect(attack({}).hit).toBe(true);
    expect(attack({ d20_roll: 9 }).hit).toBe(false);
    expect(attack({ d20_roll: 20, target_ac: 30 }).critical).toBe(true);
    expect(attack({ d20_roll: 1, to_hit_modifier: 30 }).hit).toBe(false);
  });

  it("invisible attacker has advantage; invisible target imposes disadvantage", () => {
    expect(attack({ attacker_conditions: ["invisible"] }).advantage).toBe(true);
    expect(attack({ target_conditions: ["invisible"] }).disadvantage).toBe(true);
  });

  it("prone target: advantage within 5 ft, disadvantage beyond", () => {
    expect(attack({ target_conditions: ["prone"], within_5ft: true }).advantage).toBe(true);
    expect(attack({ target_conditions: ["prone"], within_5ft: false }).disadvantage).toBe(true);
    const unknown = attack({ target_conditions: ["prone"] });
    expect(unknown.advantage || unknown.disadvantage).toBe(false);
  });

  it("uses the right die when two are given", () => {
    expect(attack({ d20_roll: 4, second_d20_roll: 17, has_advantage: true }).roll).toBe(17);
    expect(attack({ d20_roll: 4, second_d20_roll: 17, has_disadvantage: true }).roll).toBe(4);
    expect(attack({ d20_roll: 4, second_d20_roll: 17, has_advantage: true, has_disadvantage: true }).roll).toBe(4);
  });

  it("auto-crits a paralyzed or unconscious target from within 5 ft", () => {
    expect(attack({ target_conditions: ["paralyzed"], within_5ft: true }).critical).toBe(true);
    expect(attack({ target_conditions: ["unconscious"], within_5ft: false }).critical).toBe(false);
  });

  it("applies exhaustion to the attack roll", () => {
    const r = attack({ attacker_conditions: ["exhaustion-2"] });
    expect(r.modifier).toBe(1);
    expect(r.total).toBe(11);
  });
});

describe("resolveDamage", () => {
  const dmg = (o: Partial<Parameters<typeof resolveDamage>[0]>) =>
    resolveDamage({ damage_roll: 7, damage_bonus: 2, damage_type: "fire", is_critical: false, target_resistances: [], target_immunities: [], ...o });
  it("halves (rounding down), zeroes and doubles", () => {
    expect(dmg({ target_resistances: ["Fire"] }).final_damage).toBe(4);
    expect(dmg({ target_immunities: ["fire"] }).final_damage).toBe(0);
    expect(dmg({ target_vulnerabilities: ["fire"] }).final_damage).toBe(18);
  });
});

describe("resolveSave", () => {
  const save = (o: Partial<Parameters<typeof resolveSave>[0]>) =>
    resolveSave({ d20_roll: 10, ability: "dex", pc, proficient_saves: ["dex"], dc: 15, active_conditions: [], ...o });
  it("adds ability mod and proficiency", () => {
    expect(save({}).total).toBe(17);
  });
  it("restrained gives disadvantage on DEX saves", () => {
    const r = save({ active_conditions: ["restrained"], second_d20_roll: 18 });
    expect(r.disadvantage).toBe(true);
    expect(r.roll).toBe(10);
  });
  it("paralyzed auto-fails DEX saves", () => {
    expect(save({ d20_roll: 20, active_conditions: ["paralyzed"] }).success).toBe(false);
  });
});

describe("resolveCheck", () => {
  const skills = [{ skill: "stealth", ability: "dex", proficient: 2 }];
  const check = (o: Partial<Parameters<typeof resolveCheck>[0]>) =>
    resolveCheck({ d20_roll: 10, skill: "stealth", pc, proficient_skills: skills, active_conditions: [], ...o });

  it("applies expertise", () => {
    expect(check({}).total).toBe(20);
  });
  it("accepts spaced skill names and raw ability checks", () => {
    expect(check({ skill: "Sleight of Hand" }).ability).toBe("dex");
    const raw = check({ skill: "Strength" });
    expect(raw.ability).toBe("str");
    expect(raw.total).toBe(9);
  });
  it("rejects unknown skills instead of guessing STR", () => {
    expect(() => check({ skill: "basketweaving" })).toThrow(/Unknown skill/);
  });
  it("poisoned and frightened give disadvantage on checks", () => {
    expect(check({ active_conditions: ["poisoned"] }).disadvantage).toBe(true);
    expect(check({ active_conditions: ["frightened"] }).disadvantage).toBe(true);
  });
});

describe("exhaustionLevel", () => {
  it("parses levels", () => {
    expect(exhaustionLevel(["exhaustion"])).toBe(1);
    expect(exhaustionLevel(["exhaustion-3", "prone"])).toBe(3);
    expect(exhaustionLevel(["exhaustion_9"])).toBe(6);
  });
});
