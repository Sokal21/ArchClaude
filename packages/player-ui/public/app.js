/**
 * Player UI — structured combat action submission.
 *
 * Calls the Combat Resolver API directly for standard actions (attack, spell,
 * save, check). Only creative/freeform actions go to the AI DM via queue.
 *
 * Architecture:
 *   Standard action → HTTP POST to Combat Resolver → rules calculator → DB update → done
 *   Creative action → HTTP POST to Combat Resolver → action queue → AI DM processes
 */

// Same origin: the Player UI server proxies /api to the resolver and /ws to the hub.
const API_URL = "";
const WS_URL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

// ── State ──

let combatState = null;
let selectedPc = null;
let ws = null;

// ── API helpers ──

function getPin() {
  try { return localStorage.getItem("archclaude-table-pin") ?? ""; } catch { return ""; }
}

function setPin(pin) {
  try { localStorage.setItem("archclaude-table-pin", pin); } catch { /* private mode */ }
  sessionPin = pin;
}

let sessionPin = getPin();

// The seat this phone holds at the table (a secret the DM console issued).
function getSeatToken() {
  try { return localStorage.getItem("archclaude-seat") ?? ""; } catch { return ""; }
}
function setSeatToken(t) {
  try { t ? localStorage.setItem("archclaude-seat", t) : localStorage.removeItem("archclaude-seat"); } catch { /* private mode */ }
}

/** Asks for the table PIN (shown in the terminal running `pnpm play`) until it works. */
async function ensurePin() {
  for (;;) {
    const res = await fetch(`${API_URL}/api/pin/check`, { headers: { "X-Table-Pin": sessionPin } }).catch(() => null);
    if (res?.ok) return true;
    if (res === null) return false; // resolver down; let the normal error paths show it
    const entered = window.prompt("Table PIN (shown where the DM ran `pnpm play`):", "");
    if (entered === null) return false;
    setPin(entered.trim());
  }
}

async function api(path, body) {
  const seat = getSeatToken();
  const opts = body
    ? { method: "POST", headers: { "Content-Type": "application/json", "X-Table-Pin": sessionPin, "X-Seat-Token": seat }, body: JSON.stringify(body) }
    : { method: "GET", headers: { "X-Seat-Token": seat } };
  let res = await fetch(`${API_URL}${path}`, opts);
  if (res.status === 401 && body && (await ensurePin())) {
    opts.headers["X-Table-Pin"] = sessionPin;
    res = await fetch(`${API_URL}${path}`, opts);
  }
  return res.json();
}

async function refreshCombatState() {
  combatState = await api("/api/combat/state");
  // Even outside combat, load PCs
  if (!combatState.pcs || combatState.pcs.length === 0) {
    const pcData = await api("/api/pcs");
    combatState.pcs = pcData.pcs ?? [];
  }
  renderCombatState();
}

// ── The table: wait for the DM, then take a character ──

/** null until known; { managed: false } when no DM console runs (phones choose freely). */
let table = null;

async function refreshTable() {
  const asked = getSeatToken();
  let res;
  try {
    res = await fetch(`${API_URL}/api/table`, { headers: { "X-Seat-Token": asked } });
  } catch {
    res = null;
  }
  if (!res || res.status === 502 || res.status === 404) {
    table = { managed: false };
  } else {
    table = { managed: true, ...(await res.json()) };
    if (asked !== getSeatToken()) return refreshTable(); // the seat changed while asking
    if (!table.you && asked) setSeatToken(""); // freed by the DM, or another campaign
  }
  renderLobby();
  renderCombatState();
  if (typeof refreshLevelUp === "function") refreshLevelUp();
}

