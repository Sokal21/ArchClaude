/**
 * Decides when player actions should wake the DM.
 *
 * Players often act in bursts (an attack, then its damage; several players
 * declaring at once), so a turn starts after the queue has been quiet for
 * `quietMs`, or after `maxWaitMs` since the first new action. Each action
 * triggers at most once: if Claude leaves one unprocessed, it doesn't loop.
 */

export interface PendingAction {
  id: number;
  player_id: string;
  action_type: string;
  payload: unknown;
}

export class AutoTrigger {
  private seen = new Set<number>();
  private firstNewAt: number | null = null;
  private lastNewAt: number | null = null;
  private lastCount = 0;

  constructor(private quietMs = 5000, private maxWaitMs = 15000) {}

  /** Marks actions as already known (e.g. pending ones at startup the DM hasn't seen). */
  markSeen(ids: number[]): void {
    for (const id of ids) this.seen.add(id);
  }

  /**
   * Call on every poll with the pending actions. Returns the new actions to
   * hand to Claude when it's time to trigger, else null.
   */
  poll(pending: PendingAction[], now: number): PendingAction[] | null {
    const fresh = pending.filter((a) => !this.seen.has(a.id));
    if (fresh.length === 0) {
      this.firstNewAt = this.lastNewAt = null;
      this.lastCount = 0;
      return null;
    }
    if (this.firstNewAt === null) this.firstNewAt = now;
    if (fresh.length !== this.lastCount) {
      this.lastNewAt = now;
      this.lastCount = fresh.length;
    }
    const quiet = now - (this.lastNewAt ?? now) >= this.quietMs;
    const waitedTooLong = now - this.firstNewAt >= this.maxWaitMs;
    if (!quiet && !waitedTooLong) return null;
    this.markSeen(fresh.map((a) => a.id));
    this.firstNewAt = this.lastNewAt = null;
    this.lastCount = 0;
    return fresh;
  }
}

/** One line per action for the [AUTO] prompt. */
export function describeAction(a: PendingAction): string {
  const p = (a.payload ?? {}) as Record<string, unknown>;
  const text = p.text ?? p.description ?? p.spell ?? "";
  if (a.action_type.startsWith("resolved_")) {
    return `#${a.id} ${a.player_id}: ${a.action_type} (already applied by the Player UI — narrate, don't re-apply)`;
  }
  return `#${a.id} ${a.player_id} [${a.action_type}]${text ? `: ${String(text).slice(0, 200)}` : ""}`;
}

export function autoPrompt(actions: PendingAction[]): string {
  return [
    "[AUTO] Players acted in the Player UI:",
    ...actions.map(describeAction),
    "",
    "Call get_pending_actions, resolve and narrate them (broadcast_narration), mark them processed, and keep the game going until you need a roll or decision from a player or the DM.",
  ].join("\n");
}
