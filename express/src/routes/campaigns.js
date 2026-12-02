import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../http/HttpError.js";
import { requireUserRole } from "../middlewares/requireUserRole.js";
import {
  InvalidCampaignError,
} from "../domain/campaigns/createCampaign.js";

// Rechazamos campos desconocidos: no aceptamos objetos arbitrarios.
const campaignBodySchema = z.strictObject({
  name: z.string().trim().min(1),
  objective: z.string().trim().min(1),
  status: z.enum([
    "draft",
    "active",
    "paused",
    "completed",
  ]).optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
});
// La búsqueda es texto literal, con paginación acotada.
const listQuerySchema = z.strictObject({
  page: z.string().regex(/^[1-9]\d*$/).optional(),
  limit: z.string().regex(/^[1-9]\d*$/).optional(),
  q: z.string().trim().min(1).max(120).refine(value => value.isWellFormed() && !value.includes('\0')).optional()
});
// Este endpoint no utiliza parámetros de consulta.
const campaignQuerySchema = z.strictObject({});
// El identificador de nuestras campañas debe ser un UUID.
const campaignIdSchema = z.string().uuid();

const noop = (_req, _res, next) => next();

export function createCampaignRouter({ createCampaign, listCampaigns, getCampaignById, authenticate = async () => null, idempotency = noop }) {
  const router = Router();
  router.use(requireUserRole(authenticate, "administrador", "supervisor"));
  const manage = requireUserRole(authenticate, "administrador");
  // esto permite que el router pueda ser probado de manera aislada, sin necesidad de un servidor HTTP real.
  router.get("/", async (req, res) => {
    const query = listQuerySchema.safeParse(req.query);

    if (!query.success) {
      throw new HttpError(400, "Parámetros de consulta inválidos.");
    }

    // Valores predeterminados cuando no se envían parámetros.
    const page = Number(query.data.page ?? "1");
    const limit = Number(query.data.limit ?? "20");

    // Evitamos valores desmedidos o fuera del rango seguro.
    if (
      !Number.isSafeInteger(page) || page > 10000 ||
      !Number.isSafeInteger(limit) || limit > 100
    ) {
      throw new HttpError(400, "Paginación fuera del rango permitido.");
    }

    // Delegamos la operación al caso de uso.
    const campaigns = await listCampaigns({ page, limit, ...(query.data.q !== undefined && { search: query.data.q }) });

    return res.status(200).json(campaigns);
  });
  router.post("/", manage, idempotency, async (req, res) => {
    const mediaType = req.get("Content-Type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();

    if (mediaType !== "application/json") {
      throw new HttpError(415, "El cuerpo debe enviarse como application/json.");
    }

    const body = campaignBodySchema.safeParse(req.body);
    const query = campaignQuerySchema.safeParse(req.query);

    if (!body.success || !query.success) {
      throw new HttpError(400, "El cuerpo contiene campos inválidos, faltantes o desconocidos, o se enviaron parámetros de consulta no permitidos.");
    }

    try {
      // El router entrega los datos al caso de uso.
      // No ejecuta SQL ni crea conexiones.
      const campaign = await createCampaign(body.data);

      return res.status(201).json(campaign);
    } catch (error) {
      if (error instanceof InvalidCampaignError) {
        throw new HttpError(422, error.message);
      }

      // Express envía los errores de funciones async
      // al middleware general de errores.
      throw error;
    }
  });
  router.get("/:id", async (req, res) => {
    // :id captura el segmento de la URL después de /campaigns/.
    const id = campaignIdSchema.safeParse(req.params.id);

    // Reutilizamos el esquema vacío: esta consulta no acepta query params.
    const query = campaignQuerySchema.safeParse(req.query);

    if (!id.success || !query.success) {
      throw new HttpError(400, "El identificador debe ser un UUID válido y no se admiten parámetros de consulta.");
    }

    // Ejecutamos el caso de uso con el identificador validado.
    const campaign = await getCampaignById(id.data);

    if (campaign === null) {
      throw new HttpError(404, "Campaña no encontrada.");
    }

    return res.status(200).json(campaign);
  });
  return router;
}