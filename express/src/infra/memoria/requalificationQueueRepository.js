import { randomUUID } from 'node:crypto';

const clone = (value) => value == null ? null : structuredClone(value);
const uuid = (value) => typeof value === 'string' ? value.toLowerCase() : value;
const ascending = (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
const factKeys = ['email', 'phone', 'needs', 'urgency', 'zone', 'financing', 'customChecks', 'budgetAmount', 'budgetCurrency'];
const facts = (lead) => Object.fromEntries(factKeys.map((key) => [key, clone(lead[key])]));

export function createMemoryRequalificationQueueRepository(state, { now = () => new Date() } = {}) {
  state.requalificationJobs ??= new Map();
  state.requalificationTasks ??= new Map();
  const { leads, ruleSets, qualifications, requalificationJobs, requalificationTasks } = state;
  const tasksByJob = new Map();
  const activeTasks = new Set();
  const qualificationsByOperationId = new Map();
  for (const task of requalificationTasks.values()) {
    if (!tasksByJob.has(task.jobId)) tasksByJob.set(task.jobId, []);
    tasksByJob.get(task.jobId).push(task);
    if (task.status === 'pending' || task.status === 'processing') activeTasks.add(task);
  }
  for (const q of qualifications.values()) {
    if (q.operationId) qualificationsByOperationId.set(q.operationId, q);
  }

  function jobTasks(jobId) {
    return tasksByJob.get(jobId) ?? [...requalificationTasks.values()].filter((task) => task.jobId === jobId).sort(ascending);
  }

  function syncJobCompletion(job) {
    if (job.status !== 'pending' && job.status !== 'running') return;
    if (job.remainingTasks > 0) return;
    const hasFailed = job.failedTasks > 0;
    job.status = hasFailed ? 'completed_with_failures' : 'completed';
    job.finishedAt ??= now();
    job.updatedAt = now();
  }

  function viewJob(job) {
    if (!job) return null;
    const tasks = jobTasks(job.id);
    const progress = { pending: 0, processing: 0, completed: 0, failed: 0 };
    const decisions = { qualified: 0, review: 0, not_qualified: 0, pending: 0 };
    const failures = [];
    let totalAttempts = 0;
    let retriedTasks = 0;

    for (const task of tasks) {
      progress[task.status] += 1;
      totalAttempts += task.attempts;
      if (task.attempts > 1) retriedTasks += 1;
      if (task.status === 'completed' && Object.hasOwn(decisions, task.decision)) {
        decisions[task.decision] += 1;
      }
      if (task.status === 'failed' && failures.length < 100) {
        failures.push({
          taskId: task.id,
          leadId: task.leadId,
          operationId: task.operationId,
          attempts: task.attempts,
          code: task.lastErrorCode,
        });
      }
    }

    return clone({
      id: job.id,
      ruleSetVersion: job.ruleSetVersion,
      status: job.status,
      totalTasks: job.totalTasks,
      progress,
      attempts: { total: totalAttempts, retriedTasks },
      decisions,
      failures,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    });
  }

  return {
    async enqueueJob({ ruleSetVersion, requestedBy = null, operationKey = null }) {
      if (operationKey !== null) {
        const existing = [...requalificationJobs.values()].find(
          (job) => (job.requestedBy ?? null) === (requestedBy ?? null) && job.operationKey === operationKey,
        );
        if (existing) return viewJob(existing);
      }
      if (!ruleSets.has(ruleSetVersion)) return null;

      const orderedLeads = [...leads.values()].sort(ascending);
      const createdAt = now();
      const totalTasks = orderedLeads.length;
      const job = {
        id: randomUUID(),
        ruleSetVersion,
        requestedBy: requestedBy ?? null,
        operationKey,
        status: totalTasks === 0 ? 'completed' : 'pending',
        totalTasks,
        remainingTasks: totalTasks,
        failedTasks: 0,
        createdAt,
        startedAt: totalTasks === 0 ? createdAt : null,
        finishedAt: totalTasks === 0 ? createdAt : null,
        updatedAt: createdAt,
      };
      requalificationJobs.set(job.id, job);

      const jobTaskList = [];
      orderedLeads.forEach((lead, index) => {
        const task = {
          id: randomUUID(),
          jobId: job.id,
          leadId: lead.id,
          ruleSetVersion,
          operationId: randomUUID(),
          status: 'pending',
          attempts: 0,
          maxAttempts: 3,
          nextRunAt: createdAt,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastErrorCode: null,
          decision: null,
          createdAt: new Date(createdAt.getTime() + index * 0.001),
          startedAt: null,
          completedAt: null,
          updatedAt: createdAt,
        };
        requalificationTasks.set(task.id, task);
        activeTasks.add(task);
        jobTaskList.push(task);
      });
      tasksByJob.set(job.id, jobTaskList);

      return viewJob(job);
    },

    async getJob(jobId) {
      return viewJob(requalificationJobs.get(uuid(jobId)));
    },

    async expireAbandonedTasks() {
      const current = now();
      let expired = 0;
      const touchedJobs = new Set();
      for (const task of activeTasks) {
        if (task.status === 'processing' && task.leaseExpiresAt && task.leaseExpiresAt <= current && task.attempts >= task.maxAttempts) {
          task.status = 'failed';
          task.leaseOwner = null;
          task.leaseExpiresAt = null;
          task.lastErrorCode = 'ABANDONED_MAX_ATTEMPTS';
          task.completedAt = current;
          task.updatedAt = current;
          activeTasks.delete(task);
          const job = requalificationJobs.get(task.jobId);
          if (job) {
            job.remainingTasks = Math.max(0, (job.remainingTasks ?? 1) - 1);
            job.failedTasks = (job.failedTasks ?? 0) + 1;
          }
          touchedJobs.add(task.jobId);
          expired += 1;
        }
      }
      for (const jobId of touchedJobs) {
        const job = requalificationJobs.get(jobId);
        if (job) syncJobCompletion(job);
      }
      return expired;
    },

    async claimNextTask({ workerId, leaseMs }) {
      const current = now();
      let task = null;
      for (const candidate of activeTasks) {
        if (candidate.attempts >= candidate.maxAttempts) continue;
        const eligible = (candidate.status === 'pending' && candidate.nextRunAt <= current)
          || (candidate.status === 'processing' && candidate.leaseExpiresAt && candidate.leaseExpiresAt <= current);
        if (!eligible) continue;
        if (!task
          || candidate.nextRunAt < task.nextRunAt
          || (candidate.nextRunAt.getTime() === task.nextRunAt.getTime() && ascending(candidate, task) < 0)) {
          task = candidate;
        }
      }
      if (!task) return null;

      const recoveredAbandoned = task.status === 'processing';
      const readyAt = new Date(task.nextRunAt);
      task.status = 'processing';
      task.attempts += 1;
      task.leaseOwner = workerId;
      task.leaseExpiresAt = new Date(current.getTime() + leaseMs);
      task.startedAt ??= current;
      task.updatedAt = current;

      const job = requalificationJobs.get(task.jobId);
      if (job && job.status === 'pending') {
        job.status = 'running';
        job.startedAt ??= current;
        job.updatedAt = current;
      }

      return {
        id: task.id,
        jobId: task.jobId,
        leadId: task.leadId,
        ruleSetVersion: task.ruleSetVersion,
        operationId: task.operationId,
        attempts: task.attempts,
        maxAttempts: task.maxAttempts,
        recoveredAbandoned,
        readyAt,
        claimedAt: current,
      };
    },

    async completeTaskWithQualification({ taskId, jobId, leadId, ruleSetVersion, operationId, leaseOwner }, evaluate) {
      const task = requalificationTasks.get(taskId);
      if (!task || task.status !== 'processing' || task.leaseOwner !== leaseOwner) {
        return { kind: 'stale_lease' };
      }

      let deduplicated = false;
      let decision;
      let existing = qualificationsByOperationId.get(operationId);
      if (!existing) {
        for (const q of qualifications.values()) {
          if (q.operationId === operationId) {
            existing = q;
            qualificationsByOperationId.set(operationId, q);
            break;
          }
        }
      }
      if (existing) {
        deduplicated = true;
        decision = existing.decision;
      } else {
        const lead = leads.get(uuid(leadId));
        if (!lead) throw Object.assign(new Error('Lead not found'), { code: 'LEAD_NOT_FOUND', permanent: true });
        const ruleSet = ruleSets.get(ruleSetVersion);
        if (!ruleSet) throw Object.assign(new Error('Rule set not found'), { code: 'RULE_SET_NOT_FOUND', permanent: true });

        const evaluated = evaluate(facts(lead), {
          threshold: ruleSet.threshold,
          discardThreshold: ruleSet.discardThreshold,
          rules: ruleSet.rules,
        });
        decision = evaluated.decision;
        const record = {
          id: randomUUID(),
          leadId: uuid(leadId),
          ruleSetVersion,
          operationId,
          decision,
          score: evaluated.score,
          breakdown: clone(evaluated.breakdown),
          createdAt: now(),
        };
        qualifications.set(record.id, record);
        qualificationsByOperationId.set(operationId, record);
      }

      const current = now();
      task.status = 'completed';
      task.decision = decision;
      task.lastErrorCode = null;
      task.leaseOwner = null;
      task.leaseExpiresAt = null;
      task.completedAt = current;
      task.updatedAt = current;
      activeTasks.delete(task);

      const job = requalificationJobs.get(jobId);
      if (job) {
        job.remainingTasks = Math.max(0, (job.remainingTasks ?? 1) - 1);
        syncJobCompletion(job);
      }
      return { kind: 'completed', decision, deduplicated };
    },

    async retryTask({ taskId, leaseOwner, delayMs, errorCode }) {
      const task = requalificationTasks.get(taskId);
      if (!task || task.status !== 'processing' || task.leaseOwner !== leaseOwner) {
        return { kind: 'stale_lease' };
      }
      const current = now();
      task.status = 'pending';
      task.nextRunAt = new Date(current.getTime() + delayMs);
      task.leaseOwner = null;
      task.leaseExpiresAt = null;
      task.lastErrorCode = errorCode;
      task.updatedAt = current;
      return { kind: 'retried' };
    },

    async failTask({ taskId, jobId, leaseOwner, errorCode }) {
      const task = requalificationTasks.get(taskId);
      if (!task || task.status !== 'processing' || task.leaseOwner !== leaseOwner) {
        return { kind: 'stale_lease' };
      }
      const current = now();
      task.status = 'failed';
      task.leaseOwner = null;
      task.leaseExpiresAt = null;
      task.lastErrorCode = errorCode;
      task.completedAt = current;
      task.updatedAt = current;
      activeTasks.delete(task);
      const job = requalificationJobs.get(jobId);
      if (job) {
        job.remainingTasks = Math.max(0, (job.remainingTasks ?? 1) - 1);
        job.failedTasks = (job.failedTasks ?? 0) + 1;
        syncJobCompletion(job);
      }
      return { kind: 'failed' };
    },
  };
}
