import { describe, it, expect } from "vitest";
import { loadSrd, resolveBuild, type Build, type BuildResult, type Ability } from "../index.js";

const content = loadSrd();

type Scores = Record<Ability, number>;
const ARRAY: Scores = { str: 8, dex: 15, con: 14, int: 12, wis: 10, cha: 13 };

function build(partial: Partial<Build> & { choices?: Build["choices"] }): Build {
  return {
    name: "Test",
    level: 1,
    abilities: { method: "standard-array", scores: ARRAY },
    ...partial,
    choices: { ...(partial.choices ?? {}) },
  };
}

/**
 * Answers every pending choice with its first options until done (or stuck).
 * Ability score improvements go +1/+1 to the two lowest scores, like a sensible player.
 */
function autoComplete(b: Build, prefer: Record<string, string[]> = {}): BuildResult {
  let r = resolveBuild(b, content);
  for (let round = 0; round < 20 && r.pending.length; round++) {
    for (const p of r.pending) {
      const wanted = prefer[p.id]?.filter((id) => p.options.some((o) => o.id === id));
      if (wanted?.length) b.choices[p.id] = wanted;
      else if (/^asi:\d+$/.test(p.id)) b.choices[p.id] = ["plus1x2"];
      else if (/^asi:\d+\/plus1x2\/0$/.test(p.id)) {
        const scores = r.preview.abilities!;
        b.choices[p.id] = (Object.keys(scores) as Ability[]).sort((x, y) => scores[x] - scores[y]).slice(0, 2);
      } else b.choices[p.id] = p.options.slice(0, p.choose).map((o) => o.id);
    }
    r = resolveBuild(b, content);
  }
  return r;
}

describe("SRD content", () => {
  it("has the SRD races, classes and subclasses", () => {
    expect(content.races.map((r) => r.id)).toEqual(
      expect.arrayContaining(["dwarf", "elf", "halfling", "human", "dragonborn", "gnome", "half-elf", "half-orc", "tiefling"]),
    );
    expect(content.classes).toHaveLength(12);
    expect(content.subclasses).toHaveLength(12);
    expect(content.backgrounds.map((b) => b.id)).toContain("acolyte");
  });
});

describe("every class builds at every tier", () => {
  for (const cls of content.classes) {
    for (const level of [1, 2, 3, 5, 10, 20]) {
      it(`${cls.id} ${level}`, () => {
        const r = autoComplete(build({ level, choices: { race: ["human"], class: [cls.id], background: ["acolyte"] } }));
        expect(r.issues).toEqual([]);
        expect(r.pending).toEqual([]);
        expect(r.sheet).toBeDefined();
        const s = r.sheet!;
        expect(s.level).toBe(level);
        expect(s.proficiencyBonus).toBe(Math.ceil(level / 4) + 1);
        expect(s.maxHp).toBeGreaterThanOrEqual(level);
        expect(s.ac).toBeGreaterThanOrEqual(10);
        if (level >= cls.subclassLevel) expect(s.subclass).toBeDefined();
        if (cls.spellcasting && level >= cls.spellcasting.startLevel) expect(s.spellcasting).toBeDefined();
      });
    }
  }
});

