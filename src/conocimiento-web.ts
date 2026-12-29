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
import { cerrar, getSql as abrir } from './db';
import type { Env } from './index';

type Sql = ReturnType<typeof getSql>;
export type Fragmento = { id: string; titulo: string; seccion: string | null; texto: string; url: string; publicado: string | null; comprobado: string | null; valido_hasta: string | null };

const llano = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const VACIAS = new Set('que quien quienes cual cuales como cuando donde cuanto cuanta cuantos cuantas para por con sin los las del una uno unos unas este esta esto hay son ser tiene tienen puedo puede pueden quiero dime dame sobre mas muy the what when where who which how does and for'.split(' '));
/**
 * Cómo pregunta la gente y cómo lo escribe una institución: vocabulario general de una cámara o gremio, por concepto. Una palabra puede estar en
 * varios. Nada de casos concretos.
 */
const FAMILIAS = [
	'afiliar afiliacion afiliado inscribir inscripcion inscribo miembro membresia agremiar agremiado asociar asociado socio ingresar ingreso pertenecer join membership member register registration',
	'beneficio ventaja gano obtengo recibo aprovechar benefit benefits advantage',
	'descuento rebaja preferencial tarifa discount',
	'requisito recaudo documento papeles planilla solicitud requirement requirements document documents paperwork',
	'postulacion solicitud candidatura admision application',
	'costo cuesta vale precio tarifa cuota pagar pago mensualidad anualidad monto arancel cost fee fees price dues',
	'curso taller formacion capacitacion adiestramiento entrenamiento diplomado seminario training course courses workshop',
	'evento feria foro congreso rueda encuentro exposicion jornada conferencia simposio event events fair forum exhibition conference',
	'asistir asistente asistencia participar participante visitante expositor concurrencia attendee visitor exhibitor',
	'capitulo sede regional region oficina delegacion seccional filial sucursal representacion presencia chapter chapters branch branches office',
	'directiva directivo junta presidente presidencia presidir autoridades dirigir consejo board chair chairman president director directors',
	'mes mensual mensualidad mensualmente month monthly',
	'ano anual anualidad anualmente year yearly annual',
	'empleado trabajador personal plantilla nomina employee employees staff workers',
	'verificar revisar auditar comprobar validar garantizar aval verdad cierto verify check audit',
	'elegir escoger seleccionar choose select pick',
	'socio aliado partner partners ally allies',
	'gratis gratuito gratuita free',
	'asistencia confirmar reservar anotar apuntar inscribir cupo rsvp book',
	'ficha perfil profile listing',
	'contacto whatsapp telefono correo horario hora atender atencion direccion escribir llamar email contact phone hours address',
	'historia fundacion fundar fundada creada crear nacer constituir origen antiguedad history founded origin',
	'invertir inversion inversionista inversor capital fondos invest investor investors investment funds',
	'virtual linea distancia remoto online remote',
	'abrir apertura inicio iniciar empezar comenzar comienzo start starts opens opening begin',
	'recomendar sugerir aconsejar guia pasos recommend steps guide advice',
	'categoria tipo clase modalidad nivel category type',
	'calendario agenda programacion cronograma convocatoria proximo upcoming schedule calendar',
	'fecha dia mes trimestre date dates',
	'responder respuesta contestar demorar tardar plazo answer reply respond response deadline',
	'empleo trabajo vacante vacantes puesto oferta contratar job jobs vacancy vacancies hiring',
	'noticia nota comunicado boletin news newsletter',
].map((f) => f.split(' '));
/** Quita terminaciones de género, número, verbo y derivación: «afiliarme», «afiliación» y «afiliadas» quedan en «afili». Nunca deja menos de 4 letras. */
const FINALES = /(?:(?:a|i|u)ciones|(?:a|i|u)cion|(?:a|i)mientos?|[ai]dor(?:es|as?)?|idades|idad|(?:a|e)ntes?|(?:a|e)ncias?|[ai]d[oa]s?|[aei]r(?:me|se|nos|los?|las?)?|ando|iendo|ieron|aron|iones|ion|[aei]n|es|as|os|[aeos])$/;
export const base = (w: string) => { const b = w.replace(FINALES, ''); return b.length >= 4 ? b : w.length > 4 ? w.replace(/(?:es|s|[aeo])$/, '') : w; };
const FAMILIAS_DE = new Map<string, Set<string>>();
for (const f of FAMILIAS) for (const x of f) for (const k of [x, base(x)]) FAMILIAS_DE.set(k, new Set([...(FAMILIAS_DE.get(k) ?? []), ...f]));
const equivalentes = (w: string) => [...(FAMILIAS_DE.get(w) ?? FAMILIAS_DE.get(base(w)) ?? [])].filter((x) => x !== w);
/** Letras que en español suenan igual o se cambian al teclear; un cambio por variante. */
const SUENAN: [RegExp, string][] = [[/b/g, 'v'], [/v/g, 'b'], [/s/g, 'c'], [/c(?=[ei])/g, 's'], [/s/g, 'z'], [/z/g, 's'], [/c/g, 'z'], [/ll/g, 'y'], [/y/g, 'll'], [/g(?=[ei])/g, 'j'], [/j/g, 'g'], [/k/g, 'c'], [/qu/g, 'k'], [/^(?=[aeiou])/g, 'h'], [/^h/g, ''], [/n(?=[bp])/g, 'm']];
const aUna = (a: string, b: string) => { // una letra de más, de menos, cambiada o dos traspuestas
	if (Math.abs(a.length - b.length) > 1) return false;
	let i = 0, x = a.length, y = b.length;
	while (i < x && i < y && a[i] === b[i]) i++;
	while (x > i && y > i && a[x - 1] === b[y - 1]) x--, y--;
	return (x - i <= 1 && y - i <= 1) || (x - i === 2 && y - i === 2 && a[i] === b[i + 1] && a[i + 1] === b[i]);
};
const CONOCIDAS = [...new Set(FAMILIAS.flat())].filter((x) => x.length >= 6);
const variantes = (w: string) => (w.length < 5 ? [] : [...new Set([...SUENAN.flatMap(([re, por]) => [...w.matchAll(re)].map((m) => w.slice(0, m.index) + por + w.slice(m.index + m[0].length))), ...CONOCIDAS.filter((x) => aUna(w, x))])].filter((x) => x !== w).slice(0, 24));
export type Grupo = { palabra: string; equivalentes: string[]; principios: string[] };
/**
 * Palabras de la pregunta. Cada una con sus equivalentes y, para cuando nada de eso aparece en ninguna página, los principios de palabra que
 * servirían (derivadas y escrituras parecidas). Limpias de sintaxis de búsqueda: solo letras y números.
 */
