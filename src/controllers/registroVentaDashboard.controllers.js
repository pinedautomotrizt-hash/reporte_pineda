import { query } from "../db.js";
import { localClause, parseFilters } from "../utils/expresiones.js";
import { METAS_ANUALES } from "../config/metas.js";



const saleDate =
  "STR_TO_DATE(NULLIF(TRIM(fec_documento), ''), '%Y-%m-%d')";
// Mismas expresiones que series.controllers.js/empresas.controllers.js para
// leer orden_trabajo (estado del flujo de OT: Aperturado/Cerrado/Facturado/
// Liquidado, y su valorizado), usadas solo por getAsesorPersonalDashboard.
const otDate =
  "STR_TO_DATE(NULLIF(TRIM(fec_apertura), ''), '%Y-%m-%d')";
const otPrice =
  "COALESCE(CAST(NULLIF(REPLACE(TRIM(precio_venta), ',', ''), '') AS DECIMAL(14,2)), 0)";
const amount = (column) =>
  `COALESCE(CAST(NULLIF(REPLACE(TRIM(${column}), ',', ''), '') AS DECIMAL(14,2)), 0)`;
const isCreditNote =
  "UPPER(TRIM(tipo_documento)) IN ('NC', 'NOTA DE CREDITO', 'NOTA DE CRÉDITO')";

// El avance contable se muestra sin IGV. Se suman los tres componentes de la
// base imponible porque una venta también puede ser exonerada o inafecta.
const netSaleAmount = `
  ${amount("valor_gravado")}
  + ${amount("valor_exonerado")}
  + ${amount("valor_inafecto")}
`;

// Algunas exportaciones ya traen las notas de crédito con signo negativo y
// otras pueden traerlas positivas. -ABS(...) garantiza que siempre descuenten
// exactamente una vez; los demás comprobantes conservan el valor exportado.
const accountingAmount = (expression) =>
  `CASE WHEN ${isCreditNote} THEN -ABS(${expression}) ELSE ${expression} END`;
// El archivo acumulado refleja el estado vigente del comprobante. Al excluir
// ANULADO, una anulación hecha días después también deja de sumar en la fecha
// original del documento cuando se vuelve a importar el reporte actualizado.
// Tanto las ventas como las notas de crédito solo afectan el avance cuando
// SUNAT las aprobó. Una NC RECHAZADA no se descuenta del reporte contable.
const validDocument = `
  COALESCE(UPPER(TRIM(estado)), '') <> 'ANULADO'
  AND UPPER(TRIM(estado_sunat)) = 'APROBADO'
`;
// MOSTRADOR corresponde a venta directa de repuestos. No forma parte del
// avance diario de los asesores ni del total principal de facturación.
// PAGOS VARIOS tampoco (a pedido del negocio): a diferencia de Mostrador no
// necesita su propia tarjeta informativa, simplemente no debe sumar.
const advisorSalesOnly =
  "COALESCE(UPPER(TRIM(clase_venta)), '') NOT IN ('MOSTRADOR', 'PAGOS VARIOS')";
const counterSalesOnly =
  "COALESCE(UPPER(TRIM(clase_venta)), '') = 'MOSTRADOR'";

/*
 * REGLAS DEL REPORTE DE FACTURACIÓN (conciliadas con el avance contable):
 * 1. Cada comprobante se cuenta una sola vez, aunque el archivo sea reimportado.
 * 2. El avance sin IGV usa gravado + exonerado + inafecto.
 * 3. Las notas de crédito APROBADAS restan una sola vez; las RECHAZADAS no
 *    afectan el avance.
 * 4. Los comprobantes anulados no suman; al reimportar el acumulado actualizado,
 *    también se corrige su fecha original aunque la anulación sea posterior.
 * 5. Clase Venta = MOSTRADOR se excluye del avance y total principal porque es
 *    venta directa de repuestos, no producción de los asesores de servicio.
 *    Clase Venta = PAGOS VARIOS tampoco suma (a pedido del negocio), sin
 *    tarjeta informativa propia como sí tiene Mostrador.
 *
 * Esta consulta base alimenta todos los bloques del dashboard, por lo que las
 * reglas se aplican igual al resumen, días, locales, asesores y comparativos.
 */
const dedupedDocuments = (period, salesScope = advisorSalesOnly) => `
  SELECT
    nro_documento,
    local_nombre,
    COALESCE(NULLIF(TRIM(tipo_documento), ''), 'Sin tipo') AS tipo_documento,
    COALESCE(NULLIF(TRIM(forma_pago), ''), 'Sin forma') AS forma_pago,
    COALESCE(NULLIF(TRIM(asesor_operacion), ''), 'Sin asesor') AS asesor,
    COALESCE(NULLIF(UPPER(TRIM(moneda)), ''), 'SIN MONEDA') AS moneda,
    MAX(NULLIF(TRIM(cliente_documento), '')) AS cliente_documento,
    MAX(NULLIF(TRIM(operacion_relacionada), '')) AS operacion_relacionada,
    MAX(${saleDate}) AS fecha_documento,
    MAX(${accountingAmount(netSaleAmount)}) AS sin_igv,
    MAX(${accountingAmount(amount("impuesto"))}) AS impuesto,
    MAX(${accountingAmount(amount("precio_venta"))}) AS con_igv,
    MAX(${accountingAmount(amount("moneda_usd"))}) AS moneda_usd
  FROM registro_venta
  WHERE ${period}
    AND ${salesScope}
  GROUP BY
    nro_documento,
    local_nombre,
    COALESCE(NULLIF(TRIM(tipo_documento), ''), 'Sin tipo'),
    COALESCE(NULLIF(TRIM(forma_pago), ''), 'Sin forma'),
    COALESCE(NULLIF(TRIM(asesor_operacion), ''), 'Sin asesor'),
    COALESCE(NULLIF(UPPER(TRIM(moneda)), ''), 'SIN MONEDA')
`;

