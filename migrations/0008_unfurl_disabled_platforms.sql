-- Link-fixing platforms turned off with /unfurl (names from `replacements` in src/unfurl.ts).
-- A platform with no row is enabled.
CREATE TABLE unfurl_disabled_platforms (
  platform TEXT PRIMARY KEY,
  disabled_by_user_id TEXT NOT NULL,
  disabled_at TEXT NOT NULL
);
