/**
 * The character builder: choices in, a validated sheet out.
 *
 * `resolveBuild` replays the whole build every time — fixed grants first
 * (race, subrace, background, class), then every choice in a stable order —
 * and reports which choices are still pending, what is wrong, and (when
 * nothing is pending or wrong) the finished sheet. It is pure: the wizard can
 * call it after every tap.
 *
 * Every pick lives in `build.choices[choiceId]`, including race, subrace,
 * class, subclass and background, so a UI only needs to render PendingChoice
 * lists generically.
 */

import type {
  Ability, Build, BuildIssue, BuildResult, CharClass, Content, Feature, Grant, Item, Option, OptionSet,
  PendingChoice, Sheet, SheetWeapon, Spell, Subclass,
} from "./types.js";
import { ABILITIES } from "./types.js";

export const STANDARD_ARRAY = [15, 14, 13, 12, 10, 8];
export const POINT_BUY_BUDGET = 27;
export const POINT_BUY_COST: Record<number, number> = { 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 };

export const ABILITY_NAMES: Record<Ability, string> = {
  str: "Fuerza", dex: "Destreza", con: "Constitución", int: "Inteligencia", wis: "Sabiduría", cha: "Carisma",
};

const mod = (score: number) => Math.floor((score - 10) / 2);

/** Fixed fields that are picked like any other choice. */
type FieldChoice = "race" | "subrace" | "class" | "subclass" | "background";

export function pickedField(build: Build, key: FieldChoice): string | undefined {
  return build[key] ?? build.choices[key]?.[0];
}

interface State {
  abilityBonus: Record<Ability, number>;
  proficiencies: Set<string>;
  expertise: Set<string>;
  languages: Set<string>;
  items: Map<string, number>;
  features: { name: string; source: string; desc: string }[];
  featureIds: Set<string>;
  spellsGranted: Set<string>;
  resistances: Set<string>;
  notes: string[];
}

