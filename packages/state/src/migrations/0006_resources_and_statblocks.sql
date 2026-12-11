-- Hit dice and per-rest resources for PCs; parsed stat blocks for combatants.

ALTER TABLE pcs ADD COLUMN hit_die TEXT;                         -- "d10"
ALTER TABLE pcs ADD COLUMN hit_dice_current INTEGER;             -- NULL = full (level)

CREATE TABLE pc_resources (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    pc_id       INTEGER NOT NULL REFERENCES pcs(id) ON DELETE CASCADE,
    key         TEXT    NOT NULL,                                 -- "lay_on_hands"
    name        TEXT    NOT NULL,                                 -- "Lay on Hands"
    max         INTEGER NOT NULL,
    current     INTEGER NOT NULL,
    recharge    TEXT    NOT NULL CHECK (recharge IN ('short', 'long')),
    UNIQUE (pc_id, key)
);

-- Attacks, save bonuses and save-based actions parsed from the stat block.
ALTER TABLE npc_instances ADD COLUMN stats_json TEXT;
