#!/usr/bin/env node

/**
 * DM server — play from the browser instead of the terminal.
 *
 * Keeps Claude running as the DM (headless Claude Code, with the user's own
 * login) and serves the DM console on http://localhost:3300:
 *   - the human DM chats with Claude from the console;
 *   - when players act in the Player UI, a turn starts automatically;
 *   - the console streams Claude's replies and tool calls live (SSE);
 *   - the TV and phones get a "DM is thinking" status through the hub.
 *
 * The console is bound to localhost by default: it can steer the whole game.
 *
 * Usage: archclaude-dm-server [--port 3300] [--model <model>] [--host 127.0.0.1]
 */

import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { timingSafeEqual } from "node:crypto";
import { join, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CampaignDB, migrate, ActionQueueDAL, PCDAL, indexCampaign } from "@archclaude/state";
import { resolveCampaignDir, findRepoRoot, ACTIVE_CAMPAIGN_FILE } from "@archclaude/shared";
import { connectOrHost, getOrCreateHubToken, getOrCreateTablePin, DEFAULT_HUB_PORT } from "@archclaude/hub";
import { ClaudeSession, type DMEvent } from "./claude-session.js";
import { AutoTrigger, autoPrompt, type PendingAction } from "./auto-trigger.js";
import { Table, TableError, TABLE_FILE, listCampaigns, isKnownCampaign, slugify, campaignName } from "./table.js";

const execFileAsync = promisify(execFile);

const SYSTEM_PROMPT = `You are running headless as the Dungeon Master of an ArchClaude table, driven from a web console. Nobody reads a terminal.
- Plain messages come from the human DM through the DM console. Messages starting with [AUTO] are sent automatically when players act in the Player UI.
- Your reply text goes ONLY to the DM console: keep it short (what you resolved, what you're waiting for, secrets or suggestions for the DM).
- Everything the players should see or hear goes through broadcast_narration (and broadcast_initiative / broadcast_party_status in combat), in the players' language. If you don't broadcast it, the table never sees it.
- When you need a roll or a decision from a player, ask for it in the narration and end your turn. Players answer from the Player UI (attack/save/check forms, or free text) and that wakes you up again. Don't wait or poll.
- You can't run shell commands or edit code. Use the archclaude MCP tools and the project skills (load dm-orchestrator first, combat-director in fights).`;

function getArgs() {
  const args = process.argv.slice(2);
  const get = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  return {
    port: parseInt(get("--port") ?? "3300", 10),
    host: get("--host") ?? "127.0.0.1",
    hubPort: parseInt(get("--hub-port") ?? String(DEFAULT_HUB_PORT), 10),
    model: get("--model") ?? process.env.ARCHCLAUDE_DM_MODEL,
    /** The TV Display, which speaks the narration (and previews voices for the console). */
    tvPort: parseInt(get("--tv-port") ?? "3200", 10),
  };
}

/** Auto mode, and Claude's conversation per campaign (switching back resumes it). */
interface SessionFile {
  auto: boolean;
  sessions: Record<string, string | null>;
}

