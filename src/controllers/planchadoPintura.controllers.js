import { query } from "../db.js";
import { parseFilters, localClause } from "../utils/expresiones.js";

// Modulo Planchado y Pintura: tiempos y volumen de las OT de carroceria y
// pintura. Misma logica que el "Formato de Tiempos con KPIs" del taller:
//
// - Paños = cantidad del servicio de pintura (BP0001); horas = cantidad del
//   planchado (BP0002) y de la mano de obra de carroceria en codigos
//   genericos (ver esHoraDeCarroceria). El sistema deja en 0 los campos "Nro Paños" y
//   "Horas Hombre", por eso se sacan de las lineas.
// - Nivel de daño segun horas y paños (QUICK cuenta como LIGERO) y target de
//   dias por nivel.
// - Lead time = dias desde la apertura (recepcion) hasta el cierre de la OT;
//   el sistema no registra aprobacion, inicio ni entrega real.
// - Dos meses por OT: "recibidas" y "en taller" van por mes de recepcion; la
//   produccion (terminadas, lead time, paños, horas, venta y partes) va por
//   mes de cierre, para que una OT abierta en octubre y cerrada en noviembre
//   sume en noviembre.
// - Solo cuentan las OT con trabajo de carroceria: algunas OT se abren como
//   carroceria solo para cobrar fletes, combustible o lavado, y con lead time
//   0 inflaban el % dentro de target y bajaban el promedio.
const TARGETS = Object.freeze({ LIGERO: 4, MEDIANO: 8, PESADO: 16 });
const esCyP = "UPPER(tipo_ot) LIKE '%CARROCERIA%'";
const decimal = (column) => `COALESCE(CAST(NULLIF(REPLACE(TRIM(${column}), ',', ''), '') AS DECIMAL(14,2)), 0)`;

// Capas del vehiculo (las mismas del visor de despiece). Cada linea de la OT
// se asigna a la primera capa cuya descripcion coincida; el orden importa:
// "PINTURA DE AROS" es de ruedas aunque diga pintura.
const CAPAS = [
  { id: "vidrios", patron: /VIDRIO|PARABRISA|LUNA|ESPEJO|RETROVISOR/ },
  { id: "luces", patron: /FARO|NEBLINERO|\bSTOP\b|\bLUZ\b|LUCES|MICA|DIRECCIONAL|FOCO|L[AÁ]MPARA|LAMAPRA|\bLAMP/ },
  { id: "interior", patron: /TAPIZ|ASIENTO|TIM[OÓ]N|ALFOMBRA|TABLERO|INTERIOR|CIELO|SAL[OÓ]N/ },
  { id: "ruedas", patron: /\bAROS?\b|LLANTA|NEUM[AÁ]T|RUEDA|FRENO|ALINEAMIENTO|BALANCEO/ },
  { id: "exterior", patron: /PARACHO?QU?E|PARACH\b|PARRILLA|REJILLA|M[AÁ]SCARA|MOLDURA|EMBLEMA|SPOILER|DEFEN[SZ]A|PULIDO|CROMAD|LOGO|PLUMILLA|FILETE|BISEL|MANIJA|CORRE-?LLUVIA|PROTECTOR|MANDIL|PLOTEO|CINTA/ },
  { id: "carroceria", patron: /PINTUR|PINTADO|PLANCHAD|PA[ÑN]O|PUERTA|CAP[OÓ]T?|GU?A[UR]?D[AE]?(FANGO|BARRO)|TECHO|COMPUERTA|TAPA|PANEL|ESTRIBO|PARANTE|TOLVA|MALETERA|CARROCER|CUBIERTA|D\/M|\bDM\b|DESMONTAJE|CAMBIO PARTES|\bREPARACIONES\b|^MANO DE OBRA$/ },
  { id: "chasis", patron: /CHASIS|TRACCIONAMIENTO|BASTIDOR|SUSPENSI[OÓ]N|TRAVESA[ÑN]O|AMORTIGUADOR|SEMIEJE|DIFEREN|CREMALLERA|DIRECCI[OÓ]N|RADIADOR|INTERCOOLER|VENTILADOR|CONDE?N?S|REFRIGERANTE|MEC[AÁ]NICA|MOTOR|ACTUADOR|4X4|4WD/ },
];

function capaDe(actividad) {
  const texto = String(actividad || "").toUpperCase();
  return CAPAS.find((capa) => capa.patron.test(texto))?.id || "otros";
}

// Codigos que no son trabajo de carroceria: FLETES, COMBUSTIBLE, LAVADO BASICO.
const CODIGOS_SIN_TRABAJO = new Set(["SG0032", "VA0005", "LA00002"]);

