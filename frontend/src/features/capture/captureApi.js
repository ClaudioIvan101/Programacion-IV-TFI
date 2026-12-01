import { apiResponseError } from '../../apiResponseError.js';

export const campaignPageSize = 20;
export const channelOptions = [
  { value: 'form', label: 'Formulario web' },
  { value: 'simulated_messaging', label: 'Mensajería simulada' },
];

export function createCaptureApi(accessToken, onUnauthorized, fetchImpl = fetch) {
  async function request(path, { body, signal } = {}) {
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(`/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (response.status === 401) onUnauthorized?.();
    if (!response.ok) throw await apiResponseError(response, 'No se pudo completar la solicitud.');
    const data = await response.json().catch(() => null);
    if (data === null) throw new Error('La API devolvió una respuesta inesperada.');
    return data;
  }

  const campaignPath = (id) => `/campaigns/${encodeURIComponent(id)}`;
  return {
    // El backend responde { data, pagination }; la interfaz trabaja con una forma estable.
    listCampaigns: async (page, signal) => {
      const result = await request(`/campaigns?page=${page}&limit=${campaignPageSize}`, { signal });
      return { items: result.data ?? [], total: result.pagination?.total ?? 0 };
    },
    createCampaign: (body) => request('/campaigns', { body }),
    listChannels: (id, signal) => request(`${campaignPath(id)}/channels`, { signal }),
    addChannel: (id, channel) => request(`${campaignPath(id)}/channels`, { body: { channel } }),
    listForms: (id, signal) => request(`${campaignPath(id)}/forms`, { signal }),
    listAllForms: (signal) => request('/forms', { signal }),
    createForm: (id, name) => request('/forms', { body: { campaignId: id, name } }),
  };
}

export async function listAllCampaigns(api, signal) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const result = await api.listCampaigns(page, signal);
    items.push(...result.items);
    if (items.length >= result.total || result.items.length === 0) return items;
  }
}
