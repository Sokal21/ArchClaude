/**
 * D&D 5e Rules Calculator
 *
 * Pure functions for resolving attacks, damage, saves, and checks.
 * Takes player dice results + character data and computes the outcome
 * with all modifiers, conditions, and resistances applied.
 *
 * Design: The player always rolls. This calculator does the math.
 * It never generates random numbers — it only computes totals from
 * the player's stated roll + the character's modifiers.
 */

import type { PC, AbilityName } from "@archclaude/shared";

// ── Ability modifier ──

export function abilityModifier(score: number): number {
  return Math.floor((score - 10) / 2);
}

export function getAbilityScore(pc: PC, ability: AbilityName): number {
  return pc[ability];
}

export function getAbilityMod(pc: PC, ability: AbilityName): number {
  return abilityModifier(pc[ability]);
}

// ── Condition effects ──

/** Mechanical effects of D&D 5e conditions. */
export const CONDITION_EFFECTS: Record<string, {
  attack_disadvantage?: boolean;
  attack_advantage?: boolean;          // this creature's own attacks have advantage
  attacks_against_advantage?: boolean;
  attacks_against_disadvantage?: boolean;
  /** Attacks against: advantage within 5 ft, disadvantage beyond (prone). */
  attacks_against_by_range?: boolean;
  /** A hit from within 5 ft is a critical hit (paralyzed, unconscious). */
  melee_auto_crit?: boolean;
  check_disadvantage?: boolean;
  save_disadvantage?: string[];    // ability saves with disadvantage
  auto_fail_saves?: string[];      // ability saves that auto-fail
  speed_zero?: boolean;
  cant_attack?: boolean;
  cant_take_actions?: boolean;
  description: string;
}> = {
  blinded: {
    attack_disadvantage: true,
    attacks_against_advantage: true,
    description: "Can't see. Attack rolls have disadvantage. Attacks against have advantage.",
  },
  charmed: {
    cant_attack: true, // can't attack the charmer specifically
    description: "Can't attack the charmer. Charmer has advantage on social checks.",
  },
  deafened: {
    description: "Can't hear. Auto-fails checks requiring hearing.",
  },
  frightened: {
    attack_disadvantage: true, // while source of fear is in line of sight
    check_disadvantage: true,
    description: "Disadvantage on ability checks and attack rolls while source of fear is in sight. Can't willingly move closer.",
  },
  grappled: {
    speed_zero: true,
    description: "Speed is 0. Can't benefit from bonus to speed.",
  },
  incapacitated: {
    cant_take_actions: true,
    description: "Can't take actions or reactions.",
  },
  invisible: {
    attack_advantage: true,
    attacks_against_disadvantage: true,
    description: "Impossible to see. Attack rolls against have disadvantage. Creature's attacks have advantage.",
  },
  paralyzed: {
    cant_take_actions: true,
    speed_zero: true,
    auto_fail_saves: ["str", "dex"],
    attacks_against_advantage: true,
    melee_auto_crit: true,
    description: "Incapacitated. Can't move or speak. Auto-fails STR/DEX saves. Attacks from within 5ft are auto-crits.",
  },
  petrified: {
    cant_take_actions: true,
    speed_zero: true,
    auto_fail_saves: ["str", "dex"],
    attacks_against_advantage: true,
    description: "Transformed to stone. Weight x10. Resistant to all damage. Immune to poison/disease.",
  },
  poisoned: {
    attack_disadvantage: true,
    check_disadvantage: true,
    description: "Disadvantage on attack rolls and ability checks.",
  },
  prone: {
    attack_disadvantage: true,
    attacks_against_by_range: true,
    description: "Disadvantage on attack rolls. Melee attacks within 5ft have advantage, ranged have disadvantage.",
  },
  restrained: {
    attack_disadvantage: true,
    attacks_against_advantage: true,
    speed_zero: true,
    save_disadvantage: ["dex"],
    description: "Speed 0. Disadvantage on DEX saves. Attack rolls have disadvantage. Attacks against have advantage.",
  },
  stunned: {
    cant_take_actions: true,
    auto_fail_saves: ["str", "dex"],
    attacks_against_advantage: true,
    description: "Incapacitated. Can't move. Auto-fails STR/DEX saves. Attacks against have advantage.",
  },
  unconscious: {
    cant_take_actions: true,
    speed_zero: true,
    auto_fail_saves: ["str", "dex"],
    attacks_against_advantage: true,
    melee_auto_crit: true,
    description: "Incapacitated, drops held items, falls prone. Auto-fails STR/DEX saves. Attacks have advantage. Melee within 5ft auto-crit.",
  },
};

