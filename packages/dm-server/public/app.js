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

function renderState(s) {
  const status = document.getElementById("status");
  document.getElementById("status-text").textContent = s.busy ? "Claude está pensando…" : s.inbox ? "En cola" : "Esperando";
  status.className = `k-pill status ${s.busy ? "busy" : "idle"}`;
  document.getElementById("auto").checked = s.auto;
  document.getElementById("stop").disabled = !s.busy;
  document.getElementById("cost").textContent = s.cost_usd ? `uso ≈ US$ ${s.cost_usd.toFixed(2)}` : "";
  document.getElementById("session-info").textContent =
    `Campaña: ${s.campaign_dir.split("/").slice(-2).join("/")} · modelo: ${s.model}`;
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
  b.addEventListener("click", () => send(b.dataset.prompt));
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
