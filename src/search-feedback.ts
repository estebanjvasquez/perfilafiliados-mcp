/**
 * TASK-0013 (PerfilAfiliadosCPV, Issue #2): registro de búsquedas de CIRA y votos 👍/👎.
 *
 * Tablas `cira_search_log` y `cira_search_feedback` (migración de PerfilAfiliadosCPV
 * `2026_11_06_120000_create_cira_search_log_and_feedback_tables`, aplicada el 2026-11-06).
 *
 * Por qué en el Worker: la credencial Postgres de n8n apunta a otra base; el Worker ya llega a la base
 * compartida por Hyperdrive. Ambas rutas exigen el mismo Bearer que `/mcp` (MCP_TOKEN), que solo
 * tiene n8n: el navegador nunca llama a estas rutas directamente.
 *
 * Los votos NO cambian el ranking: quedan para revisión.
 */
import { getSql } from './db';
import type { Env } from './index';

const REASONS = new Set(['otro_sector', 'solo_coincide_palabra', 'empresa_inactiva', 'falta_empresa', 'otro']);
const VOTER_KINDS = new Set(['staff', 'affiliate', 'anonymous', 'evaluator']);
const SOURCES = new Set(['n8n_chat', 'evaluation', 'debug', 'other']);

/** Números que asigna el flujo (milisegundos × 1000 + algo), muy por encima de la secuencia de la tabla. */
const numeroDelFlujo = (n: number) => n >= 1_700_000_000_000_000;
const ESPERA_REGISTRO_MS = 60_000;

const bad = (error: string, status = 400) => Response.json({ ok: false, error }, { status });
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const intOrNull = (v: unknown): number | null => {
	if (v === null || v === undefined || v === '') return null;
	const n = Number(v);
	return Number.isInteger(n) && n > 0 ? n : NaN;
};

/** Error de base: devuelve solo el código SQLSTATE y el mensaje de Postgres (sin datos ni credenciales). */
function dbError(e: unknown): Response {
	const err = e as { code?: string; message?: string };
	return Response.json({ ok: false, error: 'db_error', code: err?.code ?? null, message: String(err?.message ?? e).slice(0, 300) }, { status: 500 });
}

