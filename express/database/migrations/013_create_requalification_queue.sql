-- Up Migration
-- Cola persistente de recalificación masiva (Etapa 4): trabajos, tareas con
-- identificación única por operación, control de reintentos y recuperación de
-- tareas abandonadas mediante SKIP LOCKED.
CREATE TABLE requalification_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_set_version INTEGER NOT NULL REFERENCES lead_scoring_rule_sets(version),
  requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
  operation_key TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'completed', 'completed_with_failures', 'failed')),
  total_tasks INTEGER NOT NULL CHECK (total_tasks >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX requalification_jobs_operation_key_uidx
  ON requalification_jobs (requested_by, operation_key)
  WHERE operation_key IS NOT NULL;

CREATE TABLE requalification_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES requalification_jobs(id) ON DELETE CASCADE,
  lead_id UUID NOT NULL REFERENCES leads(id),
  rule_set_version INTEGER NOT NULL REFERENCES lead_scoring_rule_sets(version),
  operation_id UUID NOT NULL DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= max_attempts),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 3),
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error_code TEXT,
  decision TEXT CHECK (decision IS NULL OR decision IN ('pending', 'qualified', 'review', 'not_qualified')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (job_id, lead_id),
  UNIQUE (operation_id)
);

CREATE INDEX requalification_tasks_claim_idx
  ON requalification_tasks (next_run_at, created_at, id)
  WHERE status IN ('pending', 'processing');

CREATE INDEX requalification_tasks_job_status_idx
  ON requalification_tasks (job_id, status);

-- Impide efectos duplicados si una tarea se reintenta o se recupera tras caída.
ALTER TABLE lead_qualifications
  ADD COLUMN IF NOT EXISTS operation_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS lead_qualifications_operation_id_uidx
  ON lead_qualifications (operation_id)
  WHERE operation_id IS NOT NULL;

-- Down Migration
DROP INDEX IF EXISTS lead_qualifications_operation_id_uidx;
ALTER TABLE lead_qualifications DROP COLUMN IF EXISTS operation_id;
DROP TABLE IF EXISTS requalification_tasks;
DROP TABLE IF EXISTS requalification_jobs;
