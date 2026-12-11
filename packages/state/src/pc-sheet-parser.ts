/**
 * Parses the mechanical parts of a character dossier (characters/*.md).
 *
 * Accepts structured frontmatter first and falls back to the human-friendly
 * markdown the starter campaign uses (an "Ability Scores" table and a
 * "**Skills:**" bullet), so DMs can write sheets either way.
 */

import type { AbilityName, Saves, Senses } from "@archclaude/shared";
import { SKILL_ABILITIES } from "./rules-calculator.js";

const ABILITIES: AbilityName[] = ["str", "dex", "con", "int", "wis", "cha"];

const ABILITY_ALIASES: Record<string, AbilityName> = {
  str: "str", strength: "str",
  dex: "dex", dexterity: "dex",
  con: "con", constitution: "con",
  int: "int", intelligence: "int",
  wis: "wis", wisdom: "wis",
  cha: "cha", charisma: "cha",
};

export interface ParsedSheet {
  abilities?: Partial<Record<AbilityName, number>>;
  proficiency_bonus: number;
  saves?: Saves;
  save_proficiencies: AbilityName[];
  skills: { skill: string; ability: AbilityName; proficient: 1 | 2 }[];
  resistances?: string[];
  immunities?: string[];
  senses?: Senses;
  spell_slots_max?: Record<string, number>;
  weapons: ParsedWeapon[];
}

export interface ParsedWeapon {
  name: string;
  damage_dice: string;
  damage_bonus: number;
  damage_type: string;
  properties: string[];
  range_normal?: number;
  range_long?: number;
  /** Magic bonus from the name ("+1 Longsword"). */
  magic_bonus: number;
  /** Explicit to-hit from frontmatter; otherwise computed from abilities. */
  to_hit?: number;
}

