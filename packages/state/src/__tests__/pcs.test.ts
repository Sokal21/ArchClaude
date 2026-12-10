import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CampaignDB } from "../db.js";
import { migrate } from "../migrate.js";
import { PCDAL } from "../dal/pcs.js";

let tmpDir: string;
let campaignDb: CampaignDB;
let dal: PCDAL;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "archclaude-pcs-"));
  campaignDb = new CampaignDB(tmpDir);
  migrate(campaignDb);
  dal = new PCDAL(campaignDb.db);
});

afterEach(() => {
  campaignDb.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const base = { name: "Tharivol", level: 3, max_hp: 28, current_hp: 28, ac: 18 };

describe("PCDAL.update", () => {
  it("persists ability scores and proficiency bonus", () => {
    const pc = dal.create(base);
    const updated = dal.update(pc.id, {
      str: 16, dex: 10, con: 14, int: 8, wis: 12, cha: 15, proficiency_bonus: 2,
    });
    expect([updated.str, updated.dex, updated.con, updated.int, updated.wis, updated.cha])
      .toEqual([16, 10, 14, 8, 12, 15]);
    expect(updated.proficiency_bonus).toBe(2);
  });

  it("sets and clears concentration", () => {
    const pc = dal.create(base);
    expect(dal.update(pc.id, { concentrating_on: "Bless" }).concentrating_on).toBe("Bless");
    expect(dal.update(pc.id, { concentrating_on: null }).concentrating_on).toBeNull();
  });
});

describe("PCDAL.longRest", () => {
  it("restores HP, resets death saves and concentration, keeps non-HP conditions", () => {
    const pc = dal.create(base);
    dal.update(pc.id, {
      current_hp: 0,
      concentrating_on: "Bless",
      conditions_json: ["unconscious", "cursed"],
    });
    dal.recordDeathSave(pc.id, false);
    dal.recordDeathSave(pc.id, true);

    const rested = dal.longRest(pc.id);
    expect(rested.current_hp).toBe(28);
    expect(rested.death_save_failures).toBe(0);
    expect(rested.death_save_successes).toBe(0);
    expect(rested.concentrating_on).toBeNull();
    expect(rested.conditions_json).toEqual(["cursed"]);
  });
});

describe("PCDAL.tickConditions", () => {
  it("decrements numeric durations and leaves non-numeric suffixes alone", () => {
    const pc = dal.create(base);
    dal.update(pc.id, { conditions_json: ["frightened:2", "blessed:1", "marked:hunter", "prone"] });
    const result = dal.tickConditions(pc.id);
    expect(result.removed).toEqual(["blessed"]);
    expect(result.remaining).toEqual(["frightened:1", "marked:hunter", "prone"]);
  });
});
