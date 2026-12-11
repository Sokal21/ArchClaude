/**
 * Condition list helpers shared by PCs and monster instances.
 *
 * Conditions are strings: "prone", "poisoned:3" (3 rounds left, ticked at the
 * start of the creature's turn), "exhaustion-2". All exhaustion entries share
 * one key, so applying "exhaustion-3" replaces "exhaustion-2".
 */

export function conditionKey(condition: string): string {
  const name = condition.split(":")[0].trim().toLowerCase();
  return /^exhaust/.test(name) ? "exhaustion" : name;
}

export function hasCondition(list: string[] | null | undefined, name: string): boolean {
  const key = conditionKey(name);
  return (list ?? []).some((c) => conditionKey(c) === key);
}

/** Adds a condition, replacing any existing entry with the same key. */
export function withCondition(list: string[] | null | undefined, condition: string): string[] {
  const key = conditionKey(condition);
  const normalized = condition.trim().toLowerCase();
  return [...(list ?? []).filter((c) => conditionKey(c) !== key), normalized];
}

export function withoutCondition(list: string[] | null | undefined, name: string): string[] {
  const key = conditionKey(name);
  return (list ?? []).filter((c) => conditionKey(c) !== key);
}

/** Decrements "name:N" durations; N <= 1 expires. Others are permanent until removed. */
export function tickConditionList(list: string[] | null | undefined): { removed: string[]; remaining: string[] } {
  const removed: string[] = [];
  const remaining: string[] = [];
  for (const condition of list ?? []) {
    const parts = condition.split(":");
    const duration = parts.length === 2 ? Number(parts[1]) : NaN;
    if (Number.isInteger(duration)) {
      if (duration <= 1) removed.push(parts[0]);
      else remaining.push(`${parts[0]}:${duration - 1}`);
    } else {
      remaining.push(condition);
    }
  }
  return { removed, remaining };
}
