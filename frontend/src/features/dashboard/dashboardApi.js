import { apiResponseError } from '../../apiResponseError.js';

export function leadLabel({ name, email, phone }) {
  return name || email || phone || 'Interesado sin nombre';
}

export function dashboardApi(token, onUnauthorized, fetcher = fetch) {
  async function request(path, { body, signal, unavailable, registrationId, idempotencyKey } = {}) {
    const operationKey = idempotencyKey ?? registrationId;
    const response = await fetcher('/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body && { 'Content-Type': 'application/json' }),
        ...(operationKey && { 'Idempotency-Key': operationKey }),
      },
      body: body && JSON.stringify(body),
      signal,
    }).catch((error) => {
      if (error.name === 'AbortError') throw error;
      throw new Error('No se pudo conectar con el servidor.');
    });
    if (!response.ok) {
      if (response.status === 401) onUnauthorized();
      const messages = {
        400: 'Revise los datos ingresados.',
        401: 'La sesión ya no es válida.',
        403: 'Esta acción requiere una cuenta de administrador.',
        404: 'El recurso ya no está disponible.',
        409: registrationId
          ? 'La clave de registro ya fue usada con otros datos.'
          : 'La conversación cambió. Actualice el historial antes de volver a enviar.',
        503: unavailable ?? 'El servicio no está disponible.',
      };
      throw await apiResponseError(response, 'No se pudo completar la operación.', messages[response.status]);
    }
    return response.json();
  }

  const leadPath = (id) => '/leads/' + encodeURIComponent(id);
  const conversationPath = (id) => '/conversations/' + encodeURIComponent(id);
  return {
    pendingReviews: signal => request('/reviews', { signal }),
    resolveReview: (id, response) => request('/reviews/' + encodeURIComponent(id) + '/resolve', { body: { response } }),
    conversions: ({ from, to, campaignId }, signal) => request('/metrics/conversions?' + new URLSearchParams({ from, to, ...(campaignId && { campaignId }) }), { signal }),
    listLeads: (signal) => request('/leads', { signal }),
    listLeadsWithQualification: (signal) => request('/leads?include=latestQualification', { signal }),
    async createLead(body, registrationId = crypto.randomUUID()) {
      const options = { body, registrationId };
      try {
        return await request('/leads', options);
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        return request('/leads', options);
      }
    },
    listConversations: (id, signal) => request(leadPath(id) + '/conversations', { signal }),
    createConversation: (id, signal) => request(leadPath(id) + '/conversations', { body: {}, signal }),
    listMessages: (id, signal) => request(conversationPath(id) + '/messages', { signal }),
    conversationContext: (id, signal) => request(conversationPath(id) + '/context', { signal }),
    async sendMessage(id, content, signal) {
      const path = conversationPath(id) + '/turn';
      const options = {
        body: { content },
        signal,
        idempotencyKey: crypto.randomUUID(),
        unavailable: 'El asistente no está disponible. Verifique que la integración T4 esté activa.',
      };
      try {
        return await request(path, options);
      } catch (error) {
        if (error.status || error.name === 'AbortError' || signal?.aborted) throw error;
        return request(path, options);
      }
    },
  };
}

export async function loadLeadOverview(api, signal) {
  let rows;
  try {
    const leads = await api.listLeadsWithQualification(signal);
    rows = leads.map(({ latestQualification, ...lead }) => ({
      ...lead,
      decision: latestQualification?.decision ?? 'pending',
      score: latestQualification?.score ?? null,
      ruleSetVersion: latestQualification?.ruleSetVersion ?? null,
    }));
  } catch (error) {
    if (error.status === 401 || error.status === 403 || error.name === 'AbortError' || signal?.aborted) throw error;
    rows = (await api.listLeads(signal)).map((lead) => ({ ...lead, decision: null }));
  }
  const complete = rows.every((lead) => ['qualified', 'review', 'pending', 'not_qualified'].includes(lead.decision));
  return {
    leads: rows,
    counts: {
      total: rows.length,
      qualified: complete ? rows.filter((lead) => lead.decision === 'qualified').length : null,
      pending: complete ? rows.filter((lead) => lead.decision === 'pending').length : null,
    },
  };
}
