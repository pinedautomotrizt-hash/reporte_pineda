import { encuestasApi } from "../services/encuestasApi.service.js";
import { comentariosDe } from "../services/satisfaccion.service.js";
import {
  otsCerradas,
  otsEnTaller,
  ticketPorMes,
  unidadesNuevasYRecurrentes,
} from "../services/kpiGeneral.service.js";
import { leerMes, leerSede, primerDia, rangoVentana, sumarMeses, ultimoDia, ventanaMeses } from "../utils/periodo.js";

// Vista KPI: indicadores generales del taller. MTTF y Planchado y Pintura los
// lee el frontend de sus propios endpoints.

const MESES_HISTORIA = 12;
const MESES_SATISFACCION = 6;

const num = (valor) => Number(valor || 0);
const dividir = (a, b) => (b ? a / b : null);
const redondear1 = (valor) => (valor === null ? null : Math.round(valor * 10) / 10);

function leerFiltros(req, cantidadMeses) {
  const month = leerMes(req.query.month);
  const sede = leerSede(req.query.local);
  const meses = ventanaMeses(month, cantidadMeses);
  return { month, sede, meses, ...rangoVentana(meses) };
}

function contarPor(filas, clave) {
  return filas.reduce((mapa, fila) => mapa.set(fila[clave], (mapa.get(fila[clave]) || 0) + 1), new Map());
}

function mediana(valores) {
  if (!valores.length) return null;
  const orden = [...valores].sort((a, b) => a - b);
  const medio = Math.floor(orden.length / 2);
  return orden.length % 2 ? orden[medio] : (orden[medio - 1] + orden[medio]) / 2;
}

// ------------------------------------------------------------ ticket

export async function getKpiTicket(req, res, next) {
  try {
    const { month, sede, meses, desde, hasta } = leerFiltros(req, MESES_HISTORIA);
    const { facturado, volumen } = await ticketPorMes({ desde, hasta, sede });

    res.json({
      month,
      local: sede,
      meses: meses.map((mes) => {
        const venta = num(facturado.find((f) => f.mes === mes)?.venta);
        const fila = volumen.find((f) => f.mes === mes) || {};
        const unidades = num(fila.unidades);
        const ots = num(fila.ots);
        return { mes, venta, unidades, ots, ticketUnidad: dividir(venta, unidades), ticketOt: dividir(venta, ots) };
      }),
    });
  } catch (error) {
    next(error);
  }
}

// --------------------------------------------------------- lead time

const RANGOS_DIAS = [
  { rango: "Mismo día", hasta: 0 },
  { rango: "1 día", hasta: 1 },
  { rango: "2-3 días", hasta: 3 },
  { rango: "4-7 días", hasta: 7 },
  { rango: "8-15 días", hasta: 15 },
  { rango: "16-30 días", hasta: 30 },
  { rango: "Más de 30", hasta: Infinity },
];

const GRUPOS_TIPO_OT = [
  { grupo: "Mantenimiento", patron: /MANTENIMIENTO/ },
  { grupo: "Correctivo", patron: /CORRECTIVO/ },
  { grupo: "Planchado y pintura", patron: /CARROCERIA/ },
  { grupo: "Garantía y reprocesos", patron: /GARANTIA|REPROCESO|RECLAMO/ },
];

function grupoTipoOt(tipo) {
  const normalizado = String(tipo || "").toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  return GRUPOS_TIPO_OT.find(({ patron }) => patron.test(normalizado))?.grupo || "Otros";
}

function resumirLeadTime(filas) {
  const dias = filas.map((fila) => num(fila.dias));
  return {
    ots: dias.length,
    promedio: redondear1(dividir(dias.reduce((s, d) => s + d, 0), dias.length)),
    mediana: mediana(dias),
    pctMismoDia: dividir(dias.filter((d) => d === 0).length, dias.length),
  };
}

function agruparLeadTime(filas, obtenerClave) {
  const grupos = new Map();
  filas.forEach((fila) => {
    const clave = obtenerClave(fila);
    grupos.set(clave, [...(grupos.get(clave) || []), fila]);
  });
  return [...grupos.entries()]
    .map(([clave, lista]) => ({ clave, ...resumirLeadTime(lista) }))
    .sort((a, b) => b.ots - a.ots);
}

function distribucionDias(filas) {
  const conteo = RANGOS_DIAS.map(({ rango }) => ({ rango, ots: 0 }));
  filas.forEach((fila) => {
    conteo[RANGOS_DIAS.findIndex(({ hasta }) => num(fila.dias) <= hasta)].ots += 1;
  });
  return conteo;
}

