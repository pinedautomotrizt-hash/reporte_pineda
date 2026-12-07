import { query } from "../db.js";
import { dedupedDocuments, otDate, saleDate, validDocument } from "../controllers/registroVentaDashboard.controllers.js";

// Consultas de la vista KPI. Cada funcion devuelve filas planas; el armado de
// los indicadores queda en el controlador.

const fecha = (columna) => `STR_TO_DATE(NULLIF(TRIM(${columna}), ''), '%Y-%m-%d')`;
const placaNormalizada = `NULLIF(UPPER(REPLACE(REPLACE(TRIM(placa), '-', ''), ' ', '')), '')`;
const filtroSede = (sede, columna = "local_nombre") => (sede ? `AND ${columna} = :sede` : "");

// Las OT internas (servicio interno, facturado interno) no las ve un cliente:
// no cuentan para el lead time ni para la tasa de respuesta de encuestas.
const esOtDeCliente = `
  UPPER(TRIM(estado)) <> 'FACTURADO INT'
  AND UPPER(COALESCE(tipo_ot, '')) NOT LIKE '%INTERNO%'
`;

// Facturado del mes (por fecha de factura) y unidades/OT abiertas (por fecha de
// apertura). Las mismas reglas que Facturacion y la Proyeccion 2027.
export async function ticketPorMes({ desde, hasta, sede }) {
  const params = { desde, hasta, sede };
  const [facturado, volumen] = await Promise.all([
    query(
      `SELECT DATE_FORMAT(fecha_documento, '%Y-%m') AS mes, SUM(sin_igv) AS venta
       FROM (${dedupedDocuments(`${saleDate} >= :desde AND ${saleDate} < :hasta AND ${validDocument}`)}) d
       WHERE 1 = 1 ${filtroSede(sede)}
       GROUP BY 1`,
      params,
    ),
    query(
      `SELECT DATE_FORMAT(${otDate}, '%Y-%m') AS mes,
              COUNT(DISTINCT nro_orden) AS ots, COUNT(DISTINCT ${placaNormalizada}) AS unidades
       FROM orden_trabajo
       WHERE ${otDate} >= :desde AND ${otDate} < :hasta
         AND ${placaNormalizada} IS NOT NULL ${filtroSede(sede)}
       GROUP BY 1`,
      params,
    ),
  ]);
  return { facturado, volumen };
}

// Una fila por OT de cliente cerrada en el rango: sede, mes de cierre, asesor,
// tipo de OT y dias de apertura a cierre. Alimenta el lead time y la tasa de
// respuesta de encuestas.
export function otsCerradas({ desde, hasta, sede }) {
  return query(
    `SELECT sede, nro_orden AS ot, asesor, tipo,
            DATE_FORMAT(cierre, '%Y-%m') AS mes, DATEDIFF(cierre, apertura) AS dias
     FROM (
       SELECT local_nombre AS sede, nro_orden, MAX(TRIM(asesor)) AS asesor, MAX(TRIM(tipo_ot)) AS tipo,
              MIN(${fecha("fec_apertura")}) AS apertura, MAX(${fecha("fec_cierre")}) AS cierre
       FROM orden_trabajo
       WHERE ${esOtDeCliente} ${filtroSede(sede)}
       GROUP BY local_nombre, nro_orden
     ) ot
     WHERE cierre >= :desde AND cierre < :hasta AND apertura IS NOT NULL AND cierre >= apertura`,
    { desde, hasta, sede },
  );
}

// OT de cliente que siguen sin cerrar, con los dias que llevan en taller.
export function otsEnTaller({ sede, desde }) {
  return query(
    `SELECT sede, DATEDIFF(CURDATE(), apertura) AS dias
     FROM (
       SELECT local_nombre AS sede, nro_orden,
              MIN(${fecha("fec_apertura")}) AS apertura, MAX(${fecha("fec_cierre")}) AS cierre
       FROM orden_trabajo
       WHERE ${esOtDeCliente} ${filtroSede(sede)}
       GROUP BY local_nombre, nro_orden
     ) ot
     WHERE cierre IS NULL AND apertura >= :desde`,
    { sede, desde },
  );
}

// Unidades atendidas por sede y mes, separadas en nuevas (su primera OT en esa
// sede fue ese mes) y recurrentes (ya habian venido antes). El historial
// completo de OT desde 2021 define cual fue la primera visita.
export function unidadesNuevasYRecurrentes({ desde, hasta, sede }) {
  return query(
    `SELECT visitas.sede, visitas.mes,
            COUNT(*) AS unidades,
            SUM(primeras.mes = visitas.mes) AS nuevas
     FROM (
       SELECT DISTINCT local_nombre AS sede, ${placaNormalizada} AS placa, DATE_FORMAT(${otDate}, '%Y-%m') AS mes
       FROM orden_trabajo
       WHERE ${otDate} >= :desde AND ${otDate} < :hasta
         AND ${placaNormalizada} IS NOT NULL ${filtroSede(sede)}
     ) visitas
     JOIN (
       SELECT local_nombre AS sede, ${placaNormalizada} AS placa, DATE_FORMAT(MIN(${otDate}), '%Y-%m') AS mes
       FROM orden_trabajo
       WHERE ${placaNormalizada} IS NOT NULL ${filtroSede(sede)}
       GROUP BY 1, 2
     ) primeras ON primeras.sede = visitas.sede AND primeras.placa = visitas.placa
     GROUP BY visitas.sede, visitas.mes`,
    { desde, hasta, sede },
  );
}
