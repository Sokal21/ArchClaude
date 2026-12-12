/**
 * TV Display — the chronicle at the war table.
 *
 * Listens to the event hub (same origin, /ws) and shows the DM's narration as
 * an illuminated manuscript, the battle map drawn on vellum, initiative as
 * banners on a beam, and the party's hit points.
 */

const WS_URL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
let CELL_SIZE = 40; // recomputed to fill the war table (see fitMap)

// Map palette: ink and washes on vellum
const MAP = {
  vellum: "#ded3b0",
  grid: "rgba(92, 75, 57, .28)",
  ink: "#2b2118",
  rubric: "#a8321f",
  gold: "#b8913a",
  terrain: {
    open: null,
    difficult: "rgba(79, 122, 100, .30)",
    wall: "#2b2118",
    water: "rgba(36, 64, 122, .55)",
    pit: "rgba(20, 14, 10, .85)",
    elevation: "rgba(184, 119, 42, .30)",
  },
};

const TOKEN_SIZE_PX = { tiny: 20, small: 30, medium: 36, large: 72, huge: 108, gargantuan: 144 };

let mapState = null;
let ws = null;
let passageCount = 0;

const canvas = document.getElementById("map-canvas");
const ctx = canvas.getContext("2d");
const mainArea = document.getElementById("main-area");
const initList = document.getElementById("initiative-list");
const partyList = document.getElementById("party-list");
const narrationLog = document.getElementById("narration-log");

// No map until the DM draws one: the chronicle takes the whole table
mainArea.classList.add("narration-only");

// ── Connection ──

let wasConnected = false;
function connect() {
  ws = new WebSocket(WS_URL);
  ws.onopen = () => {
    narrator.speakFrom = Date.now() + 1500; // the hub replays recent narration first
    if (wasConnected) addNote("The chronicle is listening again.");
    wasConnected = true;
  };
  ws.onmessage = (event) => handleEvent(JSON.parse(event.data));
  ws.onclose = () => {
    if (wasConnected) addNote("Lost the thread of the tale. Reconnecting…");
    setTimeout(connect, 3000);
  };
  ws.onerror = () => ws.close();
}

/** The campaign on the table and who plays whom, at the head of the chronicle. */
function renderTable(t) {
  const card = document.getElementById("table-card");
  card.classList.remove("hidden");
  document.getElementById("table-campaign").textContent = t.campaign_name ?? "";
  const seats = document.getElementById("table-seats");
  if (t.status !== "open") seats.textContent = "Esperando que el DM abra la mesa…";
  else if (!t.seats?.length) seats.textContent = "La mesa está abierta: elegí tu personaje desde el celular.";
  else seats.textContent = t.seats.map((s) => `${s.player} — ${s.pc_name}`).join("  ·  ");
}

function handleEvent(event) {
  switch (event.type) {
    case "table_state":
      renderTable(event.payload);
      break;
    case "dm_status":
      document.getElementById("dm-thinking").classList.toggle("hidden", event.payload?.state !== "thinking");
      break;
    case "narration_text":
      speak(event.payload.text, event.payload.intensity, addPassage(event.payload.text, event.payload.intensity));
      break;
    case "combat_action_resolved":
      formatCombatResult(event.payload);
      break;
    case "player_action_submitted":
      addMarginalia(`<b>${esc(event.payload.pc ?? "A player")}</b> ${esc(event.payload.description ?? event.payload.type)}`);
      break;

    case "map_sync":
    case "map_created":
      mapState = event.payload;
      if (!mapState.terrain) mapState.terrain = [];
      if (!mapState.tokens) mapState.tokens = [];
      mapState._terrainMap = {};
      for (const cell of mapState.terrain) mapState._terrainMap[`${cell.x},${cell.y}`] = cell;
      mainArea.classList.remove("narration-only");
      showMap();
      render();
      break;
    case "token_placed":
      if (mapState) { mapState.tokens.push(event.payload.token); render(); }
      break;
    case "token_moved":
      if (mapState) {
        const t = mapState.tokens.find((t) => t.id === event.payload.token_id);
        if (t) { t.x = event.payload.to.x; t.y = event.payload.to.y; render(); }
      }
      break;
    case "token_removed":
      if (mapState) { mapState.tokens = mapState.tokens.filter((t) => t.id !== event.payload.token_id); render(); }
      break;
    case "token_visibility_changed":
    case "token_conditions_changed":
      if (mapState) {
        const t = mapState.tokens.find((t) => t.id === event.payload.token_id);
        if (t && "visible" in event.payload) t.visible = event.payload.visible;
        if (t && "conditions" in event.payload) t.conditions = event.payload.conditions;
        render();
      }
      break;
    case "terrain_changed":
      if (mapState) {
        for (const cell of event.payload.cells) mapState._terrainMap[`${cell.x},${cell.y}`] = cell;
        mapState.terrain = Object.values(mapState._terrainMap);
        render();
      }
      break;
    case "aoe_applied":
      if (mapState) {
        mapState._aoeHighlight = event.payload.cells;
        render();
        setTimeout(() => { if (mapState) { mapState._aoeHighlight = null; render(); } }, 3000);
      }
      break;
    case "map_cleared":
      mapState = null;
      mainArea.classList.add("narration-only");
      break;

    case "initiative_update":
      renderInitiative(event.payload.order, event.payload.current_index);
      break;
    case "party_status_update":
      renderPartyStatus(event.payload.pcs);
      break;
  }
}

