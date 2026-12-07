import { query } from "../db.js";
import { METAS_ANUALES } from "../config/metas.js";
import { dedupedDocuments, otDate, saleDate, validDocument } from "./registroVentaDashboard.controllers.js";

// Proyeccion por volumen, sede por sede. Enero:
//   unidades atendidas promedio x OT por unidad x ticket por OT
// Los tres promedios salen de los meses normales y cerrados del año base: se
// dejan fuera los atipicos (julio y agosto, bajos). La
// tendencia de lo facturado contra el año anterior da el crecimiento mensual.
// Unidades y OT por fecha de apertura; lo facturado, por fecha
// de factura y con las mismas reglas que el resto de Facturacion.
const ANIO_BASE = 2026;
const ANIO_PROYECCION = 2027;
const MESES_EXCLUIDOS = [7, 8];
// Trujillo abrio en 2025: antes de setiembre no tiene volumen comparable.
const TENDENCIA_DESDE = { "Pineda Trujillo": 9 };

// Columna comparativa con el metodo de "Proyeccion anual por sede": OT abiertas
// promedio de los 3 ultimos meses cerrados x su ticket, pero con el 3.7% cada
// mes de enero en adelante, acumulado mes a mes.
const MESES_VENTANA = 3;
const CRECIMIENTO_MENSUAL = 0.037;

const num = (v) => Number(v || 0);
const normalizar = (columna) => `NULLIF(UPPER(REPLACE(REPLACE(TRIM(${columna}), '-', ''), ' ', '')), '')`;

