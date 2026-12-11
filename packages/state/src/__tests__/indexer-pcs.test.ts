import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { CampaignDB } from "../db.js";
import { migrate } from "../migrate.js";
import { indexCampaign } from "../indexer.js";
import { PCDAL } from "../dal/pcs.js";
import { PCEquipmentDAL } from "../dal/pc-equipment.js";

const STARTER = join(dirname(fileURLToPath(import.meta.url)), "../../../../examples/starter-campaign");

let tmpDir: string;
let campaignDb: CampaignDB;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "archclaude-indexer-pcs-"));
  mkdirSync(join(tmpDir, "characters"), { recursive: true });
  campaignDb = new CampaignDB(tmpDir);
  migrate(campaignDb);
});

afterEach(() => {
  campaignDb.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const SHEET = `---
name: Kira
level: 5
max_hp: 38
ac: 15
saves: ["DEX +6", "INT +4"]
resistances: ["Poison"]
senses: ["darkvision 60 ft"]
spell_slots: {"1": 4, "2": 2}
---

# Kira

## Ability Scores
| STR | DEX | CON | INT | WIS | CHA |
|-----|-----|-----|-----|-----|-----|
| 8 (-1) | 18 (+4) | 14 (+2) | 13 (+1) | 12 (+1) | 10 (+0) |

## Proficiencies
- **Skills:** Stealth (+10*), Perception (+4), Sleight of Hand (+7)
`;

describe("indexer PC sync", () => {
  it("imports stats, saves, skills, senses and resistances from the dossier", () => {
    writeFileSync(join(tmpDir, "characters", "kira.md"), SHEET);
    indexCampaign(campaignDb);

    const pc = new PCDAL(campaignDb.db).getByName("Kira")!;
    expect([pc.str, pc.dex, pc.con, pc.int, pc.wis, pc.cha]).toEqual([8, 18, 14, 13, 12, 10]);
    expect(pc.proficiency_bonus).toBe(3);
    // Computed from abilities + proficiency, not copied from the sheet text.
    expect(pc.saves_json).toEqual({ dex: 7, int: 4 });
    expect(pc.resistances_json).toEqual(["poison"]);
    expect(pc.senses_json).toEqual({ darkvision: 60 });
    expect(pc.spell_slots_json).toEqual({ max: { "1": 4, "2": 2 }, current: { "1": 4, "2": 2 } });

    const equip = new PCEquipmentDAL(campaignDb.db);
    expect(equip.listSaveProficiencies(pc.id).sort()).toEqual(["dex", "int"]);
    const skills = Object.fromEntries(equip.listSkills(pc.id).map((s) => [s.skill, s.proficient]));
    expect(skills).toEqual({ stealth: 2, perception: 1, sleight_of_hand: 1 });
  });

  it("keeps live HP and spent spell slots across a reindex", () => {
    writeFileSync(join(tmpDir, "characters", "kira.md"), SHEET);
    indexCampaign(campaignDb);
    const dal = new PCDAL(campaignDb.db);
    const pc = dal.getByName("Kira")!;
    dal.update(pc.id, {
      current_hp: 12,
      spell_slots_json: { max: { "1": 4, "2": 2 }, current: { "1": 1, "2": 0 } },
    });

    indexCampaign(campaignDb);
    const after = dal.getByName("Kira")!;
    expect(after.current_hp).toBe(12);
    expect(after.spell_slots_json?.current).toEqual({ "1": 1, "2": 0 });
  });

  it("clamps current HP when the DM lowers max HP", () => {
    writeFileSync(join(tmpDir, "characters", "kira.md"), SHEET);
    indexCampaign(campaignDb);
    writeFileSync(join(tmpDir, "characters", "kira.md"), SHEET.replace("max_hp: 38", "max_hp: 30"));
    indexCampaign(campaignDb);
    expect(new PCDAL(campaignDb.db).getByName("Kira")!.current_hp).toBe(30);
  });

  it("parses the starter campaign sheets", () => {
    for (const f of ["bram.md", "miravel.md", "tharivol.md"]) {
      copyFileSync(join(STARTER, "characters", f), join(tmpDir, "characters", f));
    }
    indexCampaign(campaignDb);
    const dal = new PCDAL(campaignDb.db);
    const bram = dal.getByName("Bram")!;
    expect(bram.dex).toBe(16);
    expect(bram.saves_json).toEqual({ dex: 5, int: 2 });
    expect(dal.getByName("Miravel")!.resistances_json).toEqual(["fire"]);
    expect(dal.getByName("Tharivol")!.str).toBe(16);

    const equip = new PCEquipmentDAL(campaignDb.db);
    const weapons = (name: string) =>
      Object.fromEntries(equip.listWeapons(dal.getByName(name)!.id).map((w) => [w.name, w]));
    const b = weapons("Bram");
    expect(Object.keys(b).sort()).toEqual(["Dagger", "Rapier", "Shortbow"]);
    expect(b.Rapier).toMatchObject({ to_hit: 5, damage_dice: "1d8", damage_bonus: 3, damage_type: "piercing" });
    expect(b.Dagger).toMatchObject({ range_normal: 20, range_long: 60 });
    expect(b.Dagger.properties).toEqual(expect.arrayContaining(["finesse", "thrown"]));
    expect(b.Shortbow.properties).toContain("ranged");
    const t = weapons("Tharivol");
    expect(t.Longsword).toMatchObject({ to_hit: 5, damage_dice: "1d8" });
    expect(t.Longsword.properties).toContain("versatile:1d10");
    expect(t.Javelin).toMatchObject({ to_hit: 5, range_normal: 30 });
    const m = weapons("Miravel");
    expect(m.Quarterstaff.to_hit).toBe(1); // STR -1 + 2
    expect(m.Dagger.to_hit).toBe(3); // finesse → DEX +1 + 2
  });

  it("removes proficiencies and weapons that are no longer on the sheet, keeps spell attacks", () => {
    copyFileSync(join(STARTER, "characters", "bram.md"), join(tmpDir, "characters", "bram.md"));
    indexCampaign(campaignDb);
    const dal = new PCDAL(campaignDb.db);
    const equip = new PCEquipmentDAL(campaignDb.db);
    const bram = dal.getByName("Bram")!;
    equip.addSkill(bram.id, "athletics", "str", 1);
    equip.addWeapon({ pc_id: bram.id, name: "Old Club", to_hit: 1, damage_dice: "1d4", damage_type: "bludgeoning" });
    equip.addWeapon({ pc_id: bram.id, name: "Shocking Grasp", to_hit: 4, damage_dice: "1d8", damage_type: "lightning", properties: ["cantrip"] });
    const rapierId = equip.listWeapons(bram.id).find((w) => w.name === "Rapier")!.id;

    indexCampaign(campaignDb);
    expect(equip.listSkills(bram.id).map((s) => s.skill)).not.toContain("athletics");
    const names = equip.listWeapons(bram.id).map((w) => w.name);
    expect(names).not.toContain("Old Club");
    expect(names).toContain("Shocking Grasp");
    expect(equip.listWeapons(bram.id).find((w) => w.name === "Rapier")!.id).toBe(rapierId);
  });
});
