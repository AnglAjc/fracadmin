// ---------------------------------------------------------------------------
// Años de cobro soportados por el sistema.
// Para agregar un año nuevo:
//   1. ALTER TABLE residents ADD COLUMN IF NOT EXISTS pagosYY JSONB NOT NULL DEFAULT '{}';
//   2. Agregarlo a ANIOS y a CUOTAS aquí (y en los frontends).
// ---------------------------------------------------------------------------
const ANIOS  = [2025, 2026, 2027];
const CUOTAS = { 2025: 350, 2026: 400, 2027: 400 };

// "pagos25" / "pagos26" / "pagos27". Devuelve null si el año no está soportado
// (importante: el nombre de columna se interpola en el SQL).
function campoAnio(anio) {
  const a = Number(anio);
  if (!ANIOS.includes(a)) return null;
  return `pagos${String(a).slice(-2)}`;
}

// Cuota anual base usada para calcular deuda.
function cuotaAnio(anio) {
  return CUOTAS[Number(anio)] ?? 400;
}

// Cuota de un mes específico (mes en base 0: 0 = Enero).
// Enero-marzo 2026 se cobraron a $350; el resto usa la cuota del año.
function cuotaMes(anio, mes) {
  if (Number(anio) === 2026 && Number(mes) <= 2) return 350;
  return cuotaAnio(anio);
}

// Cantidad de meses de `anio` que ya vencieron (mes actual exclusive).
//   año pasado → 12, año en curso → mes actual (0-11), año futuro → 0
function mesesVencidos(anio, now = new Date()) {
  const y = now.getFullYear();
  if (y > anio) return 12;
  if (y === anio) return now.getMonth();
  return 0;
}

// ---------------------------------------------------------------------------
// Regla única de deuda. Lista cada mes vencido que se debe y su monto:
//   • "pendiente", null o sin registro → cuota completa
//   • número menor a la cuota          → pago parcial, se cobra la diferencia
//   • número >= cuota                  → pagado
//   • "vacio"                          → lote desocupado, no cobra
//   • "condonado…" / "convenio:<id>"   → deuda eliminada o liquidada, no cobra
//   • pausado = true                   → sin deuda
// ---------------------------------------------------------------------------
function desglosarDeuda(r, now = new Date()) {
  if (r.pausado) return { meses: [], extra: 0, total: 0 };
  const meses = [];
  for (const anio of ANIOS) {
    const pagos  = r[campoAnio(anio)] || {};
    const limite = mesesVencidos(anio, now);
    for (let mes = 0; mes < limite; mes++) {
      const v = pagos[mes], cuota = cuotaMes(anio, mes);
      if (v === "pendiente" || v === null || v === undefined) meses.push({ anio, mes, monto: cuota });
      else if (typeof v === "number" && v < cuota)            meses.push({ anio, mes, monto: cuota - v });
    }
  }
  const extra = Number(r.deuda_extra || 0);
  return { meses, extra, total: meses.reduce((s, m) => s + m.monto, 0) + extra };
}

module.exports = { ANIOS, CUOTAS, campoAnio, cuotaAnio, cuotaMes, mesesVencidos, desglosarDeuda };