export function resolveBuild(build: Build, content: Content): BuildResult {
  const pending: PendingChoice[] = [];
  const all: PendingChoice[] = [];
  const issues: BuildIssue[] = [];
  const st: State = {
    abilityBonus: { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 },
    proficiencies: new Set(),
    expertise: new Set(),
    languages: new Set(),
    items: new Map(),
    features: [],
    featureIds: new Set(),
    spellsGranted: new Set(),
    resistances: new Set(),
    notes: [],
  };

  const level = Number.isInteger(build.level) ? build.level : NaN;
  if (!(level >= 1 && level <= 20)) issues.push({ field: "level", message: "El nivel tiene que ser un número entre 1 y 20." });
  const lvl = Math.min(20, Math.max(1, level || 1));
  if (!build.name?.trim()) issues.push({ field: "name", message: "Falta el nombre del personaje." });

  // ── Base scores ──
  const base = checkAbilities(build, issues);

  // ── Helpers ──
  const describeFeature = (id: string): { name: string; desc: string } | undefined => {
    const f = content.features.get(id);
    if (f) return { name: f.name, desc: f.desc };
    for (const r of content.races) {
      for (const t of [...r.traits, ...r.subraces.flatMap((s) => s.traits)]) {
        if (t.id === id) return { name: t.name, desc: t.desc };
        for (const c of t.choices) for (const o of c.options) if (o.id === id) return { name: o.label, desc: t.desc };
      }
    }
    return undefined;
  };

  const apply = (grants: Grant[], source: string) => {
    for (const g of grants) {
      switch (g.kind) {
        case "proficiency": st.proficiencies.add(g.id); break;
        case "language": st.languages.add(g.id); break;
        case "item": st.items.set(g.id, (st.items.get(g.id) ?? 0) + g.qty); break;
        case "ability": st.abilityBonus[g.ability] += g.bonus; break;
        case "spell": st.spellsGranted.add(g.id); break;
        case "expertise": st.expertise.add(g.id); break;
        case "resistance": st.resistances.add(g.damageType); break;
        case "note": st.notes.push(`${source}: ${g.text}`); break;
        case "feature": {
          if (st.featureIds.has(g.id)) break;
          st.featureIds.add(g.id);
          const f = describeFeature(g.id);
          if (f) st.features.push({ name: f.name, source, desc: f.desc });
          const feat = content.features.get(g.id);
          if (feat?.grants) apply(feat.grants, source);
          // A chosen feature can bring its own choices (circle of the land → terrain…).
          if (feat) for (const [k, s] of feat.choices.entries()) choose(`feature:${feat.id}/${k}`, "level", s, source);
          break;
        }
      }
    }
  };

  /** Something the character already has from elsewhere can't be picked again. */
  const alreadyHas = (o: Option) =>
    o.grants.length > 0 &&
    o.grants.every((g) => (g.kind === "proficiency" && st.proficiencies.has(g.id)) || (g.kind === "language" && st.languages.has(g.id)));

  const optionsFor = (set: OptionSet): Option[] => {
    if (set.filter === "proficient-skill-or-tool") return set.options.filter((o) => st.proficiencies.has(o.id) && !st.expertise.has(o.id));
    return set.options.filter((o) => !alreadyHas(o));
  };

  /** Resolves one OptionSet: validates the picks, applies them, and recurses into nested choices. */
  function choose(id: string, group: PendingChoice["group"], set: OptionSet, source: string): void {
    const options = optionsFor(set);
    const raw = build.choices[id] ?? [];
    const picked = [...new Set(raw)];
    const valid = picked.filter((p) => options.some((o) => o.id === p));
    for (const p of picked) {
      if (!valid.includes(p)) {
        const known = set.options.find((o) => o.id === p);
        issues.push({ field: id, message: known ? `«${known.label}» ya no se puede elegir acá (ya lo tenés por otro lado).` : `Opción inválida: ${p}` });
      }
    }
    if (valid.length > set.choose) issues.push({ field: id, message: `${set.label}: elegí solo ${set.choose}.` });
    if (options.length === 0) return; // nothing left to pick (e.g. every skill already known)
    const need = Math.min(set.choose, options.length);
    const done = valid.length === need && valid.length === picked.length && raw.length === picked.length;
    const entry: PendingChoice = {
      id,
      group,
      label: set.label,
      choose: need,
      options: options.map((o) => ({ id: o.id, label: o.label, detail: o.detail ?? optionDetail(o) })),
      picked: valid,
      done,
    };
    all.push(entry);
    if (!done) pending.push(entry);
    for (const p of valid.slice(0, set.choose)) {
      const o = options.find((x) => x.id === p)!;
      apply(o.grants, source);
      o.then?.forEach((t, k) => choose(`${id}/${o.id}/${k}`, group, t, source));
    }
  }

  /** What a picked feature (fighting style, invocation…) does. */
  function optionDetail(o: Option): string | undefined {
    const resistance = o.grants.find((g) => g.kind === "resistance");
    if (resistance && resistance.kind === "resistance") {
      // Draconic ancestry: what matters is the damage type of the breath and the resistance.
      return `Aliento y resistencia: ${DAMAGE_ES[resistance.damageType] ?? resistance.damageType}`;
    }
    for (const g of o.grants) {
      if (g.kind === "feature") {
        const desc = describeFeature(g.id)?.desc;
        if (desc) return short(desc);
      }
      if (g.kind === "spell") {
        const sp = content.spells.find((x) => x.id === g.id);
        if (sp) return `${sp.school} — ${short(sp.desc, 160)}`;
      }
    }
    return undefined;
  }

  /** A field picked from a list (race, class…), reported like any other choice. */
  function pickOne<T extends { id: string; name: string }>(
    key: FieldChoice, group: PendingChoice["group"], label: string, list: T[], detail: (x: T) => string,
  ): T | undefined {
    const value = pickedField(build, key);
    const found = list.find((x) => x.id === value);
    if (value && !found) issues.push({ field: key, message: `Opción inválida: ${value}` });
    const entry: PendingChoice = {
      id: key, group, label, choose: 1,
      options: list.map((x) => ({ id: x.id, label: x.name, detail: detail(x) })),
      picked: found ? [found.id] : [],
      done: Boolean(found),
    };
    all.push(entry);
    if (!found) pending.push(entry);
    return found;
  }

  const bonuses = (grants: Grant[]) =>
    grants.flatMap((g) => (g.kind === "ability" ? [`${g.ability.toUpperCase()} +${g.bonus}`] : [])).join(", ");

  // ── Race, class, background ──
  const race = pickOne("race", "race", "Raza", content.races, (r) =>
    [`Velocidad ${r.speed} ft`, bonuses(r.grants) || "bonus a elección", r.traits.map((t) => t.name).join(", ")].filter(Boolean).join(" · "));
  const subrace = race?.subraces.length
    ? pickOne("subrace", "race", "Subraza", race.subraces, (s) => [bonuses(s.grants), s.traits.map((t) => t.name).join(", ")].filter(Boolean).join(" · "))
    : undefined;
  const cls = pickOne("class", "class", "Clase", content.classes, (c) =>
    [`Dado de golpe d${c.hitDie}`, `salvaciones ${c.saves.map((a) => a.toUpperCase()).join(" y ")}`, c.spellcasting ? `lanza conjuros (${c.spellcasting.ability.toUpperCase()})` : ""].filter(Boolean).join(" · "));
  const background = pickOne("background", "background", "Trasfondo", content.backgrounds, (b) =>
    [b.grants.map((g) => (g.kind === "proficiency" ? content.proficiencies.get(g.id)?.name ?? g.id : "")).filter(Boolean).join(", "), b.feature.name].filter(Boolean).join(" · "));
  const subclassOptions = cls ? content.subclasses.filter((s) => s.classId === cls.id) : [];
  const subclass = cls && lvl >= cls.subclassLevel
    ? pickOne("subclass", "class", cls.subclassLabel, subclassOptions, (s) => short(s.desc) + (s.source !== "SRD 5.1" ? ` (${s.source})` : ""))
    : undefined;
  if (cls && lvl < cls.subclassLevel && pickedField(build, "subclass")) {
    issues.push({ field: "subclass", message: `${cls.name} elige ${cls.subclassLabel.toLowerCase()} recién en el nivel ${cls.subclassLevel}.` });
  }

  // Fixed grants first, so choices can exclude what is already known.
  if (race) {
    apply(race.grants, race.name);
    for (const t of race.traits) { apply(t.grants, race.name); st.features.push({ name: t.name, source: race.name, desc: t.desc }); st.featureIds.add(t.id); }
  }
  if (subrace) {
    apply(subrace.grants, subrace.name);
    for (const t of subrace.traits) { apply(t.grants, subrace.name); st.features.push({ name: t.name, source: subrace.name, desc: t.desc }); st.featureIds.add(t.id); }
  }
  if (background) {
    apply(background.grants, background.name);
    st.features.push({ name: background.feature.name, source: background.name, desc: background.feature.desc });
  }
  if (cls) apply(cls.grants, cls.name);

  // Then every choice.
  if (race) {
    race.choices.forEach((s, k) => choose(`race/${k}`, "race", s, race.name));
    for (const t of race.traits) t.choices.forEach((s, k) => choose(`trait:${t.id}/${k}`, "race", s, race.name));
  }
  if (subrace) {
    subrace.choices.forEach((s, k) => choose(`subrace/${k}`, "race", s, subrace.name));
    for (const t of subrace.traits) t.choices.forEach((s, k) => choose(`trait:${t.id}/${k}`, "race", s, subrace.name));
  }
  if (background) background.choices.forEach((s, k) => choose(`background/${k}`, "background", s, background.name));
  if (cls) cls.choices.forEach((s, k) => choose(`class/${k}`, "class", s, cls.name));

  // ── Levels: features, their choices, ability score improvements ──
  if (cls) {
    for (const cl of cls.levels.filter((l) => l.level <= lvl)) {
      for (const f of cl.features) addFeature(f, cls.name);
      if (subclass) for (const f of subclass.features.filter((x) => x.level === cl.level)) addFeature(f, subclass.name);
      if (cl.asi) choose(`asi:${cl.level}`, "level", asiSet(cl.level, content), `Nivel ${cl.level}`);
    }
    if (cls.id === "warlock" && lvl >= 2) {
      const known = Number(cls.levels[lvl - 1]?.classSpecific.invocations_known ?? 0);
      const invocations = [...content.features.values()].filter((f) => f.id.startsWith("eldritch-invocation-") && f.id !== "eldritch-invocations");
      const available = invocations.filter((f) => meets(f, lvl, st, build));
      if (known) choose("warlock:invocations", "level", {
        label: `Invocaciones sobrenaturales: elegí ${known}`,
        choose: known,
        options: available.map((f) => ({ id: f.id, label: f.name, grants: [{ kind: "feature", id: f.id }] })),
      }, cls.name);
    }
  }

  function addFeature(f: Feature, source: string) {
    // Choice-only umbrella features (Fighting Style, Expertise…) still show on the sheet.
    if (!st.featureIds.has(f.id)) {
      st.featureIds.add(f.id);
      st.features.push({ name: f.name, source, desc: f.desc });
      if (f.grants) apply(f.grants, source);
    }
    f.choices.forEach((s, k) => choose(`feature:${f.id}/${k}`, "level", s, source));
  }

  // ── Ability scores ──
  const abilities = {} as Record<Ability, number>;
  for (const a of ABILITIES) abilities[a] = (base?.[a] ?? 10) + st.abilityBonus[a];
  if (base) for (const a of ABILITIES) if (abilities[a] > 20) issues.push({ field: "abilities", message: `${ABILITY_NAMES[a]} no puede pasar de 20 (queda en ${abilities[a]}).` });
  const mods = {} as Record<Ability, number>;
  for (const a of ABILITIES) mods[a] = mod(abilities[a]);

  // Feats picked at an ASI must meet their prerequisites.
  for (const [id, picks] of Object.entries(build.choices)) {
    if (!id.startsWith("asi:")) continue;
    const feat = content.feats.find((f) => picks[0] === `feat:${f.id}`);
    for (const p of feat?.prerequisites ?? []) {
      if ((base?.[p.ability] ?? 0) + st.abilityBonus[p.ability] < p.minimum) {
        issues.push({ field: id, message: `${feat!.name} requiere ${ABILITY_NAMES[p.ability]} ${p.minimum} o más.` });
      }
    }
  }

  const profBonus = cls?.levels[lvl - 1]?.profBonus ?? Math.ceil(lvl / 4) + 1;

  // ── Spells ──
  const spellPicks = cls ? chooseSpells(cls, subclass, lvl, mods, content, st, choose, build) : undefined;

  // ── Equipment ──
  if (cls) {
    apply(cls.equipment, cls.name);
    cls.equipmentChoices.forEach((s, k) => choose(`equipment:class/${k}`, "equipment", s, cls.name));
  }
  if (background) {
    apply(background.equipment, background.name);
    background.equipmentChoices.forEach((s, k) => choose(`equipment:background/${k}`, "equipment", s, background.name));
  }

  // ── Numbers ──
  const hitDie = cls?.hitDie ?? 8;
  const hp = computeHp(build, lvl, hitDie, mods.con, st, issues);
  const equipment = expandItems(st.items, content);
  const ac = computeAc(cls, lvl, mods, st, content);
  // Jack of All Trades: half proficiency (rounded down) on checks you aren't proficient in.
  const jack = st.featureIds.has("jack-of-all-trades") ? Math.floor(profBonus / 2) : 0;
  const skills = [...content.skills.entries()].map(([id, s]) => {
    const prof = st.proficiencies.has(`skill-${id}`);
    const exp = st.expertise.has(`skill-${id}`);
    const level: 0 | 1 | 2 = exp && prof ? 2 : prof ? 1 : 0;
    return { id, name: s.name, ability: s.ability, bonus: mods[s.ability] + (level ? level * profBonus : jack), proficient: level };
  });
  const saveProficiencies = ABILITIES.filter((a) => cls?.saves.includes(a) || st.proficiencies.has(`saving-throw-${a}`));
  const saves = {} as Record<Ability, number>;
  for (const a of ABILITIES) saves[a] = mods[a] + (saveProficiencies.includes(a) ? profBonus : 0);

  const profNames = { armor: [] as string[], weapons: [] as string[], tools: [] as string[] };
  for (const id of st.proficiencies) {
    const p = content.proficiencies.get(id);
    if (!p) continue;
    const name = st.expertise.has(id) ? `${p.name} (pericia)` : p.name;
    if (p.type === "Armor") profNames.armor.push(name);
    else if (p.type === "Weapons") profNames.weapons.push(name);
    else if (!["Skills", "Saving Throws"].includes(p.type)) profNames.tools.push(name);
  }

  let speed = subrace?.speed ?? race?.speed ?? 30;
  if (cls?.id === "monk") speed += Number(String(cls.levels[lvl - 1]?.classSpecific.unarmored_movement ?? 0).replace(/\D/g, "") || 0);
  if (cls?.id === "barbarian" && lvl >= 5) speed += 10;

  const weapons = computeWeapons(equipment, content, st, mods, profBonus);
  const perception = skills.find((s) => s.id === "perception")?.bonus ?? mods.wis;

  const sheet: Sheet = {
    name: build.name?.trim() ?? "",
    player: build.player,
    race: race?.name ?? "",
    subrace: subrace?.name,
    class: cls?.name ?? "",
    subclass: subclass?.name,
    level: lvl,
    background: background?.name ?? "",
    alignment: build.alignment,
    abilities,
    modifiers: mods,
    proficiencyBonus: profBonus,
    maxHp: hp,
    hitDie: `d${hitDie}`,
    ac: ac.value,
    acSource: ac.source,
    initiative: mods.dex + jack,
    speed,
    size: race?.size ?? "Medium",
    darkvision: st.featureIds.has("darkvision") ? 60 : undefined,
    saves,
    saveProficiencies,
    skills,
    passivePerception: 10 + perception,
    proficiencies: profNames,
    languages: [...st.languages].map((l) => content.languages.get(l) ?? l),
    resistances: [...st.resistances],
    features: [...st.features, ...st.notes.map((n) => ({ name: n.split(": ")[0], source: "Elección", desc: n.split(": ").slice(1).join(": ") }))],
    equipment,
    weapons,
    spellcasting: spellPicks
      ? {
          ability: spellPicks.ability,
          saveDc: 8 + profBonus + mods[spellPicks.ability],
          attackBonus: profBonus + mods[spellPicks.ability],
          slots: spellPicks.slots,
          cantrips: spellPicks.cantrips,
          spells: spellPicks.spells,
          preparedMax: spellPicks.preparedMax,
          alwaysPrepared: spellPicks.alwaysPrepared,
        }
      : st.spellsGranted.size
        ? {
            ability: "cha",
            saveDc: 8 + profBonus + mods.cha,
            attackBonus: profBonus + mods.cha,
            slots: {},
            cantrips: [...st.spellsGranted].map((s) => spellName(s, content)),
            spells: [],
            alwaysPrepared: [],
          }
        : undefined,
    personality: build.personality,
  };

  const complete = pending.length === 0 && issues.length === 0 && base !== undefined;
  return { choices: all, pending, issues, sheet: complete ? sheet : undefined, preview: sheet };
}

