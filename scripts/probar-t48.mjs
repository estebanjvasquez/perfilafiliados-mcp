// TASK-0048: conocimiento web, comprobación de condiciones, registro y votos, contra un PostgreSQL DESECHABLE.
//   node scripts/probar-t48.mjs <repo Laravel con la migración> <casos/documentos_sinteticos.json> <postgres://...>
// Crea las tablas con el SQL de las migraciones de Laravel (así se prueba el esquema real) y solo usa datos inventados.
import { buildSync } from 'esbuild';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';

const [laravel, casos, url] = process.argv.slice(2);
if (!url || !/127\.0\.0\.1|localhost/.test(url)) { console.error('Hace falta la dirección LOCAL de una base desechable.'); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), 't48-'));
const salida = join(dir, 'w.mjs');
buildSync({ stdin: { contents: `export * from './conocimiento-web'; export * from './evidencias'; export * from './search-feedback'; export { evidenciaFiltros } from './filtros';`, resolveDir: resolve('src'), loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: salida, banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` } });
const w = await import(pathToFileURL(salida));

const sql = postgres(url, { max: 8, onnotice: () => {} });
let bien = 0; const mal = [];
const igual = (que, a, b) => { JSON.stringify(a) === JSON.stringify(b) ? bien++ : mal.push(`${que}\n    esperado ${JSON.stringify(b)}\n    obtenido ${JSON.stringify(a)}`); };
const env = { MCP_TOKEN: 'zzz', HYPERDRIVE: { connectionString: url } };
const post = async (f, cuerpo, token = 'zzz') => { const r = await f(new Request('https://w.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo) }), env); return { http: r.status, ...(await r.json()) }; };
const buscar = (consulta, x = {}) => post(w.handleConocimientoBuscar, { consulta, ...x });
const sqlDe = (archivo) => [...readFileSync(join(laravel, 'database/migrations', archivo), 'utf8').matchAll(/<<<'SQL'\r?\n([\s\S]*?)\r?\n\s*SQL\b/g)].map((m) => m[1]);
const llano = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

try {
	await sql.unsafe(`drop schema public cascade; create schema public; create extension if not exists unaccent;
		create table empresas (id bigint primary key, name text);
		create table empresa_experiencias (id bigserial primary key, empresa_id bigint, exp_year text, descripcion text);
		create table empresa_certifications (empresa_id bigint, iso9001 bool, iso14001 bool, iso45001 bool, iso27001 bool, iso50001 bool, iso17025 bool, iso37001 bool, otras_certificaciones text)`);
	igual('sin tablas: lo dice y no falla', await buscar('cómo me afilio'), { http: 200, estado: 'sin_instalar', fragmentos: [], indice: [] });
	igual('sin tablas: no hay web', await w.hayWeb(sql), false);

	for (const s of sqlDe('2026_11_06_120000_create_cira_search_log_and_feedback_tables.php')) await sql.unsafe(s);
	await sql.unsafe(`create unique index if not exists zzz_voto on cira_search_feedback (search_log_id, (coalesce(empresa_id, 0)), (coalesce(voter_ref, '')))`);
	for (const s of sqlDe('2026_12_29_120000_create_cira_sitios_tables.php')) await sql.unsafe(s);

	const [{ id: sitio }] = await sql`insert into cira_sitios (nombre, url_base, autorizado_respuestas) values ('ZZZ', 'https://ejemplo.test/', true) returning id`;
	const publicar = async (d, n = 1) => {
		const [doc] = await sql`insert into cira_documentos (sitio_id, url_canonica, titulo, estado, comprobado_at) values (${sitio}, ${d.url}, ${d.titulo}, 'publicado', now()) on conflict (sitio_id, url_canonica) do update set estado = 'publicado' returning id`;
		const [v] = await sql`insert into cira_documento_versiones (documento_id, n, hash, titulo, texto, publicado, estado) values (${doc.id}, ${n}, ${randomUUID()}, ${d.titulo}, 'x', ${d.publicado ?? null}, 'vigente') returning id`;
		await Promise.all(d.secciones.map(([seccion, texto], i) => sql`insert into cira_fragmentos (version_id, documento_id, orden, seccion, texto, huella, busqueda) values (${v.id}, ${doc.id}, ${i + 1}, ${seccion}, ${texto}, ${createHash('sha256').update(llano(seccion + '|' + texto)).digest('hex')},
				setweight(to_tsvector('spanish', ${llano(d.titulo)}), 'A') || setweight(to_tsvector('spanish', ${llano(seccion)}), 'B') || setweight(to_tsvector('spanish', ${llano(texto)}), 'C'))`));
		await sql`update cira_documentos set version_vigente_id = ${v.id} where id = ${doc.id}`;
		return doc.id;
	};
	const docs = JSON.parse(readFileSync(casos, 'utf8')).documentos, ids = {};
	await Promise.all(docs.filter((d) => !d.estado || d.estado === 'publicado').map(async (d) => { ids[d.id] = await publicar(d); }));

	// Acceso y forma
	igual('sin permiso', (await post(w.handleConocimientoBuscar, { consulta: 'x' }, 'otro')).http, 401);
	igual('sin consulta', (await buscar('  ')).http, 400);
	igual('cuerpo roto', (await post(w.handleConocimientoBuscar, '{')).http, 400);
	igual('hay web', await w.hayWeb(sql), true);

	// Recuperación: la sección correcta primero, con acentos, sinónimos, en inglés y con la pregunta anterior
	const primero = async (q, x) => { const r = await buscar(q, x); return r.fragmentos[0] ? `${r.fragmentos[0].url.split('/')[3]}#${r.fragmentos[0].seccion}` : null; };
	igual('requisitos', await primero('¿Qué requisitos piden para afiliarse?'), 'afiliacion#Requisitos');
	igual('con otras palabras', await primero('qué papeles necesito para inscribir mi empresa'), 'afiliacion#Requisitos');
	igual('en inglés', await primero('what are the membership benefits'), 'afiliacion#Beneficios');
	igual('capítulo', await primero('donde se reune el capitulo carabobo'), 'capitulos#Capítulo Carabobo');
	igual('pregunta larga que sola no dice de qué habla', await primero('zzkq wwyx qqpl vvnm trrw', { previa: '¿Cómo me afilio a la Cámara?' }), await primero('¿Cómo me afilio a la Cámara?'));
	igual('pregunta corta con la anterior', await primero('¿y los requisitos?', { previa: '¿Cómo me afilio a la Cámara?' }), 'afiliacion#Requisitos');
	const r = await buscar('requisitos para afiliarse');
	igual('forma del identificador', /^d\d+\.\d+-[0-9a-f]{8}$/.test(r.fragmentos[0].id), true);
	igual('fecha de publicación', r.fragmentos[0].publicado, '2026-03-10');
	igual('fecha de comprobación', /^\d{4}-\d\d-\d\d$/.test(r.fragmentos[0].comprobado), true);
	igual('como mucho 3 por página', Math.max(...Object.values(Object.groupBy((await buscar('cámara empresas capítulo', { limite: 12 })).fragmentos, (f) => f.url)).map((x) => x.length)) <= 3, true);
	igual('sin cobertura: da los títulos', (await buscar('zxqv wkjh plutonio')).indice.length > 0, true);
	igual('sin cobertura: ningún fragmento', (await buscar('zxqv wkjh plutonio')).fragmentos, []);
	igual('texto con sintaxis de búsqueda', (await buscar(`afiliarse'); drop table empresas; -- & | ! :* <->`)).http, 200);
	igual('sigue la tabla', (await sql`select count(*)::int as n from empresas`)[0].n, 0);

	// Permisos: cada cambio surte efecto en la consulta siguiente
	const hay = async () => (await buscar('requisitos para afiliarse')).fragmentos.some((f) => f.url.includes('/afiliacion/'));
	const con = async (que, poner, quitar) => { await poner; igual(que, await hay(), false); await quitar; igual(`${que}: y vuelve`, await hay(), true); };
	const S = (c, v) => sql`update cira_sitios set ${sql(c)} = ${v} where id = ${sitio}`, D = (c, v) => sql`update cira_documentos set ${sql(c)} = ${v} where id = ${ids.afiliacion}`;
	await con('uso revocado', S('autorizado_respuestas', false), S('autorizado_respuestas', true));
	await con('sitio en pausa', S('activo', false), S('activo', true));
	await con('sitio quitado', S('deleted_at', new Date()), S('deleted_at', null));
	for (const e of ['bloqueado', 'retirado', 'en_revision', 'omitido', 'duplicado']) await con(`página ${e}`, D('estado', e), D('estado', 'publicado'));
	await con('página vencida', D('valido_hasta', '2020-01-01'), D('valido_hasta', null));
	await con('sin comprobar a tiempo', D('comprobado_at', new Date(Date.now() - 31 * 864e5)), D('comprobado_at', new Date()));
	await S('autorizado_respuestas', false); igual('sin permiso no hay web ni títulos', [await w.hayWeb(sql), (await buscar('plutonio')).indice], [false, []]); await S('autorizado_respuestas', true);

	// Versión nueva: se cita solo la vigente y cambia la referencia
	const antes = (await buscar('requisitos para afiliarse')).fragmentos.map((f) => f.id);
	await publicar({ ...docs.find((d) => d.id === 'afiliacion'), secciones: [['Requisitos', 'Para afiliarse ahora se presenta solamente una solicitud ficticia en línea.']] }, 2);
	const ahora = (await buscar('requisitos para afiliarse')).fragmentos;
	igual('solo la versión vigente', [ahora[0].texto.includes('solamente'), ahora.some((f) => antes.includes(f.id) && f.url.includes('/afiliacion/'))], [true, false]);
	// El mismo párrafo en tres páginas sale una vez
	await Promise.all([1, 2, 3].map((n) => publicar({ url: `https://ejemplo.test/pie-${n}/`, titulo: 'Aviso', secciones: [['Aviso', 'Murciélago ficticio repetido al pie de cada página del sitio.']] })));
	igual('párrafo repetido', (await buscar('murciélago ficticio')).fragmentos.filter((f) => f.texto.startsWith('Murciélago')).length, 1);

	// Registro de preguntas
	const q = { turno: 't-1', session_ref: 's', pregunta: '¿ZZZ?', afirmaciones: 2, descartadas: -5, fragmentos: ['d1.1-aaaaaaaa', 7], falta: ['la fecha'], fallo: false, version: 'x' };
	igual('pregunta', await post(w.handleConsultaDocumental, q), { http: 200, ok: true, repetido: false });
	igual('pregunta repetida', await post(w.handleConsultaDocumental, q), { http: 200, ok: true, repetido: true });
	igual('una sola fila', (await sql`select afirmaciones, descartadas, fragmentos, falta from cira_consultas_documentales`).map((x) => ({ ...x })), [{ afirmaciones: 2, descartadas: 0, fragmentos: ['d1.1-aaaaaaaa'], falta: ['la fecha'] }]);
	igual('sin turno', (await post(w.handleConsultaDocumental, { pregunta: 'x' })).http, 400);

	// Condiciones
	await sql`insert into empresas values (1, 'ZZZ Uno'), (2, 'ZZZ Dos')`;
	await sql`insert into empresa_experiencias (empresa_id, exp_year, descripcion) values (1, '2024', ${'Relleno ficticio. '.repeat(30) + 'Trabajo en el Lago de Maracaibo con equipo propio. ' + 'Más relleno. '.repeat(20)}), (2, '2020', 'Trabajo en tierra firme')`;
	await sql`insert into empresa_certifications values (1, false, false, false, false, false, false, false, null), (2, true, false, false, false, false, false, false, 'API Q1 vigente')`;
	const m = await w.comprobarCondiciones(sql, [1, 2, 2], [{ id: 'r1', textos: ['lago de maracaibo'] }, { id: 'r2', textos: ['iso 9001'] }, { id: 'r3', textos: ['api q1'] }, { id: 'r4', textos: ['buceo'] }]);
	igual('experiencia: trae la frase que prueba', [Object.keys(m.get('1')), m.get('1').r1[0].texto.includes('Lago de Maracaibo'), m.get('1').r1[0].texto.length <= 282, m.get('1').r1[0].fecha], [['r1'], true, true, '2024']);
	igual('certificaciones', [m.get('2').r2[0].texto, m.get('2').r3[0].texto, m.get('2').r1], ['ISO 9001', 'API Q1 vigente', undefined]);

	// Tema, lugar y fecha en la misma obra
	await sql`insert into empresas values (3, 'ZZZ Tres'), (4, 'ZZZ Cuatro')`;
	await sql`insert into empresa_experiencias (empresa_id, exp_year, descripcion) values (3, '2012', 'Construcción de gasoducto en Monagas'), (3, '2022', 'Mantenimiento de tanques en Zulia'), (4, '2021', 'Construcción de GASODUCTOS en Zulia'), (4, '2023', 'Pintura de tanques en Zulia')`;
	const fx = { expCond: sql`unaccent(lower(x.descripcion)) ~* '\\mzulia' and x.exp_year::int >= 2021` }, sin = await w.evidenciaFiltros(sql, fx, [3, 4]), conTema = await w.evidenciaFiltros(sql, fx, [3, 4], ['gasoduct', 'línea de gas (alta)']);
	igual('sin tema: la obra más reciente, como antes', [sin.get('3').anio, sin.get('4').anio], ['2022', '2023']);
	igual('con tema: solo la obra que reúne todo', [conTema.has("3"), conTema.get("4").anio], [false, '2021']);

	// Búsqueda registrada tarde, votos y sesiones
	const id = Date.now() * 1000 + 3, log = { id, session_ref: 'sesion-A', n8n_execution_id: '10', user_input: 'ZZZ', result_empresa_ids: [1, 2] };
	const voto = (x = {}) => post(w.handleSearchFeedback, { search_log_id: id, empresa_id: 2, vote: 1, voter_kind: 'staff', voter_ref: 'sesion-A', ...x });
	const antesDe = await voto(); igual('voto antes del registro', [antesDe.http, antesDe.pendiente], [202, true]);
	igual('y no se guardó', (await sql`select count(*)::int as n from cira_search_feedback`)[0].n, 0);
	igual('registro', await post(w.handleSearchLog, log), { http: 200, ok: true, id });
	igual('registro repetido', await post(w.handleSearchLog, log), { http: 200, ok: true, id, repetido: true });
	igual('mismo número, otro turno', (await post(w.handleSearchLog, { ...log, session_ref: 'sesion-B' })).http, 409);
	const v1 = await voto(); igual('voto', [v1.http, v1.updated, v1.rank_position], [200, false, 2]);
	const v2 = await voto({ vote: -1, reason: 'otro_sector' }); igual('cambia de opinión', [v2.http, v2.updated, v2.id === v1.id], [200, true, true]);
	igual('desde otra sesión', (await voto({ voter_ref: 'sesion-B' })).http, 403);
	igual('otra sesión que se parece', (await voto({ voter_ref: 'sesion-A2' })).http, 403);
	igual('empresa que falta', (await voto({ empresa_id: null, vote: -1, reason: 'falta_empresa', voter_ref: 'sesion-A#falta-1' })).http, 200);
	igual('empresa de otra búsqueda', (await voto({ empresa_id: 99 })).http, 422);
	igual('número viejo que no existe', (await voto({ search_log_id: (Date.now() - 120000) * 1000 })).http, 404);
	igual('número normal que no existe', (await voto({ search_log_id: 77 })).http, 404);
	const a = await Promise.all(Array.from({ length: 6 }, () => voto({ empresa_id: 1 }))); igual('seis clics a la vez: un voto', [a.every((x) => x.http === 200), new Set(a.map((x) => x.id)).size], [true, 1]);
	const [{ id: viejo }] = await sql`insert into cira_search_log (session_ref, user_input, result_empresa_ids) values ('sesion-A', 'x', '{1}') returning id`;
	igual('registros anteriores: el voto sigue igual', (await voto({ search_log_id: Number(viejo), empresa_id: 1, voter_ref: 'otra-cosa' })).http, 200);

	// Volumen: 1.000 páginas con 4 secciones
	await sql`with d as (insert into cira_documentos (sitio_id, url_canonica, estado, comprobado_at) select ${sitio}, 'https://ejemplo.test/v/' || g, 'publicado', now() from generate_series(1, 1000) g returning id),
		v as (insert into cira_documento_versiones (documento_id, n, hash, titulo, texto, estado) select id, 1, id::text, 'Nota ' || id, 'x', 'vigente' from d returning id, documento_id)
		insert into cira_fragmentos (version_id, documento_id, orden, seccion, texto, huella, busqueda)
		select v.id, v.documento_id, o, 'S', 'Nota ficticia ' || v.id || ' sobre cursos y afiliación ' || o, md5(v.id::text || o), to_tsvector('spanish', 'nota ficticia ' || v.id || ' sobre cursos y afiliacion ' || o) from v, generate_series(1, 4) o`;
	await sql`update cira_documentos d set version_vigente_id = v.id from cira_documento_versiones v where v.documento_id = d.id and d.version_vigente_id is null`;
	await sql`analyze`;
	const [{ ['QUERY PLAN']: plan }] = await sql`explain (analyze, format json) select f.id from cira_fragmentos f join cira_documentos d on d.id = f.documento_id and d.version_vigente_id = f.version_id where f.busqueda @@ to_tsquery('spanish', 'requisitos & afiliarse')`;
	const t0 = performance.now(); const g = await buscar('requisitos para afiliarse'); const ms = Math.round(performance.now() - t0);
	igual('con 4.000 fragmentos sigue acertando', g.fragmentos[0].url, 'https://ejemplo.test/afiliacion/');
	const [{ t }] = await sql`select pg_size_pretty(pg_total_relation_size('cira_fragmentos') + pg_total_relation_size('cira_documento_versiones') + pg_total_relation_size('cira_documentos')) as t`;
	console.log(`4.000 fragmentos: ${ms} ms en total por la red de prueba, ${plan[0]['Execution Time']} ms en la base, ${t}`);
} finally {
	await sql.end({ timeout: 2 });
	rmSync(dir, { recursive: true, force: true });
}
for (const x of mal) console.log(`FALLA ${x}`);
console.log(`${bien} bien, ${mal.length} mal`);
process.exit(mal.length ? 1 : 0);
