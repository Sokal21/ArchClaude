import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import { createHub, connectOrHost, type Hub, type HubLink } from "../index.js";

const TOKEN = "test-token";
let port = 39100;
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function open(url: string): Promise<{ ws: WebSocket; messages: { type: string }[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: { type: string }[] = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("error", reject);
    cleanup.push(() => ws.terminate());
  });
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

async function startHub(): Promise<{ hub: Hub; p: number }> {
  const p = port++;
  const hub = await createHub({ port: p, token: TOKEN });
  cleanup.push(() => hub.close());
  return { hub, p };
}

describe("hub", () => {
  it("relays publisher messages to viewers", async () => {
    const { p } = await startHub();
    const viewer = await open(`ws://127.0.0.1:${p}`);
    const pub = await open(`ws://127.0.0.1:${p}/?token=${TOKEN}`);
    pub.ws.send(JSON.stringify({ type: "combat_action_resolved", payload: { type: "attack" } }));
    await tick();
    expect(viewer.messages.map((m) => m.type)).toContain("combat_action_resolved");
  });

  it("ignores messages from viewers without the token", async () => {
    const { p } = await startHub();
    const a = await open(`ws://127.0.0.1:${p}`);
    const b = await open(`ws://127.0.0.1:${p}`);
    a.ws.send(JSON.stringify({ type: "narration_text", payload: { text: "fake" } }));
    await tick();
    expect(b.messages.filter((m) => m.type === "narration_text")).toEqual([]);
  });

  it("replays latest status and narration to late joiners and asks publishers to sync", async () => {
    const { hub, p } = await startHub();
    const pub = await open(`ws://127.0.0.1:${p}/?token=${TOKEN}`);
    hub.publish({ type: "initiative_update", payload: { round: 1 } });
    hub.publish({ type: "initiative_update", payload: { round: 2 } });
    hub.publish({ type: "narration_text", payload: { text: "hi" } });
    const late = await open(`ws://127.0.0.1:${p}`);
    await tick();
    expect(late.messages.map((m) => m.type)).toEqual(["initiative_update", "narration_text"]);
    expect((late.messages[0] as { payload?: { round: number } }).payload?.round).toBe(2);
    expect(pub.messages.map((m) => m.type)).toContain("sync_request");
  });
});

describe("connectOrHost", () => {
  it("hosts when the port is free and joins as client when taken", async () => {
    const p = port++;
    const host: HubLink = await connectOrHost({ port: p, token: TOKEN, log: () => {} });
    cleanup.push(() => host.close());
    expect(host.mode()).toBe("host");

    let synced = 0;
    const client = await connectOrHost({ port: p, token: TOKEN, onSync: () => synced++, log: () => {} });
    cleanup.push(() => client.close());
    expect(client.mode()).toBe("client");

    const viewer = await open(`ws://127.0.0.1:${p}`);
    await tick(100);
    client.publish({ type: "narration_text", payload: { text: "from client" } });
    await tick();
    expect(viewer.messages.map((m) => m.type)).toContain("narration_text");
    expect(synced).toBeGreaterThanOrEqual(1);
  });
});