/** Get active condition names from a conditions_json array (strip durations). */
export function parseConditions(conditions: string[] | null): string[] {
  if (!conditions) return [];
  return conditions.map((c) => c.split(":")[0].toLowerCase());
}

/**
 * Exhaustion level from conditions, written as "exhaustion-N" (or plain
 * "exhaustion" = level 1). 5e 2024: each level is -2 to every d20 test.
 */
export function exhaustionLevel(conditions: string[]): number {
  let level = 0;
  for (const c of conditions) {
    const m = c.match(/^exhaust(?:ion|ed)(?:[-_ ]?(\d+))?$/);
    if (m) level = Math.max(level, m[1] ? parseInt(m[1], 10) : 1);
  }
  return Math.min(level, 6);
}

function exhaustionPenalty(conditions: string[], notes: string[]): number {
  const level = exhaustionLevel(conditions);
  if (level === 0) return 0;
  if (level >= 6) notes.push("Exhaustion 6: the creature dies");
  notes.push(`Exhaustion ${level}: -${level * 2} to d20 tests`);
  return -2 * level;
}

/** Picks the d20 that counts when the player rolled two dice. */
function pickD20(
  first: number,
  second: number | undefined,
  advantage: boolean,
  disadvantage: boolean,
  notes: string[],
): number {
  if (second === undefined) {
    if (advantage) notes.push("Advantage: d20_roll should be the higher of 2d20");
    if (disadvantage) notes.push("Disadvantage: d20_roll should be the lower of 2d20");
    return first;
  }
  if (advantage) return Math.max(first, second);
  if (disadvantage) return Math.min(first, second);
  return first;
}

function withEffect(conditions: string[], key: keyof (typeof CONDITION_EFFECTS)[string]): string[] {
  return conditions.filter((c) => CONDITION_EFFECTS[c]?.[key]);
}

/** Check if active conditions cause attack disadvantage. */
export function hasAttackDisadvantage(conditions: string[]): boolean {
  return conditions.some((c) => CONDITION_EFFECTS[c]?.attack_disadvantage);
}

/** Check if attacks against this target have advantage. */
export function hasAttacksAgainstAdvantage(conditions: string[]): boolean {
  return conditions.some((c) => CONDITION_EFFECTS[c]?.attacks_against_advantage);
}

// ── Attack resolution ──

export interface AttackResult {
  roll: number;
  modifier: number;
  total: number;
  target_ac: number;
  hit: boolean;
  critical: boolean;
  critical_miss: boolean;
  advantage: boolean;
  disadvantage: boolean;
  notes: string[];
}

export function resolveAttack(params: {
  d20_roll: number;
  /** Second d20 when rolling with advantage/disadvantage. */
  second_d20_roll?: number;
  to_hit_modifier: number;
  target_ac: number;
  attacker_conditions: string[];
  target_conditions: string[];
  has_advantage?: boolean;
  has_disadvantage?: boolean;
  /** true = melee from within 5 ft, false = ranged/farther, undefined = unknown. */
  within_5ft?: boolean;
}): AttackResult {
  const notes: string[] = [];
  let advantage = params.has_advantage ?? false;
  let disadvantage = params.has_disadvantage ?? false;
  const atk = params.attacker_conditions;
  const tgt = params.target_conditions;

  const adv = (why: string) => { advantage = true; notes.push(`Advantage (${why})`); };
  const dis = (why: string) => { disadvantage = true; notes.push(`Disadvantage (${why})`); };

  if (withEffect(atk, "attack_disadvantage").length) dis(withEffect(atk, "attack_disadvantage").join(", "));
  if (withEffect(atk, "attack_advantage").length) adv(withEffect(atk, "attack_advantage").join(", "));
  if (withEffect(tgt, "attacks_against_advantage").length) adv(`target: ${withEffect(tgt, "attacks_against_advantage").join(", ")}`);
  if (withEffect(tgt, "attacks_against_disadvantage").length) dis(`target: ${withEffect(tgt, "attacks_against_disadvantage").join(", ")}`);
  if (withEffect(tgt, "attacks_against_by_range").length) {
    if (params.within_5ft === true) adv("target prone, attacker within 5 ft");
    else if (params.within_5ft === false) dis("target prone, attacker beyond 5 ft");
    else notes.push("Target prone: advantage if within 5 ft, disadvantage otherwise");
  }

  // Advantage and disadvantage cancel out
  if (advantage && disadvantage) {
    advantage = false;
    disadvantage = false;
    notes.push("Advantage and disadvantage cancel out → straight roll");
  }

  const roll = pickD20(params.d20_roll, params.second_d20_roll, advantage, disadvantage, notes);
  const modifier = params.to_hit_modifier + exhaustionPenalty(atk, notes);
  let critical = roll === 20;
  const critical_miss = roll === 1;
  const total = roll + modifier;
  const hit = critical || (!critical_miss && total >= params.target_ac);

  if (hit && !critical && withEffect(tgt, "melee_auto_crit").length) {
    if (params.within_5ft === true) {
      critical = true;
      notes.push(`Auto-critical: target ${withEffect(tgt, "melee_auto_crit").join(", ")} and attacker within 5 ft`);
    } else if (params.within_5ft === undefined) {
      notes.push(`Target ${withEffect(tgt, "melee_auto_crit").join(", ")}: a hit from within 5 ft is a critical`);
    }
  }

  return {
    roll,
    modifier,
    total,
    target_ac: params.target_ac,
    hit,
    critical,
    critical_miss,
    advantage,
    disadvantage,
    notes,
  };
}

