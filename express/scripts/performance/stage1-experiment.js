import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreLead, validateRuleSet } from '../../src/domain/leads/qualifyLead.js';

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = (value) => {
  const hex = hash(value).slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = '8';
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
};

export const protocol = freeze({
  version: 1, experimentId: 'block7-stage1-v1', generatorVersion: 1, seed: 20261201, count: 2000,
  traffic: {
    conversations: 20, maxVirtualUsers: 8, turnsPerSecond: 0.5,
    warmupSeconds: 10, measurementSeconds: 60, repetitions: 3,
    sequence: ['GET context', 'POST turn', 'GET messages'], actorRole: 'administrador',
    conversationScheduling: 'one outstanding turn per conversation; fixed round-robin',
    authentication: 'one login before each repetition, never one login per turn',
  },
  provider: { mode: 'controlled', responseDelayMs: 100, failureRate: 0, paidCalls: 0 },
  scenarios: ['baseline', 'naive', 'queued', 'queued-faults'],
  snapshot: {
    ruleSetVersion: 1, factsVersion: 'sha256 of frozen facts',
    conflict: 'do not overwrite current facts or chat; record result against captured facts and rules',
    logicalKey: 'experimentId + leadId + factsSha256 + rulesSha256',
  },
  acceptance: {
    maxChatP95Ratio: 1.2, maxUnexpectedErrorRate: 0.01, missingOrDuplicateEffects: 0,
    maxAttempts: 3, retriesMs: [250, 1000],
    note: 'Experiment design defaults, not professor requirements or measured results; change requires protocol version bump and rerun all scenarios.',
  },
  metrics: [
    { component: 'chat', values: ['p50', 'p95', 'p99', 'requests/s', 'errors by class', 'persisted message correctness'], source: 'external HTTP client and persisted-state assertions' },
    { component: 'batch', values: ['completion duration', 'leads/s', 'state counts', 'attempts'], source: 'job lifecycle and result accounting, not HTTP acceptance latency' },
    { component: 'api-worker', values: ['CPU', 'RSS', 'event loop delay'], source: 'per-process Node CPU/memory and monitorEventLoopDelay in stage 2' },
    { component: 'postgres', values: ['query duration', 'pool wait', 'lock wait'], source: 'client timing, pool counters and PostgreSQL statistics in stage 2' },
    { component: 'gateway', values: ['latency', 'timeouts', 'errors', 'provider calls', 'token usage'], source: 'gateway request lifecycle; controlled provider monetary cost is zero' },
  ],
  destination: { host: '127.0.0.1', database: 'block7_benchmark_test', schema: 'block7_737461676531', owner: 'block7-stage1-v1' },
});

export const ruleSet = freeze({
  version: 1,
  definition: {
    name: 'Synthetic Block 7 experiment v1', threshold: 70, discardThreshold: 45, status: 'draft',
    rules: [
      { type: 'minimumBudget', currency: 'USD', minimumAmount: 100000, points: 40, partialEnabled: true, partialPoints: 20 },
      { type: 'hasNeeds', points: 20 }, { type: 'hasUrgency', points: 10 },
      { type: 'customCriteria', id: 'visit ready', name: 'Visit ready', points: 20 },
      { type: 'dataCompleteness', fullPoints: 10, partialPoints: 5 },
    ],
  },
});

// Outcomes are hand-calculated fixtures, never derived from scoreLead.
const cases = freeze([
  { id: 'qualified', amount: 120000, currency: 'USD', needs: 'Apartment', urgency: 'Soon', visit: true, decision: 'qualified', score: 100 },
  { id: 'review', amount: 85000, currency: 'USD', needs: 'House', urgency: 'Later', visit: false, decision: 'review', score: 60 },
  { id: 'not-qualified', amount: 50000, currency: 'USD', needs: 'Land', urgency: 'Later', visit: false, decision: 'not_qualified', score: 40 },
  { id: 'missing-budget', amount: null, currency: null, needs: 'House', urgency: 'Soon', visit: true, decision: 'pending', score: null },
  { id: 'other-currency', amount: 150000, currency: 'ARS', needs: 'Apartment', urgency: 'Soon', visit: true, decision: 'review', score: 60 },
  { id: 'missing-needs', amount: 120000, currency: 'USD', needs: null, urgency: 'Soon', visit: true, decision: 'pending', score: null },
  { id: 'minimum-boundary', amount: 100000, currency: 'USD', needs: 'House', urgency: 'Soon', visit: false, decision: 'qualified', score: 80 },
  { id: 'partial-boundary', amount: 80000, currency: 'USD', needs: 'Apartment', urgency: 'Later', visit: false, decision: 'review', score: 60 },
]);