/*
 * DISTRIBUCIÓN CONTABLE POR FACTURA Y OT Gerson ----------
 *
 * registro_venta continúa siendo la única fuente del importe oficial sin IGV.
 * detalle_factura_ot solamente aporta el peso de cada OT y su asesor. De esta
 * manera una factura con varias OT se reparte sin modificar el total contable.
 *
 * Si el comprobante es una nota de crédito, se busca el detalle de la factura
 * indicada en operacion_relacionada para descontar a las mismas áreas. Cuando
 * no existe detalle, se conserva asesor_operacion y el documento queda visible
 * como Sin asesor/Sin clasificar en vez de asignarlo arbitrariamente.
 */
const allocatedAdvisorDocuments = (period) => `
  WITH documentos AS (
    ${dedupedDocuments(period)}
  ),
  documentos_referencia AS (
    SELECT
      d.*,
      CASE
        WHEN UPPER(d.tipo_documento) IN ('NC', 'NOTA DE CREDITO', 'NOTA DE CRÉDITO')
          THEN COALESCE(
            (
              SELECT MIN(ref.nro_documento)
              FROM detalle_factura_ot ref
              WHERE ref.local_nombre = d.local_nombre
                AND (
                  ref.nro_documento = d.operacion_relacionada
                  OR ref.nro_ot = REPLACE(UPPER(d.operacion_relacionada), 'OT-', '')
                )
            ),
            d.nro_documento
          )
        ELSE d.nro_documento
      END AS detalle_documento
    FROM documentos d
  ),
  detalle_por_asesor AS (
    SELECT
      local_nombre,
      nro_documento,
      COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor,
      SUM(ABS(total_con_igv)) AS peso_asesor
    FROM detalle_factura_ot
    GROUP BY
      local_nombre,
      nro_documento,
      COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor')
  ),
  detalle_total AS (
    SELECT
      local_nombre,
      nro_documento,
      SUM(ABS(total_con_igv)) AS peso_total
    FROM detalle_factura_ot
    GROUP BY local_nombre, nro_documento
  )
  SELECT
    d.nro_documento,
    d.local_nombre,
    d.fecha_documento,
    d.moneda,
    COALESCE(da.asesor, d.asesor) AS asesor,
    d.sin_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN da.peso_asesor / dt.peso_total
        ELSE 1
      END AS sin_igv,
    d.con_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN da.peso_asesor / dt.peso_total
        ELSE 1
      END AS con_igv,
    -- Una factura repartida entre varios asesores (varias OT) genera varias
    -- filas para el mismo nro_documento. El monto sí se prorratea entre todas,
    -- pero el comprobante como tal es 1 solo: se marca 1 sola fila (la del
    -- asesor con mayor peso) para que COUNT(DISTINCT nro_documento) aguas
    -- abajo no lo cuente una vez por cada asesor y cuadre con el resumen.
    ROW_NUMBER() OVER (
      PARTITION BY d.local_nombre, d.nro_documento
      ORDER BY COALESCE(da.peso_asesor, 0) DESC, COALESCE(da.asesor, d.asesor)
    ) = 1 AS es_comprobante_principal
  FROM documentos_referencia d
  LEFT JOIN detalle_total dt
    ON dt.local_nombre = d.local_nombre
    AND dt.nro_documento = d.detalle_documento
  LEFT JOIN detalle_por_asesor da
    ON da.local_nombre = dt.local_nombre
    AND da.nro_documento = dt.nro_documento
`;

/*
 * Igual que allocatedAdvisorDocuments, pero en vez de pesar por asesor pesa
 * por si la linea de detalle tiene la OT abierta (fec_apertura) dentro del
 * mismo mes que se esta consultando. Sirve para separar, del total facturado
 * del mes, cuanto corresponde a trabajo que se abrio Y se facturo en el mismo
 * mes, de lo que es arrastre (OT abierta en un mes anterior y recien
 * facturada ahora). detalle_factura_ot ya trae fec_apertura por linea, no
 * hace falta cruzar con orden_trabajo.
 */
const sameMonthOpenedDocuments = (period) => `
  WITH documentos AS (
    ${dedupedDocuments(period)}
  ),
  documentos_referencia AS (
    SELECT
      d.*,
      CASE
        WHEN UPPER(d.tipo_documento) IN ('NC', 'NOTA DE CREDITO', 'NOTA DE CRÉDITO')
          THEN COALESCE(
            (
              SELECT MIN(ref.nro_documento)
              FROM detalle_factura_ot ref
              WHERE ref.local_nombre = d.local_nombre
                AND (
                  ref.nro_documento = d.operacion_relacionada
                  OR ref.nro_ot = REPLACE(UPPER(d.operacion_relacionada), 'OT-', '')
                )
            ),
            d.nro_documento
          )
        ELSE d.nro_documento
      END AS detalle_documento
    FROM documentos d
  ),
  detalle_por_apertura AS (
    SELECT
      local_nombre,
      nro_documento,
      CASE
        WHEN ${otDate} >= :start AND ${otDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
          THEN 1 ELSE 0
      END AS mismo_mes,
      SUM(ABS(total_con_igv)) AS peso
    FROM detalle_factura_ot
    GROUP BY
      local_nombre,
      nro_documento,
      CASE
        WHEN ${otDate} >= :start AND ${otDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
          THEN 1 ELSE 0
      END
  ),
  detalle_total AS (
    SELECT
      local_nombre,
      nro_documento,
      SUM(ABS(total_con_igv)) AS peso_total
    FROM detalle_factura_ot
    GROUP BY local_nombre, nro_documento
  )
  SELECT
    d.nro_documento,
    d.local_nombre,
    d.moneda,
    dap.mismo_mes,
    d.sin_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN dap.peso / dt.peso_total
        ELSE 0
      END AS sin_igv,
    d.con_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN dap.peso / dt.peso_total
        ELSE 0
      END AS con_igv
  FROM documentos_referencia d
  JOIN detalle_total dt
    ON dt.local_nombre = d.local_nombre
    AND dt.nro_documento = d.detalle_documento
  JOIN detalle_por_apertura dap
    ON dap.local_nombre = dt.local_nombre
    AND dap.nro_documento = dt.nro_documento
`;

