import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CampaignDB } from "../db.js";
import { migrate } from "../migrate.js";

let tmpDir: string;
let migDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "archclaude-migrate-"));
  migDir = join(tmpDir, "migrations");
  mkdirSync(migDir);
  writeFileSync(
    join(migDir, "0001_init.sql"),
    `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
     CREATE TABLE pcs (id INTEGER PRIMARY KEY, name TEXT);`,
  );
});
afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

function columns(db: CampaignDB): string[] {
  return (db.db.prepare("PRAGMA table_info(pcs)").all() as { name: string }[]).map((c) => c.name);
}

describe("migrate", () => {
  it("is idempotent on the real migrations", () => {
    const db = new CampaignDB(tmpDir);
    expect(migrate(db)).toBeGreaterThan(0);
    expect(migrate(db)).toBe(0);
    db.close();
  });

  it("rolls back a half-applied migration so it can be fixed and rerun", () => {
    const db = new CampaignDB(tmpDir);
    writeFileSync(
      join(migDir, "0002_bad.sql"),
      `ALTER TABLE pcs ADD COLUMN str INTEGER;
       ALTER TABLE no_such_table ADD COLUMN x INTEGER;`,
    );
    expect(() => migrate(db, migDir)).toThrow();
    // Nothing from the failed run sticks, not even 0001.
    expect(db.db.prepare("SELECT name FROM sqlite_master WHERE name='pcs'").get()).toBeUndefined();

    writeFileSync(join(migDir, "0002_bad.sql"), `ALTER TABLE pcs ADD COLUMN str INTEGER;`);
    expect(migrate(db, migDir)).toBe(2);
    expect(columns(db)).toContain("str");
    const versions = db.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all();
    expect(versions).toEqual([{ version: 1 }, { version: 2 }]);
    db.close();
  });

  it("a second connection finds nothing to apply", () => {
    const a = new CampaignDB(tmpDir);
    const b = new CampaignDB(tmpDir);
    expect(migrate(a, migDir)).toBe(1);
    expect(migrate(b, migDir)).toBe(0);
    a.close();
    b.close();
  });
});