export function gruposDe(texto: string): Grupo[] {
	const ws = [...new Set(llano(texto).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !VACIAS.has(w)))].slice(0, 16);
	return ws.map((w) => {
		const vs = variantes(w), eq = equivalentes(w);
		return { palabra: w, equivalentes: eq, principios: [...new Set([w, ...vs, ...eq, ...vs.flatMap(equivalentes)].map(base))].filter((x) => x.length >= 4) };
	});
}

const VIGENTE = (sql: Sql) => sql`
	s.deleted_at is null and s.activo and s.autorizado_respuestas and d.estado = 'publicado'
	and (d.valido_hasta is null or d.valido_hasta >= (now() at time zone 'America/Caracas')::date)
	and (s.vigencia_dias is null or d.comprobado_at >= now() - make_interval(days => s.vigencia_dias))`;

type Fila = Omit<Fragmento, 'id'> & { documento_id: string; orden: number; huella: string; cubre: number };
/** Una sola consulta (TASK-0048): permisos, fragmentos ordenados y títulos disponibles. */
export async function buscarFragmentos(sql: Sql, consulta: string, previa: string | null, limite: number): Promise<{ fragmentos: Fragmento[]; indice: string[] }> {
	const propios = gruposDe(consulta);
	// «¿Y cuánto cuesta?»: una pregunta corta se entiende con la anterior, que pesa la mitad.
	const grupos = (propios.length < 4 && previa ? [...propios, ...gruposDe(previa).filter((g) => !propios.some((p) => p.palabra === g.palabra))] : propios).slice(0, 16);
	const o = (xs: string[]) => xs.join(' | '), directas = o(grupos.flatMap((g) => [g.palabra, ...g.equivalentes]));
	// n: 1 lo escrito, 2 un equivalente, 3 derivadas y erratas.
	const pedido = grupos.flatMap((g, i) => ([[1, [g.palabra]], [2, g.equivalentes], [3, g.principios]] as const).flatMap(([n, xs]) => xs.map((q) => ({ i, n, q: n === 3 ? `${q}:*` : q, peso: i < propios.length ? 1 : 0.5 }))));
	const [r] = await sql<{ filas: Fila[] | null; indice: string[] | null }[]>`
		with vigentes as materialized (
			select d.id, d.version_vigente_id as version_id, v.titulo, d.url_canonica as url, v.publicado::text as publicado,
				(d.comprobado_at at time zone 'America/Caracas')::date::text as comprobado, d.valido_hasta::text as valido_hasta
			from cira_documentos d join cira_sitios s on s.id = d.sitio_id join cira_documento_versiones v on v.id = d.version_vigente_id
			where ${VIGENTE(sql)}
		), palabras as materialized (
			select p.i, p.n, p.q, p.peso, case p.n when 3 then to_tsquery('simple', p.q) else to_tsquery('spanish', p.q) end as busca,
				case p.n when 3 then to_tsquery('simple', p.q || 'AB') else to_tsquery('spanish', p.q || ':AB') end as titulo
			from jsonb_to_recordset(${JSON.stringify(pedido)}::text::jsonb) as p(i int, n int, q text, peso float8)
		), escritas as materialized (
			select f.documento_id, f.orden, p.i, p.q, p.peso * case p.n when 1 then 1 else 0.6 end * case when f.busqueda @@ p.titulo then 1.6 else 1 end as peso
			from palabras p join cira_fragmentos f on f.busqueda @@ p.busca join vigentes v on v.version_id = f.version_id where p.n < 3
		), toques as (
			-- Derivadas y erratas solo cuentan si lo escrito y sus equivalentes no aparecen en ninguna página.
			select *, count(*) over (partition by i, q) as veces from (select * from escritas union all
			select f.documento_id, f.orden, p.i, p.q, p.peso * case p.n when 1 then 1 else 0.6 end * case when f.busqueda @@ p.titulo then 1.6 else 1 end as peso
			from palabras p join cira_fragmentos f on f.busqueda @@ p.busca join vigentes v on v.version_id = f.version_id where p.n = 3 and p.i not in (select i from escritas)) x
		), puntos as (
			-- Una palabra que está en todas partes distingue poco («empresa», «cámara»). De cada palabra de la pregunta cuenta su mejor coincidencia.
			select documento_id, orden, i, max(peso * ln(1 + (select count(*) from cira_fragmentos f join vigentes v on v.version_id = f.version_id)::float8 / veces)) as valor
			from toques group by documento_id, orden, i
		), valores as (
			-- Cuenta también lo que cubre la página entera: una pregunta suele repartirse entre dos secciones de la misma.
			select p.documento_id, p.orden, count(*)::int as cubre, sum(p.valor) + 0.5 * max(d.valor) as valor
			from puntos p join (select documento_id, sum(m) as valor from (select documento_id, i, max(valor) as m from puntos group by documento_id, i) x group by documento_id) d using (documento_id)
			group by p.documento_id, p.orden
		), sin_repetir as (
			-- El mismo párrafo en varias páginas (un pie, un aviso) se cita una vez.
			select distinct on (f.huella) f.documento_id, f.orden, f.huella, f.seccion, f.texto, v.titulo, v.url, v.publicado, v.comprobado, v.valido_hasta, p.cubre, p.valor, ts_rank(f.busqueda, to_tsquery('spanish', ${directas}), 1) as rango
			from valores p join vigentes v on v.id = p.documento_id join cira_fragmentos f on f.version_id = v.version_id and f.orden = p.orden order by f.huella, p.valor desc, f.documento_id, f.orden
		), por_documento as (
			select *, row_number() over (partition by documento_id order by valor desc, rango desc, orden) as n from sin_repetir
		), elegidos as (
			select *, row_number() over (order by valor desc, rango desc, documento_id, orden) as pos from por_documento where n <= 3 order by pos limit ${limite}
		), hermanos as (
			-- «¿Cuánto paga una empresa de 25?»: el tipo está en una sección y el monto en la de al lado, que no repite ninguna palabra de la pregunta.
			-- De las tres páginas mejor situadas entran también sus otras secciones, al final y sin pasar de cuatro.
			select f.documento_id, f.orden, f.huella, f.seccion, f.texto, v.titulo, v.url, v.publicado, v.comprobado, v.valido_hasta, 0 as cubre, 1000 + row_number() over (order by m.pos, f.orden) as pos
			from (select documento_id, min(pos) as pos from elegidos group by documento_id order by 2 limit 3) m join vigentes v on v.id = m.documento_id join cira_fragmentos f on f.version_id = v.version_id
			where f.huella not in (select huella from elegidos) order by m.pos, f.orden limit 4
		), todos as (
			select documento_id, orden, huella, seccion, texto, titulo, url, publicado, comprobado, valido_hasta, cubre, pos from elegidos
			union all select documento_id, orden, huella, seccion, texto, titulo, url, publicado, comprobado, valido_hasta, cubre, pos from hermanos
		)
		select (select json_agg(json_build_object('documento_id', documento_id::text, 'orden', orden, 'huella', huella, 'seccion', seccion, 'texto', texto, 'titulo', titulo, 'url', url,
				'publicado', publicado, 'comprobado', comprobado, 'valido_hasta', valido_hasta, 'cubre', cubre) order by pos) from todos) as filas,
			(select json_agg(titulo) from (select distinct titulo from vigentes order by titulo limit 40) t) as indice`;
	const filas = r.filas ?? [];
	// «How long do they take to answer?»: no es corta, pero sola no dice de qué se habla.
	if (!filas.length && previa && propios.length >= 4) return buscarFragmentos(sql, previa, null, limite);
	let cupo = 7000;
	const fragmentos = filas.filter((f) => (cupo -= f.texto.length) >= 0).map(({ documento_id, orden, huella, cubre: _c, ...f }) => ({ id: `d${documento_id}.${orden}-${huella.slice(0, 8)}`, ...f }));
	const flojo = !filas.length || Math.max(...filas.map((f) => f.cubre)) < Math.ceil(grupos.length / 2);
	return { fragmentos, indice: flojo ? (r.indice ?? []) : [] };
}

