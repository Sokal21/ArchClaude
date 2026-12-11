import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Table, TableError, listCampaigns, isKnownCampaign, slugify, type PublicTable } from "../table.js";

const bram = { id: 1, name: "Bram" };
const miravel = { id: 2, name: "Miravel" };

describe("Table", () => {
  let dir: string;
  let file: string;
  let views: PublicTable[];
  let table: Table;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "table-"));
    file = join(dir, ".archclaude", "table.json");
    views = [];
    table = new Table(file, "/campaigns/a", (v) => views.push(v));
  });

  it("starts closed and refuses seats until the DM opens it", () => {
    expect(table.status).toBe("closed");
    expect(() => table.claim(bram, "Ana")).toThrow(TableError);
    table.open();
    expect(table.view().status).toBe("open");
  });

  it("seats one player per character and hands back a secret token", () => {
    table.open();
    const token = table.claim(bram, "Ana");
    expect(table.seatOf(token)?.pc_name).toBe("Bram");
    expect(() => table.claim(bram, "Beto")).toThrow(/Ana/);
    // The public view and the file never carry the token
    expect(JSON.stringify(table.view())).not.toContain(token);
    expect(readFileSync(file, "utf-8")).not.toContain(token);
  });

  it("moves a phone to another character instead of seating it twice", () => {
    table.open();
    const t1 = table.claim(bram, "Ana");
    const t2 = table.claim(miravel, "Ana", t1);
    expect(table.seatOf(t1)).toBeUndefined();
    expect(table.view().seats.map((s) => s.pc_name)).toEqual(["Miravel"]);
    expect(table.seatOf(t2)?.pc_name).toBe("Miravel");
  });

  it("requires a name", () => {
    table.open();
    expect(() => table.claim(bram, "   ")).toThrow(/nombre/);
  });

  it("frees seats on release and when the DM kicks", () => {
    table.open();
    const t = table.claim(bram, "Ana");
    table.claim(miravel, "Beto");
    expect(table.release(t)).toBe(true);
    expect(table.kick(2)).toBe(true);
    expect(table.view().seats).toEqual([]);
  });

  it("keeps seats across a restart and when closing, but not across campaigns", () => {
    table.open();
    const t = table.claim(bram, "Ana");
    table.close();
    const again = new Table(file, "/campaigns/a");
    expect(again.status).toBe("closed");
    expect(again.seatOf(t)?.player).toBe("Ana");
    const other = new Table(file, "/campaigns/b");
    expect(other.view().seats).toEqual([]);
    again.setCampaign("/campaigns/c");
    expect(again.view()).toMatchObject({ status: "closed", seats: [] });
  });

  it("publishes every change", () => {
    table.open();
    table.claim(bram, "Ana");
    expect(views.map((v) => v.status)).toEqual(["open", "open"]);
    expect(views[1].seats[0]).toEqual({ pc_id: 1, pc_name: "Bram", player: "Ana" });
  });
});

describe("campaigns", () => {
  it("lists campaign folders under campaigns/ and examples/ by name", () => {
    const root = mkdtempSync(join(tmpdir(), "repo-"));
    for (const [d, name] of [["examples/starter", "The Hollow Wood"], ["campaigns/mine", "Aguas Negras"]]) {
      mkdirSync(join(root, d), { recursive: true });
      writeFileSync(join(root, d, "campaign.json"), JSON.stringify({ name }));
    }
    mkdirSync(join(root, "campaigns", "not-a-campaign"), { recursive: true });
    const list = listCampaigns(root);
    expect(list.map((c) => [c.name, c.rel])).toEqual([["Aguas Negras", "campaigns/mine"], ["The Hollow Wood", "examples/starter"]]);
    expect(isKnownCampaign(root, join(root, "campaigns", "mine"))).toBe(true);
    expect(isKnownCampaign(root, "/etc")).toBe(false);
  });

  it("slugifies names for folders", () => {
    expect(slugify("La Cripta del Rey Óscar!")).toBe("la-cripta-del-rey-oscar");
    expect(slugify("../..")).toBe("");
  });
});