const getRegistroVentaDashboard = async (req, res, next) => {
  try {
    const { month, start, local, meta } = parseFilters(req);
    const params = { start, local };
    const whereLocal = localClause(local);
    const period = `
      ${saleDate} >= :start
      AND ${saleDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
      AND ${validDocument}
      ${whereLocal}
    `;
    const prevPeriod = `
      ${saleDate} >= DATE_SUB(:start, INTERVAL 1 MONTH)
      AND ${saleDate} < :start
      AND ${validDocument}
      ${whereLocal}
    `;

    const [porMoneda, porDia, porLocal, porDocumento, porPago, porAsesor, porMonedaAnterior, mostrador, porLocalMismoMes, porEmisor, porEmisorDia] =
      await Promise.all([
        // Totales del mes por moneda: base para el resumen principal y la comparativa mensual.
        query(
          `
            SELECT
              moneda,
              SUM(sin_igv) AS sin_igv,
              SUM(impuesto) AS impuesto,
              SUM(con_igv) AS con_igv,
              SUM(moneda_usd) AS moneda_usd,
              COUNT(DISTINCT nro_documento) AS comprobantes,
              COUNT(DISTINCT cliente_documento) AS clientes,
              MAX(fecha_documento) AS fecha_corte
            FROM (${dedupedDocuments(period)}) documentos
            GROUP BY moneda
            ORDER BY moneda
          `,
          params,
        ),
        // Avance diario del mes (por fecha y moneda), para la curva de facturacion.
        query(
          `
            SELECT
              DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
              moneda,
              SUM(sin_igv) AS sin_igv,
              SUM(con_igv) AS con_igv
            FROM (${dedupedDocuments(period)}) documentos
            GROUP BY fecha_documento, moneda
            ORDER BY fecha_documento, moneda
          `,
          params,
        ),

        // Facturacion del mes por sede, con ticket promedio.
        query(
          `
            SELECT
              local_nombre AS nombre,
              moneda,
              COUNT(DISTINCT nro_documento) AS comprobantes,
              COUNT(DISTINCT cliente_documento) AS clientes,
              SUM(sin_igv) AS sin_igv,
              SUM(impuesto) AS impuesto,
              SUM(con_igv) AS con_igv,
              SUM(sin_igv) / NULLIF(COUNT(DISTINCT nro_documento), 0) AS ticket_promedio
            FROM (${dedupedDocuments(period)}) documentos
            GROUP BY local_nombre, moneda
            ORDER BY moneda, sin_igv DESC
          `,
          params,
        ),

        // Facturacion del mes por tipo de documento (factura, boleta, nota de credito).
        query(
          `
            SELECT
              tipo_documento AS nombre,
              moneda,
              COUNT(DISTINCT nro_documento) AS comprobantes,
              SUM(sin_igv) AS sin_igv
            FROM (${dedupedDocuments(period)}) documentos
            GROUP BY tipo_documento, moneda
            ORDER BY moneda, sin_igv DESC
          `,
          params,
        ),

        // Facturacion del mes por forma de pago.
        query(
          `
            SELECT
              forma_pago AS nombre,
              moneda,
              SUM(sin_igv) AS sin_igv
            FROM (${dedupedDocuments(period)}) documentos
            GROUP BY forma_pago, moneda
            ORDER BY moneda, sin_igv DESC
          `,
          params,
        ),
        // Facturacion del mes por asesor y sede, con el reparto de facturas/NC por OT ya aplicado.
        query(
          `
            SELECT
              asesor,
              local_nombre,
              moneda,
              SUM(sin_igv) AS sin_igv,
              SUM(con_igv) AS con_igv,
              COUNT(DISTINCT CASE WHEN es_comprobante_principal THEN nro_documento END) AS comprobantes
            FROM (${allocatedAdvisorDocuments(period)}) documentos
            GROUP BY asesor, local_nombre, moneda
            ORDER BY moneda, sin_igv DESC
          `,
          params,
        ),

        // Mismo total por moneda pero del mes anterior, para calcular la variacion porcentual.
        query(
          `
            SELECT
              moneda,
              SUM(sin_igv) AS sin_igv,
              SUM(con_igv) AS con_igv,
              COUNT(DISTINCT nro_documento) AS comprobantes
            FROM (${dedupedDocuments(prevPeriod)}) documentos
            GROUP BY moneda
          `,
          params,
        ),
        query(
          `
            /*
             * MOSTRADOR se consulta por separado: no participa en el avance,
             * meta ni ranking de asesores, pero se devuelve para mostrarlo en
             * una card informativa. sin_igv ya está expresado en soles incluso
             * cuando la moneda original del comprobante fue dólares.
             */
            SELECT
              COALESCE(SUM(sin_igv), 0) AS sin_igv,
              COALESCE(SUM(con_igv), 0) AS con_igv,
              COUNT(DISTINCT nro_documento) AS comprobantes
            FROM (${dedupedDocuments(period, counterSalesOnly)}) documentos
          `,
          params,
        ),
        // Del total facturado del mes, la parte que corresponde a OT abiertas
        // en ese mismo mes (no arrastre de meses anteriores), por sede.
        query(
          `
            SELECT
              local_nombre AS nombre,
              moneda,
              SUM(sin_igv) AS sin_igv,
              SUM(con_igv) AS con_igv
            FROM (${sameMonthOpenedDocuments(period)}) documentos
            WHERE mismo_mes = 1
            GROUP BY local_nombre, moneda
            ORDER BY moneda, sin_igv DESC
          `,
          params,
        ),
        // Quien registra/emite cada comprobante (columna "Asesor" del Registro
        // de Venta) — distinto de "Asesor Operación": aca suele salir la
        // persona encargada de facturar por sede, no quien atendio el vehiculo.
        // Consulta aparte (no dedupedDocuments) porque esa ya usa "asesor"
        // como alias de asesor_operacion, y aca se necesita la columna cruda.
        query(
          `
            SELECT
              local_nombre,
              COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor,
              COUNT(DISTINCT nro_documento) AS comprobantes
            FROM (
              SELECT
                nro_documento,
                local_nombre,
                COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor
              FROM registro_venta
              WHERE ${period}
                AND ${advisorSalesOnly}
              GROUP BY nro_documento, local_nombre, COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor')
            ) documentos
            GROUP BY local_nombre, asesor
            ORDER BY comprobantes DESC
          `,
          params,
        ),
        // Detalle diario de quien emite el comprobante, para hacerle seguimiento:
        // cuanto factura y cuantas OT distintas facturo cada dia.
        //
        // La OT se cuenta desde operacion_relacionada, que trae el numero con
        // prefijo ("OT-8200002517") mientras orden_trabajo lo guarda sin el. No
        // hace falta cruzar la tabla: basta contar los numeros distintos.
        query(
          `
            SELECT
              fecha_documento AS fecha,
              local_nombre,
              asesor,
              SUM(sin_igv) AS sin_igv,
              COUNT(DISTINCT nro_documento) AS comprobantes,
              COUNT(DISTINCT ot) AS ots
            FROM (
              SELECT
                nro_documento,
                local_nombre,
                COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor,
                MAX(${saleDate}) AS fecha_documento,
                MAX(${accountingAmount(netSaleAmount)}) AS sin_igv,
                NULLIF(REPLACE(TRIM(MAX(operacion_relacionada)), 'OT-', ''), '') AS ot
              FROM registro_venta
              WHERE ${period}
                AND ${advisorSalesOnly}
              GROUP BY nro_documento, local_nombre, COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor')
            ) documentos
            GROUP BY fecha_documento, local_nombre, asesor
            ORDER BY fecha_documento, local_nombre, asesor
          `,
          params,
        ),
      ]);

    const buildComparativo = (moneda) => {
      const actual = porMoneda.find((row) => row.moneda === moneda) || {};
      const anterior = porMonedaAnterior.find((row) => row.moneda === moneda) || {};
      const sinIgvActual = Number(actual.sin_igv || 0);
      const sinIgvAnterior = Number(anterior.sin_igv || 0);
      return {
        moneda,
        sinIgvActual,
        sinIgvAnterior,
        comprobantesActual: Number(actual.comprobantes || 0),
        comprobantesAnterior: Number(anterior.comprobantes || 0),
        variacionPct:
          sinIgvAnterior > 0
            ? ((sinIgvActual - sinIgvAnterior) / sinIgvAnterior) * 100
            : null,
      };
    };
    const comparativoMesAnterior = [buildComparativo("SOLES"), buildComparativo("DOLARES")];

    // Las columnas de importes del Registro de Venta ya vienen expresadas en
    // soles. Por ello el total principal suma también los documentos cuya
    // moneda original fue dólares, sin sumar directamente el campo Moneda US$.
    const facturadoSoles = porMoneda.reduce(
      (sum, row) => sum + Number(row.sin_igv || 0),
      0,
    );
    const facturadoSolesConIgv = porMoneda.reduce(
      (sum, row) => sum + Number(row.con_igv || 0),
      0,
    );
    const impuestoSoles = porMoneda.reduce(
      (sum, row) => sum + Number(row.impuesto || 0),
      0,
    );
    const comprobantesSoles = porMoneda.reduce(
      (sum, row) => sum + Number(row.comprobantes || 0),
      0,
    );
    const clientesSoles = porMoneda.reduce(
      (sum, row) => sum + Number(row.clientes || 0),
      0,
    );
    const fechaCorte = porMoneda.reduce(
      (latest, row) => (
        row.fecha_corte && new Date(row.fecha_corte).getTime() > new Date(latest).getTime()
          ? row.fecha_corte
          : latest
      ),
      start,
    );
    const day = Math.max(1, new Date(fechaCorte).getUTCDate());
    const daysInMonth = new Date(
      Number(month.slice(0, 4)),
      Number(month.slice(5, 7)),
      0,
    ).getDate();
    const proyeccionSoles = (facturadoSoles / day) * daysInMonth;
    // Suma de la misma manera que facturadoSoles: las columnas de importe ya
    // vienen expresadas en soles aunque el documento original sea en dolares.
    const facturadoMismoMesSoles = porLocalMismoMes.reduce(
      (sum, row) => sum + Number(row.sin_igv || 0),
      0,
    );

    res.json({
      resumen: {
        month,
        local: local || "Todos",
        meta,
        facturadoSoles,
        facturadoSolesConIgv,
        impuestoSoles,
        comprobantesSoles,
        clientesSoles,
        avanceMeta: meta > 0 ? (facturadoSoles / meta) * 100 : 0,
        proyeccionSoles,
        brecha: facturadoSoles - meta,
        faltante: Math.max(meta - facturadoSoles, 0),
        ticket: comprobantesSoles
          ? facturadoSoles / comprobantesSoles
          : 0,
        facturadoMismoMesSoles,
        fechaCorte,
        diasTranscurridos: day,
        diasMes: daysInMonth,
      },
      porMoneda,
      porDia,
      porLocal,
      porDocumento,
      porPago,
      porAsesor,
      porLocalMismoMes,
      porEmisor,
      porEmisorDia,
      mostrador: mostrador[0] || { sin_igv: 0, con_igv: 0, comprobantes: 0 },
      comparativoMesAnterior,
    });
  } catch (error) {
    next(error);
  }
};

