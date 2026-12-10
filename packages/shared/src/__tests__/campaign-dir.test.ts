import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { resolveCampaignDir } from "../campaign-dir.js";

let root: string;
let fromUrl: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archclaude-root-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "packages", "x", "dist"), { recursive: true });
  fromUrl = pathToFileURL(join(root, "packages", "x", "dist", "index.js")).href;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("resolveCampaignDir", () => {
  it("prefers --campaign over env and active file", () => {
    expect(resolveCampaignDir({ fromUrl, argv: ["node", "x", "--campaign", "/a"], env: { CAMPAIGN_DIR: "/b" } })).toBe("/a");
  });

  it("uses env when no flag", () => {
    expect(resolveCampaignDir({ fromUrl, argv: [], env: { ARCHCLAUDE_CAMPAIGN: "/b" } })).toBe("/b");
  });

  it("reads the active-campaign file relative to the repo root", () => {
    mkdirSync(join(root, ".archclaude"));
    writeFileSync(join(root, ".archclaude", "active-campaign"), "campaigns/mine\n");
    expect(resolveCampaignDir({ fromUrl, argv: [], env: {} })).toBe(join(root, "campaigns", "mine"));
  });

  it("falls back to the starter campaign", () => {
    expect(resolveCampaignDir({ fromUrl, argv: [], env: {} })).toBe(join(root, "examples", "starter-campaign"));
  });
});