describe("abilities", () => {
  it("requires them", () => {
    const r = resolveBuild({ name: "X", level: 1, choices: {} }, content);
    expect(r.issues.map((i) => i.field)).toContain("abilities");
  });

  it("checks the standard array", () => {
    const r = resolveBuild(build({ abilities: { method: "standard-array", scores: { ...ARRAY, str: 15 } } }), content);
    expect(r.issues.some((i) => i.field === "abilities")).toBe(true);
  });

  it("checks the point-buy budget", () => {
    const ok = resolveBuild(build({ abilities: { method: "point-buy", scores: { str: 15, dex: 15, con: 15, int: 8, wis: 8, cha: 8 } } }), content);
    expect(ok.issues.filter((i) => i.field === "abilities")).toEqual([]);
    const over = resolveBuild(build({ abilities: { method: "point-buy", scores: { str: 15, dex: 15, con: 15, int: 10, wis: 8, cha: 8 } } }), content);
    expect(over.issues.some((i) => i.message.includes("29"))).toBe(true);
  });

  it("checks rolled scores are possible", () => {
    const r = resolveBuild(build({ abilities: { method: "rolled", scores: { ...ARRAY, str: 19 } } }), content);
    expect(r.issues.some((i) => i.field === "abilities")).toBe(true);
  });

  it("applies racial bonuses, including the half-elf's two +1s", () => {
    const r = autoComplete(build({ choices: { race: ["half-elf"], class: ["bard"], background: ["acolyte"], "race/0": ["dex", "con"] } }));
    expect(r.sheet!.abilities).toMatchObject({ cha: 15, dex: 16, con: 15 });
  });

  it("caps scores at 20", () => {
    const r = autoComplete(
      build({ level: 4, abilities: { method: "rolled", scores: { ...ARRAY, str: 18 } }, choices: { race: ["half-orc"], class: ["fighter"], background: ["acolyte"] } }),
      { "asi:4": ["plus2"], "asi:4/plus2/0": ["str"] },
    );
    expect(r.issues.some((i) => i.message.includes("20"))).toBe(true);
  });
});

describe("ability score improvements and feats", () => {
  it("+2 to one ability", () => {
    const r = autoComplete(build({ level: 4, choices: { race: ["human"], class: ["fighter"], background: ["acolyte"] } }), { "asi:4": ["plus2"], "asi:4/plus2/0": ["con"] });
    expect(r.sheet!.abilities.con).toBe(14 + 1 + 2);
  });

  it("feat prerequisites are enforced", () => {
    const r = autoComplete(build({ level: 4, choices: { race: ["human"], class: ["wizard"], background: ["acolyte"] } }), { "asi:4": ["feat:grappler"] });
    expect(r.issues.some((i) => i.message.includes("Grappler"))).toBe(true);
  });
});

describe("choices", () => {
  it("doesn't offer what the character already has", () => {
    const r = resolveBuild(build({ choices: { race: ["human"], class: ["cleric"], background: ["acolyte"] } }), content);
    const skills = r.pending.find((p) => p.id === "class/0")!;
    expect(skills.options.map((o) => o.id)).not.toContain("skill-insight"); // the acolyte already has it
    const languages = r.pending.find((p) => p.id === "background/0")!;
    expect(languages.options.map((o) => o.id)).not.toContain("common");
  });

  it("flags a skill picked twice", () => {
    const r = resolveBuild(
      build({ choices: { race: ["half-elf"], class: ["rogue"], background: ["acolyte"], "trait:skill-versatility/0": ["skill-stealth", "skill-perception"], "class/0": ["skill-stealth", "skill-acrobatics", "skill-athletics", "skill-deception"] } }),
      content,
    );
    expect(r.issues.some((i) => i.field === "class/0")).toBe(true);
  });

  it("expertise only from proficient skills", () => {
    const r = resolveBuild(build({ choices: { race: ["human"], class: ["rogue"], background: ["acolyte"], "class/0": ["skill-stealth", "skill-acrobatics", "skill-athletics", "skill-deception"] } }), content);
    const exp = r.pending.find((p) => p.id === "feature:rogue-expertise-1/0")!;
    expect(exp.options.map((o) => o.id).sort()).toEqual(
      ["skill-acrobatics", "skill-athletics", "skill-deception", "skill-insight", "skill-religion", "skill-stealth", "thieves-tools"].sort(),
    );
  });

  it("rejects a subclass before its level", () => {
    const r = resolveBuild(build({ choices: { race: ["human"], class: ["fighter"], subclass: ["champion"], background: ["acolyte"] } }), content);
    expect(r.issues.some((i) => i.field === "subclass")).toBe(true);
  });

  it("rejects unknown options", () => {
    const r = resolveBuild(build({ choices: { race: ["human"], class: ["fighter"], background: ["acolyte"], "class/0": ["skill-flying"] } }), content);
    expect(r.issues.some((i) => i.field === "class/0")).toBe(true);
  });

  it("nested choices: a martial weapon and a shield", () => {
    const r = autoComplete(build({ choices: { race: ["human"], class: ["fighter"], background: ["acolyte"] } }), {
      "equipment:class/0": ["chain-mail"],
      "equipment:class/1": ["o0"],
      "equipment:class/1/o0/0": ["longsword"],
    });
    const names = r.sheet!.equipment.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(["Chain Mail", "Longsword", "Shield"]));
    expect(r.sheet!.ac).toBe(18);
  });
});

