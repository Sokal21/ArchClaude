/**
 * Class data the engine tracks (5e 2014 PHB): hit dice and limited-use
 * features that recharge on a rest. Sheets can add or override resources
 * with a frontmatter `resources:` list (racial features, feats, items).
 */

export const HIT_DIE: Record<string, string> = {
  barbarian: "d12",
  fighter: "d10", paladin: "d10", ranger: "d10",
  artificer: "d8", bard: "d8", cleric: "d8", druid: "d8", monk: "d8", rogue: "d8", warlock: "d8",
  sorcerer: "d6", wizard: "d6",
};

export interface ResourceDef {
  key: string;
  name: string;
  max: number;
  recharge: "short" | "long";
}

export function resourceKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

const mod = (score: number) => Math.floor((score - 10) / 2);

/** Default limited-use features for a class and level. */
export function classResources(cls: string | null, level: number, abilities: { cha: number }): ResourceDef[] {
  const c = (cls ?? "").toLowerCase();
  const r = (name: string, max: number, recharge: "short" | "long"): ResourceDef => ({ key: resourceKey(name), name, max, recharge });
  const out: ResourceDef[] = [];
  switch (c) {
    case "paladin":
      out.push(r("Lay on Hands", 5 * level, "long"), r("Divine Sense", Math.max(1, 1 + mod(abilities.cha)), "long"));
      if (level >= 3) out.push(r("Channel Divinity", 1, "short"));
      break;
    case "cleric":
      if (level >= 2) out.push(r("Channel Divinity", level >= 18 ? 3 : level >= 6 ? 2 : 1, "short"));
      break;
    case "wizard":
      out.push(r("Arcane Recovery", 1, "long"));
      break;
    case "fighter":
      out.push(r("Second Wind", 1, "short"));
      if (level >= 2) out.push(r("Action Surge", level >= 17 ? 2 : 1, "short"));
      if (level >= 9) out.push(r("Indomitable", level >= 17 ? 3 : level >= 13 ? 2 : 1, "long"));
      break;
    case "monk":
      if (level >= 2) out.push(r("Ki", level, "short"));
      break;
    case "sorcerer":
      if (level >= 2) out.push(r("Sorcery Points", level, "long"));
      break;
    case "bard":
      out.push(r("Bardic Inspiration", Math.max(1, mod(abilities.cha)), level >= 5 ? "short" : "long"));
      break;
    case "druid":
      if (level >= 2) out.push(r("Wild Shape", 2, "short"));
      break;
    case "barbarian":
      out.push(r("Rage", level >= 20 ? 99 : level >= 17 ? 6 : level >= 12 ? 5 : level >= 6 ? 4 : level >= 3 ? 3 : 2, "long"));
      break;
  }
  return out;
}

/** `resources: [{name: "Hellish Rebuke", max: 1, recharge: long}]` from frontmatter. */
export function parseResourceList(raw: unknown): ResourceDef[] {
  if (!Array.isArray(raw)) return [];
  const out: ResourceDef[] = [];
  for (const item of raw as Record<string, unknown>[]) {
    if (!item || typeof item.name !== "string" || typeof item.max !== "number") continue;
    out.push({
      key: resourceKey(item.name),
      name: item.name,
      max: item.max,
      recharge: String(item.recharge ?? "long").toLowerCase().startsWith("short") ? "short" : "long",
    });
  }
  return out;
}

/** Class defaults with sheet entries added or overriding by key. */
export function mergeResources(defaults: ResourceDef[], fromSheet: ResourceDef[]): ResourceDef[] {
  const byKey = new Map(defaults.map((d) => [d.key, d]));
  for (const s of fromSheet) byKey.set(s.key, s);
  return [...byKey.values()];
}
