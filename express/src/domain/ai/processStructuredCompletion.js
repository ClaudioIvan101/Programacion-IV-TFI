export function mergeCompletion(response, previous) {
  const extracted = response.data.extracted_data;
  const contact = extracted.contacto;

  // 2. Si un campo del contacto llega en null, conserva el valor anterior.
  const contacto = contact === null ? previous.contacto : {
    nombre: contact.nombre ?? previous.contacto?.nombre ?? null,
    email: contact.email ?? previous.contacto?.email ?? null,
    telefono: contact.telefono ?? previous.contacto?.telefono ?? null,
  };

  const budget = extracted.presupuesto;
  // 3. Si cambia el monto y no llega una moneda, la deja pendiente.
  const presupuesto = budget === null ? previous.presupuesto : {
    monto: budget.monto,
    moneda: budget.moneda ?? (budget.monto === previous.presupuesto?.monto ? previous.presupuesto.moneda : null),
  };
  // 4. Devuelve el contexto actualizado e indica si hay que aclarar la moneda.
  return {
    ok: true,
    response,
    context: {
      contacto,
      necesidades: extracted.necesidades ?? previous.necesidades,
      presupuesto,
      urgencia: extracted.urgencia ?? previous.urgencia,
    },
    needsBudgetCurrencyClarification: presupuesto?.moneda === null,
  };
}
