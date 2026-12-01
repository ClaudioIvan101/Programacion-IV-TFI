import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { METHODS } from 'node:http';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';

const requests = new AsyncLocalStorage();
const uuid = z.uuid();
export const REQUEST_ID_HEADER = 'X-Request-Id';

const writeToStdout = (line) => process.stdout.write(line + '\n');

function emit(fields, writeLog = writeToStdout) {
  writeLog(JSON.stringify({ timestamp: new Date().toISOString(), service: 'express', ...fields }));
}

export function getCorrelationId() {
  return requests.getStore()?.correlationId;
}

export function logRequestError(status, code) {
  requests.getStore()?.log({
    event: 'http.error',
    level: status >= 500 ? 'error' : 'warn',
    status,
    code,
  });
}

export function logDiagnostic(event, level, code) {
  const fields = { event, level, code };
  const context = requests.getStore();
  if (context) context.log(fields);
  else emit({ correlationId: null, ...fields });
}

export function requestContext(writeLog) {
  return function observeRequest(req, res, next) {
    const suppliedId = uuid.safeParse(req.get(REQUEST_ID_HEADER));
    const correlationId = suppliedId.success ? suppliedId.data : randomUUID();
    const started = performance.now();
    const method = METHODS.includes(req.method) ? req.method : 'OTHER';

    function log(fields) {
      emit({ correlationId, method, ...fields }, writeLog);
    }

    res.set(REQUEST_ID_HEADER, correlationId);
    res.once('close', () => {
      log({
        event: 'http.request',
        level: 'info',
        status: res.headersSent ? res.statusCode : null,
        durationMs: Math.round(performance.now() - started),
        aborted: !res.writableFinished,
      });
    });
    requests.run({ correlationId, log }, next);
  };
}