const getRegistroVentaAsesores = async (req, res, next) => {
  try {
    const { start, local } = parseFilters(req);
    const params = { start, local };
    const whereLocal = localClause(local);
    const period = `
      ${saleDate} >= :start
      AND ${saleDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
      AND ${validDocument}
      ${whereLocal}
    `;
    // Mismo mes y sede, pero sin ninguna regla de estado: sirve para cuadrar
    // contra la suma directa del Excel "Registro de Venta por Local".
    const periodoSinEstado = `
      ${saleDate} >= :start
      AND ${saleDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
      ${whereLocal}
    `;
    const [rows, mostrador, sinEstado] = await Promise.all([
      // Facturacion diaria por asesor, sede y moneda: alimenta la tabla "Avance diario" del resumen mensual.
      query(`
        SELECT
          DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
          asesor,
          local_nombre,
          moneda,
          SUM(sin_igv) AS sin_igv,
          SUM(con_igv) AS con_igv,
          COUNT(DISTINCT CASE WHEN es_comprobante_principal THEN nro_documento END) AS comprobantes
        FROM (${allocatedAdvisorDocuments(period)}) documentos
        GROUP BY fecha_documento, asesor, local_nombre, moneda
        ORDER BY fecha_documento, asesor, moneda
      `,
      params,
      ),
      query(
        `
          /* Venta directa de repuestos: visible como dato informativo, pero
             excluida de las columnas y del total principal de asesores. */
          SELECT
            DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
            SUM(sin_igv) AS sin_igv,
            COUNT(DISTINCT nro_documento) AS comprobantes
          FROM (${dedupedDocuments(period, counterSalesOnly)}) documentos
          GROUP BY fecha_documento
          ORDER BY fecha_documento
        `,
        params,
      ),
      // Suma completa por sede, sin filtrar estado SUNAT, anulados, Mostrador
      // ni Pagos varios. Cada comprobante se cuenta una vez (por si se
      // reimportó) y las notas de crédito restan con el signo que trae el
      // export, igual que al sumar el Excel.
      query(
        `
          SELECT
            local_nombre,
            SUM(sin_igv) AS sin_igv,
            COUNT(DISTINCT nro_documento) AS comprobantes
          FROM (
            SELECT
              nro_documento,
              local_nombre,
              MAX(${netSaleAmount}) AS sin_igv
            FROM registro_venta
            WHERE ${periodoSinEstado}
            GROUP BY nro_documento, local_nombre
          ) documentos
          GROUP BY local_nombre
          ORDER BY local_nombre
        `,
        params,
      ),
    ]);

    res.json({
      rows,
      mostrador: {
        rows: mostrador,
        sin_igv: mostrador.reduce((sum, row) => sum + Number(row.sin_igv || 0), 0),
        comprobantes: mostrador.reduce((sum, row) => sum + Number(row.comprobantes || 0), 0),
      },
      sinEstado: {
        porLocal: sinEstado,
        sin_igv: sinEstado.reduce((sum, row) => sum + Number(row.sin_igv || 0), 0),
        comprobantes: sinEstado.reduce((sum, row) => sum + Number(row.comprobantes || 0), 0),
      },
    });
  } catch (error) {
    next(error);
  }
};