// Horas de mano de obra. Callao las registra en BP0002 (planchado); Trujillo
// ademas usa los codigos genericos SSC000-SSC003 ("MANO DE OBRA", "PLANCHADO",
// "D/M Y CENTRADO"...). De esos solo cuentan los de mano de obra de
// carroceria: en ploteos, repuestos o mecanica la cantidad no son horas.
const CODIGO_PLANCHADO = "BP0002";
const CODIGO_GENERICO = /^SSC00\d$/;
const MANO_OBRA_CARROCERIA = /PLANCHAD|CENTRAD|MANO DE OBRA|D\/M|DESMONTAJE|REPARACI[OÓ]N/;

function esHoraDeCarroceria(codigo, actividad) {
  if (codigo === CODIGO_PLANCHADO) return true;
  const texto = String(actividad || "").toUpperCase();
  return CODIGO_GENERICO.test(codigo) && MANO_OBRA_CARROCERIA.test(texto) && !/MEC[AÁ]NIC/.test(texto);
}

function nivelDanio(panos, horas) {
  if (horas <= 3 && panos <= 1) return "QUICK";
  if (horas <= 12 && panos <= 2) return "LIGERO";
  if (horas <= 32 && panos <= 6) return "MEDIANO";
  return "PESADO";
}

const ASEGURADORAS = [
  ["PACIFICO", "Pacífico"], ["RIMAC", "Rimac"], ["MAPFRE", "Mapfre"], ["POSITIVA", "La Positiva"],
  ["QUALITAS", "Qualitas"], ["HDI", "HDI"], ["INTERSEGURO", "Interseguro"], ["CHUBB", "Chubb"],
];

function tipoCliente(grupo, nombre) {
  const g = String(grupo || "").toUpperCase();
  if (g.includes("SEGURO")) {
    const n = String(nombre || "").toUpperCase();
    return ASEGURADORAS.find(([clave]) => n.includes(clave))?.[1] || "Otras aseguradoras";
  }
  if (g.includes("FLOTA")) return "Flotas";
  return "Particulares";
}

// Cliente empresa = tiene grupo en el origen (seguros, flotas, ...) o, si viene
// como NINGUNO, su nombre es una razon social. Mismo criterio que el modulo
// Empresas (grupoClienteEfectivo en empresas.controllers.js).
const RAZON_SOCIAL = / (SAC|SAA|SRL|SCRL|SCS|EIRL|SA) |SOCIEDAD ANONIMA|EMPRESA INDIVIDUAL DE RESPONSABILIDAD LIMITADA/;
function esEmpresa(grupo, nombre) {
  const g = String(grupo || "").trim().toUpperCase();
  if (g && g !== "NINGUNO") return true;
  const n = ` ${String(nombre || "").toUpperCase().replace(/\./g, "").replace(/-/g, " ").trim()} `;
  return RAZON_SOCIAL.test(n);
}

const dias = (desde, hasta) => Math.round((hasta - desde) / 86400000);
const fecha = (texto) => {
  const valor = String(texto || "").trim();
  return /^\d{4}-\d{2}-\d{2}/.test(valor) ? new Date(`${valor.slice(0, 10)}T00:00:00`) : null;
};

