// TASK-0040: regiones, campos, bloques e instalaciones petroleras de Venezuela para CIRA.
//
// Fuente: catálogo del propietario (catalogo-cira.json → catalogo.ts, generado). Este archivo agrega REGLAS de
// coincidencia y lo que el propietario decidió el 2026-12-18 al revisar el borrador (docs/cira/task0040/MAPA_LUGARES.md
// en PerfilAfiliadosCPV):
//   1. sí: las evidencias fuera del catálogo (`complemento`: empresas mixtas, Morichal, Anaco, METOR...) cuentan;
//   2. no: «Hamaca» y «Cerro Negro» sueltos en la consulta siguen exigiendo contexto;
//   3. sí: «Jose» suelto en la consulta es el complejo Jose (salvo «San José», «José Gregorio»...);
//   4. sí: Santa Bárbara (Monagas) cuenta por su planta de extracción y su termoeléctrica;
//   5. sí: Cardón IV se agrega como registro (REGISTROS_EXTRA);
//   6. sí: Tía Juana, Lagunillas, Bachaquero, Cabimas y Urdaneta escritos solos quedan «sin precisar».
//
// Dos usos, que nunca se mezclan:
//   1. resolverLugar(consulta): qué lugar pide el usuario («la fala» → Faja; «Tía Juana» → Tierra o Lago).
//   2. lugaresEnTexto(texto) / evidenciaLugar(texto, objetivo): si un texto de EXPERIENCIA prueba trabajo en ese lugar.
// La sede (ciudad o estado de la dirección de la empresa) NUNCA es evidencia de trabajo en un campo (casos C02, C05,
// C10 del catálogo). Los estados del lugar sirven solo para explicar o para una faceta aparte.
//
// Calibrado (2026-12-18) con las 961 experiencias de las 92 empresas activas que tienen experiencias: los nombres que
// también son palabras comunes o pueblos («Centro», «Oficina», «La Paz», «Mara», «La Victoria», «Las Mercedes»,
// «Jose», «Morón») solo cuentan con una palabra de contexto cerca («campo», «bloque», «estación», «complejo»...).
import { REGISTROS as REGISTROS_CATALOGO, PENDIENTES, CATALOGO_VERSION as VERSION_CATALOGO, type RegistroCatalogo } from './catalogo.ts';

/** Registros agregados por decisión del propietario (2026-12-18): no están en su catálogo. */
const REGISTROS_EXTRA: RegistroCatalogo[] = [
	{
		id: 'CPV-001',
		region: 'Occidente',
		estados: ['Falcón'],
		actividad: 'Exploración y producción',
		tipo: 'Bloque',
		nombre: 'Cardón IV',
		alias: ['Cardon 4', 'Cardón 4'],
		contexto: 'Bloque de gas costa afuera, Golfo de Venezuela',
		fuentes: ['Decisión del propietario, 2026-12-18'],
	},
];
const REGISTROS: RegistroCatalogo[] = [...REGISTROS_CATALOGO, ...REGISTROS_EXTRA];
/** Versión del catálogo + revisión de las reglas (sube cuando cambian las decisiones o las reglas). */
export const CATALOGO_VERSION = VERSION_CATALOGO + '+r1';

