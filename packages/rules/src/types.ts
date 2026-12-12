/**
 * The character-building model.
 *
 * Content: the rules options (races, classes, …), normalized from the SRD
 * data and merged with the campaign's homebrew.
 *
 * Build: what a player has chosen so far.
 *
 * The engine (`resolveBuild`) turns a Build into the choices still pending,
 * the errors in what was chosen, and — once both are empty — the sheet.
 */

export type Ability = "str" | "dex" | "con" | "int" | "wis" | "cha";
export const ABILITIES: Ability[] = ["str", "dex", "con", "int", "wis", "cha"];

// ── Content ──

/** Something an option gives the character. */
export type Grant =
  | { kind: "proficiency"; id: string }
  | { kind: "language"; id: string }
  | { kind: "item"; id: string; qty: number }
  | { kind: "ability"; ability: Ability; bonus: number }
  | { kind: "feature"; id: string }
  | { kind: "spell"; id: string }
  | { kind: "expertise"; id: string }
  | { kind: "resistance"; damageType: string }
  | { kind: "note"; text: string };

export interface Option {
  id: string;
  label: string;
  /** A short explanation for the wizard (what a spell or a fighting style does). */
  detail?: string;
  grants: Grant[];
  /** Choices this option opens when picked ("a martial weapon" → which one). */
  then?: OptionSet[];
}

export interface OptionSet {
  label: string;
  choose: number;
  options: Option[];
  /** How the engine filters the options against the character (see builder). */
  filter?: "not-proficient" | "proficient-skill-or-tool";
}

export interface Trait {
  id: string;
  name: string;
  desc: string;
  grants: Grant[];
  choices: OptionSet[];
}

export interface Race {
  id: string;
  name: string;
  speed: number;
  size: string;
  grants: Grant[];
  choices: OptionSet[];
  traits: Trait[];
  subraces: Subrace[];
  source: string;
}

export interface Subrace {
  id: string;
  name: string;
  /** Overrides the race's speed (wood elf). */
  speed?: number;
  grants: Grant[];
  choices: OptionSet[];
  traits: Trait[];
  source: string;
}

export interface Feature {
  id: string;
  name: string;
  level: number;
  desc: string;
  choices: OptionSet[];
  /** Prerequisites for optional features (eldritch invocations). */
  requires?: { level?: number; spell?: string; feature?: string };
  /** What the feature gives outright (proficiencies the data only states in prose). */
  grants?: Grant[];
}

export interface SpellcastingLevel {
  cantrips: number;
  /** Spells known (bard, ranger, sorcerer, warlock); undefined for prepared casters. */
  known?: number;
  /** Slots by spell level 1..9. */
  slots: number[];
}

export interface ClassLevel {
  level: number;
  profBonus: number;
  features: Feature[];
  /** True when this level grants an Ability Score Improvement. */
  asi: boolean;
  spellcasting?: SpellcastingLevel;
  classSpecific: Record<string, unknown>;
}

export interface Spellcasting {
  ability: Ability;
  /** "known": a fixed list; "prepared": prepare from the class list daily; "spellbook": wizard. */
  kind: "known" | "prepared" | "spellbook";
  /** Paladins and rangers start casting at 2nd level and count half their level. */
  startLevel: number;
  preparedLevelDivisor: 1 | 2;
}

export interface CharClass {
  id: string;
  name: string;
  hitDie: number;
  saves: Ability[];
  grants: Grant[];
  choices: OptionSet[];
  equipment: Grant[];
  equipmentChoices: OptionSet[];
  spellcasting?: Spellcasting;
  levels: ClassLevel[];
  /** The level the subclass is chosen at. */
  subclassLevel: number;
  subclassLabel: string;
  source: string;
}

export interface Subclass {
  id: string;
  name: string;
  classId: string;
  desc: string;
  /** Features by level. */
  features: Feature[];
  /** Always-prepared spells (domains, oaths, patrons' expanded list…). */
  spells: { level: number; spellId: string; requiresFeature?: string }[];
  source: string;
}

export interface Background {
  id: string;
  name: string;
  grants: Grant[];
  choices: OptionSet[];
  equipment: Grant[];
  equipmentChoices: OptionSet[];
  feature: { name: string; desc: string };
  suggestions: { traits: string[]; ideals: string[]; bonds: string[]; flaws: string[] };
  source: string;
}

export interface Feat {
  id: string;
  name: string;
  desc: string;
  prerequisites: { ability: Ability; minimum: number }[];
  grants: Grant[];
  choices: OptionSet[];
  source: string;
}

