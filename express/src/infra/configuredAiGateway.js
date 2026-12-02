import { readFile } from 'node:fs/promises';

const schemaDirectory = new URL('../../../contracts/schemas/', import.meta.url);
const loadSchema = name => readFile(new URL(name, schemaDirectory), 'utf8').then(JSON.parse);

export async function createConfiguredAiGateway(env, performanceMetrics) {
  const baseUrl = env.AI_GATEWAY_URL;
  const privateKeyFile = env.SERVICE_JWT_PRIVATE_KEY_FILE;
  if (!baseUrl && !privateKeyFile) return null;
  if (!baseUrl || !privateKeyFile) throw new Error('AI_GATEWAY_URL y SERVICE_JWT_PRIVATE_KEY_FILE deben configurarse juntos.');
  let origin;
  try { origin = new URL(baseUrl).origin; }
  catch { throw new Error('AI_GATEWAY_URL no es una URL válida.'); }
  let privateKeyPem;
  try { privateKeyPem = await readFile(privateKeyFile, 'utf8'); }
  catch { throw new Error('No se pudo leer SERVICE_JWT_PRIVATE_KEY_FILE. Genere el par con scripts/generate-service-jwt-keys.mjs.'); }
  const [{ createServiceTokenProvider }, { createAiGatewayClient }] = await Promise.all([
    import('./serviceJwtIssuer.js'), import('./aiGatewayClient.js'),
  ]);
  return createAiGatewayClient({
    performanceMetrics, baseUrl, getServiceToken: await createServiceTokenProvider({ privateKeyPem }),
    schemas: {
      request: await loadSchema('request.schema.json'),
      response: await loadSchema('response.schema.json'),
      result: await loadSchema('result.schema.json'),
      leadData: await loadSchema('lead-data.schema.json'),
    },
    httpAuthorization: { origin, environment: env.NODE_ENV },
  });
}
