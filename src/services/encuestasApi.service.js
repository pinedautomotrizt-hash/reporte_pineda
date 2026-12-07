// Cliente de la API de encuestas de satisfaccion (CSI / NPS).
// La clave es de administrador: vive solo en el servidor (.env) y nunca se
// manda al navegador. Las respuestas se guardan 5 minutos para no consultar la
// API en cada cambio de filtro.

const TIEMPO_CACHE_MS = 5 * 60 * 1000;
const TIEMPO_ESPERA_MS = 15000;
const cache = new Map();

function errorConEstado(mensaje, status) {
  const error = new Error(mensaje);
  error.status = status;
  return error;
}

function configuracion() {
  const base = process.env.SATISFACCION_API_URL;
  const clave = process.env.SATISFACCION_API_KEY;
  if (!base || !clave) {
    throw errorConEstado("Falta configurar SATISFACCION_API_URL y SATISFACCION_API_KEY en el servidor.", 503);
  }
  return { base, clave };
}

async function pedir(ruta, params = {}) {
  const { base, clave } = configuracion();
  const url = new URL(ruta, base);
  Object.entries(params).forEach(([nombre, valor]) => valor && url.searchParams.set(nombre, valor));

  const guardado = cache.get(url.href);
  if (guardado && Date.now() - guardado.hora < TIEMPO_CACHE_MS) return guardado.datos;

  const respuesta = await fetch(url, {
    headers: { "x-api-key": clave },
    signal: AbortSignal.timeout(TIEMPO_ESPERA_MS),
  });
  if (!respuesta.ok) throw errorConEstado(`La API de encuestas respondió ${respuesta.status}.`, 502);

  const datos = await respuesta.json();
  cache.set(url.href, { hora: Date.now(), datos });
  return datos;
}

export const encuestasApi = {
  resumen: ({ desde, hasta, sede }) => pedir("/api/admin/resumen", { desde, hasta, sede }),
  importaciones: () => pedir("/api/admin/importaciones"),
};
