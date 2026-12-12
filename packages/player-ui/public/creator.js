/**
 * Character creation on the phone.
 *
 * The DM console's rules engine does the work: every change is sent to
 * PUT /api/create/draft and the answer says which choices exist (with their
 * options), what is missing or wrong, and the numbers so far. This file only
 * renders that and collects taps. When the build is complete the player sends
 * it to the DM; once approved, the phone is seated at the new character.
 */

const creator = {
  token: null,
  draft: null,
  result: null,
  build: null,
  step: 0,
  rules: null,
  saving: null,
  dirty: false,
  search: {},
  expanded: new Set(), // finished choices the player reopened
  mode: "create", // or "levelup": the DM granted a level to the character this phone plays
  levelupIds: new Set(), // choices the new level brings (the rest stays locked)
  levelupFrom: null, // numbers before leveling, to show what changed
  rolls: {}, // dice shown next to rolled ability scores
};

const ABILITY_LABELS = { str: "Fuerza", dex: "Destreza", con: "Constitución", int: "Inteligencia", wis: "Sabiduría", cha: "Carisma" };
const ABILITY_KEYS = Object.keys(ABILITY_LABELS);
const FIELD_IDS = ["race", "subrace", "class", "subclass", "background"];

/** Choices shown as illustrated cards: art/<prefix>-<option id>.jpg (homebrew options fall back to text). */
const ART_PREFIX = { race: "race", subrace: "subrace", class: "class" };
const artFor = (choiceId, optionId) => (ART_PREFIX[choiceId] ? `art/${ART_PREFIX[choiceId]}-${optionId}.jpg` : null);

function artImg(src, alt, cls) {
  const img = el("img", cls);
  img.src = src;
  img.alt = alt;
  img.loading = "lazy";
  img.decoding = "async";
  img.onerror = () => img.remove(); // no illustration for this one (homebrew)
  return img;
}

function getDraftToken() {
  try { return localStorage.getItem("archclaude-draft") ?? ""; } catch { return ""; }
}
function setDraftToken(t) {
  try { t ? localStorage.setItem("archclaude-draft", t) : localStorage.removeItem("archclaude-draft"); } catch { /* private mode */ }
  creator.token = t || null;
}