export function assertIsolatedDestination(target) {
  if (!target || !['127.0.0.1', 'localhost'].includes(target.host)
    || target.database !== protocol.destination.database || target.schema !== protocol.destination.schema
    || target.owner !== protocol.experimentId) {
    throw new Error('Only the reserved local experiment database and owned schema are allowed');
  }
}

export function createExperiment({ seed = protocol.seed, count = protocol.count } = {}) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff
    || !Number.isSafeInteger(count) || count < 2000 || count > 20000 || count % cases.length !== 0) {
    throw new Error('Expected an unsigned 32-bit seed and 2000..20000 leads divisible by eight');
  }
  const campaignId = uuid([seed, 'campaign']);
  const formId = uuid([seed, 'form']);
  const leads = Array.from({ length: count }, (_, index) => {
    const item = cases[index % cases.length];
    const suffix = hash([seed, index]).slice(0, 10);
    const facts = {
      name: `Synthetic Lead ${index + 1}`, email: `lead-${suffix}-${index}@example.invalid`,
      phone: `+999000${String(index).padStart(6, '0')}`,
      campaignId: index % 3 ? campaignId : null,
      channel: index % 2 ? 'simulated_messaging' : 'form', formId: index % 2 ? null : formId,
      needs: item.needs, budgetAmount: item.amount, budgetCurrency: item.currency, urgency: item.urgency,
      zone: index % 2 ? 'North' : 'South', financing: index % 3 ? 'Own funds' : 'Credit',
      customChecks: { 'visit ready': item.visit },
    };
    // Forms always belong to their declared campaign; unassociated leads have no form.
    if (facts.formId) facts.campaignId = campaignId;
    return {
      id: uuid([seed, 'lead', index]), caseId: item.id, facts, factsSha256: hash(facts),
      ruleSetVersion: ruleSet.version, expected: { decision: item.decision, score: item.score },
    };
  });
  const origins = { campaigns: [{ id: campaignId, channels: ['form', 'simulated_messaging'] }], forms: [{ id: formId, campaignId }] };
  const manifest = {
    experimentId: protocol.experimentId, generatorVersion: protocol.generatorVersion, seed, total: count,
    rulesSha256: hash(ruleSet), protocolSha256: hash(protocol), datasetSha256: hash({ origins, leads }),
    cases: Object.fromEntries(cases.map((item) => [item.id, leads.filter((lead) => lead.caseId === item.id).length])),
    decisions: Object.fromEntries(['qualified', 'review', 'not_qualified', 'pending'].map((decision) =>
      [decision, leads.filter((lead) => lead.expected.decision === decision).length])),
  };
  return freeze({ ruleSet, origins, leads, manifest });
}

export function validateExperiment(experiment) {
  const { manifest, leads } = experiment;
  const expected = createExperiment({ seed: manifest.seed, count: manifest.total });
  if (JSON.stringify(experiment) !== JSON.stringify(expected)) throw new Error('Fixture or manifest differs from the frozen recipe');
  validateRuleSet(experiment.ruleSet.definition);
  if (new Set(leads.map((lead) => lead.id)).size !== leads.length) throw new Error('Duplicate lead identifiers');
  for (const lead of leads) {
    const actual = scoreLead(lead.facts, experiment.ruleSet.definition);
    if (actual.decision !== lead.expected.decision || actual.score !== lead.expected.score) {
      throw new Error(`Scoring differs from the independent expected outcome for ${lead.caseId}`);
    }
  }
  assertIsolatedDestination(protocol.destination);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || !['--manifest', '--fixture', '--protocol'].includes(args[0])) {
      throw new Error('Usage: node scripts/performance/stage1-experiment.js --manifest|--fixture|--protocol');
    }
    const fixture = createExperiment();
    validateExperiment(fixture);
    console.log(JSON.stringify(args[0] === '--fixture' ? fixture : args[0] === '--protocol' ? protocol : fixture.manifest, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
