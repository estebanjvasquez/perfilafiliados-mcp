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
import { resolverLugar, evidenciaLugar, frasesObjetivo, estadosDeMencion, nombreDe, normalizar, CATALOGO_VERSION, type LugarResuelto, type ResolucionLugar } from './lugares.ts';

type Sql = ReturnType<typeof getSql>;
type Nivel = 'exacto' | 'region' | 'sin_precisar';

export interface EvidenciaEmpresa {
	/** Lugar que prueba (nombre legible del registro o la región mencionados). */
	lugar: string;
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
export function clasificarLugar(texto: string) {
	const res = resolverLugar(texto);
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
		version: CATALOGO_VERSION,
	};
	return { meta, objetivos, estados: estados.map((l) => normalizar(l.nombre).trim()), ciudad };
}

const ACENTOS: Record<string, string> = { a: 'aáàäâ', e: 'eéèëê', i: 'iíìïî', o: 'oóòöô', u: 'uúùüû', n: 'nñ', c: 'cç' };
const SEP = '[^a-z0-9áàäâéèëêíìïîóòöôúùüûñç]';
/** Fragmento del texto original alrededor de la frase normalizada (sin tildes, separadores libres). */
export function fragmentoDe(texto: string, frase: string): string {
	const limpio = String(texto ?? '').replace(/\s+/g, ' ').trim();
	const patron = frase.split(' ').map((w) => [...w].map((ch) => (ACENTOS[ch] ? '[' + ACENTOS[ch] + ']' : ch)).join('')).join(SEP + '+');
	const m = new RegExp('(^|' + SEP + ')(' + patron + ')(?=' + SEP + '|$)', 'iu').exec(limpio);
	if (!m || limpio.length <= 220) return limpio.slice(0, 220);
	const ini = m.index + m[1].length;
	let a = Math.max(0, ini - 80);
	let b = Math.min(limpio.length, ini + m[2].length + 130);
	if (a > 0) { const sp = limpio.indexOf(' ', a); a = sp > 0 && sp < ini ? sp + 1 : a; }
	if (b < limpio.length) { const sp = limpio.lastIndexOf(' ', b); b = sp > ini + m[2].length ? sp : b; }
	return (a > 0 ? '… ' : '') + limpio.slice(a, b).trim() + (b < limpio.length ? ' …' : '');
}

/** Evidencia por empresa a partir de filas de experiencia (sin base de datos: la usan el Worker y las pruebas). */
export function evidenciaPorEmpresa(
	filas: { id: number; empresa_id: number; descripcion: string }[],
	objetivos: LugarResuelto[],
	estados: string[]
): Map<string, EvidenciaEmpresa> {
	const out = new Map<string, EvidenciaEmpresa>();
	for (const f of filas) {
		const textoN = normalizar(f.descripcion);
		let mejor: { nivel: Nivel; id: string; frase: string } | null = null;
		for (const o of objetivos) {
			const ev = evidenciaLugar(f.descripcion, o);
			if (!ev.coincide || !ev.nivel) continue;
			// Región o campo + estado (C02): el registro mencionado está en ese estado o el texto nombra el estado.
			const menciones = estados.length
				? ev.menciones.filter((m) => estadosDeMencion(m.id).some((e) => estados.includes(e)) || estados.some((e) => textoN.includes(' ' + e + ' ')))
				: ev.menciones;
			if (!menciones.length) continue;
			if (!mejor || RANGO[ev.nivel] > RANGO[mejor.nivel]) mejor = { nivel: ev.nivel, id: menciones[0].id, frase: menciones[0].frase };
		}
		if (!mejor) continue;
		const clave = String(f.empresa_id);
		const prev = out.get(clave);
		const nueva: EvidenciaEmpresa = { lugar: nombreDe(mejor.id), nivel: mejor.nivel, experiencia_id: f.id, fragmento: fragmentoDe(f.descripcion, mejor.frase), experiencias: (prev?.experiencias ?? 0) + 1 };
		if (!prev || RANGO[nueva.nivel] > RANGO[prev.nivel]) out.set(clave, nueva);
		else prev.experiencias = nueva.experiencias;
	}
	return out;
}

/** Plan completo: en modo experiencia lee las experiencias que PUEDEN probar el lugar (prefiltro en SQL). */
export async function planificarLugar(sql: Sql, texto: string): Promise<PlanLugar> {
	const { meta, objetivos, estados, ciudad } = clasificarLugar(texto);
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
	const frases = [...new Set(objetivos.flatMap(frasesObjetivo))];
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
	const evidencia = evidenciaPorEmpresa(filas, objetivos, estados);
	meta.empresas_con_evidencia = evidencia.size;
	return { meta, acepta: (row) => evidencia.has(String(row.id)), evidencia, ids: [...evidencia.keys()] };
}
