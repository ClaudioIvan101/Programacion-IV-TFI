import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const config = JSON.parse(open(__ENV.BLOCK7_CONFIG));
const traffic = config.protocol.traffic;
if (traffic.conversations !== 20 || traffic.turnsPerSecond !== 0.5 || traffic.maxVirtualUsers !== 8
  || traffic.warmupSeconds !== 10 || traffic.measurementSeconds !== 60 || config.conversations.length !== 20) {
  throw Error('The baseline must use the frozen stage-one protocol');
}
const httpDuration = new Trend('measured_http_duration', true);
const turnDuration = new Trend('measured_chat_duration', true);
const failures = new Rate('measured_unexpected_errors');
const measured = new Counter('measured_turns');
const rateLimited = new Counter('measured_429');
const timeouts = new Counter('measured_timeouts');
const mismatches = new Counter('measured_persistence_mismatches');
export const options = {
  scenarios: {
    baseline: { executor: 'constant-arrival-rate', rate: 1, timeUnit: '2s', duration: '70s',
      preAllocatedVUs: 8, maxVUs: 8, exec: 'baseline', gracefulStop: '35s' },
  },
  thresholds: { measured_unexpected_errors: ['rate<=0.01'], measured_turns: ['count==30'],
    measured_persistence_mismatches: ['count==0'], dropped_iterations: ['count==0'], checks: ['rate==1'] },
};

const authorization = () => ({ Authorization: `Bearer ${__ENV.BLOCK7_TOKEN}` });
function control(action) {
  const response = http.post(`${config.control}/${action}`, null,
    { headers: { Authorization: `Bearer ${__ENV.BLOCK7_CONTROL_TOKEN}` }, timeout: '5s', tags: { phase: 'control' } });
  if (response.status !== 200) throw Error('Measurement control failed');
}
function turn(phase, index) {
  const measuredPhase = phase === 'measure';
  const offset = measuredPhase ? traffic.warmupSeconds * traffic.turnsPerSecond : 0;
  const conversation = config.conversations[(index + offset) % traffic.conversations];
  const content = `Synthetic benchmark ${phase} ${index}`;
  const path = `${config.baseUrl}/conversations/${conversation}`;
  const started = Date.now();
  const request = (method, url, body, extraHeaders = {}) => {
    const response = http.request(method, url, body, { headers: { ...authorization(), ...extraHeaders }, timeout: '10s',
      tags: { phase, name: method === 'POST' ? 'POST turn' : url.endsWith('/context') ? 'GET context' : 'GET messages' } });
    if (measuredPhase) {
      httpDuration.add(response.timings.duration);
      if (response.status === 429) rateLimited.add(1);
      if (response.error_code === 1050) timeouts.add(1);
    }
    return response;
  };
  let valid = true;
  try {
    const context = request('GET', `${path}/context`);
    valid = context.status === 200;
    const result = request('POST', `${path}/turn`, JSON.stringify({ content }),
      { 'Content-Type': 'application/json', 'Idempotency-Key': `${config.runId}-${phase}-${index}` });
    const data = result.status === 200 ? result.json() : null;
    valid = valid && data?.humanReviewRequired !== true && typeof data?.assistantMessage === 'string' && data.assistantMessage.length > 0;
    const history = request('GET', `${path}/messages`);
    const messages = history.status === 200 ? history.json() : null;
    const persisted = Array.isArray(messages) && messages.filter((message) => message.role === 'lead' && message.content === content).length === 1;
    valid = valid && persisted;
    if (measuredPhase && !persisted) mismatches.add(1);
  } catch { valid = false; }
  check(valid, { 'chat request and persistence are correct': (value) => value });
  if (measuredPhase) {
    mismatches.add(0);
    rateLimited.add(0);
    timeouts.add(0);
    measured.add(1);
    failures.add(!valid);
    turnDuration.add(Date.now() - started);
  }
}
export function baseline() {
  const index = exec.scenario.iterationInTest;
  const warmupCount = traffic.warmupSeconds * traffic.turnsPerSecond;
  const measuredCount = traffic.measurementSeconds * traffic.turnsPerSecond;
  if (index === warmupCount) control('start');
  if (index >= warmupCount + measuredCount) return;
  turn(index < warmupCount ? 'warmup' : 'measure', index < warmupCount ? index : index - warmupCount);
}
export function teardown() { control('stop'); }
export function handleSummary(data) {
  // Keep measured metric values, not credentials/configuration or HTTP bodies.
  const metrics = Object.fromEntries(Object.entries(data.metrics).map(([name, metric]) =>
    [name, { type: metric.type, values: metric.values, thresholds: metric.thresholds }]));
  return { [__ENV.BLOCK7_K6_SUMMARY]: JSON.stringify({ metrics }, null, 2) };
}