function renderLobby() {
  const lobby = document.getElementById("lobby");
  if (!table || !table.managed) return lobby.classList.add("hidden");
  const open = table.status === "open";
  const seated = open && table.you;
  lobby.classList.toggle("hidden", Boolean(seated));
  document.getElementById("lobby-campaign").textContent = table.campaign_name ?? "";
  document.getElementById("lobby-title").textContent = open ? "La mesa está abierta" : "Esperando al DM";
  document.getElementById("lobby-waiting").classList.toggle("hidden", open);
  document.getElementById("lobby-join").classList.toggle("hidden", !open);
  if (seated) {
    if (selectedPc?.name !== table.you.pc_name) selectPc(table.you.pc_name);
    return;
  }
  if (!open) return;

  const nameInput = document.getElementById("lobby-player");
  if (!nameInput.value) {
    try { nameInput.value = localStorage.getItem("archclaude-player") ?? ""; } catch { /* private mode */ }
  }
  const list = document.getElementById("lobby-characters");
  list.innerHTML = "";
  if (!table.characters?.length) {
    list.innerHTML = '<p class="lobby-empty">Esta campaña todavía no tiene personajes: creá uno abajo.</p>';
    if (typeof refreshDraftHint === "function") refreshDraftHint();
    return;
  }
  for (const pc of table.characters) {
    const seat = table.seats.find((x) => x.pc_id === pc.id);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lobby-pc k-btn";
    btn.disabled = Boolean(seat);
    btn.innerHTML = `<strong>${esc(pc.name)}</strong><span>${seat ? `Lo juega ${esc(seat.player)}` : `${esc(pc.class)} ${esc(pc.level)}`}</span>`;
    btn.onclick = () => claimSeat(pc);
    list.appendChild(btn);
  }
  if (typeof refreshDraftHint === "function") refreshDraftHint();
}

async function claimSeat(pc) {
  const err = document.getElementById("lobby-error");
  const player = document.getElementById("lobby-player").value.trim();
  if (!player) {
    err.textContent = "Escribí tu nombre primero.";
    err.classList.remove("hidden");
    document.getElementById("lobby-player").focus();
    return;
  }
  err.classList.add("hidden");
  try { localStorage.setItem("archclaude-player", player); } catch { /* private mode */ }
  const r = await api("/api/table/claim", { pc_id: pc.id, player });
  if (r.error) {
    err.textContent = r.error;
    err.classList.remove("hidden");
  } else {
    setSeatToken(r.token);
  }
  await refreshTable();
}

async function leaveSeat() {
  await api("/api/table/release", {});
  setSeatToken("");
  selectedPc = null;
  await refreshTable();
}

// ── WebSocket (for real-time updates from map/AI) ──

function connectWs() {
  ws = new WebSocket(WS_URL);
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === "table_state") refreshTable();
    if (msg.type === "initiative_update") renderInitiative(msg.payload.order, msg.payload.current_index);
    if (msg.type === "party_status_update") renderPartyStatus(msg.payload.pcs);
    if (msg.type === "narration_text") renderNarration(msg.payload.text, msg.payload.intensity);
    if (msg.type === "dm_status") {
      document.getElementById("dm-thinking").classList.toggle("hidden", msg.payload?.state !== "thinking");
    }
    if (msg.type === "combat_action_resolved") {
      addToLog(msg.payload);
      refreshCombatState(); // refresh HP bars etc
    }
  };
  ws.onclose = () => setTimeout(connectWs, 3000);
  ws.onerror = () => ws.close();
}

// ── PC selector ──

/** Escape text before putting it in innerHTML (names come from the DB). */
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function selectPc(pcName) {
  selectedPc = combatState?.pcs?.find(p => p.name === pcName) ?? null;
  document.querySelectorAll(".pc-select-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.name === pcName);
  });
  populateWeapons();
  populateTargets();
}

function populateWeapons() {
  const sel = document.getElementById("attack-weapon");
  sel.innerHTML = '<option value="">Choose a weapon</option>';
  if (!selectedPc) return;
  for (const w of selectedPc.weapons) {
    const opt = document.createElement("option");
    opt.value = w.id;
    opt.textContent = `${w.name} (+${w.to_hit}, ${w.damage_dice}+${w.damage_bonus} ${w.damage_type})`;
    sel.appendChild(opt);
  }
}

