-- Settings an admin can change without a redeploy.
CREATE TABLE IF NOT EXISTS settings (
  tenant_id TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
  updated_by TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, name)
) WITHOUT ROWID;
