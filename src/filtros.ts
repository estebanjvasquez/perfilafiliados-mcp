// TASK-0042: filtros obligatorios tipados para el candidato de CIRA conversacional (copia aislada del Worker).
//
// Solo actúan si `search_empresas` recibe `filtros`; sin ese parámetro la búsqueda no cambia. Cada filtro es una
// condición SQL que se aplica ANTES de ordenar y cortar, en los tres caminos (sin texto, dos grupos e híbrido). Nunca
// se simula con similitud ni con el texto de la respuesta, y nunca se relaja: si deja cero empresas, el resultado es
// cero.
//
// Lugar de una experiencia en un estado: la descripción menciona (palabra completa, sin acentos) el estado, una de sus
// ciudades cuyo nombre no se repite en otro estado, o un lugar del catálogo geográfico que pertenece solo a ese estado.
// Es una regla general sobre catálogos mantenibles (tabla `cities` y `src/lugares/catalogo.ts`), no una lista de casos.
import { z } from 'zod';
import type { getSql } from './db';
import { REGISTROS } from './lugares/catalogo';

type Sql = ReturnType<typeof getSql>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fragmento = any;

const nombre = z.string().trim().min(3).max(80);
const lista = (max: number) => z.array(nombre).min(1).max(max);
const anio = z.number().int().min(1900).max(2100);

export const FILTROS_SCHEMA = z
	.object({
		sin_ampliar: z.boolean().optional(),
		sectores: lista(8).optional(),
		excluir_sectores: lista(8).optional(),
		sede_estados: lista(10).optional(),
		sede_ciudades: lista(10).optional(),
		excluir_sede_estados: lista(10).optional(),
		/** TASK-0047: «que no estén en Caracas». */
		excluir_sede_ciudades: lista(10).optional(),
		lugar_cualquiera: lista(5).optional(),
		/** TASK-0047: lo declara en un servicio o categoría CPV, o lo menciona una experiencia («costa afuera»). */
		texto_cualquiera: lista(6).optional(),
		experiencia: z
			.object({ estados: lista(10).optional(), textos: lista(10).optional(), desde: anio.optional(), hasta: anio.optional() })
			.strict()
			.refine((x) => x.estados || x.textos || x.desde || x.hasta, 'experiencia vacía')
			.refine((x) => !x.desde || !x.hasta || x.desde <= x.hasta, 'desde posterior a hasta')
			.optional(),
		ids: z.array(z.number().int().positive()).min(1).max(200).optional(),
		excluir_ids: z.array(z.number().int().positive()).max(500).optional(),
	})
	.strict();
export type Filtros = z.infer<typeof FILTROS_SCHEMA>;

/** Normaliza como `unaccent` + minúsculas, para comparar en JS y para armar patrones. */
export const plano = (s: string) =>
	s
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.trim();
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Un solo patrón POSIX de palabra completa (alternativas) para `~*` sobre `unaccent(lower(...))`. */
const patron = (xs: string[]) => `\\m(${[...new Set(xs.map(plano))].map(escRe).join('|')})\\M`;

/** Lugares del catálogo que pertenecen a un solo estado, por estado (nombre plano). */
const CATALOGO_POR_ESTADO: Map<string, string[]> = (() => {
	const m = new Map<string, string[]>();
	for (const r of REGISTROS) {
		if (r.estados.length !== 1) continue;
		const k = plano(r.estados[0]);
		const nombres = [r.nombre, ...r.alias].map(plano).filter((n) => n.length >= 4);
		m.set(k, [...(m.get(k) ?? []), ...nombres]);
	}
	return m;
})();

export interface FiltrosPreparados {
	condiciones: Fragmento[];
	/** Términos con los que se reconoce cada estado en las experiencias (para trazabilidad). */
	terminos: Record<string, string[]>;
	/** Condición de experiencia (si la hay), para traer el fragmento que prueba el filtro. */
	expCond: Fragmento | null;
	filtros: Filtros;
}

/**
 * Términos de un estado en el texto de las experiencias: el estado, sus ciudades de nombre único y su catálogo. `es`: si el texto es un estado
 * (TASK-0048: en la misma consulta).
 */