const noAutorizado = (request: Request, env: Env) => (request.headers.get('Authorization') ?? '') !== `Bearer ${env.MCP_TOKEN}`;
const cuerpo = async (request: Request): Promise<Record<string, unknown> | null> => { try { const b = await request.json(); return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : null; } catch { return null; } };
const txt = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.replace(/\u0000/g, '').trim().slice(0, max) : null);
const falla = (e: unknown) => Response.json({ ok: false, error: 'db_error', code: (e as { code?: string })?.code ?? null }, { status: 503 });

const instalada = async (sql: Sql) => (await sql<{ existe: boolean }[]>`select to_regclass('public.cira_fragmentos') is not null as existe`)[0].existe;
type Ctx = Pick<ExecutionContext, 'waitUntil'>;

export async function handleConocimientoBuscar(request: Request, env: Env, ctx?: Ctx): Promise<Response> {
	if (noAutorizado(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const b = await cuerpo(request), consulta = txt(b?.consulta, 600);
	if (!b || !consulta) return Response.json({ error: 'consulta requerida' }, { status: 400 });
	const sql = abrir(env);
	try {
		const r = await buscarFragmentos(sql, consulta, txt(b.previa, 300), Math.min(12, Math.max(1, Number(b.limite) || 8)));
		return Response.json({ estado: 'ok', ...r });
	} catch (e) {
		// Solo si falta una tabla se mira si el conector está instalado: preguntarlo antes costaba una ida y vuelta en cada pregunta.
		if ((e as { code?: string })?.code === '42P01' && !(await instalada(sql).catch(() => true))) return Response.json({ estado: 'sin_instalar', fragmentos: [], indice: [] });
		return falla(e);
	} finally { await cerrar(sql, ctx); }
}

export async function handleConsultaDocumental(request: Request, env: Env, ctx?: Ctx): Promise<Response> {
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
	} catch (e) { return falla(e); } finally { await cerrar(sql, ctx); }
}

/** ¿Hay páginas publicadas y autorizadas? Se añade a las reglas para que el flujo no use respuestas fijas donde ya hay fuente. */
export async function hayWeb(sql: Sql): Promise<boolean> {
	if (!(await instalada(sql))) return false;
	const [r] = await sql<{ hay: boolean }[]>`select exists (select 1 from cira_documentos d join cira_sitios s on s.id = d.sitio_id where ${VIGENTE(sql)}) as hay`;
	return r.hay;
}
