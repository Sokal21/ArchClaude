import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import matter from "gray-matter";
import { loadSrd, resolveBuild, sheetToMarkdown, updateSheetMarkdown, simpleLevelUp, type Build } from "../index.js";

const content = loadSrd();

function complete(b: Build) {
  let r = resolveBuild(b, content);
  for (let i = 0; i < 20 && r.pending.length; i++) {
    for (const p of r.pending) b.choices[p.id] = p.options.slice(0, p.choose).map((o) => o.id);
    r = resolveBuild(b, content);
  }
  expect(r.issues).toEqual([]);
  return r;
}

const wizard = (): Build => ({
  name: "Lira", player: "Ana", level: 3,
  abilities: { method: "standard-array", scores: { str: 8, dex: 14, con: 13, int: 15, wis: 12, cha: 10 } },
  choices: { race: ["human"], class: ["wizard"], background: ["acolyte"] },
});

describe("level up", () => {
  it("replaying the build one level higher asks only for what is new", () => {
    const b = wizard();
    const before = complete(b).sheet!;
    const next: Build = { ...b, level: 4, choices: { ...b.choices } };
    const r = resolveBuild(next, content);
    const ids = r.pending.map((p) => p.id).sort();
    expect(ids).toEqual(expect.arrayContaining(["asi:4", "spells:cantrips", "spells:spellbook"]));
    expect(ids.every((id) => id.startsWith("asi:") || id.startsWith("spells:"))).toBe(true);
    const after = complete(next).sheet!;
    expect(after.maxHp).toBe(before.maxHp + 4 + 2); // d6 average 4 + CON 13+1 (human) = 14 → +2
  });

  it("mixes average and rolled hit points per level", () => {
    const b = { ...wizard(), level: 4, hp: { method: "rolled" as const, rolls: [null, null, 6] } };
    const r = complete(b);
    const avg = { ...wizard(), level: 4 };
    expect(r.sheet!.maxHp).toBe(complete(avg).sheet!.maxHp + 2); // 6 instead of 4
  });

  it("rewrites the generated sections and keeps the DM's", () => {
    const b = wizard();
    const sheet3 = complete(b).sheet!;
    let md = sheetToMarkdown(sheet3, b);
    md = md.replace("## Equipment", "## Notas del DM\nLe debe 50 po a Corvus.\n\n## Equipment");
    md = md.replace("- Spellbook", "- Spellbook (con tapas de cuero de dragón)");
    const next: Build = { ...b, level: 5, choices: { ...b.choices } };
    const sheet5 = complete(next).sheet!;
    const updated = updateSheetMarkdown(md, sheet5, next);
    const { data, content: body } = matter(updated);
    expect(data.level).toBe(5);
    expect(data.max_hp).toBe(sheet5.maxHp);
    expect(data.build.level).toBe(5);
    expect(body).toContain("Le debe 50 po a Corvus.");
    expect(body).toContain("tapas de cuero de dragón");
    expect(body).toContain("de nivel 5");
    expect(body).toMatch(/Slots:\*\* 1º ×4, 2º ×3, 3º ×2/);
  });

  it("levels up a hand-written sheet", () => {
    const bram = readFileSync(join(__dirname, "..", "..", "..", "..", "examples", "starter-campaign", "characters", "bram.md"), "utf-8");
    const { md, level, gained } = simpleLevelUp(bram, content, 15);
    const { data, content: body } = matter(md);
    expect(level).toBe(4);
    expect(gained).toBe(5 + 2); // d8 average + CON 15
    expect(data.level).toBe(4);
    expect(data.max_hp).toBe(24 + 7);
    expect(body).toContain("Docks Ward"); // the dossier itself is untouched
  });

  it("a hand-written caster gets the new slots", () => {
    const md = matter.stringify("# Ana\n", { name: "Ana", class: "Wizard", level: 2, max_hp: 12, spell_slots: { 1: 3 } });
    const { md: out } = simpleLevelUp(md, content, 12);
    expect(matter(out).data.spell_slots).toEqual({ "1": 4, "2": 2 });
  });
});