describe("numbers", () => {
  it("a halfling thief", () => {
    const r = autoComplete(build({ name: "Pip", level: 3, choices: { race: ["halfling"], class: ["rogue"], background: ["acolyte"] } }), { "equipment:class/0": ["rapier"] });
    const s = r.sheet!;
    expect(s.subrace).toBe("Lightfoot Halfling");
    expect(s.subclass).toBe("Thief");
    expect(s.abilities.dex).toBe(17);
    expect(s.maxHp).toBe(8 + 2 + 2 * (5 + 2)); // d8: 8 + CON at 1st, then 5 + CON
    expect(s.ac).toBe(11 + 3); // leather
    expect(s.speed).toBe(25);
    expect(s.saves.dex).toBe(3 + 2);
    expect(s.weapons.find((w) => w.name === "Rapier")).toMatchObject({ toHit: 5, damageBonus: 3 });
  });

  it("a hill dwarf life cleric", () => {
    const r = autoComplete(build({ choices: { race: ["dwarf"], class: ["cleric"], background: ["acolyte"] } }), {
      "equipment:class/1": ["o2"], // chain mail, if proficient
    });
    const s = r.sheet!;
    expect(s.subrace).toBe("Hill Dwarf");
    expect(s.subclass).toBe("Life");
    expect(s.abilities.con).toBe(16);
    expect(s.maxHp).toBe(8 + 3 + 1); // CON 14+2 → +3, + dwarven toughness
    expect(s.proficiencies.armor).toContain("Heavy Armor"); // life domain bonus proficiency
    expect(s.spellcasting!.alwaysPrepared).toEqual(expect.arrayContaining(["Bless", "Cure Wounds"]));
    expect(s.spellcasting!.preparedMax).toBe(1); // WIS 10+1 = 11 → +0, + level 1
    expect(s.resistances).toContain("poison");
    expect(s.darkvision).toBe(60);
  });

  it("a high elf wizard 5", () => {
    const r = autoComplete(build({ level: 5, choices: { race: ["elf"], class: ["wizard"], background: ["acolyte"] } }));
    const sc = r.sheet!.spellcasting!;
    expect(sc.slots).toEqual({ "1": 4, "2": 3, "3": 2 });
    expect(sc.spells).toHaveLength(6 + 2 * 4);
    expect(sc.cantrips.length).toBe(4 + 1); // + high elf cantrip
    expect(r.sheet!.abilities.int).toBe(13); // 12 + high elf; the ASI went to the lowest scores
    expect(sc.saveDc).toBe(8 + 3 + 1);
  });

  it("warlock invocations respect prerequisites", () => {
    const base = build({ level: 5, choices: { race: ["tiefling"], class: ["warlock"], background: ["acolyte"] } });
    const r = resolveBuild(base, content);
    const inv = r.pending.find((p) => p.id === "warlock:invocations")!;
    expect(inv.choose).toBe(3);
    expect(inv.options.map((o) => o.id)).not.toContain("eldritch-invocation-agonizing-blast");
    base.choices["spells:cantrips"] = ["eldritch-blast", "chill-touch"];
    const r2 = resolveBuild(base, content);
    expect(r2.pending.find((p) => p.id === "warlock:invocations")!.options.map((o) => o.id)).toContain("eldritch-invocation-agonizing-blast");
    const done = autoComplete(base);
    expect(done.sheet!.resistances).toContain("fire");
    expect(done.sheet!.spellcasting!.cantrips).toContain("Thaumaturgy");
  });

  it("draconic sorcerer and dragonborn ancestry", () => {
    const r = autoComplete(build({ choices: { race: ["dragonborn"], class: ["sorcerer"], background: ["acolyte"] } }), {
      "trait:draconic-ancestry/0": ["draconic-ancestry-red"],
    });
    const s = r.sheet!;
    expect(s.resistances).toContain("fire");
    expect(s.ac).toBe(13 + 2); // draconic resilience
    expect(s.maxHp).toBe(6 + 2 + 1);
  });

  it("unarmored defense and movement", () => {
    const monk = autoComplete(build({ level: 2, abilities: { method: "standard-array", scores: { str: 8, dex: 15, con: 13, int: 10, wis: 14, cha: 12 } }, choices: { race: ["human"], class: ["monk"], background: ["acolyte"] } }));
    expect(monk.sheet!.ac).toBe(10 + 3 + 2);
    expect(monk.sheet!.speed).toBe(40);
    const barb = autoComplete(build({ choices: { race: ["human"], class: ["barbarian"], background: ["acolyte"] } }));
    expect(barb.sheet!.ac).toBe(10 + 3 + 2);
  });

  it("rolled hit points", () => {
    const b = build({ level: 3, hp: { method: "rolled", rolls: [2] }, choices: { race: ["human"], class: ["fighter"], background: ["acolyte"] } });
    expect(autoComplete(b).issues.some((i) => i.field === "hp")).toBe(true);
    b.hp = { method: "rolled", rolls: [2, 10] };
    const con = 2; // 14 + 1 (human) → +2
    expect(autoComplete(b).sheet!.maxHp).toBe(10 + con + (2 + con) + (10 + con));
    b.hp = { method: "rolled", rolls: [2, 11] };
    expect(autoComplete(b).issues.some((i) => i.field === "hp")).toBe(true);
  });
});

