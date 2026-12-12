/**
 * Homebrew character options: the DM types in what their own books have
 * (subclasses, backgrounds, feats, races) in a campaign file, and the engine
 * treats it like SRD content.
 *
 *   <campaign>/homebrew/character-options.json
 *
 * {
 *   "backgrounds": [{
 *     "id": "criminal", "name": "Criminal",
 *     "skills": ["deception", "stealth"],          // skill ids, with or without "skill-"
 *     "tools": ["thieves-tools"],                   // proficiency ids (see data/srd-2014/Proficiencies.json)
 *     "tool_choices": { "choose": 1, "from": ["dice-set", "playing-card-set"] },
 *     "languages": 0,                               // how many languages of their choice
 *     "equipment": [{ "item": "crowbar" }, { "item": "Ropa oscura con capucha" }, { "item": "gp", "qty": 15 }],
 *     "feature": { "name": "Criminal Contact", "desc": "…" }
 *   }],
 *   "subclasses": [{
 *     "id": "assassin", "name": "Assassin", "class": "rogue", "desc": "…",
 *     "features": [{ "level": 3, "name": "Assassinate", "desc": "…", "proficiencies": ["disguise-kit", "poisoners-kit"] }],
 *     "spells": [{ "level": 3, "spell": "hunters-mark" }]     // always prepared (domains, oaths…)
 *   }],
 *   "feats": [{
 *     "id": "alert", "name": "Alert", "desc": "…",
 *     "prerequisites": [{ "ability": "dex", "minimum": 13 }],
 *     "ability_bonus": { "choose": 1, "from": ["str", "dex"], "bonus": 1 },   // half-feats
 *     "proficiencies": ["skill-perception"]
 *   }],
 *   "races": [{
 *     "id": "goliath", "name": "Goliath", "speed": 30, "size": "Medium",
 *     "ability_bonuses": { "str": 2, "con": 1 }, "languages": ["common", "giant"], "skills": ["athletics"],
 *     "traits": [{ "name": "Stone's Endurance", "desc": "…" }, { "name": "Darkvision", "desc": "…", "darkvision": true }],
 *     "resistances": ["cold"]
 *   }],
 *   "subraces": [{ "id": "wood-elf", "name": "Wood Elf", "race": "elf", "ability_bonuses": { "wis": 1 }, "speed": 35, "traits": [{ "name": "Mask of the Wild", "desc": "…" }] }]
 * }
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ability, Background, Content, Feat, Feature, Grant, OptionSet, Race, Subclass, Subrace, Trait } from "./types.js";
import { ABILITIES } from "./types.js";

export const HOMEBREW_FILE = join("homebrew", "character-options.json");
const SOURCE = "Homebrew";

/* eslint-disable @typescript-eslint/no-explicit-any -- user JSON, validated by hand */
type Raw = any;

const slug = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const asList = (v: unknown): Raw[] => (Array.isArray(v) ? v : []);

export interface HomebrewResult {
  content: Content;
  errors: string[];
}