// Agrupa las lineas en una fila por OT con todo lo que piden los KPIs.
function armarOts(lineas) {
  const mapa = new Map();
  lineas.forEach((linea) => {
    let ot = mapa.get(linea.nro_orden);
    if (!ot) {
      const recepcion = fecha(linea.fec_apertura);
      const fin = fecha(linea.fec_cierre);
      ot = {
        ot: linea.nro_orden,
        sede: linea.local_nombre,
        mes: String(linea.fec_apertura).slice(0, 7),
        mesCierre: fin ? String(linea.fec_cierre).trim().slice(0, 7) : null,
        recepcion,
        fin,
        cliente: String(linea.cliente_nombre || "").trim(),
        esEmpresa: esEmpresa(linea.grupo_cliente, linea.cliente_nombre),
        tipoCliente: tipoCliente(linea.grupo_cliente, linea.cliente_nombre),
        zona: String(linea.subtipo_ot || "").trim() || "Sin zona",
        placa: linea.placa,
        modelo: [linea.marca, linea.modelo].filter(Boolean).join(" "),
        panos: 0,
        horas: 0,
        venta: 0,
        conTrabajo: false,
        capas: new Map(),
        lineas: [],
      };
      mapa.set(linea.nro_orden, ot);
    }
    const codigo = String(linea.codigo_actividad || "").trim().toUpperCase();
    const cantidad = Number(linea.cantidad || 0);
    const venta = Number(linea.venta || 0);
    if (!CODIGOS_SIN_TRABAJO.has(codigo)) ot.conTrabajo = true;
    if (codigo === "BP0001") ot.panos += cantidad;
    if (esHoraDeCarroceria(codigo, linea.actividad)) ot.horas += cantidad;
    ot.venta += venta;
    const capa = capaDe(linea.actividad);
    ot.capas.set(capa, (ot.capas.get(capa) || 0) + venta);
    ot.lineas.push({
      capa,
      actividad: String(linea.actividad || "").trim() || codigo,
      tipo: /REPUESTO|RPTO/i.test(String(linea.origen_codigo || "")) ? "Repuesto" : "Servicio",
      cantidad,
      venta,
    });
  });

  return [...mapa.values()].filter((ot) => ot.conTrabajo).map((ot) => {
    const nivel = nivelDanio(ot.panos, ot.horas);
    const nivelKpi = nivel === "QUICK" ? "LIGERO" : nivel;
    const lt = ot.recepcion && ot.fin ? dias(ot.recepcion, ot.fin) : null;
    return { ...ot, nivel, nivelKpi, target: TARGETS[nivelKpi], lt, dentro: lt === null ? null : lt <= TARGETS[nivelKpi] };
  });
}

// recibidas = OT recibidas en el periodo; cerradas = OT cerradas en el periodo.
function resumir(recibidas, cerradas) {
  const conLt = cerradas.filter((ot) => ot.lt !== null);
  return {
    recibidas: recibidas.length,
    terminadas: cerradas.length,
    enTaller: recibidas.filter((ot) => !ot.fin).length,
    ltPromedio: conLt.length ? conLt.reduce((s, ot) => s + ot.lt, 0) / conLt.length : null,
    pctTarget: conLt.length ? conLt.filter((ot) => ot.dentro).length / conLt.length : null,
    panos: cerradas.reduce((s, ot) => s + ot.panos, 0),
    horas: cerradas.reduce((s, ot) => s + ot.horas, 0),
    venta: cerradas.reduce((s, ot) => s + ot.venta, 0),
  };
}

function agrupar(recibidas, cerradas, clave, claveCerradas = clave) {
  const mapa = new Map();
  const grupo = (k) => {
    if (!mapa.has(k)) mapa.set(k, { recibidas: [], cerradas: [] });
    return mapa.get(k);
  };
  recibidas.forEach((ot) => grupo(ot[clave]).recibidas.push(ot));
  cerradas.forEach((ot) => grupo(ot[claveCerradas]).cerradas.push(ot));
  return [...mapa.entries()].map(([k, g]) => ({ clave: k, ...resumir(g.recibidas, g.cerradas) }));
}

