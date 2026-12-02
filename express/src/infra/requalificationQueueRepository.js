import { inTransaction } from './transaction.js';

const qualificationFacts = `l.email, l.phone, l.needs, l.urgency, l.zone, l.financing,
  l.custom_checks AS "customChecks",
  l.budget_amount::double precision AS "budgetAmount", l.budget_currency AS "budgetCurrency"`;

async function syncJobCompletion(client, jobId) {
  // Serializar el cierre del job en READ COMMITTED para leer el estado ya confirmado de las últimas tareas concurrentes.
  await client.query(
    'SELECT id FROM requalification_jobs WHERE id = $1 FOR UPDATE',
    [jobId],
  );
  await client.query(
    `WITH summary AS (
       SELECT
         COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS remaining,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM requalification_tasks
       WHERE job_id = $1
     )
     UPDATE requalification_jobs j
     SET status = CASE WHEN s.failed > 0 THEN 'completed_with_failures' ELSE 'completed' END,
         finished_at = COALESCE(j.finished_at, clock_timestamp()),
         updated_at = clock_timestamp()
     FROM summary s
     WHERE j.id = $1 AND s.remaining = 0 AND j.status IN ('pending', 'running')`,
    [jobId],
  );
}

async function buildJobView(queryable, jobId) {
  const { rows: [job] } = await queryable.query(
    `SELECT id, rule_set_version AS "ruleSetVersion", requested_by AS "requestedBy",
            operation_key AS "operationKey", status, total_tasks AS "totalTasks",
            created_at AS "createdAt", started_at AS "startedAt", finished_at AS "finishedAt"
     FROM requalification_jobs
     WHERE id = $1`,
    [jobId],
  );
  if (!job) return null;

  const { rows: [counts] } = await queryable.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
       COUNT(*) FILTER (WHERE status = 'processing')::int AS processing,
       COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
       COALESCE(SUM(attempts), 0)::int AS "totalAttempts",
       COUNT(*) FILTER (WHERE attempts > 1)::int AS "retriedTasks",
       COUNT(*) FILTER (WHERE status = 'completed' AND decision = 'qualified')::int AS "qualifiedDecision",
       COUNT(*) FILTER (WHERE status = 'completed' AND decision = 'review')::int AS "reviewDecision",
       COUNT(*) FILTER (WHERE status = 'completed' AND decision = 'not_qualified')::int AS "notQualifiedDecision",
       COUNT(*) FILTER (WHERE status = 'completed' AND decision = 'pending')::int AS "pendingDecision"
     FROM requalification_tasks
     WHERE job_id = $1`,
    [jobId],
  );

  const { rows: failures } = await queryable.query(
    `SELECT id AS "taskId", lead_id AS "leadId", operation_id AS "operationId",
            attempts, last_error_code AS code
     FROM requalification_tasks
     WHERE job_id = $1 AND status = 'failed'
     ORDER BY created_at ASC, id ASC
     LIMIT 100`,
    [jobId],
  );

  return {
    id: job.id,
    ruleSetVersion: job.ruleSetVersion,
    status: job.status,
    totalTasks: job.totalTasks,
    progress: {
      pending: counts.pending,
      processing: counts.processing,
      completed: counts.completed,
      failed: counts.failed,
    },
    attempts: {
      total: counts.totalAttempts,
      retriedTasks: counts.retriedTasks,
    },
    decisions: {
      qualified: counts.qualifiedDecision,
      review: counts.reviewDecision,
      not_qualified: counts.notQualifiedDecision,
      pending: counts.pendingDecision,
    },
    failures,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

export function createPostgresRequalificationQueueRepository(pool) {
  return {
    async enqueueJob({ ruleSetVersion, requestedBy = null, operationKey = null }) {
      return inTransaction(pool, async (client) => {
        if (operationKey !== null) {
          const { rows: [existing] } = await client.query(
            `SELECT id FROM requalification_jobs
             WHERE requested_by IS NOT DISTINCT FROM $1 AND operation_key = $2`,
            [requestedBy, operationKey],
          );
          if (existing) return buildJobView(client, existing.id);
        }

        const { rows: [ruleSet] } = await client.query(
          'SELECT version FROM lead_scoring_rule_sets WHERE version = $1',
          [ruleSetVersion],
        );
        if (!ruleSet) return null;

        const { rows: [{ total }] } = await client.query('SELECT count(*)::int AS total FROM leads');
        const initialStatus = total === 0 ? 'completed' : 'pending';
        const { rows: [job] } = await client.query(
          `INSERT INTO requalification_jobs (rule_set_version, requested_by, operation_key, status, total_tasks, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 = 0 THEN clock_timestamp() ELSE NULL END, CASE WHEN $5 = 0 THEN clock_timestamp() ELSE NULL END)
           RETURNING id`,
          [ruleSetVersion, requestedBy, operationKey, initialStatus, total],
        );

        if (total > 0) {
          await client.query(
            `INSERT INTO requalification_tasks (job_id, lead_id, rule_set_version)
             SELECT $1, id, $2
             FROM leads
             ORDER BY created_at ASC, id ASC`,
            [job.id, ruleSetVersion],
          );
        }

        return buildJobView(client, job.id);
      });
    },

    async getJob(jobId) {
      return buildJobView(pool, jobId);
    },

    async expireAbandonedTasks() {
      return inTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `UPDATE requalification_tasks
           SET status = 'failed',
               lease_owner = NULL,
               lease_expires_at = NULL,
               last_error_code = 'ABANDONED_MAX_ATTEMPTS',
               completed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE status = 'processing'
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= clock_timestamp()
             AND attempts >= max_attempts
           RETURNING job_id AS "jobId"`,
        );
        const jobIds = [...new Set(rows.map((row) => row.jobId))].sort();
        for (const jobId of jobIds) {
          await syncJobCompletion(client, jobId);
        }
        return rows.length;
      });
    },

    async claimNextTask({ workerId, leaseMs }) {
      return inTransaction(pool, async (client) => {
        const { rows: [task] } = await client.query(
          `WITH candidate AS (
             SELECT id, status AS previous_status, next_run_at AS ready_at
             FROM requalification_tasks
             WHERE attempts < max_attempts
               AND (
                 (status = 'pending' AND next_run_at <= clock_timestamp())
                 OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp())
               )
             ORDER BY next_run_at ASC, created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1
           )
           UPDATE requalification_tasks t
           SET status = 'processing',
               attempts = t.attempts + 1,
               lease_owner = $1,
               lease_expires_at = clock_timestamp() + ($2 * interval '1 millisecond'),
               started_at = COALESCE(t.started_at, clock_timestamp()),
               updated_at = clock_timestamp()
           FROM candidate
           WHERE t.id = candidate.id
           RETURNING t.id, t.job_id AS "jobId", t.lead_id AS "leadId",
                     t.rule_set_version AS "ruleSetVersion", t.operation_id AS "operationId",
                     t.attempts, t.max_attempts AS "maxAttempts",
                     (candidate.previous_status = 'processing') AS "recoveredAbandoned",
                     candidate.ready_at AS "readyAt",
                     clock_timestamp() AS "claimedAt"`,
          [workerId, leaseMs],
        );
        if (!task) return null;

        await client.query(
          `UPDATE requalification_jobs
           SET status = 'running',
               started_at = COALESCE(started_at, clock_timestamp()),
               updated_at = clock_timestamp()
           WHERE id = $1 AND status = 'pending'`,
          [task.jobId],
        );
        return task;
      });
    },

    async completeTaskWithQualification({ taskId, jobId, leadId, ruleSetVersion, operationId, leaseOwner }, evaluate) {
      return inTransaction(pool, async (client) => {
        const { rows: [lockedTask] } = await client.query(
          `SELECT status, lease_owner AS "leaseOwner"
           FROM requalification_tasks
           WHERE id = $1
           FOR UPDATE`,
          [taskId],
        );
        if (!lockedTask || lockedTask.status !== 'processing' || lockedTask.leaseOwner !== leaseOwner) {
          return { kind: 'stale_lease' };
        }

        let deduplicated = false;
        let decision;
        const { rows: [existing] } = await client.query(
          'SELECT decision FROM lead_qualifications WHERE operation_id = $1',
          [operationId],
        );
        if (existing) {
          deduplicated = true;
          decision = existing.decision;
        } else {
          const { rows: [lead] } = await client.query(
            `SELECT ${qualificationFacts}, l.xmin::text AS version FROM leads l WHERE l.id = $1 FOR SHARE OF l`,
            [leadId],
          );
          if (!lead) {
            throw Object.assign(new Error('Lead not found'), { code: 'LEAD_NOT_FOUND', permanent: true });
          }

          const { rows: [ruleSet] } = await client.query(
            'SELECT threshold, discard_threshold AS "discardThreshold", rules FROM lead_scoring_rule_sets WHERE version = $1',
            [ruleSetVersion],
          );
          if (!ruleSet) {
            throw Object.assign(new Error('Rule set not found'), { code: 'RULE_SET_NOT_FOUND', permanent: true });
          }

          const evaluated = evaluate(lead, ruleSet);
          decision = evaluated.decision;

          const { rows: [inserted] } = await client.query(
            `INSERT INTO lead_qualifications (lead_id, rule_set_version, decision, score, breakdown, operation_id)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)
             ON CONFLICT (operation_id) WHERE operation_id IS NOT NULL DO NOTHING
             RETURNING decision`,
            [leadId, ruleSetVersion, decision, evaluated.score, JSON.stringify(evaluated.breakdown), operationId],
          );
          if (!inserted) {
            deduplicated = true;
            const { rows: [afterConflict] } = await client.query(
              'SELECT decision FROM lead_qualifications WHERE operation_id = $1',
              [operationId],
            );
            decision = afterConflict?.decision ?? decision;
          }
        }

        await client.query(
          `UPDATE requalification_tasks
           SET status = 'completed',
               decision = $2,
               last_error_code = NULL,
               lease_owner = NULL,
               lease_expires_at = NULL,
               completed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE id = $1`,
          [taskId, decision],
        );
        await syncJobCompletion(client, jobId);
        return { kind: 'completed', decision, deduplicated };
      });
    },

    async retryTask({ taskId, leaseOwner, delayMs, errorCode }) {
      return inTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `UPDATE requalification_tasks
           SET status = 'pending',
               next_run_at = clock_timestamp() + ($3 * interval '1 millisecond'),
               lease_owner = NULL,
               lease_expires_at = NULL,
               last_error_code = $4,
               updated_at = clock_timestamp()
           WHERE id = $1 AND status = 'processing' AND lease_owner = $2
           RETURNING id`,
          [taskId, leaseOwner, delayMs, errorCode],
        );
        return { kind: rows.length ? 'retried' : 'stale_lease' };
      });
    },

    async failTask({ taskId, jobId, leaseOwner, errorCode }) {
      return inTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `UPDATE requalification_tasks
           SET status = 'failed',
               lease_owner = NULL,
               lease_expires_at = NULL,
               last_error_code = $3,
               completed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE id = $1 AND status = 'processing' AND lease_owner = $2
           RETURNING id`,
          [taskId, leaseOwner, errorCode],
        );
        if (!rows.length) return { kind: 'stale_lease' };
        await syncJobCompletion(client, jobId);
        return { kind: 'failed' };
      });
    },
  };
}