/*
 * Igual que allocatedAdvisorDocuments, pero ademas pesa el prorrateo por
 * tipo_ot (Mantenimiento, Correctivo, etc., tal cual viene en cada linea de
 * detalle_factura_ot) en vez de solo por asesor. Se usa exclusivamente para
 * la composicion del trabajo facturado del modulo Asesor personal: un
 * documento sin lineas de detalle no aporta aqui (JOIN, no LEFT JOIN), asi
 * que la suma no tiene por que cuadrar centavo a centavo con el total general
 * (mismo criterio ya aceptado en el modulo Empresas para porTipoOt/porServicio).
 */
const allocatedAdvisorTipoOtDocuments = (period) => `
  WITH documentos AS (
    ${dedupedDocuments(period)}
  ),
  documentos_referencia AS (
    SELECT
      d.*,
      CASE
        WHEN UPPER(d.tipo_documento) IN ('NC', 'NOTA DE CREDITO', 'NOTA DE CRÉDITO')
          THEN COALESCE(
            (
              SELECT MIN(ref.nro_documento)
              FROM detalle_factura_ot ref
              WHERE ref.local_nombre = d.local_nombre
                AND (
                  ref.nro_documento = d.operacion_relacionada
                  OR ref.nro_ot = REPLACE(UPPER(d.operacion_relacionada), 'OT-', '')
                )
            ),
            d.nro_documento
          )
        ELSE d.nro_documento
      END AS detalle_documento
    FROM documentos d
  ),
  detalle_por_asesor_tipo AS (
    SELECT
      local_nombre,
      nro_documento,
      COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor,
      COALESCE(NULLIF(TRIM(tipo_ot), ''), 'Sin clasificar') AS tipo_ot,
      SUM(ABS(total_con_igv)) AS peso_asesor_tipo
    FROM detalle_factura_ot
    GROUP BY
      local_nombre,
      nro_documento,
      COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor'),
      COALESCE(NULLIF(TRIM(tipo_ot), ''), 'Sin clasificar')
  ),
  detalle_total AS (
    SELECT
      local_nombre,
      nro_documento,
      SUM(ABS(total_con_igv)) AS peso_total
    FROM detalle_factura_ot
    GROUP BY local_nombre, nro_documento
  )
  SELECT
    d.nro_documento,
    d.local_nombre,
    d.moneda,
    dat.asesor,
    dat.tipo_ot,
    d.sin_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN dat.peso_asesor_tipo / dt.peso_total
        ELSE 0
      END AS sin_igv,
    d.con_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN dat.peso_asesor_tipo / dt.peso_total
        ELSE 0
      END AS con_igv
  FROM documentos_referencia d
  JOIN detalle_total dt
    ON dt.local_nombre = d.local_nombre
    AND dt.nro_documento = d.detalle_documento
  JOIN detalle_por_asesor_tipo dat
    ON dat.local_nombre = dt.local_nombre
    AND dat.nro_documento = dt.nro_documento
`;

/*
 * Igual que allocatedAdvisorDocuments, pero ademas pesa por si la linea de
 * detalle tiene la OT abierta (fec_apertura) dentro del mismo mes que se
 * esta consultando (mismo criterio que sameMonthOpenedDocuments, aplicado a
 * nivel general). Se usa solo en el modulo Asesor personal, para separar de
 * su propio total facturado del mes cuanto es trabajo abierto ese mismo mes
 * vs arrastre de meses anteriores.
 */
