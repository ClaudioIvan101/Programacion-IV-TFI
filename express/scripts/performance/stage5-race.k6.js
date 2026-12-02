import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const config = JSON.parse(open(__ENV.BLOCK7_CONFIG));
const WARMUP_WAVES = 5; // 10 s a 1 ola cada 2 s
const MEASURED_WAVES = 17; // ~34 s medidos a 1 ola cada 2 s

const pairDuration = new Trend('race_pair_duration', true);
const httpDuration = new Trend('race_http_duration', true);
const unexpectedFailures = new Rate('race_unexpected_errors');
const measuredWaves = new Counter('race_measured_waves');
const distinctCollisions = new Counter('race_distinct_collisions');
const idempotentReplays = new Counter('race_idempotent_replays');
const status200 = new Counter('race_status_200');
const conflicts409 = new Counter('race_conflicts_409');
const rateLimited429 = new Counter('race_rate_limited_429');
const serverErrors5xx = new Counter('race_server_errors_5xx');
const timeouts = new Counter('race_timeouts');

export const options = {
  scenarios: {
    race_turns: {
      executor: 'constant-arrival-rate',
      rate: 1,
      timeUnit: '2s',
      duration: '44s', // 10 s warmup (5 olas) + ~34 s medidos (17 olas)
      preAllocatedVUs: 6,
      maxVUs: 12,
      exec: 'runRaceWave',
      gracefulStop: '20s',
    },
  },
  thresholds: {
    race_unexpected_errors: ['rate==0'],
    race_measured_waves: ['count==17'],
    dropped_iterations: ['count==0'],
    checks: ['rate==1'],
  },
};

function control(action) {
  const response = http.post(`${config.control}/${action}`, null, {
    headers: { Authorization: `Bearer ${__ENV.BLOCK7_CONTROL_TOKEN}` },
    timeout: '5s',
    tags: { phase: 'control' },
  });
  if (response.status !== 200) throw Error('Measurement control failed');
}

export function runRaceWave() {
  const index = exec.scenario.iterationInTest;
  if (index === WARMUP_WAVES) control('start');
  if (index >= WARMUP_WAVES + MEASURED_WAVES) return;
  const measuredPhase = index >= WARMUP_WAVES;
  const phase = measuredPhase ? 'measure' : 'warmup';
  const conversationId = config.conversations[index % config.conversations.length];
  const duplicateKeyWave = index % 3 === 2;
  const url = `${config.baseUrl}/conversations/${conversationId}/turn`;

  const sharedKey = `${config.runId}-dup-${index}`;
  const req1Key = duplicateKeyWave ? sharedKey : `${config.runId}-a-${index}`;
  const req2Key = duplicateKeyWave ? sharedKey : `${config.runId}-b-${index}`;
  const body1 = JSON.stringify({ content: `Turno concurrente A ${index}` });
  const body2 = duplicateKeyWave ? body1 : JSON.stringify({ content: `Turno concurrente B ${index}` });

  const makeHeaders = (key) => ({
    Authorization: `Bearer ${__ENV.BLOCK7_TOKEN}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': key,
  });

  const started = Date.now();
  const responses = http.batch([
    ['POST', url, body1, { headers: makeHeaders(req1Key), timeout: '10s', tags: { phase, kind: duplicateKeyWave ? 'idempotent_pair' : 'distinct_race' } }],
    ['POST', url, body2, { headers: makeHeaders(req2Key), timeout: '10s', tags: { phase, kind: duplicateKeyWave ? 'idempotent_pair' : 'distinct_race' } }],
  ]);
  const elapsed = Date.now() - started;

  const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
  let valid = false;
  if (duplicateKeyWave) {
    if (statuses[0] === 200 && statuses[1] === 200) {
      try {
        valid = responses[0].json('assistantMessage') === responses[1].json('assistantMessage');
      } catch { valid = false; }
    }
  } else {
    valid = statuses[0] === 200 && statuses[1] === 409;
  }

  check(valid, {
    'concurrent turn pair enforces single winner per version or idempotent replay': (ok) => ok,
  });

  if (measuredPhase) {
    pairDuration.add(elapsed);
    measuredWaves.add(1);
    unexpectedFailures.add(!valid);
    distinctCollisions.add(!duplicateKeyWave && valid ? 1 : 0);
    idempotentReplays.add(duplicateKeyWave && valid ? 1 : 0);
    for (const res of responses) {
      httpDuration.add(res.timings.duration);
      status200.add(res.status === 200 ? 1 : 0);
      conflicts409.add(res.status === 409 ? 1 : 0);
      rateLimited429.add(res.status === 429 ? 1 : 0);
      serverErrors5xx.add(res.status >= 500 ? 1 : 0);
      timeouts.add(res.error_code === 1050 ? 1 : 0);
    }
  }
}

export function teardown() {
  control('stop');
}

export function handleSummary(data) {
  const metrics = Object.fromEntries(Object.entries(data.metrics).map(([name, metric]) =>
    [name, { type: metric.type, values: metric.values, thresholds: metric.thresholds }]));
  return { [__ENV.BLOCK7_K6_SUMMARY]: JSON.stringify({ metrics }, null, 2) };
}