// ── The chronicle ──

function append(el) {
  narrationLog.querySelector(".ink-in")?.classList.remove("ink-in");
  el.classList.add("ink-in");
  narrationLog.appendChild(el);
  narrationLog.scrollTop = narrationLog.scrollHeight;
  while (narrationLog.children.length > 80) narrationLog.removeChild(narrationLog.firstChild);
}

/** A passage of narration. Initials alternate vermilion and lapis; a climax is gilded. */
function addPassage(text, intensity) {
  const p = document.createElement("p");
  const tone = intensity && intensity !== "normal" ? ` ${intensity}` : "";
  if (intensity === "terse") {
    p.className = `passage${tone}`;
  } else {
    const ink = intensity === "climax" ? " gilt" : passageCount % 2 ? " lapis" : "";
    p.className = `passage illuminated${ink}${tone}`;
    passageCount++;
  }
  p.textContent = text;
  const again = document.createElement("button");
  again.className = "replay";
  again.type = "button";
  again.title = "Escuchar de nuevo";
  again.setAttribute("aria-label", "Escuchar de nuevo");
  again.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4ZM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6Z"/></svg>';
  again.addEventListener("click", () => replay(text, intensity, p));
  p.appendChild(again);
  append(p);
  return p;
}

function addMarginalia(html) {
  const p = document.createElement("p");
  p.className = "marginalia";
  p.innerHTML = html;
  append(p);
}

function addNote(text) {
  const p = document.createElement("p");
  p.className = "system-note";
  p.textContent = text;
  narrationLog.appendChild(p);
}

function formatCombatResult(payload) {
  if (payload.type === "attack") {
    const r = payload.result;
    const verdict = r.critical ? '<span class="crit">a critical hit</span>' : r.hit ? "hits" : "misses";
    addMarginalia(`<b>${esc(payload.attacker)}</b> strikes ${payload.target ? `at ${esc(payload.target)} ` : ""}with ${esc(payload.weapon)}: ${r.roll} + ${r.modifier} = <b>${r.total}</b> against AC ${r.target_ac}, ${verdict}.`);
  } else if (payload.type === "damage") {
    const d = payload.damage ?? {};
    const o = payload.outcome ?? {};
    const fate = o.died ? ", and falls dead" : o.defeated ? ", and falls" : o.dropped_to_zero ? ", and drops" : "";
    addMarginalia(`<b>${esc(payload.target ?? "The target")}</b> takes <b>${d.final_damage ?? "?"}</b> damage${o.max_hp ? ` (${o.hp}/${o.max_hp})` : ""}${fate}.`);
  } else if (payload.type === "save") {
    const s = payload.result;
    addMarginalia(`<b>${esc(payload.pc)}</b> resists (${esc(String(payload.ability ?? "").toUpperCase())}): ${s.total} against DC ${s.dc}, ${s.success ? "and holds" : "and fails"}.`);
  } else if (payload.type === "check") {
    addMarginalia(`<b>${esc(payload.pc)}</b> tries ${esc(payload.skill)}: <b>${payload.result.total}</b>.`);
  }
}

/** Escape text before putting it in innerHTML (names come from the DB). */
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// ── Banners (initiative) ──