const allocatedAdvisorSameMonthDocuments = (period) => `
  WITH documentos AS (
    ${dedupedDocuments(period)}
  ),
  documentos_referencia AS (
    SELECT
      d.*,
      CASE
        WHEN UPPER(d.tipo_documento) IN ('NC', 'NOTA DE CREDITO', 'NOTA DE CRÉDITO')
          THEN COALESCE(
            (
              SELECT MIN(ref.nro_documento)
              FROM detalle_factura_ot ref
              WHERE ref.local_nombre = d.local_nombre
                AND (
                  ref.nro_documento = d.operacion_relacionada
                  OR ref.nro_ot = REPLACE(UPPER(d.operacion_relacionada), 'OT-', '')
                )
            ),
            d.nro_documento
          )
        ELSE d.nro_documento
      END AS detalle_documento
    FROM documentos d
  ),
  detalle_por_asesor_mismo_mes AS (
    SELECT
      local_nombre,
      nro_documento,
      COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor') AS asesor,
      CASE
        WHEN ${otDate} >= :start AND ${otDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
          THEN 1 ELSE 0
      END AS mismo_mes,
      SUM(ABS(total_con_igv)) AS peso
    FROM detalle_factura_ot
    GROUP BY
      local_nombre,
      nro_documento,
      COALESCE(NULLIF(TRIM(asesor), ''), 'Sin asesor'),
      CASE
        WHEN ${otDate} >= :start AND ${otDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
          THEN 1 ELSE 0
      END
  ),
  detalle_total AS (
    SELECT
      local_nombre,
      nro_documento,
      SUM(ABS(total_con_igv)) AS peso_total
    FROM detalle_factura_ot
    GROUP BY local_nombre, nro_documento
  )
  SELECT
    d.nro_documento,
    d.local_nombre,
    d.fecha_documento,
    d.moneda,
    dam.asesor,
    dam.mismo_mes,
    d.sin_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN dam.peso / dt.peso_total
        ELSE 0
      END AS sin_igv,
    d.con_igv *
      CASE
        WHEN COALESCE(dt.peso_total, 0) > 0
          THEN dam.peso / dt.peso_total
        ELSE 0
      END AS con_igv
  FROM documentos_referencia d
  JOIN detalle_total dt
    ON dt.local_nombre = d.local_nombre
    AND dt.nro_documento = d.detalle_documento
  JOIN detalle_por_asesor_mismo_mes dam
    ON dam.local_nombre = dt.local_nombre
    AND dam.nro_documento = dt.nro_documento
`;

// Modulo "Asesor" (rol ASESOR_INDIVIDUAL): cada asesora ve unicamente su
// propio avance de facturacion, filtrado por su nombre exacto (req.user.asesorNombre,
// cargado desde usuario.us_asesor_nombre al iniciar sesion). Reutiliza las
// mismas reglas contables/prorrateo que el resto del dashboard de facturacion.
const getAsesorPersonalDashboard = async (req, res, next) => {
  try {
    const asesorNombre = req.user?.asesorNombre;
    if (!asesorNombre) {
      return res.status(400).json({ message: "Tu usuario no tiene un asesor asignado." });
    }

    const { month, start, local } = parseFilters(req);
    const params = { start, local, asesorNombre };
    const whereLocal = localClause(local);
    const period = `
      ${saleDate} >= :start
      AND ${saleDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
      AND ${validDocument}
      ${whereLocal}
    `;
    const prevPeriod = `
      ${saleDate} >= DATE_SUB(:start, INTERVAL 1 MONTH)
      AND ${saleDate} < :start
      AND ${validDocument}
      ${whereLocal}
    `;
    // OT del mes (por fecha de apertura, igual criterio que "OT del Mes" en
    // Operativo/Empresas), no por fecha de venta: esto mira el flujo de
    // trabajo (aperturado -> cerrado -> facturado -> liquidado), no la
    // facturacion oficial, por eso va aparte del resto de las consultas.
    const otPeriod = `
      ${otDate} >= :start
      AND ${otDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
      AND UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
      ${whereLocal}
    `;
    const otPrevPeriod = `
      ${otDate} >= DATE_SUB(:start, INTERVAL 1 MONTH)
      AND ${otDate} < :start
      AND UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
      ${whereLocal}
    `;

    const [porMoneda, porMonedaAnterior, porDia, porTipoOt, porEstadoOt, cerradasMesAnterior, sedePrincipalRows, porDiaMismoMes] = await Promise.all([
      query(
        `
          SELECT
            moneda,
            SUM(sin_igv) AS sin_igv,
            SUM(con_igv) AS con_igv,
            COUNT(DISTINCT CASE WHEN es_comprobante_principal THEN nro_documento END) AS comprobantes,
            MAX(fecha_documento) AS fecha_corte
          FROM (${allocatedAdvisorDocuments(period)}) documentos
          WHERE UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
          GROUP BY moneda
          ORDER BY moneda
        `,
        params,
      ),
      query(
        `
          SELECT
            moneda,
            SUM(sin_igv) AS sin_igv
          FROM (${allocatedAdvisorDocuments(prevPeriod)}) documentos
          WHERE UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
          GROUP BY moneda
        `,
        params,
      ),
      query(
        `
          SELECT
            DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
            moneda,
            SUM(sin_igv) AS sin_igv,
            SUM(con_igv) AS con_igv,
            COUNT(DISTINCT CASE WHEN es_comprobante_principal THEN nro_documento END) AS comprobantes
          FROM (${allocatedAdvisorDocuments(period)}) documentos
          WHERE UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
          GROUP BY fecha_documento, moneda
          ORDER BY fecha_documento, moneda
        `,
        params,
      ),
      query(
        `
          SELECT
            tipo_ot,
            moneda,
            SUM(sin_igv) AS sin_igv,
            SUM(con_igv) AS con_igv
          FROM (${allocatedAdvisorTipoOtDocuments(period)}) documentos
          WHERE UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
          GROUP BY tipo_ot, moneda
          ORDER BY sin_igv DESC
        `,
        params,
      ),
      // Estado del flujo de OT (Aperturado, Cerrado, Facturado, Liquidado si
      // existe), con su valorizado (precio_venta de la OT, no el monto oficial
      // de facturacion) para poder mostrar cuanto hay en OT cerradas.
      query(
        `
          SELECT
            COALESCE(NULLIF(TRIM(estado), ''), 'Sin estado') AS estado,
            COUNT(DISTINCT nro_orden) AS ots,
            SUM(${otPrice}) AS venta
          FROM orden_trabajo
          WHERE ${otPeriod}
          GROUP BY COALESCE(NULLIF(TRIM(estado), ''), 'Sin estado')
          ORDER BY FIELD(estado, 'FACTURADO', 'CERRADO', 'APERTURADO', 'LIQUIDADO', 'FACTURADO INT'), ots DESC
        `,
        params,
      ),
      // Mismo valorizado de OT cerradas, pero del mes anterior: solo el total,
      // para poder comparar el "pendiente de facturar" mes contra mes.
      query(
        `
          SELECT COALESCE(SUM(${otPrice}), 0) AS venta
          FROM orden_trabajo
          WHERE UPPER(TRIM(estado)) = 'CERRADO'
            AND ${otPrevPeriod}
        `,
        params,
      ),
      // Sede donde mas trabaja este asesor (sin filtrar por el "local"
      // seleccionado): sirve para precargar el selector de sede la primera
      // vez que entra, en vez de arrancar siempre en "Todos". Funciona igual
      // para futuras asesoras de Callao sin tocar codigo, porque se calcula
      // de la data real en vez de estar fijo a Trujillo.
      query(
        `
          SELECT local_nombre, COUNT(DISTINCT nro_orden) AS n
          FROM orden_trabajo
          WHERE UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
          GROUP BY local_nombre
          ORDER BY n DESC
          LIMIT 1
        `,
        params,
      ),
      // Avance diario, pero solo de la parte del total que corresponde a OT
      // abiertas dentro de este mismo mes (excluye arrastre de meses
      // anteriores). Alimenta la tarjeta y el grafico de "Facturado del mes,
      // sin arrastre".
      query(
        `
          SELECT
            DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
            moneda,
            SUM(sin_igv) AS sin_igv,
            SUM(con_igv) AS con_igv
          FROM (${allocatedAdvisorSameMonthDocuments(period)}) documentos
          WHERE UPPER(TRIM(asesor)) = UPPER(:asesorNombre)
            AND mismo_mes = 1
          GROUP BY fecha_documento, moneda
          ORDER BY fecha_documento, moneda
        `,
        params,
      ),
    ]);

    const facturadoSoles = porMoneda.reduce((sum, row) => sum + Number(row.sin_igv || 0), 0);
    const facturadoSolesConIgv = porMoneda.reduce((sum, row) => sum + Number(row.con_igv || 0), 0);
    const comprobantesSoles = porMoneda.reduce((sum, row) => sum + Number(row.comprobantes || 0), 0);
    const sinIgvMesAnterior = porMonedaAnterior.reduce((sum, row) => sum + Number(row.sin_igv || 0), 0);
    const fechaCorte = porMoneda.reduce(
      (latest, row) => (
        row.fecha_corte && new Date(row.fecha_corte).getTime() > new Date(latest).getTime()
          ? row.fecha_corte
          : latest
      ),
      start,
    );
    const day = Math.max(1, new Date(fechaCorte).getUTCDate());
    const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
    const proyeccionSoles = (facturadoSoles / day) * daysInMonth;
    const variacionPct = sinIgvMesAnterior > 0 ? ((facturadoSoles - sinIgvMesAnterior) / sinIgvMesAnterior) * 100 : null;
    const montoOtCerradas = Number(
      porEstadoOt.find((row) => row.estado === "CERRADO")?.venta || 0,
    );
    const montoOtCerradasMesAnterior = Number(cerradasMesAnterior[0]?.venta || 0);
    const variacionOtCerradasPct = montoOtCerradasMesAnterior > 0
      ? ((montoOtCerradas - montoOtCerradasMesAnterior) / montoOtCerradasMesAnterior) * 100
      : null;
    const sedePrincipal = sedePrincipalRows[0]?.local_nombre || null;
    // Del total facturado del mes, la parte que corresponde a OT abiertas ese
    // mismo mes (no arrastre de meses anteriores recien facturado ahora).
    const facturadoMismoMesSoles = porDiaMismoMes.reduce((sum, row) => sum + Number(row.sin_igv || 0), 0);
    const mismoMesPct = facturadoSoles ? (facturadoMismoMesSoles / facturadoSoles) * 100 : 0;

    res.json({
      asesor: asesorNombre,
      sedePrincipal,
      resumen: {
        month,
        local: local || "Todos",
        facturadoSoles,
        facturadoSolesConIgv,
        comprobantesSoles,
        ticket: comprobantesSoles ? facturadoSoles / comprobantesSoles : 0,
        sinIgvMesAnterior,
        variacionPct,
        proyeccionSoles,
        montoOtCerradas,
        montoOtCerradasMesAnterior,
        variacionOtCerradasPct,
        facturadoMismoMesSoles,
        mismoMesPct,
        fechaCorte,
        diasTranscurridos: day,
        diasMes: daysInMonth,
      },
      porMoneda,
      porDia,
      porDiaMismoMes,
      porTipoOt,
      porEstadoOt,
    });
  } catch (error) {
    next(error);
  }
};

