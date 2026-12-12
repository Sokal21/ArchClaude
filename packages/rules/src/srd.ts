/**
 * Loads the vendored SRD 5.1 data (5e-bits/5e-database, `data/srd-2014`) and
 * normalizes it into the engine's Content model. Every "choose N from…" in
 * the data becomes an OptionSet, including nested ones.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Ability, Background, CharClass, ClassLevel, Content, Feat, Feature, Grant, Item, Option, OptionSet,
  Proficiency, Race, Spell, Spellcasting, Subclass, Subrace, Trait,
} from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- raw SRD JSON */
type Raw = any;

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "srd-2014");
const SOURCE = "SRD 5.1";

function load(name: string): Raw[] {
  return JSON.parse(readFileSync(join(DATA_DIR, `${name}.json`), "utf-8"));
}

const text = (desc: unknown): string => (Array.isArray(desc) ? desc.join("\n\n") : typeof desc === "string" ? desc : "");

/** "Skill: Stealth" → "Stealth". */
const plainName = (name: string): string => name.replace(/^(Skill|Saving Throw|Fighting Style|Eldritch Invocation|Metamagic|Pact of the|Hunter's Prey|Defensive Tactics|Multiattack|Superior Hunter's Defense):\s*/, "");

/** Damage resistances that the data only states in prose. */
const TRAIT_RESISTANCES: Record<string, string> = {
  "dwarven-resilience": "poison",
  "hellish-resistance": "fire",
};

const prof = (...ids: string[]): Grant[] => ids.map((id) => ({ kind: "proficiency", id }) as Grant);

/** Class features whose proficiencies the data only states in prose. */
const FEATURE_GRANTS: Record<string, Grant[]> = {
  "bonus-proficiency": prof("heavy-armor"), // Life domain
  "eldritch-invocation-beguiling-influence": prof("skill-deception", "skill-persuasion"),
  "slippery-mind": prof("saving-throw-wis"),
  "diamond-soul": prof("saving-throw-str", "saving-throw-dex", "saving-throw-con", "saving-throw-int", "saving-throw-wis", "saving-throw-cha"),
};

/** Racial spells the data only states in prose (the rest of the lineage unlocks at higher levels). */
const TRAIT_SPELLS: Record<string, string> = {
  "infernal-legacy": "thaumaturgy",
};

class Normalizer {
  readonly equipmentByCategory = new Map<string, { index: string; name: string }[]>();

  constructor(categories: Raw[], private readonly languages: Raw[]) {
    for (const c of categories) this.equipmentByCategory.set(c.index, c.equipment ?? []);
  }

  /** The grant a plain reference gives, from the kind of set it sits in. */
  private refGrant(setType: string, ref: Raw): Grant {
    const id: string = ref.index;
    switch (setType) {
      case "languages": return { kind: "language", id };
      case "equipment": return { kind: "item", id, qty: 1 };
      case "feature": return { kind: "feature", id };
      case "spell": return { kind: "spell", id };
      case "trait": return { kind: "feature", id };
      default: return { kind: "proficiency", id };
    }
  }

  option(setType: string, raw: Raw, i: number): Option {
    switch (raw.option_type) {
      case "reference":
        return { id: raw.item.index, label: plainName(raw.item.name), grants: [this.refGrant(setType, raw.item)] };
      case "counted_reference":
        return {
          id: raw.count > 1 ? `${raw.of.index}x${raw.count}` : raw.of.index,
          label: raw.count > 1 ? `${raw.of.name} ×${raw.count}` : raw.of.name,
          grants: [{ kind: "item", id: raw.of.index, qty: raw.count }],
        };
      case "ability_bonus":
        return {
          id: raw.ability_score.index,
          label: `${raw.ability_score.name} +${raw.bonus}`,
          grants: [{ kind: "ability", ability: raw.ability_score.index as Ability, bonus: raw.bonus }],
        };
      case "string":
        return { id: `o${i}`, label: raw.string, grants: [{ kind: "note", text: raw.string }] };
      case "ideal":
        return { id: `o${i}`, label: raw.desc, grants: [{ kind: "note", text: raw.desc }] };
      case "choice": {
        const nested = this.set(raw.choice, setType);
        return { id: `o${i}`, label: raw.choice.desc ?? nested.label, grants: [], then: [nested] };
      }
      case "multiple": {
        const grants: Grant[] = [];
        const then: OptionSet[] = [];
        const labels: string[] = [];
        raw.items.forEach((item: Raw, j: number) => {
          const sub = this.option(setType, item, j);
          grants.push(...sub.grants);
          if (sub.then) then.push(...sub.then);
          labels.push(sub.label);
        });
        return { id: `o${i}`, label: labels.join(" + "), grants, then: then.length ? then : undefined };
      }
      default:
        return { id: `o${i}`, label: String(raw.option_type), grants: [] };
    }
  }

