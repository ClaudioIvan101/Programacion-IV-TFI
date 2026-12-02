import { z } from "zod";

const text = (max) => z.string().refine(
  (value) => /\S/u.test(value) && value.isWellFormed() && !value.includes("\0") && [...value].length <= max,
);
const field = z.enum(["contacto", "necesidades", "presupuesto", "urgencia"]);

// Los objetos cerrados permiten solo los campos que define T4.
const leadData = z.strictObject({
  contacto: z.strictObject({
    nombre: text(120).nullable(),
    email: text(254).refine((value) => /^[^@\s]+@[^@\s]+$/u.test(value)).nullable(),
    telefono: text(40).nullable(),
  }).nullable(),
  necesidades: text(2000).nullable(),
  presupuesto: z.strictObject({
    monto: z.number().min(0).max(1_000_000_000_000),
    moneda: z.enum(["ARS", "USD"]).nullable(),
  }).nullable(),
  urgencia: text(300).nullable(),
});
const responseSchema = z.strictObject({
  data: z.strictObject({
    assistant_message: text(2000),
    extracted_data: leadData,
    summary: text(2000),
    next_question_key: field.nullable(),
    missing_fields: z.array(field).max(4).refine((fields) => new Set(fields).size === fields.length),
  }).refine((data) =>
    (data.next_question_key === null || data.missing_fields.includes(data.next_question_key)) &&
    (data.extracted_data.presupuesto?.moneda !== null || data.missing_fields.includes("presupuesto")),
  ),
  usage: z.strictObject({
    input_tokens: z.int().nonnegative(),
    output_tokens: z.int().nonnegative(),
  }),
  model: text(100),
  latency_ms: z.int().min(0).max(15000),
});

export function validateT4Completion(responseBody, previousContext) {
  const response = responseSchema.safeParse(responseBody);
  return response.success ? { response: response.data, previous: leadData.parse(previousContext) } : null;
}
