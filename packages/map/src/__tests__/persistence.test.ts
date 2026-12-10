import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MapStore } from "../map-store.js";
import type { MapEvent } from "../types.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("map persistence", () => {
  it("saves, lists and loads a map with terrain and tokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "archclaude-maps-"));
    dirs.push(dir);
    const a = new MapStore(() => {});
    a.createMap("Bridge", 10, 8, "combat-7");
    a.setTerrain([{ x: 2, y: 2, type: "wall" }]);
    a.placeToken({ label: "Bram", x: 1, y: 1, size: "medium", color: "#0a0", actor_kind: "pc", actor_id: 1 });
    a.saveMap(dir);

    const events: MapEvent[] = [];
    const b = new MapStore((e) => events.push(e));
    expect(b.listSavedMaps(dir)).toMatchObject([{ id: "combat-7", name: "Bridge" }]);
    const map = b.loadMap("combat-7", dir);
    expect(map.width).toBe(10);
    expect(map.tokens.size).toBe(1);
    expect([...map.terrain.values()][0].type).toBe("wall");
    expect(events.at(-1)?.type).toBe("map_sync");
  });

  it("rejects ids that could escape the maps folder", () => {
    const store = new MapStore(() => {});
    expect(() => store.loadMap("../secrets", "/tmp")).toThrow(/Invalid map id/);
  });
});
