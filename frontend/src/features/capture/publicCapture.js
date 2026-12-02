import { apiResponseError } from '../../apiResponseError.js';

export function publicConversation(conversation, fetcher = fetch) {
  async function request(suffix, content, key, signal) {
    const response = await fetcher('/api/public/conversations/' + encodeURIComponent(conversation.id) + suffix, {
      method: content === undefined ? 'GET' : 'POST', signal,
      headers: {
        Authorization: 'Bearer ' + conversation.token,
        ...(key && { 'Content-Type': 'application/json', 'Idempotency-Key': key }),
      },
      body: content === undefined ? undefined : JSON.stringify({ content }),
    });
    if (!response.ok) throw await apiResponseError(response, 'No se pudo acceder a la conversación.');
    return response.json();
  }
  return {
    messages: signal => request('/messages', undefined, undefined, signal),
    turn: (content, key) => request('/turn', content, key),
  };
}

export function publicCapture(formId, fetcher = fetch) {
  const path = '/api/public/forms/' + encodeURIComponent(formId);

  async function request(options) {
    const response = await fetcher(path, options);
    if (!response.ok) {
      const explanation = response.status === 404 ? 'El formulario no existe.' : undefined;
      throw await apiResponseError(response, 'No se pudo procesar la consulta.', explanation);
    }
    return response.json().catch(() => null);
  }

  return {
    async load(signal) {
      const data = await request({ signal });
      if (typeof data?.name !== 'string') throw new Error('No se pudo cargar el formulario.');
      return data;
    },
    async submit(fields, idempotencyKey) {
      const body = Object.fromEntries(['name', 'email', 'phone', 'needs']
        .map((key) => [key, fields[key]?.trim()]).filter(([, value]) => value));
      if (!body.name) throw new Error('Ingrese el nombre.');
      if (!body.email && !body.phone) throw new Error('Ingrese un correo o teléfono de contacto.');
      const result = await request({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }) },
        body: JSON.stringify(body),
      });
      if (result?.received !== true) throw new Error('No se pudo confirmar la recepción de la consulta.');
      return result.conversation ?? null;
    },
  };
}