  set(raw: Raw, typeOverride?: string, label?: string): OptionSet {
    const type: string = typeOverride ?? raw.type ?? "proficiencies";
    const from = raw.from ?? {};
    let options: Option[] = [];
    if (from.option_set_type === "equipment_category") {
      const items = this.equipmentByCategory.get(from.equipment_category.index) ?? [];
      options = items.map((e) => ({ id: e.index, label: e.name, grants: [{ kind: "item", id: e.index, qty: 1 }] }));
    } else if (Array.isArray(from.options)) {
      options = from.options.map((o: Raw, i: number) => this.option(type, o, i));
    } else if (from.option_set_type === "resource_list" && String(from.resource_list_url).endsWith("/languages")) {
      // "Two languages of your choice": any language.
      options = this.languages.map((l) => ({ id: l.index, label: l.name, grants: [{ kind: "language", id: l.index }] }));
    }
    return { label: label ?? raw.desc ?? `Elegí ${raw.choose ?? 1}`, choose: raw.choose ?? 1, options };
  }
}

function proficiencyGrants(list: Raw[] | undefined): Grant[] {
  return (list ?? []).map((p) => ({ kind: "proficiency", id: p.index }) as Grant);
}

function featureFrom(raw: Raw, n: Normalizer): Feature {
  const fs = raw.feature_specific ?? {};
  const choices: OptionSet[] = [];
  if (fs.subfeature_options) choices.push(n.set(fs.subfeature_options, "feature", `${raw.name}: elegí`));
  if (fs.expertise_options) {
    const s = expertiseSet(n.set(fs.expertise_options, "proficiency"), raw.name);
    choices.push(s);
  }
  if (fs.enemy_type_options) choices.push(n.set(fs.enemy_type_options, "string", `${raw.name}: tipo de enemigo`));
  if (fs.terrain_type_options) choices.push(n.set(fs.terrain_type_options, "string", `${raw.name}: tipo de terreno`));
  const requires: Feature["requires"] = {};
  for (const p of raw.prerequisites ?? []) {
    if (p.type === "level") requires.level = p.level;
    if (p.type === "spell") requires.spell = String(p.spell).split("/").pop();
    if (p.type === "feature") requires.feature = String(p.feature).split("/").pop();
  }
  return {
    id: raw.index, name: plainName(raw.name), level: raw.level ?? 1, desc: text(raw.desc), choices,
    requires: Object.keys(requires).length ? requires : undefined,
    grants: FEATURE_GRANTS[raw.index],
  };
}

/** Expertise picks are proficiencies you already have; the rogue's "two skills, or one skill and thieves' tools" flattens to "two of these". */
function expertiseSet(set: OptionSet, name: string): OptionSet {
  const flat: Option[] = [];
  const seen = new Set<string>();
  const walk = (opts: Option[]) => {
    for (const o of opts) {
      if (o.then) for (const t of o.then) walk(t.options);
      for (const g of o.grants) {
        if (g.kind === "proficiency" && !seen.has(g.id)) {
          seen.add(g.id);
          flat.push({ id: g.id, label: o.label, grants: [{ kind: "expertise", id: g.id }] });
        }
      }
    }
  };
  walk(set.options);
  // A nested "choose 2" inside "choose 1" means two picks in total.
  const choose = set.options.some((o) => o.then?.length) ? Math.max(...set.options.map((o) => o.then?.[0]?.choose ?? 1)) : set.choose;
  return { label: `${name}: elegí ${choose}`, choose, options: flat, filter: "proficient-skill-or-tool" };
}

