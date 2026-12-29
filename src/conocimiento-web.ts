// TASK-0048: páginas públicas de la Cámara indexadas por el conector del panel (tablas cira_sitios, cira_documentos,
// cira_documento_versiones, cira_fragmentos).
//
//   POST /cira-conocimiento/buscar    { consulta, previa?, limite? } → { estado, fragmentos, indice }
//   POST /cira-conocimiento/consulta  registro de una pregunta documental (qué se citó y qué faltó)
//
// El permiso se comprueba aquí, en la consulta: sitio con uso autorizado para respuestas, activo y no quitado; documento publicado, no
// vencido y comprobado dentro del plazo del sitio. No hay caché: retirar, vencer o revocar surte efecto en la consulta siguiente. El error
// se devuelve como error; nunca como lista vacía, que significa «no hay nada publicado sobre eso».
import type { getSql } from './db';
import { getSql as abrir } from './db';
import type { Env } from './index';

type Sql = ReturnType<typeof getSql>;
export type Fragmento = { id: string; titulo: string; seccion: string | null; texto: string; url: string; publicado: string | null; comprobado: string | null; valido_hasta: string | null };

const llano = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const VACIAS = new Set('que quien quienes cual cuales como cuando donde cuanto cuanta cuantos cuantas para por con sin los las del una uno unos unas este esta esto hay son ser tiene tienen puedo puede pueden quiero dime dame sobre mas muy the what when where who which how does and for'.split(' '));
/** Cómo pregunta la gente y cómo lo escribe una institución. Solo términos generales; nada de casos concretos. */
const FAMILIAS = [
	['afiliar', 'afiliacion', 'afiliado', 'inscribir', 'inscripcion', 'inscribo', 'miembro', 'membresia', 'agremiar', 'join', 'membership', 'member'],
	['beneficio', 'ventaja', 'gano', 'obtengo', 'recibo', 'benefit', 'benefits'],
	['requisito', 'recaudo', 'documento', 'papeles', 'planilla', 'requirement', 'requirements'],
	['costo', 'cuesta', 'precio', 'tarifa', 'cuota', 'pagar', 'cost', 'fee'],
	['curso', 'taller', 'formacion', 'capacitacion', 'adiestramiento', 'training', 'course'],
	['evento', 'feria', 'foro', 'congreso', 'rueda', 'encuentro', 'event', 'fair'],
	['capitulo', 'sede', 'regional', 'oficina', 'chapter', 'office'],
	['directiva', 'junta', 'presidente', 'presidencia', 'autoridades', 'board'],
	['contacto', 'telefono', 'correo', 'horario', 'direccion', 'contact', 'phone'],
	['historia', 'fundacion', 'fundada', 'creada', 'history', 'founded'],
	['invertir', 'inversion', 'inversionista', 'invest', 'investor'],
];
const raiz = (w: string) => w.slice(0, 6);
/** Palabras de la pregunta, cada una con sus equivalentes. Limpias de sintaxis de búsqueda: solo letras y números. */
export function gruposDe(texto: string): string[][] {
	const ws = [...new Set(llano(texto).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !VACIAS.has(w)))].slice(0, 16);
	return ws.map((w) => { const f = FAMILIAS.find((xs) => xs.some((x) => x === w || (w.length >= 6 && x.length >= 6 && raiz(x) === raiz(w)))); return f ? [w, ...f.filter((x) => x !== w)] : [w]; });
}

const VIGENTE = (sql: Sql) => sql`
	s.deleted_at is null and s.activo and s.autorizado_respuestas and d.estado = 'publicado'
	and (d.valido_hasta is null or d.valido_hasta >= (now() at time zone 'America/Caracas')::date)
	and (s.vigencia_dias is null or d.comprobado_at >= now() - make_interval(days => s.vigencia_dias))`;

