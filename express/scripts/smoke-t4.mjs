import { validateT4Completion } from '../src/validators/t4Completion.js';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

class SmokeFailure extends Error {}

function requireCondition(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

const pythonDir = fileURLToPath(new URL('../../python/', import.meta.url));
const suppliedPython = process.env.T4_SMOKE_PYTHON;
const windows = process.platform === 'win32';

// No se propagan credenciales, configuración de proveedores ni claves del entorno.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  ['path', 'pathext', 'systemroot', 'windir', 'temp', 'tmp', 'tmpdir', 'home', 'userprofile', 'localappdata', 'homedrive', 'homepath']
    .includes(name.toLowerCase()),
));

function pythonExecutable() {
  const probe = [
    'import importlib.util, sys',
    'print(sys.executable)',
    "print(', '.join(name for name in ('django', 'jwt', 'cryptography', 'jsonschema', 'referencing') if importlib.util.find_spec(name) is None))",
  ].join('; ');
  const launcher = suppliedPython ?? (windows ? 'py' : 'python3');
  const argv = !suppliedPython && windows ? ['-3'] : [];
  const result = spawnSync(launcher, [...argv, '-B', '-c', probe], {
    env: childEnv, windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  requireCondition(result.status === 0, 'No se pudo iniciar Python. Use T4_SMOKE_PYTHON para indicar el intérprete.');
  const [executable, missing] = result.stdout.trimEnd().split(/\r?\n/);
  requireCondition(executable && !missing, `Faltan dependencias de Python: ${missing ?? 'intérprete no identificado'}.`);
  // Windows: se inicia el ejecutable real, no el lanzador py, para cerrarlo sin dejar procesos hijos.
  return executable;
}

function listenPort(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    const limit = setTimeout(() => finish(undefined, 'Django no publicó el puerto a tiempo.'), 8000);
    const data = (chunk) => {
      output = (output + chunk).slice(-512);
      const match = /Development server listening on port (\d+)\r?\n/.exec(output);
      if (match) finish(Number(match[1]));
    };
    function finish(port, failure) {
      clearTimeout(limit);
      child.stdout.off('data', data);
      if (failure) reject(new SmokeFailure(failure));
      else resolve(port);
    }
    child.stdout.setEncoding('utf8').on('data', data);
    child.once('error', () => finish(undefined, 'No se pudo iniciar el proceso Django.'));
    child.once('close', () => finish(undefined, 'Django terminó antes de anunciar el puerto.'));
  });
}

const loadFixture = async (path) =>
  JSON.parse(await readFile(new URL(`../../contracts/${path}`, import.meta.url), 'utf8'));

