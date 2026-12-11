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
import { join, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CampaignDB, migrate, ActionQueueDAL } from "@archclaude/state";
import { resolveCampaignDir, findRepoRoot } from "@archclaude/shared";
import { connectOrHost, getOrCreateHubToken, DEFAULT_HUB_PORT } from "@archclaude/hub";
import { ClaudeSession, type DMEvent } from "./claude-session.js";
import { AutoTrigger, autoPrompt, type PendingAction } from "./auto-trigger.js";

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
  };
}

interface SessionFile {
  campaign_dir: string;
  session_id: string | null;
  auto: boolean;
}

async function main() {
  const { port, host, hubPort, model } = getArgs();
  const here = fileURLToPath(import.meta.url);
  const repoRoot = findRepoRoot(here) ?? process.cwd();
  const campaignDir = resolveCampaignDir({ fromUrl: import.meta.url });
  const publicDir = resolve(here, "..", "..", "public");
  const themeDir = resolve(here, "..", "..", "..", "ui-theme");

  const db = new CampaignDB(campaignDir);
  migrate(db);
  const queue = new ActionQueueDAL(db.db);
  const pendingActions = (): PendingAction[] =>
    queue.listPending().map((a) => ({ id: a.id, player_id: a.player_id, action_type: a.action_type, payload: a.payload_json }));

  // ── Persisted DM state (conversation id, auto mode) per campaign ──
  const stateFile = join(repoRoot, ".archclaude", "dm-session.json");
  let saved: SessionFile = { campaign_dir: campaignDir, session_id: null, auto: true };
  if (existsSync(stateFile)) {
    try {
      const s = JSON.parse(readFileSync(stateFile, "utf-8")) as SessionFile;
      if (s.campaign_dir === campaignDir) saved = s;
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

  // ── Claude ──
  const claude = new ClaudeSession(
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
        `Edit(/${campaignDir}/**)`,
        `Write(/${campaignDir}/**)`,
      ],
      appendSystemPrompt: SYSTEM_PROMPT,
      model,
      onEvent: emit,
      onSessionId: (id) => {
        saved.session_id = id;
        persist();
      },
    },
    saved.session_id,
  );

  // ── Turn scheduling: DM messages first, then player-triggered turns ──
  const dmInbox: string[] = [];
  const trigger = new AutoTrigger();
  trigger.markSeen(queue.listPending().map((a) => a.id)); // don't fire on stale actions at boot
  let autoBatch: PendingAction[] | null = null;
  let busy = false;

  const stateSnapshot = () => ({
    busy,
    auto: saved.auto,
    session_id: claude.id,
    campaign_dir: campaignDir,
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
        saved.session_id = null;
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
      json(res, { error: (err as Error).message }, 500);
    }
  });

  server.listen(port, host, () => {
    console.log(`DM console: http://${host === "0.0.0.0" ? "localhost" : host}:${port}`);
    console.log(`Campaign: ${campaignDir}`);
    console.log(`Auto mode: ${saved.auto ? "on" : "off"}${saved.session_id ? ` · resuming conversation ${saved.session_id}` : ""}`);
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