export interface Spell {
  id: string;
  name: string;
  level: number;
  school: string;
  classes: string[];
  ritual: boolean;
  concentration: boolean;
  desc: string;
}

export interface Item {
  id: string;
  name: string;
  category: string;
  weapon?: {
    category: "Simple" | "Martial";
    range: "Melee" | "Ranged";
    damage: string;
    damageType: string;
    properties: string[];
    normalRange?: number;
    longRange?: number;
    twoHanded?: string;
  };
  armor?: { category: "Light" | "Medium" | "Heavy" | "Shield"; base: number; dex: boolean; maxDex?: number; strMin: number; stealthDisadvantage: boolean };
  /** Contents of a pack (explorer's pack…). */
  contents?: { id: string; qty: number }[];
}

export interface Proficiency {
  id: string;
  name: string;
  type: string;
  /** For skills: the skill id ("stealth"); for saves: the ability. */
  ref?: string;
}

export interface Content {
  races: Race[];
  classes: CharClass[];
  subclasses: Subclass[];
  backgrounds: Background[];
  feats: Feat[];
  spells: Spell[];
  items: Map<string, Item>;
  proficiencies: Map<string, Proficiency>;
  languages: Map<string, string>;
  skills: Map<string, { name: string; ability: Ability }>;
  /** Fighting styles, invocations, metamagic… by id. */
  features: Map<string, Feature>;
}

// ── Build ──

export type AbilityMethod = "standard-array" | "point-buy" | "rolled";

export interface Build {
  name: string;
  player?: string;
  race?: string;
  subrace?: string;
  class?: string;
  subclass?: string;
  level: number;
  background?: string;
  alignment?: string;
  abilities?: { method: AbilityMethod; scores: Record<Ability, number> };
  /** Rolled hit points: one d(hit die) per level after the 1st; null takes the average for that level. */
  hp?: { method: "average" | "rolled"; rolls?: (number | null)[] };
  /** Picked options by choice id. */
  choices: Record<string, string[]>;
  personality?: { traits?: string; ideals?: string; bonds?: string; flaws?: string; backstory?: string; appearance?: string };
}

export interface PendingChoice {
  id: string;
  /** Where it comes from, to group the wizard's steps. */
  group: "race" | "class" | "background" | "level" | "spells" | "equipment";
  label: string;
  choose: number;
  options: { id: string; label: string; detail?: string }[];
  /** Already picked (partial or invalid picks keep the choice pending). */
  picked: string[];
  /** All picks made and valid. */
  done: boolean;
}

export interface BuildIssue {
  field: string;
  message: string;
}

export interface SheetWeapon {
  name: string;
  damage: string;
  damageType: string;
  properties: string[];
  range?: [number, number];
  toHit: number;
  damageBonus: number;
}

export interface Sheet {
  name: string;
  player?: string;
  race: string;
  subrace?: string;
  class: string;
  subclass?: string;
  level: number;
  background: string;
  alignment?: string;
  abilities: Record<Ability, number>;
  modifiers: Record<Ability, number>;
  proficiencyBonus: number;
  maxHp: number;
  hitDie: string;
  ac: number;
  acSource: string;
  initiative: number;
  speed: number;
  size: string;
  darkvision?: number;
  saves: Record<Ability, number>;
  saveProficiencies: Ability[];
  skills: { id: string; name: string; ability: Ability; bonus: number; proficient: 0 | 1 | 2 }[];
  passivePerception: number;
  proficiencies: { armor: string[]; weapons: string[]; tools: string[] };
  languages: string[];
  resistances: string[];
  features: { name: string; source: string; desc: string }[];
  equipment: { name: string; qty: number }[];
  weapons: SheetWeapon[];
  spellcasting?: {
    ability: Ability;
    saveDc: number;
    attackBonus: number;
    slots: Record<string, number>;
    cantrips: string[];
    spells: string[];
    /** Prepared casters: how many they may prepare each day. */
    preparedMax?: number;
    alwaysPrepared: string[];
  };
  personality?: Build["personality"];
}

export interface BuildResult {
  /** Every choice the build involves, in order, done or not (so the wizard can revisit them). */
  choices: PendingChoice[];
  pending: PendingChoice[];
  issues: BuildIssue[];
  /** Present once nothing is pending and nothing is wrong. */
  sheet?: Sheet;
  /** Best-effort numbers while still building, for the wizard's preview. */
  preview: Partial<Sheet>;
}