// ── Damage resolution ──

export interface DamageResult {
  base_damage: number;
  modifier: number;
  total_before_resistance: number;
  resistance_applied: string | null;
  final_damage: number;
  notes: string[];
}

export function resolveDamage(params: {
  damage_roll: number;
  damage_bonus: number;
  damage_type: string;
  is_critical: boolean;
  target_resistances: string[] | null;
  target_immunities: string[] | null;
  target_vulnerabilities?: string[] | null;
}): DamageResult {
  const notes: string[] = [];
  const total = params.damage_roll + params.damage_bonus;
  if (params.is_critical) {
    notes.push("Critical hit! (extra dice already included in damage_roll)");
  }

  let resistance_applied: string | null = null;
  let final = total;

  const resistances = (params.target_resistances ?? []).map((r) => r.toLowerCase());
  const immunities = (params.target_immunities ?? []).map((r) => r.toLowerCase());
  const vulnerabilities = (params.target_vulnerabilities ?? []).map((r) => r.toLowerCase());
  const dmgType = params.damage_type.toLowerCase();

  if (immunities.includes(dmgType)) {
    final = 0;
    resistance_applied = "immune";
    notes.push(`Target is IMMUNE to ${params.damage_type} → 0 damage`);
  } else if (resistances.includes(dmgType)) {
    final = Math.floor(total / 2);
    resistance_applied = "resistant";
    notes.push(`Target is RESISTANT to ${params.damage_type} → half damage (${total} → ${final})`);
  } else if (vulnerabilities.includes(dmgType)) {
    final = total * 2;
    resistance_applied = "vulnerable";
    notes.push(`Target is VULNERABLE to ${params.damage_type} → double damage (${total} → ${final})`);
  }

  return {
    base_damage: params.damage_roll,
    modifier: params.damage_bonus,
    total_before_resistance: total,
    resistance_applied,
    final_damage: final,
    notes,
  };
}

// ── Save resolution ──

export interface SaveResult {
  roll: number;
  disadvantage: boolean;
  modifier: number;
  total: number;
  dc: number;
  success: boolean;
  auto_fail: boolean;
  notes: string[];
}

export function resolveSave(params: {
  d20_roll: number;
  second_d20_roll?: number;
  ability: AbilityName;
  pc: PC;
  proficient_saves: string[];
  dc: number;
  active_conditions: string[];
  has_advantage?: boolean;
}): SaveResult {
  const notes: string[] = [];
  const mod = getAbilityMod(params.pc, params.ability);
  const proficient = params.proficient_saves.includes(params.ability);
  const totalMod =
    mod + (proficient ? params.pc.proficiency_bonus : 0) + exhaustionPenalty(params.active_conditions, notes);

  const disSources = params.active_conditions.filter((c) =>
    CONDITION_EFFECTS[c]?.save_disadvantage?.includes(params.ability),
  );
  let disadvantage = disSources.length > 0;
  let advantage = params.has_advantage ?? false;
  if (disadvantage) notes.push(`Disadvantage on ${params.ability.toUpperCase()} saves (${disSources.join(", ")})`);
  if (advantage && disadvantage) {
    advantage = disadvantage = false;
    notes.push("Advantage and disadvantage cancel out → straight roll");
  }
  const roll = pickD20(params.d20_roll, params.second_d20_roll, advantage, disadvantage, notes);

  // Check for auto-fail from conditions
  const autoFail = params.active_conditions.some((c) => {
    const effects = CONDITION_EFFECTS[c];
    return effects?.auto_fail_saves?.includes(params.ability);
  });

  if (autoFail) {
    notes.push(`Auto-fail ${params.ability.toUpperCase()} save (${params.active_conditions.join(", ")})`);
    return {
      roll,
      disadvantage,
      modifier: totalMod,
      total: roll + totalMod,
      dc: params.dc,
      success: false,
      auto_fail: true,
      notes,
    };
  }

  if (proficient) notes.push(`Proficient in ${params.ability.toUpperCase()} saves (+${params.pc.proficiency_bonus})`);

  const total = roll + totalMod;
  return {
    roll,
    disadvantage,
    modifier: totalMod,
    total,
    dc: params.dc,
    success: total >= params.dc,
    auto_fail: false,
    notes,
  };
}

