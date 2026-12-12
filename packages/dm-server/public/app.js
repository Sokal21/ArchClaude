// DM console: streams Claude's turns over SSE and sends the DM's messages.

const feed = document.getElementById("feed");
const input = document.getElementById("input");
let live = null; // the Claude bubble being streamed
const toolEls = []; // tool chips waiting for their result, in order

function atBottom() {
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
}
function add(el) {
  const stick = atBottom();
  feed.appendChild(el);
  if (stick) feed.scrollTop = feed.scrollHeight;
  return el;
}
const WHO = {
  claude: { name: "ArchClaude", card: "k-parchment", medal: "" },
  dm: { name: "Vos", card: "k-silver", medal: "you" },
  auto: { name: "Los jugadores", card: "k-silver", medal: "you" },
};

/** A card (Claude, the DM, the players) or a plain line (log, error). Text goes in el._body. */
function bubble(cls, text) {
  document.getElementById("empty")?.remove();
  const el = document.createElement("div");
  const kind = cls.split(" ")[0];
  const who = WHO[kind];
  el.className = `msg ${cls}${who ? ` ${who.card}` : ""}`;
  if (who) {
    const head = document.createElement("div");
    head.className = "who";
    head.innerHTML = `<span class="k-medallion ${who.medal}"></span><strong></strong><time></time>`;
    head.querySelector("strong").textContent = who.name;
    head.querySelector("time").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const body = document.createElement("div");
    body.className = "body";
    body.textContent = text;
    el.append(head, body);
    el._body = body;
  } else {
    el.textContent = text;
    el._body = el;
  }
  return add(el);
}

/** "mcp__archclaude-campaign-state__monster_attack" → "monster_attack". */
function toolName(name) {
  const parts = name.split("__");
  return parts[parts.length - 1];
}
function toolSummary(name, input) {
  if (!input || typeof input !== "object") return "";
  const keys = ["target", "attacker", "name", "pc_name", "attacker_name", "text", "skill", "query", "slug", "action", "condition"];
  const bits = keys.filter((k) => input[k] !== undefined).map((k) => String(input[k]).slice(0, 60));
  return bits.join(" · ");
}