const DAMAGE_ES: Record<string, string> = {
  acid: "ácido", cold: "frío", fire: "fuego", lightning: "relámpago", poison: "veneno", thunder: "trueno",
  necrotic: "necrótico", radiant: "radiante", psychic: "psíquico", force: "fuerza",
};

const short = (s: string, max = 180) => {
  const p = s.split("\n").find((l) => l.trim()) ?? "";
  return p.length > max ? `${p.slice(0, max - 1).trimEnd()}…` : p;
};

/**
 * Drops picks the build no longer involves (a different class's skills) or
 * that became invalid, so the wizard can let players change their mind freely.
 */
export function cleanBuild(build: Build, content: Content): Build {
  const r = resolveBuild(build, content);
  const choices: Record<string, string[]> = {};
  for (const c of r.choices) if (c.picked.length) choices[c.id] = c.picked;
  const { race: _r, subrace: _s, class: _c, subclass: _sc, background: _b, ...rest } = build;
  return { ...rest, choices };
}

// ── Pieces ──

function checkAbilities(build: Build, issues: BuildIssue[]): Record<Ability, number> | undefined {
  const a = build.abilities;
  if (!a) {
    issues.push({ field: "abilities", message: "Faltan las características (array estándar, compra de puntos o tirada)." });
    return undefined;
  }
  const values = ABILITIES.map((k) => a.scores?.[k]);
  if (values.some((v) => !Number.isInteger(v))) {
    issues.push({ field: "abilities", message: "Cada característica necesita un número." });
    return undefined;
  }
  const nums = values as number[];
  if (a.method === "standard-array") {
    const sorted = [...nums].sort((x, y) => y - x).join(",");
    if (sorted !== STANDARD_ARRAY.join(",")) issues.push({ field: "abilities", message: `Con el array estándar se usan exactamente ${STANDARD_ARRAY.join(", ")}, una vez cada uno.` });
  } else if (a.method === "point-buy") {
    if (nums.some((v) => v < 8 || v > 15)) issues.push({ field: "abilities", message: "Con compra de puntos cada característica va de 8 a 15 (antes de los bonus raciales)." });
    else {
      const cost = nums.reduce((s, v) => s + POINT_BUY_COST[v], 0);
      if (cost > POINT_BUY_BUDGET) issues.push({ field: "abilities", message: `Gastaste ${cost} puntos; el máximo es ${POINT_BUY_BUDGET}.` });
    }
  } else if (a.method === "rolled") {
    if (nums.some((v) => v < 3 || v > 18)) issues.push({ field: "abilities", message: "Una tirada de 4d6 (descartando el menor) da entre 3 y 18." });
  } else {
    issues.push({ field: "abilities", message: "Método de características desconocido." });
  }
  return a.scores;
}