async function verifyCorrelatedTurn(aiGateway, readDjangoLogs, expectedStatus) {
  const [{ createApp }, { makeRunConversationTurn }] = await Promise.all([
    import('../src/app.js'),
    import('../src/domain/ai/runConversationTurn.js'),
  ]);
  const expressLogs = [];
  const runConversationTurn = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    aiGateway,
    conversationTurnRepository: {
      loadTurn: async () => ({ version: '1', context: null, messages: [] }),
      saveTurn: async () => ({}),
    },
  });
  const server = createApp({
    authenticate: async () => ({ id: randomUUID(), role: 'administrador', status: 'active' }),
    leads: { runConversationTurn },
    writeRequestLog: (line) => expressLogs.push(JSON.parse(line)),
  }).listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const suppliedId = randomUUID();
    const url = new URL('/conversations/' + randomUUID() + '/turn', 'http://127.0.0.1:' + server.address().port);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': expectedStatus === 200 ? suppliedId : 'untrusted-id-marker',
      },
      body: JSON.stringify({ content: 'synthetic-message-marker' }),
      signal: AbortSignal.timeout(5000),
    });
    requireCondition(response.status === expectedStatus, 'El estado del turno correlacionado fue inesperado.');
    const id = response.headers.get('x-request-id');
    const body = await response.json();
    if (expectedStatus === 200) {
      requireCondition(id === suppliedId && typeof body.assistantMessage === 'string' && !body.humanReviewRequired,
        'El turno exitoso no conservó su identificador o no usó la respuesta del gateway.');
    } else {
      requireCondition(id !== 'untrusted-id-marker' && body.error?.request_id === id,
        'El turno fallido no devolvió el identificador generado por Express.');
    }

    const logsFor = (logs) => logs.filter((entry) => entry.correlationId === id);
    const expiresAt = Date.now() + 2000;
    let djangoRecords;
    do {
      djangoRecords = [];
      for (const line of readDjangoLogs().split(/\r?\n/).slice(0, -1)) {
        if (line.startsWith('{')) djangoRecords.push(JSON.parse(line));
      }
      djangoRecords = logsFor(djangoRecords);
      if (djangoRecords.some((entry) => entry.event === 'http.request')) break;
      await delay(20);
    } while (Date.now() < expiresAt);

    const expressRecords = logsFor(expressLogs);
    requireCondition(expressRecords.some((entry) => entry.service === 'express' && entry.event === 'http.request' && entry.status === expectedStatus),
      'El turno no aparece con su ID en el log de Express.');
    requireCondition(djangoRecords.some((entry) => entry.service === 'django' && entry.event === 'http.request' && entry.status === (expectedStatus === 200 ? 200 : 401)),
      'Django no usó el mismo identificador en su log.');
    if (expectedStatus !== 200) {
      requireCondition(expressRecords.some((entry) => entry.event === 'http.error' && entry.code === 'BAD_GATEWAY') &&
        djangoRecords.some((entry) => entry.event === 'http.error' && entry.code === 'UNAUTHENTICATED'),
        'El mismo ID debe permitir encontrar los errores de ambos servicios.');
    }
    requireCondition(!/synthetic-message-marker|untrusted-id-marker/.test(JSON.stringify(expressLogs) + readDjangoLogs()),
      'Los logs reflejaron datos de entrada que debían omitirse.');
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

