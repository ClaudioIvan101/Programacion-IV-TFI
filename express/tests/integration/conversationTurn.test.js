import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { assertHttpError } from '../helpers/assertHttpError.js';
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../../src/app.js";
import { ConversationTurnError, makeRunConversationTurn } from "../../src/domain/ai/runConversationTurn.js";

const conversationId = "11111111-1111-4111-8111-111111111111";
const missingId = "22222222-2222-4222-8222-222222222222";

// Respuesta de ejemplo del caso de uso; solo importa la forma HTTP.
const result = {
  assistantMessage: "¿En qué zona buscás?",
  nextQuestionKey: "presupuesto",
  missingFields: ["presupuesto"],
  context: { contacto: null, necesidades: null, presupuesto: null, urgencia: null },
  needsBudgetCurrencyClarification: true,
  aiAudit: {
    proposal: { contacto: "redacted", necesidades: "omitted", presupuesto: "omitted", urgencia: "omitted", freeText: "redacted" },
    acceptedData: { necesidades: null, presupuesto: null, urgencia: null },
  },
};

let server;
let baseUrl;
let handler;
const authenticate = async (authorization) => ({
  "Bearer test-administrator": { status: "active", role: "administrador" },
  "Bearer test-seller": { status: "active", role: "vendedor" },
  "Bearer test-inactive": { status: "inactive", role: "administrador" },
})[authorization] ?? null;
const adminHeaders = { "Content-Type": "application/json", Authorization: "Bearer test-administrator" };

before(async () => {
  const app = createApp({
    leads: {
      canAccessConversation: async (id) => id === conversationId,
      // Sustituimos el caso de uso para probar únicamente el contrato HTTP.
      authenticate,
      runConversationTurn: (input) => handler(input),
      getConversationContext: async (id) => id === conversationId
        ? { context: { ...result.context, necesidades: "Alquiler" } } : null,
      listMessages: async (_id, { includeTurnResult }) => [
        { id: "legacy", role: "assistant", content: "Mensaje anterior" },
        { id: "new", role: "assistant", content: result.assistantMessage, ...(includeTurnResult && { turnResult: result }) },
      ],
    },
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

function postTurn(conversation = conversationId, body = { content: "Hola" }, authorization = adminHeaders.Authorization) {
  return fetch(`${baseUrl}/conversations/${conversation}/turn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(authorization && { Authorization: authorization }) },
    body: JSON.stringify(body),
  });
}

test("un turno válido responde 200 con la próxima pregunta", async () => {
  let received;
  handler = async (input) => { received = input; return result; };

  const response = await postTurn();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
  // La ruta entrega solo la conversación y el texto nuevo al caso de uso.
  assert.deepEqual(received, { conversationId, content: "Hola" });
});

test("un fallo definitivo de la IA guarda el mensaje y devuelve revisión humana", async () => {
  const saved = [];
  handler = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: {
      loadTurn: async () => ({ version: "17", context: null, messages: [] }),
      saveTurn: async (turn) => { saved.push(turn); },
    },
    aiGateway: {
      structuredCompletion: async () => {
        throw Object.assign(new Error("detalle privado"), { code: "HTTP_ERROR", status: 502 });
      },
    },
  });

  const response = await postTurn();
  assert.equal(response.status, 200);
  const handoff = await response.json();
  assert.equal(handoff.humanReviewRequired, true);
  assert.equal(handoff.context, undefined);
  assert.doesNotMatch(handoff.assistantMessage, /detalle privado/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].leadContent, "Hola");
  assert.equal(saved[0].context, null);
  assert.deepEqual(saved[0].turnResult, handoff);
});

test("solo administración puede consultar sugerencias guardadas de una conversación", async () => {
  const url = `${baseUrl}/conversations/${conversationId}/context`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: "Bearer test-seller" } })).status, 403);
  const response = await fetch(url, { headers: adminHeaders });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { context: { ...result.context, necesidades: "Alquiler" } });
});

test("el historial devuelve el JSON del turno solo a un administrador activo", async () => {
  const url = `${baseUrl}/conversations/${conversationId}/messages`;
  for (const authorization of [null, "Bearer test-seller", "Bearer test-inactive", adminHeaders.Authorization]) {
    const response = await fetch(url, { headers: authorization ? { Authorization: authorization } : {} });
    if (!authorization || authorization === "Bearer test-inactive") {
      assert.equal(response.status, authorization ? 403 : 401);
      continue;
    }
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const [legacy, saved] = await response.json();
    assert.equal(legacy.content, "Mensaje anterior");
    assert.equal(legacy.turnResult, undefined);
    assert.deepEqual(saved.turnResult, authorization === adminHeaders.Authorization ? result : undefined);
  }
});

test("el turno exige un JWT de administrador activo antes de usar datos del lead", async () => {
  let calls = 0;
  handler = async () => { calls++; return result; };
  const unauthenticated = await postTurn(conversationId, { content: "Hola" }, null);
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("www-authenticate"), "Bearer");
  for (const credential of ["Bearer test-seller", "Bearer test-inactive"]) {
    assert.equal((await postTurn(conversationId, { content: "Hola" }, credential)).status, 403);
  }
  assert.equal(calls, 0);
});

test("una conversación inexistente responde 404", async () => {
  handler = async () => null;

  const response = await postTurn(missingId);

  await assertHttpError(response, 404, "NOT_FOUND", "Conversación no encontrada.");
});

test("sin gateway configurado responde 503 sin llamar al caso de uso", async () => {
  // La app se arma con la operación ausente, como en un despliegue sin IA.
  const local = createApp({ leads: { authenticate, runConversationTurn: null } }).listen(0, "127.0.0.1");
  await once(local, "listening");
  try {
    const response = await fetch(`http://127.0.0.1:${local.address().port}/conversations/${conversationId}/turn`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ content: "Hola" }),
    });
    await assertHttpError(response, 503, "SERVICE_UNAVAILABLE", "Asistente no disponible.");
  } finally {
    await new Promise((resolve, reject) => local.close((error) => error ? reject(error) : resolve()));
  }
});

test("rechaza un cuerpo vacío, incompleto o con campos extra", async () => {
  handler = async () => result;

  for (const body of [{ content: "" }, { content: "   " }, { content: "Hola", extra: true }, {}]) {
    const response = await postTurn(conversationId, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
});

test("rechaza un identificador de conversación inválido", async () => {
  handler = async () => result;

  const response = await postTurn("no-es-uuid");

  assert.equal(response.status, 400);
});

test("rechaza parámetros de consulta adicionales", async () => {
  handler = async () => result;

  const response = await fetch(`${baseUrl}/conversations/${conversationId}/turn?extra=1`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ content: "Hola" }),
  });

  assert.equal(response.status, 400);
});

