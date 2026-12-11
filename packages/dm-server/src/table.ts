/**
 * The table: which campaign the DM is running, whether players can join yet,
 * and which phone holds which character.
 *
 * The DM server is the only writer. The state is persisted to
 * `.archclaude/table.json` (so a restart keeps everyone seated) and published
 * to the hub as the sticky `table_state` message (so phones and the TV follow
 * it live). The combat resolver reads the file to refuse rolls while the
 * table is closed.
 *
 * Seat tokens are random secrets kept by each phone; only their SHA-256 is
 * stored, and the public view never includes them.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";

export const TABLE_FILE = join(".archclaude", "table.json");

export type TableStatus = "closed" | "open";

export interface Seat {
  pc_id: number;
  pc_name: string;
  player: string;
  token_hash: string;
  since: string;
}

export interface TableData {
  status: TableStatus;
  campaign_dir: string;
  seats: Seat[];
}

export interface PublicTable {
  status: TableStatus;
  campaign_dir: string;
  campaign_name: string;
  seats: Array<{ pc_id: number; pc_name: string; player: string }>;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class Table {
  private data: TableData;

  constructor(
    private readonly file: string,
    campaignDir: string,
    private readonly onChange: (view: PublicTable) => void = () => {},
  ) {
    this.data = { status: "closed", campaign_dir: campaignDir, seats: [] };
    if (existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf-8")) as TableData;
        // Seats belong to one campaign; a different campaign starts closed and empty.
        if (saved.campaign_dir === campaignDir) this.data = { ...this.data, ...saved };
      } catch { /* start closed */ }
    }
    this.save();
  }

  get status(): TableStatus { return this.data.status; }
  get campaignDir(): string { return this.data.campaign_dir; }

  view(): PublicTable {
    return {
      status: this.data.status,
      campaign_dir: this.data.campaign_dir,
      campaign_name: campaignName(this.data.campaign_dir),
      seats: this.data.seats.map(({ pc_id, pc_name, player }) => ({ pc_id, pc_name, player })),
    };
  }

  open(): void { this.data.status = "open"; this.changed(); }

  /** Closing the table keeps the seats: reopening it puts everyone back. */
  close(): void { this.data.status = "closed"; this.changed(); }

  /** A new campaign: the table closes and every seat is freed. */
  setCampaign(dir: string): void {
    this.data = { status: "closed", campaign_dir: dir, seats: [] };
    this.changed();
  }

  /**
   * Seats a player at a character. A phone that already holds a seat moves to
   * the new one. Returns the token the phone must keep.
   */
  claim(pc: { id: number; name: string }, player: string, currentToken?: string): string {
    if (this.data.status !== "open") throw new TableError("La mesa está cerrada: esperá a que el DM la abra.", 409);
    const name = player.trim().slice(0, 40);
    if (!name) throw new TableError("Escribí tu nombre.", 400);
    const mine = currentToken ? hash(currentToken) : undefined;
    const taken = this.data.seats.find((s) => s.pc_id === pc.id);
    if (taken && taken.token_hash !== mine) throw new TableError(`${pc.name} ya lo está jugando ${taken.player}.`, 409);
    if (mine) this.data.seats = this.data.seats.filter((s) => s.token_hash !== mine);
    const token = randomBytes(24).toString("base64url");
    this.data.seats.push({ pc_id: pc.id, pc_name: pc.name, player: name, token_hash: hash(token), since: new Date().toISOString() });
    this.changed();
    return token;
  }

  /** The seat a phone holds, if any. */
  seatOf(token: string | undefined): Seat | undefined {
    if (!token) return undefined;
    const h = hash(token);
    return this.data.seats.find((s) => s.token_hash === h);
  }

  release(token: string): boolean {
    const h = hash(token);
    const before = this.data.seats.length;
    this.data.seats = this.data.seats.filter((s) => s.token_hash !== h);
    if (this.data.seats.length === before) return false;
    this.changed();
    return true;
  }

  /** The DM frees a character (a player left, or took the wrong one). */
  kick(pcId: number): boolean {
    const before = this.data.seats.length;
    this.data.seats = this.data.seats.filter((s) => s.pc_id !== pcId);
    if (this.data.seats.length === before) return false;
    this.changed();
    return true;
  }

  private changed(): void {
    this.save();
    this.onChange(this.view());
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
}

export class TableError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

// ── Campaigns ──

export interface CampaignInfo {
  dir: string;
  name: string;
  /** Path relative to the repo, for display. */
  rel: string;
}

/** Where campaigns live: the bundled examples and the user's own. */
export const CAMPAIGN_ROOTS = ["campaigns", "examples"];

export function campaignName(dir: string): string {
  try {
    const meta = JSON.parse(readFileSync(join(dir, "campaign.json"), "utf-8")) as { name?: string };
    if (meta.name) return meta.name;
  } catch { /* fall back to the folder name */ }
  return dir.split(sep).filter(Boolean).at(-1) ?? dir;
}

export function listCampaigns(repoRoot: string, extra: string[] = []): CampaignInfo[] {
  const dirs = new Set<string>();
  for (const root of CAMPAIGN_ROOTS) {
    const base = join(repoRoot, root);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const dir = join(base, entry);
      if (statSync(dir).isDirectory() && existsSync(join(dir, "campaign.json"))) dirs.add(dir);
    }
  }
  for (const d of extra) if (existsSync(join(d, "campaign.json"))) dirs.add(resolve(d));
  return [...dirs]
    .map((dir) => ({ dir, name: campaignName(dir), rel: relative(repoRoot, dir) || dir }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A folder name for a new campaign: "La Cripta del Rey" → "la-cripta-del-rey". */
export function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** Only campaign folders the console listed may be selected. */
export function isKnownCampaign(repoRoot: string, dir: string, extra: string[] = []): boolean {
  const target = resolve(dir);
  return listCampaigns(repoRoot, extra).some((c) => c.dir === target);
}
