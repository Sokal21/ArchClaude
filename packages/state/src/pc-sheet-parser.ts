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
  };
}
