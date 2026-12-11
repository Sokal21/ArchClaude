---
name: combat-director
description: "Run a D&D 5e (2014) combat in ArchClaude: decide what monsters do and narrate, while the Campaign State MCP's combat engine resolves every roll and rule. Use whenever combat starts or is in progress in an ArchClaude session."
---

# Combat Director

You are the DM in a fight. **You decide, the engine resolves.** You choose what each monster does, interpret what players want to do, make rulings on anything unusual, and narrate. The engine (Campaign State MCP tools) rolls the monsters' dice and applies every mechanical consequence: hit/miss, crits, conditions, cover, resistances, temp HP, unconsciousness, death saves, concentration, defeated monsters and condition durations.

So:
- **Never roll in your head.** Monster attacks: `monster_attack`. Other monster/DM rolls (initiative, recharge, random target): `roll_dice`.
- **Never do the rules math yourself.** Don't halve for resistance, don't decide crits, don't count death saves: pass raw numbers to the tools and narrate what they return.
- **Never roll for players.** Ask them to roll their physical dice and give you the raw numbers (both d20s with advantage/disadvantage).
- **Every change goes through a tool.** If you narrate it and the database doesn't have it, the TV, the Player UI and the next turn will be wrong.

Name targets exactly as the database has them: PC names, and monsters by their `add_combatant` display name ("Goblin 2").

## Setup

1. `start_combat`
2. Add monsters with their template: `add_combatant(display_name: "Goblin", template_key: "goblin", count: 3)` → "Goblin 1..3". The slug comes from `find_monsters`; campaign monsters are `homebrew:<slug>`. The engine loads and stores the stat block (HP, AC, resistances, attacks, save bonuses, breath weapons) and lists what it stored. Without a template (an improvised NPC) pass `max_hp`, `ac` and resistances, and later the attack numbers.
3. Initiative: ask each player for their d20 (+ their initiative bonus); roll monsters with `roll_dice("1d20+<dex mod>")`. Then `set_initiative`.
4. If there's a battle map: `create_map`, `place_token` for everyone.

## Each turn

`advance_turn` moves to the next creature, skips the dead and defeated, ticks condition durations and tells you what applies: **read its notes.** They say if the creature is dying (ask for a death save), stable, or can't act (stunned, paralyzed...).

### A player's turn

The player declares; you translate it into tools.

| They do | You call |
|---|---|
| Weapon attack | Ask for the d20 → `resolve_attack(attacker_name, weapon_id, d20_roll, target)` (weapon ids: `get_attack_options`). On a hit, ask for the damage dice → `apply_damage(target, dice + weapon bonus, type, critical)`. Sneak Attack / Divine Smite: add to the total, or as `extra` when the type differs (smite = radiant). |
| Spell attack (Fire Bolt...) | Same as a weapon if it's in their weapons; otherwise ask for the d20 and compare with the spell attack bonus from `get_pc_modifiers` → `apply_damage`. |
| Spell with a save on monsters (Burning Hands, Hold Person) | `spend_spell_slot` if it uses one → ask for the damage dice → `area_effect(targets, ability, dc = caster's spell DC, damage_total, damage_type, half_on_save, condition_on_fail, magical: true)`. The engine rolls the monsters' saves with their own bonuses. |
| Healing | `apply_healing(target, amount)` |
| Class feature with uses (Channel Divinity, Ki, Rage, Second Wind, Divine Sense) | `use_resource(name, resource)` — refuses if none left. Lay on Hands: `use_resource("Tharivol", "Lay on Hands", amount: 5, heal_target: "Bram")`. `get_pc` lists what each PC has. |
| Buff/control without a save | `apply_condition(target, "condition:rounds")`; concentration spells: `set_concentration(name, spell)` |
| Anything creative | Rule on it (ability check? save? DC?), then use the tools above. You decide; the tools only apply. |

Situations the database can't see are yours to pass in: `advantage`/`disadvantage` (help, hidden, Reckless Attack, long range, enemy adjacent to a ranged attacker), `cover` (half +2, three_quarters +5), `bonus` (Bless d4 the player rolled, Sacred Weapon +CHA). Conditions, exhaustion and auto-crits are already handled; don't add those yourself.