function populateTargets() {
  const selectors = ["attack-target", "spell-target"];
  for (const selId of selectors) {
    const sel = document.getElementById(selId);
    sel.innerHTML = '<option value="">Choose a target</option>';
    if (!combatState) continue;
    // Enemies
    for (const e of (combatState.enemies ?? [])) {
      const opt = document.createElement("option");
      opt.value = `npc_instance:${e.id}`;
      opt.textContent = `${e.name} (HP: ${e.hp}/${e.max_hp}, AC: ${e.ac})`;
      sel.appendChild(opt);
    }
    // PCs (for healing/buffs)
    for (const pc of (combatState.pcs ?? [])) {
      const opt = document.createElement("option");
      opt.value = `pc:${pc.id}`;
      opt.textContent = `${pc.name} (HP: ${pc.hp}/${pc.max_hp})`;
      sel.appendChild(opt);
    }
  }
}

function parseTarget(value) {
  if (!value) return null;
  const [type, id] = value.split(":");
  return { target_type: type, target_id: parseInt(id) };
}

// ── Action handlers ──

function toggleSecondDie(prefix) {
  const mode = document.getElementById(`${prefix}-mode`).value;
  document.getElementById(`${prefix}-roll2-group`).classList.toggle("hidden", !mode);
}

/** Advantage/disadvantage, second d20 and situational bonus from a panel. */
function rollOptions(prefix) {
  const mode = document.getElementById(`${prefix}-mode`)?.value ?? "";
  const second = parseInt(document.getElementById(`${prefix}-roll2`)?.value) || undefined;
  const bonus = parseInt(document.getElementById(`${prefix}-bonus`)?.value) || undefined;
  return { advantage: mode === "adv" || undefined, disadvantage: mode === "dis" || undefined, second_d20_roll: second, bonus };
}

function resetRollOptions(prefix) {
  for (const id of [`${prefix}-roll2`, `${prefix}-bonus`]) {
    const el = document.getElementById(id);
    if (el) el.value = "";
  }
  const mode = document.getElementById(`${prefix}-mode`);
  if (mode) mode.value = "";
  toggleSecondDie(prefix);
}

async function submitAttack() {
  if (!selectedPc) return showToast("Choose your character first (top of the page).");
  const weaponId = parseInt(document.getElementById("attack-weapon").value);
  const d20 = parseInt(document.getElementById("attack-roll").value);
  const target = parseTarget(document.getElementById("attack-target").value);
  if (!weaponId || !d20 || !target) return showToast("Fill in weapon, target, and d20 roll");

  const result = await api("/api/attack", {
    pc_name: selectedPc.name,
    weapon_id: weaponId,
    d20_roll: d20,
    target_id: target.target_id,
    target_type: target.target_type,
    cover: document.getElementById("attack-cover").value,
    ...rollOptions("attack"),
  });

  if (!result || result.error) return showToast(result?.error ?? "Attack failed");

  const atk = result.attack;
  showResult(
    `${atk.roll} + ${atk.modifier} = ${atk.total} vs AC ${atk.target_ac}` +
    (atk.critical ? " — CRITICAL HIT!" : atk.hit ? " — HIT!" : " — Miss.") +
    (atk.notes.length ? `\n${atk.notes.join("; ")}` : "")
  );

  // If hit, show damage phase
  if (atk.hit) {
    document.getElementById("damage-phase").classList.remove("hidden");
    document.getElementById("damage-phase").dataset.weaponDamageBonus = result.weapon.damage_bonus;
    document.getElementById("damage-phase").dataset.weaponDamageType = result.weapon.damage_type;
    document.getElementById("damage-phase").dataset.targetId = target.target_id;
    document.getElementById("damage-phase").dataset.targetType = target.target_type;
    document.getElementById("damage-phase").dataset.isCritical = atk.critical;
    document.getElementById("damage-info").textContent =
      `Roll ${result.weapon.damage_dice}${atk.critical ? " (double dice for crit)" : ""} damage:`;
  }

  document.getElementById("attack-roll").value = "";
  resetRollOptions("attack");
}