export async function getKpiLeadTime(req, res, next) {
  try {
    const { month, sede, meses, desde, hasta } = leerFiltros(req, MESES_HISTORIA);
    const [cerradas, enTaller] = await Promise.all([
      otsCerradas({ desde, hasta, sede }),
      otsEnTaller({ sede, desde }),
    ]);
    const delMes = cerradas.filter((fila) => fila.mes === month);
    const antiguedad = enTaller.map((fila) => num(fila.dias));

    res.json({
      month,
      local: sede,
      meses: meses.map((mes) => ({ mes, ...resumirLeadTime(cerradas.filter((fila) => fila.mes === mes)) })),
      actual: {
        ...resumirLeadTime(delMes),
        distribucion: distribucionDias(delMes),
        porTipo: agruparLeadTime(delMes, (fila) => grupoTipoOt(fila.tipo)),
        porSede: agruparLeadTime(delMes, (fila) => fila.sede),
      },
      enTaller: {
        total: antiguedad.length,
        masDe7: antiguedad.filter((d) => d > 7).length,
        masDe15: antiguedad.filter((d) => d > 15).length,
        masDe30: antiguedad.filter((d) => d > 30).length,
      },
    });
  } catch (error) {
    next(error);
  }
}

// ------------------------------------------- clientes nuevos y recurrentes

const sumarUnidades = (filas) => filas.reduce(
  (total, fila) => ({ unidades: total.unidades + num(fila.unidades), nuevas: total.nuevas + num(fila.nuevas) }),
  { unidades: 0, nuevas: 0 },
);

const conRecurrentes = ({ unidades, nuevas }) => ({
  unidades,
  nuevas,
  recurrentes: unidades - nuevas,
  pctNuevas: dividir(nuevas, unidades),
});

export async function getKpiClientes(req, res, next) {
  try {
    const { month, sede, meses, desde, hasta } = leerFiltros(req, MESES_HISTORIA);
    const filas = await unidadesNuevasYRecurrentes({ desde, hasta, sede });
    const delMes = filas.filter((fila) => fila.mes === month);

    res.json({
      month,
      local: sede,
      meses: meses.map((mes) => ({ mes, ...conRecurrentes(sumarUnidades(filas.filter((fila) => fila.mes === mes))) })),
      porSede: delMes
        .map((fila) => ({ sede: fila.sede, ...conRecurrentes(sumarUnidades([fila])) }))
        .sort((a, b) => b.unidades - a.unidades),
    });
  } catch (error) {
    next(error);
  }
}

// ------------------------------------------------- encuestas (CSI / NPS)

const indicadores = (resumen) => (resumen?.total
  ? { total: resumen.total, nps: resumen.nps, satisfaccion: resumen.satisfaccion }
  : { total: 0, nps: null, satisfaccion: null });

// Tasa de respuesta = encuestas recibidas / OT de cliente cerradas en el mes.
const conTasa = (fila, otsPorClave, clave) => {
  const ots = otsPorClave.get(fila[clave]) || 0;
  return { ...fila, ots, tasa: dividir(fila.total, ots) };
};

export async function getKpiSatisfaccion(req, res, next) {
  try {
    const { month, sede, meses, desde, hasta } = leerFiltros(req, MESES_SATISFACCION);
    const [resumenes, importaciones, cerradas] = await Promise.all([
      Promise.all(meses.map((mes) => encuestasApi.resumen({ desde: primerDia(mes), hasta: ultimoDia(mes), sede }))),
      encuestasApi.importaciones().catch(() => null),
      otsCerradas({ desde, hasta, sede }),
    ]);

    const actual = resumenes[resumenes.length - 1];
    const cerradasDelMes = cerradas.filter((fila) => fila.mes === month);
    const otsPorMes = contarPor(cerradas, "mes");
    const otsPorSede = contarPor(cerradasDelMes, "sede");
    const otsPorAsesor = contarPor(cerradasDelMes, "asesor");

    res.json({
      month,
      sede,
      actual: {
        ...indicadores(actual),
        ots: otsPorMes.get(month) || 0,
        tasa: dividir(actual.total, otsPorMes.get(month)),
        tendencia: actual.tendencia,
        porSede: (actual.porSede || []).map((fila) => conTasa(fila, otsPorSede, "sede")),
        porAsesor: (actual.porAsesor || []).map((fila) => conTasa(fila, otsPorAsesor, "asesor")),
        comentarios: comentariosDe(actual.detalle),
      },
      anterior: { ...indicadores(resumenes[resumenes.length - 2]), ots: otsPorMes.get(sumarMeses(month, -1)) || 0 },
      historia: meses.map((mes, i) => {
        const resumen = resumenes[i];
        const ots = otsPorMes.get(mes) || 0;
        return {
          mes,
          total: resumen?.total || 0,
          ots,
          // Sin encuestas ese mes = la medicion no existia todavia, no un 0%.
          tasa: resumen?.total ? dividir(resumen.total, ots) : null,
          nps: resumen?.total ? resumen.nps?.valor : null,
          csi: resumen?.total ? resumen.satisfaccion?.pctSatisfechos : null,
        };
      }),
      ultimaCarga: importaciones?.importaciones?.[0]?.created_at || null,
    });
  } catch (error) {
    next(error);
  }
}