export default async function getPlanchadoPintura(req, res, next) {
  try {
    const { month, start, local } = parseFilters(req);
    const whereLocal = localClause(local);
    const params = { start, local };

    // 12 meses hasta el mes filtrado (para la evolucion): OT recibidas o
    // cerradas en ese rango (una OT cerrada en el rango pudo abrirse antes).
    const lineas = await query(
      `
        SELECT local_nombre, nro_orden, fec_apertura, fec_cierre, cliente_nombre, grupo_cliente, subtipo_ot,
               placa, marca, modelo, origen_codigo, codigo_actividad, actividad,
               ${decimal("cantidad")} AS cantidad, ${decimal("valor_venta")} AS venta
        FROM orden_trabajo
        WHERE ${esCyP}
          AND (
            (fec_apertura >= DATE_FORMAT(DATE_SUB(:start, INTERVAL 11 MONTH), '%Y-%m-01')
              AND fec_apertura < DATE_ADD(:start, INTERVAL 1 MONTH))
            OR (fec_cierre >= DATE_FORMAT(DATE_SUB(:start, INTERVAL 11 MONTH), '%Y-%m-01')
              AND fec_cierre < DATE_ADD(:start, INTERVAL 1 MONTH))
          )
          ${whereLocal}
      `,
      params,
    );

    const todas = armarOts(lineas);
    const [anio, mes] = month.split("-").map(Number);
    const claveMes = (offset) => {
      const d = new Date(anio, mes - 1 + offset, 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    };
    const primerMes = claveMes(-11);
    const enRango = (k) => k && k >= primerMes && k <= month;

    // Empresas con OT de CyP en los 12 meses (para el filtro), de mas a menos OT.
    const conteo = new Map();
    todas.filter((ot) => ot.esEmpresa && ot.cliente).forEach((ot) => {
      const actual = conteo.get(ot.cliente) || { nombre: ot.cliente, tipo: ot.tipoCliente, ots: 0, otsMes: 0 };
      actual.ots += 1;
      if (ot.mes === month || ot.mesCierre === month) actual.otsMes += 1;
      conteo.set(ot.cliente, actual);
    });
    const empresas = [...conteo.values()].sort((a, b) => b.ots - a.ots || a.nombre.localeCompare(b.nombre));

    const empresa = String(req.query.empresa || "").trim();
    const ots = empresa ? todas.filter((ot) => ot.cliente === empresa) : todas;
    const recibidasMes = ots.filter((ot) => ot.mes === month);
    const cerradasMes = ots.filter((ot) => ot.mesCierre === month);
    const claveAnterior = claveMes(-1);

    // Por capa (trabajos de las OT cerradas en el mes): totales + desglose de
    // lo que se hizo (actividades) y en que OT.
    const capas = new Map();
    cerradasMes.forEach((ot) => {
      ot.capas.forEach((venta, capa) => {
        const actual = capas.get(capa) || { id: capa, ots: 0, venta: 0, actividades: new Map(), detalleOts: [] };
        actual.ots += 1;
        actual.venta += venta;
        const propias = ot.lineas.filter((linea) => linea.capa === capa);
        propias.forEach((linea) => {
          const clave = `${linea.tipo}|${linea.actividad.toUpperCase()}`;
          const act = actual.actividades.get(clave) || { actividad: linea.actividad, tipo: linea.tipo, ots: new Set(), cantidad: 0, venta: 0 };
          act.ots.add(ot.ot);
          act.cantidad += linea.cantidad;
          act.venta += linea.venta;
          actual.actividades.set(clave, act);
        });
        actual.detalleOts.push({
          ot: ot.ot, sede: ot.sede, cliente: ot.cliente, placa: ot.placa, modelo: ot.modelo, zona: ot.zona,
          recepcion: ot.recepcion, lt: ot.lt, venta,
          trabajos: propias.map((linea) => linea.actividad),
        });
        capas.set(capa, actual);
      });
    });
    const capasRespuesta = [...capas.values()].map((capa) => ({
      id: capa.id,
      ots: capa.ots,
      venta: capa.venta,
      actividades: [...capa.actividades.values()]
        .map((act) => ({ ...act, ots: act.ots.size }))
        .sort((a, b) => b.venta - a.venta || b.ots - a.ots),
      detalleOts: capa.detalleOts.sort((a, b) => b.venta - a.venta),
    }));

    const hoy = new Date();
    const abiertas = ots
      .filter((ot) => !ot.fin && enRango(ot.mes))
      .map((ot) => ({
        ot: ot.ot, sede: ot.sede, cliente: ot.cliente, tipoCliente: ot.tipoCliente, placa: ot.placa, modelo: ot.modelo,
        recepcion: ot.recepcion, dias: ot.recepcion ? dias(ot.recepcion, hoy) : null, nivel: ot.nivel,
      }))
      .sort((a, b) => (b.dias ?? 0) - (a.dias ?? 0));

    const orden = (lista) => lista.sort((a, b) => b.recibidas - a.recibidas);

    res.json({
      month,
      empresa: empresa || null,
      empresas,
      targets: TARGETS,
      resumen: resumir(recibidasMes, cerradasMes),
      anterior: resumir(ots.filter((ot) => ot.mes === claveAnterior), ots.filter((ot) => ot.mesCierre === claveAnterior)),
      porNivel: ["LIGERO", "MEDIANO", "PESADO"].map((nivel) => ({
        nivel, target: TARGETS[nivel],
        ...resumir(recibidasMes.filter((ot) => ot.nivelKpi === nivel), cerradasMes.filter((ot) => ot.nivelKpi === nivel)),
      })),
      porZona: orden(agrupar(recibidasMes, cerradasMes, "zona")),
      porCliente: orden(agrupar(recibidasMes, cerradasMes, "tipoCliente")),
      porSede: orden(agrupar(recibidasMes, cerradasMes, "sede")),
      capas: capasRespuesta,
      evolucion: agrupar(ots.filter((ot) => enRango(ot.mes)), ots.filter((ot) => enRango(ot.mesCierre)), "mes", "mesCierre")
        .sort((a, b) => a.clave.localeCompare(b.clave)),
      abiertas,
    });
  } catch (error) {
    next(error);
  }
}