async function submitDamage() {
  const el = document.getElementById("damage-phase");
  const damageRoll = parseInt(document.getElementById("damage-roll-input").value);
  if (!damageRoll) return showToast("Enter damage roll");

  const result = await api("/api/damage", {
    damage_roll: damageRoll,
    damage_bonus: parseInt(el.dataset.weaponDamageBonus) || 0,
    damage_type: el.dataset.weaponDamageType,
    is_critical: el.dataset.isCritical === "true",
    target_id: parseInt(el.dataset.targetId),
    target_type: el.dataset.targetType,
  });
  if (!result || result.error) return showToast(result?.error ?? "Damage failed");

  const dmg = result.damage;
  const out = result.outcome;
  showResult(
    `${dmg.final_damage} ${el.dataset.weaponDamageType} damage` +
    (dmg.final_damage !== dmg.total_before_resistance ? ` (rolled ${dmg.total_before_resistance})` : "") +
    ` → HP ${out.hp}/${out.max_hp}` +
    (out.notes?.length ? `\n${out.notes.join("; ")}` : "")
  );

  el.classList.add("hidden");
  document.getElementById("damage-roll-input").value = "";
  refreshCombatState();
}

async function submitSpell() {
  // The resolver spends the slot and computes attack/DC; the AI DM resolves the effect.
  if (!selectedPc) return showToast("Choose your character first (top of the page).");
  const spellName = document.getElementById("spell-name").value.trim();
  if (!spellName) return showToast("Enter a spell name");
  const level = parseInt(document.getElementById("spell-level").value) || 0;
  const target = parseTarget(document.getElementById("spell-target").value);
  const attackD20 = parseInt(document.getElementById("spell-roll").value) || undefined;
  const effectRoll = parseInt(document.getElementById("spell-effect").value) || undefined;

  const result = await api("/api/spell", {
    pc_name: selectedPc.name,
    spell_name: spellName,
    level,
    target_id: target?.target_id,
    target_type: target?.target_type,
    attack_d20: attackD20,
    effect_roll: effectRoll,
    ...(() => { const o = rollOptions("spell"); return { advantage: o.advantage, disadvantage: o.disadvantage, second_d20: o.second_d20_roll }; })(),
  });
  if (!result || result.error) return showToast(result?.error ?? "Spell failed");

  const c = result.cast;
  let msg = `${spellName} cast${c.slot_level ? ` (level ${c.slot_level} slot used)` : ""}.`;
  if (c.attack) {
    msg += ` Attack ${c.attack.roll} + ${c.attack.modifier} = ${c.attack.total} vs AC ${c.attack.target_ac}: ${c.attack.critical ? "CRITICAL HIT" : c.attack.hit ? "HIT" : "miss"}.`;
    if (c.attack.notes?.length) msg += `\n${c.attack.notes.join("; ")}`;
  }
  if (c.spell_save_dc) msg += ` Save DC ${c.spell_save_dc}.`;
  showResult(msg + " The DM will resolve the effect.");
  refreshCombatState();
  document.getElementById("spell-name").value = "";
  document.getElementById("spell-roll").value = "";
  document.getElementById("spell-effect").value = "";
  resetRollOptions("spell");
}

async function submitSave() {
  if (!selectedPc) return showToast("Choose your character first (top of the page).");
  const ability = document.getElementById("save-ability").value;
  const d20 = parseInt(document.getElementById("save-roll").value);
  const dc = parseInt(document.getElementById("save-dc").value);
  if (!d20 || !dc) return showToast("Enter d20 roll and DC");

  const result = await api("/api/save", {
    pc_name: selectedPc.name,
    ability,
    d20_roll: d20,
    dc,
    ...rollOptions("save"),
  });
  if (!result || result.error) return showToast(result?.error ?? "Save failed");

  const save = result.save;
  showResult(
    `${save.roll} + ${save.modifier} = ${save.total} vs DC ${save.dc}` +
    (save.auto_fail ? " — AUTO-FAIL!" : save.success ? " — SUCCESS!" : " — FAILURE.") +
    (save.notes.length ? `\n${save.notes.join("; ")}` : "")
  );

  document.getElementById("save-roll").value = "";
  document.getElementById("save-dc").value = "";
  resetRollOptions("save");
}

