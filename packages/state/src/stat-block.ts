/**
 * Monster stat blocks → what the combat engine needs.
 *
 * Reads the Open5e SRD format (the Bestiary's cache in
 * ~/.archclaude/srd-cache/monsters.json) and campaign homebrew
 * (homebrew/monsters.json, same format). Attacks and save-based actions are
 * parsed from the action text, which is the most reliable field in Open5e
 * ("Melee Weapon Attack: +4 to hit, reach 5 ft. ... Hit: 5 (1d6 + 2) slashing damage.").
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { AbilityName, CombatantStats, MonsterAttack, MonsterSaveAction } from "@archclaude/shared";

export interface RawStatBlock {
  slug: string;
  name: string;
  armor_class: number;
  hit_points: number;
  strength: number; dexterity: number; constitution: number;
  intelligence: number; wisdom: number; charisma: number;
  strength_save?: number | null; dexterity_save?: number | null; constitution_save?: number | null;
  intelligence_save?: number | null; wisdom_save?: number | null; charisma_save?: number | null;
  damage_vulnerabilities?: string;
  damage_resistances?: string;
  damage_immunities?: string;
  condition_immunities?: string;
  actions?: { name: string; desc: string; attack_bonus?: number | null }[];
}

export interface ParsedStatBlock {
  slug: string;
  name: string;
  ac: number;
  hp: number;
  resistances: string[];
  immunities: string[];
  vulnerabilities: string[];
  stats: CombatantStats;
}

const ABILITY_FIELDS: [AbilityName, keyof RawStatBlock][] = [
  ["str", "strength"], ["dex", "dexterity"], ["con", "constitution"],
  ["int", "intelligence"], ["wis", "wisdom"], ["cha", "charisma"],
];
const ABILITY_WORDS: Record<string, AbilityName> = {
  strength: "str", dexterity: "dex", constitution: "con", intelligence: "int", wisdom: "wis", charisma: "cha",
};
const CONDITIONS = "blinded|charmed|deafened|frightened|grappled|incapacitated|paralyzed|petrified|poisoned|prone|restrained|stunned|unconscious";

/**
 * "acid, fire; bludgeoning, piercing, and slashing from nonmagical attacks"
 * → ["acid", "fire", "bludgeoning:nonmagical", "piercing:nonmagical", "slashing:nonmagical"].
 * The ":nonmagical" entries only apply to damage that isn't magical.
 */
export function parseDamageList(text: string | undefined | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const group of text.toLowerCase().split(";")) {
    const nonmagical = /nonmagical|non-magical|aren't silvered|not silvered|aren't adamantine/.test(group);
    for (const m of group.matchAll(/\b(acid|bludgeoning|cold|fire|force|lightning|necrotic|piercing|poison|psychic|radiant|slashing|thunder)\b/g)) {
      const entry = nonmagical ? `${m[1]}:nonmagical` : m[1];
      if (!out.includes(entry)) out.push(entry);
    }
  }
  return out;
}

function compactDice(expr: string): string {
  return expr.replace(/\s+/g, "");
}

/** Damage terms in a "Hit:" clause, skipping alternatives ("or 8 (1d10 + 3) ... if used with two hands"). */
function damageTerms(hit: string): { dice: string; type: string }[] {
  const out: { dice: string; type: string }[] = [];
  for (const m of hit.matchAll(/(\d+)(?:\s*\(([^)]+)\))?\s+([a-z]+)\s+damage/gi)) {
    const before = hit.slice(0, m.index).trimEnd();
    if (/\bor$/i.test(before)) continue;
    out.push({ dice: m[2] ? compactDice(m[2]) : m[1], type: m[3].toLowerCase() });
  }
  return out;
}

export function parseAttack(action: { name: string; desc: string; attack_bonus?: number | null }): MonsterAttack | null {
  const kind = action.desc.match(/^(Melee or Ranged|Melee|Ranged)\s+(?:Weapon|Spell)\s+Attack/i);
  if (!kind) return null;
  const toHit = action.desc.match(/\+\s*(\d+)\s+to hit/i);
  const hitIdx = action.desc.search(/Hit:/i);
  if (hitIdx < 0) return null;
  const hitText = action.desc.slice(hitIdx + 4);
  const firstSentence = hitText.split(/\.(?:\s|$)/)[0];
  const terms = damageTerms(firstSentence);
  const reach = action.desc.match(/reach\s+(\d+)\s*ft/i);
  const range = action.desc.match(/range\s+(\d+)\/(\d+)\s*ft/i);
  // Attacks without damage (web, grapple, curse): the whole hit effect is a rider.
  const rest = (terms.length ? hitText.slice(firstSentence.length).replace(/^\.\s*/, "") : hitText).trim();
  const k = kind[1].toLowerCase();
  return {
    name: action.name,
    to_hit: toHit ? parseInt(toHit[1], 10) : action.attack_bonus ?? 0,
    damage: terms[0]?.dice ?? "",
    damage_type: terms[0]?.type ?? "",
    ...(terms.length > 1 ? { extra_damage: terms.slice(1).map((t) => ({ dice: t.dice, type: t.type })) } : {}),
    melee: k.includes("melee"),
    ranged: k.includes("ranged"),
    ...(reach ? { reach_ft: parseInt(reach[1], 10) } : {}),
    ...(range ? { range: [parseInt(range[1], 10), parseInt(range[2], 10)] as [number, number] } : {}),
    ...(rest ? { rider: rest } : {}),
  };
}

