import { performance, monitorEventLoopDelay } from 'node:perf_hooks';

const outcome = (error) => ['TIMEOUT', 'DEADLINE_EXCEEDED'].includes(error?.code) ? 'timeout' : 'error';
const percentile = (values, value) => values.length ? values[Math.ceil(values.length * value) - 1] : null;

// Opt-in, in-process collector. It has no HTTP export and never stores request,
// query, credential or provider bodies. Each window owns its observations.
export function createPerformanceMetrics({
  enabled = false, now = () => performance.now(), cpuUsage = () => process.cpuUsage(),
  memoryUsage = () => process.memoryUsage(),
  createDelayHistogram = () => monitorEventLoopDelay({ resolution: 10 }),
  maxSamples = 4096,
} = {}) {
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > 100_000) throw Error('Invalid metric sample limit');
  let active = false;
  let generation = 0;
  let started;
  let cpuStart;
  let rssPeak = 0;
  let histogram;
  let timer;
  let series;
  let httpOutcomes;
  let gatewayOutcomes;
  let workerOutcomes;
  let usage;
  let last = null;
  const begin = () => active ? { generation, at: now() } : null;
  const current = (token) => active && token?.generation === generation;
  const increment = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1; };
  const sampleMemory = () => { rssPeak = Math.max(rssPeak, memoryUsage().rss); };
  function addSample(name, durationMs) {
    if (!active || !Object.hasOwn(series, name) || typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return false;
    const duration = Math.max(0, durationMs);
    const item = series[name];
    item.count++;
    item.sum += duration;
    if (item.values.length < maxSamples) item.values.push(duration);
    return true;
  }
  function record(token, name) {
    if (!current(token)) return false;
    return addSample(name, now() - token.at);
  }
  function recordDuration(name, durationMs) {
    return addSample(name, durationMs);
  }
  function recordWorkerOutcome(key) {
    if (!active || !key) return;
    increment(workerOutcomes, key);
  }
  function summarize(item) {
    const sorted = [...item.values].sort((a, b) => a - b);
    return { count: item.count, samples: sorted.length, truncated: item.count > sorted.length,
      meanMs: item.count ? item.sum / item.count : null,
      p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95), p99Ms: percentile(sorted, 0.99) };
  }
  function snapshot() {
    if (!active) return last;
    sampleMemory();
    const elapsedMs = Math.max(0, now() - started);
    const cpu = cpuUsage();
    const cpuMs = ((cpu.user - cpuStart.user) + (cpu.system - cpuStart.system)) / 1000;
    const delay = (value) => histogram.count ? value / 1e6 : null;
    return {
      window: { elapsedMs },
      http: { duration: summarize(series.http), outcomes: { ...httpOutcomes },
        requestsPerSecond: elapsedMs ? series.http.count * 1000 / elapsedMs : null },
      database: { query: summarize(series.query), poolWait: summarize(series.poolWait) },
      gateway: { duration: summarize(series.gateway), outcomes: { ...gatewayOutcomes }, usage: { ...usage } },
      worker: { queueWait: summarize(series.queueWait), taskDuration: summarize(series.taskDuration), outcomes: { ...workerOutcomes } },
      runtime: { cpuMs, cpuPercent: elapsedMs ? cpuMs * 100 / elapsedMs : null, rssPeakBytes: rssPeak,
        eventLoopDelay: { samples: Number(histogram.count), minMs: delay(histogram.min), maxMs: delay(histogram.max),
          meanMs: delay(histogram.mean), p95Ms: delay(histogram.percentile(95)), p99Ms: delay(histogram.percentile(99)) } },
    };
  }
  const collector = {
    enabled,
    begin, record, recordDuration, recordWorkerOutcome, snapshot,
    start() {
      if (!enabled) return;
      if (timer) clearInterval(timer);
      histogram ??= createDelayHistogram();
      histogram.disable();
      histogram.reset();
      histogram.enable();
      generation++;
      active = true;
      started = now();
      cpuStart = cpuUsage();
      rssPeak = 0;
      series = Object.fromEntries(['http', 'query', 'poolWait', 'gateway', 'queueWait', 'taskDuration'].map((name) => [name, { values: [], count: 0, sum: 0 }]));
      httpOutcomes = {};
      gatewayOutcomes = {};
      workerOutcomes = {};
      usage = { inputTokens: 0, outputTokens: 0 };
      sampleMemory();
      timer = setInterval(sampleMemory, 100);
      timer.unref();
    },
    stop() {
      if (!active) return last;
      last = snapshot();
      active = false;
      clearInterval(timer);
      timer = undefined;
      histogram.disable();
      return last;
    },
    middleware(_req, res, next) {
      const token = begin();
      if (token) {
        let observed = false;
        const finish = () => {
          if (observed) return;
          observed = true;
          if (record(token, 'http')) increment(httpOutcomes, !res.writableFinished ? 'aborted'
            : res.statusCode === 429 ? 'rate_limited' : res.statusCode >= 500 ? 'server_error'
              : res.statusCode >= 400 ? 'client_error' : 'success');
        };
        res.once('finish', finish);
        res.once('close', finish);
      }
      next();
    },
    instrumentGateway(client) {
      if (!enabled) return client;
      return { ...client, async structuredCompletion(...args) {
        const token = begin();
        try {
          const result = await client.structuredCompletion(...args);
          if (record(token, 'gateway')) {
            increment(gatewayOutcomes, 'success');
            for (const [source, target] of [['input_tokens', 'inputTokens'], ['output_tokens', 'outputTokens']]) {
              const count = result?.usage?.[source];
              if (Number.isSafeInteger(count) && count >= 0) usage[target] += count;
            }
          }
          return result;
        } catch (error) {
          if (record(token, 'gateway')) increment(gatewayOutcomes, outcome(error));
          throw error;
        }
      } };
    },
  };
  return collector;
}

export function instrumentPostgresPool(pool, metrics) {
  if (!metrics?.enabled) return pool;
  const wrapClient = (client) => new Proxy(client, {
    get(target, property) {
      if (property === 'query') return (...args) => {
        const token = metrics.begin();
        const callback = args.at(-1);
        if (typeof callback === 'function') {
          const observed = (...result) => { metrics.record(token, 'query'); callback(...result); };
          try { return target.query(...args.slice(0, -1), observed); }
          catch (error) { metrics.record(token, 'query'); throw error; }
        }
        try {
          const result = target.query(...args);
          // Repository queries use pg's Promise/callback APIs, not Query streams.
          return Promise.resolve(result).finally(() => metrics.record(token, 'query'));
        } catch (error) { metrics.record(token, 'query'); throw error; }
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  let wrapped;
  wrapped = new Proxy(pool, {
    get(target, property) {
      if (property === 'connect') return (callback) => {
        const token = metrics.begin();
        if (callback) return target.connect((error, client, release) => {
          metrics.record(token, 'poolWait');
          callback(error, client && wrapClient(client), release);
        });
        try { return target.connect().then((client) => {
          metrics.record(token, 'poolWait');
          return wrapClient(client);
        }, (error) => { metrics.record(token, 'poolWait'); throw error; }); }
        catch (error) { metrics.record(token, 'poolWait'); throw error; }
      };
      // pg Pool.query checks out through this.connect; time the client query
      // there, not again around the enclosing pool query (which includes wait).
      if (property === 'query') return (...args) => target.query.apply(wrapped, args);
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return wrapped;
}
