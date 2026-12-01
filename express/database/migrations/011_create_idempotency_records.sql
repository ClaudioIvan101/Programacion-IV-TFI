-- Up Migration
-- Almacén transaccional de idempotencia (Sección 3.2 y Bloque 6):
-- cada clave queda acotada por operación (scope) y actor para evitar colisiones
-- o filtración de respuestas entre usuarios distintos.
CREATE TABLE idempotency_records (
  scope TEXT NOT NULL,
  actor_scope TEXT NOT NULL DEFAULT 'public',
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status INTEGER CHECK (response_status BETWEEN 100 AND 599),
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, actor_scope, idempotency_key),
  CHECK (
    (status = 'in_progress' AND response_status IS NULL)
    OR (status = 'completed' AND response_status IS NOT NULL)
  )
);

-- Down Migration
DROP TABLE idempotency_records;
