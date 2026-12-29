// TASK-0041: configuración del buscador para el perfil de prueba de CIRA (configurador del panel).
//
// Solo cuando `search_empresas` recibe `perfil: "test"` (lo envía el flujo de CIRA Test). Sin perfil, nada de esto se
// lee y la búsqueda es la de siempre: producción no cambia.
//
// Origen de los datos (los escribe Laravel al aprobar una propuesta del configurador):
//   - `taxonomy_settings`, claves `cira_test.fuente.<lista>` (1 encendida, 0 apagada), `cira_test.peso.<lista>` (peso en
//     la fusión) y `cira_test.lugar.sede_region` (1: en una región también cuenta la sede en sus estados);
//   - `cira_config_ajustes` (perfil `test`, activos): ajustes del mapa de lugares, vocabulario de prueba y reglas del
//     agente.
// Se leen con una caché de 60 s por instancia del Worker. La vista previa del panel manda un borrador completo y no usa
// la caché ni la base de datos para la configuración.
import { z } from 'zod';
import type { getSql } from './db';
import { crearMapa, normalizar, type AjustesMapa, type Mapa } from './lugares/lugares.ts';

type Sql = ReturnType<typeof getSql>;

/** Fuentes que el configurador puede apagar o pesar (mismos nombres que `EvidenceList` en hybrid-search.ts). */
export const FUENTES = [
	'structured',
	'sector_focus',
	'name_typo',
	'lexical_experiencia',
	'lexical_taxonomy',
	'fulltext',
	'service',
	'experiencia',
	'taxonomy',
	'canonical_cpv',
	'canonical_related',
] as const;
export type Fuente = (typeof FUENTES)[number];

export interface ConfigBusqueda {
	perfil: 'test';
	/** Huella de la configuración (cambia con cada ajuste aprobado). */
	version: string;
	apagadas: Set<Fuente>;
	pesos: Partial<Record<Fuente, number>>;
	/** En una región, ¿cuenta también la sede en sus estados? (TASK-0040: sí). */
	sedeRegion: boolean;
	/** Vocabulario de prueba: si la consulta contiene `frase`, se buscan además los `equivalentes`. */
	equivalentes: { frase: string; equivalentes: string[] }[];
	/** Vocabulario de prueba: `frase` lleva a estas categorías CPV (como una relación aprobada de la taxonomía). */
	categorias: { frase: string; codigos: string[] }[];
	mapa: Mapa;
	reglas: { id: number | null; texto: string }[];
}

// ── Validación (los datos vienen de la base o del borrador del panel: nunca se confía a ciegas) ──
const texto = (max: number) => z.string().trim().min(1).max(max);
const frases = z.array(texto(80)).max(30);
const destino = z.string().regex(/^(region:[\p{L}\p{N} .\-]{1,40}|[A-Z0-9]{2,5}-[0-9A-Za-z]{1,8})$/u);
const AJUSTE = z.discriminatedUnion('tipo', [
	z.object({ area: z.literal('lugar'), tipo: z.literal('alias'), datos: z.object({ destino, frase: texto(80), uso: z.enum(['consulta', 'texto', 'ambos']).default('ambos') }) }),
	z.object({ area: z.literal('lugar'), tipo: z.literal('complemento'), datos: z.object({ destino, frase: texto(80) }) }),
	z.object({ area: z.literal('lugar'), tipo: z.literal('excluir'), datos: z.object({ frase: texto(80) }) }),
	z.object({ area: z.literal('lugar'), tipo: z.literal('modo'), datos: z.object({ destino, modo: z.enum(['nombre', 'contexto']) }) }),
	z.object({
		area: z.literal('lugar'),
		tipo: z.literal('registro'),
		datos: z.object({
			id: z.string().regex(/^T41-[0-9]{1,5}$/),
			region: texto(40),
			estados: frases,
			tipo: z.enum(['Campo', 'Bloque', 'Refinería', 'Complejo petroquímico', 'Planta', 'Terminal', 'Instalación']),
			nombre: texto(80),
			alias: frases.default([]),
			contexto: z.string().max(200).optional(),
			modo: z.enum(['nombre', 'contexto']).default('nombre'),
		}),
	}),
	z.object({
		area: z.literal('lugar'),
		tipo: z.literal('region'),
		datos: z.object({ clave: texto(40), nombre: texto(80), consulta: frases.min(1), frases: frases.default([]), estados: frases.default([]) }),
	}),
	z.object({ area: z.literal('lugar'), tipo: z.literal('estados_sede'), datos: z.object({ region: texto(40), estados: frases }) }),
	z.object({ area: z.literal('lugar'), tipo: z.literal('desactivar'), datos: z.object({ destino }) }),
	z.object({ area: z.literal('vocabulario'), tipo: z.literal('equivalente'), datos: z.object({ frase: texto(80), equivalentes: frases.min(1).max(5) }) }),
	z.object({
		area: z.literal('vocabulario'),
		tipo: z.literal('categoria'),
		datos: z.object({ frase: texto(80), codigos: z.array(z.string().regex(/^CPV-[0-9A-Z.]{2,20}$/)).min(1).max(10) }),
	}),
	z.object({ area: z.literal('regla'), tipo: z.literal('regla'), datos: z.object({ texto: texto(400) }) }),
]);
export type Ajuste = z.infer<typeof AJUSTE>;

