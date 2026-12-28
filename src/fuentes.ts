// TASK-0046: fuentes de conocimiento de CIRA (tabla `cira_fuentes`, menú CIRA → Fuentes de conocimiento del panel).
// Solo lectura. Sin la tabla (el menú aún no está instalado en este entorno) devuelve null y quien consulta usa su copia
// inicial; con la tabla vacía o sin fuentes aprobadas devuelve una lista vacía, que significa «no hay nada que decir».
import type { getSql } from './db';

type Fila = { id: string | number; titulo: string; ambito: string; resumen: string | null; puntos: unknown; enlaces: unknown; consultada: string | null; vence: string | null; estado: string };

export type Conocimiento = { version: string; fuentes: (Omit<Fila, 'id' | 'puntos' | 'enlaces'> & { id: number; puntos: unknown[]; enlaces: unknown[]; activa: true })[] };

const lista = (v: unknown): unknown[] => {
	const x = typeof v === 'string' ? JSON.parse(v) : v;
	return Array.isArray(x) ? x : [];
};

/** Aprobadas, encendidas, no quitadas y no vencidas (fecha de Venezuela). `borradores` solo lo pide la copia de revisión. */
export async function cargarConocimiento(sql: ReturnType<typeof getSql>, borradores = false): Promise<Conocimiento | null> {
	const [{ existe }] = await sql<{ existe: boolean }[]>`select to_regclass('public.cira_fuentes') is not null as existe`;
	if (!existe) return null;
	const estados = borradores ? ['aprobada', 'borrador'] : ['aprobada'];
	const filas = await sql<Fila[]>`
		select id, titulo, ambito, resumen, puntos, enlaces, consultada::text as consultada, vence::text as vence, estado
		from public.cira_fuentes
		where deleted_at is null and activa and estado in ${sql(estados)}
			and (vence is null or vence >= (now() at time zone 'America/Caracas')::date)
		order by id
		limit 60`;
	const fuentes = filas.map((f) => ({ ...f, id: Number(f.id), puntos: lista(f.puntos), enlaces: lista(f.enlaces), activa: true as const }));
	const huella = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fuentes)));
	return { version: [...new Uint8Array(huella)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join(''), fuentes };
}
