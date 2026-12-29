import postgres from 'postgres';
import type { Env } from './index';

/**
 * Un cliente de postgres.js por request (no un singleton global de modulo) - `env` en Workers es
 * por-request, y Hyperdrive ya poolea las conexiones reales del lado de Cloudflare, asi que crear
 * uno nuevo acá es barato y es el patron recomendado (no hay conexion TCP persistente que
 * mantener viva entre invocaciones del Worker).
 */
export function getSql(env: Env) {
	return postgres(env.HYPERDRIVE.connectionString, {
		// Hyperdrive ya hace su propio pooling - postgres.js no necesita mantener muchas conexiones
		// propias por invocacion, y el pooler de Supabase (modo sesion) no siempre soporta bien
		// muchas prepared statements simultaneas desde el edge.
		max: 5,
		fetch_types: false,
		// Los avisos de PostgreSQL (p. ej. «solo palabras vacías») no son errores y ensucian el registro del Worker.
		onnotice: () => {},
	});
}

type Sql = ReturnType<typeof getSql>;
const lotes = new WeakMap<Sql, Map<string, { consulta: unknown; ok: (filas: never[]) => void; mal: (e: unknown) => void }[]>>();
/** Ramas por consulta: juntar ahorra idas y vueltas; juntar demasiado pone en fila trabajo que la base haría a la vez. */
const MAX_RAMAS = 4;
/**
 * TASK-0048: las consultas con las mismas columnas (`clave`) que se piden a la vez dentro de una búsqueda viajan en una sola, como ramas de un
 * UNION ALL. Cada rama es la consulta original entera, con su orden y su límite, así que devuelve las mismas filas en el mismo orden. Una búsqueda
 * con cuatro frases hacía unas 50 consultas sobre 5 conexiones, y cada una necesita dos idas y vueltas.
 */
export function enLote<T>(sql: Sql, clave: string, consulta: unknown, max = MAX_RAMAS): Promise<T[]> {
	const abiertos = lotes.get(sql) ?? new Map();
	lotes.set(sql, abiertos);
	return new Promise<T[]>((ok, mal) => {
		let xs = abiertos.get(clave);
		if (!xs) {
			abiertos.set(clave, (xs = []));
			// Unas vueltas de microtareas: lo que las demás frases piden en este mismo momento entra en el lote.
			void (async () => {
				for (let i = 0; i < 12; i++) await null;
				abiertos.delete(clave);
				for (let i = 0; i < xs!.length; i += max) void enviar(sql, xs!.slice(i, i + max));
			})();
		}
		xs.push({ consulta, ok, mal });
	});
}
async function enviar(sql: Sql, xs: { consulta: unknown; ok: (filas: never[]) => void; mal: (e: unknown) => void }[]) {
	try {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const q = xs.map((x) => x.consulta as any);
		if (q.length === 1) return xs[0].ok((await q[0]) as never[]);
		const filas = await sql<{ _r: number }[]>`${q.map((c, i) => sql`select ${sql.unsafe(String(i))} as _r, x.* from (${c}) x`).reduce((a, b) => sql`${a} union all ${b}`)}`;
		const por: { _r: number }[][] = xs.map(() => []);
		for (const f of filas) por[f._r].push(f);
		xs.forEach((x, i) => x.ok(por[i] as never[]));
	} catch (e) {
		for (const x of xs) x.mal(e);
	}
}

/** Cierra el cliente. Con `ctx`, después de responder: quien pregunta no espera el cierre de las conexiones (TASK-0048). */
export async function cerrar(sql: ReturnType<typeof getSql>, ctx?: Pick<ExecutionContext, 'waitUntil'>): Promise<void> {
	const fin = sql.end({ timeout: 1 });
	if (ctx) ctx.waitUntil(fin.catch(() => {}));
	else await fin;
}
