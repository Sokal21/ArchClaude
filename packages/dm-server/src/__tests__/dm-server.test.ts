import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ClaudeSession, type DMEvent } from "../claude-session.js";
import { AutoTrigger, autoPrompt, type PendingAction } from "../auto-trigger.js";

const FAKE = join(import.meta.dirname, "fixtures", "fake-claude.mjs");

const act = (id: number, extra: Partial<PendingAction> = {}): PendingAction => ({
  id, player_id: "Bram", action_type: "action", payload: { text: "I open the door" }, ...extra,
});

describe("AutoTrigger", () => {
  it("waits for the queue to go quiet, then fires once per action", () => {
    const t = new AutoTrigger(5000, 15000);
    expect(t.poll([act(1)], 0)).toBeNull();
    expect(t.poll([act(1), act(2)], 3000)).toBeNull(); // a second action resets the quiet timer
    expect(t.poll([act(1), act(2)], 7000)).toBeNull();
    expect(t.poll([act(1), act(2)], 8000)?.map((a) => a.id)).toEqual([1, 2]);
    // Claude left them unprocessed: no loop
    expect(t.poll([act(1), act(2)], 20000)).toBeNull();
  });

  it("fires after maxWait even if actions keep coming", () => {
    const t = new AutoTrigger(5000, 15000);
    let fired: PendingAction[] | null = null;
    const pending: PendingAction[] = [];
    for (let s = 0; s <= 16 && !fired; s += 2) {
      pending.push(act(s + 1));
      fired = t.poll([...pending], s * 1000);
    }
    expect(fired?.length).toBeGreaterThan(5);
  });

  it("ignores actions marked as seen (pending at boot)", () => {
    const t = new AutoTrigger(0, 0);
    t.markSeen([1]);
    expect(t.poll([act(1)], 0)).toBeNull();
    expect(t.poll([act(1), act(2)], 1)?.map((a) => a.id)).toEqual([2]);
  });

  it("builds a prompt that says resolved actions are already applied", () => {
    const p = autoPrompt([act(3), act(4, { action_type: "resolved_damage", payload: {} })]);
    expect(p).toMatch(/^\[AUTO\]/);
    expect(p).toContain("#3 Bram [action]: I open the door");
    expect(p).toContain("#4 Bram: resolved_damage (already applied");
  });
});

function session(events: DMEvent[], argsFile?: string, sessionId: string | null = null) {
  return new ClaudeSession(
    {
      cwd: process.cwd(),
      mcpConfig: ".mcp.json",
      allowedTools: ["mcp__archclaude-campaign-state", "Skill"],
      appendSystemPrompt: "be the DM",
      command: "node",
      extraArgs: [],
      onEvent: (e) => events.push(e),
    },
    sessionId,
  ) as ClaudeSession & { opts: unknown };
}

describe("ClaudeSession", () => {
  // The fake binary is `node fake-claude.mjs`: prepend the script to the args.
  function withFake(s: ClaudeSession) {
    const anyS = s as unknown as { args: () => string[] };
    const orig = anyS.args.bind(s);
    anyS.args = () => [FAKE, ...orig()];
    return s;
  }

  it("streams a turn: deltas, tool calls with results, text, and the end with cost", async () => {
    const events: DMEvent[] = [];
    const s = withFake(session(events));
    await s.send("hello", "dm");
    await s.send("again", "auto");
    s.close();
    const types = events.map((e) => e.type);
    expect(types).toContain("session");
    expect(types.filter((t) => t === "turn_end")).toHaveLength(2);
    expect(events.find((e) => e.type === "tool")).toMatchObject({ name: "mcp__archclaude-campaign-state__list_pcs" });
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({ ok: true, preview: "Bram, Miravel" });
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text)).toEqual(["Echo: hello", "Echo: again"]);
    expect(s.id).toBe("11111111-1111-1111-1111-111111111111");
  });

  it("passes the DM permissions and resumes the saved conversation", async () => {
    const argsFile = join(mkdtempSync(join(tmpdir(), "dm-")), "args.json");
    process.env.FAKE_CLAUDE_ARGS = argsFile;
    const s = withFake(session([], argsFile, "22222222-2222-2222-2222-222222222222"));
    await s.send("hi", "dm");
    s.close();
    delete process.env.FAKE_CLAUDE_ARGS;
    const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
    expect(args).toEqual(expect.arrayContaining(["-p", "--permission-mode", "dontAsk", "--strict-mcp-config", "--setting-sources", "project"]));
    expect(args[args.indexOf("--resume") + 1]).toBe("22222222-2222-2222-2222-222222222222");
    expect(args).not.toContain("--restricted"); // it hides project skills
  });

  it("stop() ends a hung turn with an error and the next send respawns", async () => {
    const events: DMEvent[] = [];
    const s = withFake(session(events));
    const hung = s.send("hang", "dm");
    setTimeout(() => s.stop(), 300);
    await expect(hung).rejects.toThrow(/stopped/);
    expect(s.running).toBe(false);
    await s.send("after", "dm");
    s.close();
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text)).toContain("Echo: after");
  });
});
