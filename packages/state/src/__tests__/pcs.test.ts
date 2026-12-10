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

describe("PCDAL.applyDamage", () => {
  it("temp HP absorbs first", () => {
    const pc = dal.create(base);
    dal.update(pc.id, { temp_hp: 5 });
    const out = dal.applyDamage(pc.id, 8);
    expect(out.pc.temp_hp).toBe(0);
    expect(out.pc.current_hp).toBe(25);
  });

  it("dropping to 0 makes the PC unconscious and ends concentration", () => {
    const pc = dal.create(base);
    dal.update(pc.id, { concentrating_on: "Bless" });
    const out = dal.applyDamage(pc.id, 30);
    expect(out.pc.current_hp).toBe(0);
    expect(out.dropped_to_zero).toBe(true);
    expect(out.died).toBe(false);
    expect(out.pc.conditions_json).toContain("unconscious");
    expect(out.pc.concentrating_on).toBeNull();
  });

  it("massive damage kills outright", () => {
    const pc = dal.create(base);
    expect(dal.applyDamage(pc.id, 28 + 28).died).toBe(true);
  });

  it("damage at 0 HP is a death save failure, two on a crit, three kills", () => {
    const pc = dal.create(base);
    dal.applyDamage(pc.id, 28);
    expect(dal.applyDamage(pc.id, 3).pc.death_save_failures).toBe(1);
    const out = dal.applyDamage(pc.id, 3, { critical: true });
    expect(out.pc.death_save_failures).toBe(3);
    expect(out.died).toBe(true);
    expect(out.pc.conditions_json).toContain("dead");
  });

  it("returns the concentration DC (min 10, half damage), counting temp HP", () => {
    const pc = dal.create(base);
    dal.update(pc.id, { concentrating_on: "Bless", temp_hp: 30 });
    expect(dal.applyDamage(pc.id, 6).concentration_dc).toBe(10);
    expect(dal.applyDamage(pc.id, 24).concentration_dc).toBe(12);
  });
});

describe("PCDAL.applyHealing", () => {
  it("healing from 0 wakes the PC and resets death saves", () => {
    const pc = dal.create(base);
    dal.applyDamage(pc.id, 28);
    dal.recordDeathSave(pc.id, false);
    const healed = dal.applyHealing(pc.id, 5);
    expect(healed.current_hp).toBe(5);
    expect(healed.conditions_json).not.toContain("unconscious");
    expect(healed.death_save_failures).toBe(0);
  });

  it("caps at max HP and can't revive the dead", () => {
    const pc = dal.create(base);
    expect(dal.applyHealing(pc.id, 100).current_hp).toBe(28);
    dal.applyDamage(pc.id, 100);
    expect(dal.applyHealing(pc.id, 10).current_hp).toBe(0);
  });
});
