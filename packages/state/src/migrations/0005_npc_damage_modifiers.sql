-- Migration 0005: damage resistances/immunities/vulnerabilities on monster instances
-- so the combat resolver can apply them the same way it does for PCs.

ALTER TABLE npc_instances ADD COLUMN resistances_json TEXT;
ALTER TABLE npc_instances ADD COLUMN immunities_json TEXT;
ALTER TABLE npc_instances ADD COLUMN vulnerabilities_json TEXT;

INSERT INTO schema_migrations (version, applied_at) VALUES (5, datetime('now'));
