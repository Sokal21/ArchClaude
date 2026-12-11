import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { CampaignDB } from "../db.js";
import { migrate } from "../migrate.js";
import { indexCampaign } from "../indexer.js";
import { SessionDAL } from "../dal/sessions.js";
import { CombatEngine } from "../combat-engine.js";
import { parseStatBlock, parseDamageList, loadMonsterTemplate, type RawStatBlock } from "../stat-block.js";
import type { Rng } from "../dice.js";

const STARTER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "examples", "starter-campaign");

function seq(...values: number[]): Rng {
  return (sides) => (values.length ? values.shift()! : sides);
}

const goblin: RawStatBlock = {
  slug: "goblin", name: "Goblin", armor_class: 15, hit_points: 7,
  strength: 8, dexterity: 14, constitution: 10, intelligence: 10, wisdom: 8, charisma: 8,
  damage_resistances: "", damage_immunities: "",
  actions: [
    { name: "Scimitar", desc: "Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 5 (1d6 + 2) slashing damage.", attack_bonus: 4 },
    { name: "Shortbow", desc: "Ranged Weapon Attack: +4 to hit, range 80/320 ft., one target. Hit: 5 (1d6 + 2) piercing damage.", attack_bonus: 4 },
  ],
};

const dragon: RawStatBlock = {
  slug: "young-red-dragon", name: "Young Red Dragon", armor_class: 18, hit_points: 178,
  strength: 23, dexterity: 10, constitution: 21, intelligence: 14, wisdom: 11, charisma: 19,
  dexterity_save: 4, constitution_save: 9, wisdom_save: 4, charisma_save: 8,
  damage_immunities: "fire",
  condition_immunities: "frightened",
  actions: [
    { name: "Multiattack", desc: "The dragon makes three attacks: one with its bite and two with its claws." },
    { name: "Bite", desc: "Melee Weapon Attack: +10 to hit, reach 10 ft., one target. Hit: 17 (2d10 + 6) piercing damage plus 3 (1d6) fire damage." },
    { name: "Claw", desc: "Melee Weapon Attack: +10 to hit, reach 5 ft., one target. Hit: 13 (2d6 + 6) slashing damage." },
    { name: "Fire Breath (Recharge 5-6)", desc: "The dragon exhales fire in a 30-foot cone. Each creature in that area must make a DC 17 Dexterity saving throw, taking 56 (16d6) fire damage on a failed save, or half as much damage on a successful one." },
  ],
};

describe("stat block parsing", () => {
  it("parses attacks, riders, reach, ranges and extra damage", () => {
    const g = parseStatBlock(goblin).stats;
    expect(g.attacks[0]).toMatchObject({ name: "Scimitar", to_hit: 4, damage: "1d6+2", damage_type: "slashing", melee: true, reach_ft: 5 });
    expect(g.attacks[1]).toMatchObject({ ranged: true, melee: false, range: [80, 320] });
    expect(g.saves).toMatchObject({ dex: 2, wis: -1 });

    const d = parseStatBlock(dragon);
    expect(d.immunities).toEqual(["fire"]);
    expect(d.stats.saves.dex).toBe(4);
    expect(d.stats.saves.str).toBe(6);
    expect(d.stats.multiattack).toMatch(/three attacks/);
    expect(d.stats.attacks[0]).toMatchObject({ damage: "2d10+6", extra_damage: [{ dice: "1d6", type: "fire" }], reach_ft: 10 });
    expect(d.stats.save_actions[0]).toEqual({
      name: "Fire Breath", dc: 17, ability: "dex", damage: "16d6", damage_type: "fire", half_on_save: true, recharge: "5-6",
    });
  });

  it("skips versatile alternatives and keeps on-hit riders for the DM", () => {
    const a = parseStatBlock({
      ...goblin,
      actions: [
        { name: "Longsword", desc: "Melee Weapon Attack: +5 to hit, reach 5 ft., one target. Hit: 7 (1d8 + 3) slashing damage, or 8 (1d10 + 3) slashing damage if used with two hands." },
        { name: "Life Drain", desc: "Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 10 (3d6) necrotic damage. The target must succeed on a DC 12 Constitution saving throw or its hit point maximum is reduced." },
      ],
    }).stats.attacks;
    expect(a[0].damage).toBe("1d8+3");
    expect(a[0].extra_damage).toBeUndefined();
    expect(a[1].rider).toMatch(/DC 12 Constitution/);
  });

  it("keeps attacks without damage (web) with their effect as a rider", () => {
    const [web] = parseStatBlock({
      ...goblin,
      actions: [{ name: "Web", desc: "Ranged Weapon Attack: +5 to hit, range 30/60 ft., one creature. Hit: The target is restrained by webbing." }],
    }).stats.attacks;
    expect(web).toMatchObject({ name: "Web", to_hit: 5, damage: "", ranged: true });
    expect(web.rider).toMatch(/restrained by webbing/);
  });

  it("parses nonmagical resistances", () => {
    expect(parseDamageList("acid, fire; bludgeoning, piercing, and slashing from nonmagical attacks")).toEqual([
      "acid", "fire", "bludgeoning:nonmagical", "piercing:nonmagical", "slashing:nonmagical",
    ]);
  });

  it("loads campaign homebrew by slug", () => {
    const m = loadMonsterTemplate("homebrew:spectral-guardian", STARTER);
    expect(m?.stats.attacks[0]).toMatchObject({ name: "Life Drain", to_hit: 4, damage: "3d6", damage_type: "necrotic" });
    expect(m?.resistances).toContain("slashing:nonmagical");
  });
});

