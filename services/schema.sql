-- YantaiApp 治理服务 D1 账本表结构（兼容 Cloudflare D1 与 Node.js 24 node:sqlite）

CREATE TABLE IF NOT EXISTS deliveries (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT '',
  repository TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  processed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'done', 'failed')),
  error_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_deliveries_status_received
  ON deliveries (status, received_at);

CREATE TABLE IF NOT EXISTS delivery_outbox (
  delivery_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('pending', 'enqueued', 'processing', 'done', 'failed', 'manual_required')),
  payload_json TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claim_expires_at TEXT,
  fence_token TEXT,
  next_retry_at TEXT,
  enqueued_at TEXT,
  alerted_at TEXT,
  updated_at TEXT NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_delivery_outbox_state_retry
  ON delivery_outbox (state, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_delivery_outbox_state_updated
  ON delivery_outbox (state, updated_at);

CREATE INDEX IF NOT EXISTS idx_delivery_outbox_manual_alert
  ON delivery_outbox (state, alerted_at, updated_at);

CREATE TABLE IF NOT EXISTS repository_leases (
  repository TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repository_onboarding (
  repository_id INTEGER PRIMARY KEY,
  root_sha TEXT,
  branch_sha TEXT,
  milestone_number INTEGER,
  issue_number INTEGER,
  pr_number INTEGER,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
);

CREATE TABLE IF NOT EXISTS revocations (
  repository_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  revoked_at TEXT NOT NULL,
  revoked_by TEXT NOT NULL,
  comment_id INTEGER,
  PRIMARY KEY (repository_id, pr_number)
);

CREATE TABLE IF NOT EXISTS automation_controls (
  control_key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  control_key TEXT NOT NULL,
  previous_enabled INTEGER,
  next_enabled INTEGER NOT NULL CHECK (next_enabled IN (0, 1)),
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_control_audit_key
  ON automation_control_audit (control_key, changed_at);

CREATE TABLE IF NOT EXISTS sweep_cursors (
  cursor_key TEXT PRIMARY KEY,
  repo_page INTEGER NOT NULL DEFAULT 1,
  repo_name TEXT,
  pr_page INTEGER NOT NULL DEFAULT 1,
  last_pr_number INTEGER,
  updated_at TEXT NOT NULL
);