test("exige que el cuerpo sea application/json", async () => {
  handler = async () => result;

  const response = await fetch(`${baseUrl}/conversations/${conversationId}/turn`, {
    method: "POST",
    headers: { ...adminHeaders, "Content-Type": "text/plain" },
    body: "Hola",
  });

  assert.equal(response.status, 415);
});

test("traduce los fallos del caso de uso a estados HTTP", async () => {
  // Un código desconocido no debe disfrazarse de éxito ni de error del cliente.
  for (const [code, status] of [
    ["TIMEOUT", 504],
    ["DEADLINE_EXCEEDED", 504],
    ["CONFIG", 503],
    ["CREDENTIALS", 503],
    ["TRANSPORT", 503],
    ["SERVICE_UNAVAILABLE", 503],
    ["INVALID_PROVIDER_RESPONSE", 502],
    ["INVALID_RESPONSE", 502],
    ["HTTP_ERROR", 502],
    ["TURN_CONFLICT", 409],
    ["INVALID_CONTEXT", 500],
  ]) {
    handler = async () => { throw new ConversationTurnError(code); };
    const response = await postTurn();
    assert.equal(response.status, status, code);
    const responseCodes = {
      409: "CONFLICT",
      500: "INTERNAL_ERROR",
      502: "BAD_GATEWAY",
      503: "SERVICE_UNAVAILABLE",
      504: "DEADLINE_EXCEEDED",
    };
    await assertHttpError(response, status, responseCodes[status], "No se pudo completar el turno.");
  }
});
