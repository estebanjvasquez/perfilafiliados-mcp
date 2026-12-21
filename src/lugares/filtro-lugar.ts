// TASK-0040: parámetro `lugar` de search_empresas.
//
// El lugar que escribe el usuario se resuelve con el mapa (lugares.ts) y decide cómo se filtra:
//   - región, campo, bloque, refinería o complejo → empresas con EVIDENCIA en sus experiencias (texto de
//     empresa_experiencias). La sede nunca prueba trabajo en un campo (casos C02, C05 y C10 del catálogo);
//   - estado → sede (estado de la dirección de la empresa), como el parámetro `ciudad`;
//   - texto que el mapa no reconoce (p. ej. «Maracaibo») → sede por ciudad o estado, igual que `ciudad`;
//   - ambiguo de verdad («Carabobo»: estado o área de la Faja) → no se busca: se devuelven las opciones;
//   - pendiente del catálogo (Zuata Principal) → no se busca: se explica.
// Región o campo + estado («la Faja en Monagas», C02): la experiencia debe probar los dos (el registro mencionado
// está en ese estado o el texto nombra el estado).
//
// Sin dependencias del Worker en tiempo de ejecución (solo tipos): node lo puede probar quitando los tipos.
import type { getSql } from '../db';
import { normalizar, MAPA_BASE, type Mapa, type LugarResuelto, type ResolucionLugar, type MencionLugar } from './lugares.ts';

type Sql = ReturnType<typeof getSql>;
type Nivel = 'exacto' | 'region' | 'sin_precisar';

export interface EvidenciaEmpresa {
	/** Lugar que prueba (nombre legible del registro o la región mencionados). */
	lugar: string;
	/** La mención tal como está escrita en la experiencia («Petrocedeño», «División Ayacucho», «Faja»). */
	mencion: string;
	/** false si solo nombra la región («la Faja») sin campo, bloque, área ni empresa mixta. */
	especifico: boolean;
	/** Cliente que nombra la experiencia («para quién»), si consta. */
	cliente: string | null;
	/** La experiencia describe la operación de un campo o bloque, o la participación en una empresa mixta. */
	opera: boolean;
	nivel: Nivel;
	experiencia_id: number;
	/** Fragmento de la experiencia alrededor de la mención. */
	fragmento: string;
	/** Cuántas experiencias de la empresa lo prueban. */
	experiencias: number;
}

export interface MetaLugar {
	texto: string;
	modo: 'experiencia' | 'sede' | 'ambiguo' | 'pendiente';
	lugares: { tipo: LugarResuelto['tipo']; id: string; nombre: string; estados: string[]; corregido?: string; nota?: string }[];
	/** Opciones cuando el lugar tiene más de un sentido (modo ambiguo) o es un topónimo sin precisar (Tía Juana). */
	ambiguos: ResolucionLugar['ambiguos'];
	/** true si el lugar dejó 0 resultados y se muestran los de todo el país (lo completa search_empresas). */
	respaldo: boolean;
	/** Empresas activas con evidencia en el lugar (modo experiencia), antes de cruzar con la consulta. */
	empresas_con_evidencia: number | null;
	version: string;
	/** Consulta de operadoras («operadores de la Faja»): operadoras verificadas primero y contratistas aparte. */
	rol?: 'operadoras';
	operadoras_verificadas?: number;
	/** Empresas activas del sector Operadores en todo el directorio. */
	operadoras_directorio?: number;
	/** Contratistas con trabajos documentados en el lugar (antes del corte). */
	contratistas_total?: number | null;
	/** El mapa no reconoció el lugar y no hay empresas con sede allí: se buscó como texto libre. */
	como_texto?: boolean;
	/** Estados de la región pedida cuya sede también cuenta (nombres con tilde); vacío si no aplica. */
	estados_sede?: string[];
	/** Empresas activas con sede en esos estados y sin trabajos documentados en el lugar (antes de cruzar con la consulta). */
	empresas_solo_sede?: number | null;
	/** Operadoras del sector con sede en los estados de la región (sin evidencia de operar allí). */
	operadoras_sede_region?: number;
}