export function mergeHomebrew(base: Content, raw: Raw): HomebrewResult {
  const errors: string[] = [];
  const content: Content = {
    ...base,
    races: base.races.map((r) => ({ ...r, subraces: [...r.subraces] })),
    subclasses: [...base.subclasses],
    backgrounds: [...base.backgrounds],
    feats: [...base.feats],
  };
  const where = (kind: string, i: number, e: Raw) => `${kind}[${i}]${e?.name ? ` (${e.name})` : ""}`;

  const skill = (id: string, ctx: string): Grant | undefined => {
    const full = id.startsWith("skill-") ? id : `skill-${slug(id)}`;
    if (!base.proficiencies.has(full)) { errors.push(`${ctx}: habilidad desconocida «${id}»`); return undefined; }
    return { kind: "proficiency", id: full };
  };
  const proficiency = (id: string, ctx: string): Grant | undefined => {
    if (base.proficiencies.has(id)) return { kind: "proficiency", id };
    if (base.proficiencies.has(`skill-${id}`)) return { kind: "proficiency", id: `skill-${id}` };
    errors.push(`${ctx}: competencia desconocida «${id}» (usá un id de data/srd-2014/Proficiencies.json)`);
    return undefined;
  };
  const language = (id: string, ctx: string): Grant | undefined => {
    const key = slug(id);
    if (!base.languages.has(key)) { errors.push(`${ctx}: idioma desconocido «${id}»`); return undefined; }
    return { kind: "language", id: key };
  };
  const abilityBonuses = (obj: Raw, ctx: string): Grant[] => {
    const out: Grant[] = [];
    for (const [k, v] of Object.entries(obj ?? {})) {
      if (!ABILITIES.includes(k as Ability) || typeof v !== "number") { errors.push(`${ctx}: bonus de característica inválido «${k}»`); continue; }
      out.push({ kind: "ability", ability: k as Ability, bonus: v });
    }
    return out;
  };
  const defined = <T>(xs: (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined);
  const anyLanguage = (n: number, label: string): OptionSet => ({
    label, choose: n,
    options: [...base.languages.entries()].map(([id, name]) => ({ id, label: name, grants: [{ kind: "language", id }] })),
  });
  const traits = (list: Raw, ctx: string): Trait[] =>
    asList(list).map((t: Raw, i: number) => ({
      id: t.darkvision ? "darkvision" : `hb-${slug(t.name ?? `trait-${i}`)}`,
      name: String(t.name ?? `Rasgo ${i + 1}`),
      desc: String(t.desc ?? ""),
      grants: [
        ...defined(asList(t.proficiencies).map((p: string) => proficiency(p, ctx))),
        ...asList(t.resistances).map((d: string) => ({ kind: "resistance", damageType: String(d) }) as Grant),
      ],
      choices: [],
    }));

  asList(raw?.backgrounds).forEach((b: Raw, i: number) => {
    const ctx = where("backgrounds", i, b);
    if (!b?.name) return errors.push(`${ctx}: falta "name"`);
    const choices: OptionSet[] = [];
    if (b.languages) choices.push(anyLanguage(Number(b.languages), `${b.name}: idiomas`));
    if (b.tool_choices) {
      choices.push({
        label: `${b.name}: elegí ${b.tool_choices.choose ?? 1}`,
        choose: Number(b.tool_choices.choose ?? 1),
        options: defined(asList(b.tool_choices.from).map((p: string) => {
          const g = proficiency(p, ctx);
          return g && { id: (g as { id: string }).id, label: base.proficiencies.get((g as { id: string }).id)?.name ?? p, grants: [g] };
        })),
      });
    }
    const bg: Background = {
      id: b.id ?? slug(b.name),
      name: b.name,
      grants: [...defined(asList(b.skills).map((s: string) => skill(s, ctx))), ...defined(asList(b.tools).map((p: string) => proficiency(p, ctx)))],
      choices,
      equipment: asList(b.equipment).map((e: Raw) => ({ kind: "item", id: String(e.item ?? e), qty: Number(e.qty ?? 1) }) as Grant),
      equipmentChoices: [],
      feature: { name: b.feature?.name ?? "", desc: b.feature?.desc ?? "" },
      suggestions: { traits: asList(b.suggestions?.traits), ideals: asList(b.suggestions?.ideals), bonds: asList(b.suggestions?.bonds), flaws: asList(b.suggestions?.flaws) },
      source: SOURCE,
    };
    content.backgrounds = content.backgrounds.filter((x) => x.id !== bg.id).concat(bg);
  });

  asList(raw?.subclasses).forEach((s: Raw, i: number) => {
    const ctx = where("subclasses", i, s);
    if (!s?.name) return errors.push(`${ctx}: falta "name"`);
    const cls = base.classes.find((c) => c.id === s.class);
    if (!cls) return errors.push(`${ctx}: clase desconocida «${s.class}» (${base.classes.map((c) => c.id).join(", ")})`);
    const features: Feature[] = asList(s.features).map((f: Raw, k: number) => ({
      id: `hb-${slug(s.name)}-${slug(f.name ?? String(k))}`,
      name: String(f.name ?? `Rasgo ${k + 1}`),
      level: Number(f.level ?? cls.subclassLevel),
      desc: String(f.desc ?? ""),
      choices: [],
      grants: defined(asList(f.proficiencies).map((p: string) => proficiency(p, ctx))),
    }));
    const sub: Subclass = {
      id: s.id ?? slug(s.name),
      name: s.name,
      classId: cls.id,
      desc: String(s.desc ?? ""),
      features,
      spells: asList(s.spells).map((sp: Raw) => ({ level: Number(sp.level ?? 1), spellId: String(sp.spell) })),
      source: SOURCE,
    };
    for (const sp of sub.spells) if (!base.spells.some((x) => x.id === sp.spellId)) errors.push(`${ctx}: conjuro desconocido «${sp.spellId}»`);
    content.subclasses = content.subclasses.filter((x) => x.id !== sub.id).concat(sub);
  });

  asList(raw?.feats).forEach((f: Raw, i: number) => {
    const ctx = where("feats", i, f);
    if (!f?.name) return errors.push(`${ctx}: falta "name"`);
    const choices: OptionSet[] = [];
    if (f.ability_bonus) {
      const from = asList(f.ability_bonus.from).filter((a: string) => ABILITIES.includes(a as Ability)) as Ability[];
      const bonus = Number(f.ability_bonus.bonus ?? 1);
      choices.push({
        label: `${f.name}: elegí ${f.ability_bonus.choose ?? 1}`,
        choose: Number(f.ability_bonus.choose ?? 1),
        options: from.map((a) => ({ id: a, label: `${a.toUpperCase()} +${bonus}`, grants: [{ kind: "ability", ability: a, bonus }] })),
      });
    }
    const feat: Feat = {
      id: f.id ?? slug(f.name),
      name: f.name,
      desc: String(f.desc ?? ""),
      prerequisites: asList(f.prerequisites)
        .filter((p: Raw) => ABILITIES.includes(p.ability))
        .map((p: Raw) => ({ ability: p.ability as Ability, minimum: Number(p.minimum) })),
      grants: defined(asList(f.proficiencies).map((p: string) => proficiency(p, ctx))),
      choices,
      source: SOURCE,
    };
    content.feats = content.feats.filter((x) => x.id !== feat.id).concat(feat);
  });

  asList(raw?.races).forEach((r: Raw, i: number) => {
    const ctx = where("races", i, r);
    if (!r?.name) return errors.push(`${ctx}: falta "name"`);
    const race: Race = {
      id: r.id ?? slug(r.name),
      name: r.name,
      speed: Number(r.speed ?? 30),
      size: String(r.size ?? "Medium"),
      grants: [
        ...abilityBonuses(r.ability_bonuses, ctx),
        ...defined(asList(r.languages).map((l: string) => language(l, ctx))),
        ...defined(asList(r.skills).map((s: string) => skill(s, ctx))),
        ...defined(asList(r.proficiencies).map((p: string) => proficiency(p, ctx))),
        ...asList(r.resistances).map((d: string) => ({ kind: "resistance", damageType: String(d) }) as Grant),
      ],
      choices: r.extra_languages ? [anyLanguage(Number(r.extra_languages), `${r.name}: idiomas`)] : [],
      traits: traits(r.traits, ctx),
      subraces: [],
      source: SOURCE,
    };
    content.races = content.races.filter((x) => x.id !== race.id).concat(race);
  });

  asList(raw?.subraces).forEach((s: Raw, i: number) => {
    const ctx = where("subraces", i, s);
    if (!s?.name) return errors.push(`${ctx}: falta "name"`);
    const race = content.races.find((r) => r.id === s.race);
    if (!race) return errors.push(`${ctx}: raza desconocida «${s.race}»`);
    const sub: Subrace = {
      id: s.id ?? slug(s.name),
      name: s.name,
      grants: [
        ...abilityBonuses(s.ability_bonuses, ctx),
        ...defined(asList(s.proficiencies).map((p: string) => proficiency(p, ctx))),
        ...defined(asList(s.languages).map((l: string) => language(l, ctx))),
      ],
      choices: [],
      traits: traits(s.traits, ctx),
      speed: s.speed ? Number(s.speed) : undefined,
      source: SOURCE,
    };
    race.subraces = race.subraces.filter((x) => x.id !== sub.id).concat(sub);
  });

  return { content, errors };
}

/** SRD + the campaign's homebrew file, if it has one. */
export function loadHomebrewFile(base: Content, campaignDir: string): HomebrewResult {
  const file = join(campaignDir, HOMEBREW_FILE);
  if (!existsSync(file)) return { content: base, errors: [] };
  try {
    return mergeHomebrew(base, JSON.parse(readFileSync(file, "utf-8")));
  } catch (err) {
    return { content: base, errors: [`${HOMEBREW_FILE}: ${(err as Error).message}`] };
  }
}