export async function buscarFragmentos(sql: Sql, consulta: string, previa: string | null, limite: number): Promise<{ fragmentos: Fragmento[]; indice: string[] }> {
	let grupos = gruposDe(consulta);
	// «¿Y cuánto cuesta?»: una pregunta corta se entiende con la anterior.
	if (grupos.length < 3 && previa) grupos = [...grupos, ...gruposDe(previa)].slice(0, 16);
	const indice = async () => (await sql<{ titulo: string }[]>`
		select distinct v.titulo from cira_documentos d join cira_sitios s on s.id = d.sitio_id join cira_documento_versiones v on v.id = d.version_vigente_id
		where ${VIGENTE(sql)} order by v.titulo limit 40`).map((r) => r.titulo);
	if (!grupos.length) return { fragmentos: [], indice: await indice() };
	const tsq = grupos.map((g) => `(${g.join(' | ')})`);
	const cuenta = tsq.map((q) => sql`(f.busqueda @@ to_tsquery('spanish', ${q}))::int`).reduce((a, b) => sql`${a} + ${b}`);
	const filas = await sql<(Omit<Fragmento, 'id'> & { documento_id: string; orden: number; huella: string; cubre: number })[]>`
		with candidatos as (
			select f.documento_id, f.orden, f.huella, f.seccion, f.texto, v.titulo, d.url_canonica as url, v.publicado::text as publicado,
				(d.comprobado_at at time zone 'America/Caracas')::date::text as comprobado, d.valido_hasta::text as valido_hasta,
				(${cuenta}) as cubre, ts_rank(f.busqueda, to_tsquery('spanish', ${tsq.join(' | ')}), 1) as puntos
			from cira_fragmentos f
			join cira_documentos d on d.id = f.documento_id and d.version_vigente_id = f.version_id
			join cira_documento_versiones v on v.id = f.version_id
			join cira_sitios s on s.id = d.sitio_id
			where ${VIGENTE(sql)} and f.busqueda @@ to_tsquery('spanish', ${tsq.join(' | ')})
		), sin_repetir as (
			-- El mismo párrafo en varias páginas (un pie, un aviso) se cita una vez.
			select distinct on (huella) * from candidatos order by huella, cubre desc, puntos desc, documento_id, orden
		), por_documento as (
			select *, row_number() over (partition by documento_id order by cubre desc, puntos desc, orden) as n from sin_repetir
		)
		select documento_id, orden, huella, seccion, texto, titulo, url, publicado, comprobado, valido_hasta, cubre from por_documento
		where n <= 3 order by cubre desc, puntos desc, documento_id, orden limit ${limite}`;
	let cupo = 7000;
	const fragmentos = filas.filter((f) => (cupo -= f.texto.length) >= 0).map(({ documento_id, orden, huella, cubre: _c, ...f }) => ({ id: `d${documento_id}.${orden}-${huella.slice(0, 8)}`, ...f }));
	const flojo = !filas.length || Math.max(...filas.map((f) => Number(f.cubre))) < Math.ceil(grupos.length / 2);
	return { fragmentos, indice: flojo ? await indice() : [] };
}

const noAutorizado = (request: Request, env: Env) => (request.headers.get('Authorization') ?? '') !== `Bearer ${env.MCP_TOKEN}`;
const cuerpo = async (request: Request): Promise<Record<string, unknown> | null> => { try { const b = await request.json(); return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : null; } catch { return null; } };
const txt = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.replace(/\u0000/g, '').trim().slice(0, max) : null);
const falla = (e: unknown) => Response.json({ ok: false, error: 'db_error', code: (e as { code?: string })?.code ?? null }, { status: 503 });

export async function handleConocimientoBuscar(request: Request, env: Env): Promise<Response> {
	if (noAutorizado(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const b = await cuerpo(request), consulta = txt(b?.consulta, 600);
	if (!b || !consulta) return Response.json({ error: 'consulta requerida' }, { status: 400 });
	const sql = abrir(env);
	try {
		const [{ existe }] = await sql<{ existe: boolean }[]>`select to_regclass('public.cira_fragmentos') is not null as existe`;
		if (!existe) return Response.json({ estado: 'sin_instalar', fragmentos: [], indice: [] });
		const r = await buscarFragmentos(sql, consulta, txt(b.previa, 300), Math.min(12, Math.max(1, Number(b.limite) || 8)));
		return Response.json({ estado: 'ok', ...r });
	} catch (e) { return falla(e); } finally { await sql.end({ timeout: 1 }); }
}

export async function handleConsultaDocumental(request: Request, env: Env): Promise<Response> {
	if (noAutorizado(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const b = await cuerpo(request), turno = txt(b?.turno, 120), pregunta = txt(b?.pregunta, 1000);
	if (!b || !turno || !pregunta) return Response.json({ error: 'turno y pregunta requeridos' }, { status: 400 });
	const lista = (v: unknown, n: number, max: number) => (Array.isArray(v) ? v : []).map((x) => txt(x, max)).filter((x): x is string => !!x).slice(0, n);
	const n = (v: unknown) => Math.max(0, Math.min(1000, Math.round(Number(v)) || 0));
	const sql = abrir(env);
	try {
		// El mismo turno dos veces (reintento) queda una sola vez.
		const [fila] = await sql<{ id: string }[]>`
			insert into cira_consultas_documentales (turno, session_ref, pregunta, afirmaciones, descartadas, fragmentos, falta, fallo, version)
			values (${turno}, ${txt(b.session_ref, 200)}, ${pregunta}, ${n(b.afirmaciones)}, ${n(b.descartadas)}, ${sql.json(lista(b.fragmentos, 40, 80))}, ${sql.json(lista(b.falta, 6, 300))}, ${b.fallo === true}, ${txt(b.version, 60)})
			on conflict (turno) do nothing returning id`;
		return Response.json({ ok: true, repetido: !fila });
	} catch (e) { return falla(e); } finally { await sql.end({ timeout: 1 }); }
}

/** ¿Hay páginas publicadas y autorizadas? Se añade a las reglas para que el flujo no use respuestas fijas donde ya hay fuente. */
export async function hayWeb(sql: Sql): Promise<boolean> {
	const [{ existe }] = await sql<{ existe: boolean }[]>`select to_regclass('public.cira_fragmentos') is not null as existe`;
	if (!existe) return false;
	const [r] = await sql<{ hay: boolean }[]>`select exists (select 1 from cira_documentos d join cira_sitios s on s.id = d.sitio_id where ${VIGENTE(sql)}) as hay`;
	return r.hay;
}