let tmpDir: string;
let campaignDb: CampaignDB;
let combatId: number;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "archclaude-sb-"));
  campaignDb = new CampaignDB(tmpDir);
  migrate(campaignDb);
  combatId = new CombatEngine(campaignDb.db).combats.createCombat({ session_id: new SessionDAL(campaignDb.db).create({ number: 1 }).id }).id;
});

afterEach(() => {
  campaignDb.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("engine with stored stat blocks", () => {
  function setup(rng: Rng) {
    const engine = new CombatEngine(campaignDb.db, rng);
    const pc = engine.pcs.create({ name: "Bram", level: 3, max_hp: 24, current_hp: 24, ac: 14 });
    engine.pcs.update(pc.id, { dex: 16, proficiency_bonus: 2 });
    const add = (raw: RawStatBlock, name: string) => {
      const p = parseStatBlock(raw);
      return engine.combats.createInstance({
        combat_id: combatId, display_name: name, max_hp: p.hp, current_hp: p.hp, ac: p.ac,
        resistances: p.resistances, immunities: p.immunities, vulnerabilities: p.vulnerabilities, stats: p.stats,
      }).id;
    };
    return { engine, bram: { kind: "pc" as const, id: pc.id }, gob: add(goblin, "Goblin 1"), drake: add(dragon, "Drake") };
  }

  it("monster_attack by attack name needs no numbers; ranged attacks aren't 'within 5 ft'", () => {
    const { engine, bram, gob } = setup(seq(12, 3, 4));
    const r = engine.monsterAttack({ attacker_id: gob, target: bram, attack_name: "scim" });
    expect(r.attack).toBe("Scimitar");
    expect(r.result.total).toBe(16);
    expect(r.damage?.total).toBe(6); // 1d6 (4) + 2

    engine.addCondition(bram, "prone");
    const shot = engine.monsterAttack({ attacker_id: gob, target: bram, attack_name: "Shortbow" });
    expect(shot.result.disadvantage).toBe(true); // prone target, attacker beyond 5 ft
    expect(() => engine.monsterAttack({ attacker_id: gob, target: bram, attack_name: "Fireball" })).toThrow(/Attacks: Scimitar, Shortbow/);
  });

  it("area_effect with a stored action: breath weapon uses its DC, dice and half on save; save bonus from the stat block", () => {
    // Damage 16d6 rolled first (all 2s = 32), then the goblin save 1,1 → fails; Bram gives his d20
    const { engine, bram, gob, drake } = setup(seq(...Array(16).fill(2), 1, 1));
    const r = engine.areaEffect({
      source: { kind: "npc_instance", id: drake },
      action: "fire breath",
      targets: [{ target: bram, d20: 14 }, { target: { kind: "npc_instance", id: gob } }],
    });
    expect(r.damage_amount).toBe(32);
    expect(r.results[0].save.total).toBe(17); // 14 + 3 dex
    expect(r.results[0].damage_taken).toBe(16);
    expect(r.results[1].save.modifier).toBe(2); // goblin dex save from stats
    expect(r.results[1].damage?.defeated).toBe(true);
  });

  it("conditions a monster is immune to aren't applied", () => {
    const { engine, drake } = setup(seq(1, 1));
    const r = engine.areaEffect({
      targets: [{ target: { kind: "npc_instance", id: drake } }], ability: "wis", dc: 30, condition_on_fail: "frightened:10",
    });
    expect(r.lines.join("\n")).toMatch(/immune to frightened/);
    expect(engine.get({ kind: "npc_instance", id: drake }).conditions).toEqual([]);
  });

  it("magical damage ignores nonmagical resistance", () => {
    const { engine } = setup(seq());
    const g = engine.combats.createInstance({
      combat_id: combatId, display_name: "Ghost", max_hp: 40, current_hp: 40, ac: 11, resistances: ["slashing:nonmagical"],
    });
    const ref = { kind: "npc_instance" as const, id: g.id };
    expect(engine.dealDamage(ref, [{ amount: 10, type: "slashing" }]).total).toBe(5);
    expect(engine.dealDamage(ref, [{ amount: 10, type: "slashing", magical: true }]).total).toBe(10);
  });
});

describe("hit dice and class resources", () => {
  function indexStarter() {
    mkdirSync(join(tmpDir, "characters"), { recursive: true });
    for (const f of ["bram.md", "miravel.md", "tharivol.md"]) copyFileSync(join(STARTER, "characters", f), join(tmpDir, "characters", f));
    indexCampaign(campaignDb);
    return new CombatEngine(campaignDb.db, seq());
  }

  it("seeds hit dice and class resources from the sheets", () => {
    const engine = indexStarter();
    const thar = engine.pcs.getByName("Tharivol")!;
    expect(thar.hit_die).toBe("d10");
    const res = Object.fromEntries(engine.resources.list(thar.id).map((r) => [r.key, [r.current, r.max, r.recharge]]));
    expect(res).toEqual({
      lay_on_hands: [15, 15, "long"],
      divine_sense: [4, 4, "long"],
      channel_divinity: [1, 1, "short"],
    });
    const mira = engine.pcs.getByName("Miravel")!;
    expect(engine.resources.list(mira.id).map((r) => r.key)).toEqual(["arcane_recovery", "hellish_rebuke"]);
  });

  it("Lay on Hands spends from the pool and heals; can't overspend", () => {
    const engine = indexStarter();
    const thar = { kind: "pc" as const, id: engine.pcs.getByName("Tharivol")!.id };
    const bram = { kind: "pc" as const, id: engine.pcs.getByName("Bram")!.id };
    engine.dealDamage(bram, [{ amount: 10, type: "slashing" }]);
    const lines = engine.useResource(thar, "Lay on Hands", 7, bram);
    expect(lines.join("\n")).toMatch(/8\/15 left[\s\S]*HP: 21\/24/);
    expect(() => engine.useResource(thar, "lay_on_hands", 9)).toThrow(/only 8\/15/);
  });

  it("short rest spends rolled hit dice (+CON each) and restores short-rest resources; long rest regains half", () => {
    const engine = indexStarter();
    const t = engine.pcs.getByName("Tharivol")!; // CON 14 (+2), level 3
    engine.pcs.update(t.id, { current_hp: 5 });
    engine.useResource({ kind: "pc", id: t.id }, "channel divinity");
    engine.useResource({ kind: "pc", id: t.id }, "divine sense");

    expect(() => engine.pcs.shortRest(t.id, [11])).toThrow(/1-10 on a d10/);
    const sr = engine.pcs.shortRest(t.id, [6, 3]);
    expect(sr.healed).toBe(13);
    expect(engine.pcs.getById(t.id)!.hit_dice_current).toBe(1);
    const res = () => Object.fromEntries(engine.resources.list(t.id).map((r) => [r.key, r.current]));
    expect(res().channel_divinity).toBe(1);
    expect(res().divine_sense).toBe(3);
    expect(() => engine.pcs.shortRest(t.id, [1, 1])).toThrow(/only 1 hit dice left/);

    const lr = engine.pcs.longRest(t.id);
    expect(lr.pc.hit_dice_current).toBe(2); // 1 + max(1, floor(3/2))
    expect(res().divine_sense).toBe(4);
  });

  it("Arcane Recovery: up to half level (rounded up) in slot levels, once per day", () => {
    const engine = indexStarter();
    const m = engine.pcs.getByName("Miravel")!; // wizard 3 → 2 slot levels
    engine.pcs.update(m.id, { spell_slots_json: { max: { "1": 4, "2": 2 }, current: { "1": 1, "2": 0 } } });
    expect(() => engine.pcs.arcaneRecovery(m.id, { "2": 1, "1": 1 })).toThrow(/up to 2 slot levels/);
    const r = engine.pcs.arcaneRecovery(m.id, { "2": 1 });
    expect(r.pc.spell_slots_json!.current).toEqual({ "1": 1, "2": 1 });
    expect(() => engine.pcs.arcaneRecovery(m.id, { "1": 1 })).toThrow(/Arcane Recovery: only 0\/1/);
  });

  it("warlocks get their slots back on a short rest", () => {
    mkdirSync(join(tmpDir, "characters"), { recursive: true });
    writeFileSync(join(tmpDir, "characters", "vex.md"), "---\nname: Vex\nclass: Warlock\nlevel: 3\nmax_hp: 20\nac: 12\nspell_slots: {\"2\": 2}\n---\n");
    indexCampaign(campaignDb);
    const engine = new CombatEngine(campaignDb.db);
    const v = engine.pcs.getByName("Vex")!;
    expect(v.hit_die).toBe("d8");
    engine.pcs.update(v.id, { spell_slots_json: { max: { "2": 2 }, current: { "2": 0 } } });
    expect(engine.pcs.shortRest(v.id, []).pc.spell_slots_json!.current).toEqual({ "2": 2 });
  });
});
