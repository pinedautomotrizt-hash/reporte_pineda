import { encuestasApi } from "./encuestasApi.service.js";
import { primerDia, ultimoDia, ventanaMeses } from "../utils/periodo.js";

// CSI y NPS calculados desde el detalle de las encuestas, para poder cortarlos
// por cliente (la API solo los da por sede y asesor). Las formulas son las
// mismas que usa la API, y dan los mismos valores sobre el total.
//   NPS = % promotores (9-10) − % detractores (0-6), redondeado.
//   CSI = % de encuestas con satisfaccion 3 (satisfecho), con 1 decimal.

export const MESES_HISTORIA_SATISFACCION = 6;

const redondear1 = (valor) => Math.round(valor * 10) / 10;

export const normalizarCliente = (nombre) => String(nombre || "").trim().replace(/\s+/g, " ").toUpperCase();

export const esDetractor = (encuesta) => encuesta.recomendacion <= 6 || encuesta.satisfaccion === 1;

export function resumirEncuestas(encuestas) {
  const total = encuestas.length;
  if (!total) return { total: 0, nps: null, satisfaccion: null };

  const notas = encuestas.map((e) => Number(e.recomendacion));
  const promotores = notas.filter((n) => n >= 9).length;
  const detractores = notas.filter((n) => n <= 6).length;
  const satisfaccion = [1, 2, 3].map((nivel) => encuestas.filter((e) => Number(e.satisfaccion) === nivel).length);

  return {
    total,
    nps: {
      valor: Math.round(((promotores - detractores) / total) * 100),
      promotores,
      pasivos: total - promotores - detractores,
      detractores,
      promedio: redondear1(notas.reduce((s, n) => s + n, 0) / total),
      distribucion: Array.from({ length: 11 }, (_, nota) => notas.filter((n) => n === nota).length),
    },
    satisfaccion: {
      pctSatisfechos: redondear1((satisfaccion[2] / total) * 100),
      distribucion: satisfaccion,
    },
  };
}

// Encuestas con comentario o de clientes detractores/insatisfechos, en el orden
// de la API (mas reciente primero), marcando cuales hay que atender.
export function comentariosDe(encuestas = []) {
  return encuestas
    .filter((encuesta) => esDetractor(encuesta) || (encuesta.comentario || "").trim())
    .slice(0, 100)
    .map((encuesta) => ({
      fecha: encuesta.created_at,
      sede: encuesta.sede,
      asesor: encuesta.asesor,
      placa: encuesta.placa,
      cliente: encuesta.cliente,
      ot: encuesta.numero_ot,
      satisfaccion: encuesta.satisfaccion,
      recomendacion: encuesta.recomendacion,
      comentario: encuesta.comentario,
      detractor: esDetractor(encuesta),
    }));
}

// Encuestas de un mes (la API devuelve hasta 500 por consulta; un mes trae
// alrededor de 100).
export async function encuestasDelMes({ mes, sede }) {
  const resumen = await encuestasApi.resumen({ desde: primerDia(mes), hasta: ultimoDia(mes), sede: sede || undefined });
  return resumen.detalle || [];
}

// CSI y NPS de cada cliente en el mes, por nombre normalizado.
export async function satisfaccionPorCliente({ mes, sede }) {
  const encuestas = await encuestasDelMes({ mes, sede });
  const porCliente = new Map();
  encuestas.forEach((encuesta) => {
    const clave = normalizarCliente(encuesta.cliente);
    porCliente.set(clave, [...(porCliente.get(clave) || []), encuesta]);
  });
  return new Map([...porCliente.entries()].map(([clave, lista]) => [clave, resumirEncuestas(lista)]));
}

function porSede(encuestas) {
  const sedes = [...new Set(encuestas.map((e) => e.sede))];
  return sedes.map((sede) => {
    const resumen = resumirEncuestas(encuestas.filter((e) => e.sede === sede));
    return { sede, total: resumen.total, nps: resumen.nps.valor, pctSatisfechos: resumen.satisfaccion.pctSatisfechos };
  });
}

// Reporte de satisfaccion de un solo cliente: mes elegido + 6 meses de historia.
// Mismo formato que la parte de encuestas de la vista KPI, para reusar sus graficos.
export async function satisfaccionDeCliente({ cliente, mes, sede }) {
  const clave = normalizarCliente(cliente);
  const meses = ventanaMeses(mes, MESES_HISTORIA_SATISFACCION);
  const [porMes, importaciones] = await Promise.all([
    Promise.all(meses.map((m) => encuestasDelMes({ mes: m, sede }))),
    encuestasApi.importaciones().catch(() => null),
  ]);
  const delCliente = porMes.map((encuestas) => encuestas.filter((e) => normalizarCliente(e.cliente) === clave));
  const actual = delCliente[delCliente.length - 1];

  return {
    month: mes,
    actual: { ...resumirEncuestas(actual), porSede: porSede(actual), comentarios: comentariosDe(actual) },
    historia: meses.map((m, i) => {
      const resumen = resumirEncuestas(delCliente[i]);
      return { mes: m, total: resumen.total, nps: resumen.nps?.valor ?? null, csi: resumen.satisfaccion?.pctSatisfechos ?? null };
    }),
    ultimaCarga: importaciones?.importaciones?.[0]?.created_at || null,
  };
}