async function submitCheck() {
  if (!selectedPc) return showToast("Choose your character first (top of the page).");
  const skill = document.getElementById("check-skill").value;
  const d20 = parseInt(document.getElementById("check-roll").value);
  if (!d20) return showToast("Enter d20 roll");

  const result = await api("/api/check", {
    pc_name: selectedPc.name,
    skill,
    d20_roll: d20,
    ...rollOptions("check"),
  });
  if (!result || result.error) return showToast(result?.error ?? "Check failed");

  const check = result.check;
  showResult(
    `${check.roll} + ${check.ability_mod}${check.proficiency ? ` + ${check.proficiency}` : ""}${check.total - check.roll - check.ability_mod - check.proficiency ? ` + ${check.total - check.roll - check.ability_mod - check.proficiency}` : ""} = ${check.total}` +
    (check.notes.length ? `\n${check.notes.join("; ")}` : "")
  );

  document.getElementById("check-roll").value = "";
  resetRollOptions("check");
}

async function submitFreeAction() {
  if (!selectedPc) return showToast("Choose your character first (top of the page).");
  const desc = document.getElementById("free-action-text").value;
  if (!desc) return showToast("Describe your action");

  await api("/api/action", { pc_name: selectedPc.name, action_type: "action", text: desc });
  showResult("Action sent to DM.");
  document.getElementById("free-action-text").value = "";
}

async function submitSay() {
  if (!selectedPc) return showToast("Choose your character first (top of the page).");
  const text = document.getElementById("say-text").value;
  if (!text) return showToast("Enter dialogue");

  await api("/api/action", {
    pc_name: selectedPc.name,
    action_type: "say",
    text: `${selectedPc.name} says: "${text}"`,
  });
  showResult(`${selectedPc.name}: "${text}"`);
  document.getElementById("say-text").value = "";
}

// ── UI rendering ──

function renderCombatState() {
  if (!combatState) return;

  // PC selector buttons
  const pcSelector = document.getElementById("pc-selector");
  pcSelector.innerHTML = "";
  // At a managed table you play the character you took; elsewhere, pick any.
  const mine = table?.managed && table.you ? table.you.pc_name : null;
  if (mine && selectedPc?.name !== mine) {
    selectedPc = combatState.pcs?.find((p) => p.name === mine) ?? null;
  }
  for (const pc of (combatState.pcs ?? []).filter((p) => !mine || p.name === mine)) {
    const btn = document.createElement("button");
    btn.className = "pc-select-btn k-btn" + (selectedPc?.name === pc.name ? " active" : "");
    btn.dataset.name = pc.name;
    btn.setAttribute("aria-pressed", selectedPc?.name === pc.name ? "true" : "false");
    btn.innerHTML = `<strong>${esc(pc.name)}</strong><span>${esc(pc.class)} ${esc(pc.level)} · ${esc(pc.hp)}/${esc(pc.max_hp)} hp</span>`;
    btn.onclick = () => selectPc(pc.name);
    pcSelector.appendChild(btn);
  }
  if (mine) {
    const leave = document.createElement("button");
    leave.type = "button";
    leave.className = "leave-seat";
    leave.textContent = `Dejar a ${mine} (${table.you.player})`;
    leave.onclick = leaveSeat;
    pcSelector.appendChild(leave);
  }

  // Party status
  renderPartyStatus(combatState.pcs?.map(pc => ({
    name: pc.name, hp: pc.hp, max_hp: pc.max_hp, conditions: pc.conditions,
  })) ?? []);

  // Enemy list
  const enemyList = document.getElementById("enemy-list");
  enemyList.innerHTML = "";
  for (const e of combatState.enemies ?? []) {
    const div = document.createElement("div");
    div.className = "enemy-card";
    const pct = Math.max(0, Math.min(100, (e.hp / e.max_hp) * 100));
    div.innerHTML = `<div class="row"><strong>${esc(e.name)}</strong><span class="ac" title="Armor class">AC ${esc(e.ac)}</span></div>
      <div class="vitae dying"><span style="width:${pct}%"></span></div>
      ${e.conditions?.length ? `<div class="conditions">${esc(e.conditions.join(", "))}</div>` : ""}`;
    enemyList.appendChild(div);
  }

  if (!enemyList.children.length) enemyList.innerHTML = '<p class="empty">No foes in sight.</p>';

  populateWeapons();
  populateTargets();
}