function authorized(request: Request, env: Env): boolean {
	return (request.headers.get('Authorization') ?? '') === `Bearer ${env.MCP_TOKEN}`;
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
	try {
		const body = await request.json();
		return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** POST /search-log — una fila por búsqueda. Devuelve { ok, id }. */
export async function handleSearchLog(request: Request, env: Env): Promise<Response> {
	if (!authorized(request, env)) return bad('unauthorized', 401);
	const b = await readJson(request);
	if (!b) return bad('invalid_json');

	const userInput = str(b.user_input, 2000);
	if (!userInput) return bad('user_input requerido');
	const source = str(b.source, 20) ?? 'n8n_chat';
	if (!SOURCES.has(source)) return bad('source inválido');

	const ids = Array.isArray(b.result_empresa_ids) ? b.result_empresa_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500) : [];
	// Literal de arreglo de Postgres: los ids ya son enteros validados, no hay nada que escapar.
	const idsLiteral = '{' + ids.join(',') + '}';
	const responseMs = b.response_ms == null ? null : Math.max(0, Math.round(Number(b.response_ms)) || 0);

	// JSON: se pasa el objeto con sql.json() (con un string + ::jsonb, postgres.js lo serializa dos
	// veces y queda guardado como un escalar de texto).
	const capped = (v: unknown, max: number): unknown =>
		v == null ? null : JSON.stringify(v).length > max ? { truncated: true } : v;
	const evidence = capped(b.result_evidence, 200_000);
	const params = capped(b.agent_params, 20_000);
	// TASK-0029: el registro guarda también la versión del Worker que atendió la búsqueda (antes engine_version
	// era un texto fijo del flujo y no distinguía versiones, TASK-0028 §1.3). Solo se agrega a filas nuevas.
	const workerVersion = env.CF_VERSION_METADATA?.id ? `worker ${env.CF_VERSION_METADATA.id.slice(0, 8)}` : null;
	const engineVersion = [str(b.engine_version, 160), workerVersion].filter(Boolean).join(' | ').slice(0, 200) || null;

	// TASK-0047: el flujo puede numerar la búsqueda él mismo (milisegundos × 1000 + azar) para responder sin esperar este registro.
	// Solo se acepta ese rango, muy por encima de la secuencia de la tabla: nunca choca con un número asignado aquí.
	const propio = Number(b.id);
	const conId = Number.isSafeInteger(propio) && propio >= 1_700_000_000_000_000 && propio <= (Date.now() + 60_000) * 1000;
	if (b.id != null && !conId) return bad('id inválido');

	const sql = getSql(env);
	try {
		const [row] = await sql<{ id: string }[]>`
			insert into cira_search_log
				(id, source, session_ref, visitor_ref, n8n_execution_id, user_input, agent_tool, agent_params,
				 interpretation, result_count, result_empresa_ids, result_evidence, engine_version, response_ms, error)
			values
				(${conId ? sql`${String(propio)}::bigint` : sql`default`}, ${source}, ${str(b.session_ref, 200)}, ${str(b.visitor_ref, 200)}, ${str(b.n8n_execution_id, 100)},
				 ${userInput}, ${str(b.agent_tool, 50)}, ${params == null ? null : sql.json(params as never)}, ${str(b.interpretation, 50)}, ${ids.length},
				 ${idsLiteral}::bigint[], ${evidence == null ? null : sql.json(evidence as never)}, ${engineVersion}, ${responseMs}, ${str(b.error, 2000)})
			on conflict (id) do nothing
			returning id
		`;
		if (row) return Response.json({ ok: true, id: Number(row.id) });
		// TASK-0048: el número ya existe. Del mismo turno (reintento) es un éxito; de otro, un conflicto que no se guarda ni se mezcla.
		const [previa] = await sql<{ mismo: boolean }[]>`
			select (session_ref is not distinct from ${str(b.session_ref, 200)} and n8n_execution_id is not distinct from ${str(b.n8n_execution_id, 100)}) as mismo
			from cira_search_log where id = ${String(propio)}::bigint`;
		return previa?.mismo ? Response.json({ ok: true, id: propio, repetido: true }) : bad('ese número ya es de otra búsqueda', 409);
	} catch (e) {
		return dbError(e);
	} finally {
		await sql.end({ timeout: 1 });
	}
}

/**
 * POST /search-feedback — un voto. Si el mismo votante ya votó esa empresa (o el resultado completo)
 * en esa búsqueda, se reemplaza: el usuario puede cambiar de opinión. Devuelve { ok, id, updated }.
 *
 * Validaciones además de las de la base:
 *  - la búsqueda tiene que existir;
 *  - la empresa votada tiene que estar entre las que esa búsqueda devolvió;
 *  - la posición se toma del registro de la búsqueda, no del navegador.
 */
export async function handleSearchFeedback(request: Request, env: Env): Promise<Response> {
	if (!authorized(request, env)) return bad('unauthorized', 401);
	const b = await readJson(request);
	if (!b) return bad('invalid_json');

	const logId = intOrNull(b.search_log_id);
	if (!logId) return bad('search_log_id inválido');
	const empresaId = intOrNull(b.empresa_id);
	if (Number.isNaN(empresaId)) return bad('empresa_id inválido');
	const vote = Number(b.vote);
	if (vote !== 1 && vote !== -1) return bad('vote debe ser 1 o -1');
	const reason = str(b.reason, 40);
	if (reason && !REASONS.has(reason)) return bad('reason inválido');
	if (reason && vote !== -1) return bad('el motivo solo acompaña a un voto negativo');
	if (reason === 'falta_empresa' && empresaId) return bad('falta_empresa se registra sobre el resultado completo, sin empresa_id');
	const voterKind = str(b.voter_kind, 20) ?? 'anonymous';
	if (!VOTER_KINDS.has(voterKind)) return bad('voter_kind inválido');
	const voterRef = str(b.voter_ref, 100);
	if (!voterRef) return bad('voter_ref requerido');
	const comment = str(b.comment, 1000);

	const sql = getSql(env);
	try {
		// La posición la calcula Postgres: por Hyperdrive el arreglo puede llegar como texto.
		const [log] = await sql<{ pos: number | null; session_ref: string | null }[]>`
			select array_position(result_empresa_ids, ${empresaId ?? 0}::bigint) as pos, session_ref
			from cira_search_log where id = ${logId}
		`;
		// TASK-0048: el flujo responde antes de registrar. Un número suyo de hace un momento aún puede estar en camino: quien vota reintenta.
		if (!log) return numeroDelFlujo(logId) && Date.now() - logId / 1000 < ESPERA_REGISTRO_MS ? Response.json({ ok: false, pendiente: true, error: 'búsqueda aún sin registrar' }, { status: 202, headers: { 'Retry-After': '1' } }) : bad('búsqueda no encontrada', 404);
		// El voto es de quien hizo la búsqueda: la página envía su sesión como votante (con «#falta-N» si informa una empresa que falta).
		if (numeroDelFlujo(logId) && log.session_ref !== voterRef.split('#')[0]) return bad('esa búsqueda es de otra sesión', 403);

		let rank: number | null = null;
		if (empresaId) {
			if (log.pos == null) return bad('la empresa no está en los resultados de esa búsqueda', 422);
			rank = Number(log.pos);
		}

		const [row] = await sql<{ id: string; inserted: boolean }[]>`
			insert into cira_search_feedback (search_log_id, empresa_id, rank_position, vote, reason, comment, voter_kind, voter_ref)
			values (${logId}, ${empresaId}, ${rank}, ${vote}, ${reason}, ${comment}, ${voterKind}, ${voterRef})
			on conflict (search_log_id, (coalesce(empresa_id, 0)), (coalesce(voter_ref, '')))
			do update set vote = excluded.vote, reason = excluded.reason, comment = excluded.comment,
				voter_kind = excluded.voter_kind, rank_position = excluded.rank_position, created_at = now()
			returning id, (xmax = 0) as inserted
		`;
		return Response.json({ ok: true, id: Number(row.id), updated: !row.inserted, rank_position: rank });
	} catch (e) {
		return dbError(e);
	} finally {
		await sql.end({ timeout: 1 });
	}
}