async function main() {
  const { port, host, hubPort, model, tvPort } = getArgs();
  const here = fileURLToPath(import.meta.url);
  const repoRoot = findRepoRoot(here) ?? process.cwd();
  let campaignDir = resolveCampaignDir({ fromUrl: import.meta.url });
  // The MCP servers Claude starts inherit this, so they always follow the console's campaign.
  process.env.ARCHCLAUDE_CAMPAIGN = campaignDir;
  const publicDir = resolve(here, "..", "..", "public");
  const themeDir = resolve(here, "..", "..", "..", "ui-theme");
  const cliEntry = resolve(here, "..", "..", "..", "cli", "dist", "index.js");
  const tablePin = process.env.ARCHCLAUDE_TABLE_PIN || getOrCreateTablePin(repoRoot);

  let db = new CampaignDB(campaignDir);
  migrate(db);
  let queue = new ActionQueueDAL(db.db);
  let pcs = new PCDAL(db.db);
  const pendingActions = (): PendingAction[] =>
    queue.listPending().map((a) => ({ id: a.id, player_id: a.player_id, action_type: a.action_type, payload: a.payload_json }));

  // ── Persisted DM state (conversation id per campaign, auto mode) ──
  const stateFile = join(repoRoot, ".archclaude", "dm-session.json");
  let saved: SessionFile = { auto: true, sessions: {} };
  if (existsSync(stateFile)) {
    try {
      const s = JSON.parse(readFileSync(stateFile, "utf-8")) as Partial<SessionFile> & { campaign_dir?: string; session_id?: string | null };
      saved = { auto: s.auto ?? true, sessions: s.sessions ?? {} };
      if (s.campaign_dir && s.session_id) saved.sessions[s.campaign_dir] ??= s.session_id; // older single-campaign file
    } catch { /* start fresh */ }
  }
  const persist = () => {
    mkdirSync(join(repoRoot, ".archclaude"), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(saved, null, 2));
  };

  // ── Event log for the console (SSE, replayed to new tabs) ──
  const history: Array<DMEvent & { at: string }> = [];
  const clients = new Set<ServerResponse>();
  let costUsd = 0;
  const emit = (e: DMEvent) => {
    if (e.type === "turn_end" && e.cost_usd) costUsd += e.cost_usd;
    const entry = { ...e, at: new Date().toISOString() };
    if (e.type !== "delta") {
      history.push(entry);
      if (history.length > 400) history.splice(0, history.length - 400);
    }
    const data = `data: ${JSON.stringify(entry)}\n\n`;
    for (const c of clients) c.write(data);
  };
  const pushState = () => {
    const data = `event: state\ndata: ${JSON.stringify(stateSnapshot())}\n\n`;
    for (const c of clients) c.write(data);
  };

  // ── Hub: tell the TV and phones when the DM is thinking ──
  const hub = await connectOrHost({
    port: hubPort,
    token: getOrCreateHubToken(repoRoot),
    clientOnly: true,
    log: (m) => console.error(m),
  });
  const publishStatus = (state: "thinking" | "idle") =>
    hub.publish({ type: "dm_status", payload: { state } });

  // ── The table: campaign, open/closed, who plays whom ──
  const publishTable = () => hub.publish({ type: "table_state", payload: { ...table.view() } });
  const table = new Table(join(repoRoot, TABLE_FILE), campaignDir, () => {
    publishTable();
    pushState();
  });
  publishTable();
  setInterval(publishTable, 15000); // the hub keeps it sticky; this covers a hub restart

  const pinOk = (given: string | string[] | undefined) => {
    const a = Buffer.from(String(given ?? ""));
    const b = Buffer.from(tablePin);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const seatToken = (req: import("node:http").IncomingMessage) => {
    const t = req.headers["x-seat-token"];
    return typeof t === "string" && t ? t : undefined;
  };
  const characters = () => pcs.listActive().map((pc) => ({ id: pc.id, name: pc.name, class: pc.class, level: pc.level }));

  // ── Claude ──
  const makeClaude = (dir: string) => new ClaudeSession(
    {
      cwd: repoRoot,
      mcpConfig: join(repoRoot, ".mcp.json"),
      allowedTools: [
        "mcp__archclaude-campaign-state",
        "mcp__archclaude-map",
        "mcp__archclaude-bestiary",
        "Skill",
        "ToolSearch",
        "Read",
        "Glob",
        "Grep",
        // Session summaries and campaign notes are written inside the campaign only.
        `Edit(/${dir}/**)`,
        `Write(/${dir}/**)`,
      ],
      appendSystemPrompt: SYSTEM_PROMPT,
      model,
      onEvent: emit,
      onSessionId: (id) => {
        saved.sessions[dir] = id;
        persist();
      },
    },
    saved.sessions[dir] ?? null,
  );
  let claude = makeClaude(campaignDir);

  // ── Turn scheduling: DM messages first, then player-triggered turns ──
  const dmInbox: string[] = [];
  let trigger = new AutoTrigger();
  trigger.markSeen(queue.listPending().map((a) => a.id)); // don't fire on stale actions at boot
  let autoBatch: PendingAction[] | null = null;
  let busy = false;

  const stateSnapshot = () => ({
    busy,
    auto: saved.auto,
    session_id: claude.id,
    campaign_dir: campaignDir,
    campaign_name: campaignName(campaignDir),
    table: table.view(),
    // The console only listens on localhost and phones never reach /api/state.
    table_pin: tablePin,
    characters: characters(),
    model: model ?? "default",
    inbox: dmInbox.length,
    cost_usd: Math.round(costUsd * 10000) / 10000,
    pending: pendingActions().map((a) => ({ id: a.id, player: a.player_id, type: a.action_type, payload: a.payload })),
  });

  const runNext = async () => {
    if (busy) return;
    let text: string | undefined;
    let source: "dm" | "auto" = "dm";
    if (dmInbox.length) text = dmInbox.shift();
    else if (autoBatch && saved.auto) {
      text = autoPrompt(autoBatch);
      source = "auto";
      autoBatch = null;
    }
    if (!text) return;
    busy = true;
    publishStatus("thinking");
    pushState();
    try {
      await claude.send(text, source);
    } catch (err) {
      emit({ type: "log", text: `Turn ended with an error: ${(err as Error).message}` });
    } finally {
      busy = false;
      publishStatus("idle");
      pushState();
      setImmediate(() => void runNext());
    }
  };

  setInterval(() => {
    const fresh = trigger.poll(pendingActions(), Date.now());
    if (fresh) {
      autoBatch = [...(autoBatch ?? []), ...fresh];
      if (saved.auto) void runNext();
      pushState();
    }
  }, 1000);
  setInterval(pushState, 5000);

  // ── Campaigns ──
  /** Creates the database the first time, and picks up character sheets edited since. */
  const prepareCampaign = async (dir: string) => {
    if (!existsSync(join(dir, "campaign.db"))) {
      await execFileAsync(process.execPath, [cliEntry, "init", dir]);
      return;
    }
    const d = new CampaignDB(dir);
    try {
      migrate(d);
      indexCampaign(d);
    } finally {
      d.close();
    }
  };

  const switchCampaign = async (dir: string) => {
    await prepareCampaign(dir);
    dmInbox.length = 0;
    autoBatch = null;
    claude.close();
    db.close();
    campaignDir = dir;
    process.env.ARCHCLAUDE_CAMPAIGN = dir;
    // The combat resolver watches this file and reopens the new campaign.
    writeFileSync(join(repoRoot, ACTIVE_CAMPAIGN_FILE), dir + "\n");
    db = new CampaignDB(dir);
    migrate(db);
    queue = new ActionQueueDAL(db.db);
    pcs = new PCDAL(db.db);
    trigger = new AutoTrigger();
    trigger.markSeen(queue.listPending().map((a) => a.id));
    claude = makeClaude(dir);
    history.length = 0;
    costUsd = 0;
    table.setCampaign(dir);
    emit({ type: "log", text: `Campaña: ${campaignName(dir)}` });
    pushState();
  };

  // ── HTTP ──
  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".webp": "image/webp",
  };
  const readBody = (req: import("node:http").IncomingMessage) =>
    new Promise<Record<string, unknown>>((res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        try { res(b ? JSON.parse(b) : {}); } catch { res({}); }
      });
    });
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    try {
      if (path === "/api/events" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        for (const h of history) res.write(`data: ${JSON.stringify(h)}\n\n`);
        res.write(`event: state\ndata: ${JSON.stringify(stateSnapshot())}\n\n`);
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (path === "/api/state" && req.method === "GET") return json(res, stateSnapshot());

      // ── Phones (reached through the Player UI's proxy): see the table, take a seat ──
      if (path === "/api/table" && req.method === "GET") {
        const seat = table.seatOf(seatToken(req));
        return json(res, { ...table.view(), characters: characters(), you: seat ? { pc_id: seat.pc_id, pc_name: seat.pc_name, player: seat.player } : null });
      }
      if (path === "/api/table/claim" && req.method === "POST") {
        if (!pinOk(req.headers["x-table-pin"])) return json(res, { error: "Wrong or missing table PIN", pin_required: true }, 401);
        const { pc_id, player } = await readBody(req);
        const pc = characters().find((c) => c.id === Number(pc_id));
        if (!pc) return json(res, { error: "Ese personaje no está en esta campaña." }, 404);
        const token = table.claim(pc, String(player ?? ""), seatToken(req));
        return json(res, { token, pc_id: pc.id, pc_name: pc.name });
      }
      if (path === "/api/table/release" && req.method === "POST") {
        const token = seatToken(req);
        return json(res, { released: token ? table.release(token) : false });
      }

      // ── Console only (this server listens on localhost; the proxy forwards /api/table alone) ──
      if (path === "/api/console/campaigns" && req.method === "GET") {
        return json(res, { active: campaignDir, campaigns: listCampaigns(repoRoot, [campaignDir]) });
      }
      if (path === "/api/console/campaign" && req.method === "POST") {
        const { dir } = await readBody(req);
        if (typeof dir !== "string" || !isKnownCampaign(repoRoot, dir, [campaignDir])) return json(res, { error: "Unknown campaign" }, 400);
        if (resolve(dir) !== campaignDir) await switchCampaign(resolve(dir));
        return json(res, { active: campaignDir });
      }
      if (path === "/api/console/campaign/new" && req.method === "POST") {
        const { name } = await readBody(req);
        const title = typeof name === "string" ? name.trim().slice(0, 80) : "";
        const slug = slugify(title);
        if (!slug) return json(res, { error: "Poné un nombre para la campaña." }, 400);
        const dir = join(repoRoot, "campaigns", slug);
        if (existsSync(dir)) return json(res, { error: `Ya existe una campaña en campaigns/${slug}.` }, 409);
        await execFileAsync(process.execPath, [cliEntry, "init", dir]);
        const metaFile = join(dir, "campaign.json");
        const meta = JSON.parse(readFileSync(metaFile, "utf-8")) as Record<string, unknown>;
        writeFileSync(metaFile, JSON.stringify({ ...meta, name: title, system: "5e-2014" }, null, 2) + "\n");
        await switchCampaign(dir);
        return json(res, { active: campaignDir });
      }
      if (path === "/api/console/table" && req.method === "POST") {
        const { open } = await readBody(req);
        if (open) {
          // Pick up character sheets written since the campaign was loaded.
          indexCampaign(db);
          table.open();
        } else table.close();
        return json(res, table.view());
      }
      // ── Narrator voice (spoken by the TV; see scripts/lib/tts.mjs) ──
      if (path === "/api/console/voice" && req.method === "GET") {
        try {
          const r = await fetch(`http://127.0.0.1:${tvPort}/tts/voices`);
          return json(res, await r.json());
        } catch {
          return json(res, { available: false, voices: [], error: "La TV no está corriendo" });
        }
      }
      if (path === "/api/console/voice" && req.method === "POST") {
        const { voice } = await readBody(req);
        if (typeof voice !== "string" || !/^[a-z]{2,3}-[A-Z]{2}-[A-Za-z]+Neural$/.test(voice)) {
          return json(res, { error: "Voz inválida" }, 400);
        }
        mkdirSync(join(repoRoot, ".archclaude"), { recursive: true });
        writeFileSync(join(repoRoot, ".archclaude", "narrator-voice"), voice + "\n");
        return json(res, { voice });
      }
      if (path === "/api/console/voice/preview" && req.method === "POST") {
        const { voice } = await readBody(req);
        try {
          const r = await fetch(`http://127.0.0.1:${tvPort}/tts`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ voice, text: "La niebla se arrastra entre los árboles. Algo acecha en la oscuridad, esperando." }),
          });
          if (!r.ok) return json(res, { error: await r.text() }, r.status);
          res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
          return res.end(Buffer.from(await r.arrayBuffer()));
        } catch {
          return json(res, { error: "La TV no está corriendo" }, 502);
        }
      }
      if (path === "/api/console/kick" && req.method === "POST") {
        const { pc_id } = await readBody(req);
        return json(res, { freed: table.kick(Number(pc_id)) });
      }

      if (path === "/api/message" && req.method === "POST") {
        const { text } = await readBody(req);
        if (typeof text !== "string" || !text.trim()) return json(res, { error: "text is required" }, 400);
        dmInbox.push(text.trim());
        void runNext();
        pushState();
        return json(res, { queued: true });
      }
      if (path === "/api/auto" && req.method === "POST") {
        const { enabled } = await readBody(req);
        saved.auto = Boolean(enabled);
        persist();
        if (saved.auto) void runNext();
        pushState();
        return json(res, { auto: saved.auto });
      }
      if (path === "/api/stop" && req.method === "POST") {
        dmInbox.length = 0;
        autoBatch = null;
        claude.stop();
        return json(res, { stopped: true });
      }
      if (path === "/api/new-conversation" && req.method === "POST") {
        dmInbox.length = 0;
        autoBatch = null;
        claude.reset();
        saved.sessions[campaignDir] = null;
        persist();
        history.length = 0;
        costUsd = 0;
        emit({ type: "log", text: "New conversation: Claude starts fresh (the campaign state is kept)." });
        pushState();
        return json(res, { reset: true });
      }
      if (req.method !== "GET") return json(res, { error: "Not found" }, 404);

      const fromTheme = path.startsWith("/theme/");
      const base = fromTheme ? themeDir : publicDir;
      const rel = fromTheme ? path.slice("/theme".length) : path === "/" ? "/index.html" : path;
      const file = resolve(base, "." + decodeURIComponent(rel));
      if (!file.startsWith(base + sep) || !existsSync(file) || (fromTheme && !/\.(css|woff2|webp)$/.test(file))) {
        res.writeHead(404).end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
      res.end(await readFile(file));
    } catch (err) {
      if (err instanceof TableError) return json(res, { error: err.message }, err.status);
      json(res, { error: (err as Error).message }, 500);
    }
  });

  server.listen(port, host, () => {
    console.log(`DM console: http://${host === "0.0.0.0" ? "localhost" : host}:${port}`);
    console.log(`Campaign: ${campaignDir}`);
    const sid = saved.sessions[campaignDir];
    console.log(`Auto mode: ${saved.auto ? "on" : "off"}${sid ? ` · resuming conversation ${sid}` : ""}`);
  });

  const shutdown = () => {
    claude.close();
    void hub.close();
    server.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
