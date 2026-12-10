import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CampaignDB } from "../db.js";
import { migrate } from "../migrate.js";
import { ActionQueueDAL } from "../dal/action-queue.js";

let tmpDir: string;
let db: CampaignDB;
let dal: ActionQueueDAL;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "archclaude-queue-"));
  db = new CampaignDB(tmpDir);
  migrate(db);
  dal = new ActionQueueDAL(db.db);
});
afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("ActionQueueDAL", () => {
  it("lists pending actions in submission order and marks them processed", () => {
    const a = dal.enqueue({ player_id: "Bram", action_type: "say", payload: { text: "hi" } });
    dal.enqueue({ player_id: "Mira", action_type: "spell", payload: { spell: "Shield" } });
    expect(dal.listPending().map((x) => x.player_id)).toEqual(["Bram", "Mira"]);

    dal.markProcessed(a.id);
    expect(dal.listPending().map((x) => x.player_id)).toEqual(["Mira"]);
  });

  it("dequeue returns the oldest pending action once", () => {
    dal.enqueue({ player_id: "Bram", action_type: "say", payload: {} });
    dal.enqueue({ player_id: "Mira", action_type: "say", payload: {} });
    expect(dal.dequeue()?.player_id).toBe("Bram");
    expect(dal.dequeue()?.player_id).toBe("Mira");
    expect(dal.dequeue()).toBeUndefined();
  });

  it("clearProcessed removes only processed rows", () => {
    const a = dal.enqueue({ player_id: "Bram", action_type: "say", payload: {} });
    dal.enqueue({ player_id: "Mira", action_type: "say", payload: {} });
    dal.markProcessed(a.id);
    dal.clearProcessed();
    expect(dal.listPending()).toHaveLength(1);
  });
});
