export async function apiResponseError(response, fallback, preferredMessage) {
  let details;
  try {
    details = (await response.json())?.error;
  } catch {
    // El proxy puede responder sin un cuerpo JSON cuando el backend no está accesible.
  }

  const message = typeof details === 'string' ? details : details?.message;
  const error = new Error(preferredMessage ?? (typeof message === 'string' && message ? message : fallback));
  error.status = response.status;
  if (typeof details?.code === 'string') error.code = details.code;
  if (typeof details?.request_id === 'string') error.correlationId = details.request_id;
  return error;
}