function traitFrom(raw: Raw, n: Normalizer): Trait {
  const grants: Grant[] = proficiencyGrants(raw.proficiencies);
  if (TRAIT_RESISTANCES[raw.index]) grants.push({ kind: "resistance", damageType: TRAIT_RESISTANCES[raw.index] });
  if (TRAIT_SPELLS[raw.index]) grants.push({ kind: "spell", id: TRAIT_SPELLS[raw.index] });
  const ts = raw.trait_specific ?? {};
  if (ts.damage_type) grants.push({ kind: "resistance", damageType: ts.damage_type.index });
  const choices: OptionSet[] = [];
  if (raw.proficiency_choices) choices.push(n.set(raw.proficiency_choices, "proficiencies", `${raw.name}: elegí`));
  if (raw.language_options) choices.push(n.set(raw.language_options, "languages", `${raw.name}: idioma`));
  if (ts.spell_options) choices.push(n.set(ts.spell_options, "spell", `${raw.name}: truco`));
  if (ts.subtrait_options) choices.push(n.set(ts.subtrait_options, "trait", `${raw.name}: elegí`));
  return { id: raw.index, name: raw.name, desc: text(raw.desc), grants, choices };
}

function abilityGrants(list: Raw[] | undefined): Grant[] {
  return (list ?? []).map((b) => ({ kind: "ability", ability: b.ability_score.index as Ability, bonus: b.bonus }) as Grant);
}