export default async function getProyeccionVolumen(_req, res, next) {
  try {
    const hoy = new Date();
    const mesesCerrados = hoy.getFullYear() > ANIO_BASE
      ? 12
      : Math.max(0, hoy.getFullYear() === ANIO_BASE ? hoy.getMonth() : 0);
    const params = { desde: `${ANIO_BASE - 1}-01-01`, hasta: `${ANIO_BASE + 1}-01-01` };
    const documentos = dedupedDocuments(`
      ${saleDate} >= :desde AND ${saleDate} < :hasta AND ${validDocument}
    `);

    const [facturado, volumen] = await Promise.all([
      query(
        `SELECT local_nombre AS sede, YEAR(fecha_documento) AS anio, MONTH(fecha_documento) AS mes, SUM(sin_igv) AS venta
         FROM (${documentos}) d GROUP BY 1, 2, 3`,
        params,
      ),
      // Unidades atendidas (placas distintas) y OT abiertas en el mes: las mismas
      // OT que muestra "Proyeccion anual por sede".
      query(
        `SELECT local_nombre AS sede, YEAR(${otDate}) AS anio, MONTH(${otDate}) AS mes,
                COUNT(DISTINCT nro_orden) AS ots, COUNT(DISTINCT ${normalizar("placa")}) AS unidades
         FROM orden_trabajo
         WHERE ${otDate} >= :desde AND ${otDate} < :hasta
           AND NULLIF(TRIM(placa), '') IS NOT NULL
         GROUP BY 1, 2, 3`,
        params,
      ),
    ]);

    const buscar = (filas, sede, anio, mes) =>
      filas.find((f) => f.sede === sede && num(f.anio) === anio && num(f.mes) === mes) || {};
    const datosMes = (sede, anio, mes) => ({
      unidades: num(buscar(volumen, sede, anio, mes).unidades),
      ots: num(buscar(volumen, sede, anio, mes).ots),
      venta: num(buscar(facturado, sede, anio, mes).venta),
    });
    const sumar = (filas) => filas.reduce(
      (t, f) => ({ unidades: t.unidades + f.unidades, ots: t.ots + f.ots, venta: t.venta + f.venta }),
      { unidades: 0, ots: 0, venta: 0 },
    );
    const dividir = (a, b) => (b ? a / b : 0);
    const mesesBase = Array.from({ length: mesesCerrados }, (_, i) => i + 1)
      .filter((mes) => !MESES_EXCLUIDOS.includes(mes));

    const sedes = Object.keys(METAS_ANUALES).map((sede) => {
      const base = sumar(mesesBase.map((mes) => datosMes(sede, ANIO_BASE, mes)));
      const unidadesPromedio = dividir(base.unidades, mesesBase.length);
      const otPorUnidad = dividir(base.ots, base.unidades);
      const ticket = dividir(base.venta, base.ots);
      const proyeccionEnero = unidadesPromedio * otPorUnidad * ticket;

      const mesesTendencia = mesesBase.filter((mes) => mes >= (TENDENCIA_DESDE[sede] || 1));
      const antes = sumar(mesesTendencia.map((mes) => datosMes(sede, ANIO_BASE - 1, mes)));
      const ahora = sumar(mesesTendencia.map((mes) => datosMes(sede, ANIO_BASE, mes)));
      const cambio = (a, b) => (a ? b / a - 1 : null);
      const tendencia = {
        meses: mesesTendencia,
        facturadoAntes: antes.venta,
        facturadoAhora: ahora.venta,
        unidades: cambio(antes.unidades, ahora.unidades),
        ticket: cambio(dividir(antes.venta, antes.ots), dividir(ahora.venta, ahora.ots)),
        facturado: cambio(antes.venta, ahora.venta),
      };

      // El crecimiento anual de lo facturado se reparte en 12 meses (compuesto):
      // enero es el promedio y cada mes crece sobre el anterior.
      const crecimientoMensual = (1 + (tendencia.facturado ?? 0)) ** (1 / 12) - 1;

      const meses = Array.from({ length: 12 }, (_, i) => {
        const mes = i + 1;
        const cerrado = mes <= mesesCerrados;
        const real = datosMes(sede, ANIO_BASE, mes);
        return {
          mes,
          cerrado,
          enBase: mesesBase.includes(mes),
          unidades: cerrado ? real.unidades : null,
          ots: cerrado ? real.ots : null,
          facturado: cerrado ? real.venta : null,
          proyeccion: proyeccionEnero * (1 + crecimientoMensual) ** i,
        };
      });

      const ventana = Array.from({ length: mesesCerrados }, (_, i) => i + 1).slice(-MESES_VENTANA)
        .map((mes) => ({
          mes,
          ...datosMes(sede, ANIO_BASE, mes),
        }));
      const otsVentana = ventana.reduce((s, m) => s + m.ots, 0);
      const ventaVentana = ventana.reduce((s, m) => s + m.venta, 0);
      const otsPromedio = Math.round(dividir(otsVentana, ventana.length));
      const ticketVentana = dividir(ventaVentana, otsVentana);
      // Arranca en el primer mes sin cerrar del año base y sigue hasta diciembre
      // del año proyectado (13 meses si solo falta cerrar diciembre). Los meses
      // del año base quedan en la base; el aumento empieza en enero (enero x1.037,
      // febrero x1.037^2...).
      const serie = Array.from({ length: 24 - mesesCerrados }, (_, i) => {
        const anio = mesesCerrados + i < 12 ? ANIO_BASE : ANIO_PROYECCION;
        const mes = ((mesesCerrados + i) % 12) + 1;
        const pasos = anio === ANIO_PROYECCION ? mes : 0;
        return { anio, mes, proyeccion: otsPromedio * ticketVentana * (1 + CRECIMIENTO_MENSUAL) ** pasos };
      });
      const formulaAnual = {
        ventana,
        otsVentana,
        ventaVentana,
        otsPromedio,
        ticket: ticketVentana,
        base: otsPromedio * ticketVentana,
        crecimientoMensual: CRECIMIENTO_MENSUAL,
        serie,
        total: serie.filter((m) => m.anio === ANIO_PROYECCION).reduce((s, m) => s + m.proyeccion, 0),
      };

      // Sin meta 2027 definida se muestra la ultima vigente como referencia.
      const propia = METAS_ANUALES[sede][ANIO_PROYECCION];
      const vigente = METAS_ANUALES[sede][ANIO_BASE];
      const ultima = Array.isArray(vigente) ? vigente[vigente.length - 1] : vigente;
      const metaAnual = propia === undefined
        ? num(ultima) * 12
        : (Array.isArray(propia) ? propia.reduce((s, v) => s + num(v), 0) : num(propia) * 12);

      return {
        sede,
        base,
        unidadesPromedio,
        otPorUnidad,
        ticket,
        proyeccionEnero,
        crecimientoMensual,
        tendencia,
        formulaAnual,
        meses,
        total: meses.reduce((s, m) => s + m.proyeccion, 0),
        metaAnual,
        metaReferencial: propia === undefined,
      };
    });

    res.json({ anioBase: ANIO_BASE, anioProyeccion: ANIO_PROYECCION, mesesCerrados, mesesBase, sedes });
  } catch (error) {
    next(error);
  }
}
