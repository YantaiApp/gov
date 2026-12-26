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

CREATE TABLE IF NOT EXISTS repository_leases (
  repository TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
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

CREATE TABLE IF NOT EXISTS onboarding_runs (
  repository_id INTEGER PRIMARY KEY,
  repository_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'manual_required')),
  stage TEXT NOT NULL,
  root_commit_sha TEXT,
  milestone_number INTEGER,
  issue_number INTEGER,
  pr_number INTEGER,
  merged_pr_sha TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  error_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_onboarding_runs_status
  ON onboarding_runs (status, updated_at);