async function terminosEstado(sql: Sql, estado: string): Promise<{ es: boolean; terminos: string[] }> {
	const [f] = await sql<{ es: boolean; ciudades: string[] | null }[]>`
		select exists (select 1 from states where unaccent(lower(state_name)) = ${plano(estado)}) as es,
			(select json_agg(c.city_name) from cities c join states s on s.id = c.states_id
			where unaccent(lower(s.state_name)) = ${plano(estado)} and length(c.city_name) >= 4
				and unaccent(lower(c.city_name)) not in (
					select unaccent(lower(city_name)) from cities group by unaccent(lower(city_name)) having count(distinct states_id) > 1
				)) as ciudades`;
	const t = new Set([plano(estado), ...(f.ciudades ?? []).map(plano), ...(CATALOGO_POR_ESTADO.get(plano(estado)) ?? [])]);
	return { es: f.es, terminos: [...t].filter((x) => x.length >= 4) };
}

/** Convierte los filtros en condiciones SQL sobre `e` (empresas), `c` (cities) y `st` (states). */
export async function prepararFiltros(sql: Sql, f: Filtros): Promise<FiltrosPreparados> {
	const cond: Fragmento[] = [];
	const terminos: Record<string, string[]> = {};
	// TASK-0048: todos los lugares a la vez, antes de armar las condiciones.
	const nombrados = [...new Set([...(f.experiencia?.estados ?? []), ...(f.lugar_cualquiera ?? [])])];
	const porLugar = new Map(await Promise.all(nombrados.map(async (s) => [s, await terminosEstado(sql, s)] as const)));
	// TASK-0047: el sector de una empresa es el de sus servicios y también su sector principal o secundario. Muchas solo tienen el principal.
	const sectorCond = (s: string) => sql`(exists (
		select 1 from empresa_sector_service ess join services sv on sv.id = ess.service_id join sectors s on s.id = sv.sectors_id
		where ess.empresa_id = e.id and unaccent(lower(s.name)) like ${'%' + plano(s) + '%'}
	) or exists (
		select 1 from sectors s where s.id in (e.sector_principal_id, e.sector_secundario_id) and unaccent(lower(s.name)) like ${'%' + plano(s) + '%'}
	))`;
	const o = (xs: Fragmento[]) => xs.reduce((a, b) => sql`${a} or ${b}`);
	const sedeEstado = (s: string) => sql`unaccent(lower(st.state_name)) = ${plano(s)}`;
	const sedeCiudad = (s: string) => sql`unaccent(lower(c.city_name)) = ${plano(s)}`;

	if (f.sectores) cond.push(sql`(${o(f.sectores.map(sectorCond))})`);
	if (f.excluir_sectores) cond.push(sql`not (${o(f.excluir_sectores.map(sectorCond))})`);
	if (f.sede_estados) cond.push(sql`(${o(f.sede_estados.map(sedeEstado))})`);
	if (f.sede_ciudades) cond.push(sql`(${o(f.sede_ciudades.map(sedeCiudad))})`);
	if (f.excluir_sede_estados) cond.push(sql`(st.state_name is null or not (${o(f.excluir_sede_estados.map(sedeEstado))}))`);
	if (f.excluir_sede_ciudades) cond.push(sql`(c.city_name is null or not (${o(f.excluir_sede_ciudades.map(sedeCiudad))}))`);
	if (f.ids) cond.push(sql`e.id in ${sql(f.ids)}`);
	if (f.excluir_ids?.length) cond.push(sql`e.id not in ${sql(f.excluir_ids)}`);

	// Experiencia: UNA misma experiencia debe cumplir lugar, texto y años a la vez.
	let expCond: Fragmento | null = null;
	const x = f.experiencia;
	if (x) {
		const partes: Fragmento[] = [];
		if (x.estados) {
			const pats: string[] = [];
			for (const s of x.estados) {
				terminos[s] = porLugar.get(s)!.terminos;
				pats.push(...terminos[s]);
			}
			partes.push(sql`unaccent(lower(x.descripcion)) ~* ${patron(pats)}`);
		}
		if (x.textos) partes.push(sql`unaccent(lower(x.descripcion)) ~* ${patron(x.textos)}`);
		if (x.desde) partes.push(sql`x.exp_year ~ '^[0-9]{4}$' and x.exp_year::int >= ${x.desde}`);
		if (x.hasta) partes.push(sql`x.exp_year ~ '^[0-9]{4}$' and x.exp_year::int <= ${x.hasta}`);
		expCond = partes.reduce((a, b) => sql`${a} and ${b}`);
		cond.push(sql`exists (select 1 from empresa_experiencias x where x.empresa_id = e.id and ${expCond})`);
	}

	// «en X» sin precisar: sede en X o una experiencia que menciona X (si X es un estado, con sus términos).
	if (f.lugar_cualquiera) {
		const alguno: Fragmento[] = [];
		const pats: string[] = [];
		for (const l of f.lugar_cualquiera) {
			const { es, terminos: suyos } = porLugar.get(l)!, t = es ? suyos : [plano(l)];
			terminos[l] = t;
			pats.push(...t);
			alguno.push(sql`unaccent(lower(st.state_name)) = ${plano(l)}`, sql`unaccent(lower(c.city_name)) = ${plano(l)}`);
		}
		const lugarExp = sql`unaccent(lower(x.descripcion)) ~* ${patron(pats)}`;
		alguno.push(sql`exists (select 1 from empresa_experiencias x where x.empresa_id = e.id and ${lugarExp})`);
		cond.push(sql`(${o(alguno)})`);
		expCond = expCond ? sql`(${expCond}) or (${lugarExp})` : lugarExp;
	}
	if (f.texto_cualquiera) {
		const pat = patron(f.texto_cualquiera);
		const textoExp = sql`unaccent(lower(x.descripcion)) ~* ${pat}`;
		cond.push(sql`(
			exists (select 1 from empresa_sector_service ess join services sv on sv.id = ess.service_id where ess.empresa_id = e.id and unaccent(lower(sv.name)) ~* ${pat})
			or exists (select 1 from empresa_taxonomy_category etc join taxonomy_category_translations tt on tt.category_id = etc.category_id where etc.empresa_id = e.id and unaccent(lower(tt.name)) ~* ${pat})
			or exists (select 1 from empresa_experiencias x where x.empresa_id = e.id and ${textoExp})
		)`);
		expCond = expCond ? sql`(${expCond}) or (${textoExp})` : textoExp;
	}
	return { condiciones: cond, terminos, expCond, filtros: f };
}

