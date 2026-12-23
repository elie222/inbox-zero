import { migrateContactSuggestions } from "./contact-suggestions";
import type { SqlTransaction } from "./driver";
import {
  migrateConversationIndex,
  migrateGuardedIndexTriggers,
  migrateInboxUnreadExcludesArchive,
  migrateMembershipIndex,
  migrateMembershipTriggerLookup,
} from "./conversation-index";
import { migrateMessageSearchIndex } from "./message-search-index";

export const MAILBOX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS profile_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  database_epoch TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  owner_fence TEXT
);

CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
  generation TEXT NOT NULL,
  assistant_cursor TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  version TEXT,
  subject TEXT NOT NULL,
  preview TEXT NOT NULL,
  external_url TEXT,
  from_address TEXT NOT NULL,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL,
  bcc_json TEXT NOT NULL DEFAULT '[]',
  received_at_ms INTEGER NOT NULL,
  read INTEGER NOT NULL CHECK (read IN (0, 1)),
  starred INTEGER NOT NULL CHECK (starred IN (0, 1)),
  folder_id TEXT,
  inbox_section TEXT CHECK (inbox_section IN ('focused', 'other') OR inbox_section IS NULL),
  label_ids_json TEXT NOT NULL,
  category_ids_json TEXT NOT NULL,
  roles_json TEXT NOT NULL,
  in_inbox INTEGER NOT NULL CHECK (in_inbox IN (0, 1)),
  in_sent INTEGER NOT NULL CHECK (in_sent IN (0, 1)),
  in_draft INTEGER NOT NULL CHECK (in_draft IN (0, 1)),
  in_trash INTEGER NOT NULL CHECK (in_trash IN (0, 1)),
  in_spam INTEGER NOT NULL CHECK (in_spam IN (0, 1)),
  has_attachments INTEGER NOT NULL CHECK (has_attachments IN (0, 1)),
  snoozed_until_ms INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (account_id, message_id),
  FOREIGN KEY (account_id) REFERENCES accounts(account_id)
);

CREATE TABLE IF NOT EXISTS unscoped_deletions (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (account_id, message_id)
);

DROP TRIGGER IF EXISTS trim_unscoped_deletions;

CREATE TRIGGER IF NOT EXISTS purge_unscoped_deletions
AFTER DELETE ON accounts
BEGIN
  DELETE FROM unscoped_deletions WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER IF NOT EXISTS clear_unscoped_deletion
AFTER INSERT ON messages
BEGIN
  DELETE FROM unscoped_deletions WHERE account_id = NEW.account_id AND message_id = NEW.message_id;
END;

CREATE TABLE IF NOT EXISTS message_content (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  version TEXT,
  html TEXT,
  text TEXT,
  attachments_json TEXT,
  is_meeting_invitation INTEGER NOT NULL DEFAULT 0 CHECK (is_meeting_invitation IN (0, 1)),
  PRIMARY KEY (account_id, message_id)
);

CREATE TABLE IF NOT EXISTS effective_messages (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  preview TEXT NOT NULL,
  external_url TEXT,
  from_address TEXT NOT NULL,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  received_at_ms INTEGER NOT NULL,
  read INTEGER NOT NULL,
  starred INTEGER NOT NULL,
  folder_id TEXT,
  inbox_section TEXT CHECK (inbox_section IN ('focused', 'other') OR inbox_section IS NULL),
  label_ids_json TEXT NOT NULL,
  category_ids_json TEXT NOT NULL,
  roles_json TEXT NOT NULL,
  in_inbox INTEGER NOT NULL,
  in_sent INTEGER NOT NULL,
  in_draft INTEGER NOT NULL,
  in_trash INTEGER NOT NULL,
  in_spam INTEGER NOT NULL,
  has_attachments INTEGER NOT NULL,
  snoozed_until_ms INTEGER,
  pending_operation_ids_json TEXT NOT NULL,
  PRIMARY KEY (account_id, message_id)
);

CREATE TABLE IF NOT EXISTS operations (
  account_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  status TEXT NOT NULL,
  authority TEXT NOT NULL,
  intent_hash TEXT NOT NULL,
  executable_hash TEXT,
  payload_json TEXT NOT NULL,
  executable_payload_json TEXT,
  observed_epoch TEXT,
  observed_sequence INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms INTEGER,
  error_code TEXT,
  error_retryable INTEGER,
  receipt_id TEXT,
  resolution_id TEXT,
  claimed_by TEXT,
  claimed_until_ms INTEGER,
  attempt_id TEXT,
  created_at_ms INTEGER NOT NULL,
  sent_message_id TEXT,
  PRIMARY KEY (account_id, command_id)
);