/** An Ability Score Improvement: +2 to one, +1 to two, or a feat. */
function asiSet(level: number, content: Content): OptionSet {
  const abilityOptions = (bonus: number) =>
    ABILITIES.map((a) => ({ id: a, label: `${ABILITY_NAMES[a]} +${bonus}`, grants: [{ kind: "ability", ability: a, bonus } as Grant] }));
  return {
    label: `Nivel ${level}: mejora de característica o dote`,
    choose: 1,
    options: [
      { id: "plus2", label: "+2 a una característica", grants: [], then: [{ label: "¿Cuál sube +2?", choose: 1, options: abilityOptions(2) }] },
      { id: "plus1x2", label: "+1 a dos características", grants: [], then: [{ label: "¿Cuáles suben +1?", choose: 2, options: abilityOptions(1) }] },
      ...content.feats.map((f) => ({
        id: `feat:${f.id}`,
        label: `Dote: ${f.name}`,
        grants: [{ kind: "note", text: `${f.name} — ${f.desc.split("\n")[0]}` } as Grant, ...f.grants],
        then: f.choices.length ? f.choices : undefined,
      })),
    ],
  };
}

function meets(f: Feature, level: number, st: State, build: Build): boolean {
  const r = f.requires;
  if (!r) return true;
  if (r.level && level < r.level) return false;
  if (r.spell && !Object.values(build.choices).some((picks) => picks.includes(r.spell!)) && !st.spellsGranted.has(r.spell)) return false;
  if (r.feature && !st.featureIds.has(r.feature) && !Object.values(build.choices).some((picks) => picks.includes(r.feature!))) return false;
  return true;
}