function renderInitiative(order, currentIndex) {
  initList.innerHTML = "";
  order.forEach((entry, i) => {
    const li = document.createElement("li");
    li.className = `banner${entry.actor_kind === "npc_instance" ? " foe" : ""}${i === currentIndex ? " active" : ""}`;
    li.innerHTML = `<span class="who">${esc(entry.name)}</span><span class="roll">${esc(entry.init)}</span>`;
    if (i === currentIndex) li.setAttribute("aria-current", "true");
    initList.appendChild(li);
  });
  initList.querySelector(".active")?.scrollIntoView({ inline: "center", behavior: "smooth" });
}

// ── The company ──

function renderPartyStatus(pcs) {
  partyList.innerHTML = "";
  for (const pc of pcs) {
    const pct = Math.max(0, Math.min(100, (pc.hp / pc.max_hp) * 100));
    const state = pct > 50 ? "" : pct > 25 ? " wounded" : " dying";
    const fallen = pc.hp <= 0;
    const li = document.createElement("li");
    li.className = `companion k-parchment${fallen ? " fallen" : ""}`;
    li.innerHTML = `
      <div class="name">${esc(pc.name)}</div>
      <div class="vitae${state}"><span style="width:${pct}%"></span></div>
      <div class="hp">${esc(pc.hp)} of ${esc(pc.max_hp)} hit points</div>
      ${pc.conditions?.length ? `<div class="conditions">${esc(pc.conditions.join(", "))}</div>` : ""}`;
    partyList.appendChild(li);
  }
}

// ── The war table (map) ──

/** Sizes the cells so the map fills its frame, drawn at device resolution. */
function fitMap() {
  if (!mapState) return;
  const box = document.getElementById("map-container").getBoundingClientRect();
  const cssCell = Math.max(16, Math.floor(Math.min((box.width - 40) / mapState.width, (box.height - 40) / mapState.height)));
  const dpr = window.devicePixelRatio || 1;
  CELL_SIZE = Math.round(cssCell * dpr);
  canvas.width = mapState.width * CELL_SIZE;
  canvas.height = mapState.height * CELL_SIZE;
  canvas.style.width = `${mapState.width * cssCell}px`;
  canvas.style.height = `${mapState.height * cssCell}px`;
}

function showMap() {
  // wait a frame so the layout (map column now visible) has settled
  requestAnimationFrame(() => { fitMap(); render(); });
}
window.addEventListener("resize", () => { fitMap(); render(); });

/** Diagonal hatching, the way a cartographer inks solid rock. */
function hatch(x, y, size) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, size, size);
  ctx.clip();
  ctx.fillStyle = "rgba(43, 33, 24, .82)";
  ctx.fillRect(x, y, size, size);
  ctx.strokeStyle = "rgba(222, 211, 176, .22)";
  ctx.lineWidth = 1;
  for (let i = -size; i < size; i += Math.max(5, size / 7)) {
    ctx.beginPath();
    ctx.moveTo(x + i, y + size);
    ctx.lineTo(x + i + size, y);
    ctx.stroke();
  }
  ctx.restore();
}

/** Darker shade of a hex colour, for the rim of a wax seal. */
function shade(hex, f) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "#3a2b1d";
  const n = parseInt(m[1], 16);
  const c = (s) => Math.round(((n >> s) & 255) * f).toString(16).padStart(2, "0");
  return `#${c(16)}${c(8)}${c(0)}`;
}

