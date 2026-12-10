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
 *   combat-resolver --campaign ./my-campaign [--port 3500] [--ws-port 3100]
 */

import { createServer } from "node:http";
import { dirname } from "node:path";
import {
  CampaignDB, migrate,
  PCDAL, CombatDAL, PCEquipmentDAL, ActionQueueDAL, EventDAL, SessionDAL,
  resolveAttack, resolveDamage, resolveSave, resolveCheck,
  parseConditions, getAbilityMod,
  CONDITION_EFFECTS, SKILL_ABILITIES, spellcastingStats,
} from "@archclaude/state";
import type { AbilityName } from "@archclaude/shared";
import { resolveCampaignDir, findRepoRoot, EVENT_TYPES } from "@archclaude/shared";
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

async function main() {
  const { campaignDir, port, wsPort } = getArgs();

  const db = new CampaignDB(campaignDir);
  migrate(db);

  const pcDal = new PCDAL(db.db);
  const combatDal = new CombatDAL(db.db);
  const equipDal = new PCEquipmentDAL(db.db);
  const queueDal = new ActionQueueDAL(db.db);
  const eventDal = new EventDAL(db.db);
  const sessionDal = new SessionDAL(db.db);

  // Publish results to the event hub (TV display + Player UI)
  const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url))) ?? process.cwd();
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
    queueDal.enqueue({
      player_id: String(payload.attacker ?? payload.pc ?? "player"),
      action_type: `resolved_${payload.type}`,
      payload: { ...payload, already_applied: true },
    });
    if (payload.type === "damage") {
      const session = sessionDal.list().at(-1);
      eventDal.append({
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
        const { pc_name, weapon_id, d20_roll, second_d20_roll, target_id, target_type, advantage, disadvantage, within_5ft } = body as {
          pc_name: string; weapon_id: number; d20_roll: number; second_d20_roll?: number;
          target_id: number; target_type: "npc_instance" | "pc";
          advantage?: boolean; disadvantage?: boolean; within_5ft?: boolean;
        };

        const pc = pcDal.getByName(pc_name as string);
        if (!pc) return json({ error: "PC not found" });

        const weapons = equipDal.listWeapons(pc.id);
        const weapon = weapons.find((w) => w.id === weapon_id);
        if (!weapon) return json({ error: "Weapon not found" });

        // Get target AC and conditions
        let targetAc: number;
        let targetConditions: string[] = [];
        if (target_type === "npc_instance") {
          const inst = combatDal.getInstance(target_id);
          if (!inst) return json({ error: "Target not found" });
          targetAc = inst.ac;
          targetConditions = parseConditions(inst.conditions_json);
        } else {
          const targetPc = pcDal.getById(target_id);
          if (!targetPc) return json({ error: "Target PC not found" });
          targetAc = targetPc.ac;
          targetConditions = parseConditions(targetPc.conditions_json);
        }

        const attackerConditions = parseConditions(pc.conditions_json);

        const attackResult = resolveAttack({
          d20_roll: d20_roll as number,
          second_d20_roll,
          within_5ft: within_5ft ?? (weapon.range_normal == null ? true : undefined),
          to_hit_modifier: weapon.to_hit,
          target_ac: targetAc,
          attacker_conditions: attackerConditions,
          target_conditions: targetConditions,
          has_advantage: advantage as boolean,
          has_disadvantage: disadvantage as boolean,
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
          result: attackResult,
        });

        return json(result);
      }

      // ── POST /api/damage ──
      if (path === "/api/damage" && req.method === "POST") {
        const { damage_roll, damage_bonus, damage_type, is_critical, target_id, target_type } = body as {
          damage_roll: number; damage_bonus: number; damage_type: string;
          is_critical?: boolean; target_id: number; target_type: "npc_instance" | "pc";
        };

        let resistances: string[] = [];
        let immunities: string[] = [];
        let vulnerabilities: string[] = [];
        let targetName = "";
        if (target_type === "pc") {
          const targetPc = pcDal.getById(target_id);
          if (!targetPc) return json({ error: "Target PC not found" });
          resistances = targetPc.resistances_json ?? [];
          immunities = targetPc.immunities_json ?? [];
          targetName = targetPc.name;
        } else {
          const inst = combatDal.getInstance(target_id);
          if (!inst) return json({ error: "Target not found" });
          resistances = inst.resistances_json ?? [];
          immunities = inst.immunities_json ?? [];
          vulnerabilities = inst.vulnerabilities_json ?? [];
          targetName = inst.display_name;
        }

        const dmgResult = resolveDamage({
          damage_roll: damage_roll as number,
          damage_bonus: (damage_bonus as number) || 0,
          damage_type: damage_type as string,
          is_critical: is_critical ?? false,
          target_resistances: resistances,
          target_immunities: immunities,
          target_vulnerabilities: vulnerabilities,
        });

        // Apply damage to target
        let outcome: Record<string, unknown> = {};
        if (target_type === "npc_instance") {
          const inst = combatDal.getInstance(target_id)!;
          const newHp = Math.max(0, inst.current_hp - dmgResult.final_damage);
          combatDal.updateInstance(target_id, { current_hp: newHp, defeated: newHp === 0 });
          outcome = { hp: newHp, max_hp: inst.max_hp, defeated: newHp === 0 };
        } else {
          const out = pcDal.applyDamage(target_id, dmgResult.final_damage, { critical: is_critical });
          outcome = {
            hp: out.pc.current_hp, max_hp: out.pc.max_hp, dropped_to_zero: out.dropped_to_zero,
            died: out.died, concentration_dc: out.concentration_dc, notes: out.notes,
          };
        }

        reportResolved({
          type: "damage",
          target_id,
          target_type,
          target: targetName,
          damage: dmgResult,
          outcome,
        });

        return json({ damage: dmgResult, outcome });
      }

      // ── POST /api/save ──
      if (path === "/api/save" && req.method === "POST") {
        const { pc_name, ability, d20_roll, dc } = body as {
          pc_name: string; ability: string; d20_roll: number; dc: number;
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
        const { pc_name, skill, d20_roll } = body as {
          pc_name: string; skill: string; d20_roll: number;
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
        });

        reportResolved({ type: "check", pc: pc_name, skill, result });
        return json({ check: result });
      }

      // ── POST /api/spell ──
      // Spends the slot and computes spell attack / save DC; Claude resolves
      // the effect (it gets the cast through the action queue).
      if (path === "/api/spell" && req.method === "POST") {
        const { pc_name, spell_name, level, target_id, target_type, attack_d20, effect_roll, notes } = body as {
          pc_name: string; spell_name: string; level?: number;
          target_id?: number; target_type?: "npc_instance" | "pc";
          attack_d20?: number; effect_roll?: number; notes?: string;
        };
        const pc = pcDal.getByName(pc_name);
        if (!pc) return json({ error: "PC not found" });
        if (!spell_name) return json({ error: "spell_name is required" });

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
        let targetName: string | undefined;
        let targetAc: number | undefined;
        if (target_id && target_type === "npc_instance") {
          const inst = combatDal.getInstance(target_id);
          targetName = inst?.display_name;
          targetAc = inst?.ac;
        } else if (target_id && target_type === "pc") {
          const t = pcDal.getById(target_id);
          targetName = t?.name;
          targetAc = t?.ac;
        }
        const attack =
          attack_d20 && casting
            ? {
                d20: attack_d20,
                total: attack_d20 + casting.attack_bonus,
                vs_ac: targetAc,
                hit: targetAc === undefined ? undefined : attack_d20 === 20 || (attack_d20 !== 1 && attack_d20 + casting.attack_bonus >= targetAc),
                critical: attack_d20 === 20,
              }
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
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
  });

  server.listen(port, () => {
    console.log(`Combat Resolver API: http://localhost:${port}`);
    console.log(`Table PIN: ${tablePin}`);
    console.log(`Campaign: ${campaignDir}`);
  });

  process.on("SIGINT", () => {
    db.close();
    void hub.close();
    server.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
