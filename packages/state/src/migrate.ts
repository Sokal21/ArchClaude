/**
 * Schema migration runner.
 *
 * Reads SQL files from the migrations/ directory and applies any that
 * haven't been run yet. Migrations are numbered sequentially (0001, 0002, ...)
 * and tracked in the schema_migrations table.
 *
 * Design: all pending migrations run inside one BEGIN IMMEDIATE transaction.
 * IMMEDIATE takes the write lock up front, so when two processes start at
 * once (state-mcp and combat-resolver both call migrate()) the second waits,
 * re-reads the applied versions and finds nothing left to do. If any
 * statement fails, everything rolls back and the error propagates, leaving
 * the DB exactly as it was. Never edit a migration that has shipped — add a
 * new one.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { CampaignDB } from "./db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// When running from source (vitest): __dirname is .../src, migrations at ./migrations
// When running from dist: __dirname is .../dist, migrations at ../src/migrations
const MIGRATIONS_DIR_CANDIDATES = [
  join(__dirname, "migrations"),           // from source (src/migrations)
  join(__dirname, "..", "src", "migrations"), // from dist (../src/migrations)
];

interface MigrationFile {
  version: number;
  filename: string;
  path: string;
}

function findMigrationsDir(): string {
  for (const candidate of MIGRATIONS_DIR_CANDIDATES) {
    try {
      readdirSync(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(
    `Could not find migrations directory. Tried: ${MIGRATIONS_DIR_CANDIDATES.join(", ")}`,
  );
}

function discoverMigrations(dir: string): MigrationFile[] {
  const files = readdirSync(dir);

  return files
    .filter((f) => f.endsWith(".sql"))
    .map((f) => ({
      version: parseInt(f.split("_")[0], 10),
      filename: f,
      path: join(dir, f),
    }))
    .sort((a, b) => a.version - b.version);
}

function getAppliedVersions(campaignDb: CampaignDB): Set<number> {
  // The schema_migrations table might not exist yet (fresh DB)
  const tableExists = campaignDb.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
    )
    .get();

  if (!tableExists) {
    return new Set();
  }

  const rows = campaignDb.db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all() as { version: number }[];

  return new Set(rows.map((r) => r.version));
}

/**
 * Apply all pending migrations to the campaign database.
 * Returns the number of migrations applied.
 */
export function migrate(
  campaignDb: CampaignDB,
  migrationsDir: string = findMigrationsDir(),
): number {
  const migrations = discoverMigrations(migrationsDir);

  const run = campaignDb.db.transaction((): number => {
    const applied = getAppliedVersions(campaignDb);
    const pending = migrations.filter((m) => !applied.has(m.version));
    for (const migration of pending) {
      campaignDb.db.exec(readFileSync(migration.path, "utf-8"));
      // Files record themselves, but don't rely on it.
      campaignDb.db
        .prepare(
          "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, datetime('now'))",
        )
        .run(migration.version);
    }
    return pending.length;
  });

  return run.immediate();
}
