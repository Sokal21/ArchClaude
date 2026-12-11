/**
 * Integration tests for the Campaign State MCP server.
 *
 * Spawns a real MCP server process, connects via StdioClientTransport,
 * calls tools, and asserts results. This verifies the full stack:
 * MCP protocol → tool handler → DAL → SQLite → response.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const SERVER_PATH = join(import.meta.dirname, "..", "..", "dist", "index.js");
const CLI_PATH = join(import.meta.dirname, "..", "..", "..", "cli", "dist", "index.js");

let client: Client;
let transport: StdioClientTransport;
let tmpDir: string;

beforeAll(async () => {
  // Create a temp campaign with content
  tmpDir = join(mkdtempSync(join(tmpdir(), "mcp-integ-")), "campaign");
  mkdirSync(join(tmpDir, "characters"), { recursive: true });
  mkdirSync(join(tmpDir, "npcs"), { recursive: true });
  mkdirSync(join(tmpDir, "locations"), { recursive: true });

  writeFileSync(
    join(tmpDir, "characters", "test_pc.md"),
    `---
name: TestHero
player_name: Player1
class: Fighter
level: 5
max_hp: 44
ac: 18
initiative_bonus: 2
---

# TestHero

A brave fighter.
`,
  );

  writeFileSync(
    join(tmpDir, "npcs", "test_npc.md"),
    `---
name: TestVillain
role: BBEG
status: alive
---

# TestVillain

The antagonist.
`,
  );

  writeFileSync(
    join(tmpDir, "locations", "test_town.md"),
    `---
name: TestTown
type: city
status: visited
---

# TestTown

A small town.
`,
  );

  // Initialize the campaign (creates DB, indexes content)
  execFileSync("node", [CLI_PATH, "init", tmpDir], { timeout: 15000 });

  // Spawn the MCP server
  transport = new StdioClientTransport({
    command: "node",
    args: [SERVER_PATH, "--campaign", tmpDir],
    stderr: "pipe",
  });

  client = new Client({ name: "test-client", version: "1.0" });
  await client.connect(transport);
}, 30000);

afterAll(async () => {
  await client.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("State MCP integration", () => {
  it("lists tools", async () => {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("list_pcs");
    expect(names).toContain("start_session");
    expect(names).toContain("recall_memory");
    expect(names).toContain("start_combat");
    expect(names.length).toBeGreaterThan(30);
  });

  it("list_pcs returns indexed PCs", async () => {
    const result = await client.callTool({ name: "list_pcs", arguments: {} });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const pcs = JSON.parse(text);
    expect(pcs).toHaveLength(1);
    expect(pcs[0].name).toBe("TestHero");
    expect(pcs[0].class).toBe("Fighter");
  });

  it("get_pc returns full PC data", async () => {
    const result = await client.callTool({
      name: "get_pc",
      arguments: { name: "TestHero" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const pc = JSON.parse(text);
    expect(pc.max_hp).toBe(44);
    expect(pc.ac).toBe(18);
    expect(pc.level).toBe(5);
  });

  it("start_session creates a session", async () => {
    const result = await client.callTool({ name: "start_session", arguments: {} });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain("Session 1 started");
  });

  it("apply_damage reduces HP", async () => {
    const result = await client.callTool({
      name: "apply_damage",
      arguments: { target: "TestHero", amount: 10, damage_type: "slashing" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain("34/44"); // 44 - 10

    // Verify via get_pc
    const pcResult = await client.callTool({
      name: "get_pc",
      arguments: { name: "TestHero" },
    });
    const pc = JSON.parse(
      (pcResult.content as Array<{ type: string; text: string }>)[0].text,
    );
    expect(pc.current_hp).toBe(34);
  });

  it("apply_healing restores HP", async () => {
    await client.callTool({
      name: "apply_healing",
      arguments: { target: "TestHero", amount: 5 },
    });
    const pcResult = await client.callTool({
      name: "get_pc",
      arguments: { name: "TestHero" },
    });
    const pc = JSON.parse(
      (pcResult.content as Array<{ type: string; text: string }>)[0].text,
    );
    expect(pc.current_hp).toBe(39); // 34 + 5
  });

  it("combat lifecycle: start → add → initiative → advance → end", async () => {
    // Start combat
    const startResult = await client.callTool({
      name: "start_combat",
      arguments: { intensity: "normal", narrative_context: "Test fight" },
    });
    expect(
      (startResult.content as Array<{ type: string; text: string }>)[0].text,
    ).toContain("Combat #");

    // Add combatant
    const addResult = await client.callTool({
      name: "add_combatant",
      arguments: { display_name: "Goblin 1", max_hp: 7, ac: 15 },
    });
    const addText = (addResult.content as Array<{ type: string; text: string }>)[0].text;
    expect(addText).toContain("Goblin 1");

    // Get combat state
    const stateResult = await client.callTool({
      name: "get_combat_state",
      arguments: {},
    });
    const state = JSON.parse(
      (stateResult.content as Array<{ type: string; text: string }>)[0].text,
    );
    expect(state.round).toBe(1);

    // End combat
    const endResult = await client.callTool({
      name: "end_combat",
      arguments: { outcome: "victory" },
    });
    expect(
      (endResult.content as Array<{ type: string; text: string }>)[0].text,
    ).toContain("victory");
  });

  it("recall_memory searches indexed content", async () => {
    const result = await client.callTool({
      name: "recall_memory",
      arguments: { query: "brave fighter" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain("TestHero");
  });

  it("NPC tools work", async () => {
    const result = await client.callTool({
      name: "get_npc",
      arguments: { name: "TestVillain" },
    });
    const npc = JSON.parse(
      (result.content as Array<{ type: string; text: string }>)[0].text,
    );
    expect(npc.role).toBe("BBEG");
  });

  it("location tools work", async () => {
    const result = await client.callTool({
      name: "get_location",
      arguments: { name: "TestTown" },
    });
    const loc = JSON.parse(
      (result.content as Array<{ type: string; text: string }>)[0].text,
    );
    expect(loc.type).toBe("city");
  });

  it("death saves track correctly", async () => {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    // Exactly to 0 (39 HP left): unconscious, not massive damage
    expect(text(await client.callTool({
      name: "apply_damage",
      arguments: { target: "TestHero", amount: 39, damage_type: "bludgeoning" },
    }))).toContain("unconscious");

    expect(text(await client.callTool({ name: "death_save", arguments: { name: "TestHero", d20: 12 } }))).toContain("1 success");
    expect(text(await client.callTool({ name: "death_save", arguments: { name: "TestHero", d20: 1 } }))).toContain("2 failure");

    // Healing wakes them up and resets the counters
    await client.callTool({ name: "apply_healing", arguments: { target: "TestHero", amount: 44 } });
    const pc = JSON.parse(text(await client.callTool({ name: "get_pc", arguments: { name: "TestHero" } })));
    expect(pc.death_save_failures).toBe(0);
    expect(pc.conditions_json).not.toContain("unconscious");
  });

  it("long_rest restores full HP", async () => {
    // Damage first
    await client.callTool({
      name: "apply_damage",
      arguments: { target: "TestHero", amount: 20, damage_type: "slashing" },
    });

    await client.callTool({
      name: "long_rest",
      arguments: { name: "TestHero" },
    });

    const pcResult = await client.callTool({
      name: "get_pc",
      arguments: { name: "TestHero" },
    });
    const pc = JSON.parse(
      (pcResult.content as Array<{ type: string; text: string }>)[0].text,
    );
    expect(pc.current_hp).toBe(44);
  });

  it("get_recent_events returns logged events", async () => {
    const result = await client.callTool({
      name: "get_recent_events",
      arguments: { limit: 100 },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain("combat_started");
  });
  it("start_combat closes a leftover combat; advance_turn skips defeated monsters", async () => {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    await client.callTool({ name: "start_combat", arguments: {} });
    const second = text(await client.callTool({ name: "start_combat", arguments: {} }));
    expect(second).toContain("Closed 1 combat");

    const ids: number[] = [];
    for (const name of ["Orc A", "Orc B"]) {
      const t = text(await client.callTool({
        name: "add_combatant",
        arguments: { display_name: name, max_hp: 10, ac: 13, resistances: ["Fire"] },
      }));
      ids.push(Number(t.match(/ID: (\d+)/)![1]));
    }
    const pc = JSON.parse(text(await client.callTool({ name: "get_pc", arguments: { name: "TestHero" } })));
    await client.callTool({
      name: "set_initiative",
      arguments: { order: [
        { actor_kind: "pc", actor_id: pc.id, init: 20 },
        { actor_kind: "npc_instance", actor_id: ids[0], init: 15 },
        { actor_kind: "npc_instance", actor_id: ids[1], init: 10 },
      ] },
    });
    await client.callTool({ name: "apply_damage", arguments: { target: "Orc A", amount: 10, damage_type: "slashing" } });

    const next = text(await client.callTool({ name: "advance_turn", arguments: {} }));
    expect(next).toContain("Orc B");
    expect(next).toContain("Skipped");

    const dmg = text(await client.callTool({
      name: "apply_damage",
      arguments: { target: "Orc B", amount: 8, damage_type: "fire" },
    }));
    expect(dmg).toContain("takes 4 damage");

    await client.callTool({ name: "end_combat", arguments: { outcome: "victory" } });
  });
  it("state-changing tools are written to the event log", async () => {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    await client.callTool({ name: "apply_damage", arguments: { target: "TestHero", amount: 3, damage_type: "piercing" } });
    await client.callTool({ name: "apply_healing", arguments: { target: "TestHero", amount: 3 } });
    await client.callTool({ name: "apply_damage", arguments: { target: "Nobody", amount: 3, damage_type: "piercing" } });
    const recent = text(await client.callTool({ name: "get_recent_events", arguments: { limit: 5 } }));
    expect(recent).toContain("damage_dealt");
    expect(recent).toContain("healing_applied");
    expect(recent).not.toContain("Nobody");
  });
  it("monster_attack, area_effect and advance_turn run the rules end to end", async () => {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    await client.callTool({ name: "start_combat", arguments: {} });
    for (const name of ["Wolf 1", "Wolf 2"]) {
      await client.callTool({ name: "add_combatant", arguments: { display_name: name, max_hp: 11, ac: 13 } });
    }
    const atk = text(await client.callTool({
      name: "monster_attack",
      arguments: { attacker: "Wolf 1", target: "TestHero", attack_name: "Bite", to_hit: 4, damage: "2d4+2", damage_type: "piercing" },
    }));
    expect(atk).toMatch(/Wolf 1 → TestHero \(Bite\): d20 \d+ \+ 4 = \d+ vs AC \d+/);

    const area = text(await client.callTool({
      name: "area_effect",
      arguments: {
        targets: [{ name: "Wolf 1", save_bonus: 2 }, { name: "Wolf 2", save_bonus: 2 }],
        ability: "dex", dc: 13, damage_total: 30, damage_type: "fire", half_on_save: true,
      },
    }));
    expect(area).toContain("Wolf 1:");
    expect(area).toContain("Wolf 2:");

    const err = await client.callTool({
      name: "area_effect",
      arguments: { targets: [{ name: "TestHero" }], ability: "dex", dc: 13, damage_total: 5, damage_type: "fire" },
    });
    expect((err as { isError?: boolean }).isError).toBe(true);
    expect(text(err)).toContain("Ask TestHero");

    const pcAttack = await client.callTool({
      name: "monster_attack",
      arguments: { attacker: "TestHero", target: "Wolf 1", attack_name: "Sword", to_hit: 5, damage: "1d8", damage_type: "slashing" },
    });
    expect(text(pcAttack)).toContain("players roll their own");

    await client.callTool({ name: "end_combat", arguments: { outcome: "victory" } });
  });
  it("add_combatant with a template stores the stat block; monster_attack and area_effect need no numbers", async () => {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    mkdirSync(join(tmpDir, "homebrew"), { recursive: true });
    writeFileSync(join(tmpDir, "homebrew", "monsters.json"), JSON.stringify([{
      slug: "homebrew:ash-hound", name: "Ash Hound", armor_class: 13, hit_points: 22,
      strength: 14, dexterity: 15, constitution: 13, intelligence: 3, wisdom: 12, charisma: 6, dexterity_save: 4,
      damage_immunities: "fire",
      actions: [
        { name: "Bite", desc: "Melee Weapon Attack: +4 to hit, reach 5 ft., one target. Hit: 7 (2d4 + 2) piercing damage plus 3 (1d6) fire damage." },
        { name: "Ash Breath (Recharge 6)", desc: "The hound exhales ash in a 15-foot cone. Each creature in that area must make a DC 11 Constitution saving throw, taking 7 (2d6) fire damage on a failed save, or half as much damage on a successful one." },
      ],
    }]));
    await client.callTool({ name: "start_combat", arguments: {} });
    const added = text(await client.callTool({
      name: "add_combatant", arguments: { display_name: "Hound", template_key: "homebrew:ash-hound", count: 2 },
    }));
    expect(added).toContain("Added Hound 1 (HP: 22, AC: 13");
    expect(added).toContain("Added Hound 2");
    expect(added).toContain("Attack Bite: +4, 2d4+2 piercing + 1d6 fire");
    expect(added).toContain("Save action Ash Breath: DC 11 CON, 2d6 fire (half on save) [recharge 6]");

    const atk = text(await client.callTool({
      name: "monster_attack", arguments: { attacker: "Hound 1", target: "TestHero", attack_name: "bite" },
    }));
    expect(atk).toMatch(/Hound 1 → TestHero \(bite\): d20 \d+ \+ 4/);

    const breath = await client.callTool({
      name: "area_effect", arguments: { source: "Hound 1", action: "ash breath", targets: [{ name: "Hound 2" }] },
    });
    expect(text(breath)).toMatch(/CON save DC 11/);
    expect(text(breath)).toMatch(/Hound 2: .* \+ 1 = /); // CON 13 → +1 from the stat block
    await client.callTool({ name: "end_combat", arguments: { outcome: "victory" } });
  });

  it("short rest spends hit dice and get_pc shows resources", async () => {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    await client.callTool({ name: "apply_damage", arguments: { target: "TestHero", amount: 10, damage_type: "slashing" } });
    const sr = text(await client.callTool({ name: "short_rest", arguments: { name: "TestHero", hit_dice_rolls: [5] } }));
    expect(sr).toMatch(/Spent 1 hit dice \[5\]/);
    const pc = JSON.parse(text(await client.callTool({ name: "get_pc", arguments: { name: "TestHero" } })));
    expect(pc.hit_dice).toMatch(/^4\/5 d10$/);
    expect(pc.resources.join(",")).toMatch(/Second Wind: 1\/1/);
  });
});
