#!/usr/bin/env node

/**
 * Combat Resolver Service
 *
 * Lightweight HTTP API that the Player UI calls directly for structured
 * combat actions. Bypasses Claude entirely for standard attacks/spells —
 * loads PC data, runs the rules calculator, applies state changes, and
 * broadcasts results to the WebSocket bus for the TV display + AI DM.
 *
 * Endpoints:
 *   GET  /api/combat/state      — current combat state + PC weapons
 *   GET  /api/pc/:name          — PC stats + modifiers + weapons
 *   POST /api/attack            — resolve a weapon attack
 *   POST /api/spell             — resolve a spell cast
 *   POST /api/save              — resolve a saving throw
 *   POST /api/check             — resolve a skill check
 *   POST /api/action/free       — free-text action (queued for AI)
 *
 * Usage:
 *   combat-resolver --campaign ./my-campaign [--port 3500] [--ws-port 3100] [--follow-table]
 */

import { createServer } from "node:http";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { existsSync, readFileSync, watchFile } from "node:fs";
import {
  CampaignDB, migrate,
  PCDAL, CombatDAL, PCEquipmentDAL, ActionQueueDAL, EventDAL, SessionDAL, CombatEngine,
  resolveAttack, resolveSave, resolveCheck,
  parseConditions, getAbilityMod, defaultWithin5ft,
  CONDITION_EFFECTS, SKILL_ABILITIES, spellcastingStats,
  type Cover, type TargetRef,
} from "@archclaude/state";
import type { AbilityName } from "@archclaude/shared";
import { resolveCampaignDir, findRepoRoot, EVENT_TYPES, ACTIVE_CAMPAIGN_FILE } from "@archclaude/shared";
import { connectOrHost, getOrCreateHubToken, getOrCreateTablePin } from "@archclaude/hub";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

function getArgs() {
  const args = process.argv.slice(2);
  let port = 3500;
  let wsPort = 3100;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = parseInt(args[i + 1], 10);
    if (args[i] === "--ws-port" && args[i + 1]) wsPort = parseInt(args[i + 1], 10);
  }
  const campaignDir = resolveCampaignDir({ fromUrl: import.meta.url });
  return { campaignDir, port, wsPort };
}

/** Everything the routes need from one campaign's database. */
function openCampaign(dir: string) {
  const db = new CampaignDB(dir);
  migrate(db);
  return {
    dir,
    db,
    pcDal: new PCDAL(db.db),
    combatDal: new CombatDAL(db.db),
    equipDal: new PCEquipmentDAL(db.db),
    queueDal: new ActionQueueDAL(db.db),
    engine: new CombatEngine(db.db),
    eventDal: new EventDAL(db.db),
    sessionDal: new SessionDAL(db.db),
  };
}

