// TASK-0048: textos que podrían probar cada condición de una búsqueda (`comprobar`), por empresa. Solo lee y no decide: el flujo dictamina
// si el texto confirma, contradice o no dice nada. Sin el parámetro, la búsqueda y la ficha no cambian.
import { z } from 'zod';
import type { getSql } from './db';
import { plano } from './filtros';

type Sql = ReturnType<typeof getSql>;
export const COMPROBAR_SCHEMA = z.array(z.object({ id: z.string().regex(/^r\d{1,2}$/), textos: z.array(z.string().trim().min(2).max(80)).min(1).max(8) }).strict()).min(1).max(12);
export type Comprobar = z.infer<typeof COMPROBAR_SCHEMA>;
export type Comprobado = Record<string, { fuente: 'experiencia' | 'certificacion'; texto: string; fecha: string | null }[]>;

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CERT = { iso9001: 'ISO 9001', iso14001: 'ISO 14001', iso45001: 'ISO 45001', iso27001: 'ISO 27001', iso50001: 'ISO 50001', iso17025: 'ISO 17025', iso37001: 'ISO 37001' } as const;
const POR_CONDICION = 3;

/** El trozo de la experiencia alrededor de lo hallado: con el principio solo, la frase que prueba podía quedar fuera. */
function trozo(texto: string, i: number): string {
	const t = texto.replace(/\s+/g, ' ');
	if (t.length <= 280) return t;
	const desde = Math.max(0, Math.min(i - 120, t.length - 280));
	return (desde ? '…' : '') + t.slice(desde, desde + 280) + (desde + 280 < t.length ? '…' : '');
}

export async function comprobarCondiciones(sql: Sql, ids: (number | string)[], comprobar: Comprobar): Promise<Map<string, Comprobado>> {
	const salida = new Map<string, Comprobado>();
	const empresas = [...new Set(ids.map(Number))].filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
	if (!empresas.length) return salida;
	const poner = (empresa: unknown, id: string, e: Comprobado[string][number]) => {
		const k = String(empresa), c = salida.get(k) ?? {};
		if ((c[id] ??= []).length < POR_CONDICION && !c[id].some((x) => x.texto === e.texto)) c[id].push(e);
		salida.set(k, c);
	};
	// Principio de palabra: «vigente» también encuentra «vigentes».
	const res = comprobar.map((c) => ({ id: c.id, re: new RegExp(`(?:^|[^a-z0-9])(?:${c.textos.map((t) => escRe(plano(t))).join('|')})`), normas: c.textos.map((t) => plano(t).replace(/[^a-z0-9]/g, '')) }));
	const patron = `\\m(${[...new Set(comprobar.flatMap((c) => c.textos.map(plano)))].map(escRe).join('|')})`;
	const [exps, certs] = await Promise.all([
		sql<{ empresa_id: number; exp_year: string | null; descripcion: string }[]>`
			select x.empresa_id, x.exp_year, x.descripcion from empresa_experiencias x
			where x.empresa_id in ${sql(empresas)} and unaccent(lower(x.descripcion)) ~* ${patron}
			order by x.empresa_id, x.exp_year desc nulls last, x.id limit 2000`,
		sql<Record<string, unknown>[]>`
			select empresa_id, iso9001, iso14001, iso45001, iso27001, iso50001, iso17025, iso37001, otras_certificaciones
			from empresa_certifications where empresa_id in ${sql(empresas)}`,
	]);
	for (const x of exps) {
		const t = x.descripcion.replace(/\s+/g, ' '), p = plano(t);
		for (const r of res) { const m = p.match(r.re); if (m) poner(x.empresa_id, r.id, { fuente: 'experiencia', texto: trozo(t, m.index ?? 0), fecha: x.exp_year }); }
	}
	for (const c of certs) for (const r of res) {
		for (const [col, nombre] of Object.entries(CERT)) if (c[col] === true && r.normas.includes(col)) poner(c.empresa_id, r.id, { fuente: 'certificacion', texto: nombre, fecha: null });
		const otras = String(c.otras_certificaciones ?? '').trim();
		if (otras && r.re.test(plano(otras))) poner(c.empresa_id, r.id, { fuente: 'certificacion', texto: otras.slice(0, 280), fecha: null });
	}
	return salida;
}
export const conComprobado = <T extends { id: number | string }>(filas: T[], m: Map<string, Comprobado>): T[] => filas.map((f) => (m.has(String(f.id)) ? { ...f, comprobado: m.get(String(f.id)) } : f));
