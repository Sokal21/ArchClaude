import { describe, it, expect } from "vitest";
import { loadSrd, mergeHomebrew, resolveBuild, type Build } from "../index.js";

const srd = loadSrd();
const ARRAY = { str: 8, dex: 15, con: 14, int: 12, wis: 10, cha: 13 };

const homebrew = {
  backgrounds: [{
    id: "criminal", name: "Criminal", skills: ["deception", "stealth"], tools: ["thieves-tools"],
    tool_choices: { choose: 1, from: ["dice-set", "playing-card-set"] },
    equipment: [{ item: "crowbar" }, { item: "Ropa oscura con capucha" }, { item: "gp", qty: 15 }],
    feature: { name: "Criminal Contact", desc: "You have a reliable contact." },
  }],
  subclasses: [{
    id: "assassin", name: "Assassin", class: "rogue", desc: "A killer.",
    features: [{ level: 3, name: "Assassinate", desc: "Advantage…", proficiencies: ["disguise-kit", "poisoners-kit"] }],
  }],
  feats: [{ id: "alert", name: "Alert", desc: "+5 initiative.", ability_bonus: { choose: 1, from: ["dex", "wis"], bonus: 1 } }],
  races: [{ id: "goliath", name: "Goliath", speed: 30, ability_bonuses: { str: 2, con: 1 }, languages: ["common", "giant"], skills: ["athletics"], traits: [{ name: "Stone's Endurance", desc: "Reduce damage." }] }],
  subraces: [{ id: "wood-elf", name: "Wood Elf", race: "elf", ability_bonuses: { wis: 1 }, speed: 35, traits: [{ name: "Mask of the Wild", desc: "Hide in nature." }] }],
};

describe("homebrew", () => {
  it("merges without errors", () => {
    const { errors } = mergeHomebrew(srd, homebrew);
    expect(errors).toEqual([]);
  });

  it("reports bad references", () => {
    const { errors } = mergeHomebrew(srd, { backgrounds: [{ name: "X", skills: ["flying"] }], subclasses: [{ name: "Y", class: "artificer" }] });
    expect(errors.join("\n")).toMatch(/flying/);
    expect(errors.join("\n")).toMatch(/artificer/);
  });

  it("builds a goliath criminal assassin", () => {
    const { content } = mergeHomebrew(srd, homebrew);
    const b: Build = {
      name: "Grok", level: 3, abilities: { method: "standard-array", scores: ARRAY },
      choices: { race: ["goliath"], class: ["rogue"], subclass: ["assassin"], background: ["criminal"] },
    };
    let r = resolveBuild(b, content);
    for (let i = 0; i < 10 && r.pending.length; i++) {
      for (const p of r.pending) b.choices[p.id] = p.options.slice(0, p.choose).map((o) => o.id);
      r = resolveBuild(b, content);
    }
    expect(r.issues).toEqual([]);
    const s = r.sheet!;
    expect(s.abilities.str).toBe(10);
    expect(s.proficiencies.tools).toEqual(expect.arrayContaining(["Disguise Kit", "Poisoner's Kit"]));
    expect(s.skills.find((k) => k.id === "athletics")!.proficient).toBeGreaterThan(0); // goliath (and maybe expertise)
    expect(s.equipment.map((e) => e.name)).toContain("Ropa oscura con capucha");
    expect(s.features.map((f) => f.name)).toEqual(expect.arrayContaining(["Assassinate", "Criminal Contact", "Stone's Endurance"]));
  });

  it("a wood elf is faster than a high elf", () => {
    const { content } = mergeHomebrew(srd, homebrew);
    const speed = (subrace: string) =>
      resolveBuild({ name: "E", level: 1, abilities: { method: "standard-array", scores: ARRAY }, choices: { race: ["elf"], subrace: [subrace], class: ["ranger"], background: ["acolyte"] } }, content).preview.speed;
    expect(speed("wood-elf")).toBe(35);
    expect(speed("high-elf")).toBe(30);
  });

  it("half-feats offer their ability bonus", () => {
    const { content } = mergeHomebrew(srd, homebrew);
    const r = resolveBuild({
      name: "A", level: 4, abilities: { method: "standard-array", scores: ARRAY },
      choices: { race: ["human"], class: ["fighter"], background: ["acolyte"], "asi:4": ["feat:alert"] },
    }, content);
    expect(r.pending.find((p) => p.id === "asi:4/feat:alert/0")?.options.map((o) => o.id)).toEqual(["dex", "wis"]);
  });
});