/** ¿Trae al menos un filtro que acote? (`sin_ampliar` solo no acota). */
export function filtrosAcotan(f: Filtros | undefined): boolean {
	if (!f) return false;
	const { sin_ampliar: _s, excluir_ids: _e, ...resto } = f;
	return Object.values(resto).some((v) => v !== undefined);
}

/** Por empresa, la experiencia que prueba el filtro (la más reciente). Solo lee. */
export async function evidenciaFiltros(sql: Sql, p: FiltrosPreparados, ids: (string | number)[], tema: string[] | null = null) {
	const m = new Map<string, { experiencia_id: number; anio: string | null; fragmento: string }>();
	if (!p.expCond || ids.length === 0) return m;
	const conTema = tema ? sql`and unaccent(lower(x.descripcion)) ~* ${`\\m(${tema.map((t) => plano(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`}` : sql``;
	const filas = await sql<{ empresa_id: number; id: number; exp_year: string | null; descripcion: string }[]>`
		select distinct on (x.empresa_id) x.empresa_id, x.id, x.exp_year, x.descripcion
		from empresa_experiencias x
		where x.empresa_id in ${sql(ids.map(Number))} and (${p.expCond}) ${conTema}
		order by x.empresa_id, x.exp_year desc nulls last, x.id`;
	for (const r of filas) m.set(String(r.empresa_id), { experiencia_id: r.id, anio: r.exp_year, fragmento: r.descripcion.slice(0, 280) });
	return m;
}
