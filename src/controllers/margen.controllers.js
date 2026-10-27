import { query } from "../db.js";
import { parseFilters, localClause } from "../utils/expresiones.js";

// Margen bruto de las OT facturadas: Valor venta (sin IGV) - Costo.
//
// El costo solo existe en orden_trabajo (linea por linea); registro_venta no
// lo tiene, por eso el margen se mide sobre la venta de OT y no sobre el total
// de comprobantes del modulo de Facturacion (que incluye facturas sin OT,
// anticipos, etc.). Los montos de la OT ya estan en soles aunque moneda diga
// DOLARES (moneda = moneda en la que se facturo), asi que no se convierten.
//
// Se separa siempre repuestos de mano de obra: el costo de repuestos viene del
// kardex y es confiable; la mano de obra casi no tiene costo cargado (no se le
// asigna el sueldo del tecnico), y el frontend la puede estimar con un costo
// por hora que ingresa el usuario.
const cierreExpr = "STR_TO_DATE(NULLIF(TRIM(fec_cierre), ''), '%Y-%m-%d')";
// Los montos llegan como texto con separador de miles ("1,497.22"): sin el
// REPLACE, CAST corta en la coma y lee 1.
const decimal = (column) => `COALESCE(CAST(NULLIF(REPLACE(TRIM(${column}), ',', ''), '') AS DECIMAL(14,2)), 0)`;
const ventaExpr = decimal("valor_venta");
const costoExpr = decimal("costo");
const esRepuesto = "UPPER(TRIM(origen_codigo)) IN ('REPUESTO', 'REPUESTOS', 'RPTO')";
const tipoLinea = `CASE WHEN ${esRepuesto} THEN 'rep' ELSE 'mo' END`;
const facturada = "UPPER(TRIM(estado)) = 'FACTURADO'";
const servicioExpr = `CASE
  WHEN UPPER(tipo_ot) LIKE '%MANTENIMIENTO%' OR UPPER(tipo_ot) LIKE '%ACEITE%' THEN 'Mantenimiento preventivo'
  WHEN UPPER(tipo_ot) LIKE '%CORRECTIVO%' THEN 'Mantenimiento correctivo'
  WHEN UPPER(tipo_ot) LIKE '%CARROCERIA%' THEN 'Planchado y pintura'
  WHEN UPPER(tipo_ot) LIKE '%REPROCESO%' OR UPPER(tipo_ot) LIKE '%RECLAMO%' OR UPPER(tipo_ot) LIKE '%GARANTIA%' THEN 'Garantía / reproceso'
  ELSE 'Otros servicios'
END`;
// Margen por debajo del cual un repuesto aparece en alertas.
const MARGEN_ALERTA = 0.15;

// Junta filas { clave, tipo: 'rep'|'mo', venta, costo } en
// { clave, rep: { venta, costo }, mo: { venta, costo } }.
function plegar(rows, clave) {
  const mapa = new Map();
  rows.forEach((row) => {
    const k = row[clave] ?? "Sin dato";
    const actual = mapa.get(k) || { [clave]: k, rep: { venta: 0, costo: 0 }, mo: { venta: 0, costo: 0 }, ots: 0 };
    actual[row.tipo].venta += Number(row.venta || 0);
    actual[row.tipo].costo += Number(row.costo || 0);
    actual.ots = Math.max(actual.ots, Number(row.ots || 0));
    mapa.set(k, actual);
  });
  return [...mapa.values()];
}

