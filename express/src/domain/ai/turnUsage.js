// Un turno admite el intento inicial y un único reintento por salida inválida.
const ATTEMPTS = 2;
const PROMPT_OVERHEAD_BYTES = 8192;

export function estimatedCost(usage, limits) {
  return usage.inputTokens * limits.inputPrice + usage.outputTokens * limits.outputPrice;
}

export function reserveFor(request, limits) {
  // Incluye una segunda serialización del texto, la instrucción, el esquema y el margen del gateway.
  const inputTokenLimit = 2 * Buffer.byteLength(JSON.stringify(request), 'utf8') + PROMPT_OVERHEAD_BYTES;
  const usage = { inputTokens: ATTEMPTS * inputTokenLimit, outputTokens: ATTEMPTS * request.max_tokens };
  return { inputTokenLimit, usage: { ...usage, cost: estimatedCost(usage, limits) } };
}

export function fitsReservation(usage, reservation) {
  return ['inputTokens', 'outputTokens'].every((key) =>
    Number.isSafeInteger(usage[key]) && usage[key] >= 0 && usage[key] <= reservation[key]);
}
