require("dotenv").config();
const pool = require("./pool");

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Convenios de liquidación: el residente paga una parte y se perdona el resto.
    // pagos_previos guarda [{ anio, mes, previo }] para poder anular el convenio.
    await client.query(`
      CREATE TABLE IF NOT EXISTS convenios (
        id             SERIAL PRIMARY KEY,
        resident_id    VARCHAR(100)  NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
        fecha          DATE          NOT NULL,
        deuda_original NUMERIC(10,2) NOT NULL,
        monto_pagado   NUMERIC(10,2) NOT NULL,
        deuda_extra    NUMERIC(10,2) NOT NULL DEFAULT 0,
        pagos_previos  JSONB         NOT NULL DEFAULT '[]',
        metodo         VARCHAR(30),
        notas          TEXT,
        movimiento_id  INTEGER REFERENCES finanzas_movimientos(id) ON DELETE SET NULL,
        status         VARCHAR(20)   NOT NULL DEFAULT 'activo',
        created_by     INTEGER REFERENCES admins(id) ON DELETE SET NULL,
        created_at     TIMESTAMPTZ   DEFAULT NOW(),
        anulado_at     TIMESTAMPTZ
      )
    `);
    await client.query("CREATE INDEX IF NOT EXISTS idx_convenios_resident ON convenios(resident_id)");

    await client.query("COMMIT");
    console.log("✓ Migracion v7 completada — tabla convenios creada");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("✗ Error:", err.message);
    process.exit(1);
  } finally {
    client.release();
    pool.end();
  }
}

migrate();
