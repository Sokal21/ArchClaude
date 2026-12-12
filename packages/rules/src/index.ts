export * from "./types.js";
export { loadSrd } from "./srd.js";
export { mergeHomebrew, loadHomebrewFile, HOMEBREW_FILE, type HomebrewResult } from "./homebrew.js";
export { sheetToMarkdown, updateSheetMarkdown, simpleLevelUp, buildFromMarkdown, characterSlug } from "./sheet-markdown.js";
export { resolveBuild, cleanBuild, pickedField, STANDARD_ARRAY, POINT_BUY_BUDGET, POINT_BUY_COST, ABILITY_NAMES } from "./builder.js";

import { loadSrd } from "./srd.js";
import { loadHomebrewFile, type HomebrewResult } from "./homebrew.js";
import type { Content } from "./types.js";

let srd: Content | undefined;

/** The SRD (loaded once) plus the campaign's homebrew character options. */
export function loadContent(campaignDir?: string): HomebrewResult {
  srd ??= loadSrd();
  return campaignDir ? loadHomebrewFile(srd, campaignDir) : { content: srd, errors: [] };
}