const VACIAS_OPERADORAS = new Set(['empresas', 'empresa', 'petroleras', 'petrolera', 'petroleros', 'las', 'los', 'la', 'el', 'de', 'del', 'que', 'en', 'cuales', 'quienes', 'son']);
const PALABRAS_OPERADORAS = new Set(['operadores', 'operadoras', 'operador', 'operadora', 'operan', 'opera', 'explotan', 'explota', 'explotacion']);
/** ¿La consulta pide operadoras («operadores», «empresas operadoras», «quiénes explotan»)? */
export function esConsultaOperadoras(query: string | undefined): boolean {
	const ws = normalizar(query ?? '').trim().split(' ').filter((w) => w && !VACIAS_OPERADORAS.has(w));
	return ws.length > 0 && ws.every((w) => PALABRAS_OPERADORAS.has(w));
}

export interface PlanLugar {
	meta: MetaLugar;
	/** Condición de fila (null en los modos que no buscan). Se aplica en JS para poder usar el respaldo. */
	acepta: ((row: { id: number | string; city_name?: string | null; state_name?: string | null }) => boolean) | null;
	evidencia: Map<string, EvidenciaEmpresa> | null;
	/** Ids con evidencia (modo experiencia), para acotar en SQL cuando no hay texto libre. */
	ids: string[] | null;
	/** Modo sede: estados (normalizados) o, si el mapa no reconoció el lugar, el texto como ciudad. */
	sede?: { estados: string[]; ciudad: string } | null;
	/**
	 * Región pedida (decisión del propietario, 2026-12-18): también cuentan las empresas con SEDE en los estados de sus
	 * campos, marcadas aparte (la sede no prueba trabajo allí). Estados normalizados y nombres con tilde.
	 */
	sedeRegion?: { estados: string[]; nombres: string[]; region: string } | null;
	/** Nombre con tilde del estado de la sede si está en los estados de la región pedida; si no, null. */
	sedeEn?: (row: { state_name?: string | null }) => string | null;
}

const BUSCAN = new Set(['registro', 'region', 'grupo', 'area_faja']);
const RANGO: Record<Nivel, number> = { exacto: 3, region: 2, sin_precisar: 1 };
/** Palabras de relleno que el agente puede dejar en `lugar` («en la zona de Maracaibo»). */
const RELLENO = new Set(['en', 'el', 'la', 'los', 'las', 'de', 'del', 'zona', 'area', 'region', 'sector', 'ciudad', 'estado', 'edo', 'por', 'para']);

/** Quita el relleno solo al principio: «en la zona de Maracaibo» → «maracaibo»; «Puerto La Cruz» queda igual. */
function sinRelloInicial(palabras: string[]): string[] {
	let i = 0;
	while (i < palabras.length - 1 && RELLENO.has(palabras[i])) i++;
	return palabras.slice(i);
}

/** Resolución sin tocar la base de datos: decide el modo y si hace falta buscar. */
/** `mapa`: el del perfil de prueba con los ajustes del configurador (TASK-0041); por omisión, el de TASK-0040. */
export function clasificarLugar(texto: string, mapa: Mapa = MAPA_BASE) {
	const res = mapa.resolverLugar(texto);
	const objetivos = res.lugares.filter((l) => BUSCAN.has(l.tipo));
	const estados = res.lugares.filter((l) => l.tipo === 'estado');
	const pendientes = res.lugares.filter((l) => l.tipo === 'pendiente');
	// Los topónimos sin precisar (Tía Juana) se buscan igual: aparecen como «sin precisar» (decisión 6).
	const ambiguosReales = res.ambiguos.filter((a) => !res.lugares.some((l) => l.tipo === 'grupo' && l.texto === a.texto));
	const modo: MetaLugar['modo'] = objetivos.length ? 'experiencia' : ambiguosReales.length ? 'ambiguo' : estados.length ? 'sede' : pendientes.length ? 'pendiente' : 'sede';
	const ciudad = !objetivos.length && !estados.length && !ambiguosReales.length && !pendientes.length
		? sinRelloInicial(normalizar(texto).trim().split(' ').filter(Boolean)).join(' ')
		: '';
	const meta: MetaLugar = {
		texto,
		modo,
		lugares: res.lugares.map((l) => ({ tipo: l.tipo, id: l.id, nombre: l.nombre, estados: l.estados, ...(l.corregido ? { corregido: l.corregido } : {}), ...(l.nota ? { nota: l.nota } : {}) })),
		ambiguos: modo === 'ambiguo' ? ambiguosReales : res.ambiguos,
		respaldo: false,
		empresas_con_evidencia: null,
		version: mapa.version,
	};
	return { meta, objetivos, estados: estados.map((l) => normalizar(l.nombre).trim()), ciudad };
}

