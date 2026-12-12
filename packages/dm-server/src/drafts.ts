/**
 * Character drafts: a player builds a new character on their phone, sends it
 * to the DM, and the DM approves it into the campaign (or sends it back).
 *
 * Like seats, each phone holds a random token for its draft; only its SHA-256
 * is stored. Drafts are persisted to `.archclaude/character-drafts.json` and
 * belong to one campaign.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Build } from "@archclaude/rules";
import { TableError } from "./table.js";

export const DRAFTS_FILE = join(".archclaude", "character-drafts.json");

export type DraftStatus = "editing" | "submitted" | "approved";

export interface Draft {
  id: string;
  /** "levelup": the DM granted a level and the player picks what it brings (reached through their seat). */
  kind?: "create" | "levelup";
  campaign_dir: string;
  player: string;
  build: Build;
  status: DraftStatus;
  /** The DM's note when sending it back. */
  note?: string;
  updated: string;
  pc_id?: number;
  pc_name?: string;
  token_hash: string;
  /** A seat taken for the player on approval, handed to their phone once. */
  seat_token?: string;
}

/** What phones and the console see (never the token hash). */
export type PublicDraft = Omit<Draft, "token_hash" | "seat_token">;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class Drafts {
  private drafts: Draft[] = [];

  constructor(private readonly file: string, private readonly onChange: () => void = () => {}) {
    if (existsSync(file)) {
      try { this.drafts = JSON.parse(readFileSync(file, "utf-8")) as Draft[]; } catch { /* start empty */ }
    }
  }

  static view(d: Draft): PublicDraft {
    const { token_hash: _t, seat_token: _s, ...rest } = d;
    return rest;
  }

  create(campaignDir: string, player: string): { token: string; draft: Draft } {
    const name = player.trim().slice(0, 40);
    if (!name) throw new TableError("Escribí tu nombre.", 400);
    const token = randomBytes(24).toString("base64url");
    const draft: Draft = {
      id: randomUUID(),
      campaign_dir: campaignDir,
      player: name,
      build: { name: "", player: name, level: 1, choices: {} },
      status: "editing",
      updated: new Date().toISOString(),
      token_hash: hash(token),
    };
    this.drafts.push(draft);
    this.changed();
    return { token, draft };
  }

  byToken(token: string | undefined, campaignDir: string): Draft | undefined {
    if (!token) return undefined;
    const h = hash(token);
    return this.drafts.find((d) => d.token_hash && d.token_hash === h && d.campaign_dir === campaignDir);
  }

  byId(id: string, campaignDir: string): Draft | undefined {
    return this.drafts.find((d) => d.id === id && d.campaign_dir === campaignDir);
  }

  /** The pending level-up of a character, if the DM granted one. */
  levelUpOf(pcId: number, campaignDir: string): Draft | undefined {
    return this.drafts.find((d) => d.kind === "levelup" && d.pc_id === pcId && d.campaign_dir === campaignDir);
  }

  startLevelUp(campaignDir: string, pc: { id: number; name: string }, player: string, build: Build): Draft {
    const existing = this.levelUpOf(pc.id, campaignDir);
    if (existing) return existing;
    const draft: Draft = {
      id: randomUUID(),
      kind: "levelup",
      campaign_dir: campaignDir,
      player,
      build,
      status: "editing",
      updated: new Date().toISOString(),
      pc_id: pc.id,
      pc_name: pc.name,
      token_hash: "", // reached through the player's seat, not a draft token
    };
    this.drafts.push(draft);
    this.changed();
    return draft;
  }

  list(campaignDir: string): Draft[] {
    return this.drafts.filter((d) => d.campaign_dir === campaignDir);
  }

  /** Saves the player's progress. Editing a submitted draft takes it back from the DM. */
  save(d: Draft, build: Build): void {
    if (d.status === "approved") throw new TableError("Este personaje ya fue aprobado.", 409);
    d.build = d.kind === "levelup" ? build : { ...build, player: d.player };
    d.status = "editing";
    d.updated = new Date().toISOString();
    this.changed();
  }

  submit(d: Draft): void {
    if (d.status === "approved") throw new TableError("Este personaje ya fue aprobado.", 409);
    d.status = "submitted";
    d.note = undefined;
    d.updated = new Date().toISOString();
    this.changed();
  }

  sendBack(d: Draft, note: string): void {
    d.status = "editing";
    d.note = note.trim().slice(0, 500) || "El DM pidió cambios.";
    d.updated = new Date().toISOString();
    this.changed();
  }

  approve(d: Draft, pc: { id: number; name: string }, seatToken?: string): void {
    d.status = "approved";
    d.pc_id = pc.id;
    d.pc_name = pc.name;
    d.seat_token = seatToken;
    d.note = undefined;
    d.updated = new Date().toISOString();
    this.changed();
  }

  /** The phone picks up the seat it was given, once. */
  takeSeatToken(d: Draft): string | undefined {
    const t = d.seat_token;
    if (t) {
      d.seat_token = undefined;
      this.changed();
    }
    return t;
  }

  remove(d: Draft): void {
    this.drafts = this.drafts.filter((x) => x !== d);
    this.changed();
  }

  private changed(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.drafts, null, 2));
    this.onChange();
  }
}
