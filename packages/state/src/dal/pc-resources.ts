import type { Database } from "better-sqlite3";
import type { PCResource } from "@archclaude/shared";
import { resourceKey, type ResourceDef } from "../class-features.js";

/** Limited-use features (Lay on Hands, Channel Divinity, Ki...) per PC. */
export class PCResourceDAL {
  constructor(private db: Database) {}

  list(pcId: number): PCResource[] {
    return this.db.prepare("SELECT * FROM pc_resources WHERE pc_id = ? ORDER BY id").all(pcId) as PCResource[];
  }

  get(pcId: number, nameOrKey: string): PCResource | undefined {
    return this.db
      .prepare("SELECT * FROM pc_resources WHERE pc_id = ? AND key = ?")
      .get(pcId, resourceKey(nameOrKey)) as PCResource | undefined;
  }

  /**
   * Makes the PC's resources match these definitions: new ones start full,
   * existing ones keep what's spent (clamped to the new max), others go.
   */
  sync(pcId: number, defs: ResourceDef[]): void {
    this.db.transaction(() => {
      const existing = new Map(this.list(pcId).map((r) => [r.key, r]));
      for (const d of defs) {
        const prev = existing.get(d.key);
        if (prev) {
          const spent = prev.max - prev.current;
          this.db
            .prepare("UPDATE pc_resources SET name = ?, max = ?, current = ?, recharge = ? WHERE id = ?")
            .run(d.name, d.max, Math.max(0, Math.min(d.max, d.max - spent)), d.recharge, prev.id);
          existing.delete(d.key);
        } else {
          this.db
            .prepare("INSERT INTO pc_resources (pc_id, key, name, max, current, recharge) VALUES (?, ?, ?, ?, ?, ?)")
            .run(pcId, d.key, d.name, d.max, d.max, d.recharge);
        }
      }
      for (const stale of existing.values()) this.db.prepare("DELETE FROM pc_resources WHERE id = ?").run(stale.id);
    })();
  }

  /** Spends `amount` uses (or points, for pools like Lay on Hands). Throws if not enough. */
  use(pcId: number, nameOrKey: string, amount = 1): PCResource {
    const r = this.get(pcId, nameOrKey);
    if (!r) {
      const known = this.list(pcId).map((x) => x.name);
      throw new Error(`No resource "${nameOrKey}". Has: ${known.join(", ") || "none"}`);
    }
    if (!Number.isInteger(amount) || amount < 1) throw new Error("amount must be a positive integer");
    if (r.current < amount) throw new Error(`${r.name}: only ${r.current}/${r.max} left (needs ${amount})`);
    this.db.prepare("UPDATE pc_resources SET current = current - ? WHERE id = ?").run(amount, r.id);
    return this.get(pcId, r.key)!;
  }

  /** Short rest restores "short" resources; long rest restores all. Returns the ones that changed. */
  restore(pcId: number, rest: "short" | "long"): PCResource[] {
    const restored = this.list(pcId).filter((r) => r.current < r.max && (rest === "long" || r.recharge === "short"));
    for (const r of restored) this.db.prepare("UPDATE pc_resources SET current = max WHERE id = ?").run(r.id);
    return restored;
  }
}