export function loadSrd(): Content {
  const languagesRaw = load("Languages");
  const n = new Normalizer(load("Equipment-Categories"), languagesRaw);

  const traitsRaw = load("Traits");
  const traits = new Map<string, Trait>();
  for (const t of traitsRaw) traits.set(t.index, traitFrom(t, n));
  // Subtraits (draconic-ancestry-red…) carry their grants through the parent's choice.
  for (const t of traitsRaw) {
    for (const s of traits.get(t.index)!.choices) {
      for (const o of s.options) {
        const sub = traits.get(o.id);
        if (sub && !o.grants.some((g) => g.kind !== "feature")) o.grants.push(...sub.grants);
      }
    }
  }

  const featuresRaw = load("Features");
  const features = new Map<string, Feature>();
  for (const f of featuresRaw) features.set(f.index, featureFrom(f, n));
  // College of Lore: three skills of your choice (prose in the data).
  const skillOptions: Option[] = load("Proficiencies")
    .filter((p) => p.type === "Skills")
    .map((p) => ({ id: p.index, label: plainName(p.name), grants: prof(p.index) }));
  features.get("bonus-proficiencies")?.choices.push({ label: "Competencias adicionales: elegí 3 habilidades", choose: 3, options: skillOptions });

  const subracesRaw = load("Subraces");
  const subraces: Subrace[] = subracesRaw.map((s) => ({
    id: s.index,
    name: s.name,
    grants: [...abilityGrants(s.ability_bonuses), ...proficiencyGrants(s.starting_proficiencies), ...(s.languages ?? []).map((l: Raw) => ({ kind: "language", id: l.index }) as Grant)],
    choices: s.language_options ? [n.set(s.language_options, "languages", "Idioma adicional")] : [],
    traits: (s.racial_traits ?? []).map((t: Raw) => traits.get(t.index)).filter(Boolean) as Trait[],
    source: SOURCE,
  }));

  const races: Race[] = load("Races").map((r) => {
    const choices: OptionSet[] = [];
    if (r.ability_bonus_options) choices.push(n.set(r.ability_bonus_options, "ability_bonuses", "Mejora de característica racial"));
    if (r.starting_proficiency_options) choices.push(n.set(r.starting_proficiency_options, "proficiencies", "Competencia racial"));
    if (r.language_options) choices.push(n.set(r.language_options, "languages", "Idioma adicional"));
    return {
      id: r.index,
      name: r.name,
      speed: r.speed,
      size: r.size,
      grants: [
        ...abilityGrants(r.ability_bonuses),
        ...proficiencyGrants(r.starting_proficiencies),
        ...(r.languages ?? []).map((l: Raw) => ({ kind: "language", id: l.index }) as Grant),
      ],
      choices,
      traits: (r.traits ?? []).map((t: Raw) => traits.get(t.index)).filter(Boolean) as Trait[],
      subraces: (r.subraces ?? []).map((s: Raw) => subraces.find((x) => x.id === s.index)).filter(Boolean) as Subrace[],
      source: SOURCE,
    };
  });

  const levelsRaw = load("Levels");
  const subclassesRaw = load("Subclasses");

  const classes: CharClass[] = load("Classes").map((c) => {
    const levels: ClassLevel[] = levelsRaw
      .filter((l) => l.class?.index === c.index && !l.subclass)
      .sort((a, b) => a.level - b.level)
      .map((l, i, all) => ({
        level: l.level,
        profBonus: l.prof_bonus,
        features: (l.features ?? []).map((f: Raw) => features.get(f.index)).filter(Boolean) as Feature[],
        asi: (l.ability_score_bonuses ?? 0) > (i > 0 ? all[i - 1].ability_score_bonuses ?? 0 : 0),
        spellcasting: l.spellcasting
          ? {
              cantrips: l.spellcasting.cantrips_known ?? 0,
              known: l.spellcasting.spells_known,
              slots: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((k) => l.spellcasting[`spell_slots_level_${k}`] ?? 0),
            }
          : undefined,
        classSpecific: l.class_specific ?? {},
      }));
    const subLevels = levelsRaw.filter((l) => l.class?.index === c.index && l.subclass).map((l) => l.level);
    const sc = c.spellcasting;
    const spellcasting: Spellcasting | undefined = sc
      ? {
          ability: sc.spellcasting_ability.index as Ability,
          kind: c.index === "wizard" ? "spellbook" : ["cleric", "druid", "paladin"].includes(c.index) ? "prepared" : "known",
          startLevel: sc.level ?? 1,
          preparedLevelDivisor: c.index === "paladin" ? 2 : 1,
        }
      : undefined;
    const subRaw = subclassesRaw.find((s) => s.class.index === c.index);
    return {
      id: c.index,
      name: c.name,
      hitDie: c.hit_die,
      saves: (c.saving_throws ?? []).map((s: Raw) => s.index as Ability),
      grants: proficiencyGrants((c.proficiencies ?? []).filter((p: Raw) => !String(p.index).startsWith("saving-throw-"))),
      choices: (c.proficiency_choices ?? []).map((p: Raw) => ({ ...n.set(p, "proficiencies"), filter: "not-proficient" as const })),
      equipment: (c.starting_equipment ?? []).map((e: Raw) => ({ kind: "item", id: e.equipment.index, qty: e.quantity }) as Grant),
      equipmentChoices: (c.starting_equipment_options ?? []).map((o: Raw) => n.set(o, "equipment")),
      spellcasting,
      levels,
      subclassLevel: subLevels.length ? Math.min(...subLevels) : 3,
      subclassLabel: subRaw?.subclass_flavor ?? "Subclase",
      source: SOURCE,
    };
  });

  const subclasses: Subclass[] = subclassesRaw.map((s) => ({
    id: s.index,
    name: s.name,
    classId: s.class.index,
    desc: text(s.desc),
    features: levelsRaw
      .filter((l) => l.subclass?.index === s.index)
      .flatMap((l) => (l.features ?? []).map((f: Raw) => {
        const feat = features.get(f.index);
        return feat ? { ...feat, level: l.level } : undefined;
      }))
      .filter(Boolean) as Feature[],
    spells: (s.spells ?? []).map((sp: Raw) => {
      const lvl = (sp.prerequisites ?? []).find((p: Raw) => p.type === "level");
      const feat = (sp.prerequisites ?? []).find((p: Raw) => p.type === "feature");
      return {
        level: lvl ? parseInt(String(lvl.index).split("-").pop() ?? "1", 10) : 1,
        spellId: sp.spell.index,
        requiresFeature: feat?.index,
      };
    }),
    source: SOURCE,
  }));

  const backgrounds: Background[] = load("Backgrounds").map((b) => {
    const pick = (raw: Raw): string[] => (raw?.from?.options ?? []).map((o: Raw) => o.string ?? o.desc).filter(Boolean);
    return {
      id: b.index,
      name: b.name,
      grants: proficiencyGrants(b.starting_proficiencies),
      choices: b.language_options ? [n.set(b.language_options, "languages", "Idiomas del trasfondo")] : [],
      equipment: [
        ...(b.starting_equipment ?? []).map((e: Raw) => ({ kind: "item", id: e.equipment.index, qty: e.quantity }) as Grant),
        ...(b.starting_gold ? [{ kind: "item", id: "gp", qty: b.starting_gold.quantity } as Grant] : []),
      ],
      equipmentChoices: (b.starting_equipment_options ?? []).map((o: Raw) => n.set(o, "equipment", o.desc ?? "Equipo del trasfondo: elegí 1")),
      feature: { name: b.feature?.name ?? "", desc: text(b.feature?.desc) },
      suggestions: {
        traits: pick(b.personality_traits),
        ideals: pick(b.ideals),
        bonds: pick(b.bonds),
        flaws: pick(b.flaws),
      },
      source: SOURCE,
    };
  });

  const feats: Feat[] = load("Feats").map((f) => ({
    id: f.index,
    name: f.name,
    desc: text(f.desc),
    prerequisites: (f.prerequisites ?? []).map((p: Raw) => ({ ability: p.ability_score.index as Ability, minimum: p.minimum_score })),
    grants: [],
    choices: [],
    source: SOURCE,
  }));

  const spells: Spell[] = load("Spells").map((s) => ({
    id: s.index,
    name: s.name,
    level: s.level,
    school: s.school?.name ?? "",
    classes: (s.classes ?? []).map((c: Raw) => c.index),
    ritual: Boolean(s.ritual),
    concentration: Boolean(s.concentration),
    desc: text(s.desc),
  }));

  const items = new Map<string, Item>();
  for (const e of load("Equipment")) {
    const item: Item = { id: e.index, name: e.name, category: e.equipment_category?.index ?? "" };
    if (e.damage || e.weapon_category) {
      item.weapon = {
        category: e.weapon_category,
        range: e.weapon_range,
        damage: e.damage?.damage_dice ?? "1",
        damageType: e.damage?.damage_type?.index ?? "bludgeoning",
        properties: (e.properties ?? []).map((p: Raw) => p.index),
        normalRange: e.range?.normal ?? e.throw_range?.normal,
        longRange: e.range?.long ?? e.throw_range?.long,
        twoHanded: e.two_handed_damage?.damage_dice,
      };
    }
    if (e.armor_class) {
      item.armor = {
        category: e.armor_category,
        base: e.armor_class.base,
        dex: Boolean(e.armor_class.dex_bonus),
        maxDex: e.armor_class.max_bonus ?? undefined,
        strMin: e.str_minimum ?? 0,
        stealthDisadvantage: Boolean(e.stealth_disadvantage),
      };
    }
    if (Array.isArray(e.contents)) item.contents = e.contents.map((c: Raw) => ({ id: c.item.index, qty: c.quantity }));
    items.set(item.id, item);
  }
  items.set("gp", { id: "gp", name: "Gold pieces", category: "currency" });

  const proficiencies = new Map<string, Proficiency>();
  for (const p of load("Proficiencies")) {
    proficiencies.set(p.index, { id: p.index, name: plainName(p.name), type: p.type, ref: p.reference?.index });
  }

  const languages = new Map<string, string>();
  for (const l of languagesRaw) languages.set(l.index, l.name);

  const skills = new Map<string, { name: string; ability: Ability }>();
  for (const s of load("Skills")) skills.set(s.index, { name: s.name, ability: s.ability_score.index as Ability });

  return { races, classes, subclasses, backgrounds, feats, spells, items, proficiencies, languages, skills, features };
}
