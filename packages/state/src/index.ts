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
export { PCDAL, type DamageOutcome } from "./dal/pcs.js";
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

// Rules calculator
export {
  abilityModifier, getAbilityMod, getAbilityScore,
  resolveAttack, resolveDamage, resolveSave, resolveCheck,
  parseConditions, hasAttackDisadvantage, hasAttacksAgainstAdvantage, exhaustionLevel,
  CONDITION_EFFECTS, SKILL_ABILITIES, SPELLCASTING_ABILITY, spellcastingStats,
} from "./rules-calculator.js";