function renderInitiative(order, currentIndex) {
  const container = document.getElementById("initiative-order");
  container.innerHTML = "";
  for (let i = 0; i < order.length; i++) {
    const div = document.createElement("div");
    div.className = "init-entry" + (order[i].actor_kind === "npc_instance" ? " foe" : "") + (i === currentIndex ? " active" : "");
    div.innerHTML = `<span>${esc(order[i].name)}</span><span class="init">${esc(order[i].init)}</span>`;
    container.appendChild(div);
  }
  if (!order.length) container.innerHTML = '<p class="empty">No fight yet.</p>';
  const indicator = document.getElementById("turn-indicator");
  if (currentIndex >= 0 && order[currentIndex]?.actor_kind === "pc") {
    indicator.textContent = `${order[currentIndex].name}’s turn`;
    indicator.classList.remove("hidden");
  } else {
    indicator.classList.add("hidden");
  }
}

function renderPartyStatus(pcs) {
  const container = document.getElementById("party-list");
  container.innerHTML = "";
  for (const pc of pcs) {
    const pct = Math.max(0, Math.min(100, (pc.hp / pc.max_hp) * 100));
    const state = pct > 50 ? "" : pct > 25 ? " wounded" : " dying";
    const card = document.createElement("div");
    card.className = "pc-card";
    card.innerHTML = `<div class="row"><span class="pc-name">${esc(pc.name)}</span><span class="hp-text">${esc(pc.hp)}/${esc(pc.max_hp)}</span></div>
      <div class="vitae${state}"><span style="width:${pct}%"></span></div>
      ${pc.conditions?.length ? `<div class="conditions">${esc(pc.conditions.join(", "))}</div>` : ""}`;
    container.appendChild(card);
  }
}

function renderNarration(text, intensity) {
  const el = document.getElementById("narration-text");
  el.textContent = text;
  const ink = intensity === "climax" ? " gilt" : (renderNarration.count = (renderNarration.count ?? 0) + 1) % 2 ? "" : " lapis";
  el.className = `${intensity === "terse" ? "" : "illuminated"}${ink} intensity-${intensity ?? "normal"}`;
}

function showResult(text) {
  const el = document.getElementById("action-result");
  el.classList.remove("warning");
  el.textContent = text;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 8000);
}

function showToast(text) {
  showResult(text);
  document.getElementById("action-result").classList.add("warning");
}

/** One readable line per roll resolved at the table. */
function describeRoll(p) {
  const r = p.result ?? {};
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (p.type === "attack") return `${time} · ${p.attacker} attacks${p.target ? ` ${p.target}` : ""}: ${r.total} vs AC ${r.target_ac}, ${r.critical ? "critical hit" : r.hit ? "hit" : "miss"}`;
  if (p.type === "damage") return `${time} · ${p.target ?? "Target"} takes ${p.damage?.final_damage ?? "?"} damage`;
  if (p.type === "save") return `${time} · ${p.pc} ${String(p.ability ?? "").toUpperCase()} save: ${r.total} vs DC ${r.dc}, ${r.success ? "success" : "failure"}`;
  if (p.type === "check") return `${time} · ${p.pc} ${p.skill}: ${r.total}`;
  return `${time} · ${p.type}`;
}

function addToLog(payload) {
  const log = document.getElementById("action-log");
  const entry = document.createElement("div");
  entry.className = "log-entry";
  entry.textContent = describeRoll(payload);
  log.prepend(entry);
  // Keep only last 20 entries
  while (log.children.length > 20) log.removeChild(log.lastChild);
}

// ── Tab switching ──

document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".action-panel").forEach(p => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`panel-${tab.dataset.tab}`).classList.add("active");
  });
});

// ── Skill dropdown populate ──

