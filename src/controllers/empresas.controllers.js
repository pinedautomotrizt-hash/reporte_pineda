import { query } from "../db.js";
import { parseFilters, localClause } from "../utils/expresiones.js";
import { getKpiRepuestos } from "./kpi.controllers.js";
import { normalizarCliente, satisfaccionDeCliente, satisfaccionPorCliente } from "../services/satisfaccion.service.js";

const otDateExpr =
  "STR_TO_DATE(NULLIF(TRIM(fec_apertura), ''), '%Y-%m-%d')";

// Los reprocesos se obtienen exclusivamente de la categoría de taller
// mecánica indicada por negocio; no se mezclan reclamos ni reprocesos de B&P.
// La fuente muestra "REPROCESO TALLER MECÁNICA"; se aceptan variantes de
// escritura que existen o podrían existir en la carga histórica.
const isReprocesoOt = `UPPER(TRIM(tipo_ot)) IN (
  'REPROCESO TALLER MECANICA',
  'REPROCESO TALLER MECÁNICA',
  'REPROCESOS DE TALLER MECANICA',
  'REPROCESOS DE TALLER MECÁNICA'
)`;

// Cada linea de OT trae su origen (REPUESTO vs SERVICIO/mano de obra) en
// origen_codigo; "actividad" es la descripcion del repuesto en esas lineas.
const isRepuestoLinea =
  "UPPER(TRIM(origen_codigo)) IN ('REPUESTO', 'REPUESTOS', 'RPTO')";
const isManoObraLinea =
  "UPPER(TRIM(origen_codigo)) IN ('SERVICIO', 'SERVICIOS', 'MANO DE OBRA', 'MO')";

// Mismo valor que ya usa "Correctivo vs. Mantenimiento Periodico" para
// identificar el tipo Correctivo, reutilizado para filtrar el ranking de
// repuestos solo a OT correctivas (menos comunes que las de mantenimiento
// periodico, por eso interesa verlas aparte).
const isCorrectivoOt =
  "UPPER(TRIM(tipo_ot)) = 'CORRECTIVO Y REPARACIONES GENERALES'";

// El indicador de tiempo en taller para clientes empresa se mide solo sobre
// los servicios operativos principales. Reprocesos y reclamos se gestionan
// aparte y no deben elevar el promedio de Mantenimiento/Correctivo.
// Algunos clientes empresa vienen mal etiquetados como grupo_cliente=NINGUNO
// en el reporte origen de OT (ej. ALD Automotive). Se reclasifican por razon
// social (S.A., S.A.C., E.I.R.L., etc.) en vez de tratarlos como particulares.
const esRazonSocialEmpresa = `(
  CONCAT(' ', REPLACE(REPLACE(UPPER(TRIM(cliente_nombre)), '.', ''), '-', ' '), ' ')
    REGEXP ' (SAC|SAA|SRL|SCRL|SCS|EIRL|SA) '
  OR UPPER(cliente_nombre) LIKE '%SOCIEDAD ANONIMA%'
  OR UPPER(cliente_nombre) LIKE '%EMPRESA INDIVIDUAL DE RESPONSABILIDAD LIMITADA%'
)`;
// grupo_cliente "efectivo": respeta la categoria del origen (FLOTAS, COMPAÑIAS
// DE SEGUROS, etc.) y solo reclasifica los NINGUNO que en realidad son
// personas juridicas, agrupandolos aparte para no mezclarlos con FLOTAS.
const grupoClienteEfectivo = `CASE
  WHEN UPPER(TRIM(grupo_cliente)) <> 'NINGUNO' THEN COALESCE(NULLIF(UPPER(TRIM(grupo_cliente)), ''), 'SIN DATO')
  WHEN ${esRazonSocialEmpresa} THEN 'OTRAS EMPRESAS'
  ELSE 'NINGUNO'
END`;

// Mismas reglas contables que resumen.controllers.js / series.controllers.js:
// un documento por fila, notas de credito aprobadas restan, ANULADO y no
// aprobado por SUNAT no cuentan, MOSTRADOR queda fuera del avance oficial.
const saleDateExpr =
  "STR_TO_DATE(NULLIF(TRIM(fec_documento), ''), '%Y-%m-%d')";
const saleDecimal = (column) =>
  `COALESCE(CAST(NULLIF(REPLACE(TRIM(${column}), ',', ''), '') AS DECIMAL(14,2)), 0)`;
const isCreditNote =
  "UPPER(TRIM(tipo_documento)) IN ('NC', 'NOTA DE CREDITO', 'NOTA DE CRÉDITO')";
