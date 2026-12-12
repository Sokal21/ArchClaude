/**
 * The narrator's voice: text in, MP3 out, through edge-tts (Microsoft Edge's
 * free online neural voices). Install it once with `uv tool install edge-tts`.
 *
 *   GET  /tts/voices  → { available, voices: [{ id, gender }] }   (Spanish voices)
 *   POST /tts         ← { text, voice?, intensity? }  → audio/mpeg
 *
 * The TV calls this one sentence at a time, so playback starts quickly.
 */

import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_VOICE = process.env.ARCHCLAUDE_TTS_VOICE || "es-ES-AlvaroNeural";
const MAX_TEXT = 1500;
export const VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z]+Neural$/;

/** The DM picks the voice in the console; it is saved here and read on every request. */
const VOICE_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".archclaude", "narrator-voice");
export function currentVoice() {
  try {
    const v = readFileSync(VOICE_FILE, "utf-8").trim();
    if (VOICE_RE.test(v)) return v;
  } catch { /* not chosen yet */ }
  return DEFAULT_VOICE;
}

/** How each narration intensity sounds: a narrator reads slower and lower than a newsreader. */
const DELIVERY = {
  normal: { rate: "-8%", pitch: "-4Hz" },
  terse: { rate: "+0%", pitch: "-2Hz" },
  climax: { rate: "-15%", pitch: "-8Hz" },
};

function findBinary() {
  const candidates = [
    process.env.EDGE_TTS_BIN,
    join(homedir(), ".local", "bin", "edge-tts"),
    "/opt/homebrew/bin/edge-tts",
    "/usr/local/bin/edge-tts",
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? "edge-tts";
}

const BIN = findBinary();

/** Markdown and stage directions read badly aloud. */
export function speakable(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_#`>~]+/g, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);
}

let voicesCache = null;
function listVoices() {
  if (voicesCache) return voicesCache;
  voicesCache = new Promise((resolveList) => {
    execFile(BIN, ["--list-voices"], { timeout: 20_000 }, (err, stdout) => {
      if (err) {
        voicesCache = null; // try again next time (maybe it gets installed)
        return resolveList({ available: false, voices: [] });
      }
      const voices = stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter(([id]) => id && /^es-/.test(id) && VOICE_RE.test(id))
        .map(([id, gender]) => ({ id, gender }));
      resolveList({ available: true, voices });
    });
  });
  return voicesCache;
}

function readJson(req, limit = 16_384) {
  return new Promise((ok, fail) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > limit) { fail(new Error("too large")); req.destroy(); }
    });
    req.on("end", () => { try { ok(JSON.parse(body || "{}")); } catch (e) { fail(e); } });
    req.on("error", fail);
  });
}

/** Returns true if it handled the request. */
export async function handleTts(req, res, pathname) {
  if (pathname === "/tts/voices" && req.method === "GET") {
    const data = await listVoices();
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
    res.end(JSON.stringify({ ...data, default: DEFAULT_VOICE, current: currentVoice() }));
    return true;
  }
  if (pathname !== "/tts") return false;
  if (req.method !== "POST") { res.writeHead(405).end(); return true; }

  let body;
  try { body = await readJson(req); } catch { res.writeHead(400).end("Bad request"); return true; }
  const text = speakable(body.text);
  if (!text) { res.writeHead(400).end("No text"); return true; }
  const voice = VOICE_RE.test(body.voice ?? "") ? body.voice : currentVoice();
  const { rate, pitch } = DELIVERY[body.intensity] ?? DELIVERY.normal;

  // `--text=` keeps a sentence that starts with "-" from being read as a flag.
  const child = spawn(BIN, [`--voice=${voice}`, `--rate=${rate}`, `--pitch=${pitch}`, `--text=${text}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let started = false;
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });
  child.stdout.on("data", (chunk) => {
    if (!started) {
      started = true;
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
    }
    res.write(chunk);
  });
  child.on("error", () => {
    if (!started) res.writeHead(503, { "Content-Type": "text/plain" }).end("edge-tts is not installed: uv tool install edge-tts");
  });
  child.on("close", (code) => {
    if (started) return res.end();
    if (res.headersSent) return;
    res.writeHead(502, { "Content-Type": "text/plain" }).end(`edge-tts failed (${code}): ${stderr.slice(-300)}`);
  });
  // The TV skipped ahead or went away: stop generating.
  res.on("close", () => { if (!res.writableEnded) child.kill(); });
  return true;
}
