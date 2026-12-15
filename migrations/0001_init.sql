CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  key_hash TEXT UNIQUE NOT NULL,          -- sha256 hex of the client key; the key itself is never stored
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  client_user_id TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  post_as_name TEXT NOT NULL,
  post_as_icon_url TEXT,
  context_text TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS client_channels (
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  channel_name TEXT NOT NULL,
  PRIMARY KEY (client_id, channel_id)
);

CREATE TABLE IF NOT EXISTS posted_items (
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'file')),
  slack_id TEXT NOT NULL,                 -- message ts or file id
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (client_id, kind, slack_id)
);