const skillSelect = document.getElementById("check-skill");
const skills = ["athletics","acrobatics","sleight_of_hand","stealth","arcana","history","investigation","nature","religion","animal_handling","insight","medicine","perception","survival","deception","intimidation","performance","persuasion"];
for (const s of skills) {
  const opt = document.createElement("option");
  opt.value = s;
  opt.textContent = s.replace(/_/g, " ");
  skillSelect.appendChild(opt);
}

// ── Voice input (browser Speech Recognition API) ──
//
// Tap the button once to start, speak, then tap again (or just stop talking)
// to finish. Chrome and Edge send the audio to their speech service, so it
// needs internet; Safari needs Dictation enabled; Firefox has no support.

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let activeVoiceTarget = null; // a text field id, or null for a voice command
let listening = false;

const VOICE_ERRORS = {
  "not-allowed": "El navegador bloqueó el micrófono. Tocá el candado de la barra de direcciones y permití el micrófono.",
  "service-not-allowed": "Este navegador no deja usar el dictado (Brave y algunos otros lo bloquean). Probá con Chrome, Edge o Safari.",
  "audio-capture": "No se encontró un micrófono. Revisá que haya uno conectado y elegido en el sistema.",
  "network": "El dictado necesita internet (Chrome lo procesa en sus servidores) y no pudo conectarse.",
  "language-not-supported": "El navegador no reconoce el idioma configurado para el dictado.",
};

function voiceUnavailable() {
  if (!window.isSecureContext) {
    const https = `https://${location.hostname}:3443`;
    return `El micrófono solo funciona con HTTPS o en localhost. Abrí ${https} (aceptá el aviso del certificado) o http://localhost:3400 en esta compu.`;
  }
  if (!SpeechRecognition) return "Este navegador no tiene dictado por voz. Usá Chrome, Edge o Safari.";
  return null;
}

function setVoiceUi(on) {
  listening = on;
  document.querySelectorAll(".mic-btn, .voice-cmd-btn").forEach(b => b.classList.remove("recording"));
  const cmd = document.getElementById("voice-cmd-label");
  if (cmd) cmd.textContent = on && !activeVoiceTarget ? "Escuchando… tocá para terminar" : "Decí tu acción";
  if (!on) return;
  const btn = activeVoiceTarget
    ? document.querySelector(`[onclick="voiceInput('${activeVoiceTarget}')"]`)
    : document.getElementById("voice-cmd-btn");
  btn?.classList.add("recording");
}

/** Dictation language: the player's choice, else Spanish (the table plays in Spanish). */
function voiceLang() {
  try { const saved = localStorage.getItem("archclaude-voice-lang"); if (saved) return saved; } catch { /* no storage */ }
  const es = (navigator.languages || [navigator.language]).find(l => l && l.toLowerCase().startsWith("es"));
  return es || "es-AR";
}

if (SpeechRecognition) {
  recognition = new SpeechRecognition();
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.lang = voiceLang();

  recognition.onresult = (event) => {
    const transcript = Array.from(event.results).map(r => r[0].transcript).join("");
    if (activeVoiceTarget) {
      document.getElementById(activeVoiceTarget).value = transcript;
    } else {
      const box = document.getElementById("voice-transcript");
      box.textContent = transcript;
      box.dataset.heard = "1";
      box.classList.remove("hidden");
    }
  };

  recognition.onend = () => {
    const wasCommand = !activeVoiceTarget;
    setVoiceUi(false);
    activeVoiceTarget = null;
    if (!wasCommand) return;
    const box = document.getElementById("voice-transcript");
    if (box.dataset.heard) {
      delete box.dataset.heard;
      processVoiceCommand(box.textContent);
    } else {
      box.textContent = "No escuché nada. Tocá el botón y hablá.";
      setTimeout(() => box.classList.add("hidden"), 3000);
    }
  };

  recognition.onerror = (event) => {
    if (event.error === "no-speech" || event.error === "aborted") return; // onend handles it
    showToast(VOICE_ERRORS[event.error] || `Error de voz: ${event.error}`);
  };
}

const langSelect = document.getElementById("voice-lang");
if (langSelect) {
  const current = voiceLang();
  if (![...langSelect.options].some(o => o.value === current)) langSelect.add(new Option(current, current));
  langSelect.value = current;
  langSelect.addEventListener("change", () => {
    try { localStorage.setItem("archclaude-voice-lang", langSelect.value); } catch { /* no storage */ }
    if (recognition) recognition.lang = langSelect.value;
  });
}