function spellName(id: string, content: Content): string {
  return content.spells.find((s) => s.id === id)?.name ?? id;
}

type Chooser = (id: string, group: PendingChoice["group"], set: OptionSet, source: string) => void;

function chooseSpells(
  cls: CharClass, subclass: Subclass | undefined, level: number, mods: Record<Ability, number>,
  content: Content, st: State, choose: Chooser, build: Build,
) {
  const sc = cls.spellcasting;
  if (!sc || level < sc.startLevel) return undefined;
  const row = cls.levels[level - 1]?.spellcasting;
  if (!row) return undefined;

  const slots: Record<string, number> = {};
  row.slots.forEach((n, i) => { if (n > 0) slots[String(i + 1)] = n; });
  const maxLevel = Math.max(0, ...row.slots.map((n, i) => (n > 0 ? i + 1 : 0)));
  const classSpells = content.spells.filter((s) => s.classes.includes(cls.id));
  const asOptions = (list: Spell[]): Option[] =>
    list.map((s) => ({
      id: s.id,
      label: s.level ? `${s.name} (nv ${s.level})` : s.name,
      detail: [s.school, s.ritual ? "ritual" : "", s.concentration ? "concentración" : ""].filter(Boolean).join(" · ") + ` — ${s.desc.split("\n")[0].slice(0, 160)}${s.desc.length > 160 ? "…" : ""}`,
      grants: [],
    }));
  const pickedFor = (id: string) => (build.choices[id] ?? []).filter((x) => content.spells.some((s) => s.id === x));

  const cantrips: string[] = [];
  const spells: string[] = [];

  if (row.cantrips > 0) {
    choose("spells:cantrips", "spells", { label: `Trucos: elegí ${row.cantrips}`, choose: row.cantrips, options: asOptions(classSpells.filter((s) => s.level === 0 && !st.spellsGranted.has(s.id))) }, cls.name);
    cantrips.push(...pickedFor("spells:cantrips"));
  }

  // Bard: Magical Secrets (any class), counted inside Spells Known.
  let secrets = 0;
  if (cls.id === "bard") {
    const cs = cls.levels[level - 1].classSpecific;
    for (const cap of [5, 7, 9]) {
      const n = Number(cs[`magical_secrets_max_${cap}`] ?? 0);
      if (!n) continue;
      secrets += n;
      const any = content.spells.filter((s) => s.level >= 1 && s.level <= Math.min(cap, maxLevel));
      choose(`spells:secrets${cap}`, "spells", { label: `Secretos mágicos (hasta nivel ${cap}): elegí ${n} de cualquier clase`, choose: n, options: asOptions(any) }, cls.name);
      spells.push(...pickedFor(`spells:secrets${cap}`));
    }
    if (subclass?.id === "lore" && level >= 6) {
      const any = content.spells.filter((s) => s.level <= maxLevel);
      choose("spells:lore-secrets", "spells", { label: "Secretos mágicos adicionales: elegí 2 de cualquier clase", choose: 2, options: asOptions(any) }, subclass.name);
      spells.push(...pickedFor("spells:lore-secrets"));
    }
  }

  const leveled = classSpells.filter((s) => s.level >= 1 && s.level <= maxLevel && !spells.includes(s.id));
  let preparedMax: number | undefined;
  if (sc.kind === "known" && row.known) {
    const n = row.known - secrets;
    choose("spells:known", "spells", { label: `Conjuros conocidos: elegí ${n}`, choose: n, options: asOptions(leveled) }, cls.name);
    spells.push(...pickedFor("spells:known"));
  } else if (sc.kind === "spellbook") {
    const n = 6 + 2 * (level - 1);
    choose("spells:spellbook", "spells", { label: `Libro de conjuros: elegí ${n}`, choose: n, options: asOptions(leveled) }, cls.name);
    const book = pickedFor("spells:spellbook");
    spells.push(...book);
    preparedMax = Math.max(1, mods[sc.ability] + level);
  } else if (sc.kind === "prepared") {
    preparedMax = Math.max(1, mods[sc.ability] + Math.floor(level / sc.preparedLevelDivisor));
    choose("spells:prepared", "spells", { label: `Conjuros preparados hoy: elegí ${preparedMax}`, choose: preparedMax, options: asOptions(leveled) }, cls.name);
    spells.push(...pickedFor("spells:prepared"));
  }
  if (sc.kind === "spellbook") {
    const book = pickedFor("spells:spellbook");
    choose("spells:prepared", "spells", {
      label: `Conjuros preparados hoy (de tu libro): elegí ${preparedMax}`,
      choose: Math.min(preparedMax!, book.length || preparedMax!),
      options: asOptions(content.spells.filter((s) => book.includes(s.id))),
    }, cls.name);
  }

  // Warlock: Mystic Arcanum.
  if (cls.id === "warlock") {
    const cs = cls.levels[level - 1].classSpecific;
    for (const spellLevel of [6, 7, 8, 9]) {
      if (!Number(cs[`mystic_arcanum_level_${spellLevel}`] ?? 0)) continue;
      choose(`spells:arcanum${spellLevel}`, "spells", { label: `Arcano místico (nivel ${spellLevel}): elegí 1`, choose: 1, options: asOptions(classSpells.filter((s) => s.level === spellLevel)) }, cls.name);
      spells.push(...pickedFor(`spells:arcanum${spellLevel}`));
    }
  }

  const alwaysPrepared = (subclass?.spells ?? [])
    .filter((s) => s.level <= level && (!s.requiresFeature || st.featureIds.has(s.requiresFeature)))
    .map((s) => s.spellId);

  for (const id of st.spellsGranted) cantrips.push(id);

  return {
    ability: sc.ability,
    slots,
    cantrips: [...new Set(cantrips)].map((s) => spellName(s, content)),
    spells: [...new Set(spells)].map((s) => spellName(s, content)),
    preparedMax,
    alwaysPrepared: [...new Set(alwaysPrepared)].map((s) => spellName(s, content)),
  };
}

