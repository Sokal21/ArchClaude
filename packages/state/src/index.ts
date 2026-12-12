/**
 * @archclaude/state — Campaign state DAL + event log + markdown indexer.
 *
 * This package owns all SQLite access. No other package should import
 * better-sqlite3 directly. All reads and writes go through typed DAL
 * modules that serialize/deserialize JSON columns automatically.
 */

export { CampaignDB } from "./db.js";
export { migrate } from "./migrate.js";
export { indexCampaign } from "./indexer.js";
export { loadSeedsAndSecrets } from "./seed-secret-loader.js";
export { buildEntityTagger } from "./entity-tagger.js";
export { generateQueryVariants, buildFTS5Query } from "./query-rewrite.js";
export { buildSecretFilter } from "./secret-filter.js";
export { evaluateSeeds } from "./seed-evaluator.js";

// DAL modules
export { CampaignDAL } from "./dal/campaign.js";
export { SessionDAL } from "./dal/sessions.js";
export { PCDAL, effectiveMaxHp, type DamageOutcome, type DeathSaveOutcome } from "./dal/pcs.js";
export { conditionKey, hasCondition, withCondition, withoutCondition } from "./dal/conditions.js";
export { NPCDAL } from "./dal/npcs.js";
export { CombatDAL } from "./dal/combats.js";
export { LocationDAL } from "./dal/locations.js";
export { FactionDAL } from "./dal/factions.js";
export { QuestDAL } from "./dal/quests.js";
export { ClockDAL } from "./dal/clock.js";
export { InventoryDAL } from "./dal/inventory.js";
export { SeedDAL } from "./dal/seeds.js";
export { SecretDAL } from "./dal/secrets.js";
export { MemoryDAL } from "./dal/memory.js";
export { EventDAL } from "./dal/events.js";
export { ActionQueueDAL } from "./dal/action-queue.js";
export { PCEquipmentDAL } from "./dal/pc-equipment.js";
export { PCResourceDAL } from "./dal/pc-resources.js";
export { hitDiceLeft } from "./dal/pcs.js";
export { HIT_DIE, classResources, resourceKey, type ResourceDef } from "./class-features.js";
export {
  parseStatBlock, loadMonsterTemplate, parseDamageList, parseAttack, parseSaveAction, srdCacheDir,
  type RawStatBlock, type ParsedStatBlock,
} from "./stat-block.js";

// Rules calculator
export {
  abilityModifier, getAbilityMod, getAbilityScore,
  resolveAttack, resolveDamage, resolveSave, resolveCheck,
  parseConditions, hasAttackDisadvantage, hasAttacksAgainstAdvantage, exhaustionLevel,
  CONDITION_EFFECTS, SKILL_ABILITIES, SPELLCASTING_ABILITY, spellcastingStats,
  resolveRawSave, exhaustionEffects, incapacitatingConditions, defaultWithin5ft, COVER_AC_BONUS,
  type Cover, type AttackResult, type DamageResult, type SaveResult, type CheckResult,
} from "./rules-calculator.js";

// Dice (DM/monster rolls) and the combat engine
export { rollDice, rollD20s, formatRoll, cryptoRng, type Rng, type DiceRoll } from "./dice.js";
export {
  CombatEngine, damageLines,
  type TargetRef, type TargetKind, type Combatant, type DamagePart, type DamageReport,
  type MonsterAttackReport, type AreaTargetInput, type AreaTargetReport,
} from "./combat-engine.js";
export { parsePCSheet, type ParsedSheet } from "./pc-sheet-parser.js";