function onEvent(e) {
  switch (e.type) {
    case "turn_start":
      if (e.source === "auto") {
        // Show the players' actions, not the instructions sent to Claude
        const lines = e.text.split("\n").filter((l) => l.startsWith("#")).map((l) => l.replace(/^#\d+\s+/, ""));
        bubble("auto", lines.join("\n") || e.text);
      } else {
        bubble("dm", e.text);
      }
      break;
    case "delta":
      if (!live) live = bubble("claude live", "");
      live._body.textContent += e.text;
      if (atBottom()) feed.scrollTop = feed.scrollHeight;
      break;
    case "text":
      if (live) {
        live._body.textContent = e.text;
        live.classList.remove("live");
        live = null;
      } else {
        bubble("claude", e.text);
      }
      break;
    case "tool": {
      if (live) { live.classList.remove("live"); live = null; }
      // Consecutive tool calls share one row of chips
      let row = feed.lastElementChild;
      if (!row || !row.classList.contains("tools")) {
        row = document.createElement("div");
        row.className = "tools";
        add(row);
      }
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.innerHTML = "<span></span><i></i>";
      chip.querySelector("span").textContent = toolName(e.name);
      chip.querySelector("i").textContent = toolSummary(e.name, e.input);
      const detail = document.createElement("div");
      detail.className = "tool-detail hidden";
      detail.textContent = JSON.stringify(e.input, null, 2);
      chip.addEventListener("click", () => detail.classList.toggle("hidden"));
      row.append(chip, detail);
      chip._detail = detail;
      toolEls.push(chip);
      if (atBottom()) feed.scrollTop = feed.scrollHeight;
      break;
    }
    case "tool_result": {
      const el = toolEls.shift();
      if (el) {
        el.classList.add(e.ok ? "ok" : "fail");
        if (e.preview) el._detail.textContent += `\n\n→ ${e.preview}`;
      }
      break;
    }
    case "turn_end": {
      if (live) { live.classList.remove("live"); live = null; }
      toolEls.length = 0;
      if (!e.ok) bubble("error", e.error || "El turno terminó con un error");
      const meta = [];
      if (e.duration_ms) meta.push(`${Math.round(e.duration_ms / 1000)} s`);
      if (e.cost_usd) meta.push(`uso estimado ≈ US$ ${e.cost_usd.toFixed(3)}`);
      if (meta.length) {
        const m = document.createElement("div");
        m.className = "turn-meta";
        m.textContent = meta.join(" · ");
        add(m);
      }
      break;
    }
    case "session":
      break;
    case "log":
      bubble("log", e.text);
      break;
  }
}

// ── Mesa: campaign, open/closed, who plays whom ──
let lastState = null;
let campaignsLoaded = null; // the campaign the <select> was filled for

async function loadCampaigns() {
  const { active, campaigns } = await (await fetch("/api/console/campaigns")).json();
  const sel = document.getElementById("campaign");
  sel.innerHTML = "";
  for (const c of campaigns) {
    const o = document.createElement("option");
    o.value = c.dir;
    o.textContent = c.name;
    o.title = c.rel;
    sel.appendChild(o);
  }
  sel.value = active;
  campaignsLoaded = active;
}

function campaignMsg(text) {
  const el = document.getElementById("campaign-msg");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function renderTable(s) {
  const t = s.table;
  const open = t.status === "open";
  const pill = document.getElementById("table-status");
  pill.textContent = open ? "Abierta" : "Cerrada";
  pill.classList.toggle("open", open);
  const toggle = document.getElementById("table-toggle");
  toggle.textContent = open ? "Cerrar la mesa" : "Abrir la mesa";
  toggle.className = `k-btn wide-btn ${open ? "" : "primary"}`;
  document.getElementById("table-pin-value").textContent = s.table_pin ?? "?";
  document.getElementById("table-hint").textContent = open
    ? "Los jugadores ya pueden elegir personaje desde el celular (con el PIN de arriba)."
    : "Con la mesa abierta, cada jugador elige su personaje desde el celular.";
  const start = document.getElementById("start-session");
  start.disabled = !open;
  start.title = open ? "" : "Primero abrí la mesa";
  if (campaignsLoaded !== s.campaign_dir) void loadCampaigns();

  const list = document.getElementById("seats");
  list.innerHTML = "";
  if (!s.characters.length) {
    list.innerHTML = '<li class="none">Esta campaña todavía no tiene personajes. Pedile a Claude que los cree, o agregá fichas en characters/.</li>';
    return;
  }
  for (const pc of s.characters) {
    const seat = t.seats.find((x) => x.pc_id === pc.id);
    const li = document.createElement("li");
    li.innerHTML = '<span class="pc"><b></b><small></small></span><span></span>';
    li.querySelector("b").textContent = pc.name;
    li.querySelector("small").textContent = `${pc.class} ${pc.level}`;
    const who = li.lastElementChild;
    who.className = seat ? "player" : "free";
    who.textContent = seat ? seat.player : "libre";
    if (seat) {
      const x = document.createElement("button");
      x.type = "button";
      x.title = `Liberar a ${pc.name}`;
      x.setAttribute("aria-label", `Liberar a ${pc.name}`);
      x.textContent = "×";
      x.addEventListener("click", () => post("/api/console/kick", { pc_id: pc.id }));
      li.appendChild(x);
    }
    list.appendChild(li);
  }
}

document.getElementById("campaign").addEventListener("change", async (ev) => {
  const dir = ev.target.value;
  const seated = lastState?.table.seats.length ?? 0;
  if (seated && !confirm(`Cambiar de campaña libera a los ${seated} jugadores sentados. ¿Seguro?`)) {
    ev.target.value = lastState.campaign_dir;
    return;
  }
  campaignMsg("Cargando la campaña…");
  const r = await post("/api/console/campaign", { dir });
  campaignMsg(r.error || "");
  feed.innerHTML = "";
});
document.getElementById("new-campaign").addEventListener("click", () => {
  const form = document.getElementById("new-campaign-form");
  form.classList.toggle("hidden");
  if (!form.classList.contains("hidden")) document.getElementById("new-campaign-name").focus();
});
document.getElementById("new-campaign-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const name = document.getElementById("new-campaign-name").value;
  campaignMsg("Creando la campaña…");
  const r = await post("/api/console/campaign/new", { name });
  if (r.error) return campaignMsg(r.error);
  campaignMsg("Campaña creada. Pedile a Claude que te ayude a armar los personajes y el mundo.");
  ev.target.classList.add("hidden");
  ev.target.reset();
  feed.innerHTML = "";
});
document.getElementById("table-toggle").addEventListener("click", () =>
  post("/api/console/table", { open: lastState?.table.status !== "open" }));

/** "Empezar sesión" tells Claude who is at the table. */
function withSeats(prompt) {
  const seats = lastState?.table.seats ?? [];
  if (!seats.length) return prompt;
  return `${prompt}\nEn la mesa: ${seats.map((x) => `${x.player} juega a ${x.pc_name}`).join("; ")}.`;
}

function renderState(s) {
  lastState = s;
  renderTable(s);
  const status = document.getElementById("status");
  document.getElementById("status-text").textContent = s.busy ? "Claude está pensando…" : s.inbox ? "En cola" : "Esperando";
  status.className = `k-pill status ${s.busy ? "busy" : "idle"}`;
  document.getElementById("auto").checked = s.auto;
  document.getElementById("stop").disabled = !s.busy;
  document.getElementById("cost").textContent = s.cost_usd ? `uso ≈ US$ ${s.cost_usd.toFixed(2)}` : "";
  document.getElementById("session-info").textContent =
    `${s.campaign_dir.split("/").slice(-2).join("/")} · modelo: ${s.model}`;
  const list = document.getElementById("pending");
  document.getElementById("pending-count").textContent = s.pending.length;
  list.innerHTML = "";
  if (!s.pending.length) {
    list.innerHTML = '<li class="none">Nada pendiente</li>';
    return;
  }
  for (const a of s.pending) {
    const li = document.createElement("li");
    const p = a.payload || {};
    const text = p.text || p.description || p.spell || (a.type.startsWith("resolved_") ? "ya resuelta en la UI" : "");
    li.innerHTML = "<b></b> <span></span>";
    li.querySelector("b").textContent = a.player;
    li.querySelector("span").textContent = `${a.type}${text ? `: ${String(text).slice(0, 80)}` : ""}`;
    list.appendChild(li);
  }
}

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return res.json();
}

function send(text) {
  if (!text.trim()) return;
  post("/api/message", { text });
}

document.getElementById("composer").addEventListener("submit", (ev) => {
  ev.preventDefault();
  send(input.value);
  input.value = "";
});
input.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    document.getElementById("composer").requestSubmit();
  }
});
for (const b of document.querySelectorAll(".quick button")) {
  b.addEventListener("click", () => send(b.id === "start-session" ? withSeats(b.dataset.prompt) : b.dataset.prompt));
}
document.getElementById("auto").addEventListener("change", (ev) => post("/api/auto", { enabled: ev.target.checked }));
document.getElementById("stop").addEventListener("click", () => post("/api/stop"));
document.getElementById("new").addEventListener("click", () => {
  feed.innerHTML = "";
  post("/api/new-conversation");
});