// ── Skill check resolution ──

export interface CheckResult {
  roll: number;
  ability: AbilityName;
  disadvantage: boolean;
  ability_mod: number;
  proficiency: number;
  total: number;
  notes: string[];
}

/** Standard 5e skill → ability mapping. */
const ABILITY_NAMES: Record<string, AbilityName> = {
  str: "str", strength: "str", dex: "dex", dexterity: "dex", con: "con", constitution: "con",
  int: "int", intelligence: "int", wis: "wis", wisdom: "wis", cha: "cha", charisma: "cha",
};

/** Spellcasting ability by class (5e). Null for classes without spellcasting. */
export const SPELLCASTING_ABILITY: Record<string, AbilityName> = {
  wizard: "int", artificer: "int", "eldritch knight": "int", "arcane trickster": "int",
  cleric: "wis", druid: "wis", ranger: "wis", monk: "wis",
  bard: "cha", sorcerer: "cha", warlock: "cha", paladin: "cha",
};

/** Spell attack bonus and save DC for a PC, from class and ability scores. */
export function spellcastingStats(pc: PC): { ability: AbilityName; attack_bonus: number; save_dc: number } | null {
  const ability =
    SPELLCASTING_ABILITY[(pc.subclass ?? "").toLowerCase()] ?? SPELLCASTING_ABILITY[(pc.class ?? "").toLowerCase()];
  if (!ability) return null;
  const mod = getAbilityMod(pc, ability);
  return { ability, attack_bonus: mod + pc.proficiency_bonus, save_dc: 8 + mod + pc.proficiency_bonus };
}

export const SKILL_ABILITIES: Record<string, AbilityName> = {
  athletics: "str",
  acrobatics: "dex",
  sleight_of_hand: "dex",
  stealth: "dex",
  arcana: "int",
  history: "int",
  investigation: "int",
  nature: "int",
  religion: "int",
  animal_handling: "wis",
  insight: "wis",
  medicine: "wis",
  perception: "wis",
  survival: "wis",
  deception: "cha",
  intimidation: "cha",
  performance: "cha",
  persuasion: "cha",
};

export function resolveCheck(params: {
  d20_roll: number;
  second_d20_roll?: number;
  /** A skill ("stealth", "sleight of hand") or an ability for a raw check ("str", "wisdom"). */
  skill: string;
  pc: PC;
  proficient_skills: Array<{ skill: string; ability: string; proficient: number }>;
  active_conditions: string[];
  has_advantage?: boolean;
}): CheckResult {
  const notes: string[] = [];
  const key = params.skill.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const rawAbility = ABILITY_NAMES[key];
  const ability = SKILL_ABILITIES[key] ?? rawAbility;
  if (!ability) {
    throw new Error(
      `Unknown skill "${params.skill}". Use a 5e skill (${Object.keys(SKILL_ABILITIES).join(", ")}) or an ability (str, dex, con, int, wis, cha).`,
    );
  }
  const abilityMod = getAbilityMod(params.pc, ability);

  let profBonus = 0;
  if (!rawAbility) {
    const skillProf = params.proficient_skills.find((s) => s.skill.toLowerCase() === key);
    if (skillProf) {
      profBonus = params.pc.proficiency_bonus * skillProf.proficient;
      notes.push(
        skillProf.proficient === 2
          ? `Expertise in ${key} (+${profBonus})`
          : `Proficient in ${key} (+${profBonus})`,
      );
    }
  } else {
    notes.push(`Raw ${ability.toUpperCase()} check`);
  }

  const disSources = withEffect(params.active_conditions, "check_disadvantage");
  let disadvantage = disSources.length > 0;
  let advantage = params.has_advantage ?? false;
  if (disadvantage) notes.push(`Disadvantage on ability checks (${disSources.join(", ")})`);
  if (advantage && disadvantage) {
    advantage = disadvantage = false;
    notes.push("Advantage and disadvantage cancel out → straight roll");
  }
  const roll = pickD20(params.d20_roll, params.second_d20_roll, advantage, disadvantage, notes);
  const penalty = exhaustionPenalty(params.active_conditions, notes);

  return {
    roll,
    ability,
    disadvantage,
    ability_mod: abilityMod,
    proficiency: profBonus,
    total: roll + abilityMod + profBonus + penalty,
    notes,
  };
}
