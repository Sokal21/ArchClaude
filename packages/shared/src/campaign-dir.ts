/**
 * Single source of truth for "which campaign are we playing?".
 *
 * Every service (MCP servers, combat resolver) resolves the campaign the
 * same way, so Claude Code and `pnpm play` always point at the same DB:
 *
 *   1. `--campaign <dir>` CLI flag
 *   2. `CAMPAIGN_DIR` or `ARCHCLAUDE_CAMPAIGN` env var
 *   3. `<repo>/.archclaude/active-campaign` (written by `pnpm play <dir>`)
 *   4. `<repo>/examples/starter-campaign`
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const ACTIVE_CAMPAIGN_FILE = join(".archclaude", "active-campaign");

/** Walks up from `start` until it finds the pnpm workspace root. */
export function findRepoRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function resolveCampaignDir(opts: {
  /** `import.meta.url` of the calling entry point, used to locate the repo. */
  fromUrl: string;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
}): string {
  const argv = opts.argv ?? process.argv;
  const env = opts.env ?? process.env;

  const idx = argv.indexOf("--campaign");
  if (idx !== -1 && argv[idx + 1]) return resolve(argv[idx + 1]);

  const fromEnv = env.CAMPAIGN_DIR || env.ARCHCLAUDE_CAMPAIGN;
  if (fromEnv) return resolve(fromEnv);

  const root = findRepoRoot(dirname(fileURLToPath(opts.fromUrl))) ?? process.cwd();
  const activeFile = join(root, ACTIVE_CAMPAIGN_FILE);
  if (existsSync(activeFile)) {
    const p = readFileSync(activeFile, "utf-8").trim();
    if (p) return isAbsolute(p) ? p : resolve(root, p);
  }
  return join(root, "examples", "starter-campaign");
}
