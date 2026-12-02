import { createHash, randomUUID } from "node:crypto";

import { mergeCompletion } from "./processStructuredCompletion.js";
import { estimatedCost, fitsReservation, reserveFor } from "./turnUsage.js";
import { T4_MAX_BODY_BYTES } from "./t4Limits.js";

// Perfil del request T4 (contracts/schemas/request.schema.json).
const TASK = "real_estate_assistance";
const LANE = "live";
const JSON_SCHEMA = { $ref: "urn:leadqual:ai:result:v1" };
const MAX_TOKENS = 1024;
const MAX_MESSAGES = 40;

// El gateway rechaza deadlines de más de 15 s. Se pide menos para dejar margen
// a la red y al propio procesamiento del gateway.
const TURN_BUDGET_MS = 10_000;
const PROVIDER_HTTP_FAILURES = new Set([429, 502, 503, 504]);
const PROVIDER_CLIENT_FAILURES = new Set(["TIMEOUT", "TRANSPORT", "INVALID_RESPONSE"]);

export class ConversationTurnError extends Error {
  constructor(code) {
    super(`Turno conversacional: ${code}`);
    this.name = "ConversationTurnError";
    // El adaptador HTTP traduce este código; el caso de uso no conoce estados.
    this.code = code;
  }
}

// Contexto T4 sin datos: es válido contra `lead-data.schema.json` porque las
// cuatro claves están presentes y sus valores son nulos.
const EMPTY_CONTEXT = Object.freeze({
  contacto: null,
  necesidades: null,
  presupuesto: null,
  urgencia: null,
});

export function contextFromLead({
  name = null,
  email = null,
  phone = null,
  needs = null,
  budgetAmount = null,
  budgetCurrency = null,
  urgency = null,
}) {
  // El contacto es nulo solo cuando no hay ningún dato; si hay uno, se envían
  // los tres campos porque el esquema los exige juntos.
  const hasContact = name !== null || email !== null || phone !== null;

  return {
    contacto: hasContact ? { nombre: name, email: email, telefono: phone } : null,
    necesidades: needs,
    // Una moneda sin monto no existe: el esquema exige `monto` dentro del objeto.
    presupuesto:
      budgetAmount === null ? null : { monto: budgetAmount, moneda: budgetCurrency },
    urgencia: urgency,
  };
}

/**
 * Construye el caso de uso del turno conversacional.
 *
 * Recibe el mensaje del lead, llama al gateway de IA, valida la respuesta,
 * persiste ambos mensajes y el contexto de la conversación, y devuelve la
 * próxima pregunta. No conoce HTTP, ni PostgreSQL, ni cómo se firma el JWT:
 * todo eso entra por los adaptadores inyectados.
 */