async function verify() {
  const executable = pythonExecutable();

  let createServiceTokenProvider;
  let createAiGatewayClient;
  try {
    ({ createServiceTokenProvider } = await import('../src/infra/serviceJwtIssuer.js'));
    ({ createAiGatewayClient } = await import('../src/infra/aiGatewayClient.js'));
  } catch {
    throw new SmokeFailure('No se pudieron cargar los módulos de Express. Verifique npm ci.');
  }

  const schemaNames = { request: 'request', response: 'response', result: 'result', leadData: 'lead-data' };
  const schemas = Object.fromEntries(await Promise.all(Object.entries(schemaNames).map(async ([key, name]) =>
    [key, await loadFixture(`schemas/${name}.schema.json`)])));
  const request = await loadFixture('examples/valid/request-partial.json');
  const expected = {
    data: {
      assistant_message: '¿Tu presupuesto está en pesos argentinos o en dólares?',
      extracted_data: { contacto: null, necesidades: null, presupuesto: null, urgencia: null },
      summary: 'Los datos declarados quedan sujetos a revisión comercial.',
      next_question_key: 'presupuesto',
      missing_fields: ['necesidades', 'presupuesto', 'urgencia', 'contacto'],
    },
    usage: { input_tokens: 0, output_tokens: 0 },
    model: 'contract-example-not-a-provider',
    latency_ms: 0,
  };

  // La clave privada es efímera y queda solo en Node. Django recibe un archivo PEM público.
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const getServiceToken = await createServiceTokenProvider({ privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const directory = await mkdtemp(join(tmpdir(), 'tfiprog-t4-smoke-'));
  const publicFile = join(directory, 'service-public.pem');
  let child;
  let closed;
  try {
    await writeFile(publicFile, publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx', mode: 0o600 });
    child = spawn(executable, ['-B', '-m', 'backend'], {
      cwd: pythonDir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...childEnv, DJANGO_SETTINGS_MODULE: 'backend.settings', HOST: '127.0.0.1', PORT: '0',
        AI_GATEWAY_ENV: 'production', AI_GATEWAY_PROVIDER: 'fake', AI_GATEWAY_SERVICE_JWT_PUBLIC_KEY_FILE: publicFile,
      },
    });
    closed = new Promise((resolve) => child.once('close', resolve));
    let djangoOutput = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { djangoOutput += chunk; });
    const port = await listenPort(child);
    requireCondition(port > 0 && port <= 65535, 'Django anunció un puerto inválido.');
    const baseUrl = `http://127.0.0.1:${port}`;
    const metadata = () => ({ idempotencyKey: randomUUID(), requestId: randomUUID(), deadline: new Date(Date.now() + 5000).toISOString() });

    // El único caso que evita el cliente es el que debe omitir Authorization.
    const rejected = metadata();
    const unauthorized = await fetch(`${baseUrl}/v1/structured-completions`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json', 'Idempotency-Key': rejected.idempotencyKey,
        'X-Request-Id': rejected.requestId, 'X-Deadline': rejected.deadline,
      },
      body: JSON.stringify(request),
    });
    requireCondition(unauthorized.status === 401 && unauthorized.headers.get('www-authenticate') === 'Bearer',
      'Django no respondió 401 con desafío Bearer a la solicitud sin credencial.');
    const error = (await unauthorized.json()).error;
    requireCondition(error?.code === 'UNAUTHENTICATED' && error.request_id === rejected.requestId,
      'La respuesta 401 no respetó el contrato T4.');

    const client = createAiGatewayClient({ baseUrl, getServiceToken, schemas, httpAuthorization: { origin: baseUrl, environment: 'test' } });
    const response = await client.structuredCompletion(request, metadata());
    // Django mide latencia en ejecución; el resto debe coincidir con la respuesta aprobada.
    requireCondition(isDeepStrictEqual({ ...response, latency_ms: expected.latency_ms }, expected),
      'La respuesta autorizada no coincidió con la respuesta segura esperada de T4.');

    // Error real de autenticación: Django rechaza un token firmado con otra
    // clave y el cliente lo clasifica como HTTP 401, sin filtrar detalles.
    const { privateKey: foreignKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const foreignProvider = await createServiceTokenProvider({
      privateKeyPem: foreignKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    const foreignClient = createAiGatewayClient({
      baseUrl, getServiceToken: foreignProvider, schemas,
      httpAuthorization: { origin: baseUrl, environment: 'test' },
    });
    const foreignError = await foreignClient.structuredCompletion(request, metadata()).then(
      () => undefined,
      (error) => error,
    );
    requireCondition(foreignError?.code === 'HTTP_ERROR' && foreignError?.status === 401,
      'Django no rechazó el token de otra clave, o el cliente no lo clasificó como HTTP 401.');

    // Error local de credenciales: si el emisor falla, el cliente no llega a Django.
    const brokenClient = createAiGatewayClient({
      baseUrl, getServiceToken: async () => { throw new Error('sin clave'); }, schemas,
      httpAuthorization: { origin: baseUrl, environment: 'test' },
    });
    const credentialsError = await brokenClient.structuredCompletion(request, metadata()).then(
      () => undefined,
      (error) => error,
    );
    requireCondition(credentialsError?.code === 'CREDENTIALS',
      'El cliente no clasificó el fallo del emisor como CREDENTIALS.');

    await verifyCorrelatedTurn(client, () => djangoOutput, 200);
    await verifyCorrelatedTurn(foreignClient, () => djangoOutput, 502);
  } finally {
    try {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        const exited = await Promise.race([closed.then(() => true), delay(2000, false, { ref: false })]);
        if (!exited) {
          child.kill('SIGKILL');
          const stopped = await Promise.race([closed.then(() => true), delay(2000, false, { ref: false })]);
          requireCondition(stopped, 'No se confirmó el cierre del proceso Django iniciado por la prueba.');
        }
      }
    } finally {
      await unlink(publicFile).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(directory);
    }
  }
}

try {
  await verify();
  console.log('T4 por HTTP real: Django respondió 401 sin token, 200 con un JWT de Express y 401 con una clave ajena.');
  console.log('Correlación T4: los turnos exitoso y fallido se encontraron con su ID en Express y Django.');
} catch (error) {
  const explanation = error instanceof SmokeFailure ? error.message
    : error?.code === 'ENOSPC' ? 'No hay espacio para preparar la clave pública temporal.'
      : 'Falló la verificación local de T4. Revise las dependencias y el arranque del gateway.';
  console.error(explanation);
  process.exitCode = 1;
}