/** Borrador completo que manda la vista previa del panel: misma forma que lo guardado. */
export const BORRADOR = z.object({
	fuentes: z.record(z.string(), z.boolean()).default({}),
	pesos: z.record(z.string(), z.number().min(0).max(10)).default({}),
	sede_region: z.boolean().default(true),
	ajustes: z.array(z.unknown()).max(500).default([]),
});
export type Borrador = z.infer<typeof BORRADOR>;

/** Límites de las reglas del agente: entran en las instrucciones del modelo, así que se acotan. */
export const MAX_REGLAS = 25;
export const MAX_CARACTERES_REGLAS = 4000;

function huella(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}

const mapas = new Map<string, Mapa>();
function mapaDe(ajustes: AjustesMapa): Mapa {
	const clave = ajustes.version ?? '';
	let m = mapas.get(clave);
	if (!m) {
		m = crearMapa(ajustes);
		mapas.set(clave, m);
		if (mapas.size > 4) mapas.delete(mapas.keys().next().value!);
	}
	return m;
}

/** Arma la configuración desde datos crudos (de la base o del borrador). Los ajustes inválidos se descartan y se cuentan. */
export function configDesde(datos: { fuentes: Record<string, boolean>; pesos: Record<string, number>; sede_region: boolean; ajustes: unknown[]; ids?: (number | null)[] }): ConfigBusqueda & { descartados: number } {
	const apagadas = new Set<Fuente>(FUENTES.filter((f) => datos.fuentes[f] === false));
	const pesos: Partial<Record<Fuente, number>> = {};
	for (const f of FUENTES) {
		const p = datos.pesos[f];
		if (typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 10) pesos[f] = p;
	}
	const aj: AjustesMapa = { alias: [], complementos: [], excluir: [], modo: [], registros: [], regiones: [], estados_sede: [], desactivar: [] };
	const equivalentes: ConfigBusqueda['equivalentes'] = [];
	const categorias: ConfigBusqueda['categorias'] = [];
	const reglas: ConfigBusqueda['reglas'] = [];
	let descartados = 0;
	const validos: Ajuste[] = [];
	datos.ajustes.forEach((crudo, i) => {
		const r = AJUSTE.safeParse(crudo);
		if (!r.success) {
			descartados++;
			return;
		}
		validos.push(r.data);
		const a = r.data;
		switch (a.tipo) {
			case 'alias': aj.alias!.push(a.datos); break;
			case 'complemento': aj.complementos!.push(a.datos); break;
			case 'excluir': aj.excluir!.push(a.datos.frase); break;
			case 'modo': aj.modo!.push(a.datos); break;
			case 'registro': aj.registros!.push(a.datos); break;
			case 'region': aj.regiones!.push(a.datos); break;
			case 'estados_sede': aj.estados_sede!.push(a.datos); break;
			case 'desactivar': aj.desactivar!.push(a.datos.destino); break;
			case 'equivalente': equivalentes.push({ frase: normalizar(a.datos.frase).trim(), equivalentes: a.datos.equivalentes }); break;
			case 'categoria': categorias.push({ frase: normalizar(a.datos.frase).trim(), codigos: a.datos.codigos }); break;
			case 'regla': if (reglas.length < MAX_REGLAS) reglas.push({ id: datos.ids?.[i] ?? null, texto: a.datos.texto }); break;
		}
	});
	const lugares = validos.filter((a) => a.area === 'lugar');
	aj.version = lugares.length ? huella(JSON.stringify(lugares)) : undefined;
	const version = huella(JSON.stringify([[...apagadas].sort(), pesos, datos.sede_region, validos]));
	return { perfil: 'test', version, apagadas, pesos, sedeRegion: datos.sede_region, equivalentes, categorias, mapa: mapaDe(aj), reglas, descartados };
}

