/**
 * Event hub — the WebSocket every screen at the table listens to (port 3100).
 *
 * Two kinds of clients:
 * - Publishers (map MCP, combat resolver) connect with `?token=<hub token>`.
 *   Whatever they send is relayed to every other client.
 * - Viewers (TV display, Player UI, any browser) connect without a token.
 *   They only receive; anything they send is ignored, so nobody on the LAN
 *   can fake narration or reach Claude through this socket.
 *
 * The hub runs on its own (`pnpm play` starts it) so the screens keep working
 * whether or not Claude Code is open. If nothing else is hosting it, the map
 * MCP hosts one in-process (see `connectOrHost`).
 *
 * Late joiners: the hub replays the latest initiative/party status and recent
 * narration, then asks publishers for a fresh `map_sync` via `sync_request`.
 */

import { WebSocketServer, WebSocket } from "ws";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IncomingMessage } from "node:http";

export const DEFAULT_HUB_PORT = 3100;
export const HUB_TOKEN_FILE = join(".archclaude", "hub-token");
export const TABLE_PIN_FILE = join(".archclaude", "table-pin");

/**
 * The 4-digit PIN players type into the Player UI once. Keeps people on the
 * same WiFi who aren't at the table from submitting actions or changing HP.
 */
export function getOrCreateTablePin(repoRoot: string): string {
  const file = join(repoRoot, TABLE_PIN_FILE);
  if (existsSync(file)) {
    const p = readFileSync(file, "utf-8").trim();
    if (/^\d{4,8}$/.test(p)) return p;
  }
  const pin = String(randomBytes(2).readUInt16BE(0) % 10000).padStart(4, "0");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, pin + "\n", { mode: 0o600 });
  return pin;
}

export interface HubMessage {
  type: string;
  timestamp?: string;
  payload?: Record<string, unknown>;
}

/** Latest-only message types: a new one replaces the old in the replay cache. */
const STICKY_TYPES = new Set(["initiative_update", "party_status_update", "dm_status", "table_state"]);
/** Log-like message types: the last LOG_LIMIT are replayed to late joiners. */
const LOG_TYPES = new Set(["narration_text", "combat_action_resolved", "player_action_submitted"]);
const LOG_LIMIT = 30;

/** Reads the shared publisher token, creating it on first use. */
export function getOrCreateHubToken(repoRoot: string): string {
  const file = join(repoRoot, HUB_TOKEN_FILE);
  if (existsSync(file)) {
    const t = readFileSync(file, "utf-8").trim();
    if (t) return t;
  }
  const token = randomBytes(24).toString("hex");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

export interface Hub {
  /** Send a message to every connected client (used when hosting in-process). */
  publish(msg: HubMessage): void;
  /** Called when a viewer joins and publishers should resend full state. */
  onSyncRequest(fn: () => void): void;
  clientCount(): number;
  close(): Promise<void>;
}

function tokenFrom(req: IncomingMessage): string | null {
  const url = new URL(req.url ?? "/", "http://hub");
  return url.searchParams.get("token");
}

/** Starts a hub. Rejects with EADDRINUSE if the port is taken. */
export function createHub(opts: { port: number; token: string; host?: string }): Promise<Hub> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ port: opts.port, host: opts.host });
    const publishers = new Set<WebSocket>();
    const sticky = new Map<string, string>();
    const log: string[] = [];
    const syncListeners: (() => void)[] = [];

    function remember(type: string, raw: string): void {
      if (STICKY_TYPES.has(type)) sticky.set(type, raw);
      else if (LOG_TYPES.has(type)) {
        log.push(raw);
        if (log.length > LOG_LIMIT) log.shift();
      }
    }

    function relay(raw: string, except?: WebSocket): void {
      for (const client of wss.clients) {
        if (client !== except && client.readyState === WebSocket.OPEN) client.send(raw);
      }
    }

    function requestSync(): void {
      const raw = JSON.stringify({ type: "sync_request", timestamp: new Date().toISOString(), payload: {} });
      for (const p of publishers) if (p.readyState === WebSocket.OPEN) p.send(raw);
      for (const fn of syncListeners) fn();
    }

    wss.on("connection", (ws, req) => {
      const isPublisher = tokenFrom(req) === opts.token;
      if (isPublisher) publishers.add(ws);
      ws.on("close", () => publishers.delete(ws));
      ws.on("error", () => ws.close());

      for (const raw of sticky.values()) ws.send(raw);
      for (const raw of log) ws.send(raw);

      ws.on("message", (data) => {
        if (!isPublisher) return;
        const raw = data.toString();
        let msg: HubMessage;
        try {
          msg = JSON.parse(raw) as HubMessage;
        } catch {
          return;
        }
        if (typeof msg.type !== "string") return;
        remember(msg.type, raw);
        relay(raw, ws);
      });

      if (!isPublisher) requestSync();
    });

    wss.once("error", reject);
    wss.once("listening", () => {
      wss.off("error", reject);
      wss.on("error", (err) => console.error("[hub] error:", err.message));
      resolve({
        publish(msg) {
          const raw = JSON.stringify({ timestamp: new Date().toISOString(), ...msg });
          remember(msg.type, raw);
          relay(raw);
        },
        onSyncRequest(fn) {
          syncListeners.push(fn);
        },
        clientCount: () => wss.clients.size,
        close: () =>
          new Promise<void>((res) => {
            for (const c of wss.clients) c.terminate();
            wss.close(() => res());
          }),
      });
    });
  });
}

export interface HubLink {
  publish(msg: HubMessage): void;
  /** "host" if this process runs the hub, "client" if it joined another. */
  readonly mode: () => "host" | "client";
  close(): Promise<void>;
}

/**
 * Publisher-side connection: joins the hub on `port`, or hosts one if none is
 * running. `onSync` is called whenever a viewer joins (and after reconnects),
 * so the caller can resend full state such as `map_sync`.
 */
export async function connectOrHost(opts: {
  port: number;
  token: string;
  onSync?: () => void;
  /** Only join an existing hub, never host one (combat resolver). */
  clientOnly?: boolean;
  log?: (msg: string) => void;
}): Promise<HubLink> {
  const log = opts.log ?? ((m: string) => console.error(m));

  if (!opts.clientOnly) {
    try {
      const hub = await createHub({ port: opts.port, token: opts.token });
      if (opts.onSync) hub.onSyncRequest(opts.onSync);
      log(`[hub] hosting event hub on port ${opts.port}`);
      return { publish: (m) => hub.publish(m), mode: () => "host", close: () => hub.close() };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }

  let ws: WebSocket | null = null;
  let closed = false;
  let retry: NodeJS.Timeout | null = null;
  let warned = false;

  const connect = () => {
    ws = new WebSocket(`ws://127.0.0.1:${opts.port}/?token=${opts.token}`);
    ws.on("open", () => {
      warned = false;
      log(`[hub] connected to event hub on port ${opts.port}`);
      opts.onSync?.();
    });
    ws.on("message", (data) => {
      try {
        if ((JSON.parse(data.toString()) as HubMessage).type === "sync_request") opts.onSync?.();
      } catch {
        /* ignore */
      }
    });
    ws.on("error", (err) => {
      if (!warned) log(`[hub] not reachable on port ${opts.port} (${err.message}); retrying`);
      warned = true;
    });
    ws.on("close", () => {
      if (!closed) retry = setTimeout(connect, 2000);
    });
  };
  connect();

  return {
    publish(msg) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ timestamp: new Date().toISOString(), ...msg }));
      }
    },
    mode: () => "client",
    async close() {
      closed = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    },
  };
}