// SRD weapon properties the sheets often leave out.
const FINESSE = new Set(["dagger", "dart", "rapier", "scimitar", "shortsword", "whip"]);
const RANGED = new Set(["light crossbow", "hand crossbow", "heavy crossbow", "crossbow", "shortbow", "longbow", "sling", "dart", "blowgun", "net"]);
const THROWN_RANGE: Record<string, [number, number]> = {
  dagger: [20, 60], dart: [20, 60], handaxe: [20, 60], javelin: [30, 120],
  "light hammer": [20, 60], spear: [20, 60], trident: [20, 60],
};
const THROWN = new Set(Object.keys(THROWN_RANGE));
const VERSATILE: Record<string, string> = {
  quarterstaff: "1d8", spear: "1d8", trident: "1d8", longsword: "1d10", battleaxe: "1d10", warhammer: "1d10",
};
const DAMAGE_TYPES = ["acid", "bludgeoning", "cold", "fire", "force", "lightning", "necrotic", "piercing", "poison", "psychic", "radiant", "slashing", "thunder"];
const COUNT_WORDS = /^(?:\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+/i;

function baseWeaponName(name: string): string {
  return name.toLowerCase().replace(/^\+\d+\s+/, "").replace(/\s+\+\d+$/, "").trim();
}

function singular(name: string): string {
  if (/(?:ss|us)$/i.test(name)) return name;
  if (/ves$/i.test(name)) return name.replace(/ves$/i, "fe");
  return name.replace(/s$/i, "");
}

/**
 * `- Rapier (1d8+3 piercing, finesse)` / `- 5 javelins (1d6+3 piercing, thrown 30/120)`
 * lines under "## Equipment", or a frontmatter `weapons:` list.
 */
function parseWeapons(fm: Record<string, unknown>, body: string): ParsedWeapon[] {
  const out: ParsedWeapon[] = [];
  if (Array.isArray(fm.weapons)) {
    for (const w of fm.weapons as Record<string, unknown>[]) {
      const dmg = String(w.damage ?? "").match(/^(\d+d\d+)\s*([+-]\s*\d+)?/);
      if (!w.name || !dmg) continue;
      out.push(finishWeapon(String(w.name), dmg[1], dmg[2], String(w.damage_type ?? w.type ?? ""),
        Array.isArray(w.properties) ? w.properties.map(String) : [],
        typeof w.to_hit === "number" ? w.to_hit : undefined));
    }
    return out;
  }
  const section = body.match(/^##\s+Equipment\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
  if (!section) return out;
  for (const line of section[1].split("\n")) {
    const m = line.match(/^\s*[-*]\s+(.+?)\s*\((\d+d\d+)\s*([+-]\s*\d+)?\s+([a-z]+)\s*(?:,\s*(.*))?\)/i);
    if (!m || !DAMAGE_TYPES.includes(m[4].toLowerCase())) continue;
    const name = singular(m[1].replace(COUNT_WORDS, "").trim());
    const props = (m[5] ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    out.push(finishWeapon(name, m[2], m[3], m[4], props));
  }
  return out;
}

function finishWeapon(rawName: string, dice: string, bonus: string | undefined, type: string, rawProps: string[], toHit?: number): ParsedWeapon {
  const name = rawName.charAt(0).toUpperCase() + rawName.slice(1);
  const base = baseWeaponName(name);
  const magic = name.match(/(?:^|\s)\+(\d+)(?:\s|$)/);
  const props: string[] = [];
  let range_normal: number | undefined;
  let range_long: number | undefined;
  for (const p of rawProps) {
    const r = p.match(/(range|thrown)?\s*(\d+)\s*\/\s*(\d+)/);
    if (r) {
      range_normal = parseInt(r[2], 10);
      range_long = parseInt(r[3], 10);
      if (r[1] === "thrown") props.push("thrown");
      else if (r[1] !== "range") props.push(p.replace(/\s*\d+\s*\/\s*\d+/, "").trim() || "ranged");
      continue;
    }
    const v = p.match(/^versatile\s*\(?(\d+d\d+)/);
    props.push(v ? `versatile:${v[1]}` : p);
  }
  if (FINESSE.has(base) && !props.includes("finesse")) props.push("finesse");
  if (THROWN.has(base) && !props.includes("thrown")) props.push("thrown");
  if (THROWN.has(base) && range_normal === undefined) [range_normal, range_long] = THROWN_RANGE[base];
  if (VERSATILE[base] && !props.some((p) => p.startsWith("versatile"))) props.push(`versatile:${VERSATILE[base]}`);
  if (RANGED.has(base) && !props.includes("ammunition") && !props.includes("thrown")) props.push("ranged");
  if (range_normal !== undefined && !props.includes("thrown") && !props.includes("ranged")) props.push("ranged");
  return {
    name,
    damage_dice: dice,
    damage_bonus: bonus ? parseInt(bonus.replace(/\s/g, ""), 10) : 0,
    damage_type: type.toLowerCase(),
    properties: props,
    range_normal,
    range_long,
    magic_bonus: magic ? parseInt(magic[1], 10) : 0,
    to_hit: toHit,
  };
}

/**
 * Attack bonus for a proficient weapon (5e): proficiency + STR, DEX for
 * ranged weapons, the better of the two for finesse, plus any magic bonus.
 */
export function weaponToHit(w: ParsedWeapon, abilities: Partial<Record<AbilityName, number>>, proficiency: number): number {
  if (w.to_hit !== undefined) return w.to_hit;
  const mod = (a: AbilityName) => Math.floor(((abilities[a] ?? 10) - 10) / 2);
  const ranged = w.properties.includes("ranged") || w.properties.includes("ammunition");
  const ability = w.properties.includes("finesse") ? Math.max(mod("str"), mod("dex")) : ranged ? mod("dex") : mod("str");
  return ability + proficiency + w.magic_bonus;
}

function toAbility(raw: string): AbilityName | undefined {
  return ABILITY_ALIASES[raw.trim().toLowerCase()];
}

/** `{str: 16, ...}` in frontmatter, else the markdown table under "Ability Scores". */
function parseAbilities(
  fm: Record<string, unknown>,
  body: string,
): Partial<Record<AbilityName, number>> | undefined {
  const fromFm = fm.abilities ?? fm.ability_scores;
  if (fromFm && typeof fromFm === "object") {
    const out: Partial<Record<AbilityName, number>> = {};
    for (const [k, v] of Object.entries(fromFm as Record<string, unknown>)) {
      const ab = toAbility(k);
      if (ab && typeof v === "number") out[ab] = v;
    }
    if (Object.keys(out).length > 0) return out;
  }

  // Find a markdown table whose header row is made of ability names.
  const lines = body.split("\n").map((l) => l.trim());
  for (let i = 0; i < lines.length - 2; i++) {
    if (!lines[i].startsWith("|")) continue;
    const header = splitRow(lines[i]).map(toAbility);
    if (header.length === 0 || header.some((h) => !h)) continue;
    const values = splitRow(lines[i + 2]);
    const out: Partial<Record<AbilityName, number>> = {};
    header.forEach((ab, idx) => {
      const n = parseInt(values[idx] ?? "", 10);
      if (ab && Number.isFinite(n)) out[ab] = n;
    });
    if (Object.keys(out).length > 0) return out;
  }
  return undefined;
}

function splitRow(line: string): string[] {
  return line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

/** `["INT +5", "WIS +4"]` or `{int: 5}` → Saves + the list of proficient abilities. */
function parseSaves(raw: unknown): { saves?: Saves; proficient: AbilityName[] } {
  const saves: Saves = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const m = String(entry).match(/^\s*([A-Za-z]+)\s*([+-]\s*\d+)?/);
      const ab = m && toAbility(m[1]);
      if (ab) saves[ab] = m[2] ? parseInt(m[2].replace(/\s/g, ""), 10) : 0;
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const ab = toAbility(k);
      if (ab && typeof v === "number") saves[ab] = v;
    }
  }
  const proficient = Object.keys(saves) as AbilityName[];
  return { saves: proficient.length ? saves : undefined, proficient };
}

/** `**Skills:** Acrobatics (+5), Sleight of Hand (+7*)` — a trailing `*` marks expertise. */
function parseSkills(body: string): ParsedSheet["skills"] {
  const m = body.match(/\*\*Skills:\*\*\s*(.+)/);
  if (!m) return [];
  const out: ParsedSheet["skills"] = [];
  for (const part of m[1].split(",")) {
    const sm = part.trim().match(/^([A-Za-z' ]+?)\s*(\(([^)]*)\))?$/);
    if (!sm) continue;
    const skill = sm[1].trim().toLowerCase().replace(/\s+/g, "_");
    const ability = SKILL_ABILITIES[skill];
    if (!ability) continue;
    out.push({ skill, ability, proficient: sm[3]?.includes("*") ? 2 : 1 });
  }
  return out;
}

/** `["darkvision 60 ft"]` or `{darkvision: 60}`. */
function parseSenses(raw: unknown): Senses | undefined {
  const senses: Senses = {};
  const keys = ["darkvision", "blindsight", "tremorsense", "truesight", "passive_perception"] as const;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const m = String(entry).toLowerCase().match(/([a-z_ ]+?)\s*(\d+)/);
      const key = m?.[1].trim().replace(/\s+/g, "_") as (typeof keys)[number] | undefined;
      if (m && key && keys.includes(key)) senses[key] = parseInt(m[2], 10);
    }
  } else if (raw && typeof raw === "object") {
    for (const k of keys) {
      const v = (raw as Record<string, unknown>)[k];
      if (typeof v === "number") senses[k] = v;
    }
  }
  return Object.keys(senses).length ? senses : undefined;
}

function stringList(raw: unknown): string[] | undefined {
  return Array.isArray(raw) ? raw.map((x) => String(x).toLowerCase()) : undefined;
}

export function proficiencyBonusForLevel(level: number): number {
  return 2 + Math.floor((Math.max(1, level) - 1) / 4);
}

export function parsePCSheet(fm: Record<string, unknown>, body: string): ParsedSheet {
  const level = typeof fm.level === "number" ? fm.level : 1;
  const { saves, proficient } = parseSaves(fm.saves);

  let spell_slots_max: Record<string, number> | undefined;
  if (fm.spell_slots && typeof fm.spell_slots === "object") {
    spell_slots_max = {};
    for (const [k, v] of Object.entries(fm.spell_slots as Record<string, unknown>)) {
      if (typeof v === "number") spell_slots_max[k] = v;
    }
  }

  return {
    abilities: parseAbilities(fm, body),
    proficiency_bonus:
      typeof fm.proficiency_bonus === "number" ? fm.proficiency_bonus : proficiencyBonusForLevel(level),
    saves,
    save_proficiencies: proficient.filter((a) => ABILITIES.includes(a)),
    skills: parseSkills(body),
    resistances: stringList(fm.resistances),
    immunities: stringList(fm.immunities),
    senses: parseSenses(fm.senses),
    spell_slots_max,
    weapons: parseWeapons(fm, body),
  };
}