const saleAmountExpr = `
  ${saleDecimal("valor_gravado")}
  + ${saleDecimal("valor_exonerado")}
  + ${saleDecimal("valor_inafecto")}
`;
const accountingSaleAmount =
  `CASE WHEN ${isCreditNote} THEN -ABS(${saleAmountExpr}) ELSE ${saleAmountExpr} END`;
const validSaleDocument = `
  COALESCE(UPPER(TRIM(estado)), '') <> 'ANULADO'
  AND UPPER(TRIM(estado_sunat)) = 'APROBADO'
  AND COALESCE(UPPER(TRIM(clase_venta)), '') NOT IN ('MOSTRADOR', 'PAGOS VARIOS')
`;

// Un documento por fila (deduplicado), agrupado tambien por cliente y moneda
// para poder sumar el monto facturado por empresa sin mezclar soles y dolares.
const dedupedSalesByClient = (whereLocal) => `
  SELECT
    nro_documento,
    COALESCE(NULLIF(TRIM(cliente_nombre), ''), 'Sin cliente') AS cliente_nombre,
    COALESCE(NULLIF(UPPER(TRIM(moneda)), ''), 'SOLES') AS moneda,
    MAX(${accountingSaleAmount}) AS total
  FROM registro_venta
  WHERE ${saleDateExpr} >= :start
    AND ${saleDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
    AND ${validSaleDocument}
    ${whereLocal}
  GROUP BY
    nro_documento,
    COALESCE(NULLIF(TRIM(cliente_nombre), ''), 'Sin cliente'),
    COALESCE(NULLIF(UPPER(TRIM(moneda)), ''), 'SOLES')
`;

function moneyByCurrencyKey(rows) {
  // Convierte [{ moneda, total }] en { soles, dolares }.
  return rows.reduce(
    (acc, row) => {
      if (String(row.moneda).toUpperCase() === "DOLARES") {
        acc.dolares += Number(row.total || 0);
      } else {
        acc.soles += Number(row.total || 0);
      }
      return acc;
    },
    { soles: 0, dolares: 0 },
  );
}

export default async function getEmpresasResumen(req, res, next) {
  try {
    const { start, month, local } = parseFilters(req);
    const whereLocal = localClause(local);
    const params = { start, local };

    // Si la API de encuestas no responde, las tarjetas se muestran igual, sin CSI/NPS.
    const satisfaccionPendiente = satisfaccionPorCliente({ mes: month, sede: local }).catch(() => null);

    const [
      porTipoCliente,
      porEmpresa,
      totalGeneralRows,
      facturacionPorCliente,
      facturacionGeneralRows,
    ] = await Promise.all([
      query(
        `
          SELECT
            ${grupoClienteEfectivo} AS grupo_cliente,
            COUNT(DISTINCT nro_orden) AS unidades,
            COUNT(DISTINCT CASE WHEN ${isReprocesoOt} THEN nro_orden END) AS reprocesos
          FROM orden_trabajo
          WHERE ${otDateExpr} >= :start
            AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
          GROUP BY ${grupoClienteEfectivo}
          ORDER BY unidades DESC
        `,
        params,
      ),
      query(
        `
          SELECT
            TRIM(cliente_nombre) AS empresa,
            ${grupoClienteEfectivo} AS grupo_cliente,
            COUNT(DISTINCT nro_orden) AS unidades,
            COUNT(DISTINCT CASE WHEN ${isReprocesoOt} THEN nro_orden END) AS reprocesos
          FROM orden_trabajo
          WHERE ${otDateExpr} >= :start
            AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            AND ${grupoClienteEfectivo} <> 'NINGUNO'
            ${whereLocal}
          GROUP BY TRIM(cliente_nombre), ${grupoClienteEfectivo}
          ORDER BY unidades DESC
        `,
        params,
      ),
      query(
        `
          SELECT
            COUNT(DISTINCT nro_orden) AS unidades,
            COUNT(DISTINCT CASE WHEN ${isReprocesoOt} THEN nro_orden END) AS reprocesos
          FROM orden_trabajo
          WHERE ${otDateExpr} >= :start
            AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
        `,
        params,
      ),
      // Monto facturado oficial (registro_venta) por cliente y moneda, sin convertir.
      query(
        `
          SELECT cliente_nombre, moneda, SUM(total) AS total, COUNT(*) AS comprobantes
          FROM (${dedupedSalesByClient(whereLocal)}) ventas
          GROUP BY cliente_nombre, moneda
        `,
        params,
      ),
      // Mismo total pero sin agrupar por cliente, para la fila de total general.
      query(
        `
          SELECT moneda, SUM(total) AS total
          FROM (${dedupedSalesByClient(whereLocal)}) ventas
          GROUP BY moneda
        `,
        params,
      ),
    ]);

    const facturacionPorClienteMap = new Map();
    facturacionPorCliente.forEach((row) => {
      const key = row.cliente_nombre;
      const current = facturacionPorClienteMap.get(key) || { soles: 0, dolares: 0, comprobantes: 0 };
      if (String(row.moneda).toUpperCase() === "DOLARES") {
        current.dolares += Number(row.total || 0);
      } else {
        current.soles += Number(row.total || 0);
      }
      current.comprobantes += Number(row.comprobantes || 0);
      facturacionPorClienteMap.set(key, current);
    });

    const satisfaccion = await satisfaccionPendiente;
    const porEmpresaConFacturacion = porEmpresa.map((row) => {
      const facturado = facturacionPorClienteMap.get(row.empresa) || { soles: 0, dolares: 0, comprobantes: 0 };
      return {
        ...row,
        monto_facturado_soles: facturado.soles,
        monto_facturado_dolares: facturado.dolares,
        comprobantes_facturados: facturado.comprobantes,
        satisfaccion: satisfaccion?.get(normalizarCliente(row.empresa)) || null,
      };
    });

    const facturacionGeneral = moneyByCurrencyKey(facturacionGeneralRows);

    res.json({
      porTipoCliente,
      porEmpresa: porEmpresaConFacturacion,
      totalGeneral: {
        ...(totalGeneralRows[0] || { unidades: 0, reprocesos: 0 }),
        monto_facturado_soles: facturacionGeneral.soles,
        monto_facturado_dolares: facturacionGeneral.dolares,
      },
    });
  } catch (error) {
    next(error);
  }
}