function render() {
  if (!mapState) return;
  ctx.fillStyle = MAP.vellum;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (const cell of mapState.terrain) {
    const x = cell.x * CELL_SIZE, y = cell.y * CELL_SIZE;
    if (cell.type === "wall") { hatch(x, y, CELL_SIZE); continue; }
    const wash = MAP.terrain[cell.type];
    if (wash) { ctx.fillStyle = wash; ctx.fillRect(x, y, CELL_SIZE, CELL_SIZE); }
    const k = CELL_SIZE / 40;
    if (cell.type === "difficult") {
      ctx.fillStyle = "rgba(43, 33, 24, .4)";
      for (const [dx, dy] of [[10, 12], [26, 9], [18, 24], [31, 30], [8, 32]]) ctx.fillRect(x + dx * k, y + dy * k, 2 * k, 2 * k);
    }
    if (cell.type === "water") {
      ctx.strokeStyle = "rgba(222, 211, 176, .55)";
      ctx.lineWidth = 1.2 * k;
      for (const dy of [13, 27]) {
        ctx.beginPath();
        for (let dx = 4; dx <= 36; dx += 2) ctx.lineTo(x + dx * k, y + (dy + Math.sin(dx / 3) * 2) * k);
        ctx.stroke();
      }
    }
  }

  ctx.strokeStyle = MAP.grid;
  ctx.lineWidth = Math.max(1, CELL_SIZE / 40);
  for (let x = 0; x <= mapState.width; x++) { ctx.beginPath(); ctx.moveTo(x * CELL_SIZE + .5, 0); ctx.lineTo(x * CELL_SIZE + .5, canvas.height); ctx.stroke(); }
  for (let y = 0; y <= mapState.height; y++) { ctx.beginPath(); ctx.moveTo(0, y * CELL_SIZE + .5); ctx.lineTo(canvas.width, y * CELL_SIZE + .5); ctx.stroke(); }

  if (mapState._aoeHighlight) {
    ctx.fillStyle = "rgba(168, 50, 31, .30)";
    for (const c of mapState._aoeHighlight) ctx.fillRect(c.x * CELL_SIZE, c.y * CELL_SIZE, CELL_SIZE, CELL_SIZE);
  }

  // Tokens: wax seals pressed onto the map
  for (const token of mapState.tokens) {
    if (!token.visible) continue;
    const cx = token.x * CELL_SIZE + CELL_SIZE / 2, cy = token.y * CELL_SIZE + CELL_SIZE / 2;
    const r = ((TOKEN_SIZE_PX[token.size] || 36) / 2) * (CELL_SIZE / 40);
    const wax = token.color || MAP.rubric;
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, .45)";
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 2;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    const g = ctx.createRadialGradient(cx - r * .35, cy - r * .4, r * .1, cx, cy, r);
    g.addColorStop(0, shade(wax, 1.25));
    g.addColorStop(.6, wax);
    g.addColorStop(1, shade(wax, .6));
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();
    ctx.beginPath(); ctx.arc(cx, cy, r * .78, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(255, 240, 210, .45)"; ctx.lineWidth = Math.max(1, r / 18); ctx.stroke();

    const label = token.label.length > 3 ? token.label.slice(0, 2) : token.label;
    ctx.fillStyle = "#f3e7c9";
    ctx.font = `700 ${Math.max(12, r * .8)}px "Alegreya", Georgia, serif`;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(label, cx, cy + 1);

    if (token.conditions?.length) {
      const k = CELL_SIZE / 40;
      const dotY = cy - r - 5 * k, startX = cx - (token.conditions.length - 1) * 5 * k;
      for (let i = 0; i < token.conditions.length; i++) {
        ctx.beginPath(); ctx.arc(startX + i * 10 * k, dotY, 3 * k, 0, Math.PI * 2);
        ctx.fillStyle = MAP.rubric; ctx.fill();
      }
    }
  }
}

// Redraw once the blackletter font is ready (canvas doesn't wait for web fonts)
document.fonts?.ready.then(() => { fitMap(); render(); });

connect();

// ── The narrator's voice ──
//
// Each narration passage is read aloud through the TV's speakers. The server
// turns one sentence at a time into speech (edge-tts), so the first words play
// while the rest are still being generated. Browsers only allow sound after a
// click, hence the button.

const narrator = {
  on: false,
  voice: null,
  queue: [],
  playing: false,
  gen: 0,
  audio: new Audio(),
  speakFrom: Infinity, // narration replayed when the TV (re)connects is not read again
};
const narratorBtn = document.getElementById("narrator-toggle");
const narratorVoice = document.getElementById("narrator-voice");

function store(key, value) { try { localStorage.setItem(key, value); } catch { /* no storage */ } }
function recall(key) { try { return localStorage.getItem(key); } catch { return null; } }

function setNarrator(on) {
  narrator.on = on;
  narrator.blocked = false;
  narratorBtn.classList.remove("attention");
  narratorBtn.setAttribute("aria-pressed", String(on));
  narratorBtn.textContent = on ? "Voz del narrador: activada (tocá para apagar)" : "Activar voz del narrador";
  narratorVoice.classList.toggle("hidden", !on || !narratorVoice.options.length);
  store("archclaude-narrator", on ? "on" : "off");
  if (!on) stopNarration();
}

function stopNarration() {
  narrator.gen++;
  narrator.queue = [];
  narrator.audio.pause();
  narrator.playing = false;
  document.querySelector(".passage.speaking")?.classList.remove("speaking");
}

