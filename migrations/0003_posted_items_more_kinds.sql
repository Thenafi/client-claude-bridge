-- Also track the reactions and scheduled messages a client creates, so only they can undo them.
CREATE TABLE posted_items_new (
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'file', 'reaction', 'scheduled')),
  slack_id TEXT NOT NULL,                 -- message ts, file id, "<ts>:<emoji>", or scheduled_message_id
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (client_id, channel_id, kind, slack_id)
);
INSERT INTO posted_items_new (client_id, channel_id, kind, slack_id, created_at)
  SELECT client_id, channel_id, kind, slack_id, created_at FROM posted_items;
DROP TABLE posted_items;
ALTER TABLE posted_items_new RENAME TO posted_items;