function computeHp(build: Build, level: number, hitDie: number, conMod: number, st: State, issues: BuildIssue[]): number {
  let hp = hitDie + conMod;
  const rolls = build.hp?.method === "rolled" ? build.hp.rolls ?? [] : undefined;
  if (rolls && rolls.length !== level - 1) issues.push({ field: "hp", message: `Para tirar los PG hacen falta ${level - 1} tiradas de d${hitDie} (una por nivel después del 1).` });
  for (let l = 2; l <= level; l++) {
    const roll = rolls?.[l - 2];
    if (rolls && roll !== undefined && roll !== null && !(Number.isInteger(roll) && roll >= 1 && roll <= hitDie)) {
      issues.push({ field: "hp", message: `La tirada ${roll} no sale de un d${hitDie}.` });
    }
    const gained = rolls && Number.isInteger(roll) ? (roll as number) : Math.floor(hitDie / 2) + 1;
    hp += Math.max(1, gained + conMod);
  }
  if (st.featureIds.has("dwarven-toughness")) hp += level;
  if (st.featureIds.has("draconic-resilience")) hp += level;
  return Math.max(1, hp);
}

function expandItems(items: Map<string, number>, content: Content): { name: string; qty: number }[] {
  const out = new Map<string, number>();
  const add = (id: string, qty: number) => {
    const item = content.items.get(id);
    if (item?.contents?.length) {
      out.set(item.name, (out.get(item.name) ?? 0) + qty);
      for (const c of item.contents) add(c.id, c.qty * qty);
      return;
    }
    const name = item?.name ?? id;
    out.set(name, (out.get(name) ?? 0) + qty);
  };
  for (const [id, qty] of items) add(id, qty);
  return [...out.entries()].map(([name, qty]) => ({ name, qty }));
}

