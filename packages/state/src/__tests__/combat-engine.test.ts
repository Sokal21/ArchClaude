import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CampaignDB } from "../db.js";
import { migrate } from "../migrate.js";
import { SessionDAL } from "../dal/sessions.js";
import { CombatEngine } from "../combat-engine.js";
import { rollDice, formatRoll, type Rng } from "../dice.js";

/** Deterministic rng: returns the queued values in order (then max). */
function seq(...values: number[]): Rng {
  return (sides) => (values.length ? values.shift()! : sides);
}

let tmpDir: string;
let campaignDb: CampaignDB;
let combatId: number;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "archclaude-engine-"));
  campaignDb = new CampaignDB(tmpDir);
  migrate(campaignDb);
  const session = new SessionDAL(campaignDb.db).create({ number: 1 });
  const e = new CombatEngine(campaignDb.db);
  combatId = e.combats.createCombat({ session_id: session.id }).id;
});

afterEach(() => {
  campaignDb.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

function setup(rng: Rng) {
  const engine = new CombatEngine(campaignDb.db, rng);
  const miravel = engine.pcs.create({ name: "Miravel", level: 3, max_hp: 20, current_hp: 20, ac: 12 });
  engine.pcs.update(miravel.id, { resistances_json: ["fire"], con: 14, dex: 13, proficiency_bonus: 2 });
  const goblin = engine.combats.createInstance({ combat_id: combatId, display_name: "Goblin 1", max_hp: 7, current_hp: 7, ac: 15 });
  const imp = engine.combats.createInstance({
    combat_id: combatId, display_name: "Imp", max_hp: 10, current_hp: 10, ac: 13,
    resistances: ["cold"], immunities: ["fire"], vulnerabilities: ["radiant"],
  });
  return {
    engine,
    miravel: { kind: "pc" as const, id: miravel.id },
    goblin: { kind: "npc_instance" as const, id: goblin.id },
    imp: { kind: "npc_instance" as const, id: imp.id },
  };
}

describe("dice", () => {
  it("rolls expressions and doubles dice (not modifiers) on a crit", () => {
    const r = rollDice("2d6+3", { rng: seq(2, 5) });
    expect(r.total).toBe(10);
    const c = rollDice("1d8+2", { critical: true, rng: seq(3, 4) });
    expect(c.dice[0].rolls).toEqual([3, 4]);
    expect(c.total).toBe(9);
    expect(formatRoll(r)).toBe("2d6[2,5] + 3 = 10");
  });

  it("rejects garbage", () => {
    expect(() => rollDice("2d6+fire")).toThrow(/Invalid dice/);
  });
});

describe("dealDamage", () => {
  it("always applies resistances — PCs and monsters, every type", () => {
    const { engine, miravel, imp } = setup(seq());
    expect(engine.dealDamage(miravel, [{ amount: 9, type: "fire" }]).total).toBe(4);
    expect(engine.dealDamage(imp, [{ amount: 9, type: "fire" }]).total).toBe(0);
    expect(engine.dealDamage(imp, [{ amount: 3, type: "radiant" }]).total).toBe(6);
  });

  it("resolves each part separately and applies one total", () => {
    const { engine, imp } = setup(seq());
    const r = engine.dealDamage(imp, [{ amount: 4, type: "slashing" }, { amount: 6, type: "cold" }]);
    expect(r.total).toBe(7);
    expect(r.hp).toBe(3);
  });

  it("marks monsters defeated at 0 and refuses to hit them again", () => {
    const { engine, goblin } = setup(seq());
    expect(engine.dealDamage(goblin, [{ amount: 10, type: "slashing" }]).defeated).toBe(true);
    expect(() => engine.dealDamage(goblin, [{ amount: 1, type: "slashing" }])).toThrow(/defeated/);
  });
});

describe("monsterAttack", () => {
  it("rolls, hits, rolls damage and applies the PC's resistance", () => {
    // d20s 15 and 3 (no adv → first counts), damage 1d6 → 6
    const { engine, goblin, miravel } = setup(seq(15, 3, 6));
    const r = engine.monsterAttack({
      attacker_id: goblin.id, target: miravel, attack_name: "Fire dagger", to_hit: 4, damage: "1d6+2", damage_type: "fire",
    });
    expect(r.result.hit).toBe(true);
    expect(r.damage?.total).toBe(4); // (6+2)/2
    expect(engine.get(miravel).hp).toBe(16);
  });

  it("auto-crits an unconscious PC from within 5 ft and counts two death save failures", () => {
    const { engine, goblin, miravel } = setup(seq(8, 9, 2, 2));
    engine.pcs.update(miravel.id, { current_hp: 0, conditions_json: ["unconscious"] });
    const r = engine.monsterAttack({
      attacker_id: goblin.id, target: miravel, attack_name: "Scimitar", to_hit: 4, damage: "1d6+2", damage_type: "slashing", within_5ft: true,
    });
    expect(r.result.advantage).toBe(true);
    expect(r.result.roll).toBe(9);
    expect(r.result.critical).toBe(true);
    expect(engine.pcs.getById(miravel.id)!.death_save_failures).toBe(2);
  });

  it("uses cover and refuses attacks from incapacitated monsters", () => {
    const { engine, goblin, miravel } = setup(seq(9, 1));
    const r = engine.monsterAttack({
      attacker_id: goblin.id, target: miravel, attack_name: "Shortbow", to_hit: 4, damage: "1d6+2", damage_type: "piercing", cover: "half",
    });
    expect(r.result.target_ac).toBe(14);
    expect(r.result.hit).toBe(false);
    engine.addCondition(goblin, "stunned:1");
    expect(() => engine.monsterAttack({
      attacker_id: goblin.id, target: miravel, attack_name: "Scimitar", to_hit: 4, damage: "1d6", damage_type: "slashing",
    })).toThrow(/stunned/);
  });
});

describe("areaEffect", () => {
  it("needs the players' d20s, rolls monsters' saves, halves on success, applies resistances", () => {
    // monster saves: goblin 2,2 → fail; imp 18,18 → success. damage roll 8d6 → all 3s = 24
    const { engine, goblin, imp, miravel } = setup(seq(2, 2, 18, 18));
    expect(() => engine.areaEffect({ targets: [{ target: miravel }], ability: "dex", dc: 13, damage_total: 20, damage_type: "fire" }))
      .toThrow(/Ask Miravel/);

    const r = engine.areaEffect({
      targets: [{ target: goblin, save_bonus: 2 }, { target: imp, save_bonus: 3 }, { target: miravel, d20: 15 }],
      ability: "dex", dc: 13, damage_total: 20, damage_type: "fire", half_on_save: true,
    });
    const [g, i, m] = r.results;
    expect(g.save.success).toBe(false);
    expect(g.damage?.defeated).toBe(true);
    expect(i.damage_taken).toBe(10);
    expect(i.damage?.total).toBe(0); // immune to fire
    expect(m.save.success).toBe(true); // 15 + 1 dex
    expect(m.damage?.total).toBe(5); // half of 20 = 10, resistant → 5
  });

  it("applies a condition on a failed save", () => {
    const { engine, goblin } = setup(seq(1, 1));
    engine.areaEffect({ targets: [{ target: goblin, save_bonus: 0 }], ability: "wis", dc: 12, condition_on_fail: "frightened:2" });
    expect(engine.get(goblin).conditions).toEqual(["frightened"]);
  });
});

describe("conditions and turns", () => {
  it("incapacitating conditions end a PC's concentration", () => {
    const { engine, miravel } = setup(seq());
    engine.pcs.update(miravel.id, { concentrating_on: "Hold Person" });
    expect(engine.addCondition(miravel, "poisoned")).toEqual([]);
    expect(engine.addCondition(miravel, "stunned:1")[0]).toMatch(/Concentration on Hold Person ends/);
    expect(engine.pcs.getById(miravel.id)!.concentrating_on).toBeNull();
  });

  it("monster conditions tick at the start of their turn and can be removed", () => {
    const { engine, goblin } = setup(seq());
    engine.addCondition(goblin, "stunned:1");
    engine.addCondition(goblin, "prone");
    const t = engine.startTurn(goblin);
    expect(t.expired).toEqual(["stunned"]);
    engine.removeCondition(goblin, "prone");
    expect(engine.get(goblin).conditions).toEqual([]);
  });

  it("a dying PC's turn asks for a death save; a stable one doesn't", () => {
    const { engine, miravel } = setup(seq());
    engine.pcs.update(miravel.id, { current_hp: 0, conditions_json: ["unconscious"] });
    expect(engine.startTurn(miravel).needs_death_save).toBe(true);
    engine.addCondition(miravel, "stable");
    expect(engine.startTurn(miravel).needs_death_save).toBe(false);
  });
});

describe("death saves", () => {
  function dying() {
    const s = setup(seq());
    s.engine.pcs.update(s.miravel.id, { current_hp: 0, conditions_json: ["unconscious"] });
    return s;
  }

  it("3 failures = dead (nat 1 counts twice)", () => {
    const { engine, miravel } = dying();
    engine.pcs.deathSave(miravel.id, 5);
    const out = engine.pcs.deathSave(miravel.id, 1);
    expect(out.dead).toBe(true);
    expect(engine.get(miravel).out).toBe(true);
    expect(() => engine.pcs.deathSave(miravel.id, 12)).toThrow(/dead/);
  });

  it("3 successes = stable; damage makes them start over with a failure", () => {
    const { engine, miravel } = dying();
    engine.pcs.deathSave(miravel.id, 10);
    engine.pcs.deathSave(miravel.id, 15);
    expect(engine.pcs.deathSave(miravel.id, 11).stable).toBe(true);
    engine.dealDamage(miravel, [{ amount: 2, type: "slashing" }]);
    const pc = engine.pcs.getById(miravel.id)!;
    expect(pc.conditions_json).not.toContain("stable");
    expect(pc.death_save_successes).toBe(0);
    expect(pc.death_save_failures).toBe(1);
  });

  it("nat 20 regains 1 HP", () => {
    const { engine, miravel } = dying();
    const out = engine.pcs.deathSave(miravel.id, 20);
    expect(out.pc.current_hp).toBe(1);
    expect(out.pc.conditions_json).not.toContain("unconscious");
  });
});

describe("rests and exhaustion (2014)", () => {
  it("long rest needs 1 HP, lowers exhaustion by one, and exhaustion 4 halves max HP", () => {
    const { engine, miravel } = setup(seq());
    engine.addCondition(miravel, "exhaustion-4");
    expect(engine.get(miravel).hp).toBe(10);
    engine.dealDamage(miravel, [{ amount: 4, type: "slashing" }]);
    engine.heal(miravel, 50);
    expect(engine.get(miravel).hp).toBe(10);
    const { pc, notes } = engine.pcs.longRest(miravel.id);
    expect(pc.conditions_json).toEqual(["exhaustion-3"]);
    expect(pc.current_hp).toBe(20);
    expect(notes[0]).toMatch(/Exhaustion 4 → 3/);

    engine.pcs.update(miravel.id, { current_hp: 0 });
    expect(() => engine.pcs.longRest(miravel.id)).toThrow(/at least 1 HP/);
  });
});
