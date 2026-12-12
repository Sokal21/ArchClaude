/**
 * A finished sheet as a character dossier (characters/<slug>.md): structured
 * frontmatter the indexer reads (abilities, saves, weapons, slots…) plus a
 * readable body for the DM and Claude. The build is kept in the frontmatter so
 * leveling up can replay it through the same engine.
 */

import matter from "gray-matter";
import type { Build, Sheet } from "./types.js";
import { ABILITIES } from "./types.js";

const signed = (n: number) => (n >= 0 ? `+${n}` : `${n}`);
const firstParagraph = (s: string, max = 280) => {
  const p = s.split("\n").find((l) => l.trim()) ?? "";
  return p.length > max ? `${p.slice(0, max - 1).trimEnd()}…` : p;
};

export function characterSlug(name: string): string {
  return name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "pc";
}

export function sheetToMarkdown(sheet: Sheet, build: Build): string {
  const fm: Record<string, unknown> = {
    name: sheet.name,
    player_name: sheet.player ?? "",
    class: sheet.class,
    subclass: sheet.subclass ?? null,
    level: sheet.level,
    race: sheet.subrace ?? sheet.race,
    background: sheet.background,
    alignment: sheet.alignment ?? null,
    max_hp: sheet.maxHp,
    hit_die: sheet.hitDie,
    ac: sheet.ac,
    initiative_bonus: sheet.initiative,
    speed_walk: sheet.speed,
    proficiency_bonus: sheet.proficiencyBonus,
    abilities: sheet.abilities,
    saves: sheet.saveProficiencies.map((a) => `${a.toUpperCase()} ${signed(sheet.saves[a])}`),
    resistances: sheet.resistances,
    immunities: [],
    senses: sheet.darkvision ? [`darkvision ${sheet.darkvision}`] : [],
    weapons: sheet.weapons.map((w) => ({
      name: w.name,
      damage: w.damageBonus ? `${w.damage}${signed(w.damageBonus)}` : w.damage,
      damage_type: w.damageType,
      properties: [...w.properties, ...(w.range ? [`range ${w.range[0]}/${w.range[1]}`] : [])],
      to_hit: w.toHit,
    })),
    created_with: "archclaude-rules",
    build,
  };
  if (sheet.spellcasting && Object.keys(sheet.spellcasting.slots).length) fm.spell_slots = sheet.spellcasting.slots;
  // gray-matter's YAML dumper rejects undefined.
  const clean = JSON.parse(JSON.stringify(fm));

  const p = sheet.personality ?? {};
  const lines: string[] = [];
  lines.push(`# ${sheet.name}`, "");
  const who = `${sheet.subrace ?? sheet.race} ${sheet.class.toLowerCase()}${sheet.subclass ? ` (${sheet.subclass})` : ""} de nivel ${sheet.level}, ${sheet.background.toLowerCase()}.`;
  lines.push(p.backstory?.trim() ? `${who} ${p.backstory.trim()}` : who, "");
  if (p.appearance?.trim()) lines.push(`**Apariencia:** ${p.appearance.trim()}`, "");

  lines.push("## Ability Scores");
  lines.push(`| ${ABILITIES.map((a) => a.toUpperCase()).join(" | ")} |`);
  lines.push(`|${ABILITIES.map(() => "-----").join("|")}|`);
  lines.push(`| ${ABILITIES.map((a) => `${sheet.abilities[a]} (${signed(sheet.modifiers[a])})`).join(" | ")} |`, "");

  lines.push(`**CA** ${sheet.ac} (${sheet.acSource}) · **PG** ${sheet.maxHp} (${sheet.level}${sheet.hitDie}) · **Velocidad** ${sheet.speed} ft · **Iniciativa** ${signed(sheet.initiative)} · **Percepción pasiva** ${sheet.passivePerception}`, "");

  const skills = sheet.skills.filter((s) => s.proficient);
  lines.push("## Proficiencies");
  lines.push(`- **Saving Throws:** ${sheet.saveProficiencies.map((a) => `${a.toUpperCase()} ${signed(sheet.saves[a])}`).join(", ") || "—"}`);
  lines.push(`- **Skills:** ${skills.map((s) => `${s.name} (${signed(s.bonus)}${s.proficient === 2 ? "*" : ""})`).join(", ") || "—"}`);
  if (skills.some((s) => s.proficient === 2)) lines.push("- *Expertise (doubled proficiency bonus)");
  lines.push(`- **Armor:** ${sheet.proficiencies.armor.join(", ") || "—"}`);
  lines.push(`- **Weapons:** ${sheet.proficiencies.weapons.join(", ") || "—"}`);
  lines.push(`- **Tools:** ${sheet.proficiencies.tools.join(", ") || "—"}`);
  lines.push(`- **Languages:** ${sheet.languages.join(", ") || "—"}`);
  if (sheet.resistances.length) lines.push(`- **Resistances:** ${sheet.resistances.join(", ")}`);
  if (sheet.darkvision) lines.push(`- **Darkvision:** ${sheet.darkvision} ft`);
  lines.push("");

  lines.push("## Features");
  for (const f of sheet.features) lines.push(`- **${f.name}** (${f.source}): ${firstParagraph(f.desc)}`);
  lines.push("");

  const sc = sheet.spellcasting;
  if (sc) {
    lines.push("## Spells");
    lines.push(`- **Ability:** ${sc.ability.toUpperCase()} · **Save DC** ${sc.saveDc} · **Attack** ${signed(sc.attackBonus)}`);
    if (Object.keys(sc.slots).length) lines.push(`- **Slots:** ${Object.entries(sc.slots).map(([l, n]) => `${l}º ×${n}`).join(", ")}`);
    if (sc.cantrips.length) lines.push(`- **Cantrips:** ${sc.cantrips.join(", ")}`);
    if (sc.spells.length) lines.push(`- **${sc.preparedMax !== undefined ? "Spellbook / prepared" : "Known"}:** ${sc.spells.join(", ")}`);
    if (sc.preparedMax !== undefined) lines.push(`- **Prepares** ${sc.preparedMax} per day`);
    if (sc.alwaysPrepared.length) lines.push(`- **Always prepared:** ${sc.alwaysPrepared.join(", ")}`);
    lines.push("");
  }

  lines.push("## Equipment");
  const weaponNames = new Set(sheet.weapons.map((w) => w.name));
  for (const w of sheet.weapons) {
    const qty = sheet.equipment.find((e) => e.name === w.name)?.qty ?? 1;
    const props = [...w.properties, ...(w.range ? [`range ${w.range[0]}/${w.range[1]}`] : [])].join(", ");
    lines.push(`- ${qty > 1 ? `${qty}× ` : ""}${w.name} (${w.damage}${w.damageBonus ? signed(w.damageBonus) : ""} ${w.damageType}${props ? `, ${props}` : ""})`);
  }
  for (const e of sheet.equipment) if (!weaponNames.has(e.name)) lines.push(`- ${e.qty > 1 ? `${e.qty}× ` : ""}${e.name}`);
  lines.push("");

  const personality: [string, string | undefined][] = [
    ["Rasgos de personalidad", p.traits], ["Ideales", p.ideals], ["Vínculos", p.bonds], ["Defectos", p.flaws],
  ];
  if (personality.some(([, v]) => v?.trim())) {
    lines.push("## Personality");
    for (const [label, v] of personality) if (v?.trim()) lines.push(`- **${label}:** ${v.trim()}`);
    lines.push("");
  }

  return matter.stringify(lines.join("\n"), clean);
}