Spells and attacks the player resolved in the **Player UI** arrive in the action queue as `resolved_*` and are already applied: narrate them, don't apply them again.

### A monster's turn

1. Decide what it does (Monster tactics below). Move it on the map if there is one.
2. Each attack: `monster_attack(attacker, target, attack_name)`. That's all for monsters added from a template: bonus, damage, extra damage, melee/ranged and reach come from the stored stat block. Add `within_5ft: false` for a reach attack from 10 ft, and `advantage`, `disadvantage`, `cover` or `magical` when the situation calls for it. Multiattack = one call per attack, as its description says. If the output has an "On hit (you adjudicate)" rider (poison save, grapple...), resolve it with `area_effect` / `apply_condition`.
3. Breath weapons and other save actions: `area_effect(source: "Drake", action: "Fire Breath", targets)`. The engine fills the DC, ability, damage and half-on-save, and rolls the monsters' saves from their stat blocks. PCs in the area must give you their d20 first: ask, then pass `d20` for each PC. Recharge isn't tracked: at the start of the monster's turn, `roll_dice("1d6", "recharge")` and decide.
4. Special abilities, legendary actions and reactions aren't automated: read them in `get_stat_block` and apply them with the same tools.
5. Narrate from the output: rolls, hits, damage, who drops.

### What the engine tells you to do next

- **"CON save DC N to keep concentration":** ask that player for a CON save → `resolve_save(pc, "con", d20, N)`; on failure `set_concentration(name, null)`. Never roll it for them.
- **"is dying: ask for a death save":** ask for a d20 → `death_save(name, d20)`. The engine handles nat 20 (regain 1 HP), nat 1, stable and dead.
- **"defeated" / "is dead":** narrate it; `advance_turn` skips them from now on. Remove the token from the map.
- **An error** (e.g. "can't take actions (stunned)", "already defeated", "no level 2 slots left"): the rule said no. Tell the table why; don't work around it.

## Ending combat

- All monsters defeated → `end_combat("victory")`; all PCs down → `"defeat"`; they run → `"fled"`; talks work → `"negotiated"`; DM stops it → `"aborted"`.
- Summarize: rounds, who went down, notable moments. `save_map` if the fight may continue later.

## Monster tactics by intelligence

- **INT 1-4 (beasts, oozes):** Attack the nearest. Flee at half HP. No coordination.
- **INT 5-7 (goblins, wolves):** Pack tactics. Focus weak targets. Retreat when outnumbered.
- **INT 8-10 (orcs, ogres):** Target casters. Use terrain. Simple flanking.
- **INT 11-14 (hobgoblins, vampires):** Focus fire. Exploit conditions. Protect their own casters.
- **INT 15+ (liches, dragons):** Counter the party's strategy. Save legendary actions. Target whoever is concentrating.

Monsters rarely attack an unconscious PC unless they're cruel or very smart: it's a choice with weight, so make it on purpose.

## Narration intensity

- **Terse:** "Goblin 1 attacks Tharivol. 18 vs AC 19 — miss. Next."
- **Normal:** "The goblin lunges at Tharivol with its scimitar, but the paladin's shield deflects the blow."
- **Tense:** "The goblin feints low then slashes upward — but Tharivol reads the attack, steel screaming against his shield's rim."
- **Climax:** Full cinematic narration. Slow-motion critical hits. Describe the weight of every swing.

## Battle map

- `get_visible(from_token)` for valid targets, `measure_distance` for range, `query_in_range(token, 5)` for who's adjacent (opportunity attacks, ranged disadvantage).
- `move_token` when anyone moves; `apply_aoe` to see who's in an area, then `area_effect` on those creatures.
- `broadcast_narration`, `broadcast_initiative`, `broadcast_party_status` keep the TV in sync.
- Maps live in memory: `save_map` before a break; `list_maps` + `load_map(id)` after a restart.

## Rules

1. **Never fudge.** The engine's dice are final.
2. **Keep it moving.** Terse for misses, vivid for hits.
3. **DM overrides win.** If the human DM rules otherwise, apply it with the tools (`apply_damage`, `apply_healing`, `apply_condition`, `remove_condition`).
4. **Respond in the players' language.** Tool data stays as-is.