function hasArmorProficiency(st: State, category: string): boolean {
  if (category !== "Shield" && st.proficiencies.has("all-armor")) return true;
  const key = { Light: "light-armor", Medium: "medium-armor", Heavy: "heavy-armor", Shield: "shields" }[category];
  return key ? st.proficiencies.has(key) : false;
}

function computeAc(cls: CharClass | undefined, level: number, mods: Record<Ability, number>, st: State, content: Content): { value: number; source: string } {
  const owned = [...st.items.keys()].map((id) => content.items.get(id)).filter((i): i is Item => Boolean(i?.armor));
  const armors = owned.filter((i) => i.armor!.category !== "Shield" && hasArmorProficiency(st, i.armor!.category));
  const shield = owned.some((i) => i.armor!.category === "Shield") && hasArmorProficiency(st, "Shield");
  const defense = st.featureIds.has("fighter-fighting-style-defense") || st.featureIds.has("paladin-fighting-style-defense") || st.featureIds.has("ranger-fighting-style-defense");

  const candidates: { value: number; source: string }[] = [];
  const withShield = (value: number, source: string, allowShield = true) =>
    candidates.push(shield && allowShield ? { value: value + 2, source: `${source} + escudo` } : { value, source });

  withShield(10 + mods.dex, "Sin armadura");
  if (cls?.id === "barbarian") withShield(10 + mods.dex + mods.con, "Defensa sin armadura");
  if (cls?.id === "monk") candidates.push({ value: 10 + mods.dex + mods.wis, source: "Defensa sin armadura" });
  if (st.featureIds.has("draconic-resilience")) withShield(13 + mods.dex, "Resistencia dracónica");
  for (const a of armors) {
    const ar = a.armor!;
    const dex = ar.dex ? (ar.maxDex !== undefined ? Math.min(mods.dex, ar.maxDex) : mods.dex) : 0;
    withShield(ar.base + dex + (defense ? 1 : 0), defense ? `${a.name} + estilo Defensa` : a.name);
  }
  void level;
  return candidates.reduce((best, c) => (c.value > best.value ? c : best));
}