export default async function getMargen(req, res, next) {
  try {
    const { start, local } = parseFilters(req);
    const whereLocal = localClause(local);
    const params = { start, local, alerta: MARGEN_ALERTA };
    const delMes = `${facturada}
      AND ${cierreExpr} >= :start AND ${cierreExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)`;

    const [totalesRows, mesAnteriorRows, evolucionRows, servicioRows, sedeRows, asesorRows, alertas] = await Promise.all([
      query(
        `
          SELECT ${tipoLinea} AS tipo,
                 SUM(${ventaExpr}) AS venta,
                 SUM(${costoExpr}) AS costo,
                 SUM(${ventaExpr} > 0) AS lineas,
                 SUM(${ventaExpr} > 0 AND ${costoExpr} = 0) AS lineas_sin_costo,
                 COUNT(DISTINCT nro_orden) AS ots
          FROM orden_trabajo
          WHERE ${delMes} ${whereLocal}
          GROUP BY tipo
        `,
        params,
      ),
      query(
        `
          SELECT ${tipoLinea} AS tipo, SUM(${ventaExpr}) AS venta, SUM(${costoExpr}) AS costo
          FROM orden_trabajo
          WHERE ${facturada}
            AND ${cierreExpr} >= DATE_SUB(:start, INTERVAL 1 MONTH) AND ${cierreExpr} < :start
            ${whereLocal}
          GROUP BY tipo
        `,
        params,
      ),
      // Ultimos 12 meses hasta el mes filtrado, para la tendencia.
      query(
        `
          SELECT DATE_FORMAT(${cierreExpr}, '%Y-%m') AS mes, ${tipoLinea} AS tipo,
                 SUM(${ventaExpr}) AS venta, SUM(${costoExpr}) AS costo
          FROM orden_trabajo
          WHERE ${facturada}
            AND ${cierreExpr} >= DATE_SUB(:start, INTERVAL 11 MONTH)
            AND ${cierreExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
          GROUP BY mes, tipo
          ORDER BY mes
        `,
        params,
      ),
      query(
        `
          SELECT ${servicioExpr} AS servicio, ${tipoLinea} AS tipo,
                 SUM(${ventaExpr}) AS venta, SUM(${costoExpr}) AS costo, COUNT(DISTINCT nro_orden) AS ots
          FROM orden_trabajo
          WHERE ${delMes} ${whereLocal}
          GROUP BY servicio, tipo
        `,
        params,
      ),
      // A proposito sin filtro de sede: sirve para comparar las sedes entre si.
      query(
        `
          SELECT local_nombre AS sede, ${tipoLinea} AS tipo,
                 SUM(${ventaExpr}) AS venta, SUM(${costoExpr}) AS costo, COUNT(DISTINCT nro_orden) AS ots
          FROM orden_trabajo
          WHERE ${delMes}
          GROUP BY local_nombre, tipo
        `,
        params,
      ),
      query(
        `
          SELECT COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor, ${tipoLinea} AS tipo,
                 SUM(${ventaExpr}) AS venta, SUM(${costoExpr}) AS costo, COUNT(DISTINCT nro_orden) AS ots
          FROM orden_trabajo
          WHERE ${delMes} ${whereLocal}
          GROUP BY COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor'), tipo
        `,
        params,
      ),
      // Repuestos vendidos con margen bajo (o bajo costo). Solo lineas con costo
      // registrado: sin costo no se puede saber si se perdio plata.
      query(
        `
          SELECT TRIM(codigo_actividad) AS codigo,
                 MAX(TRIM(actividad)) AS descripcion,
                 GROUP_CONCAT(DISTINCT ${servicioExpr} SEPARATOR ' / ') AS servicio,
                 SUM(${ventaExpr}) AS venta,
                 SUM(${costoExpr}) AS costo,
                 COUNT(DISTINCT nro_orden) AS ots,
                 SUBSTRING_INDEX(GROUP_CONCAT(DISTINCT nro_orden ORDER BY nro_orden DESC SEPARATOR ', '), ', ', 3) AS ultimas_ot
          FROM orden_trabajo
          WHERE ${delMes} AND ${esRepuesto} AND ${costoExpr} > 0 ${whereLocal}
          GROUP BY TRIM(codigo_actividad)
          HAVING venta > 0 AND (venta - costo) / venta < :alerta
          ORDER BY (venta - costo) / venta, venta DESC
          LIMIT 25
        `,
        params,
      ),
    ]);

    const totales = { rep: { venta: 0, costo: 0, lineas: 0, lineasSinCosto: 0 }, mo: { venta: 0, costo: 0, lineas: 0, lineasSinCosto: 0 }, ots: 0 };
    totalesRows.forEach((row) => {
      Object.assign(totales[row.tipo], {
        venta: Number(row.venta || 0),
        costo: Number(row.costo || 0),
        lineas: Number(row.lineas || 0),
        lineasSinCosto: Number(row.lineas_sin_costo || 0),
      });
      totales.ots = Math.max(totales.ots, Number(row.ots || 0));
    });
    const mesAnterior = { rep: { venta: 0, costo: 0 }, mo: { venta: 0, costo: 0 } };
    mesAnteriorRows.forEach((row) => {
      mesAnterior[row.tipo] = { venta: Number(row.venta || 0), costo: Number(row.costo || 0) };
    });

    res.json({
      totales,
      mesAnterior,
      evolucion: plegar(evolucionRows, "mes"),
      porServicio: plegar(servicioRows, "servicio"),
      porSede: plegar(sedeRows, "sede"),
      porAsesor: plegar(asesorRows, "asesor"),
      alertas: alertas.map((row) => ({
        ...row,
        venta: Number(row.venta || 0),
        costo: Number(row.costo || 0),
        ots: Number(row.ots || 0),
      })),
      margenAlerta: MARGEN_ALERTA,
    });
  } catch (error) {
    next(error);
  }
}
