export const MESES = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
export const MESES_FULL = ["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
export const CALLES = ["AMADA","BALVINA","MARBELLA","MANUELA","VIRGINIA"];

// Años de cobro soportados. Para agregar uno nuevo: columna pagosYY en la BD
// + agregarlo aquí (y en backend/lib/anios.js y frontend/resident).
export const ANIOS  = [2025, 2026, 2027];
export const CUOTAS = { 2025: 350, 2026: 400, 2027: 400 };

export const campoAnio = (anio) => `pagos${String(anio).slice(-2)}`;
export const cuotaAnio = (anio) => CUOTAS[Number(anio)] ?? 400;

// Cuota de un mes específico (mes en base 0). Enero-marzo 2026 = $350.
export const cuotaMes = (anio, mes) =>
  Number(anio) === 2026 && Number(mes) <= 2 ? 350 : cuotaAnio(anio);

// Mes con deuda eliminada: "condonado" o "condonado:<pago parcial>"
export const esCondonado = (v) => typeof v === "string" && v.startsWith("condonado");

// Mes liquidado por convenio: "convenio:<id del convenio>"
export const esConvenio = (v) => typeof v === "string" && v.startsWith("convenio:");

// Meses vencidos de `anio`: año pasado → 12, año actual → mes actual, futuro → 0
export function mesesVencidos(anio, now = new Date()) {
  const y = now.getFullYear();
  if (y > anio) return 12;
  if (y === anio) return now.getMonth();
  return 0;
}

// Regla única de deuda (igual que backend/lib/anios.js). Cuenta como deuda:
// "pendiente", celda vacía (null / sin registro) y la diferencia de pagos parciales.
// No cuenta: "vacio", "condonado…", "convenio:<id>" ni propiedades pausadas.
export function desglosarDeuda(r) {
  if (r.pausado) return { meses: [], extra: 0, total: 0 };
  const meses = [];
  for (const anio of ANIOS) {
    const pagos = r[campoAnio(anio)] || {};
    for (let mes = 0; mes < mesesVencidos(anio); mes++) {
      const v = pagos[mes], cuota = cuotaMes(anio, mes);
      if (v === "pendiente" || v === null || v === undefined) meses.push({ anio, mes, monto: cuota, parcial: 0 });
      else if (typeof v === "number" && v < cuota)            meses.push({ anio, mes, monto: cuota - v, parcial: v });
    }
  }
  const extra = Number(r.deuda_extra || r.deudaExtra || 0);
  return { meses, extra, total: meses.reduce((s, m) => s + m.monto, 0) + extra };
}

export const calcDeuda = (r) => desglosarDeuda(r).total;

export function statusOf(deuda) {
  if (deuda <= 0)   return "corriente";
  if (deuda <= 700) return "leve";
  return "moroso";
}

export function fmtMXN(n) {
  return "$" + Number(n || 0).toLocaleString("es-MX");
}

export function parseVal(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toUpperCase();
  if (!s || s === "NAN") return null;
  if (s === "CHECAR") return "pendiente";
  if (s === "VACIO" || s === "VACÍO") return "vacio";
  const n = parseFloat(s);
  return isNaN(n) ? "pendiente" : n;
}

export function parseExcelWorkbook(workbook) {
  const XLSX = window.XLSX || globalThis.XLSX;
  const result = [];
  for (const rawName of workbook.SheetNames) {
    const name = rawName.trim().toUpperCase();
    if (!CALLES.includes(name)) continue;
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[rawName], { header: 1, defval: null });
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row || row.length < 3) continue;
      const lote = String(row[0] ?? "").trim();
      const mza  = String(row[1] ?? "").trim();
      const res  = String(row[2] ?? "").trim();
      if (!res || res === "NaN" || res.toLowerCase() === "nan" || !lote || lote === "NaN") continue;
      if (res.toLowerCase().startsWith("terreno") || res.toLowerCase().startsWith("teereno")) continue;
      if (!isNaN(Number(res))) continue;

      const pagos25 = {}, pagos26 = {};
      for (let m = 0; m < 12; m++) {
        pagos25[m] = parseVal(row[3 + m]);
        pagos26[m] = parseVal(row[17 + m]);
      }
      const deudaExtra = parseFloat(row[16]) || 0;

      result.push({
        id: `${name}-${lote}-${mza}-${r}`,
        calle: name.charAt(0) + name.slice(1).toLowerCase(),
        lote, mza, residente: res,
        pagos25, pagos26, deudaExtra,
      });
    }
  }
  return result;
}