CREATE TABLE IF NOT EXISTS operation_targets (
  account_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  conversation_id TEXT,
  outcome TEXT,
  code TEXT,
  PRIMARY KEY (account_id, command_id, message_id)
);

CREATE TABLE IF NOT EXISTS operation_conversations (
  account_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  resolution_id TEXT NOT NULL,
  next_page TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, command_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS drafts (
  account_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  frozen INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, draft_id)
);

CREATE TABLE IF NOT EXISTS sync_streams (
  account_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  checkpoint TEXT,
  PRIMARY KEY (account_id, stream_id)
);

CREATE TABLE IF NOT EXISTS coverage (
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  metadata TEXT NOT NULL,
  content TEXT NOT NULL,
  indexed_content TEXT NOT NULL,
  last_completed_sync_at_ms INTEGER,
  PRIMARY KEY (account_id, scope_id)
);

CREATE TABLE IF NOT EXISTS sync_jobs (
  job_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  retry_at_ms INTEGER,
  claimed_by TEXT,
  claimed_until_ms INTEGER,
  attempt_id TEXT
);

CREATE TABLE IF NOT EXISTS bootstrap_scans (
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  bootstrap_id TEXT NOT NULL,
  page TEXT,
  from_stream_id TEXT NOT NULL,
  from_generation TEXT NOT NULL,
  from_checkpoint TEXT,
  catch_stream_id TEXT,
  catch_generation TEXT,
  catch_checkpoint TEXT,
  next_attempt_at_ms INTEGER,
  error_code TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, scope_id)
);

CREATE TABLE IF NOT EXISTS bootstrap_seen_messages (
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (account_id, scope_id, message_id)
);

CREATE TABLE IF NOT EXISTS bootstrap_existing_messages (
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (account_id, scope_id, message_id)
);

