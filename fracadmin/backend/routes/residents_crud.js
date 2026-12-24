const router = require("express").Router();
const pool   = require("../db/pool");
const requireAuth = require("../middleware/requireAuth");
const { ANIOS, campoAnio, cuotaMes, desglosarDeuda } = require("../lib/anios");

const MESES_FULL = ["Enero","Febrero","Marzo","Abril","Mayo","Junio",
                    "Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];

// POST /api/residents — crear residente
router.post("/", requireAuth, async (req, res) => {
  const { calle, lote, mza, residente, pagos25, pagos26, pagos27, deuda_extra, telefono, tags } = req.body;
  if (!calle || !lote || !mza || !residente)
    return res.status(400).json({ error: "calle, lote, mza y residente son requeridos" });
  const id = `${calle.toUpperCase()}-${lote}-${mza}-${Date.now()}`;
  try {
    const { rows } = await pool.query(`
      INSERT INTO residents (id, calle, lote, mza, residente, pagos25, pagos26, pagos27, deuda_extra, telefono, tags)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *
    `, [id, calle.toUpperCase(), lote, mza, residente,
        JSON.stringify(pagos25 || {}), JSON.stringify(pagos26 || {}), JSON.stringify(pagos27 || {}),
        Number(deuda_extra || 0), telefono || null,
        Array.isArray(tags) ? tags : []]);
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error("[residents POST]", err.message);
    res.status(500).json({ error: "Error al crear residente" });
  }
});

// PATCH /api/residents/:id — editar residente
router.patch("/:id", requireAuth, async (req, res) => {
  const { calle, lote, mza, residente, deuda_extra, telefono, pagos25, pagos26, pagos27, pausado, tags } = req.body;
  try {
    const fields = [], vals = [];
    const push = (col, val) => { vals.push(val); fields.push(`${col} = $${vals.length}`); };
    if (calle      != null) push("calle",       calle.toUpperCase());
    if (lote       != null) push("lote",        lote);
    if (mza        != null) push("mza",         mza);
    if (residente  != null) push("residente",   residente);
    if (deuda_extra!= null) push("deuda_extra", Number(deuda_extra));
    if (telefono   != null) push("telefono",    telefono);
    if (pagos25    != null) push("pagos25",     JSON.stringify(pagos25));
    if (pagos26    != null) push("pagos26",     JSON.stringify(pagos26));
    if (pagos27    != null) push("pagos27",     JSON.stringify(pagos27));
    if (pausado    != null) push("pausado",     pausado);
    if (tags       != null) push("tags",        Array.isArray(tags) ? tags : []);
    if (fields.length === 0) return res.status(400).json({ error: "Nada que actualizar" });
    push("updated_at", new Date());
    vals.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE residents SET ${fields.join(", ")} WHERE id = $${vals.length} RETURNING *`, vals
    );
    if (!rows[0]) return res.status(404).json({ error: "Residente no encontrado" });
    res.json(rows[0]);
  } catch (err) {
    console.error("[residents PATCH]", err.message);
    res.status(500).json({ error: "Error al actualizar residente" });
  }
});

// DELETE /api/residents/:id
router.delete("/:id", requireAuth, async (req, res) => {
  try {
    const { rowCount } = await pool.query("DELETE FROM residents WHERE id=$1", [req.params.id]);
    if (rowCount === 0) return res.status(404).json({ error: "Residente no encontrado" });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Error al eliminar residente" });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/residents/:id/toggle-pago
// Nota: aquí `mes` llega en base 0 (0 = Enero), a diferencia de
// payment_submissions.mes que va en base 1 (1 = Enero).
// ---------------------------------------------------------------------------
router.patch("/:id/toggle-pago", requireAuth, async (req, res) => {
  const { anio, mes, accion, monto, metodo } = req.body;
  if (!anio || mes === undefined) return res.status(400).json({ error: "anio y mes requeridos" });

  const campo    = campoAnio(anio);
  if (!campo) return res.status(400).json({ error: `Año no soportado (${anio}).` });
  const mesIdx   = Number(mes);
  const montoNum = Number(monto) || cuotaMes(anio, mesIdx);
  const metodoStr = metodo || "efectivo";

  if (!Number.isInteger(mesIdx) || mesIdx < 0 || mesIdx > 11)
    return res.status(400).json({ error: `Mes inválido (${mes}). Se espera 0-11.` });

  const valorSlot = accion === "pagar" ? montoNum : "pendiente";

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // FIX: COALESCE — jsonb_set(NULL, ...) devuelve NULL y dejaría el año
    // completo del residente en NULL sin registrar el pago.
    const { rows } = await client.query(
      `UPDATE residents
         SET ${campo} = jsonb_set(COALESCE(${campo}, '{}'::jsonb), $1, $2::jsonb, true),
             updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [`{${mesIdx}}`, JSON.stringify(valorSlot), req.params.id]
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Residente no encontrado" });
    }

    const residente   = rows[0];
    const mesNombre   = MESES_FULL[mesIdx] || `Mes ${mesIdx + 1}`;
    const fechaPago   = `${anio}-${String(mesIdx + 1).padStart(2, "0")}-05`;
    const nombreCorto = residente.residente.split("/")[0].trim();
    // FIX: el concepto se guarda como "Cuota <Mes> <Año> — <Nombre>", pero el
    // patrón anterior era `%<Nombre>%<Mes> <Año>%` (orden invertido), así que
    // el ILIKE nunca coincidía: ni el anti-duplicado ni el DELETE de
    // "deshacer pago" hacían nada. Se agrega el domicilio para no confundir
    // a residentes con el mismo nombre en distintos lotes. El ' ·' final
    // evita que '%MANUELA L2%' coincida con 'MANUELA L20' o 'MANUELA L2-A'.
    const patronConcepto  = `%${mesNombre} ${anio}%${nombreCorto}%`;
    const patronDireccion = `%${residente.calle} L${residente.lote} ·%`;

    if (accion === "pagar") {
      const catRes = await client.query(
        "SELECT id FROM finanzas_categorias WHERE nombre='Cuotas residentes' LIMIT 1"
      );
      const catId = catRes.rows[0]?.id || null;

      // Anti-duplicado: mismo domicilio, mismo mes, mismo tipo.
      // Cubre también el caso de que el pago ya se haya registrado al
      // aprobar un comprobante.
      const exists = await client.query(`
        SELECT id FROM finanzas_movimientos
        WHERE tipo = 'ingreso' AND fecha = $1
          AND (concepto ILIKE $2 OR notas ILIKE $3)
          AND notas ILIKE $3
        LIMIT 1
      `, [fechaPago, patronConcepto, patronDireccion]);

      if (exists.rows.length === 0) {
        const cuentaTipo = metodoStr === "debito" ? "debito" : "efectivo";
        const cuentaRes  = await client.query(
          "SELECT id FROM finanzas_cuentas WHERE tipo=$1 ORDER BY id LIMIT 1",
          [cuentaTipo]
        );
        const cuentaId = cuentaRes.rows[0]?.id || null;

        await client.query(`
          INSERT INTO finanzas_movimientos
            (fecha, tipo, concepto, monto, categoria_id, cuenta_id, notas)
          VALUES ($1, 'ingreso', $2, $3, $4, $5, $6)
        `, [
          fechaPago,
          `Cuota ${mesNombre} ${anio} — ${nombreCorto}`,
          montoNum,
          catId,
          cuentaId,
          `Registrado manualmente · ${metodoStr} · ${residente.calle} L${residente.lote} · Admin`,
        ]);
      }
    } else {
      await client.query(`
        DELETE FROM finanzas_movimientos
        WHERE tipo     = 'ingreso'
          AND fecha    = $1
          AND concepto ILIKE $2
          AND notas    ILIKE $3
          AND notas    ILIKE '%Registrado manualmente%'
      `, [fechaPago, patronConcepto, patronDireccion]);
    }

    await client.query("COMMIT");
    res.json(residente);
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("[toggle-pago]", err.message);
    res.status(500).json({ error: "Error al registrar pago" });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/residents/:id/condonar
// Elimina deuda SIN registrar un pago: no crea ingresos en Finanzas ni toca
// los comprobantes. El mes queda guardado como:
//   "condonado"      → no había pago
//   "condonado:200"  → había un pago parcial de $200; se perdonó el resto
// calcDeuda (admin.js) no cobra esos valores, así que el residente sale de
// morosos y de los recordatorios de WhatsApp automáticamente.
//
// Body: {
//   accion:      "condonar" (default) | "restaurar",
//   meses:       [{ anio: 2026, mes: 0-11 }],   // base 0, igual que toggle-pago
//   deuda_extra: true   // opcional: pone deuda_extra en 0 (solo al condonar)
// }
// ---------------------------------------------------------------------------
const esCondonado = (v) => typeof v === "string" && v.startsWith("condonado");

router.patch("/:id/condonar", requireAuth, async (req, res) => {
  const { accion = "condonar", meses = [], deuda_extra = false } = req.body;

  if (!["condonar", "restaurar"].includes(accion))
    return res.status(400).json({ error: "Acción inválida" });
  if (!Array.isArray(meses) || !meses.every(m =>
        m && campoAnio(m.anio) && Number.isInteger(m.mes) && m.mes >= 0 && m.mes <= 11))
    return res.status(400).json({ error: "Lista de meses inválida" });
  const borrarExtra = accion === "condonar" && deuda_extra === true;
  if (meses.length === 0 && !borrarExtra)
    return res.status(400).json({ error: "Selecciona al menos un concepto" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // FOR UPDATE: evita pisar un pago que se esté aprobando al mismo tiempo
    const { rows } = await client.query(
      "SELECT * FROM residents WHERE id = $1 FOR UPDATE", [req.params.id]
    );
    const r = rows[0];
    if (!r) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Residente no encontrado" });
    }

    const copiar = (p) => (Array.isArray(p) ? [...p] : { ...(p || {}) });
    const pagos = Object.fromEntries(ANIOS.map(a => [a, copiar(r[campoAnio(a)])]));
    let cambios = 0;

    for (const { anio, mes } of meses) {
      const v = pagos[anio][mes];
      if (accion === "restaurar") {
        if (!esCondonado(v)) continue;
        pagos[anio][mes] = Number(v.split(":")[1]) || "pendiente";
      } else {
        const sinPago = v === "pendiente" || v === null || v === undefined;
        const parcial = typeof v === "number" && v < cuotaMes(anio, mes);
        if (!sinPago && !parcial) continue;      // ya pagado, vacío o condonado
        pagos[anio][mes] = parcial && v > 0 ? `condonado:${v}` : "condonado";
      }
      cambios++;
    }
    if (borrarExtra && Number(r.deuda_extra || 0) !== 0) cambios++;

    if (cambios === 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "No hay nada que cambiar. Actualiza la página: la deuda pudo cambiar." });
    }

    const { rows: upd } = await client.query(`
      UPDATE residents
         SET ${ANIOS.map((a, i) => `${campoAnio(a)} = $${i + 3}::jsonb`).join(", ")},
             deuda_extra = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *
    `, [borrarExtra ? 0 : r.deuda_extra, r.id,
        ...ANIOS.map(a => JSON.stringify(pagos[a]))]);

    await client.query("COMMIT");
    console.log(`[residents/condonar] ${accion} · residente ${r.id} · admin ${req.admin?.id} · meses ${JSON.stringify(meses)}`
      + (borrarExtra ? ` · deuda_extra anterior ${r.deuda_extra}` : ""));
    res.json(upd[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("[residents/condonar]", err.message);
    res.status(500).json({ error: "Error al eliminar la deuda" });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// CONVENIOS (tabla creada en db/migrate_v7.js)
// El residente paga una parte de TODA su deuda vencida y se le perdona el resto.
//   • Los meses que debía quedan como "convenio:<id>" → ya no cuentan como deuda
//   • deuda_extra pasa a 0
//   • Lo que pagó entra a Finanzas como ingreso con fecha de hoy
// ---------------------------------------------------------------------------
const errorConvenio = (err, res, donde) => {
  console.error(`[residents/${donde}]`, err.message);
  if (err.code === "42P01")   // la tabla no existe
    return res.status(500).json({ error: "Falta crear la tabla de convenios. Ejecuta: npm run db:migrate7" });
  res.status(500).json({ error: "Error al procesar el convenio" });
};

const guardarPagos = async (client, id, pagos, deudaExtra) => {
  const { rows } = await client.query(`
    UPDATE residents
       SET ${ANIOS.map((a, i) => `${campoAnio(a)} = $${i + 3}::jsonb`).join(", ")},
           deuda_extra = $1, updated_at = NOW()
     WHERE id = $2
     RETURNING *
  `, [deudaExtra, id, ...ANIOS.map(a => JSON.stringify(pagos[a]))]);
  return rows[0];
};
const copiarPagos = (r) => Object.fromEntries(ANIOS.map(a => {
  const p = r[campoAnio(a)];
  return [a, Array.isArray(p) ? [...p] : { ...(p || {}) }];
}));

// GET /api/residents/:id/convenios
router.get("/:id/convenios", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, TO_CHAR(fecha, 'DD/MM/YYYY') AS fecha, deuda_original, monto_pagado,
             metodo, notas, status, jsonb_array_length(pagos_previos) AS num_meses
      FROM convenios WHERE resident_id = $1 ORDER BY id DESC
    `, [req.params.id]);
    res.json(rows);
  } catch (err) { errorConvenio(err, res, "convenios"); }
});

// POST /api/residents/:id/convenio
// Body: { monto, metodo, notas, deuda }  — `deuda` es el total que vio el admin;
// si ya cambió (p. ej. se aprobó un pago), se rechaza para que lo revise.
router.post("/:id/convenio", requireAuth, async (req, res) => {
  const { metodo, notas, deuda } = req.body;
  const monto = Math.round(Number(req.body.monto) * 100) / 100;
  if (!(monto > 0)) return res.status(400).json({ error: "El monto debe ser mayor a 0" });
  if (!["efectivo", "debito", "transferencia"].includes(metodo))
    return res.status(400).json({ error: "Método de pago inválido" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cancelar = async (status, error) => {
      await client.query("ROLLBACK");
      return res.status(status).json({ error });
    };

    const { rows } = await client.query(
      "SELECT * FROM residents WHERE id = $1 FOR UPDATE", [req.params.id]
    );
    const r = rows[0];
    if (!r) return await cancelar(404, "Residente no encontrado");

    const { meses, extra, total } = desglosarDeuda(r);
    if (total <= 0) return await cancelar(400, "Este residente no tiene deuda");
    if (Number(deuda) !== total)
      return await cancelar(409, "La deuda cambió. Actualiza la página y revisa el convenio.");
    if (monto > total) return await cancelar(400, `El monto no puede ser mayor a la deuda ($${total})`);

    const pagos  = copiarPagos(r);
    const previos = meses.map(({ anio, mes }) => ({ anio, mes, previo: pagos[anio][mes] ?? null }));
    // Fecha local de México: el servidor corre en UTC
    const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });

    const { rows: conv } = await client.query(`
      INSERT INTO convenios
        (resident_id, fecha, deuda_original, monto_pagado, deuda_extra, pagos_previos, metodo, notas, created_by)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9) RETURNING id
    `, [r.id, hoy, total, monto, extra, JSON.stringify(previos), metodo, notas || null, req.admin.id]);
    const convenioId = conv[0].id;

    const { rows: cat } = await client.query(
      "SELECT id FROM finanzas_categorias WHERE nombre='Cuotas residentes' LIMIT 1"
    );
    // Cuenta del mismo tipo; una transferencia sin cuenta propia entra a la de débito
    const { rows: cta } = await client.query(`
      SELECT id FROM finanzas_cuentas
      WHERE tipo = $1 OR ($1 = 'transferencia' AND tipo = 'debito')
      ORDER BY (tipo = $1) DESC, id LIMIT 1
    `, [metodo]);
    // Se escribe "Lote X" (no "LX ·") a propósito: el anti-duplicado de cuotas
    // busca "CALLE LX ·" y confundiría el convenio con la cuota de un mes.
    const { rows: mov } = await client.query(`
      INSERT INTO finanzas_movimientos (fecha, tipo, concepto, monto, categoria_id, cuenta_id, notas)
      VALUES ($1,'ingreso',$2,$3,$4,$5,$6) RETURNING id
    `, [hoy, `Convenio #${convenioId} — ${r.residente.split("/")[0].trim()}`, monto,
        cat[0]?.id || null, cta[0]?.id || null,
        `Convenio de liquidación · ${metodo} · ${r.calle} Lote ${r.lote} Mza ${r.mza} · Deuda $${total} · Condonado $${Number((total - monto).toFixed(2))}`]);
    await client.query("UPDATE convenios SET movimiento_id=$1 WHERE id=$2", [mov[0].id, convenioId]);

    for (const { anio, mes } of meses) pagos[anio][mes] = `convenio:${convenioId}`;
    const actualizado = await guardarPagos(client, r.id, pagos, extra > 0 ? 0 : r.deuda_extra);

    await client.query("COMMIT");
    res.status(201).json(actualizado);
  } catch (err) {
    await client.query("ROLLBACK");
    errorConvenio(err, res, "convenio");
  } finally { client.release(); }
});

// PATCH /api/residents/:id/convenio/:convenioId/anular
// Regresa la deuda como estaba y borra el ingreso de Finanzas.
router.patch("/:id/convenio/:convenioId/anular", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT * FROM residents WHERE id = $1 FOR UPDATE", [req.params.id]
    );
    const { rows: conv } = await client.query(
      "SELECT * FROM convenios WHERE id = $1 AND resident_id = $2 AND status = 'activo'",
      [Number(req.params.convenioId) || 0, req.params.id]
    );
    const r = rows[0], c = conv[0];
    if (!r || !c) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Convenio no encontrado o ya anulado" });
    }

    const pagos = copiarPagos(r);
    for (const { anio, mes, previo } of c.pagos_previos) {
      // Si el mes cambió después del convenio (p. ej. se aprobó un pago), se respeta
      if (pagos[anio][mes] === `convenio:${c.id}`) pagos[anio][mes] = previo ?? "pendiente";
    }
    const actualizado = await guardarPagos(client, r.id, pagos,
      Number(r.deuda_extra || 0) + Number(c.deuda_extra));

    if (c.movimiento_id)
      await client.query("DELETE FROM finanzas_movimientos WHERE id = $1", [c.movimiento_id]);
    await client.query("UPDATE convenios SET status='anulado', anulado_at=NOW() WHERE id=$1", [c.id]);

    await client.query("COMMIT");
    res.json(actualizado);
  } catch (err) {
    await client.query("ROLLBACK");
    errorConvenio(err, res, "convenio/anular");
  } finally { client.release(); }
});

module.exports = router;