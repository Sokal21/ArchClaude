/**
 * Spawns the real resolver against a temp campaign and drives its HTTP API.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

const SERVER = join(import.meta.dirname, "..", "..", "dist", "index.js");
const CLI = join(import.meta.dirname, "..", "..", "..", "cli", "dist", "index.js");
const PORT = 39500 + Math.floor(Math.random() * 400);
const WS_PORT = PORT + 1000;
const PIN = "4321";
const BASE = `http://127.0.0.1:${PORT}`;

let proc: ChildProcess;
let dir: string;

async function post(path: string, body: unknown, pin: string | null = PIN) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(pin ? { "X-Table-Pin": pin } : {}) },
    body: JSON.stringify(body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON in tests
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

beforeAll(async () => {
  dir = join(mkdtempSync(join(tmpdir(), "resolver-api-")), "campaign");
  mkdirSync(join(dir, "characters"), { recursive: true });
  writeFileSync(
    join(dir, "characters", "mira.md"),
    `---
name: Mira
class: Wizard
level: 3
max_hp: 20
ac: 12
saves: ["INT +5", "WIS +3"]
spell_slots: {"1": 2}
---

## Ability Scores
| STR | DEX | CON | INT | WIS | CHA |
|-----|-----|-----|-----|-----|-----|
| 8 | 14 | 12 | 16 | 12 | 10 |

- **Skills:** Arcana (+5), History (+5)
`,
  );
  execFileSync("node", [CLI, "init", dir], { timeout: 15000 });

  proc = spawn("node", [SERVER, "--campaign", dir, "--port", String(PORT), "--ws-port", String(WS_PORT)], {
    env: { ...process.env, ARCHCLAUDE_TABLE_PIN: PIN },
    stdio: "pipe",
  });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${BASE}/api/pcs`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("resolver did not start");
}, 30000);

afterAll(() => {
  proc?.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe("combat resolver API", () => {
  it("rejects writes without the table PIN but allows reads", async () => {
    expect((await post("/api/check", { pc_name: "Mira", skill: "arcana", d20_roll: 10 }, null)).status).toBe(401);
    expect((await post("/api/check", { pc_name: "Mira", skill: "arcana", d20_roll: 10 }, "0000")).status).toBe(401);
    expect((await fetch(`${BASE}/api/pcs`)).status).toBe(200);
  });

  it("resolves a skill check with proficiency from the dossier", async () => {
    const { body } = await post("/api/check", { pc_name: "Mira", skill: "arcana", d20_roll: 10 });
    expect(body.check.total).toBe(15); // 10 + INT 3 + prof 2
  });

  it("resolves a save with save proficiency", async () => {
    const { body } = await post("/api/save", { pc_name: "Mira", ability: "int", d20_roll: 8, dc: 13 });
    expect(body.save).toMatchObject({ total: 13, success: true }); // 8 + INT 3 + prof 2
  });

  it("casts a spell: spends the slot and refuses when none are left", async () => {
    const first = await post("/api/spell", { pc_name: "Mira", spell_name: "Shield", level: 1 });
    expect(first.body.cast).toMatchObject({ spell_save_dc: 13, spell_attack_bonus: 5, slots_left: { "1": 1 } });
    await post("/api/spell", { pc_name: "Mira", spell_name: "Shield", level: 1 });
    const third = await post("/api/spell", { pc_name: "Mira", spell_name: "Shield", level: 1 });
    expect(third.body.error).toMatch(/No level 1/);
  });

  it("applies damage to a PC through the shared damage rules and queues it for Claude", async () => {
    const pcs = (await (await fetch(`${BASE}/api/pcs`)).json()) as { pcs: { id: number; name: string }[] };
    const mira = pcs.pcs.find((p) => p.name === "Mira")!;
    const { body } = await post("/api/damage", {
      damage_roll: 25, damage_bonus: 0, damage_type: "slashing", target_id: mira.id, target_type: "pc",
    });
    expect(body.outcome).toMatchObject({ hp: 0, dropped_to_zero: true, died: false });

    const db = new Database(join(dir, "campaign.db"), { readonly: true });
    const types = (db.prepare("SELECT action_type FROM action_queue").all() as { action_type: string }[]).map((r) => r.action_type);
    const events = (db.prepare("SELECT type FROM events").all() as { type: string }[]).map((r) => r.type);
    db.close();
    expect(types).toContain("resolved_damage");
    expect(types).toContain("spell");
    expect(events).toContain("damage_dealt");
  });

  it("rejects unknown skills with a clear error", async () => {
    const { status, body } = await post("/api/check", { pc_name: "Mira", skill: "juggling", d20_roll: 10 });
    expect(status).toBe(400);
    expect(body.error).toMatch(/Unknown skill/);
  });

  it("takes advantage on saves (second d20)", async () => {
    const { body } = await post("/api/save", { pc_name: "Mira", ability: "wis", d20_roll: 3, second_d20_roll: 18, dc: 12, advantage: true });
    expect(body.save.roll).toBe(18);
  });

  it("an unconscious PC can't cast or attack", async () => {
    // Mira was dropped to 0 HP above
    const cast = await post("/api/spell", { pc_name: "Mira", spell_name: "Fire Bolt", level: 0 });
    expect(cast.status).toBe(400);
    expect(cast.body.error).toMatch(/can't take actions \(unconscious\)/);
  });
});
