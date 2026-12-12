import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Drafts } from "../drafts.js";

const file = () => join(mkdtempSync(join(tmpdir(), "drafts-")), "drafts.json");

describe("Drafts", () => {
  it("creates a draft only its phone can reach", () => {
    const f = file();
    const d = new Drafts(f);
    const { token, draft } = d.create("/camp", "Ana");
    expect(d.byToken(token, "/camp")).toBe(draft);
    expect(d.byToken("nope", "/camp")).toBeUndefined();
    expect(d.byToken(token, "/other")).toBeUndefined();
    expect(readFileSync(f, "utf-8")).not.toContain(token);
    expect(JSON.stringify(Drafts.view(draft))).not.toContain("token");
  });

  it("requires a player name", () => {
    expect(() => new Drafts(file()).create("/camp", "  ")).toThrow();
  });

  it("editing a submitted draft takes it back", () => {
    const d = new Drafts(file());
    const { draft } = d.create("/camp", "Ana");
    d.submit(draft);
    expect(draft.status).toBe("submitted");
    d.save(draft, { name: "Lia", level: 1, choices: {} });
    expect(draft.status).toBe("editing");
    expect(draft.build.player).toBe("Ana");
  });

  it("sending back keeps the DM's note until resubmitted", () => {
    const d = new Drafts(file());
    const { draft } = d.create("/camp", "Ana");
    d.submit(draft);
    d.sendBack(draft, "Cambiá el nombre");
    expect(draft).toMatchObject({ status: "editing", note: "Cambiá el nombre" });
    d.submit(draft);
    expect(draft.note).toBeUndefined();
  });

  it("hands the seat token over once, and approved drafts are locked", () => {
    const d = new Drafts(file());
    const { draft } = d.create("/camp", "Ana");
    d.approve(draft, { id: 7, name: "Lia" }, "seat-secret");
    expect(d.takeSeatToken(draft)).toBe("seat-secret");
    expect(d.takeSeatToken(draft)).toBeUndefined();
    expect(() => d.save(draft, { name: "X", level: 1, choices: {} })).toThrow();
  });

  it("survives a restart", () => {
    const f = file();
    const { token } = new Drafts(f).create("/camp", "Ana");
    expect(new Drafts(f).byToken(token, "/camp")?.player).toBe("Ana");
  });
});

describe("level-up drafts", () => {
  it("one per character, not reachable by draft token", () => {
    const d = new Drafts(file());
    const build = { name: "Lia", level: 4, choices: {} };
    const a = d.startLevelUp("/camp", { id: 3, name: "Lia" }, "Ana", build);
    const b = d.startLevelUp("/camp", { id: 3, name: "Lia" }, "Ana", build);
    expect(a).toBe(b);
    expect(d.levelUpOf(3, "/camp")?.kind).toBe("levelup");
    expect(d.byToken("", "/camp")).toBeUndefined();
  });
});