const ACENTOS: Record<string, string> = { a: 'aáàäâ', e: 'eéèëê', i: 'iíìïî', o: 'oóòöô', u: 'uúùüû', n: 'nñ', c: 'cç' };
const SEP = '[^a-z0-9áàäâéèëêíìïîóòöôúùüûñç]';
/** Primera aparición de la frase normalizada en el texto original (sin tildes, separadores libres). */
function buscarEnOriginal(limpio: string, frase: string): { indice: number; texto: string } | null {
	const patron = frase.split(' ').map((w) => [...w].map((ch) => (ACENTOS[ch] ? '[' + ACENTOS[ch] + ']' : ch)).join('')).join(SEP + '+');
	const m = new RegExp('(^|' + SEP + ')(' + patron + ')(?=' + SEP + '|$)', 'iu').exec(limpio);
	return m ? { indice: m.index + m[1].length, texto: m[2] } : null;
}
/** Fragmento del texto original alrededor de la frase normalizada. */
export function fragmentoDe(texto: string, frase: string): string {
	const limpio = String(texto ?? '').replace(/\s+/g, ' ').trim();
	const m = buscarEnOriginal(limpio, frase);
	if (!m || limpio.length <= 220) return limpio.slice(0, 220);
	const ini = m.indice;
	let a = Math.max(0, ini - 80);
	let b = Math.min(limpio.length, ini + m.texto.length + 130);
	if (a > 0) { const sp = limpio.indexOf(' ', a); a = sp > 0 && sp < ini ? sp + 1 : a; }
	if (b < limpio.length) { const sp = limpio.lastIndexOf(' ', b); b = sp > ini + m.texto.length ? sp : b; }
	return (a > 0 ? '… ' : '') + limpio.slice(a, b).trim() + (b < limpio.length ? ' …' : '');
}

/**
 * Clientes que una experiencia puede nombrar («para quién»): PDVSA, sus filiales y empresas mixtas, operadoras y
 * plantas del catálogo. Se toma el primero que aparece en el texto. «Total» y «Eni» se omiten: son palabras comunes
 * o siglas ambiguas en estos textos.
 */
const CLIENTES: [string, string][] = [
	['pdvsa gas', 'PDVSA Gas'], ['pdvsa', 'PDVSA'], ['petroleos de venezuela', 'PDVSA'], ['pequiven', 'Pequiven'],
	['petropiar', 'Petropiar'], ['petrocedeno', 'Petrocedeño'], ['petromonagas', 'Petromonagas'], ['sinovensa', 'Sinovensa'],
	['petro san felix', 'Petro San Félix'], ['petrosanfelix', 'Petro San Félix'], ['petromacareo', 'Petromacareo'],
	['petroindependencia', 'Petroindependencia'], ['petrojunin', 'Petrojunín'], ['petrocarabobo', 'Petrocarabobo'],
	['petrourica', 'Petrourica'], ['petromiranda', 'Petromiranda'], ['petrozamora', 'Petrozamora'], ['petroboscan', 'Petroboscán'],
	['petroquiriquire', 'Petroquiriquire'], ['petroperija', 'Petroperijá'], ['petrourdaneta', 'Petrourdaneta'], ['petrowarao', 'Petrowarao'],
	['petrocabimas', 'Petrocabimas'], ['petroregional del lago', 'Petroregional del Lago'], ['baripetrol', 'Baripetrol'],
	['chevron', 'Chevron'], ['repsol', 'Repsol'], ['cnpc', 'CNPC'], ['rosneft', 'Rosneft'], ['equinor', 'Equinor'], ['statoil', 'Statoil'],
	['shell', 'Shell'], ['ongc', 'ONGC'], ['metor', 'METOR'], ['fertinitro', 'FertiNitro'], ['superoctanos', 'Superoctanos'],
	['cardon iv s a', 'Cardón IV, S.A.'],
];
export function clienteDe(texto: string): string | null {
	const t = normalizar(texto);
	let mejor: { i: number; nombre: string } | null = null;
	for (const [frase, nombre] of CLIENTES) {
		const i = t.indexOf(' ' + frase + ' ');
		if (i >= 0 && (!mejor || i < mejor.i)) mejor = { i, nombre };
	}
	return mejor?.nombre ?? null;
}
/**
 * ¿La experiencia describe la OPERACIÓN de un campo, bloque o yacimiento, o la participación en una empresa mixta?
 * («operación del campo», «operadora del bloque», «socio de la empresa mixta»). Construir, mantener o suministrar
 * dentro de un campo no es operarlo: eso es trabajo de contratista.
 */