async function draftApi(path, method = "GET", body) {
  if (creator.mode === "levelup") path = path.replace("/api/create/draft", "/api/levelup");
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Draft-Token": creator.token ?? "", "X-Seat-Token": getSeatToken() },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ── Steps ──

const STEPS = [
  { id: "start", title: "Empezar" },
  { id: "race", title: "Raza", group: "race" },
  { id: "class", title: "Clase", group: "class" },
  { id: "background", title: "Trasfondo", group: "background" },
  { id: "abilities", title: "Características" },
  { id: "level", title: "Niveles", group: "level" },
  { id: "spells", title: "Conjuros", group: "spells" },
  { id: "equipment", title: "Equipo", group: "equipment" },
  { id: "story", title: "Vida e historia" },
  { id: "review", title: "Revisión" },
];

function visibleSteps() {
  const groups = new Set((creator.result?.choices ?? []).map((c) => c.group));
  if (creator.mode === "levelup") {
    const fresh = new Set(levelUpChoices().map((c) => c.group));
    return STEPS.filter((s) => (s.group && (fresh.has(s.group) || (s.group === "spells" && groups.has("spells")))) || s.id === "story" || s.id === "review")
      .map((s) => (s.id === "story" ? { ...s, title: "Puntos de golpe" } : s));
  }
  return STEPS.filter((s) => !["level", "spells"].includes(s.id) || groups.has(s.group));
}

/** In a level-up, the choices the new level brings (and anything nested under them). */
function levelUpChoices() {
  return (creator.result?.choices ?? []).filter((c) =>
    !c.done || creator.levelupIds.has(c.id) || [...creator.levelupIds].some((id) => c.id.startsWith(`${id}/`)));
}

function stepPending(step) {
  const r = creator.result;
  if (!r) return false;
  if (step.group) return r.choices.some((c) => c.group === step.group && !c.done);
  if (step.id === "start") return r.issues.some((i) => ["name", "level"].includes(i.field));
  if (step.id === "abilities") return r.issues.some((i) => i.field === "abilities");
  if (step.id === "story") return r.issues.some((i) => i.field === "hp");
  return false;
}

// ── Opening and closing ──

async function openCreator() {
  creator.mode = "create";
  const err = document.getElementById("lobby-error");
  const player = document.getElementById("lobby-player").value.trim();
  if (!player) {
    err.textContent = "Escribí tu nombre primero.";
    err.classList.remove("hidden");
    document.getElementById("lobby-player").focus();
    return;
  }
  try { localStorage.setItem("archclaude-player", player); } catch { /* private mode */ }
  creator.rules ??= await fetch(`${API_URL}/api/create/rules`).then((r) => r.json()).catch(() => null);

  creator.token = getDraftToken() || null;
  if (creator.token) {
    const r = await draftApi("/api/create/draft");
    if (r.ok) return showDraft(r.data);
    setDraftToken("");
  }
  const r = await api("/api/create/draft", { player });
  if (r.error) {
    err.textContent = r.error;
    err.classList.remove("hidden");
    return;
  }
  setDraftToken(r.token);
  creator.step = 0;
  showDraft(r);
}

function showDraft(data) {
  creator.draft = data.draft;
  creator.result = data.result;
  creator.build = structuredClone(data.draft.build);
  if (data.seat_token) return finishApproved(data.seat_token);
  document.getElementById("creator").classList.remove("hidden");
  renderCreator();
}

function closeCreator() {
  document.getElementById("creator").classList.add("hidden");
  creator.mode = "create";
  refreshTable();
}

async function finishApproved(seatToken) {
  setSeatToken(seatToken);
  setDraftToken("");
  document.getElementById("creator").classList.add("hidden");
  showResult(`¡El DM aprobó a ${creator.draft.pc_name ?? creator.build.name}! Ya estás en la mesa.`);
  await refreshTable();
}

/** Resume button in the lobby, when this phone has a draft going. */
async function refreshDraftHint() {
  const hint = document.getElementById("lobby-draft");
  if (!hint) return;
  creator.token = getDraftToken() || null;
  if (!creator.token) return hint.classList.add("hidden");
  const r = await draftApi("/api/create/draft");
  if (!r.ok) {
    setDraftToken("");
    return hint.classList.add("hidden");
  }
  if (r.data.seat_token) {
    creator.draft = r.data.draft;
    creator.build = r.data.draft.build;
    return finishApproved(r.data.seat_token);
  }
  const d = r.data.draft;
  hint.classList.remove("hidden");
  hint.querySelector("span").textContent =
    d.status === "submitted" ? `${d.build.name || "Tu personaje"} está esperando al DM` : d.note ? `El DM te pidió cambios en ${d.build.name || "tu personaje"}` : `Seguir creando ${d.build.name || "tu personaje"}`;
}

// ── Saving ──

function changed() {
  creator.dirty = true;
  clearTimeout(creator.saveTimer);
  creator.saveTimer = setTimeout(save, 250);
  renderCreator();
}

async function save() {
  if (creator.saving) {
    creator.dirty = true;
    return;
  }
  creator.dirty = false;
  creator.saving = draftApi("/api/create/draft", "PUT", { build: creator.build });
  const r = await creator.saving;
  creator.saving = null;
  if (!r.ok) {
    showCreatorError(r.data.error ?? "No se pudo guardar.");
    return;
  }
  creator.draft = r.data.draft;
  creator.result = r.data.result;
  if (creator.dirty) return save(); // more taps arrived meanwhile
  creator.build = structuredClone(r.data.draft.build); // the server drops picks that no longer apply
  renderCreator();
}

function showCreatorError(text) {
  const el = document.getElementById("creator-error");
  el.textContent = text;
  el.classList.toggle("hidden", !text);
}

// ── Rendering ──

function renderCreator() {
  const steps = visibleSteps();
  creator.step = Math.min(creator.step, steps.length - 1);
  const step = steps[creator.step];
  const d = creator.draft;

  const nav = document.getElementById("creator-steps");
  nav.innerHTML = "";
  steps.forEach((s, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `creator-dot${i === creator.step ? " current" : ""}${stepPending(s) ? " todo" : ""}`;
    b.title = s.title;
    b.setAttribute("aria-label", `${s.title}${stepPending(s) ? " (falta elegir)" : ""}`);
    b.textContent = String(i + 1);
    b.onclick = () => { creator.step = i; renderCreator(); scrollCreatorTop(); };
    nav.appendChild(b);
  });
  document.getElementById("creator-title").textContent = step.title;

  const note = document.getElementById("creator-note");
  note.classList.toggle("hidden", !d?.note);
  note.textContent = d?.note ? `El DM pidió cambios: ${d.note}` : "";

  const body = document.getElementById("creator-body");
  body.innerHTML = "";
  if (d?.status === "submitted") renderSubmitted(body);
  else if (step.id === "start") renderStart(body);
  else if (step.id === "abilities") renderAbilities(body);
  else if (step.id === "story") renderStory(body);
  else if (step.id === "review") renderReview(body);
  else renderGroup(body, step.group);

  renderPreview();
  const back = document.getElementById("creator-back");
  const next = document.getElementById("creator-next");
  back.disabled = creator.step === 0;
  back.classList.toggle("hidden", d?.status === "submitted");
  next.classList.toggle("hidden", step.id === "review" || d?.status === "submitted");
}

function scrollCreatorTop() {
  document.getElementById("creator-body").scrollTop = 0;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderStart(body) {
  body.appendChild(el("p", "creator-lead", "Vamos a armar tu personaje desde cero, con las reglas de D&D 5e. Podés volver a cualquier paso cuando quieras; se guarda solo."));
  const name = el("label", "creator-field", "Nombre del personaje");
  const input = el("input");
  input.type = "text";
  input.maxLength = 60;
  input.value = creator.build.name ?? "";
  input.placeholder = "Por ejemplo: Lira Velasombra";
  input.oninput = () => { creator.build.name = input.value; clearTimeout(creator.saveTimer); creator.saveTimer = setTimeout(save, 500); };
  name.appendChild(input);
  body.appendChild(name);

  const level = el("div", "creator-field");
  level.appendChild(el("span", "", "Nivel"));
  const row = el("div", "creator-stepper");
  const minus = el("button", "k-btn", "−");
  const value = el("strong", "", String(creator.build.level ?? 1));
  const plus = el("button", "k-btn", "+");
  minus.type = plus.type = "button";
  minus.setAttribute("aria-label", "Bajar nivel");
  plus.setAttribute("aria-label", "Subir nivel");
  minus.onclick = () => { creator.build.level = Math.max(1, (creator.build.level ?? 1) - 1); changed(); };
  plus.onclick = () => { creator.build.level = Math.min(20, (creator.build.level ?? 1) + 1); changed(); };
  row.append(minus, value, plus);
  level.appendChild(row);
  level.appendChild(el("p", "creator-hint", "Preguntale al DM con qué nivel arranca la campaña."));
  body.appendChild(level);

  const align = el("label", "creator-field", "Alineamiento (opcional)");
  const sel = el("select");
  for (const a of ["", "Legal bueno", "Neutral bueno", "Caótico bueno", "Legal neutral", "Neutral", "Caótico neutral", "Legal malvado", "Neutral malvado", "Caótico malvado"]) {
    sel.add(new Option(a || "—", a));
  }
  sel.value = creator.build.alignment ?? "";
  sel.onchange = () => { creator.build.alignment = sel.value || undefined; changed(); };
  align.appendChild(sel);
  body.appendChild(align);
}

function renderGroup(body, group) {
  const all = (creator.result?.choices ?? []).filter((c) => c.group === group);
  // Leveling up: earlier picks stay; spells can be swapped (5e lets known casters trade one per level).
  const choices = creator.mode === "levelup" && group !== "spells" ? all.filter((c) => levelUpChoices().includes(c)) : all;
  if (!choices.length) {
    body.appendChild(el("p", "creator-lead", group === "equipment" ? "Elegí primero clase y trasfondo." : "Nada para elegir acá todavía."));
    return;
  }
  for (const c of choices) body.appendChild(renderChoice(c));
}

function currentPicks(c) {
  return creator.build.choices?.[c.id] ?? c.picked ?? [];
}

function renderChoice(c) {
  const box = el("section", `creator-choice${c.done ? " done" : ""}`);
  const head = el("div", "creator-choice-head");
  head.appendChild(el("h3", "", c.label));
  const picks = currentPicks(c);
  head.appendChild(el("span", "creator-count", c.choose > 1 ? `${picks.length}/${c.choose}` : c.done ? "✓" : "elegí 1"));
  box.appendChild(head);

  // A finished choice folds to what was picked, so the next one is in view.
  if (c.done && !creator.expanded.has(c.id)) {
    const row = el("div", "creator-picked");
    const names = c.options.filter((o) => picks.includes(o.id)).map((o) => o.label);
    if (artFor(c.id, picks[0])) row.appendChild(artImg(artFor(c.id, picks[0]), "", "creator-picked-art"));
    row.appendChild(el("span", "", names.join(", ")));
    const change = el("button", "creator-link", "Cambiar");
    change.type = "button";
    change.onclick = () => { creator.expanded.add(c.id); renderCreator(); };
    row.appendChild(change);
    box.appendChild(row);
    return box;
  }

  let options = c.options;
  if (c.options.length > 12) {
    const search = el("input", "creator-search");
    search.type = "search";
    search.placeholder = `Buscar entre ${c.options.length}…`;
    search.value = creator.search[c.id] ?? "";
    search.oninput = () => {
      creator.search[c.id] = search.value;
      const q = search.value.toLowerCase();
      for (const b of list.children) b.classList.toggle("hidden", !b.dataset.text.includes(q));
    };
    box.appendChild(search);
  }
  const illustrated = Boolean(ART_PREFIX[c.id]);
  const list = el("div", `creator-options${illustrated ? " cards" : ""}`);
  const q = (creator.search[c.id] ?? "").toLowerCase();
  for (const o of options) {
    const b = el("button", `creator-option${picks.includes(o.id) ? " picked" : ""}`);
    b.type = "button";
    b.setAttribute("aria-pressed", String(picks.includes(o.id)));
    b.dataset.text = `${o.label} ${o.detail ?? ""}`.toLowerCase();
    if (q && !b.dataset.text.includes(q)) b.classList.add("hidden");
    if (illustrated) b.appendChild(artImg(artFor(c.id, o.id), "", "creator-card-art"));
    b.appendChild(el("strong", "", o.label));
    if (o.detail) b.appendChild(el("span", "", o.detail));
    b.onclick = () => togglePick(c, o.id);
    list.appendChild(b);
  }
  box.appendChild(list);
  return box;
}

function togglePick(c, id) {
  creator.build.choices ??= {};
  let picks = [...currentPicks(c)];
  if (c.choose === 1) picks = picks[0] === id ? [] : [id];
  else if (picks.includes(id)) picks = picks.filter((x) => x !== id);
  else if (picks.length < c.choose) picks.push(id);
  else {
    showCreatorError(`Ya elegiste ${c.choose}: sacá uno para cambiarlo.`);
    setTimeout(() => showCreatorError(""), 2500);
    return;
  }
  if (FIELD_IDS.includes(c.id)) delete creator.build[c.id];
  if (picks.length === c.choose) creator.expanded.delete(c.id); // fold it once complete
  if (picks.length) creator.build.choices[c.id] = picks;
  else delete creator.build.choices[c.id];
  changed();
}

// ── Ability scores ──

function roll4d6() {
  const dice = [1, 2, 3, 4].map(() => 1 + Math.floor(Math.random() * 6)).sort((a, b) => b - a);
  return { dice, total: dice[0] + dice[1] + dice[2] };
}

function renderAbilities(body) {
  const rules = creator.rules ?? { standard_array: [15, 14, 13, 12, 10, 8], point_buy: { budget: 27, cost: { 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 } } };
  const ab = (creator.build.abilities ??= { method: "standard-array", scores: {} });
  ab.scores ??= {};

  const tabs = el("div", "creator-tabs");
  for (const [m, label] of [["standard-array", "Array estándar"], ["point-buy", "Compra de puntos"], ["rolled", "Tirada 4d6"]]) {
    const t = el("button", `k-btn${ab.method === m ? " primary" : ""}`, label);
    t.type = "button";
    t.onclick = () => {
      if (ab.method === m) return;
      ab.method = m;
      ab.scores = m === "point-buy" ? Object.fromEntries(ABILITY_KEYS.map((k) => [k, 8])) : {};
      creator.rolls = {};
      changed();
    };
    tabs.appendChild(t);
  }
  body.appendChild(tabs);

  const help = {
    "standard-array": `Repartí ${rules.standard_array.join(", ")}: cada número una vez.`,
    "point-buy": `Tenés ${rules.point_buy.budget} puntos. Todo arranca en 8; subir cuesta más cerca del 15.`,
    rolled: "Tirá 4d6 y quedate con los 3 más altos, una vez por característica. Podés usar dados de verdad y escribir el resultado.",
  }[ab.method];
  body.appendChild(el("p", "creator-hint", help));

  if (ab.method === "point-buy") {
    const spent = ABILITY_KEYS.reduce((s, k) => s + (rules.point_buy.cost[ab.scores[k] ?? 8] ?? 0), 0);
    body.appendChild(el("p", `creator-budget${spent > rules.point_buy.budget ? " over" : ""}`, `Puntos usados: ${spent} de ${rules.point_buy.budget}`));
  }

  const final = creator.result?.preview?.abilities ?? {};
  const mods = creator.result?.preview?.modifiers ?? {};
  const table = el("div", "creator-abilities");
  for (const k of ABILITY_KEYS) {
    const row = el("div", "creator-ability");
    row.appendChild(el("span", "creator-ability-name", ABILITY_LABELS[k]));
    const cell = el("div", "creator-ability-input");
    const v = ab.scores[k];
    if (ab.method === "standard-array") {
      const sel = el("select");
      sel.add(new Option("—", ""));
      const used = ABILITY_KEYS.filter((x) => x !== k).map((x) => ab.scores[x]);
      const pool = [...rules.standard_array];
      for (const u of used) { const i = pool.indexOf(u); if (i >= 0) pool.splice(i, 1); }
      for (const n of rules.standard_array.filter((n, i, a) => a.indexOf(n) === i)) {
        if (pool.includes(n) || v === n) sel.add(new Option(String(n), String(n)));
      }
      sel.value = v ? String(v) : "";
      sel.setAttribute("aria-label", ABILITY_LABELS[k]);
      sel.onchange = () => { ab.scores[k] = sel.value ? Number(sel.value) : null; changed(); };
      cell.appendChild(sel);
    } else if (ab.method === "point-buy") {
      const minus = el("button", "k-btn", "−");
      const plus = el("button", "k-btn", "+");
      minus.type = plus.type = "button";
      minus.setAttribute("aria-label", `Bajar ${ABILITY_LABELS[k]}`);
      plus.setAttribute("aria-label", `Subir ${ABILITY_LABELS[k]}`);
      const cur = v ?? 8;
      minus.disabled = cur <= 8;
      plus.disabled = cur >= 15;
      minus.onclick = () => { ab.scores[k] = cur - 1; changed(); };
      plus.onclick = () => { ab.scores[k] = cur + 1; changed(); };
      cell.append(minus, el("strong", "", String(cur)), plus);
    } else {
      const input = el("input");
      input.type = "number";
      input.min = "3";
      input.max = "18";
      input.inputMode = "numeric";
      input.value = v ?? "";
      input.setAttribute("aria-label", ABILITY_LABELS[k]);
      input.onchange = () => { ab.scores[k] = input.value ? Number(input.value) : null; delete creator.rolls[k]; changed(); };
      const dice = el("button", "k-btn", "🎲");
      dice.type = "button";
      dice.title = "Tirar 4d6";
      dice.setAttribute("aria-label", `Tirar 4d6 para ${ABILITY_LABELS[k]}`);
      dice.onclick = () => { const r = roll4d6(); ab.scores[k] = r.total; creator.rolls[k] = r.dice; changed(); };
      cell.append(input, dice);
      if (creator.rolls[k]) cell.appendChild(el("small", "creator-dice", creator.rolls[k].map((d, i) => (i === 3 ? `(${d})` : d)).join(" ")));
    }
    row.appendChild(cell);
    const f = final[k];
    const bonus = f !== undefined && v ? f - v : 0;
    row.appendChild(el("span", "creator-ability-final", v ? `${f}${bonus ? ` (${bonus > 0 ? "+" : ""}${bonus})` : ""} → ${mods[k] >= 0 ? "+" : ""}${mods[k]}` : ""));
    table.appendChild(row);
  }
  body.appendChild(table);
  body.appendChild(el("p", "creator-hint", "La columna de la derecha ya incluye los bonus de raza y de nivel."));
}

// ── Hit points and story ──

function renderStory(body) {
  const level = creator.build.level ?? 1;
  const hitDie = Number(String(creator.result?.preview?.hitDie ?? "d8").slice(1));
  if (creator.mode === "levelup") return renderLevelHp(body, level, hitDie);
  if (level > 1) {
    const hp = (creator.build.hp ??= { method: "average" });
    body.appendChild(el("h3", "creator-sub", "Puntos de golpe"));
    const tabs = el("div", "creator-tabs");
    for (const [m, label] of [["average", "Promedio"], ["rolled", "Tirar"]]) {
      const t = el("button", `k-btn${hp.method === m ? " primary" : ""}`, label);
      t.type = "button";
      t.onclick = () => { creator.build.hp = m === "average" ? { method: "average" } : { method: "rolled", rolls: [] }; changed(); };
      tabs.appendChild(t);
    }
    body.appendChild(tabs);
    if (hp.method === "rolled") {
      body.appendChild(el("p", "creator-hint", `Tirá un d${hitDie} por cada nivel después del 1 (${level - 1} tiradas).`));
      const row = el("div", "creator-rolls");
      for (let i = 0; i < level - 1; i++) {
        const input = el("input");
        input.type = "number";
        input.min = "1";
        input.max = String(hitDie);
        input.inputMode = "numeric";
        input.value = hp.rolls?.[i] ?? "";
        input.setAttribute("aria-label", `Nivel ${i + 2}`);
        input.onchange = () => { hp.rolls[i] = Number(input.value); changed(); };
        row.appendChild(input);
      }
      const all = el("button", "k-btn", `🎲 Tirar ${level - 1}d${hitDie}`);
      all.type = "button";
      all.onclick = () => { hp.rolls = Array.from({ length: level - 1 }, () => 1 + Math.floor(Math.random() * hitDie)); changed(); };
      body.appendChild(row);
      body.appendChild(all);
    } else {
      body.appendChild(el("p", "creator-hint", `Primer nivel: d${hitDie} completo. Cada nivel siguiente: ${Math.floor(hitDie / 2) + 1} + tu modificador de Constitución.`));
    }
  }

  body.appendChild(el("h3", "creator-sub", "Historia"));
  const p = (creator.build.personality ??= {});
  const fields = [
    ["backstory", "Trasfondo / historia", "¿De dónde viene? ¿Qué lo trajo hasta acá?", true],
    ["appearance", "Apariencia", "Cómo se ve, qué lleva puesto", false],
    ["traits", "Rasgos de personalidad", "Ej: habla demasiado cuando está nervioso", false],
    ["ideals", "Ideales", "Ej: la libertad por sobre todo", false],
    ["bonds", "Vínculos", "Ej: le debe la vida a su maestra", false],
    ["flaws", "Defectos", "Ej: no puede resistirse a una apuesta", false],
  ];
  for (const [key, label, placeholder, long] of fields) {
    const f = el("label", "creator-field", label);
    const input = el(long ? "textarea" : "input");
    if (!long) input.type = "text";
    input.maxLength = long ? 1500 : 200;
    input.placeholder = placeholder;
    input.value = p[key] ?? "";
    input.oninput = () => { p[key] = input.value; clearTimeout(creator.saveTimer); creator.saveTimer = setTimeout(save, 700); };
    f.appendChild(input);
    body.appendChild(f);
  }
}

function renderLevelHp(body, level, hitDie) {
  const rolls = creator.build.hp?.method === "rolled" ? [...(creator.build.hp.rolls ?? [])] : [];
  while (rolls.length < level - 1) rolls.push(null);
  const mine = rolls[level - 2];
  const con = creator.result?.preview?.modifiers?.con ?? 0;
  const setRoll = (v) => {
    rolls[level - 2] = v;
    creator.build.hp = rolls.some((r) => r !== null) ? { method: "rolled", rolls } : { method: "average" };
    changed();
  };
  body.appendChild(el("p", "creator-lead", `Nivel ${level}: sumás un d${hitDie} + tu Constitución (${con >= 0 ? "+" : ""}${con}).`));
  const tabs = el("div", "creator-tabs");
  for (const [label, on, act] of [["Promedio", mine === null, () => setRoll(null)], ["Tirar", mine !== null, () => setRoll(1 + Math.floor(Math.random() * hitDie))]]) {
    const t = el("button", `k-btn${on ? " primary" : ""}`, label);
    t.type = "button";
    t.onclick = act;
    tabs.appendChild(t);
  }
  body.appendChild(tabs);
  if (mine !== null) {
    const f = el("label", "creator-field", `Tu d${hitDie} (o escribí lo que sacaste con dados de verdad)`);
    const input = el("input");
    input.type = "number";
    input.min = "1";
    input.max = String(hitDie);
    input.inputMode = "numeric";
    input.value = String(mine);
    input.onchange = () => setRoll(Number(input.value));
    f.appendChild(input);
    body.appendChild(f);
  }
  const gained = Math.max(1, (mine ?? Math.floor(hitDie / 2) + 1) + con);
  body.appendChild(el("p", "creator-hint", `Ganás ${gained} PG en este nivel.`));
}

// ── Review ──

function renderReview(body) {
  const r = creator.result;
  const s = r?.preview ?? {};
  const pending = (r?.choices ?? []).filter((c) => !c.done);
  const steps = visibleSteps();

  if (pending.length || r?.issues?.length) {
    const box = el("section", "creator-todo");
    box.appendChild(el("h3", "", "Falta resolver"));
    const ul = el("ul");
    for (const c of pending) {
      const li = el("li");
      const go = el("button", "creator-link", c.label);
      go.type = "button";
      go.onclick = () => { creator.step = Math.max(0, steps.findIndex((x) => x.group === c.group)); renderCreator(); scrollCreatorTop(); };
      li.appendChild(go);
      ul.appendChild(li);
    }
    for (const i of r?.issues ?? []) {
      if (pending.some((c) => c.id === i.field)) continue;
      ul.appendChild(el("li", "", i.message));
    }
    box.appendChild(ul);
    body.appendChild(box);
  }

  const card = el("section", "creator-sheet");
  const portraits = el("div", "creator-portraits");
  const raceId = creator.build.choices?.subrace?.[0] ? ["subrace", creator.build.choices.subrace[0]] : ["race", creator.build.choices?.race?.[0]];
  for (const [kind, id] of [raceId, ["class", creator.build.choices?.class?.[0]]]) {
    if (id) portraits.appendChild(artImg(artFor(kind, id), "", "creator-portrait"));
  }
  if (portraits.children.length) card.appendChild(portraits);
  card.appendChild(el("h3", "", s.name || "Sin nombre"));
  card.appendChild(el("p", "creator-sheet-sub", [s.subrace || s.race, s.class && `${s.class}${s.subclass ? ` (${s.subclass})` : ""} ${s.level}`, s.background].filter(Boolean).join(" · ")));
  const stats = el("div", "creator-sheet-stats");
  for (const [label, value] of [["PG", s.maxHp], ["CA", s.ac], ["Vel", s.speed], ["Inic", signedNum(s.initiative)], ["Comp", signedNum(s.proficiencyBonus)]]) {
    const b = el("div");
    b.appendChild(el("small", "", label));
    b.appendChild(el("strong", "", String(value ?? "—")));
    stats.appendChild(b);
  }
  card.appendChild(stats);
  const abil = el("div", "creator-sheet-stats");
  for (const k of ABILITY_KEYS) {
    const b = el("div");
    b.appendChild(el("small", "", k.toUpperCase()));
    b.appendChild(el("strong", "", String(s.abilities?.[k] ?? "—")));
    b.appendChild(el("small", "", signedNum(s.modifiers?.[k])));
    abil.appendChild(b);
  }
  card.appendChild(abil);

  const line = (label, value) => { if (value) { const p = el("p", "creator-sheet-line"); p.appendChild(el("b", "", `${label}: `)); p.appendChild(document.createTextNode(value)); card.appendChild(p); } };
  line("Salvaciones", (s.saveProficiencies ?? []).map((a) => `${a.toUpperCase()} ${signedNum(s.saves?.[a])}`).join(", "));
  line("Habilidades", (s.skills ?? []).filter((k) => k.proficient).map((k) => `${k.name} ${signedNum(k.bonus)}${k.proficient === 2 ? "★" : ""}`).join(", "));
  line("Idiomas", (s.languages ?? []).join(", "));
  line("Armas", (s.weapons ?? []).map((w) => `${w.name} ${signedNum(w.toHit)} (${w.damage}${w.damageBonus ? signedNum(w.damageBonus) : ""})`).join(", "));
  if (s.spellcasting) {
    line("Conjuros", `CD ${s.spellcasting.saveDc}, ataque ${signedNum(s.spellcasting.attackBonus)}`);
    line("Trucos", s.spellcasting.cantrips.join(", "));
    line("Conjuros elegidos", s.spellcasting.spells.join(", "));
  }
  line("Rasgos", (s.features ?? []).map((f) => f.name).join(", "));
  line("Equipo", (s.equipment ?? []).slice(0, 30).map((e) => `${e.qty > 1 ? `${e.qty}× ` : ""}${e.name}`).join(", "));
  body.appendChild(card);

  if (creator.mode === "levelup") {
    const from = creator.levelupFrom ?? {};
    const changes = [
      [`Nivel`, from.level, s.level], ["PG", from.maxHp, s.maxHp], ["Competencia", signedNum(from.proficiencyBonus), signedNum(s.proficiencyBonus)],
    ].filter(([, a, b]) => a !== undefined && a !== b).map(([l, a, b]) => `${l} ${a} → ${b}`);
    if (changes.length) card.insertBefore(el("p", "creator-sheet-sub", changes.join(" · ")), card.children[2]);
    const go = el("button", "k-btn primary creator-send", `Subir a nivel ${creator.build.level}`);
    go.type = "button";
    go.disabled = !r?.complete;
    go.onclick = applyLevelUp;
    body.appendChild(go);
    if (!r?.complete) body.appendChild(el("p", "creator-hint", "Cuando no falte nada, vas a poder confirmarlo."));
    return;
  }

  const send = el("button", "k-btn primary creator-send", "Enviar al DM");
  send.type = "button";
  send.disabled = !r?.complete;
  send.onclick = submitDraft;
  body.appendChild(send);
  if (!r?.complete) body.appendChild(el("p", "creator-hint", "Cuando no falte nada, vas a poder mandarlo."));

  const discard = el("button", "creator-link danger", "Descartar este personaje");
  discard.type = "button";
  discard.onclick = discardDraft;
  body.appendChild(discard);
}

function signedNum(n) {
  return n === undefined || n === null ? "—" : n >= 0 ? `+${n}` : String(n);
}

async function submitDraft() {
  await save();
  const r = await draftApi("/api/create/submit", "POST", {});
  if (!r.ok) return showCreatorError(r.data.error ?? "No se pudo enviar.");
  creator.draft = r.data.draft;
  showCreatorError("");
  renderCreator();
  pollApproval();
}

function renderSubmitted(body) {
  body.appendChild(el("p", "creator-lead", `${creator.build.name} está en manos del DM. Esta pantalla se actualiza sola cuando lo apruebe.`));
  const edit = el("button", "k-btn", "Seguir editando");
  edit.type = "button";
  edit.onclick = async () => { await save(); };
  body.appendChild(edit);
  pollApproval();
}

function pollApproval() {
  clearTimeout(creator.pollTimer);
  creator.pollTimer = setTimeout(async () => {
    if (document.getElementById("creator").classList.contains("hidden") || creator.draft?.status !== "submitted") return;
    const r = await draftApi("/api/create/draft");
    if (!r.ok) return;
    if (r.data.seat_token || r.data.draft.status === "approved") {
      creator.draft = r.data.draft;
      if (r.data.seat_token) return finishApproved(r.data.seat_token);
      setDraftToken("");
      return closeCreator();
    }
    creator.draft = r.data.draft;
    creator.result = r.data.result;
    creator.build = structuredClone(r.data.draft.build);
    renderCreator();
    if (r.data.draft.status === "submitted") pollApproval();
  }, 4000);
}

async function discardDraft() {
  await draftApi("/api/create/discard", "POST", {});
  setDraftToken("");
  closeCreator();
}

// ── Level up ──

/** Shows the "level up" banner when the DM granted one to the character this phone plays. */
async function refreshLevelUp() {
  const banner = document.getElementById("levelup-banner");
  if (!banner || !getSeatToken()) return banner?.classList.add("hidden");
  const r = await fetch(`${API_URL}/api/levelup`, { headers: { "X-Seat-Token": getSeatToken() } }).then((x) => x.json()).catch(() => null);
  const d = r?.draft;
  banner.classList.toggle("hidden", !d);
  if (d) banner.querySelector("span").textContent = `¡${d.pc_name} puede subir a nivel ${d.build.level}!`;
}

async function openLevelUp() {
  creator.mode = "levelup";
  creator.rules ??= await fetch(`${API_URL}/api/create/rules`).then((r) => r.json()).catch(() => null);
  const r = await draftApi("/api/levelup");
  if (!r.ok || !r.data.draft) {
    creator.mode = "create";
    return refreshLevelUp();
  }
  creator.levelupIds = new Set(r.data.result.choices.filter((c) => !c.done).map((c) => c.id));
  creator.levelupFrom = { level: r.data.draft.build.level - 1, maxHp: selectedPc?.max_hp, proficiencyBonus: Math.ceil((r.data.draft.build.level - 1) / 4) + 1 };
  creator.expanded = new Set();
  creator.step = 0;
  showDraft(r.data);
}

async function applyLevelUp() {
  await save();
  const r = await draftApi("/api/levelup/apply", "POST", {});
  if (!r.ok) return showCreatorError(r.data.error ?? "No se pudo subir de nivel.");
  document.getElementById("creator").classList.add("hidden");
  creator.mode = "create";
  showResult(`¡Nivel ${r.data.level}! Ganaste ${r.data.gained} PG.`);
  document.getElementById("levelup-banner").classList.add("hidden");
  refreshCombatState();
}

// ── Live numbers ──

function renderPreview() {
  const s = creator.result?.preview ?? {};
  const strip = document.getElementById("creator-preview");
  const parts = [];
  if (s.maxHp) parts.push(`PG ${s.maxHp}`);
  if (s.ac) parts.push(`CA ${s.ac}`);
  if (s.speed) parts.push(`Vel ${s.speed}`);
  const abil = s.abilities && creator.build.abilities ? ABILITY_KEYS.map((k) => `${k.toUpperCase()} ${s.abilities[k]}`).join(" ") : "";
  strip.textContent = [parts.join(" · "), abil].filter(Boolean).join("  —  ");
}

// ── Wiring ──

document.getElementById("creator-back").onclick = () => { creator.step = Math.max(0, creator.step - 1); renderCreator(); scrollCreatorTop(); };
document.getElementById("creator-next").onclick = () => { creator.step = Math.min(visibleSteps().length - 1, creator.step + 1); renderCreator(); scrollCreatorTop(); };
document.getElementById("creator-close").onclick = closeCreator;
document.getElementById("lobby-create").onclick = openCreator;
document.getElementById("lobby-draft").onclick = openCreator;
document.getElementById("levelup-open").onclick = openLevelUp;
refreshDraftHint();
refreshLevelUp();
