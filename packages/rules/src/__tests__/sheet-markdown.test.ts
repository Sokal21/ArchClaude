import { describe, it, expect } from "vitest";
import matter from "gray-matter";
import { parsePCSheet } from "@archclaude/state";
import { loadSrd, resolveBuild, sheetToMarkdown, type Build } from "../index.js";

const content = loadSrd();

function complete(b: Build) {
  let r = resolveBuild(b, content);
  for (let i = 0; i < 20 && r.pending.length; i++) {
    for (const p of r.pending) b.choices[p.id] = p.options.slice(0, p.choose).map((o) => o.id);
    r = resolveBuild(b, content);
  }
  expect(r.issues).toEqual([]);
  return r.sheet!;
}

describe("sheet → markdown → indexer", () => {
  for (const [race, cls, level] of [["halfling", "rogue", 3], ["dwarf", "cleric", 5], ["elf", "wizard", 7], ["half-orc", "fighter", 4]] as const) {
    it(`${race} ${cls} ${level} reads back the same`, () => {
      const b: Build = {
        name: "Ñandú Pérez", player: "Toto", level,
        abilities: { method: "point-buy", scores: { str: 14, dex: 14, con: 14, int: 12, wis: 10, cha: 8 } }, // 27 points
        choices: { race: [race], class: [cls], background: ["acolyte"] },
        personality: { traits: "Curioso", backstory: "Creció en el puerto." },
      };
      const sheet = complete(b);
      const md = sheetToMarkdown(sheet, b);
      const { data, content: body } = matter(md);
      const parsed = parsePCSheet(data, body);

      expect(parsed.abilities).toEqual(sheet.abilities);
      expect(parsed.proficiency_bonus).toBe(sheet.proficiencyBonus);
      expect(parsed.save_proficiencies.sort()).toEqual([...sheet.saveProficiencies].sort());
      for (const a of sheet.saveProficiencies) expect(parsed.saves?.[a]).toBe(sheet.saves[a]);
      expect(parsed.skills.map((s) => s.skill).sort()).toEqual(
        sheet.skills.filter((s) => s.proficient).map((s) => s.id.replace(/-/g, "_")).sort(),
      );
      expect(parsed.skills.filter((s) => s.proficient === 2).length).toBe(sheet.skills.filter((s) => s.proficient === 2).length);
      expect(parsed.weapons.map((w) => w.name).sort()).toEqual(sheet.weapons.map((w) => w.name).sort());
      for (const w of sheet.weapons) expect(parsed.weapons.find((p) => p.name === w.name)?.to_hit).toBe(w.toHit);
      if (sheet.spellcasting && Object.keys(sheet.spellcasting.slots).length) expect(parsed.spell_slots_max).toEqual(sheet.spellcasting.slots);
      expect(data.max_hp).toBe(sheet.maxHp);
      expect(data.ac).toBe(sheet.ac);
      expect(data.build.choices.race).toEqual([race]);
      expect(body).toContain("Creció en el puerto.");
    });
  }
});
