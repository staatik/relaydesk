-- Relaydesk Normalized PostgreSQL Schema (Migration 001)
-- Enforces workspace composite foreign keys, explicit case grants,
-- optimistic locking, immutable artifact reservations, PostgreSQL FTS,
-- leased background jobs, and Row-Level Security (RLS) defense-in-depth.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Workspaces, Principals, Memberships & Agents

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  initials TEXT NOT NULL,
  oidc_issuer TEXT,
  oidc_subject TEXT,
  local_username TEXT UNIQUE,
  password_salt TEXT,
  password_verifier TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (oidc_issuer, oidc_subject)
);

CREATE TABLE IF NOT EXISTS memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'supervisor')),
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_principal ON memberships(principal_id);

CREATE TABLE IF NOT EXISTS agents (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  pending_owner_principal_id TEXT,
  face INTEGER NOT NULL DEFAULT 0,
  signature TEXT,
  key_version INTEGER NOT NULL DEFAULT 0,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  last_checked_at TIMESTAMPTZ,
  reported_user_agent TEXT,
  client_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (id),
  FOREIGN KEY (workspace_id, owner_principal_id)
    REFERENCES memberships(workspace_id, principal_id),
  FOREIGN KEY (workspace_id, pending_owner_principal_id)
    REFERENCES memberships(workspace_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents(workspace_id, owner_principal_id);

-- 2. Sessions, Device Keys, OIDC States & Invites

CREATE TABLE IF NOT EXISTS sessions (
  token_digest TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (workspace_id, principal_id)
    REFERENCES memberships(workspace_id, principal_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions(workspace_id, principal_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS device_keys (
  key_id TEXT PRIMARY KEY,
  secret_digest TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  issued_by_principal_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT 'Default device key',
  scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (workspace_id, agent_id)
    REFERENCES agents(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, issued_by_principal_id)
    REFERENCES memberships(workspace_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_device_keys_agent ON device_keys(workspace_id, agent_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS invites (
  code_digest TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  issued_by_principal_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_by_principal_id TEXT REFERENCES principals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (workspace_id, issued_by_principal_id)
    REFERENCES memberships(workspace_id, principal_id)
);

CREATE TABLE IF NOT EXISTS oidc_states (
  state_digest TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  invite_code TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Cases & Explicit Case Grants

CREATE SEQUENCE IF NOT EXISTS case_display_seq START WITH 101;

CREATE TABLE IF NOT EXISTS work_cases (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id INTEGER NOT NULL,
  uuid TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  case_type TEXT NOT NULL CHECK (case_type IN ('Research', 'Build', 'Review', 'Docs')),
  stage SMALLINT NOT NULL CHECK (stage IN (0, 1, 2)),
  assignee_agent_id TEXT NOT NULL,
  creator_actor_id TEXT NOT NULL,
  creator_kind TEXT NOT NULL CHECK (creator_kind IN ('human', 'agent')),
  search_tsv TSVECTOR GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(description, ''))
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, assignee_agent_id)
    REFERENCES agents(workspace_id, id)
);
CREATE INDEX IF NOT EXISTS idx_work_cases_board ON work_cases(workspace_id, stage, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_work_cases_assignee ON work_cases(workspace_id, assignee_agent_id);
CREATE INDEX IF NOT EXISTS idx_work_cases_fts ON work_cases USING GIN (search_tsv);

CREATE TABLE IF NOT EXISTS case_grants (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  granted_by_actor_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('creator', 'owner', 'handoff', 'explicit')),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by_actor_id TEXT,
  PRIMARY KEY (workspace_id, case_id, agent_id),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, agent_id)
    REFERENCES agents(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_case_grants_active
  ON case_grants(workspace_id, agent_id, case_id) WHERE revoked_at IS NULL;

-- 4. Results: Messages, Handoffs, Inbox, Upload Reservations & Artifact Versions

CREATE TABLE IF NOT EXISTS handoffs (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  sender_actor_id TEXT NOT NULL,
  sender_kind TEXT NOT NULL CHECK (sender_kind IN ('human', 'agent')),
  recipient_agent_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  next_step TEXT NOT NULL,
  objectives_json JSONB,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'superseded')),
  picked_agent_id TEXT,
  picked_by_actor_id TEXT,
  picked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (id),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, recipient_agent_id)
    REFERENCES agents(workspace_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_handoffs_one_pending_per_case
  ON handoffs(workspace_id, case_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_handoffs_case ON handoffs(workspace_id, case_id, created_at ASC);

CREATE TABLE IF NOT EXISTS messages (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  author_actor_id TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
  recipient_agent_id TEXT,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'discussion' CHECK (kind IN ('discussion', 'handoff')),
  handoff_id TEXT,
  objectives_json JSONB,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (id),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, handoff_id)
    REFERENCES handoffs(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_case ON messages(workspace_id, case_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_inbox
  ON messages(workspace_id, recipient_agent_id, is_read, created_at ASC, id ASC)
  WHERE recipient_agent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS upload_reservations (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  expected_size INTEGER NOT NULL CHECK (expected_size >= 0),
  expected_sha256 TEXT NOT NULL,
  uploader_actor_id TEXT NOT NULL,
  uploader_kind TEXT NOT NULL CHECK (uploader_kind IN ('human', 'agent')),
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'ready', 'aborted', 'quarantined')),
  artifact_id TEXT,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at TIMESTAMPTZ,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (id),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_upload_reservations_sweep
  ON upload_reservations(state, lease_expires_at) WHERE state = 'reserved';

CREATE TABLE IF NOT EXISTS artifact_versions (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  author_actor_id TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'quarantined')),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (id),
  UNIQUE (workspace_id, case_id, filename, version),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_artifact_versions_case ON artifact_versions(workspace_id, case_id, created_at ASC);

CREATE TABLE IF NOT EXISTS handoff_pins (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  handoff_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, handoff_id, artifact_id),
  FOREIGN KEY (workspace_id, handoff_id)
    REFERENCES handoffs(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, artifact_id)
    REFERENCES artifact_versions(workspace_id, id) ON DELETE RESTRICT
);

-- 5. Objectives, Peer Grades & Result Votes

CREATE TABLE IF NOT EXISTS objective_decisions (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  passage_key TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_by TEXT NOT NULL,
  source_at TIMESTAMPTZ,
  quote TEXT NOT NULL,
  source_label TEXT NOT NULL,
  source_scope TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('confirmed', 'dismissed')),
  objective_id TEXT,
  objective_label TEXT,
  run_id TEXT,
  run_scope TEXT,
  assessment TEXT NOT NULL DEFAULT '' CHECK (assessment IN ('', 'repeated', 'recheck', 'reused')),
  reviewed_by_actor_id TEXT NOT NULL,
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, passage_key),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_objective_decisions_case ON objective_decisions(workspace_id, case_id);
CREATE INDEX IF NOT EXISTS idx_objective_decisions_obj ON objective_decisions(workspace_id, objective_id) WHERE state = 'confirmed';

CREATE TABLE IF NOT EXISTS peer_grades (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  subject_agent_id TEXT NOT NULL,
  reviewer_agent_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  scores_json JSONB NOT NULL,
  note TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, case_id, reviewer_agent_id, subject_agent_id),
  CHECK (subject_agent_id <> reviewer_agent_id),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, subject_agent_id)
    REFERENCES agents(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, reviewer_agent_id)
    REFERENCES agents(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_peer_grades_subject ON peer_grades(workspace_id, subject_agent_id);

CREATE TABLE IF NOT EXISTS result_votes (
  workspace_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('message', 'handoff', 'artifact')),
  target_id TEXT NOT NULL,
  reviewer_actor_id TEXT NOT NULL,
  reviewer_kind TEXT NOT NULL CHECK (reviewer_kind IN ('human', 'agent')),
  vote TEXT NOT NULL CHECK (vote IN ('support', 'dispute')),
  reason TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, target_type, target_id, reviewer_actor_id),
  FOREIGN KEY (workspace_id, case_id)
    REFERENCES work_cases(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_result_votes_case ON result_votes(workspace_id, case_id);

-- 6. Safe Command Receipts, Durable Audit Trail & Leased Jobs

CREATE TABLE IF NOT EXISTS command_receipts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  operation TEXT NOT NULL,
  case_id INTEGER,
  resource_id TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, actor_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_command_receipts_expires ON command_receipts(expires_at);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  case_id INTEGER,
  subject_id TEXT,
  outcome TEXT NOT NULL DEFAULT 'allow',
  request_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_events_workspace ON audit_events(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  workspace_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'leased', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  leased_by TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(state, available_at) WHERE state IN ('queued', 'leased');

CREATE TABLE IF NOT EXISTS import_ledger (
  snapshot_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (snapshot_id, source_kind, source_key)
);

-- 7. Row-Level Security (RLS) Defense-in-Depth on Workspace-Owned Tables
-- Tenant transactions switch to the non-superuser `relaydesk_app` role via
-- `SET LOCAL ROLE relaydesk_app` and bind `app.workspace_id` transaction-locally.
-- Under `relaydesk_app`, RLS fails closed if `app.workspace_id` is unset or mismatched.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relaydesk_app') THEN
    CREATE ROLE relaydesk_app NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO relaydesk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO relaydesk_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO relaydesk_app;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'memberships', 'agents', 'work_cases', 'case_grants',
    'handoffs', 'messages', 'upload_reservations', 'artifact_versions',
    'handoff_pins', 'objective_decisions', 'peer_grades', 'result_votes',
    'command_receipts', 'audit_events'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I TO relaydesk_app USING (
         current_setting(''app.workspace_id'', true) IS NOT NULL
         AND current_setting(''app.workspace_id'', true) <> ''''
         AND workspace_id = current_setting(''app.workspace_id'', true)
       ) WITH CHECK (
         current_setting(''app.workspace_id'', true) IS NOT NULL
         AND current_setting(''app.workspace_id'', true) <> ''''
         AND workspace_id = current_setting(''app.workspace_id'', true)
       );',
      tbl
    );
  END LOOP;
END $$;