describe("features stated in prose", () => {
  it("jack of all trades adds half proficiency to other skills and initiative", () => {
    const r = autoComplete(build({ level: 2, choices: { race: ["human"], class: ["bard"], background: ["acolyte"] } }));
    const s = r.sheet!;
    const unskilled = s.skills.find((k) => !k.proficient)!;
    expect(unskilled.bonus).toBe(s.modifiers[unskilled.ability] + 1);
    expect(s.initiative).toBe(s.modifiers.dex + 1);
  });

  it("college of lore picks three more skills", () => {
    const r = resolveBuild(build({ level: 3, choices: { race: ["human"], class: ["bard"], subclass: ["lore"], background: ["acolyte"] } }), content);
    expect(r.pending.find((p) => p.id === "feature:bonus-proficiencies/0")?.choose).toBe(3);
  });

  it("diamond soul: proficient in every save", () => {
    const r = autoComplete(build({ level: 14, choices: { race: ["human"], class: ["monk"], background: ["acolyte"] } }));
    expect(r.sheet!.saveProficiencies).toHaveLength(6);
  });
});

describe("changing your mind", () => {
  it("reports every choice, done or not", () => {
    const r = resolveBuild(build({ choices: { race: ["human"], class: ["rogue"], background: ["acolyte"] } }), content);
    const race = r.choices.find((c) => c.id === "race")!;
    expect(race).toMatchObject({ done: true, picked: ["human"] });
    expect(r.choices.find((c) => c.id === "class/0")!.done).toBe(false);
    expect(race.options.find((o) => o.id === "dwarf")!.detail).toMatch(/Velocidad 25/);
  });

  it("cleanBuild drops picks from a class you no longer play", async () => {
    const { cleanBuild } = await import("../index.js");
    const b = build({ choices: { race: ["human"], class: ["rogue"], background: ["acolyte"], "class/0": ["skill-stealth", "skill-acrobatics", "skill-athletics", "skill-deception"] } });
    b.choices.class = ["wizard"];
    const cleaned = cleanBuild(b, content);
    expect(cleaned.choices["class/0"]).toBeUndefined(); // no rogue skills on a wizard (stealth isn't a wizard option)
    expect(cleaned.choices.class).toEqual(["wizard"]);
  });
});