/** Minúsculas, sin tildes, solo letras y dígitos separados por un espacio, con un espacio en cada extremo. */
export function normalizar(s: string): string {
	return (
		' ' +
		String(s ?? '')
			.normalize('NFD')
			.replace(/[̀-ͯ]/g, '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, ' ')
			.trim() +
		' '
	);
}
const n = (s: string) => normalizar(s).trim();

// ── Contexto por tipo de registro ────────────────────────────────────────────────────────────────
const CTX_CAMPO = ['campo', 'campos', 'yacimiento', 'yacimientos', 'bloque', 'bloques', 'area', 'areas', 'division', 'uey', 'estacion', 'estaciones', 'proyecto'];
const CTX_BLOQUE = ['bloque', 'bloques', 'area', 'areas', 'division', 'proyecto'];
const CTX_REFINERIA = ['refineria', 'refinerias', 'crp', 'refinacion'];
const CTX_PETROQUIMICA = ['complejo', 'complejos', 'petroquimico', 'petroquimica', 'pequiven', 'polo'];
const CTX_POR_TIPO: Record<string, string[]> = {
	Campo: CTX_CAMPO,
	Bloque: CTX_BLOQUE,
	Refinería: CTX_REFINERIA,
	'Complejo petroquímico': CTX_PETROQUIMICA,
};
/** Cuántas palabras antes del nombre se busca el contexto («campos furrial, jusepin y orocual» llega a orocual). */
const VENTANA = 5;
/** Palabras que cortan el contexto: «estación, municipio Mara» o «estación de servicio Texaco Las Mercedes» no son campos. */
const CORTES = new Set(['municipio', 'municipios', 'parroquia', 'estado', 'edo', 'ciudad', 'urbanizacion', 'urb', 'calle', 'avenida', 'av', 'servicio', 'carretera', 'caracas']);
/** ¿Hay una palabra de contexto antes del nombre, dentro de la ventana y sin un corte en medio? */
function tieneContexto(antes: string[], contexto: string[]): boolean {
	for (let k = antes.length - 1; k >= Math.max(0, antes.length - VENTANA); k--) {
		if (contexto.includes(antes[k])) return true;
		if (CORTES.has(antes[k])) return false;
	}
	return false;
}

interface Regla {
	/** nombre: basta el nombre; contexto: necesita una palabra de contexto en la ventana anterior. */
	modo: 'nombre' | 'contexto';
	/** Frases extra que cuentan como el registro (normalizadas al cargar). */
	frases?: string[];
	/** Palabras de contexto extra para este registro. */
	contexto?: string[];
	/** Frases que se borran del texto antes de buscar (p. ej. «cardon iv» no es la refinería Cardón). */
	excluir?: string[];
	/** Evidencia fuera del catálogo, aceptada por el propietario (2026-12-18, decisión 1). */
	complemento?: string[];
	nota?: string;
}

/** Reglas por id del catálogo. Lo que no está aquí usa { modo: 'contexto' } con el contexto de su tipo. */
const REGLAS: Record<string, Regla> = {
	'VE-001': { modo: 'nombre' }, // Boscán
	'VE-002': { modo: 'nombre' }, // Mene Grande
	'VE-007': { modo: 'nombre' }, // Tía Juana Tierra (frase completa)
	'VE-008': { modo: 'nombre' }, // Lagunillas Tierra
	'VE-009': { modo: 'nombre', frases: ['barua motatan'] },
	'VE-010': { modo: 'contexto', frases: ['barua motatan'], nota: 'Motatán también es un pueblo de Trujillo' },
	'VE-011': { modo: 'nombre' }, // Tiguaje
	'VE-012': { modo: 'contexto', nota: 'Cumarebo también es un pueblo de Falcón' },
	'VE-013': { modo: 'nombre' }, // Cabimas Lago (frase completa)
	'VE-014': { modo: 'nombre' },
	'VE-015': { modo: 'nombre' },
	'VE-016': { modo: 'nombre' },
	'VE-017': { modo: 'nombre' },
	'VE-018': { modo: 'nombre' },
	'VE-021': { modo: 'contexto', excluir: ['sur centro', 'centro de'], nota: '«Planta Centro» (termoeléctrica), «Paquete Sur-Centro» (Boscán) y «Centro de Refinación Paraguaná» no son el campo Centro' },
	'VE-023': { modo: 'nombre' }, // El Furrial / Furrial
	'VE-024': { modo: 'nombre' }, // Jusepín
	'VE-025': { modo: 'nombre' }, // Orocual
	'VE-026': { modo: 'nombre' }, // El Carito / Carito
	'VE-027': { modo: 'contexto', nota: 'Pirital también es un pueblo de Monagas' },
	'VE-028': { modo: 'contexto', contexto: ['planta', 'plantas', 'extraccion', 'termoelectrica'], nota: 'Santa Bárbara del Zulia es otro lugar; en Monagas cuenta por su planta de extracción y su termoeléctrica (decisión 4)' },
	'VE-032': { modo: 'nombre' }, // Quiriquire
	'VE-033': { modo: 'contexto', frases: ['area mayor de oficina'] },
	'VE-037': { modo: 'nombre' }, // Corocoro
	'VE-038': { modo: 'nombre', contexto: ['mejorador'], nota: 'Hamaca (alias) se exige con contexto: ver ALIAS_CON_CONTEXTO' },
	'VE-040': { modo: 'nombre' }, // Dobokubi
	'VE-042': { modo: 'contexto', contexto: ['mejorador', 'operadora', 'crudo'] },
	'VE-045': { modo: 'nombre' }, // Boyacá 8
	'VE-046': { modo: 'nombre' }, // Junín 5
	'VE-047': { modo: 'nombre' }, // Junín 12 / Norte Zuata (bloque)
	'VE-048': { modo: 'nombre' }, // Junín 13
	'VE-049': { modo: 'nombre', frases: ['carabobo 1', 'carabobo 1 centro', 'carabobo 1 norte'] },
	'VE-051': { modo: 'contexto' }, // Sinco («estación de flujo Sinco D»)
	'VE-052': { modo: 'contexto', excluir: ['guafita blend'], nota: '«crudo Guafita blend» es el nombre de un crudo, no trabajo en el campo' },
	'VE-054': { modo: 'nombre' }, // Amuay
	'VE-055': { modo: 'nombre', nota: 'Cardón IV (CPV-001) es un bloque de gas costa afuera, no la refinería: gana por ser la frase más larga' },
	'CPV-001': { modo: 'nombre' }, // Cardón IV
	'VE-056': { modo: 'nombre', nota: 'Las menciones son del sistema de transporte y la costa de Bajo Grande' },
	'VE-057': { modo: 'nombre' }, // El Palito
	'VE-058': { modo: 'contexto', frases: ['complejo de refinacion oriente'] },
	'VE-059': { modo: 'contexto' },
	'VE-060': { modo: 'nombre' }, // Ana María Campos / El Tablazo
	'VE-061': { modo: 'contexto', frases: ['complejo petroquimico hugo chavez', 'complejo petroquimico moron'] },
	'VE-062': {
		modo: 'contexto',
		contexto: ['criogenico', 'terminal', 'condominio', 'industrial', 'planta'],
		frases: ['complejo jose', 'complejo petroquimico jose', 'complejo industrial jose antonio anzoategui', 'complejo petroquimico jose antonio anzoategui', 'criogenico de jose'],
		excluir: ['san jose', 'jose gregorio', 'jose maria', 'jose antonio paez'],
		complemento: ['metor', 'fertinitro', 'superoctanos'],
	},
};
/** Alias que, a diferencia del nombre principal, exigen contexto en los textos de experiencia. */
const ALIAS_CON_CONTEXTO: Record<string, string[]> = {
	'VE-038': ['hamaca'], // «proyecto Hamaca» sí; «hamaca» suelta no
	'VE-061': ['moron'],
	'VE-062': ['jose'],
};
/** Alias que en la CONSULTA se leen sueltos aunque en los textos exijan contexto (decisión 3). */
const ALIAS_SUELTOS_EN_CONSULTA: Record<string, string[]> = {
	'VE-062': ['jose'],
};

// ── Regiones ─────────────────────────────────────────────────────────────────────────────────────
interface Region {
	nombre: string;
	/** Frases del texto de una experiencia que prueban trabajo en la región (además de sus registros). */
	frases: string[];
	/** Frases que solo cuentan con contexto (áreas de la Faja: «bloque Junín», no «Junín»). */
	conContexto?: { frases: string[]; contexto: string[] };
	excluir?: string[];
	complemento?: string[];
	/** Cómo lo escribe el usuario (resolverLugar). */
	consulta: string[];
}
const AREAS_FAJA = ['boyaca', 'junin', 'ayacucho', 'carabobo'];
const REGIONES: Record<string, Region> = {
	Faja: {
		nombre: 'Faja Petrolífera del Orinoco',
		frases: ['faja petrolifera', 'faja del orinoco', 'faja petrolifera del orinoco', 'faja', 'fpo'],
		conContexto: { frases: AREAS_FAJA, contexto: ['bloque', 'bloques', 'area', 'division', 'distrito'] },
		excluir: ['faja transportadora', 'fajas transportadoras'],
		// Empresas mixtas y zonas de la Faja que aparecen en las experiencias reales (calibración 2026-12-18).
		complemento: ['petropiar', 'petromonagas', 'sinovensa', 'petrocedeno', 'petro san felix', 'petrosanfelix', 'petromiranda', 'petrojunin', 'petrocarabobo', 'petroindependencia', 'petrourica', 'petromacareo', 'morichal', 'san diego de cabrutica', 'cabrutica'],
		consulta: ['faja', 'la faja', 'faja del orinoco', 'faja petrolifera', 'faja petrolifera del orinoco', 'fpo', 'orinoco'],
	},
	Lago: {
		nombre: 'Lago de Maracaibo',
		frases: ['lago de maracaibo'],
		consulta: ['lago', 'el lago', 'lago de maracaibo'],
	},
	Occidente: {
		nombre: 'Occidente',
		frases: ['occidente', 'costa oriental del lago', 'costa occidental del lago'],
		consulta: ['occidente', 'region occidental', 'occidente del pais', 'costa oriental del lago', 'costa occidental del lago', 'col'],
	},
	Oriente: {
		nombre: 'Oriente',
		frases: ['oriente', 'norte de monagas', 'monagas norte'],
		complemento: ['anaco', 'san tome', 'punta de mata'],
		consulta: ['oriente', 'region oriental', 'oriente del pais', 'norte de monagas', 'monagas norte'],
	},
	Centro: {
		nombre: 'Centro',
		frases: [],
		consulta: ['region centro', 'region central', 'zona centro', 'centro del pais'],
	},
	'Centro Sur': {
		nombre: 'Centro Sur (Barinas–Apure)',
		frases: ['centro sur', 'barinas apure'],
		consulta: ['centro sur', 'region centro sur', 'barinas apure'],
	},
};

/** Topónimos que el catálogo separa (Tierra / Lago) y que los textos suelen escribir sin precisar (caso C06). */
const GRUPOS_AMBIGUOS: { base: string; ids: string[]; conContexto?: boolean; excluir?: string[] }[] = [
	{ base: 'tia juana', ids: ['VE-007', 'VE-014'] },
	{ base: 'lagunillas', ids: ['VE-008', 'VE-015'] },
	{ base: 'bachaquero', ids: ['VE-016'] },
	{ base: 'cabimas', ids: ['VE-013'] },
	// «Urdaneta» suelto también es un municipio y un sector de Maracaibo: solo con contexto («campo Urdaneta»).
	// «Rafael Urdaneta» (el proyecto de gas costa afuera del Golfo de Venezuela, el puente, el municipio) no es el campo.
	{ base: 'urdaneta', ids: ['VE-017', 'VE-018'], conContexto: true, excluir: ['rafael urdaneta'] },
];

const ESTADOS = ['amazonas', 'anzoategui', 'apure', 'aragua', 'barinas', 'bolivar', 'carabobo', 'cojedes', 'delta amacuro', 'distrito capital', 'falcon', 'guarico', 'la guaira', 'lara', 'merida', 'miranda', 'monagas', 'nueva esparta', 'portuguesa', 'sucre', 'tachira', 'trujillo', 'yaracuy', 'zulia'];

// ── Ajustes del configurador (TASK-0041) ─────────────────────────────────────────────────────────
// El administrador ajusta el mapa desde el panel (perfil de prueba de CIRA). Los ajustes se suman al catálogo del código;
// nunca lo reemplazan. Sin ajustes, `crearMapa()` es exactamente el mapa de TASK-0040.
export interface AjustesMapa {
	/** Huella de los ajustes (la arma quien los carga); se suma a la versión del catálogo. */
	version?: string;
	/** Frase extra de un registro (VE-xxx) o de una región (region:Lago). `consulta`: solo cuando el usuario la escribe; `texto`: solo en experiencias. */
	alias?: { destino: string; frase: string; uso?: 'consulta' | 'texto' | 'ambos' }[];
	/** Frase que, en una experiencia, prueba el registro o la región aunque no nombre el lugar (empresa mixta, planta). */
	complementos?: { destino: string; frase: string }[];
	/** Frases que nunca son un lugar («Rafael Urdaneta», «faja transportadora»). */
	excluir?: string[];
	/** Si el nombre del registro basta o necesita una palabra de contexto («campo», «bloque»...). */
	modo?: { destino: string; modo: 'nombre' | 'contexto' }[];
	/** Registros nuevos (campos, bloques, instalaciones). */
	registros?: { id: string; region: string; estados: string[]; tipo: string; nombre: string; alias?: string[]; contexto?: string; modo?: 'nombre' | 'contexto' }[];
	/** Regiones nuevas («Costa Afuera»). */
	regiones?: { clave: string; nombre: string; consulta: string[]; frases?: string[]; estados?: string[] }[];
	/** Estados cuya sede cuenta para una región (reemplaza los que salen de sus registros). */
	estados_sede?: { region: string; estados: string[] }[];
	/** Registros que dejan de contar (por id). */
	desactivar?: string[];
}

interface Termino {
	frase: string; // normalizada, sin espacios en los extremos
	id: string; // VE-xxx, «region:Faja», «grupo:tia juana»
	modo: 'nombre' | 'contexto';
	contexto: string[];
	complemento: boolean;
}

export interface MencionLugar {
	id: string; // VE-xxx | region:X | grupo:x
	frase: string; // la frase encontrada (normalizada)
	nivel: 'exacto' | 'sin_precisar';
	complemento: boolean;
	posicion: number;
}
export interface LugarResuelto {
	tipo: 'region' | 'registro' | 'grupo' | 'estado' | 'area_faja' | 'pendiente';
	id: string; // region:Faja | VE-xxx | grupo:tia juana | estado:monagas | area:junin | pendiente:zuata principal
	nombre: string;
	estados: string[];
	texto: string; // lo que escribió el usuario
	corregido?: string; // si se corrigió una errata («fala» → «faja»)
	opciones?: { id: string; nombre: string }[]; // grupos y ambigüedades (C06, C08)
	nota?: string;
}
export interface ResolucionLugar {
	lugares: LugarResuelto[];
	/** Lo que se leyó pero tiene más de un sentido (p. ej. «Carabobo»: estado o área de la Faja). */
	ambiguos: { texto: string; opciones: { id: string; nombre: string }[] }[];
	version: string;
}
export interface EvidenciaLugar {
	coincide: boolean;
	nivel: 'exacto' | 'region' | 'sin_precisar' | null;
	menciones: MencionLugar[];
}

/** Nombre oficial con tildes de cada estado (las claves están normalizadas). */
const CON_TILDE: Record<string, string> = { anzoategui: 'Anzoátegui', bolivar: 'Bolívar', falcon: 'Falcón', guarico: 'Guárico', merida: 'Mérida', tachira: 'Táchira' };
const NOMBRE_ESTADO: Record<string, string> = Object.fromEntries(ESTADOS.map((e) => [e, CON_TILDE[e] ?? e.replace(/\b\w/g, (c) => c.toUpperCase())]));
/** Nombre oficial de un estado escrito con o sin tildes; null si no es un estado. */
export function nombreEstado(s: string): string | null {
	return NOMBRE_ESTADO[n(s)] ?? null;
}
export const ESTADOS_VENEZUELA: readonly string[] = ESTADOS.map((e) => NOMBRE_ESTADO[e]);
const ESTADOS_AREA_FAJA: Record<string, string[]> = { boyaca: ['Guárico'], junin: ['Guárico', 'Anzoátegui'], ayacucho: ['Anzoátegui'], carabobo: ['Anzoátegui', 'Monagas'] };

/** Distancia de edición con transposición, cortada en 2. */
function distancia(a: string, b: string): number {
	if (Math.abs(a.length - b.length) > 1) return 2;
	const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
	for (let j = 1; j <= b.length; j++) d[0][j] = j;
	for (let i = 1; i <= a.length; i++)
		for (let j = 1; j <= b.length; j++) {
			const c = a[i - 1] === b[j - 1] ? 0 : 1;
			d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
		}
	return d[a.length][b.length];
}
/** Erratas: una sola edición, en palabras de 5+ letras (o «faja» con su misma inicial: «fala», «faya»). */
function seParece(palabra: string, frase: string): boolean {
	if (palabra === frase || frase.includes(' ')) return false;
	if (frase === 'faja') return palabra.length === 4 && palabra[0] === 'f' && distancia(palabra, frase) === 1;
	return palabra.length >= 5 && frase.length >= 5 && palabra[0] === frase[0] && distancia(palabra, frase) === 1;
}

export interface Mapa {
	version: string;
	resolverLugar(consulta: string): ResolucionLugar;
	lugaresEnTexto(texto: string): MencionLugar[];
	evidenciaLugar(texto: string, objetivo: LugarResuelto): EvidenciaLugar;
	frasesObjetivo(objetivo: LugarResuelto): string[];
	estadosDeMencion(id: string): string[];
	nombreDe(id: string): string;
	esMencionGenerica(m: MencionLugar): boolean;
	regionDe(id: string): string | null;
	/** Ids y nombres que el configurador puede ajustar (registros y regiones). */
	inventario(): { registros: { id: string; nombre: string; region: string; estados: string[]; tipo: string }[]; regiones: { id: string; nombre: string; estados: string[] }[] };
}

const lista = <T>(x: T[] | undefined | null): T[] => (Array.isArray(x) ? x : []);

/** Mapa del catálogo con los ajustes aplicados. Sin ajustes, es el mapa de TASK-0040. */
export function crearMapa(aj: AjustesMapa = {}): Mapa {
	// ── Datos combinados ──
	const desactivados = new Set(lista(aj.desactivar));
	const nuevos: RegistroCatalogo[] = lista(aj.registros).map((r) => ({
		id: r.id,
		region: r.region,
		estados: lista(r.estados).map((e) => nombreEstado(e) ?? e),
		actividad: '',
		tipo: r.tipo,
		nombre: r.nombre,
		alias: lista(r.alias),
		contexto: r.contexto ?? '',
		fuentes: ['Configurador del buscador'],
	}));
	const registros = [...REGISTROS, ...nuevos].filter((r) => !desactivados.has(r.id));
	const registroPorId = new Map(registros.map((r) => [r.id, r]));

	const reglas: Record<string, Regla> = {};
	for (const [id, g] of Object.entries(REGLAS)) reglas[id] = { ...g, frases: [...(g.frases ?? [])], complemento: [...(g.complemento ?? [])] };
	for (const r of lista(aj.registros)) if (r.modo) reglas[r.id] = { ...(reglas[r.id] ?? { modo: r.modo }), modo: r.modo };
	for (const m of lista(aj.modo)) if (registroPorId.has(m.destino)) reglas[m.destino] = { ...(reglas[m.destino] ?? { modo: m.modo }), modo: m.modo };
	const reglaDe = (r: RegistroCatalogo): Regla => reglas[r.id] ?? { modo: 'contexto' };

	const regiones: Record<string, Region> = {};
	for (const [k, r] of Object.entries(REGIONES))
		regiones[k] = { ...r, frases: [...r.frases], consulta: [...r.consulta], complemento: [...(r.complemento ?? [])], excluir: [...(r.excluir ?? [])] };
	const estadosExtraRegion: Record<string, string[]> = {};
	for (const r of lista(aj.regiones)) {
		if (!r.clave || regiones[r.clave]) continue;
		regiones[r.clave] = { nombre: r.nombre, frases: lista(r.frases), consulta: lista(r.consulta), complemento: [], excluir: [] };
		estadosExtraRegion[r.clave] = lista(r.estados).map((e) => nombreEstado(e) ?? e);
	}

	// Alias en consulta solamente (por destino): no prueban trabajo en los textos.
	const soloConsulta: Record<string, string[]> = {};
	// Alias solo para textos de experiencia: no se leen en la consulta.
	const soloTexto: Record<string, Set<string>> = {};
	for (const a of lista(aj.alias)) {
		const uso = a.uso ?? 'ambos';
		const frase = String(a.frase ?? '').trim();
		if (!frase) continue;
		if (a.destino.startsWith('region:')) {
			const reg = regiones[a.destino.slice(7)];
			if (!reg) continue;
			if (uso !== 'texto') reg.consulta.push(frase);
			if (uso !== 'consulta') reg.frases.push(frase);
		} else if (registroPorId.has(a.destino)) {
			if (uso === 'consulta') (soloConsulta[a.destino] ??= []).push(frase);
			else {
				const g = (reglas[a.destino] ??= { modo: 'contexto' });
				g.frases = [...(g.frases ?? []), frase];
			}
			if (uso === 'texto') (soloTexto[a.destino] ??= new Set()).add(n(frase));
		}
	}
	for (const c of lista(aj.complementos)) {
		const frase = String(c.frase ?? '').trim();
		if (!frase) continue;
		if (c.destino.startsWith('region:')) regiones[c.destino.slice(7)]?.complemento?.push(frase);
		else if (registroPorId.has(c.destino)) {
			const g = (reglas[c.destino] ??= { modo: 'contexto' });
			g.complemento = [...(g.complemento ?? []), frase];
		}
	}
	const excluirExtra = lista(aj.excluir).map((e) => String(e ?? '').trim()).filter(Boolean);
	const estadosSede: Record<string, string[]> = {};
	for (const e of lista(aj.estados_sede)) if (regiones[e.region]) estadosSede[e.region] = lista(e.estados).map((x) => nombreEstado(x) ?? x);

	const version = CATALOGO_VERSION + (aj.version ? '+' + aj.version : '');

	// ── Índices ──
	function terminosDeTexto(): { terminos: Termino[]; excluir: string[] } {
		const terminos: Termino[] = [];
		const excluir = new Set<string>();
		for (const r of registros) {
			const g = reglaDe(r);
			const ctx = [...(CTX_POR_TIPO[r.tipo] ?? CTX_CAMPO), ...(g.contexto ?? [])];
			const conCtx = new Set((ALIAS_CON_CONTEXTO[r.id] ?? []).map(n));
			for (const f of [r.nombre, ...r.alias, ...(g.frases ?? [])]) {
				const frase = n(f);
				terminos.push({ frase, id: r.id, modo: conCtx.has(frase) ? 'contexto' : g.modo, contexto: ctx, complemento: false });
			}
			for (const f of g.complemento ?? []) terminos.push({ frase: n(f), id: r.id, modo: 'nombre', contexto: ctx, complemento: true });
			for (const e of g.excluir ?? []) excluir.add(n(e));
		}
		for (const [clave, reg] of Object.entries(regiones)) {
			const id = 'region:' + clave;
			for (const f of reg.frases) terminos.push({ frase: n(f), id, modo: 'nombre', contexto: [], complemento: false });
			for (const f of reg.conContexto?.frases ?? []) terminos.push({ frase: n(f), id, modo: 'contexto', contexto: reg.conContexto!.contexto, complemento: false });
			for (const f of reg.complemento ?? []) terminos.push({ frase: n(f), id, modo: 'nombre', contexto: [], complemento: true });
			for (const e of reg.excluir ?? []) excluir.add(n(e));
		}
		for (const g of GRUPOS_AMBIGUOS) for (const e of g.excluir ?? []) excluir.add(n(e));
		for (const e of excluirExtra) excluir.add(n(e));
		for (const g of GRUPOS_AMBIGUOS) {
			if (g.ids.every((id) => !registroPorId.has(id))) continue;
			terminos.push({ frase: g.base, id: 'grupo:' + g.base, modo: g.conContexto ? 'contexto' : 'nombre', contexto: g.conContexto ? [...CTX_CAMPO, 'lago', 'tierra', 'ue', 'up'] : [], complemento: false });
		}
		// Más largas primero: «tia juana lago» gana sobre «tia juana»; «faja del orinoco» sobre «faja».
		const vistos = new Set<string>();
		const unicos = terminos.filter((t) => t.frase && !vistos.has(t.id + '|' + t.frase + '|' + t.complemento) && vistos.add(t.id + '|' + t.frase + '|' + t.complemento));
		unicos.sort((a, b) => b.frase.length - a.frase.length);
		return { terminos: unicos, excluir: [...excluir].filter(Boolean).sort((a, b) => b.length - a.length) };
	}
	const INDICE_TEXTO = terminosDeTexto();

	/** Región de un id (registro, región o grupo). Los grupos ambiguos sin región única devuelven null. */
	function regionDe(id: string): string | null {
		if (id.startsWith('region:')) return id.slice(7);
		if (id.startsWith('grupo:')) {
			const g = GRUPOS_AMBIGUOS.find((x) => 'grupo:' + x.base === id);
			const rs = new Set((g?.ids ?? []).map((i) => registroPorId.get(i)?.region).filter(Boolean));
			return rs.size === 1 ? [...rs][0] ?? null : null;
		}
		return registroPorId.get(id)?.region ?? null;
	}

	// ── 2. Evidencia en textos de experiencia ──
	/** Todos los lugares que un texto menciona con evidencia suficiente (sin solaparse: gana la frase más larga). */
	function lugaresEnTexto(texto: string): MencionLugar[] {
		let t = normalizar(texto);
		for (const e of INDICE_TEXTO.excluir) t = t.split(' ' + e + ' ').join(' # '.padEnd(e.length + 2, ' '));
		const ocupado: [number, number][] = [];
		const libre = (a: number, b: number) => ocupado.every(([x, y]) => b <= x || a >= y);
		const out: MencionLugar[] = [];
		for (const term of INDICE_TEXTO.terminos) {
			const aguja = ' ' + term.frase + ' ';
			let desde = 0;
			for (;;) {
				const i = t.indexOf(aguja, desde);
				if (i < 0) break;
				desde = i + 1;
				const a = i + 1, b = i + 1 + term.frase.length;
				if (!libre(a, b)) continue;
				if (term.modo === 'contexto') {
					if (!tieneContexto(t.slice(0, i).trim().split(' '), term.contexto)) continue;
				}
				ocupado.push([a, b]);
				out.push({ id: term.id, frase: term.frase, nivel: term.id.startsWith('grupo:') ? 'sin_precisar' : 'exacto', complemento: term.complemento, posicion: a });
			}
		}
		return out.sort((x, y) => x.posicion - y.posicion);
	}

	// ── 1. Lugar que pide el usuario ──
	const estadosDeRegion = (clave: string) =>
		estadosSede[clave] ?? [...new Set([...(estadosExtraRegion[clave] ?? []), ...registros.filter((r) => r.region === clave).flatMap((r) => r.estados)])];

	interface EntradaConsulta { frase: string; lugar: Omit<LugarResuelto, 'texto' | 'corregido'>; tolerante: boolean }
	function entradasDeConsulta(): EntradaConsulta[] {
		const e: EntradaConsulta[] = [];
		for (const [clave, reg] of Object.entries(regiones))
			for (const f of reg.consulta) e.push({ frase: n(f), lugar: { tipo: 'region', id: 'region:' + clave, nombre: reg.nombre, estados: estadosDeRegion(clave) }, tolerante: true });
		for (const r of registros) {
			const g = reglaDe(r);
			const complementos = new Set((g.complemento ?? []).map(n));
			const textos = soloTexto[r.id] ?? new Set<string>();
			for (const f of [r.nombre, ...r.alias, ...(g.frases ?? []), ...(g.complemento ?? []), ...(soloConsulta[r.id] ?? [])]) {
				const frase = n(f);
				if (textos.has(frase)) continue;
				// En la consulta, los nombres que piden contexto en los textos solo se leen con «campo», «bloque», etc.
				// Los complementos (METOR, FertiNitro) son nombres propios inequívocos; «Jose» suelto también (decisión 3).
				const suelto = complementos.has(frase) || (ALIAS_SUELTOS_EN_CONSULTA[r.id] ?? []).includes(frase) || (soloConsulta[r.id] ?? []).map(n).includes(frase);
				const conCtx = !suelto && (g.modo === 'contexto' || (ALIAS_CON_CONTEXTO[r.id] ?? []).includes(frase));
				const lugar = { tipo: 'registro' as const, id: r.id, nombre: r.nombre, estados: r.estados, ...(r.contexto ? { nota: r.contexto } : {}) };
				if (!conCtx) e.push({ frase, lugar, tolerante: frase.length >= 5 });
				for (const c of [...(CTX_POR_TIPO[r.tipo] ?? CTX_CAMPO), ...(g.contexto ?? [])]) e.push({ frase: c + ' ' + frase, lugar, tolerante: false });
			}
		}
		for (const g of GRUPOS_AMBIGUOS) {
			const vivos = g.ids.filter((id) => registroPorId.has(id));
			if (!vivos.length) continue;
			const opciones = vivos.map((id) => ({ id, nombre: registroPorId.get(id)!.nombre }));
			e.push({ frase: g.base, lugar: { tipo: 'grupo', id: 'grupo:' + g.base, nombre: g.base.replace(/\b\w/g, (c) => c.toUpperCase()), estados: ['Zulia'], opciones }, tolerante: false });
		}
		for (const a of AREAS_FAJA)
			for (const c of ['bloque', 'area', 'division'])
				e.push({ frase: c + ' ' + a, lugar: { tipo: 'area_faja', id: 'area:' + a, nombre: 'Área ' + a.replace(/\b\w/g, (x) => x.toUpperCase()) + ' (Faja)', estados: ESTADOS_AREA_FAJA[a] }, tolerante: false });
		for (const a of ['boyaca', 'junin', 'ayacucho'])
			e.push({ frase: a, lugar: { tipo: 'area_faja', id: 'area:' + a, nombre: 'Área ' + a.replace(/\b\w/g, (x) => x.toUpperCase()) + ' (Faja)', estados: ESTADOS_AREA_FAJA[a] }, tolerante: false });
		for (const s of ESTADOS) {
			const lugar = { tipo: 'estado' as const, id: 'estado:' + s, nombre: NOMBRE_ESTADO[s], estados: [NOMBRE_ESTADO[s]] };
			e.push({ frase: 'estado ' + s, lugar, tolerante: false }, { frase: 'edo ' + s, lugar, tolerante: false });
			if (s !== 'carabobo') e.push({ frase: s, lugar, tolerante: s.length >= 6 });
		}
		for (const p of PENDIENTES)
			e.push({ frase: n(p.nombre), lugar: { tipo: 'pendiente', id: 'pendiente:' + n(p.nombre), nombre: p.nombre, estados: [], nota: p.razon }, tolerante: false });
		if (regiones.Faja)
			e.push({ frase: 'zuata', lugar: { tipo: 'region', id: 'region:Faja', nombre: regiones.Faja.nombre, estados: estadosDeRegion('Faja'), nota: 'Zuata: zona de la Faja (área Junín); el campo Zuata Principal está pendiente de reconciliar' }, tolerante: false });
		return e.filter((x) => x.frase).sort((a, b) => b.frase.length - a.frase.length);
	}
	const ENTRADAS_CONSULTA = entradasDeConsulta();
	/** Frases que en la consulta tampoco son lugares del catálogo («San José», «faja transportadora»). */
	const EXCLUIR_CONSULTA = INDICE_TEXTO.excluir.map((e) => e.split(' '));

	function resolverLugar(consulta: string): ResolucionLugar {
		const t = normalizar(consulta);
		const palabras = t.trim().split(' ').filter(Boolean);
		const usadas = new Array(palabras.length).fill(false);
		const lugares: LugarResuelto[] = [];
		const ambiguos: ResolucionLugar['ambiguos'] = [];
		const agregar = (l: LugarResuelto) => { if (!lugares.some((x) => x.id === l.id)) lugares.push(l); };

		for (const ex of EXCLUIR_CONSULTA)
			for (let i = 0; i + ex.length <= palabras.length; i++)
				if (palabras.slice(i, i + ex.length).join(' ') === ex.join(' ')) usadas.fill(true, i, i + ex.length);
		// Frases exactas (más largas primero), sin solaparse.
		for (const en of ENTRADAS_CONSULTA) {
			const largo = en.frase.split(' ').length;
			for (let i = 0; i + largo <= palabras.length; i++) {
				if (usadas.slice(i, i + largo).some(Boolean)) continue;
				if (palabras.slice(i, i + largo).join(' ') !== en.frase) continue;
				usadas.fill(true, i, i + largo);
				agregar({ ...en.lugar, texto: en.frase });
			}
		}
		// «Carabobo» sin «estado» ni «bloque»: estado o área de la Faja (C08, C09). «Centro» suelto no se resuelve (C07).
		palabras.forEach((p, i) => {
			if (usadas[i] || p !== 'carabobo') return;
			usadas[i] = true;
			ambiguos.push({ texto: 'carabobo', opciones: [{ id: 'estado:carabobo', nombre: 'Estado Carabobo' }, { id: 'area:carabobo', nombre: 'Área Carabobo (Faja)' }] });
		});
		// Erratas, palabra por palabra.
		palabras.forEach((p, i) => {
			if (usadas[i] || p.length < 4) return;
			const en = ENTRADAS_CONSULTA.find((x) => x.tolerante && seParece(p, x.frase));
			if (!en) return;
			usadas[i] = true;
			agregar({ ...en.lugar, texto: p, corregido: en.frase });
		});
		for (const l of lugares) if (l.tipo === 'grupo' && l.opciones) ambiguos.push({ texto: l.texto, opciones: l.opciones });
		return { lugares, ambiguos, version };
	}

	// ── Evidencia contra un objetivo resuelto ──
	/** ¿El texto de una experiencia prueba trabajo en el lugar pedido? Una región la prueba cualquiera de sus registros. */
	function evidenciaLugar(texto: string, objetivo: LugarResuelto): EvidenciaLugar {
		const ms = lugaresEnTexto(texto);
		const ok = (nivel: EvidenciaLugar['nivel'], sel: MencionLugar[]) => ({ coincide: sel.length > 0, nivel: sel.length ? nivel : null, menciones: sel });
		switch (objetivo.tipo) {
			case 'registro': {
				const exact = ms.filter((m) => m.id === objetivo.id);
				if (exact.length) return ok('exacto', exact);
				const grupo = GRUPOS_AMBIGUOS.find((g) => g.ids.includes(objetivo.id));
				return ok('sin_precisar', grupo ? ms.filter((m) => m.id === 'grupo:' + grupo.base) : []);
			}
			case 'grupo': {
				const g = GRUPOS_AMBIGUOS.find((x) => 'grupo:' + x.base === objetivo.id)!;
				const exact = ms.filter((m) => g.ids.includes(m.id));
				return exact.length ? ok('exacto', exact) : ok('sin_precisar', ms.filter((m) => m.id === objetivo.id));
			}
			case 'region': {
				const clave = objetivo.id.slice(7);
				return ok('region', ms.filter((m) => regionDe(m.id) === clave));
			}
			case 'area_faja': {
				const a = objetivo.id.slice(5);
				return ok('exacto', ms.filter((m) => m.id === 'region:Faja' && m.frase === a || (regionDe(m.id) === 'Faja' && n(registroPorId.get(m.id)?.contexto ?? '').includes(a)) || n(registroPorId.get(m.id)?.nombre ?? '').startsWith(a)));
			}
			default:
				// Estados y pendientes no se prueban con experiencias: la sede no acredita trabajo (C02, C19).
				return { coincide: false, nivel: null, menciones: [] };
		}
	}

	// ── Apoyo para el filtro del Worker ──
	/** ¿Este término (de un texto) puede probar el objetivo? Misma relación que usa evidenciaLugar. */
	function terminoSirve(id: string, objetivo: LugarResuelto): boolean {
		switch (objetivo.tipo) {
			case 'registro': {
				const g = GRUPOS_AMBIGUOS.find((x) => x.ids.includes(objetivo.id));
				return id === objetivo.id || (!!g && id === 'grupo:' + g.base);
			}
			case 'grupo': {
				const g = GRUPOS_AMBIGUOS.find((x) => 'grupo:' + x.base === objetivo.id);
				return id === objetivo.id || (!!g && g.ids.includes(id));
			}
			case 'region':
				return regionDe(id) === objetivo.id.slice(7);
			case 'area_faja':
				return regionDe(id) === 'Faja';
			default:
				return false;
		}
	}
	return {
		version,
		resolverLugar,
		lugaresEnTexto,
		evidenciaLugar,
		regionDe,
		/**
		 * Frases (normalizadas) que un texto debe contener para PODER probar el objetivo: sirven para prefiltrar en SQL.
		 * La decisión final (contexto, exclusiones, frase más larga) la toma evidenciaLugar sobre el texto completo.
		 */
		frasesObjetivo: (objetivo) => [...new Set(INDICE_TEXTO.terminos.filter((t) => terminoSirve(t.id, objetivo)).map((t) => t.frase))],
		/** Estados (normalizados) del registro de una mención; vacío para regiones y grupos sin registro único. */
		estadosDeMencion: (id) => {
			const r = registroPorId.get(id);
			if (r) return r.estados.map(n);
			if (id.startsWith('grupo:')) return ['zulia'];
			return [];
		},
		/** Nombre legible de una mención (registro, región o grupo). */
		nombreDe: (id) => {
			if (id.startsWith('region:')) return regiones[id.slice(7)]?.nombre ?? id.slice(7);
			if (id.startsWith('grupo:')) return id.slice(6).replace(/\b\w/g, (c) => c.toUpperCase()) + ' (sin precisar Tierra o Lago)';
			return registroPorId.get(id)?.nombre ?? id;
		},
		/** ¿La mención es solo el nombre genérico de la región («la Faja», «Oriente»), sin campo, bloque, área ni empresa? */
		esMencionGenerica: (m) => {
			if (!m.id.startsWith('region:') || m.complemento) return false;
			return (regiones[m.id.slice(7)]?.frases ?? []).map(n).includes(m.frase);
		},
		inventario: () => ({
			registros: registros.map((r) => ({ id: r.id, nombre: r.nombre, region: r.region, estados: r.estados, tipo: r.tipo })),
			regiones: Object.entries(regiones).map(([k, r]) => ({ id: 'region:' + k, nombre: r.nombre, estados: estadosDeRegion(k) })),
		}),
	};
}

// ── Mapa base (sin ajustes): lo que usan producción y las pruebas de TASK-0040 ──
export const MAPA_BASE: Mapa = crearMapa();
export const resolverLugar = (consulta: string) => MAPA_BASE.resolverLugar(consulta);
export const lugaresEnTexto = (texto: string) => MAPA_BASE.lugaresEnTexto(texto);
export const evidenciaLugar = (texto: string, objetivo: LugarResuelto) => MAPA_BASE.evidenciaLugar(texto, objetivo);
export const frasesObjetivo = (objetivo: LugarResuelto) => MAPA_BASE.frasesObjetivo(objetivo);
export const estadosDeMencion = (id: string) => MAPA_BASE.estadosDeMencion(id);
export const nombreDe = (id: string) => MAPA_BASE.nombreDe(id);
export const esMencionGenerica = (m: MencionLugar) => MAPA_BASE.esMencionGenerica(m);
export const regionDe = (id: string) => MAPA_BASE.regionDe(id);