// Reporte operativo de una sola empresa (sin montos): resumen, evolucion
// mensual, tiempo en taller, estado, composicion del trabajo, flota y sede.
export async function getEmpresaDetalle(req, res, next) {
  try {
    const empresa = String(req.params.empresa || "").trim();
    const { start, month, local } = parseFilters(req);
    const whereLocal = localClause(local);
    const yearStart = `${month.slice(0, 4)}-01-01`;
    // Mismo mes/dia pero un año antes, para el comparativo "Años anteriores"
    // (Evolución mensual muestra año actual vs año anterior en el mismo grafico).
    const yearStartAnterior = `${Number(month.slice(0, 4)) - 1}-01-01`;
    const params = { start, local, empresa, yearStart, yearStartAnterior };
    const whereEmpresa = "TRIM(cliente_nombre) = :empresa";
    // Cada OT colapsada a una fila (placa, fechas, estado, tipo y dias entre
    // apertura y cierre). Es la base unica que reusan el promedio/min/max, el
    // histograma, el detalle de las ultimas OT, las de "mas rapida/mas lenta" y
    // el tiempo por tipo de servicio — todas ven exactamente la misma
    // poblacion, no cada una un recorte distinto.
    const otResumenSubquery = `
      SELECT
        nro_orden,
        MAX(NULLIF(TRIM(placa), '')) AS placa,
        DATE_FORMAT(MIN(${otDateExpr}), '%Y-%m-%d') AS fecha_apertura,
        DATE_FORMAT(MAX(STR_TO_DATE(NULLIF(TRIM(fec_cierre), ''), '%Y-%m-%d')), '%Y-%m-%d') AS fecha_cierre,
        MAX(UPPER(TRIM(estado))) AS estado,
        MAX(NULLIF(TRIM(tipo_ot), '')) AS tipo_ot,
        DATEDIFF(
          MAX(STR_TO_DATE(NULLIF(TRIM(fec_cierre), ''), '%Y-%m-%d')),
          MIN(${otDateExpr}) 
        ) AS dias   
      FROM orden_trabajo    
      WHERE ${whereEmpresa}
        AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
        ${whereLocal}
      GROUP BY nro_orden    
    `;
    // Mismo subquery pero solo con las que ya cerraron (dias no es NULL), para
    // los calculos que no tiene sentido que arrastren las OT todavia abiertas.
    const otCerradasSubquery = `SELECT * FROM (${otResumenSubquery}) t WHERE dias IS NOT NULL`;

    const [
      resumenRows,
      evolucionMensualRows,
      evolucionMensualAnioAnteriorRows,
      evolucionMensualPlacasRows,
      evolucionMensualPlacasAnioAnteriorRows,
      tiempoPromedioRows,
      tiempoDistribucionRows,
      tiempoPorTipoOtRows,
      tiempoDetalle,
      tiempoMasRapidas,
      tiempoMasLentas,
      reprocesosDetalle,
      reprocesosAnioRows,
      porEstado,
      porServicio,
      porTipoOt,
      porVehiculo,
      porSede,
      manoObraTopRows,
      repuestosCorrectivoRows,
      porDiaRows,
    ] = await Promise.all([
      query(
        `
          SELECT
            MAX(${grupoClienteEfectivo}) AS grupo_cliente,
            COUNT(DISTINCT nro_orden) AS unidades_ot,
            COUNT(DISTINCT NULLIF(TRIM(placa), '')) AS unidades_vehiculos,
            COUNT(DISTINCT CASE WHEN ${isReprocesoOt} THEN nro_orden END) AS reprocesos
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
        `,
        params,
      ),
      query(
        `
          SELECT
            MONTH(${otDateExpr}) AS mes,
            COUNT(DISTINCT nro_orden) AS unidades,
            COUNT(DISTINCT CASE WHEN ${isReprocesoOt} THEN nro_orden END) AS reprocesos
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :yearStart AND ${otDateExpr} < DATE_ADD(:yearStart, INTERVAL 1 YEAR)
            ${whereLocal}
          GROUP BY MONTH(${otDateExpr})
        `,
        params,
      ),
      // Mismo shape que evolucionMensualRows pero un año antes, para el
      // comparativo "Años anteriores" del grafico de Evolución mensual.
      query(
        `
          SELECT
            MONTH(${otDateExpr}) AS mes,
            COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :yearStartAnterior AND ${otDateExpr} < DATE_ADD(:yearStartAnterior, INTERVAL 1 YEAR)
            ${whereLocal}
          GROUP BY MONTH(${otDateExpr})
        `,
        params,
      ),
      // Evolucion mensual pero contando placas unicas (vehiculos distintos)
      // en vez de OT: un mismo vehiculo que vuelve 2 veces en el mes no suma
      // 2 aca, a diferencia de evolucionMensualRows.
      query(
        `
          SELECT
            MONTH(${otDateExpr}) AS mes,
            COUNT(DISTINCT NULLIF(TRIM(placa), '')) AS placas
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :yearStart AND ${otDateExpr} < DATE_ADD(:yearStart, INTERVAL 1 YEAR)
            ${whereLocal}
          GROUP BY MONTH(${otDateExpr})
        `,
        params,
      ),
      // Mismo shape que evolucionMensualPlacasRows pero un año antes.
      query(
        `
          SELECT
            MONTH(${otDateExpr}) AS mes,
            COUNT(DISTINCT NULLIF(TRIM(placa), '')) AS placas
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :yearStartAnterior AND ${otDateExpr} < DATE_ADD(:yearStartAnterior, INTERVAL 1 YEAR)
            ${whereLocal}
          GROUP BY MONTH(${otDateExpr})
        `,
        params,
      ),
      query(
        `
          SELECT
            -- Las OT resueltas el mismo dÃ­a no intervienen en el promedio de
            -- tiempo en taller. Los extremos y el total de OT cerradas se
            -- mantienen para no alterar esos indicadores.
            ROUND(AVG(CASE WHEN dias <= 1 THEN dias END), 1) AS promedio_dias,
            MIN(dias) AS min_dias,
            MAX(dias) AS max_dias,
            COUNT(*) AS ot_con_cierre,
            COUNT(CASE WHEN dias <= 1 THEN 1 END) AS ot_para_promedio
          FROM (${otCerradasSubquery}) t
        `,
        params,
      ),
      // Histograma: en cuantos "cubos" de dias cae cada OT cerrada, para ver
      // que tan pareja (o dispersa) es la atencion, no solo el promedio.
      query(
        `
          SELECT
            CASE
              WHEN dias <= 3 THEN CAST(dias AS CHAR)
              WHEN dias BETWEEN 4 AND 7 THEN '4-7'
              ELSE '8+'
            END AS rango,
            COUNT(*) AS cantidad
          FROM (${otCerradasSubquery}) t
          GROUP BY rango
        `,
        params,
      ),
      // Correctivo admite hasta tres dÃ­as; los demÃ¡s tipos solo hasta uno.
      query(
        `
          SELECT
            COALESCE(tipo_ot, 'Sin clasificar') AS tipo_ot,
            ROUND(AVG(dias), 1) AS promedio_dias,
            COUNT(*) AS ot_con_cierre
          FROM (${otCerradasSubquery}) t
          WHERE (
            (${isCorrectivoOt} AND dias <= 3)
            OR (UPPER(TRIM(tipo_ot)) = 'MANTENIMIENTO PERIODICO' AND dias <= 1)
          )
          GROUP BY COALESCE(tipo_ot, 'Sin clasificar')
          ORDER BY ot_con_cierre DESC
        `,
        params,
      ),
      query(
        `
          SELECT nro_orden, placa, fecha_apertura, fecha_cierre, estado, dias
          FROM (${otResumenSubquery}) t
          ORDER BY fecha_apertura DESC
          LIMIT 15
        `,
        params,
      ),
      // OT empatadas en el minimo de dias (puede ser mas de una).
      query(
        `
          SELECT nro_orden, placa, fecha_apertura, fecha_cierre, estado, dias
          FROM (${otCerradasSubquery}) t
          WHERE dias = (SELECT MIN(dias) FROM (${otCerradasSubquery}) m)
          ORDER BY fecha_apertura DESC
        `,
        params,
      ),
      // OT empatadas en el maximo de dias (puede ser mas de una).
      query(
        `
          SELECT nro_orden, placa, fecha_apertura, fecha_cierre, estado, dias
          FROM (${otCerradasSubquery}) t
          WHERE dias = (SELECT MAX(dias) FROM (${otCerradasSubquery}) m)
          ORDER BY fecha_apertura DESC
        `,
        params,
      ),
      // Detalle de cada OT marcada como reproceso de taller mecánica, para el
      // modal de reprocesos del resumen.
      query(
        `
          SELECT
            nro_orden,
            MAX(NULLIF(TRIM(placa), '')) AS placa,
            DATE_FORMAT(MIN(${otDateExpr}), '%Y-%m-%d') AS fecha_apertura,
            MAX(UPPER(TRIM(estado))) AS estado,
            MAX(NULLIF(TRIM(tipo_ot), '')) AS tipo_ot
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            AND ${isReprocesoOt}
            ${whereLocal}
          GROUP BY nro_orden
          ORDER BY fecha_apertura DESC
        `,
        params,
      ),
      // Reprocesos de todo el año del filtro, con su mes: alimenta el modal que
      // se abre al hacer clic en un mes del grafico "Evolución mensual" (que
      // muestra los 12 meses, no solo el mes filtrado). Misma regla de
      // reproceso (isReprocesoOt) y mismo filtro de sede que la linea del grafico.
      query(
        `
          SELECT
            nro_orden,
            MONTH(MIN(${otDateExpr})) AS mes,
            MAX(NULLIF(TRIM(placa), '')) AS placa,
            MAX(NULLIF(TRIM(marca), '')) AS marca,
            MAX(NULLIF(TRIM(modelo), '')) AS modelo,
            MAX(NULLIF(TRIM(local_nombre), '')) AS local_nombre,
            DATE_FORMAT(MIN(${otDateExpr}), '%Y-%m-%d') AS fecha_apertura,
            DATE_FORMAT(MAX(STR_TO_DATE(NULLIF(TRIM(fec_cierre), ''), '%Y-%m-%d')), '%Y-%m-%d') AS fecha_cierre,
            MAX(UPPER(TRIM(estado))) AS estado,
            MAX(NULLIF(TRIM(asesor), '')) AS asesor,
            MAX(NULLIF(TRIM(tecnico_asignado), '')) AS tecnico,
            MAX(NULLIF(TRIM(kilometraje_real), '')) AS kilometraje,
            GROUP_CONCAT(DISTINCT CASE WHEN ${isManoObraLinea} THEN NULLIF(TRIM(actividad), '') END
              ORDER BY TRIM(actividad) SEPARATOR ' · ') AS trabajos
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :yearStart AND ${otDateExpr} < DATE_ADD(:yearStart, INTERVAL 1 YEAR)
            AND ${isReprocesoOt}
            ${whereLocal}
          GROUP BY nro_orden
          ORDER BY fecha_apertura, nro_orden
        `,
        params,
      ),
      query(
        `
          SELECT UPPER(TRIM(estado)) AS estado, COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
          GROUP BY UPPER(TRIM(estado))
          ORDER BY unidades DESC
        `,
        params,
      ),
      query(
        `
          SELECT
            COALESCE(NULLIF(TRIM(grupo_servicio), ''), 'Sin clasificar') AS grupo_servicio,
            COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
          GROUP BY COALESCE(NULLIF(TRIM(grupo_servicio), ''), 'Sin clasificar')
          ORDER BY unidades DESC
        `,
        params,
      ),
      // Correctivo vs Mantenimiento Periodico (y demas tipo_ot): clasificacion
      // mas gruesa que grupo_servicio, para ver de un vistazo cuanto es
      // preventivo vs reactivo. Se excluye RECLAMOS AL CONCESIONARIO a
      // proposito: es contenido interno/sensible, no se le muestra al cliente.
      query(
        `
          SELECT
            COALESCE(NULLIF(TRIM(tipo_ot), ''), 'Sin clasificar') AS tipo_ot,
            COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            AND UPPER(TRIM(tipo_ot)) <> 'RECLAMOS AL CONCESIONARIO'
            ${whereLocal}
          GROUP BY COALESCE(NULLIF(TRIM(tipo_ot), ''), 'Sin clasificar')
          ORDER BY unidades DESC
        `,
        params,
      ),
      query(
        `
          SELECT
            COALESCE(NULLIF(TRIM(marca), ''), 'Sin marca') AS marca,
            COALESCE(NULLIF(TRIM(modelo), ''), 'Sin modelo') AS modelo,
            COUNT(DISTINCT NULLIF(TRIM(placa), '')) AS vehiculos,
            COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            ${whereLocal}
          GROUP BY
            COALESCE(NULLIF(TRIM(marca), ''), 'Sin marca'),
            COALESCE(NULLIF(TRIM(modelo), ''), 'Sin modelo')
          ORDER BY vehiculos DESC
          LIMIT 15
        `,
        params,
      ),
      // A proposito sin filtro de sede: sirve justo para ver el reparto entre sedes.
      query(
        `
          SELECT local_nombre, COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
          GROUP BY local_nombre
          ORDER BY unidades DESC
        `,
        params,
      ),
      // Top de mano de obra por cantidad registrada. "actividad" contiene el
      // nombre del servicio realizado en las lÃ­neas de mano de obra.
      query(
        `
          SELECT
            TRIM(actividad) AS servicio,
            SUM(COALESCE(CAST(NULLIF(TRIM(cantidad), '') AS DECIMAL(10,2)), 0)) AS cantidad,
            COUNT(*) AS veces
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            AND ${isManoObraLinea}
            AND NULLIF(TRIM(actividad), '') IS NOT NULL
            ${whereLocal}
          GROUP BY TRIM(actividad)
          ORDER BY cantidad DESC
          LIMIT 10
        `,
        params,
      ),
      // Mismo ranking de repuestos, pero solo de OT tipo Correctivo: al ser
      // menos comunes que las de mantenimiento periodico, verlas aparte (sin
      // que las tape el volumen de aceite/filtros de rutina) ayuda a detectar
      // que se les rompe mas seguido a estos clientes.
      query(
        `
          SELECT
            TRIM(actividad) AS repuesto,
            SUM(COALESCE(CAST(NULLIF(TRIM(cantidad), '') AS DECIMAL(10,2)), 0)) AS cantidad,
            COUNT(*) AS veces
          FROM orden_trabajo
          WHERE ${whereEmpresa}
            AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
            AND ${isRepuestoLinea}
            AND ${isCorrectivoOt}
            AND NULLIF(TRIM(actividad), '') IS NOT NULL
            ${whereLocal}
          GROUP BY TRIM(actividad)
          ORDER BY cantidad DESC
          LIMIT 10
        `,
        params,
      ),
      // Vehiculos por dia del mes filtrado, pero cada placa cuenta UNA SOLA
      // VEZ: el dia que aparece aqui es el de su PRIMER ingreso del mes, asi
      // la suma de todos los dias cuadra exacto con "Vehiculos unicos" del
      // resumen/evolucion mensual (misma logica que ya usa el reporte de
      // RentaEquipos). Si un vehiculo vuelve otro dia del mismo mes, ese dia
      // no se le vuelve a sumar aqui.
      query(
        `
          WITH primera_placa AS (
            SELECT
              NULLIF(TRIM(placa), '') AS placa,
              MIN(${otDateExpr}) AS primera_fecha
            FROM orden_trabajo
            WHERE ${whereEmpresa}
              AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
              AND NULLIF(TRIM(placa), '') IS NOT NULL
              ${whereLocal}
            GROUP BY NULLIF(TRIM(placa), '')
          )
          SELECT DAY(primera_fecha) AS dia, COUNT(*) AS placas
          FROM primera_placa
          GROUP BY DAY(primera_fecha)
        `,
        params,
      ),
    ]);

    // porVehiculo ya viene ordenado desc por vehiculos: el primero es "el
    // modelo que mas viene". Se pide aparte (no en el Promise.all de arriba)
    // porque depende de saber primero cual es ese modelo.
    const modeloTop = porVehiculo[0] || null;
    const serviciosModeloTop = modeloTop
      ? await query(
          `
            SELECT
              COALESCE(NULLIF(TRIM(grupo_servicio), ''), 'Sin clasificar') AS grupo_servicio,
              COUNT(DISTINCT nro_orden) AS unidades
            FROM orden_trabajo
            WHERE ${whereEmpresa}
              AND ${otDateExpr} >= :start AND ${otDateExpr} < DATE_ADD(:start, INTERVAL 1 MONTH)
              AND TRIM(marca) = :marcaTop
              AND TRIM(modelo) = :modeloTop
              ${whereLocal}
            GROUP BY COALESCE(NULLIF(TRIM(grupo_servicio), ''), 'Sin clasificar')
            ORDER BY unidades DESC
          `,
          { ...params, marcaTop: modeloTop.marca, modeloTop: modeloTop.modelo },
        )
      : [];

    // Para cada reproceso, la OT anterior (no reproceso) de la misma placa y
    // empresa: es el trabajo que probablemente se esta reprocesando. Se busca
    // en una sola consulta para todas las placas del año (no una por fila).
    const placasReproceso = [...new Set(reprocesosAnioRows.map((row) => row.placa).filter(Boolean))];
    const otPreviasRows = placasReproceso.length
      ? await query(
          `
            SELECT
              nro_orden,
              MAX(NULLIF(TRIM(placa), '')) AS placa,
              DATE_FORMAT(MIN(${otDateExpr}), '%Y-%m-%d') AS fecha_apertura,
              MAX(NULLIF(TRIM(tipo_ot), '')) AS tipo_ot,
              MAX(NULLIF(TRIM(asesor), '')) AS asesor,
              MAX(NULLIF(TRIM(tecnico_asignado), '')) AS tecnico
            FROM orden_trabajo
            WHERE ${whereEmpresa}
              AND TRIM(placa) IN (${placasReproceso.map((_, i) => `:placa${i}`).join(", ")})
              AND NOT (${isReprocesoOt})
              AND ${otDateExpr} >= DATE_SUB(:yearStart, INTERVAL 6 MONTH)
              AND ${otDateExpr} < DATE_ADD(:yearStart, INTERVAL 1 YEAR)
            GROUP BY nro_orden
          `,
          {
            ...params,
            ...Object.fromEntries(placasReproceso.map((placa, i) => [`placa${i}`, placa])),
          },
        )
      : [];
    const otPreviasPorPlaca = new Map();
    otPreviasRows.forEach((row) => {
      const lista = otPreviasPorPlaca.get(row.placa) || [];
      lista.push(row);
      otPreviasPorPlaca.set(row.placa, lista);
    });
    const reprocesosAnio = reprocesosAnioRows.map((row) => {
      // La mas reciente con fecha estrictamente anterior al reproceso (o del
      // mismo dia pero con numero de OT menor, por si se abrieron el mismo dia).
      const anterior = (otPreviasPorPlaca.get(row.placa) || [])
        .filter((ot) => ot.fecha_apertura < row.fecha_apertura
          || (ot.fecha_apertura === row.fecha_apertura && ot.nro_orden < row.nro_orden))
        .sort((a, b) => (a.fecha_apertura === b.fecha_apertura
          ? String(b.nro_orden).localeCompare(String(a.nro_orden))
          : b.fecha_apertura.localeCompare(a.fecha_apertura)))[0];
      const diasDesdeAnterior = anterior
        ? Math.round((new Date(row.fecha_apertura) - new Date(anterior.fecha_apertura)) / 86400000)
        : null;
      return {
        ...row,
        mes: Number(row.mes),
        ot_anterior: anterior
          ? {
              nro_orden: anterior.nro_orden,
              fecha_apertura: anterior.fecha_apertura,
              tipo_ot: anterior.tipo_ot,
              asesor: anterior.asesor,
              tecnico: anterior.tecnico,
              dias: diasDesdeAnterior,
            }
          : null,
      };
    });

    const evolucionPorMes = new Map(
      evolucionMensualRows.map((row) => [Number(row.mes), row]),
    );
    const evolucionAnteriorPorMes = new Map(
      evolucionMensualAnioAnteriorRows.map((row) => [Number(row.mes), row]),
    );
    const evolucionMensual = Array.from({ length: 12 }, (_, index) => {
      const fila = evolucionPorMes.get(index + 1);
      const filaAnterior = evolucionAnteriorPorMes.get(index + 1);
      return {
        mes: index + 1,
        unidades: Number(fila?.unidades || 0),
        reprocesos: Number(fila?.reprocesos || 0),
        unidadesAnioAnterior: Number(filaAnterior?.unidades || 0),
      };
    });

    // Mismo comparativo pero contando placas unicas (vehiculos distintos) por
    // mes, en vez de OT — grafico aparte porque mide algo distinto (cuantos
    // vehiculos vinieron, no cuantas veces se atendio algo).
    const evolucionPlacasPorMes = new Map(
      evolucionMensualPlacasRows.map((row) => [Number(row.mes), row]),
    );
    const evolucionPlacasAnteriorPorMes = new Map(
      evolucionMensualPlacasAnioAnteriorRows.map((row) => [Number(row.mes), row]),
    );
    const evolucionMensualPlacas = Array.from({ length: 12 }, (_, index) => {
      const fila = evolucionPlacasPorMes.get(index + 1);
      const filaAnterior = evolucionPlacasAnteriorPorMes.get(index + 1);
      return {
        mes: index + 1,
        placas: Number(fila?.placas || 0),
        placasAnioAnterior: Number(filaAnterior?.placas || 0),
      };
    });
    const tiempoPorTipoOt = tiempoPorTipoOtRows.map((row) => ({
      tipoOt: row.tipo_ot,
      promedioDias: row.promedio_dias === null ? null : Number(row.promedio_dias),
      otConCierre: Number(row.ot_con_cierre || 0),
    }));

    // Vehiculos por dia del mes filtrado: se rellenan TODOS los dias del mes
    // (no solo los que tuvieron ingresos) para que el grafico muestre huecos
    // reales en vez de saltarse dias sin dato.
    const [anioMes, mesMes] = month.split("-").map(Number);
    const diasDelMes = new Date(anioMes, mesMes, 0).getDate();
    const porDiaPorNumero = new Map(
      porDiaRows.map((row) => [Number(row.dia), Number(row.placas || 0)]),
    );
    const porDia = Array.from({ length: diasDelMes }, (_, index) => ({
      dia: index + 1,
      placas: porDiaPorNumero.get(index + 1) || 0,
    }));

    // Orden fijo de los cubos del histograma (la BD los devuelve sin orden util).
    const ordenRangos = ["0", "1", "2", "3", "4-7", "8+"];
    const distribucionPorRango = new Map(
      tiempoDistribucionRows.map((row) => [row.rango, Number(row.cantidad || 0)]),
    );
    const distribucion = ordenRangos.map((rango) => ({
      rango,
      cantidad: distribucionPorRango.get(rango) || 0,
    }));

    res.json({
      resumen: resumenRows[0] || {
        grupo_cliente: null,
        unidades_ot: 0,
        unidades_vehiculos: 0,
        reprocesos: 0,
      },
      evolucionMensual,
      evolucionMensualPlacas,
      anioActual: Number(yearStart.slice(0, 4)),
      anioAnterior: Number(yearStartAnterior.slice(0, 4)),
      tiempoTaller: {
        promedioDias: tiempoPromedioRows[0]?.promedio_dias ?? null,
        minDias: tiempoPromedioRows[0]?.min_dias ?? null,
        maxDias: tiempoPromedioRows[0]?.max_dias ?? null,
        otConCierre: Number(tiempoPromedioRows[0]?.ot_con_cierre || 0),
        otParaPromedio: Number(tiempoPromedioRows[0]?.ot_para_promedio || 0),
        distribucion,
        porTipoOt: tiempoPorTipoOt,
        detalle: tiempoDetalle,
        masRapidas: tiempoMasRapidas,
        masLentas: tiempoMasLentas,
      },
      reprocesosDetalle,
      reprocesosAnio,
      porEstado,
      porServicio,
      porTipoOt,
      porVehiculo,
      porSede,
      manoObraTop: manoObraTopRows,
      repuestosCorrectivos: repuestosCorrectivoRows,
      porDia,
      serviciosModeloTop,
    });
  } catch (error) {
    next(error);
  }
}

// CSI y NPS de una empresa (encuestas de satisfaccion): mes filtrado y los 6
// meses anteriores, con el mismo formato que la vista KPI.
export async function getEmpresaSatisfaccion(req, res, next) {
  try {
    const empresa = String(req.params.empresa || "").trim();
    const { month, local } = parseFilters(req);
    res.json(await satisfaccionDeCliente({ cliente: empresa, mes: month, sede: local }));
  } catch (error) {
    next(error);
  }
}

// MTTF de los repuestos de desgaste, solo con los vehiculos de esta empresa.
// Reusa el calculo de KPI Repuestos. Se incluyen todos sus vehiculos (no solo
// los de grupo flota) porque el filtro ya es la empresa. Vive bajo
// /dashboard/empresas para que el rol EMPRESAS tambien lo pueda ver.
export function getEmpresaMttf(req, res, next) {
  const query = {
    empresa: String(req.params.empresa || "").trim(),
    local: req.query.local,
    soloFlota: "false",
  };
  return getKpiRepuestos({ query }, res, next);
}
