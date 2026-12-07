// Utilidades de periodos mensuales ("YYYY-MM") para los filtros de la vista KPI.

const FORMATO_MES = /^\d{4}-\d{2}$/;

export function mesActual() {
  const hoy = new Date();
  return `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}`;
}

// Mes pedido por query (?month=YYYY-MM); si no es valido, el mes en curso.
export function leerMes(valor) {
  return FORMATO_MES.test(valor || "") ? valor : mesActual();
}

// Sede pedida por query (?local=...). "Todos" o vacio = todas las sedes (null).
export function leerSede(valor) {
  return valor && valor !== "Todos" ? String(valor) : null;
}

export function sumarMeses(mes, cantidad) {
  const [anio, numero] = mes.split("-").map(Number);
  const fecha = new Date(anio, numero - 1 + cantidad, 1);
  return `${fecha.getFullYear()}-${String(fecha.getMonth() + 1).padStart(2, "0")}`;
}

// Los `cantidad` meses que terminan en `ultimo`, del mas antiguo al mas reciente.
export function ventanaMeses(ultimo, cantidad) {
  return Array.from({ length: cantidad }, (_, i) => sumarMeses(ultimo, i - (cantidad - 1)));
}

export function primerDia(mes) {
  return `${mes}-01`;
}

export function ultimoDia(mes) {
  const [anio, numero] = mes.split("-").map(Number);
  return `${mes}-${String(new Date(anio, numero, 0).getDate()).padStart(2, "0")}`;
}

// Rango semiabierto [desde, hasta) que cubre la ventana completa: util en SQL.
export function rangoVentana(meses) {
  return { desde: primerDia(meses[0]), hasta: primerDia(sumarMeses(meses[meses.length - 1], 1)) };
}
