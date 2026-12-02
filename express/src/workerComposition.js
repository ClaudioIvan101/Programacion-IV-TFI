import { createPostgresPool } from './infra/postgres.js';
import { createPerformanceMetrics } from './infra/performanceMetrics.js';
import { createPostgresRequalificationQueueRepository } from './infra/requalificationQueueRepository.js';
import { createPostgresAssignmentRepository } from './infra/assignmentRepository.js';
import { createAssignmentNotifier } from './infra/assignmentNotifier.js';
import { makeAssignmentUseCases } from './domain/assignments/assignmentUseCases.js';
import { createRequalificationWorker } from './services/requalificationWorker.js';
import { createPostgresQualificationRepository } from './infra/qualificationRepository.js';
import { createConfiguredAiGateway } from './infra/configuredAiGateway.js';
import { createRequalificationExtraction } from './services/requalificationExtraction.js';
import { parseWorkerConfig } from './config/worker.js';

export async function composeWorker(env) {
  const config = parseWorkerConfig(env);
  const notify = createAssignmentNotifier(env.ASSIGNMENT_SMTP_URL);
  const performanceMetrics = createPerformanceMetrics({ enabled: env.PERFORMANCE_METRICS_ENABLED === '1' });
  const aiGateway = await createConfiguredAiGateway(env, performanceMetrics);
  const pool = createPostgresPool(env, { performanceMetrics });
  const worker = createRequalificationWorker({
    extractHistorical: createRequalificationExtraction(aiGateway, createPostgresQualificationRepository(pool)),
    queueRepository: createPostgresRequalificationQueueRepository(pool), ...config, performanceMetrics,
    onTaskError: detail => console.error(JSON.stringify({ event: 'worker.task_error', ...detail })),
  });
  const assignments = makeAssignmentUseCases({ repository: createPostgresAssignmentRepository(pool), notify });
  return { worker, pool, recoverNotifications: env.ASSIGNMENT_SMTP_URL ? assignments.recoverPending : null };
}