export function parseSaveAction(action: { name: string; desc: string }): MonsterSaveAction | null {
  const save = action.desc.match(/DC\s+(\d+)\s+(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma)\s+saving throw/i);
  if (!save) return null;
  const dmg = action.desc.match(/(\d+)\s*\((\d+d\d+(?:\s*[+-]\s*\d+)?)\)\s+([a-z]+)\s+damage/i);
  const cond = action.desc.match(new RegExp(`(?:be(?:come)?|is|knocked)\\s+(${CONDITIONS})`, "i"));
  const recharge = action.name.match(/\(Recharge\s+(\d(?:\s*[-–]\s*\d)?)\)/i);
  return {
    name: action.name.replace(/\s*\(Recharge[^)]*\)/i, "").trim(),
    dc: parseInt(save[1], 10),
    ability: ABILITY_WORDS[save[2].toLowerCase()],
    ...(dmg ? { damage: compactDice(dmg[2]), damage_type: dmg[3].toLowerCase() } : {}),
    half_on_save: /half as much/i.test(action.desc),
    ...(recharge ? { recharge: recharge[1].replace(/\s/g, "") } : {}),
    ...(cond ? { condition: cond[1].toLowerCase() } : {}),
  };
}

export function parseStatBlock(raw: RawStatBlock): ParsedStatBlock {
  const abilities = {} as Record<AbilityName, number>;
  const saves = {} as Record<AbilityName, number>;
  for (const [ab, field] of ABILITY_FIELDS) {
    const score = Number(raw[field] ?? 10);
    abilities[ab] = score;
    const explicit = raw[`${String(field)}_save` as keyof RawStatBlock];
    saves[ab] = typeof explicit === "number" ? explicit : Math.floor((score - 10) / 2);
  }
  const attacks: MonsterAttack[] = [];
  const saveActions: MonsterSaveAction[] = [];
  let multiattack: string | undefined;
  for (const a of raw.actions ?? []) {
    if (/^multiattack$/i.test(a.name)) {
      multiattack = a.desc;
      continue;
    }
    const atk = parseAttack(a);
    if (atk) attacks.push(atk);
    else {
      const sa = parseSaveAction(a);
      if (sa) saveActions.push(sa);
    }
  }
  return {
    slug: raw.slug,
    name: raw.name,
    ac: raw.armor_class,
    hp: raw.hit_points,
    resistances: parseDamageList(raw.damage_resistances),
    immunities: parseDamageList(raw.damage_immunities),
    vulnerabilities: parseDamageList(raw.damage_vulnerabilities),
    stats: {
      source: raw.slug,
      abilities,
      saves,
      attacks,
      save_actions: saveActions,
      ...(multiattack ? { multiattack } : {}),
      condition_immunities: (raw.condition_immunities ?? "").toLowerCase().split(/[,;]/).map((c) => c.trim()).filter(Boolean),
    },
  };
}

/** Where the Bestiary MCP caches the SRD (override with ARCHCLAUDE_SRD_CACHE). */
export function srdCacheDir(): string {
  return process.env.ARCHCLAUDE_SRD_CACHE ?? join(homedir(), ".archclaude", "srd-cache");
}

/**
 * Finds a monster by template key: "srd:goblin", "goblin" or
 * "homebrew:spectral-guardian" (campaign homebrew/monsters.json first).
 */
export function loadMonsterTemplate(key: string, campaignDir?: string): ParsedStatBlock | null {
  const k = key.trim().toLowerCase();
  const slug = k.replace(/^srd:/, "");
  const sources: string[] = [];
  if (campaignDir) sources.push(join(campaignDir, "homebrew", "monsters.json"));
  sources.push(join(srdCacheDir(), "monsters.json"));
  for (const file of sources) {
    if (!existsSync(file)) continue;
    let list: RawStatBlock[];
    try {
      list = JSON.parse(readFileSync(file, "utf-8")) as RawStatBlock[];
    } catch {
      continue;
    }
    const found = list.find((m) => {
      const s = m.slug.toLowerCase();
      return s === k || s === slug || s === `homebrew:${slug}` || m.name.toLowerCase() === slug;
    });
    if (found) return parseStatBlock(found);
  }
  return null;
}