const getRegistroVentaResumenMensual = async (req, res, next) => {
  try {
    const { start, local } = parseFilters(req);
    const params = { start, local };
    const whereLocal = localClause(local);
    const period = `
      ${saleDate} >= :start
      AND ${saleDate} < DATE_ADD(:start, INTERVAL 1 MONTH)
      AND ${validDocument}
      ${whereLocal}
    `;

    /* La tabla asesor resuelve sede, área y vigencia sin nombres fijos. */
    const area = `
      COALESCE(
        (
          SELECT configuracion.as_area_codigo
          FROM asesor configuracion
          WHERE UPPER(TRIM(configuracion.as_nombre_origen)) = UPPER(TRIM(asesor))
            AND UPPER(TRIM(configuracion.as_local_nombre)) = UPPER(TRIM(local_nombre))
            AND configuracion.as_fecha_inicio <= fecha_documento
            AND (configuracion.as_fecha_fin IS NULL OR configuracion.as_fecha_fin >= fecha_documento)
          ORDER BY configuracion.as_fecha_inicio DESC
          LIMIT 1
        ),
        'SIN CLASIFICAR'
      )
    `;

    const [rows, mostrador] = await Promise.all([
      // Facturacion diaria agrupada por area comercial (resuelta via la tabla asesor), para el resumen mensual por sede.
      query(
        `
          SELECT
            DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
            ${area} AS area,
            MAX(local_nombre) AS local_nombre,
            SUM(sin_igv) AS sin_igv,
            COUNT(DISTINCT CASE WHEN es_comprobante_principal THEN nro_documento END) AS comprobantes
          FROM (${allocatedAdvisorDocuments(period)}) documentos
          GROUP BY fecha_documento, ${area}
          ORDER BY fecha_documento, area
        `,
        params,
      ),
      // Venta diaria de Mostrador (repuestos), aparte porque no participa del resumen por area.
      query(
        `
          SELECT
            DATE_FORMAT(fecha_documento, '%Y-%m-%d') AS fecha,
            SUM(sin_igv) AS sin_igv,
            COUNT(DISTINCT nro_documento) AS comprobantes
          FROM (${dedupedDocuments(period, counterSalesOnly)}) documentos
          GROUP BY fecha_documento
          ORDER BY fecha_documento
        `,
        params,
      ),
    ]);

    res.json({
      rows,
      mostrador: {
        rows: mostrador,
        sin_igv: mostrador.reduce((sum, row) => sum + Number(row.sin_igv || 0), 0),
        comprobantes: mostrador.reduce((sum, row) => sum + Number(row.comprobantes || 0), 0),
      },
    });
  } catch (error) {
    next(error);
  }
};

