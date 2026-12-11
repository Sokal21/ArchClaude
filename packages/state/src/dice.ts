/**
 * Dice for everything the DM rolls (monsters, NPCs, hidden rolls).
 *
 * Players roll their own physical dice; this module exists so Claude never
 * "rolls" in its head — language models are not random and drift toward
 * convenient results. Uses crypto.randomInt; tests inject their own rng.
 */

import { randomInt } from "node:crypto";

/** Returns an integer in [1, sides]. */
export type Rng = (sides: number) => number;

export const cryptoRng: Rng = (sides) => randomInt(1, sides + 1);

export interface DiceRoll {
  expression: string;
  /** Every die rolled, grouped by term, e.g. [{die: "2d6", rolls: [3, 5]}]. */
  dice: { die: string; rolls: number[] }[];
  modifier: number;
  total: number;
  critical: boolean;
}

const TERM = /([+-])?\s*(?:(\d*)d(\d+)|(\d+))/gi;

/**
 * Rolls a dice expression like "2d6+3", "1d8 + 2d6 - 1" or "d20".
 * critical = true doubles the number of dice (not the modifier), per 5e.
 */
export function rollDice(expression: string, opts: { critical?: boolean; rng?: Rng } = {}): DiceRoll {
  const rng = opts.rng ?? cryptoRng;
  const expr = expression.replace(/\s+/g, "");
  if (!/^[+-]?(\d*d\d+|\d+)([+-](\d*d\d+|\d+))*$/i.test(expr)) {
    throw new Error(`Invalid dice expression "${expression}" (use e.g. "2d6+3")`);
  }
  const dice: DiceRoll["dice"] = [];
  let modifier = 0;
  let total = 0;
  for (const m of expr.matchAll(TERM)) {
    const sign = m[1] === "-" ? -1 : 1;
    if (m[3]) {
      const count = (m[2] ? parseInt(m[2], 10) : 1) * (opts.critical ? 2 : 1);
      const sides = parseInt(m[3], 10);
      if (count > 100 || sides < 1 || sides > 1000) throw new Error(`Unreasonable dice "${m[0]}"`);
      const rolls = Array.from({ length: count }, () => rng(sides));
      dice.push({ die: `${count}d${sides}`, rolls });
      total += sign * rolls.reduce((a, b) => a + b, 0);
    } else {
      modifier += sign * parseInt(m[4], 10);
    }
  }
  total += modifier;
  return { expression, dice, modifier, total: Math.max(0, total), critical: opts.critical ?? false };
}

/** One or two d20s (two when rolling with advantage or disadvantage). */
export function rollD20s(twice: boolean, rng: Rng = cryptoRng): [number, number | undefined] {
  return [rng(20), twice ? rng(20) : undefined];
}

export function formatRoll(r: DiceRoll): string {
  const parts = r.dice.map((d) => `${d.die}[${d.rolls.join(",")}]`);
  if (r.modifier) parts.push(String(Math.abs(r.modifier)));
  let s = parts.join(" + ");
  if (r.modifier < 0) s = s.replace(/ \+ (\d+)$/, " - $1");
  return `${s} = ${r.total}`;
}