const OPERA = / (operacion|operaciones|operadora|operador|opera|operamos|operar|explotacion|explota) (del |de la |de los |de las |de |en el |en la |en los |el |la |los )?(campo|campos|bloque|bloques|yacimiento|yacimientos) | (socio|socia|accionista|participacion accionaria) (de |en )?(la |las )?(empresa mixta|empresas mixtas) /g;
/** Si antes de la frase hay «gerencia de», «apoyo a» o «para», es un servicio a la operación, no la operación. */
const AL_SERVICIO = / (gerencia|gerencias|apoyo|soporte|para|servicio|servicios|suministro) (a |de |la |las |el |los |a la |de la |a las |de las |al |del )?$/;
export function pruebaOperacion(texto: string): boolean {
	const t = normalizar(texto);
	for (const m of t.matchAll(OPERA)) if (!AL_SERVICIO.test(t.slice(Math.max(0, m.index - 30), m.index + 1))) return true;
	return false;
}

/** Evidencia por empresa a partir de filas de experiencia (sin base de datos: la usan el Worker y las pruebas). */
export function evidenciaPorEmpresa(
	filas: { id: number; empresa_id: number; descripcion: string }[],
	objetivos: LugarResuelto[],
	estados: string[],
	mapa: Mapa = MAPA_BASE
): Map<string, EvidenciaEmpresa> {
	const { evidenciaLugar, estadosDeMencion, esMencionGenerica, nombreDe } = mapa;
	const out = new Map<string, EvidenciaEmpresa>();
	// Orden de preferencia de la evidencia de una empresa: prueba operación, menciona un campo o bloque concreto, nivel.
	const peso = (e: EvidenciaEmpresa) => (e.opera ? 100 : 0) + (e.especifico ? 10 : 0) + RANGO[e.nivel];
	for (const f of filas) {
		const textoN = normalizar(f.descripcion);
		let mejor: { nivel: Nivel; mencion: MencionLugar } | null = null;
		for (const o of objetivos) {
			const ev = evidenciaLugar(f.descripcion, o);
			if (!ev.coincide || !ev.nivel) continue;
			// Región o campo + estado (C02): el registro mencionado está en ese estado o el texto nombra el estado.
			const menciones = estados.length
				? ev.menciones.filter((m) => estadosDeMencion(m.id).some((e) => estados.includes(e)) || estados.some((e) => textoN.includes(' ' + e + ' ')))
				: ev.menciones;
			if (!menciones.length) continue;
			// Dentro de una experiencia, primero la mención concreta (campo, bloque, empresa mixta) que la genérica («la Faja»).
			const m = menciones.find((x) => !esMencionGenerica(x)) ?? menciones[0];
			if (!mejor || RANGO[ev.nivel] > RANGO[mejor.nivel] || (esMencionGenerica(mejor.mencion) && !esMencionGenerica(m))) mejor = { nivel: ev.nivel, mencion: m };
		}
		if (!mejor) continue;
		const limpio = String(f.descripcion ?? '').replace(/\s+/g, ' ').trim();
		const clave = String(f.empresa_id);
		const prev = out.get(clave);
		const nueva: EvidenciaEmpresa = {
			lugar: nombreDe(mejor.mencion.id),
			mencion: buscarEnOriginal(limpio, mejor.mencion.frase)?.texto ?? mejor.mencion.frase,
			especifico: !esMencionGenerica(mejor.mencion),
			nivel: mejor.nivel,
			experiencia_id: f.id,
			fragmento: fragmentoDe(f.descripcion, mejor.mencion.frase),
			cliente: clienteDe(f.descripcion),
			opera: pruebaOperacion(f.descripcion),
			experiencias: (prev?.experiencias ?? 0) + 1,
		};
		if (!prev || peso(nueva) > peso(prev)) out.set(clave, nueva);
		else prev.experiencias = nueva.experiencias;
	}
	return out;
}