export function makeRunConversationTurn({
  conversationTurnRepository,
  aiGateway,
  validateCompletion,
  budget,
  newId = randomUUID,
  now = () => new Date(),
}) {
  return async function runConversationTurn({ conversationId, content, idempotencyKey }) {
    const turn = await conversationTurnRepository.loadTurn(conversationId, {
      maxMessages: MAX_MESSAGES,
    });
    if (!turn) return null;

    // En la primera vuelta el contexto arranca con lo que el formulario ya
    // sabía del lead; después manda el contexto acumulado de la conversación.
    const previousContext = turn.context ?? contextFromLead(turn);

    const request = {
      task: TASK,
      lane: LANE,
      messages: [],
      context: previousContext,
      json_schema: JSON_SCHEMA,
      max_tokens: MAX_TOKENS,
    };

    // Reservar primero el resto del cuerpo. Se añade un sufijo contiguo del
    // historial, contando los bytes reales de JSON y las comas entre mensajes.
    const recent = [...turn.messages, { role: "lead", content }].slice(-MAX_MESSAGES);
    let remaining = T4_MAX_BODY_BYTES - Buffer.byteLength(JSON.stringify(request), "utf8");
    for (const message of recent.reverse()) {
      const bytes = Buffer.byteLength(JSON.stringify(message), "utf8") + (request.messages.length ? 1 : 0);
      if (bytes > remaining) break;
      request.messages.unshift(message);
      remaining -= bytes;
    }
    if (!request.messages.length) throw new ConversationTurnError("INVALID_CONTEXT");

    let usageId;
    let dispatchToken;
    let recover = false;
    let budgetOptions;
    let measuredUsage;
    let reservation;
    if (budget) {
      reservation = reserveFor(request, budget.limits);
      const admitted = await budget.repository.reserve({
        conversationId,
        version: turn.version,
        operationKey: idempotencyKey ?? newId(),
        requestHash: createHash("sha256").update(content).digest("hex"),
        usage: reservation.usage,
        limits: budget.limits,
      });
      if (admitted.kind === "missing") return null;
      if (admitted.kind === "replay") return admitted.result;
      if (admitted.kind === "conflict") throw new ConversationTurnError("TURN_CONFLICT");
      if (admitted.kind !== "reserved" && admitted.kind !== "recover") throw new ConversationTurnError(admitted.kind);
      recover = admitted.kind === "recover";
      usageId = admitted.id;
      dispatchToken = admitted.token;
      budgetOptions = {
        inputTokenLimit: reservation.inputTokenLimit,
        onUsage: (usage) => { measuredUsage = usage; },
      };
    }

    async function settleUsage() {
      if (usageId && measuredUsage && fitsReservation(measuredUsage, reservation.usage)) {
        await budget.repository.settle(usageId, {
          ...measuredUsage, cost: estimatedCost(measuredUsage, budget.limits),
        });
      }
    }

    // Se fija el instante del turno antes de salir a la red: sirve para el
    // deadline y para ordenar los dos mensajes que se van a persistir.
    const turnAt = now();
    const deadline = new Date(turnAt.getTime() + TURN_BUDGET_MS).toISOString();

    async function persist(result, context) {
      const saved = await conversationTurnRepository.saveTurn({
        conversationId,
        version: turn.version,
        leadContent: content,
        assistantContent: result.assistantMessage,
        context,
        turnAt,
        turnResult: result,
        ...(usageId && { usageId }),
        ...(dispatchToken && { dispatchToken }),
      });
      if (saved === null) throw new ConversationTurnError("TURN_CONFLICT");
      return result;
    }

    function requestHumanReview() {
      return persist({
        assistantMessage: "El asistente no pudo responder. Este mensaje requiere revisión humana.",
        humanReviewRequired: true,
      }, turn.context);
    }

    try {
      return await (recover ? requestHumanReview() : completeTurn());
    } finally {
      if (dispatchToken) await budget.repository.releaseDispatch(usageId, dispatchToken);
    }

    async function completeTurn() {
      let responseBody;
      let proposal;
      let reviewableProposal;
      try {
        // 1. Espera los datos de Django ya validados por el cliente HTTP.
        responseBody = await aiGateway.structuredCompletion(request, {
          idempotencyKey: usageId ?? idempotencyKey ?? newId(),
          deadline,
          onProposal: (states, record) => {
            proposal = states;
            reviewableProposal = record;
          },
          ...budgetOptions,
        });
      } catch (error) {
        await settleUsage();
        // El gateway ya agotó su política de reintentos. No iniciar otro intento
        // ni tratar errores de autenticación o de solicitud como fallos del proveedor.
        if (PROVIDER_CLIENT_FAILURES.has(error?.code) ||
          (error?.code === "HTTP_ERROR" && PROVIDER_HTTP_FAILURES.has(error.status))) {
          return requestHumanReview();
        }
        throw new ConversationTurnError(error?.code ?? "INTERNAL_ERROR");
      }

      await settleUsage();
      let processed;
      try {
        // 2. Combina los datos de la respuesta con el contexto anterior.
        const validated = validateCompletion(responseBody, previousContext);
        if (!validated) return requestHumanReview();
        processed = mergeCompletion(validated.response, validated.previous);
      } catch {
        // El contexto guardado no cumple `lead-data.schema.json`: es un defecto
        // nuestro, no del proveedor.
        throw new ConversationTurnError("INVALID_CONTEXT");
      }

      const { data } = processed.response;
      const result = {
        assistantMessage: data.assistant_message,
        nextQuestionKey: data.next_question_key,
        missingFields: data.missing_fields,
        context: processed.context,
        // El cliente sabe que debe preguntar por la moneda del presupuesto.
        needsBudgetCurrencyClarification: processed.needsBudgetCurrencyClarification,
      };
      if (proposal) {
        const { necesidades, presupuesto, urgencia } = data.extracted_data;
        result.aiAudit = {
          proposal: { ...proposal, freeText: "redacted" },
          acceptedData: { necesidades, presupuesto, urgencia },
          ...(reviewableProposal && { reviewableProposal }),
        };
      }
      // 3. Guarda ambos mensajes, el contexto actualizado y el resultado del turno.
      return persist(result, processed.context);
    }
  };
}
