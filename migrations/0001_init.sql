-- One database per tenant. tenant_id is kept in every key as a second line of defence.

-- Every distinct version of a member record we have ever accepted.
-- The same content seen again only moves event_time forward, so replays add nothing.
CREATE TABLE IF NOT EXISTS member_versions (
  tenant_id TEXT NOT NULL, member_key TEXT NOT NULL, content_hash TEXT NOT NULL,
  event_time TEXT NOT NULL, payload TEXT NOT NULL, first_seen_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, member_key, content_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS claim_versions (
  tenant_id TEXT NOT NULL, member_key TEXT NOT NULL, claim_key TEXT NOT NULL, content_hash TEXT NOT NULL,
  payload TEXT NOT NULL, first_seen_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, member_key, claim_key, content_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS outcomes (
  tenant_id TEXT NOT NULL, member_key TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL, outcome TEXT NOT NULL, occurred_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, member_key, idempotency_key)
) WITHOUT ROWID;

-- Golden record: always a pure function of the three tables above.
CREATE TABLE IF NOT EXISTS members (
  tenant_id TEXT NOT NULL, member_key TEXT NOT NULL, public_id TEXT NOT NULL,
  first_name TEXT, last_name TEXT, sex TEXT, birth_year INTEGER, preferred_language TEXT,
  phone TEXT, care_manager TEXT, risk_tier INTEGER, enrollment_status TEXT NOT NULL,
  do_not_contact INTEGER NOT NULL, contact_phone INTEGER NOT NULL, contact_sms INTEGER NOT NULL,
  contact_allowed INTEGER NOT NULL, reachable INTEGER NOT NULL,
  last_contact_at TEXT, last_contact_outcome TEXT,
  gaps TEXT NOT NULL, open_gap_count INTEGER NOT NULL, flags TEXT NOT NULL,
  source_event_time TEXT NOT NULL, input_rev INTEGER NOT NULL, row_hash TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, member_key)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS members_public_id ON members (tenant_id, public_id);
CREATE INDEX IF NOT EXISTS members_panel ON members (tenant_id, care_manager, public_id);
CREATE INDEX IF NOT EXISTS members_identity ON members (tenant_id, last_name, first_name, birth_year);
CREATE INDEX IF NOT EXISTS members_worklist ON members
  (tenant_id, care_manager, reachable DESC, open_gap_count DESC, risk_tier DESC, last_contact_at, member_key)
  WHERE contact_allowed = 1 AND open_gap_count > 0;

-- Dead letters: rows that failed validation, kept for repair and replay.
CREATE TABLE IF NOT EXISTS rejected_rows (
  tenant_id TEXT NOT NULL, source TEXT NOT NULL, row_hash TEXT NOT NULL,
  reason TEXT NOT NULL, payload TEXT NOT NULL, first_seen_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, source, row_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS ingest_runs (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, source TEXT NOT NULL, snapshot_date TEXT,
  page INTEGER, total_pages INTEGER, received INTEGER NOT NULL, inserted INTEGER NOT NULL,
  updated INTEGER NOT NULL, unchanged INTEGER NOT NULL, rejected INTEGER NOT NULL,
  finished_at TEXT NOT NULL, duration_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, run_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ingest_runs_time ON ingest_runs (tenant_id, finished_at);

-- Which fields changed, when and why. Field names only, never values.
CREATE TABLE IF NOT EXISTS audit_log (
  tenant_id TEXT NOT NULL, public_id TEXT NOT NULL, input_rev INTEGER NOT NULL, row_hash TEXT NOT NULL,
  at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, changed_fields TEXT NOT NULL,
  PRIMARY KEY (tenant_id, public_id, input_rev, row_hash)
) WITHOUT ROWID;