// Links to the other screens on this machine
document.getElementById("tv-link").href = `http://${location.hostname}:3200`;
document.getElementById("player-link").href = `http://${location.hostname}:3400`;

function connect() {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => onEvent(JSON.parse(m.data));
  es.addEventListener("state", (m) => renderState(JSON.parse(m.data)));
  es.onerror = () => {
    es.close();
    document.getElementById("status-text").textContent = "Sin conexión con el servidor del DM…";
    setTimeout(() => { feed.innerHTML = ""; connect(); }, 2000);
  };
}
connect();

// ── Narrator voice: the TV reads narration aloud with the voice chosen here ──

const voiceSelect = document.getElementById("voice");
const voiceMsg = document.getElementById("voice-msg");
const voicePlayer = new Audio();

function voiceNote(text) {
  voiceMsg.textContent = text ?? "";
  voiceMsg.classList.toggle("hidden", !text);
}

function voiceLabel(v) {
  const [, country, name] = v.id.replace(/Neural$/, "").split("-");
  return `${name} · ${country}${v.gender === "Female" ? " (femenina)" : ""}`;
}

async function loadVoices() {
  try {
    const data = await (await fetch("/api/console/voice")).json();
    if (!data.available) {
      voiceNote(data.error ?? "Voz no disponible: instalá edge-tts con «uv tool install edge-tts» y reiniciá pnpm play.");
      voiceSelect.disabled = document.getElementById("voice-test").disabled = true;
      return;
    }
    voiceSelect.replaceChildren(...data.voices.map((v) => new Option(voiceLabel(v), v.id)));
    voiceSelect.value = data.current;
  } catch {
    voiceNote("No se pudo cargar la lista de voces.");
  }
}

voiceSelect.addEventListener("change", async () => {
  const r = await post("/api/console/voice", { voice: voiceSelect.value });
  voiceNote(r.error ?? null);
});

document.getElementById("voice-test").addEventListener("click", async () => {
  voiceNote("Generando…");
  const r = await fetch("/api/console/voice/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ voice: voiceSelect.value }),
  });
  if (!r.ok) return voiceNote((await r.json().catch(() => ({}))).error ?? "No se pudo generar la voz.");
  voiceNote(null);
  voicePlayer.src = URL.createObjectURL(await r.blob());
  voicePlayer.play().catch(() => voiceNote("El navegador bloqueó el audio: tocá Probar de nuevo."));
});

loadVoices();
