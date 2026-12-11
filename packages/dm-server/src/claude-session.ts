/**
 * One long-lived headless Claude Code process acting as the DM.
 *
 * Runs `claude -p --input-format stream-json --output-format stream-json`
 * in the repo, so it uses the user's own Claude Code login, the project's
 * skills and CLAUDE.md, and the archclaude MCP servers from .mcp.json. The
 * process stays alive between turns: the MCP servers (and the in-memory
 * battle map) persist, and turns start fast. If it dies or is stopped, the
 * next turn respawns it with --resume so the conversation continues.
 */

import { spawn, type ChildProcess } from "node:child_process";

export type DMEvent =
  | { type: "turn_start"; source: "dm" | "auto"; text: string }
  | { type: "delta"; text: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; input: unknown }
  | { type: "tool_result"; ok: boolean; preview: string }
  | { type: "turn_end"; ok: boolean; error?: string; cost_usd?: number; duration_ms?: number }
  | { type: "session"; session_id: string }
  | { type: "log"; text: string };

export interface ClaudeSessionOptions {
  cwd: string;
  /** Path to the MCP config (the repo's .mcp.json). */
  mcpConfig: string;
  allowedTools: string[];
  appendSystemPrompt: string;
  model?: string;
  /** Command to run (tests use a fake). */
  command?: string;
  extraArgs?: string[];
  onEvent: (e: DMEvent) => void;
  onSessionId?: (id: string) => void;
}

interface PendingTurn {
  resolve: () => void;
  reject: (err: Error) => void;
}

/** Short, readable summary of a tool result for the console. */
function preview(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 300);
  if (Array.isArray(content)) {
    const text = content
      .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
      .join(" ");
    return text.slice(0, 300);
  }
  return "";
}

export class ClaudeSession {
  private proc: ChildProcess | null = null;
  private buffer = "";
  private pending: PendingTurn | null = null;
  private sessionId: string | null;

  constructor(private opts: ClaudeSessionOptions, sessionId: string | null = null) {
    this.sessionId = sessionId;
  }

  get id(): string | null {
    return this.sessionId;
  }

  get running(): boolean {
    return this.pending !== null;
  }

  private args(): string[] {
    const a = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--setting-sources", "project",
      "--permission-mode", "dontAsk",
      "--strict-mcp-config",
      "--mcp-config", this.opts.mcpConfig,
      "--allowedTools", ...this.opts.allowedTools,
      "--append-system-prompt", this.opts.appendSystemPrompt,
    ];
    if (this.opts.model) a.push("--model", this.opts.model);
    if (this.sessionId) a.push("--resume", this.sessionId);
    return [...a, ...(this.opts.extraArgs ?? [])];
  }

  private ensureProcess(): ChildProcess {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) return this.proc;
    this.buffer = "";
    const proc = spawn(this.opts.command ?? "claude", this.args(), {
      cwd: this.opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => this.onData(chunk));
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => {
      const line = chunk.trim();
      if (line) this.opts.onEvent({ type: "log", text: line.slice(0, 500) });
    });
    proc.on("exit", (code, signal) => {
      if (this.proc === proc) this.proc = null;
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        const error = signal ? `Claude was stopped (${signal})` : `Claude exited (code ${code})`;
        this.opts.onEvent({ type: "turn_end", ok: false, error });
        p.reject(new Error(error));
      }
    });
    proc.on("error", (err) => {
      this.opts.onEvent({ type: "log", text: `Could not start claude: ${err.message}` });
    });
    this.proc = proc;
    return proc;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.handle(e);
    }
  }

  private handle(e: Record<string, unknown>): void {
    const emit = this.opts.onEvent;
    if (e.type === "system" && e.subtype === "init" && typeof e.session_id === "string") {
      if (e.session_id !== this.sessionId) {
        this.sessionId = e.session_id;
        this.opts.onSessionId?.(e.session_id);
        emit({ type: "session", session_id: e.session_id });
      }
      return;
    }
    if (e.type === "stream_event") {
      const ev = e.event as { type?: string; delta?: { type?: string; text?: string } } | undefined;
      if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
        emit({ type: "delta", text: ev.delta.text });
      }
      return;
    }
    if (e.type === "assistant") {
      const content = ((e.message as { content?: unknown[] })?.content ?? []) as Array<Record<string, unknown>>;
      for (const c of content) {
        if (c.type === "text" && typeof c.text === "string") emit({ type: "text", text: c.text });
        else if (c.type === "tool_use") emit({ type: "tool", name: String(c.name), input: c.input });
      }
      return;
    }
    if (e.type === "user") {
      const content = ((e.message as { content?: unknown[] })?.content ?? []) as Array<Record<string, unknown>>;
      for (const c of content) {
        if (c.type === "tool_result") emit({ type: "tool_result", ok: !c.is_error, preview: preview(c.content) });
      }
      return;
    }
    if (e.type === "result") {
      const p = this.pending;
      this.pending = null;
      const ok = !e.is_error;
      emit({
        type: "turn_end",
        ok,
        error: ok ? undefined : String(e.result ?? e.subtype ?? "error"),
        cost_usd: typeof e.total_cost_usd === "number" ? e.total_cost_usd : undefined,
        duration_ms: typeof e.duration_ms === "number" ? e.duration_ms : undefined,
      });
      if (p) {
        if (ok) p.resolve();
        else p.reject(new Error(String(e.result ?? "turn failed")));
      }
    }
  }

  /** Sends one message and resolves when Claude finishes the turn. One at a time. */
  send(text: string, source: "dm" | "auto"): Promise<void> {
    if (this.pending) return Promise.reject(new Error("A turn is already running"));
    const proc = this.ensureProcess();
    this.opts.onEvent({ type: "turn_start", source, text });
    return new Promise<void>((resolve, reject) => {
      this.pending = { resolve, reject };
      proc.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    });
  }

  /** Interrupts the current turn by killing the process; the next send resumes the conversation. */
  stop(): void {
    this.proc?.kill("SIGTERM");
  }

  /** Forgets the conversation: the next send starts a new one. */
  reset(): void {
    this.stop();
    this.sessionId = null;
  }

  close(): void {
    this.proc?.stdin?.end();
    this.proc?.kill("SIGTERM");
  }
}