// Facturación real 2025 en adelante por sede/año/mes, para el panel de
// Proyección anual del módulo Facturación (Meta/Alcance/Variación por mes).
// Usa la misma query que ya alimenta la tarjeta "Meta mensual" del dashboard
// (dedupedDocuments con advisorSalesOnly) para que ambos números coincidan.
const getProyeccionAnual = async (req, res, next) => {
  try {
    const period = `
      ${saleDate} >= :desde
      AND ${validDocument}
    `;
    const [rows, unidades, reprocesos] = await Promise.all([
      query(
        `
        SELECT
          local_nombre,
          YEAR(fecha_documento) AS anio,
          MONTH(fecha_documento) AS mes,
          SUM(sin_igv) AS facturado
        FROM (${dedupedDocuments(period)}) documentos
        GROUP BY local_nombre, YEAR(fecha_documento), MONTH(fecha_documento)
        ORDER BY local_nombre, anio, mes
      `,
      { desde: "2025-01-01" },
      ),
      // Una unidad atendida representa un vehiculo diferente (placa unica)
      // que tuvo al menos una OT abierta en el mes. La agrupacion por sede y
      // mes permite comparar la capacidad operativa sin duplicar reingresos
      // de la misma placa dentro del periodo.
      query(
        `
          SELECT
            local_nombre,
            YEAR(${otDate}) AS anio,
            MONTH(${otDate}) AS mes,
            COUNT(DISTINCT nro_orden) AS unidades
          FROM orden_trabajo
          WHERE ${otDate} >= :desde
            AND NULLIF(TRIM(placa), '') IS NOT NULL
          GROUP BY local_nombre, YEAR(${otDate}), MONTH(${otDate})
          ORDER BY local_nombre, anio, mes
        `,
        { desde: "2025-01-01" },
      ),
      // Monto de reprocesos por sede y año de apertura de la OT, para ver qué
      // porcentaje de la facturación de cada año representan. Mismo criterio
      // y estados que la hoja "Pendientes reprocesos" del Excel; los
      // liquidados se cierran en S/ 0 (se absorben internamente).
      query(
        `
          SELECT
            local_nombre,
            YEAR(${otDate}) AS anio,
            COUNT(DISTINCT nro_orden) AS ots,
            SUM(${amount("valor_venta")}) AS monto
          FROM orden_trabajo
          WHERE (UPPER(TRIM(grupo_servicio)) LIKE '%REPROCESO%' OR UPPER(TRIM(tipo_ot)) LIKE '%REPROCESO%')
            AND UPPER(TRIM(estado)) IN ('APERTURADO', 'CERRADO', 'LIQUIDADO', 'FACTURADO', 'FACTURADO INT')
            AND ${otDate} >= :desde
          GROUP BY local_nombre, YEAR(${otDate})
          ORDER BY local_nombre, anio
        `,
        { desde: "2025-01-01" },
      ),
    ]);
    // Hasta que dia de cada sede hay datos cargados. La proyeccion del mes en
    // curso divide por los dias REALMENTE cubiertos, no por los del calendario:
    // la importacion es manual y casi siempre va uno o dos dias atras, asi que
    // usar la fecha de hoy reparte lo facturado entre dias que todavia no se
    // cargaron y hunde la proyeccion.
    const cobertura = await query(
      `
        SELECT local_nombre,
               MAX(${otDate}) AS ultima_fecha
          FROM orden_trabajo
         WHERE ${otDate} IS NOT NULL
         GROUP BY local_nombre
      `,
    );

    // Facturacion por dia del mes en curso, de este año y del anterior: la
    // variacion del mes que aun no cierra se compara contra los MISMOS dias del
    // año pasado (1 al ultimo dia cargado), no contra el mes anterior completo.
    const hoy = new Date();
    const inicioMes = (anio) => `${anio}-${String(hoy.getMonth() + 1).padStart(2, "0")}-01`;
    const finMes = (anio) => {
      const siguiente = new Date(anio, hoy.getMonth() + 1, 1);
      return `${siguiente.getFullYear()}-${String(siguiente.getMonth() + 1).padStart(2, "0")}-01`;
    };
    const mesEnCurso = await query(
      `
        SELECT local_nombre,
               YEAR(fecha_documento) AS anio,
               DAY(fecha_documento) AS dia,
               SUM(sin_igv) AS facturado
          FROM (${dedupedDocuments(`
            ((${saleDate} >= :iniActual AND ${saleDate} < :finActual)
              OR (${saleDate} >= :iniAnterior AND ${saleDate} < :finAnterior))
            AND ${validDocument}
          `)}) documentos
         GROUP BY local_nombre, YEAR(fecha_documento), DAY(fecha_documento)
         ORDER BY local_nombre, anio, dia
      `,
      {
        iniActual: inicioMes(hoy.getFullYear()),
        finActual: finMes(hoy.getFullYear()),
        iniAnterior: inicioMes(hoy.getFullYear() - 1),
        finAnterior: finMes(hoy.getFullYear() - 1),
      },
    );

    res.json({ filas: rows, unidades, reprocesos, cobertura, mesEnCurso, metas: METAS_ANUALES });
  } catch (error) {
    next(error);
  }
};

export {
  dedupedDocuments,
  otDate,
  saleDate,
  validDocument,
  getRegistroVentaDashboard,
  getRegistroVentaAsesores,
  getRegistroVentaResumenMensual,
  getAsesorPersonalDashboard,
  getProyeccionAnual,
};
