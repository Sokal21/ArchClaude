#!/usr/bin/env node
// Minimal stand-in for `claude -p --input-format stream-json --output-format stream-json`.
// Echoes each user message, calls one fake tool, and records its argv.
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(process.argv.slice(2)));
const resume = process.argv.indexOf("--resume");
const sessionId = resume >= 0 ? process.argv[resume + 1] : "11111111-1111-1111-1111-111111111111";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
out({ type: "system", subtype: "init", session_id: sessionId });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const text = msg.message.content;
  if (text === "hang") return; // never answers (for stop tests)
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Echo: " } } });
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__archclaude-campaign-state__list_pcs", input: { a: 1 } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", is_error: false, content: [{ type: "text", text: "Bram, Miravel" }] }] } });
  out({ type: "assistant", message: { content: [{ type: "text", text: `Echo: ${text}` }] } });
  out({ type: "result", subtype: "success", is_error: false, result: `Echo: ${text}`, total_cost_usd: 0.01, duration_ms: 5, session_id: sessionId });
});