/** Plan completo: en modo experiencia lee las experiencias que PUEDEN probar el lugar (prefiltro en SQL). */
export async function planificarLugar(
	sql: Sql,
	texto: string,
	/** TASK-0041: mapa con ajustes y si la sede en los estados de la región cuenta (interruptor del configurador). */
	opciones: { mapa?: Mapa; sedeRegion?: boolean } = {}
): Promise<PlanLugar> {
	const mapa = opciones.mapa ?? MAPA_BASE;
	const { meta, objetivos, estados, ciudad } = clasificarLugar(texto, mapa);
	if (meta.modo === 'ambiguo' || meta.modo === 'pendiente') return { meta, acepta: null, evidencia: null, ids: null };
	if (meta.modo === 'sede') {
		const enSede = (row: { city_name?: string | null; state_name?: string | null }) => {
			const st = normalizar(row.state_name ?? '');
			if (estados.length) return estados.some((e) => st.includes(' ' + e + ' '));
			if (!ciudad) return false;
			return normalizar(row.city_name ?? '').includes(' ' + ciudad + ' ') || st.includes(' ' + ciudad + ' ');
		};
		return { meta, acepta: enSede, evidencia: null, ids: null, sede: { estados, ciudad } };
	}
	const frases = [...new Set(objetivos.flatMap((o) => mapa.frasesObjetivo(o)))];
	// Las frases solo tienen [a-z0-9 ]: se pueden unir en una expresión regular sin escapar.
	const patron = ' (' + frases.join('|') + ') ';
	const filas = await sql<{ id: number; empresa_id: number; descripcion: string }[]>`
		select ex.id, ex.empresa_id, ex.descripcion
		from empresa_experiencias ex
		join empresas e on e.id = ex.empresa_id
		where e.status_id = 1
			and coalesce(ex.descripcion, '') <> ''
			and (' ' || regexp_replace(lower(unaccent(ex.descripcion)), '[^a-z0-9]+', ' ', 'g') || ' ') ~ ${patron}
		order by ex.id
	`;
	const evidencia = evidenciaPorEmpresa(filas, objetivos, estados, mapa);
	meta.empresas_con_evidencia = evidencia.size;
	// Región: también la sede en los estados de sus campos (decisión del propietario, 2026-12-18). Con un estado explícito
	// («la Faja en Monagas») solo ese estado. El Lago también suma la sede en Zulia (decisión del propietario, 2026-12-21,
	// sobre los casos C04 y C20 del catálogo); igual que en las demás regiones, va aparte y no cuenta como trabajo allí.
	const regiones = opciones.sedeRegion === false ? [] : objetivos.filter((o) => o.tipo === 'region');
	const nombres = [...new Set(regiones.flatMap((o) => o.estados))].filter((e) => !estados.length || estados.includes(normalizar(e).trim()));
	const sedeRegion = nombres.length ? { estados: nombres.map((e) => normalizar(e).trim()), nombres, region: regiones.map((o) => o.nombre).join(' y ') } : null;
	const sedeEn = (row: { state_name?: string | null }) => {
		if (!sedeRegion) return null;
		const st = normalizar(row.state_name ?? '');
		const i = sedeRegion.estados.findIndex((e) => st.includes(' ' + e + ' '));
		return i >= 0 ? sedeRegion.nombres[i] : null;
	};
	meta.estados_sede = sedeRegion?.nombres ?? [];
	return { meta, acepta: (row) => evidencia.has(String(row.id)) || !!sedeEn(row), evidencia, ids: [...evidencia.keys()], sedeRegion, sedeEn };
}