function startListening(target) {
  const problem = voiceUnavailable();
  if (problem) return showToast(problem);
  if (listening) { recognition.stop(); return; } // second tap: finish
  activeVoiceTarget = target;
  try {
    recognition.start();
    setVoiceUi(true);
  } catch (err) {
    activeVoiceTarget = null;
    showToast(`No se pudo usar el micrófono: ${err.message}`);
  }
}

/** Mic button on a text field: fills the field with speech. */
function voiceInput(targetId) {
  startListening(targetId);
}

/** Global voice command: speak a full action, it fills the right tab. */
function voiceCommand() {
  if (!listening && !selectedPc) return showToast("Primero elegí tu personaje.");
  if (!listening && !voiceUnavailable()) {
    const box = document.getElementById("voice-transcript");
    box.textContent = "Escuchando…";
    delete box.dataset.heard;
    box.classList.remove("hidden");
  }
  startListening(null);
}

/** Parse a spoken command and route to the right action. */
async function processVoiceCommand(text) {
  if (!selectedPc) return;
  const lower = text.toLowerCase();

  // Try to extract dice roll from speech ("rolled a 14", "saqué 18", "got 15")
  const rollMatch = lower.match(/(?:rolled?|saqué?|got|sacó?|tiré?)\s*(?:a\s+|un\s+)?(\d{1,2})/);

  // Detect action type from keywords
  if (lower.match(/\b(attack|atac|hit|golpe|peg)/)) {
    // Fill attack roll if found
    if (rollMatch) document.getElementById("attack-roll").value = rollMatch[1];
    // Switch to attack tab
    document.querySelector('[data-tab="attack"]').click();
    showResult(`Voice: "${text}"${rollMatch ? ` → d20: ${rollMatch[1]}` : " → enter your d20 roll"}`);
  } else if (lower.match(/\b(cast|lanz|spell|hechizo|conjur)/)) {
    // Extract spell name (rough)
    const spellMatch = text.match(/(?:cast|lanz[oa]?|conjur[oa]?)\s+(.+?)(?:\s+(?:at|on|a|en|contra)\s|$)/i);
    if (spellMatch) document.getElementById("spell-name").value = spellMatch[1].trim();
    document.querySelector('[data-tab="spell"]').click();
    showResult(`Voice: "${text}"`);
  } else if (lower.match(/\b(save|saving|salvación|tirada de salv)/)) {
    if (rollMatch) document.getElementById("save-roll").value = rollMatch[1];
    document.querySelector('[data-tab="save"]').click();
    showResult(`Voice: "${text}"${rollMatch ? ` → d20: ${rollMatch[1]}` : ""}`);
  } else if (lower.match(/\b(check|chequeo|prueba|perception|percepción|stealth|sigilo|athletics|atletismo)/)) {
    if (rollMatch) document.getElementById("check-roll").value = rollMatch[1];
    document.querySelector('[data-tab="check"]').click();
    showResult(`Voice: "${text}"${rollMatch ? ` → d20: ${rollMatch[1]}` : ""}`);
  } else if (lower.match(/\b(say|di[cg]|habla|speak)/)) {
    document.getElementById("say-text").value = text;
    document.querySelector('[data-tab="say"]').click();
    showResult(`Voice: "${text}"`);
  } else {
    // Default: creative action
    document.getElementById("free-action-text").value = text;
    document.querySelector('[data-tab="creative"]').click();
    showResult(`Voice: "${text}" → creative action`);
  }

  const box = document.getElementById("voice-transcript");
  box.textContent = `"${text}" — revisalo abajo y tocá enviar.`;
  setTimeout(() => box.classList.add("hidden"), 6000);
}

// ── Start ──

connectWs();
refreshTable();
refreshCombatState();
setInterval(refreshCombatState, 5000); // poll for combat state changes
setInterval(refreshTable, 10000); // the hub pushes table changes; this is the fallback