/** Sentences grouped into chunks short enough to synthesize quickly. */
function chunksOf(text) {
  const sentences = String(text).replace(/\s+/g, " ").split(/(?<=[.!?…:;])\s+/);
  const chunks = [];
  for (const s of sentences) {
    const last = chunks.at(-1);
    if (last && last.length + s.length < 160) chunks[chunks.length - 1] = `${last} ${s}`;
    else if (s.trim()) chunks.push(s);
  }
  return chunks;
}

function synth(item) {
  item.url ??= fetch("/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: item.text, intensity: item.intensity, voice: narrator.voice }),
  }).then(async (r) => {
    if (r.ok) return URL.createObjectURL(await r.blob());
    if (r.status === 503) {
      addNote("La voz del narrador necesita edge-tts: instalalo con «uv tool install edge-tts» y reiniciá pnpm play.");
      setNarrator(false);
    }
    return null;
  }).catch(() => null);
  return item.url;
}

function playUrl(url) {
  return new Promise((done) => {
    const a = narrator.audio;
    a.src = url;
    a.onended = a.onerror = () => { URL.revokeObjectURL(url); done(); };
    a.play().catch((err) => {
      if (err.name === "NotAllowedError") {
        // The browser wants a click first: keep this sentence and wait for one.
        holdForClick("Tocá la pantalla para escuchar al narrador");
        narrator.resume = () => { a.play().catch(() => done()); };
        return;
      }
      done();
    });
  });
}

async function pump() {
  if (narrator.playing) return;
  const item = narrator.queue.shift();
  if (!item) { document.querySelector(".passage.speaking")?.classList.remove("speaking"); return; }
  narrator.playing = true;
  const gen = narrator.gen;
  synth(item);
  if (narrator.queue[0]) synth(narrator.queue[0]); // generate the next sentence meanwhile
  const url = await item.url;
  if (gen !== narrator.gen) return;
  document.querySelector(".passage.speaking")?.classList.remove("speaking");
  item.el?.classList.add("speaking");
  if (url) await playUrl(url);
  if (gen !== narrator.gen) return;
  narrator.playing = false;
  pump();
}

/** The speaker button on a passage: read it again now, voice on or off. */
function replay(text, intensity, el) {
  stopNarration();
  for (const chunk of chunksOf(text)) narrator.queue.push({ text: chunk, intensity, el });
  pump();
}

function speak(text, intensity, el) {
  if (!narrator.on || Date.now() < narrator.speakFrom) return;
  for (const chunk of chunksOf(text)) narrator.queue.push({ text: chunk, intensity, el });
  pump();
}

narratorBtn.addEventListener("click", () => {
  if (narrator.blocked) return unblock();
  setNarrator(!narrator.on);
});
narratorVoice.addEventListener("change", () => {
  narrator.voice = narratorVoice.value;
  store("archclaude-narrator-voice", narrator.voice);
  stopNarration();
  speak("Así suena el narrador de esta mesa.", "normal");
});

fetch("/tts/voices").then((r) => r.json()).then((data) => {
  if (!data.available) return;
  narrator.voice = recall("archclaude-narrator-voice") || data.default;
  for (const v of data.voices) {
    const label = `${v.id.replace(/Neural$/, "").split("-").slice(1).reverse().join(" · ")}${v.gender === "Female" ? " (voz femenina)" : ""}`;
    narratorVoice.add(new Option(label, v.id));
  }
  if (![...narratorVoice.options].some((o) => o.value === narrator.voice)) narrator.voice = data.default;
  narratorVoice.value = narrator.voice;
  narratorVoice.classList.toggle("hidden", !narrator.on);
}).catch(() => {});

// Any click on the TV unlocks sound that the browser held back.
document.addEventListener("click", (ev) => {
  if (!narrator.blocked || ev.target === narratorBtn) return;
  unblock();
}, true);

function holdForClick(label) {
  narrator.blocked = true;
  narratorBtn.textContent = label;
  narratorBtn.classList.add("attention");
}

function unblock() {
  narrator.blocked = false;
  narratorBtn.classList.remove("attention");
  narratorBtn.textContent = "Voz del narrador: activada (tocá para apagar)";
  narrator.resume?.();
  narrator.resume = null;
}

if (recall("archclaude-narrator") === "on") {
  setNarrator(true);
  // After a reload the browser holds sound back until someone touches the page.
  if (!navigator.userActivation?.hasBeenActive) holdForClick("Tocá la pantalla para activar la voz");
}
