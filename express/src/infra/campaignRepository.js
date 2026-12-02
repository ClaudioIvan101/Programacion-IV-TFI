export function createPostgresCampaignRepository(pool) {
  return {
    // El repositorio recibe los datos validados y los envía a PostgreSQL.
    async create({ name, objective, status, startDate, endDate }) {
      // Los valores se envían separados del SQL.
      // PostgreSQL genera el identificador y las fechas de registro.
      const result = await pool.query(
        `INSERT INTO campaigns (
           name,
           objective,
           status,
           start_date,
           end_date
         )
         VALUES ($1, $2, $3, $4, $5)
         RETURNING
           id,
           name,
           objective,
           status,
           start_date AS "startDate",
           end_date AS "endDate",
           created_at AS "createdAt",
           updated_at AS "updatedAt"`,
        [name, objective, status, startDate, endDate],
      );
      // El resultado contiene un array de filas, aunque solo se inserta una.
      // Esto retorta el objeto con los campos de la campaña, incluyendo el id generado y las fechas de registro.
      return result.rows[0];
    },
    // Listar campañas con paginación.
    async list({ limit, offset, search = null }) {
      // Consultamos las campañas de la página solicitada.
      const result = await pool.query(
        `SELECT
           id,
           name,
           objective,
           status,
           start_date AS "startDate",
           end_date AS "endDate",
           created_at AS "createdAt",
           updated_at AS "updatedAt"
         FROM campaigns
         WHERE $3::text IS NULL OR strpos(lower(name), lower($3)) > 0
         ORDER BY id DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset, search]
      );

      // Consultamos la cantidad total de campañas.
      const countResult = await pool.query(
        'SELECT COUNT(*) AS total FROM campaigns WHERE $1::text IS NULL OR strpos(lower(name), lower($1)) > 0', [search]
      );

      // Devolvemos las campañas y el total.
      return {
        items: result.rows,
        total: Number(countResult.rows[0].total)
      };
    },
    async findById(id) {
      // El valor se envía separado del SQL mediante $1.
      const result = await pool.query(
        `SELECT
       id,
       name,
       objective,
       status,
       start_date AS "startDate",
       end_date AS "endDate",
       created_at AS "createdAt",
       updated_at AS "updatedAt"
     FROM campaigns
     WHERE id = $1`,
        [id],
      );

      // Si no hay filas, devolvemos null.
      return result.rows[0] ?? null;
    },
  };
}