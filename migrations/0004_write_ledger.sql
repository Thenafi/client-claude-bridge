-- One bot owns one reaction, even if two clients share the channel.
-- Keep this list editable for workspace-specific aliases without a new Slack scope.
CREATE TABLE reaction_aliases (
  name TEXT PRIMARY KEY,
  canonical TEXT NOT NULL
);
INSERT INTO reaction_aliases (name, canonical) VALUES
  ('thumbsup', '+1'), ('thumbsdown', '-1'), ('satisfied', 'laughing'),
  ('hankey', 'poop'), ('shit', 'poop'), ('collision', 'boom'),
  ('facepunch', 'punch');

-- Normalize legacy names, preserving any skin-tone suffix. No client gets
-- authority over a reaction with conflicting historical claims.
CREATE TABLE legacy_reactions AS
  WITH parts AS (
    SELECT client_id, channel_id, created_at, slack_id AS original_id, substr(slack_id, 1, 18) AS prefix,
           substr(slack_id, 19) AS emoji FROM posted_items WHERE kind = 'reaction'
  ), names AS (
    SELECT *, substr(emoji, 1, instr(emoji || ':', ':') - 1) AS base FROM parts
  )
  SELECT client_id, channel_id, created_at, original_id,
         prefix || coalesce(a.canonical, n.base) || substr(n.emoji, length(n.base) + 1) AS slack_id
    FROM names n LEFT JOIN reaction_aliases a ON a.name = n.base;
DELETE FROM posted_items WHERE kind = 'reaction';
INSERT INTO posted_items (client_id, channel_id, kind, slack_id, created_at)
  SELECT min(client_id), channel_id, 'reaction', slack_id, min(created_at)
    FROM legacy_reactions GROUP BY channel_id, slack_id HAVING count(DISTINCT client_id) = 1;
-- Keep the ambiguous rows for operator review, outside the authorization path.
DELETE FROM legacy_reactions
  WHERE EXISTS (SELECT 1 FROM posted_items p WHERE p.kind = 'reaction'
    AND p.channel_id = legacy_reactions.channel_id AND p.slack_id = legacy_reactions.slack_id);
ALTER TABLE legacy_reactions RENAME TO legacy_reaction_conflicts;

CREATE UNIQUE INDEX posted_owner ON posted_items(channel_id, kind, slack_id);
CREATE UNIQUE INDEX scheduled_owner ON posted_items(
  substr(slack_id, 1, instr(slack_id || '@', '@') - 1)
) WHERE kind = 'scheduled';
CREATE UNIQUE INDEX upload_owner ON posted_items(slack_id) WHERE kind = 'file';

-- Only a digest of the request is persisted. Never store message or file content.
CREATE TABLE pending_writes (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'file', 'reaction', 'scheduled')),
  action TEXT NOT NULL CHECK (action IN ('create', 'remove')),
  fingerprint TEXT NOT NULL,
  target TEXT,
  accepted_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((kind != 'reaction' AND action != 'remove') OR target IS NOT NULL),
  UNIQUE(client_id, channel_id, kind, action, fingerprint)
);
CREATE UNIQUE INDEX reaction_lock ON pending_writes(channel_id, target) WHERE kind = 'reaction';

-- The receipt and ownership change commit together. A conflict rolls back the
-- receipt and keeps this one operation pending without blocking recovery of others.
-- Repeating a successful checkpoint cannot reapply it.
CREATE TRIGGER apply_receipt AFTER UPDATE OF accepted_id ON pending_writes
WHEN OLD.accepted_id IS NULL AND NEW.accepted_id IS NOT NULL
BEGIN
  INSERT INTO posted_items (client_id, channel_id, kind, slack_id)
    SELECT NEW.client_id, NEW.channel_id, NEW.kind, NEW.accepted_id WHERE NEW.action = 'create';
  DELETE FROM posted_items WHERE NEW.action = 'remove' AND client_id = NEW.client_id
    AND channel_id = NEW.channel_id AND kind = NEW.kind AND slack_id = NEW.accepted_id;
END;