async function main() {
  const { campaignDir, port, wsPort } = getArgs();
  let ctx = openCampaign(campaignDir);
  const targetRef = (type: string | undefined, id: number): TargetRef =>
    ({ kind: type === "pc" ? "pc" : "npc_instance", id });

  // Publish results to the event hub (TV display + Player UI)
  const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url))) ?? process.cwd();

  // With --follow-table (pnpm play), the DM console is in charge: it switches
  // campaigns by rewriting the active-campaign file and opens/closes the table.
  const followTable = process.argv.includes("--follow-table");
  const activeFile = join(repoRoot, ACTIVE_CAMPAIGN_FILE);
  if (followTable) watchFile(activeFile, { interval: 1000 }, () => {
    let next: string;
    try {
      const p = readFileSync(activeFile, "utf-8").trim();
      next = isAbsolute(p) ? p : resolve(repoRoot, p);
    } catch { return; }
    if (!next || next === ctx.dir || !existsSync(join(next, "campaign.db"))) return;
    const old = ctx;
    ctx = openCampaign(next);
    old.db.close();
    console.log(`Campaign: ${next}`);
  });

  // The DM opens the table from the console; until then, phones can't roll.
  const tableFile = join(repoRoot, ".archclaude", "table.json");
  const tableClosed = () => {
    if (!followTable || !existsSync(tableFile)) return false; // no DM console: nothing to wait for
    try {
      return (JSON.parse(readFileSync(tableFile, "utf-8")) as { status?: string }).status === "closed";
    } catch { return false; }
  };
  const hub = await connectOrHost({ port: wsPort, token: getOrCreateHubToken(repoRoot) });
  const tablePin = process.env.ARCHCLAUDE_TABLE_PIN || getOrCreateTablePin(repoRoot);

  function pinOk(given: string | string[] | undefined): boolean {
    const a = Buffer.from(String(given ?? ""));
    const b = Buffer.from(tablePin);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function broadcast(type: string, payload: Record<string, unknown>) {
    hub.publish({ type, payload });
  }

  /**
   * A roll the resolver already applied: show it on the screens, and queue it
   * as `resolved_<type>` so Claude learns about it on the next
   * get_pending_actions (narrate it, don't apply it again).
   */
  function reportResolved(payload: Record<string, unknown> & { type: string }) {
    broadcast("combat_action_resolved", payload);
    ctx.queueDal.enqueue({
      player_id: String(payload.attacker ?? payload.pc ?? "player"),
      action_type: `resolved_${payload.type}`,
      payload: { ...payload, already_applied: true },
    });
    if (payload.type === "damage") {
      const session = ctx.sessionDal.list().at(-1);
      ctx.eventDal.append({
        session_id: session?.id ?? null,
        source: "player",
        type: EVENT_TYPES.DAMAGE_DEALT,
        payload: { via: "player_ui", ...payload },
      } as never);
    }
  }

  // HTTP server
  const server = createServer(async (req, res) => {
    // CORS
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Table-Pin");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url!, `http://localhost:${port}`);
    const path = url.pathname;

    // Reads are open; anything that changes state needs the table PIN.
    if (path === "/api/pin/check") {
      res.writeHead(pinOk(req.headers["x-table-pin"]) ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: pinOk(req.headers["x-table-pin"]) }));
      return;
    }
    if (req.method === "POST" && !pinOk(req.headers["x-table-pin"])) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Wrong or missing table PIN", pin_required: true }));
      return;
    }
    if (req.method === "POST" && tableClosed()) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "La mesa está cerrada: esperá a que el DM la abra.", table_closed: true }));
      return;
    }

    const { pcDal, combatDal, equipDal, queueDal, engine } = ctx;
    try {
      // Parse JSON body for POST
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        body = JSON.parse(Buffer.concat(chunks).toString());
      }

      const json = (data: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      // ── GET /api/pcs — always available, not just during combat ──
      if (path === "/api/pcs" && req.method === "GET") {
        const pcs = pcDal.listActive().map((pc) => {
          const weapons = equipDal.listWeapons(pc.id);
          return {
            id: pc.id, name: pc.name, class: pc.class, level: pc.level,
            hp: pc.current_hp, max_hp: pc.max_hp, ac: pc.ac,
            conditions: pc.conditions_json ?? [],
            weapons: weapons.map((w) => ({
              id: w.id, name: w.name, to_hit: w.to_hit,
              damage_dice: w.damage_dice, damage_bonus: w.damage_bonus,
              damage_type: w.damage_type,
            })),
          };
        });
        return json({ pcs });
      }

      // ── POST /api/action — general player action (any mode, not just combat) ──
      if (path === "/api/action" && req.method === "POST") {
        const { pc_name, action_type, text } = body as {
          pc_name: string; action_type: string; text: string;
        };
        const action = queueDal.enqueue({
          player_id: pc_name as string,
          action_type: (action_type as string) ?? "general",
          payload: { text, pc_name },
        });
        broadcast("player_action_submitted", {
          pc: pc_name, type: action_type, description: text,
        });
        return json({ queued: true, id: action.id });
      }

      // ── POST /api/broadcast — send text to TV display ──
      if (path === "/api/broadcast" && req.method === "POST") {
        const { text, intensity } = body as { text: string; intensity?: string };
        broadcast("narration_text", { text, intensity: intensity ?? "normal" });
        return json({ ok: true });
      }

      // ── GET /api/combat/state ──
      if (path === "/api/combat/state" && req.method === "GET") {
        const combat = combatDal.getActive();
        if (!combat) return json({ active: false, pcs: pcDal.listActive().map((pc) => ({
          id: pc.id, name: pc.name, class: pc.class, level: pc.level,
          hp: pc.current_hp, max_hp: pc.max_hp, ac: pc.ac,
          conditions: pc.conditions_json ?? [], weapons: equipDal.listWeapons(pc.id).map((w) => ({
            id: w.id, name: w.name, to_hit: w.to_hit, damage_dice: w.damage_dice,
            damage_bonus: w.damage_bonus, damage_type: w.damage_type,
          })),
        })) });

        const pcs = pcDal.listActive().map((pc) => {
          const weapons = equipDal.listWeapons(pc.id);
          return {
            id: pc.id, name: pc.name, class: pc.class, level: pc.level,
            hp: pc.current_hp, max_hp: pc.max_hp, ac: pc.ac,
            conditions: pc.conditions_json ?? [],
            concentrating_on: pc.concentrating_on,
            weapons: weapons.map((w) => ({
              id: w.id, name: w.name, to_hit: w.to_hit,
              damage_dice: w.damage_dice, damage_bonus: w.damage_bonus,
              damage_type: w.damage_type, properties: w.properties,
              range_normal: w.range_normal, range_long: w.range_long,
            })),
          };
        });

        const instances = combatDal.listInstances(combat.id).map((inst) => ({
          id: inst.id, name: inst.display_name, hp: inst.current_hp,
          max_hp: inst.max_hp, ac: inst.ac, defeated: inst.defeated,
          conditions: inst.conditions_json ?? [],
        }));

        return json({
          active: true,
          combat_id: combat.id,
          round: combat.round_number,
          current_turn: combat.current_turn,
          initiative: combat.initiative_json,
          intensity: combat.intensity,
          pcs,
          enemies: instances.filter((i) => !i.defeated),
        });
      }

      // ── GET /api/pc/:name ──
      if (path.startsWith("/api/pc/") && req.method === "GET") {
        const name = decodeURIComponent(path.slice(8));
        const pc = pcDal.getByName(name);
        if (!pc) return json({ error: "PC not found" });

        const weapons = equipDal.listWeapons(pc.id);
        const skills = equipDal.listSkills(pc.id);
        const saves = equipDal.listSaveProficiencies(pc.id);

        const abilities = (["str", "dex", "con", "int", "wis", "cha"] as AbilityName[]).map((a) => ({
          name: a, score: pc[a], mod: getAbilityMod(pc, a),
          save: getAbilityMod(pc, a) + (saves.includes(a) ? pc.proficiency_bonus : 0),
          save_prof: saves.includes(a),
        }));

        return json({
          ...pc,
          abilities,
          weapons: weapons.map((w) => ({
            id: w.id, name: w.name, to_hit: w.to_hit,
            damage: `${w.damage_dice}+${w.damage_bonus}`, damage_type: w.damage_type,
            properties: w.properties,
          })),
          skills: skills.map((s) => ({
            skill: s.skill, ability: s.ability,
            mod: getAbilityMod(pc, s.ability as AbilityName) + pc.proficiency_bonus * s.proficient,
            expertise: s.proficient === 2,
          })),
          save_proficiencies: saves,
        });
      }

      // ── POST /api/attack ──
      if (path === "/api/attack" && req.method === "POST") {
        const { pc_name, weapon_id, d20_roll, second_d20_roll, target_id, target_type, advantage, disadvantage, within_5ft, cover, bonus } = body as {
          pc_name: string; weapon_id: number; d20_roll: number; second_d20_roll?: number;
          target_id: number; target_type: "npc_instance" | "pc";
          advantage?: boolean; disadvantage?: boolean; within_5ft?: boolean; cover?: Cover; bonus?: number;
        };

        const pc = pcDal.getByName(pc_name as string);
        if (!pc) return json({ error: "PC not found" });
        engine.assertCanAct({ kind: "pc", id: pc.id });

        const weapons = equipDal.listWeapons(pc.id);
        const weapon = weapons.find((w) => w.id === weapon_id);
        if (!weapon) return json({ error: "Weapon not found" });

        const target = engine.get(targetRef(target_type, target_id));
        if (target.out) return json({ error: `${target.name} is already down` });

        const attackResult = resolveAttack({
          d20_roll: d20_roll as number,
          second_d20_roll,
          within_5ft: within_5ft ?? defaultWithin5ft(weapon),
          to_hit_modifier: weapon.to_hit,
          target_ac: target.ac,
          attacker_conditions: parseConditions(pc.conditions_json),
          target_conditions: target.conditions,
          has_advantage: advantage as boolean,
          has_disadvantage: disadvantage as boolean,
          cover,
          bonus,
        });

        const result: Record<string, unknown> = {
          attack: attackResult,
          weapon: { name: weapon.name, damage_dice: weapon.damage_dice, damage_bonus: weapon.damage_bonus, damage_type: weapon.damage_type },
          needs_damage_roll: attackResult.hit,
        };

        // Broadcast attack result to TV + AI
        reportResolved({
          type: "attack",
          attacker: pc_name,
          weapon: weapon.name,
          target: target.name,
          result: attackResult,
        });

        return json(result);
      }

      // ── POST /api/damage ──
      // Same damage path as Claude's apply_damage: resistances, temp HP,
      // death saves, concentration, defeated monsters.
      if (path === "/api/damage" && req.method === "POST") {
        const { damage_roll, damage_bonus, damage_type, is_critical, target_id, target_type, extra } = body as {
          damage_roll: number; damage_bonus: number; damage_type: string;
          is_critical?: boolean; target_id: number; target_type: "npc_instance" | "pc";
          extra?: { amount: number; type: string }[];
        };
        if (!damage_type) return json({ error: "damage_type is required" });
        const amount = Math.max(0, (Number(damage_roll) || 0) + (Number(damage_bonus) || 0));
        const report = engine.dealDamage(
          targetRef(target_type, target_id),
          [{ amount, type: damage_type }, ...(extra ?? [])],
          { critical: is_critical },
        );
        const outcome = {
          hp: report.hp, max_hp: report.max_hp, defeated: report.defeated, dropped_to_zero: report.dropped_to_zero,
          died: report.died, concentration_dc: report.concentration_dc, notes: report.notes,
        };
        const damage = { total_before_resistance: amount, final_damage: report.total, parts: report.parts, notes: report.notes };

        reportResolved({
          type: "damage",
          target_id,
          target_type,
          target: report.target,
          damage,
          outcome,
        });

        return json({ damage, outcome });
      }

      // ── POST /api/save ──
      if (path === "/api/save" && req.method === "POST") {
        const { pc_name, ability, d20_roll, second_d20_roll, dc, advantage, disadvantage, bonus } = body as {
          pc_name: string; ability: string; d20_roll: number; second_d20_roll?: number; dc: number;
          advantage?: boolean; disadvantage?: boolean; bonus?: number;
        };

        const pc = pcDal.getByName(pc_name as string);
        if (!pc) return json({ error: "PC not found" });

        const profSaves = equipDal.listSaveProficiencies(pc.id);
        const conditions = parseConditions(pc.conditions_json);

        const result = resolveSave({
          d20_roll: d20_roll as number,
          ability: ability as AbilityName,
          pc,
          proficient_saves: profSaves,
          dc: dc as number,
          active_conditions: conditions,
          second_d20_roll, has_advantage: advantage, has_disadvantage: disadvantage, bonus,
        });

        reportResolved({
          type: "save",
          pc: pc_name,
          ability,
          result,
        });

        return json({ save: result });
      }

      // ── POST /api/check ──
      if (path === "/api/check" && req.method === "POST") {
        const { pc_name, skill, d20_roll, second_d20_roll, advantage, disadvantage, bonus } = body as {
          pc_name: string; skill: string; d20_roll: number; second_d20_roll?: number;
          advantage?: boolean; disadvantage?: boolean; bonus?: number;
        };

        const pc = pcDal.getByName(pc_name as string);
        if (!pc) return json({ error: "PC not found" });

        const profSkills = equipDal.listSkills(pc.id);
        const conditions = parseConditions(pc.conditions_json);

        const result = resolveCheck({
          d20_roll: d20_roll as number,
          skill: skill as string,
          pc,
          proficient_skills: profSkills,
          active_conditions: conditions,
          second_d20_roll, has_advantage: advantage, has_disadvantage: disadvantage, bonus,
        });

        reportResolved({ type: "check", pc: pc_name, skill, result });
        return json({ check: result });
      }

      // ── POST /api/spell ──
      // Spends the slot and computes spell attack / save DC; Claude resolves
      // the effect (it gets the cast through the action queue).
      if (path === "/api/spell" && req.method === "POST") {
        const { pc_name, spell_name, level, target_id, target_type, attack_d20, second_d20, advantage, disadvantage, cover, effect_roll, notes } = body as {
          pc_name: string; spell_name: string; level?: number;
          target_id?: number; target_type?: "npc_instance" | "pc";
          attack_d20?: number; second_d20?: number; advantage?: boolean; disadvantage?: boolean; cover?: Cover;
          effect_roll?: number; notes?: string;
        };
        const pc = pcDal.getByName(pc_name);
        if (!pc) return json({ error: "PC not found" });
        if (!spell_name) return json({ error: "spell_name is required" });
        engine.assertCanAct({ kind: "pc", id: pc.id });

        const slotLevel = Math.max(0, Math.floor(level ?? 0));
        if (slotLevel > 0) {
          const slots = pc.spell_slots_json;
          const key = String(slotLevel);
          const left = slots?.current?.[key] ?? 0;
          if (!slots || left <= 0) return json({ error: `No level ${slotLevel} spell slots left` });
          pcDal.update(pc.id, {
            spell_slots_json: { max: slots.max, current: { ...slots.current, [key]: left - 1 } },
          });
        }

        const casting = spellcastingStats(pc);
        // Spell attacks go through the same attack rules as weapons
        // (conditions, exhaustion, cover, advantage/disadvantage).
        const target = target_id ? engine.get(targetRef(target_type, target_id)) : undefined;
        const targetName = target?.name;
        const attack =
          attack_d20 && casting && target
            ? resolveAttack({
                d20_roll: attack_d20,
                second_d20_roll: second_d20,
                to_hit_modifier: casting.attack_bonus,
                target_ac: target.ac,
                attacker_conditions: parseConditions(pc.conditions_json),
                target_conditions: target.conditions,
                has_advantage: advantage,
                has_disadvantage: disadvantage,
                cover,
              })
            : undefined;

        const cast = {
          pc: pc.name,
          spell: spell_name,
          slot_level: slotLevel,
          target: targetName,
          target_id, target_type,
          spell_attack_bonus: casting?.attack_bonus,
          spell_save_dc: casting?.save_dc,
          attack,
          effect_roll,
          notes,
          slots_left: pcDal.getById(pc.id)!.spell_slots_json?.current,
        };
        queueDal.enqueue({ player_id: pc.name, action_type: "spell", payload: cast });
        broadcast("player_action_submitted", {
          pc: pc.name, type: "spell",
          description: `casts ${spell_name}${slotLevel ? ` (level ${slotLevel})` : ""}${targetName ? ` at ${targetName}` : ""}`,
        });
        return json({ queued: true, cast });
      }

      // ── POST /api/action/free ──
      if (path === "/api/action/free" && req.method === "POST") {
        const { pc_name, description } = body as { pc_name: string; description: string };
        queueDal.enqueue({
          player_id: pc_name as string,
          action_type: "creative",
          payload: { description },
        });
        broadcast("player_action_submitted", {
          type: "creative",
          pc: pc_name,
          description,
        });
        return json({ queued: true, message: "Creative action queued for AI DM." });
      }

      // ── GET /api/conditions ──
      if (path === "/api/conditions" && req.method === "GET") {
        return json(CONDITION_EFFECTS);
      }

      // ── GET /api/skills ──
      if (path === "/api/skills" && req.method === "GET") {
        return json(SKILL_ABILITIES);
      }

      // 404
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (err) {
      // Rule violations (can't act, already down, no slots...) come back as 400 with the reason.
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
  });

  server.listen(port, () => {
    console.log(`Combat Resolver API: http://localhost:${port}`);
    console.log(`Table PIN: ${tablePin}`);
    console.log(`Campaign: ${ctx.dir}`);
  });

  process.on("SIGINT", () => {
    ctx.db.close();
    void hub.close();
    server.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
