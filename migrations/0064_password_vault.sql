CREATE TABLE IF NOT EXISTS password_vaults (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL UNIQUE,
  kdf_algorithm TEXT NOT NULL,
  kdf_parameters TEXT NOT NULL,
  salt TEXT NOT NULL,
  wrapped_dek TEXT NOT NULL,
  wrap_iv TEXT NOT NULL,
  recovery_wrapped_dek TEXT,
  recovery_iv TEXT,
  format_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS password_entries (
  id TEXT PRIMARY KEY,
  vault_id INTEGER NOT NULL,
  tg_id INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  format_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_password_entries_owner ON password_entries(tg_id, id);
CREATE INDEX IF NOT EXISTS idx_password_entries_vault ON password_entries(vault_id);