const TTL_MS = 60_000;
let cache: { expira: number; config: ConfigBusqueda } | null = null;

export const configVigente = () => !!cache && cache.expira > Date.now();
/** Lee la configuración del perfil de prueba (caché de 60 s). Si las tablas no existen todavía, es la de siempre. */
export async function cargarConfig(sql: Sql, opciones: { sinCache?: boolean } = {}): Promise<ConfigBusqueda> {
	if (!opciones.sinCache && cache && cache.expira > Date.now()) return cache.config;
	const [filasSettings, filasAjustes] = await Promise.all([
		sql<{ key: string; value: number }[]>`select key, value from taxonomy_settings where key like 'cira_test.%'`.catch(() => []),
		sql<{ id: number; area: string; tipo: string; datos: unknown }[]>`
			select id, area, tipo, datos from cira_config_ajustes where perfil = 'test' and activo order by id
		`.catch(() => []),
	]);
	const fuentes: Record<string, boolean> = {};
	const pesos: Record<string, number> = {};
	let sede = true;
	for (const { key, value } of filasSettings) {
		const v = Number(value);
		if (key.startsWith('cira_test.fuente.')) fuentes[key.slice(17)] = v !== 0;
		else if (key.startsWith('cira_test.peso.')) pesos[key.slice(15)] = v;
		else if (key === 'cira_test.lugar.sede_region') sede = v !== 0;
	}
	const filas = filasAjustes.map((r) => ({ area: r.area, tipo: r.tipo, datos: typeof r.datos === 'string' ? JSON.parse(r.datos) : r.datos }));
	const config = configDesde({ fuentes, pesos, sede_region: sede, ajustes: filas, ids: filasAjustes.map((r) => Number(r.id)) });
	cache = { expira: Date.now() + TTL_MS, config };
	return config;
}

/** Configuración de un borrador de la vista previa (sin base de datos ni caché). */
export function configDeBorrador(borrador: unknown): ConfigBusqueda & { descartados: number } {
	const b = BORRADOR.parse(borrador ?? {});
	return configDesde({ fuentes: b.fuentes, pesos: b.pesos, sede_region: b.sede_region, ajustes: b.ajustes });
}

/** Frases que el vocabulario de prueba suma a la consulta («chupón» → «camión de vacío»). */
export function frasesEquivalentes(config: ConfigBusqueda | null | undefined, frasesConsulta: string[]): string[] {
	if (!config?.equivalentes.length) return [];
	const textos = frasesConsulta.map((f) => normalizar(f));
	const extra: string[] = [];
	for (const e of config.equivalentes)
		if (textos.some((t) => t.includes(' ' + e.frase + ' '))) for (const q of e.equivalentes) if (!extra.includes(q)) extra.push(q);
	return extra.slice(0, 5);
}

/** Categorías CPV que el vocabulario de prueba asigna a una frase. */
export function categoriasDe(config: ConfigBusqueda | null | undefined, frase: string): string[] {
	if (!config?.categorias.length) return [];
	const t = normalizar(frase);
	return [...new Set(config.categorias.filter((c) => t.includes(' ' + c.frase + ' ')).flatMap((c) => c.codigos))];
}

/** Texto de las reglas del agente para las instrucciones de CIRA Test (acotado). */
export function textoReglas(config: ConfigBusqueda): string {
	let total = 0;
	const lineas: string[] = [];
	for (const r of config.reglas) {
		const linea = '- ' + r.texto.replace(/\s+/g, ' ').trim();
		if (total + linea.length > MAX_CARACTERES_REGLAS) break;
		total += linea.length + 1;
		lineas.push(linea);
	}
	return lineas.join('\n');
}