/** "Longswords" proficiency ↔ "Longsword" item; "Hand Crossbows" ↔ "Crossbow, hand". */
function proficientWith(item: Item, st: State, content: Content): boolean {
  const w = item.weapon!;
  if (w.category === "Simple" && st.proficiencies.has("simple-weapons")) return true;
  if (w.category === "Martial" && st.proficiencies.has("martial-weapons")) return true;
  const words = (s: string) => s.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean).map((x) => x.replace(/s$/, "")).sort().join(" ");
  const target = words(item.name);
  for (const id of st.proficiencies) {
    const p = content.proficiencies.get(id);
    if (p?.type === "Weapons" && words(p.name) === target) return true;
  }
  return false;
}

function computeWeapons(equipment: { name: string; qty: number }[], content: Content, st: State, mods: Record<Ability, number>, profBonus: number): SheetWeapon[] {
  const archery = [...st.featureIds].some((f) => f.endsWith("fighting-style-archery"));
  const out: SheetWeapon[] = [];
  for (const e of equipment) {
    const item = [...content.items.values()].find((i) => i.name === e.name && i.weapon);
    if (!item) continue;
    const w = item.weapon!;
    const finesse = w.properties.includes("finesse");
    const ranged = w.range === "Ranged";
    const ability: Ability = ranged ? "dex" : finesse && mods.dex > mods.str ? "dex" : "str";
    const prof = proficientWith(item, st, content);
    out.push({
      name: item.name,
      damage: w.damage,
      damageType: w.damageType,
      properties: w.properties,
      range: w.normalRange ? [w.normalRange, w.longRange ?? w.normalRange] : undefined,
      toHit: mods[ability] + (prof ? profBonus : 0) + (ranged && archery ? 2 : 0),
      damageBonus: mods[ability],
    });
  }
  return out;
}