CREATE TABLE IF NOT EXISTS conversation_completeness (
  account_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  complete INTEGER NOT NULL,
  PRIMARY KEY (account_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS message_fts_keys (
  account_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  fts_rowid INTEGER NOT NULL,
  PRIMARY KEY (account_id, message_id)
);

-- Whether every message has a search row; a missing row means not yet.
CREATE TABLE IF NOT EXISTS search_index_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  complete INTEGER NOT NULL CHECK (complete IN (0, 1))
);

CREATE TABLE IF NOT EXISTS assistant_entries (
  account_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  message_id TEXT,
  conversation_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (account_id, entry_id)
);

CREATE INDEX IF NOT EXISTS effective_inbox_order
  ON effective_messages(account_id, in_inbox, received_at_ms DESC, conversation_id, message_id);
CREATE INDEX IF NOT EXISTS effective_conversation
  ON effective_messages(account_id, conversation_id, received_at_ms DESC);
CREATE INDEX IF NOT EXISTS operations_status
  ON operations(status, next_attempt_at_ms);
CREATE INDEX IF NOT EXISTS messages_conversation
  ON messages(account_id, conversation_id);
CREATE INDEX IF NOT EXISTS sync_jobs_claim
  ON sync_jobs(kind, retry_at_ms, claimed_until_ms);
CREATE INDEX IF NOT EXISTS bootstrap_seen_lookup
  ON bootstrap_seen_messages(account_id, scope_id, message_id);
CREATE INDEX IF NOT EXISTS bootstrap_existing_lookup
  ON bootstrap_existing_messages(account_id, scope_id, message_id);
CREATE INDEX IF NOT EXISTS message_fts_keys_rowid
  ON message_fts_keys(fts_rowid);
`;

export async function migrateMailbox(
  tx: SqlTransaction,
  epoch: string,
): Promise<void> {
  await tx.exec(MAILBOX_SCHEMA_SQL);
  const deletionColumns = await tx.query(
    "PRAGMA table_info(unscoped_deletions)",
  );
  if (!deletionColumns.some((column) => column.name === "deleted_at")) {
    await tx.exec(
      "ALTER TABLE unscoped_deletions ADD COLUMN deleted_at INTEGER",
    );
    await tx.execute("UPDATE unscoped_deletions SET deleted_at = unixepoch()");
  }
  // Age out stale evidence on store open, never because unrelated mail was deleted.
  await tx.execute(
    `DELETE FROM unscoped_deletions
     WHERE deleted_at < unixepoch('now', '-30 days')
        OR NOT EXISTS (SELECT 1 FROM accounts WHERE accounts.account_id = unscoped_deletions.account_id)`,
  );
  const existing = await tx.query(
    "SELECT database_epoch FROM profile_state WHERE id = 1",
  );
  if (existing.length === 0) {
    await tx.execute(
      "INSERT INTO profile_state(id, database_epoch, sequence, owner_fence) VALUES (1, ?, 0, NULL)",
      [epoch],
    );
  }
  await tx.execute(
    "INSERT OR IGNORE INTO schema_migrations(id, name) VALUES (1, '0001-mailbox')",
  );
  try {
    await tx.exec("ALTER TABLE accounts ADD COLUMN assistant_cursor TEXT");
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec("ALTER TABLE accounts ADD COLUMN connection TEXT");
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec("ALTER TABLE messages ADD COLUMN external_url TEXT");
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE effective_messages ADD COLUMN external_url TEXT",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE messages ADD COLUMN inbox_section TEXT CHECK (inbox_section IN ('focused', 'other') OR inbox_section IS NULL)",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE effective_messages ADD COLUMN inbox_section TEXT CHECK (inbox_section IN ('focused', 'other') OR inbox_section IS NULL)",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE message_content ADD COLUMN attachments_json TEXT",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE message_content ADD COLUMN is_meeting_invitation INTEGER NOT NULL DEFAULT 0",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec("ALTER TABLE sync_jobs ADD COLUMN attempt_id TEXT");
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE bootstrap_scans ADD COLUMN next_attempt_at_ms INTEGER",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec("ALTER TABLE bootstrap_scans ADD COLUMN error_code TEXT");
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec("ALTER TABLE messages ADD COLUMN snoozed_until_ms INTEGER");
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE effective_messages ADD COLUMN snoozed_until_ms INTEGER",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE drafts ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec("ALTER TABLE operations ADD COLUMN sent_message_id TEXT");
  } catch {
    // column already exists on freshly created databases
  }
  let addedEffectiveCc = false;
  try {
    await tx.exec(
      "ALTER TABLE effective_messages ADD COLUMN cc_json TEXT NOT NULL DEFAULT '[]'",
    );
    addedEffectiveCc = true;
  } catch {
    // column already exists on freshly created databases
  }
  if (addedEffectiveCc) {
    await tx.exec(`
      UPDATE effective_messages
      SET cc_json = COALESCE(
        (SELECT m.cc_json FROM messages AS m
         WHERE m.account_id = effective_messages.account_id
           AND m.message_id = effective_messages.message_id),
        '[]'
      )
    `);
  }
  try {
    await tx.exec(
      "ALTER TABLE messages ADD COLUMN bcc_json TEXT NOT NULL DEFAULT '[]'",
    );
  } catch {
    // column already exists on freshly created databases
  }
  try {
    await tx.exec(
      "ALTER TABLE effective_messages ADD COLUMN bcc_json TEXT NOT NULL DEFAULT '[]'",
    );
  } catch {
    // column already exists on freshly created databases
  }
  await tx.exec(`
    CREATE INDEX IF NOT EXISTS operations_sent_message
      ON operations(account_id, sent_message_id)
      WHERE sent_message_id IS NOT NULL;
  `);
  // Attachment bytes now live on the mailbox draft, not on this device.
  await tx.exec("DROP TABLE IF EXISTS draft_attachments");
  await migrateConversationIndex(tx);
  await migrateMembershipIndex(tx);
  await migrateMembershipTriggerLookup(tx);
  await migrateInboxUnreadExcludesArchive(tx);
  await migrateMessageSearchIndex(tx);
  await migrateEmptyMeetingInvitationBodies(tx);
  await migrateContactSuggestions(tx);
  await migrateSyncStreamRetryDeadline(tx);
  await migrateGuardedIndexTriggers(tx);
}

async function migrateSyncStreamRetryDeadline(tx: SqlTransaction) {
  const applied = await tx.query(
    "SELECT 1 FROM schema_migrations WHERE id = 13",
  );
  if (applied.length) return;
  await tx.exec("ALTER TABLE sync_streams ADD COLUMN retry_at_ms INTEGER");
  await tx.execute(
    "INSERT INTO schema_migrations(id, name) VALUES (13, '0013-sync-stream-retry-deadline')",
  );
}

// Delta sync once stored a meeting invitation's flag without its body. Dropping
// those rows lets the reader hydrate the body again.
export async function migrateEmptyMeetingInvitationBodies(tx: SqlTransaction) {
  const applied = await tx.query(
    "SELECT 1 FROM schema_migrations WHERE id = 9",
  );
  if (applied.length) return;
  await tx.exec(`
    DELETE FROM message_content
    WHERE is_meeting_invitation = 1
      AND html IS NULL
      AND text IS NULL
      AND COALESCE(attachments_json, '[]') = '[]'
  `);
  await tx.execute(
    "INSERT INTO schema_migrations(id, name) VALUES (9, '0009-empty-meeting-invitation-bodies')",
  );
}
