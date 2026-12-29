// TASK-0048: ¿llega al modelo la página que responde? Mide /cira-conocimiento/buscar sobre las páginas sintéticas, solas y entre páginas de relleno.
//   CPV_PGLITE=<pglite> node scripts/medir-recuperacion.mjs <src> <repo Laravel con la migración> <carpeta casos de task0048> [--fallos] [--mensajes=lista.json]
import { buildSync } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { abrirBanco, azar } from './banco-pg.mjs';

const [src, laravel, casos, ...op] = process.argv.slice(2), verFallos = op.includes('--fallos'), mensajes = op.find((x) => x.startsWith('--mensajes='))?.slice(11);
if (!casos) { console.error('Uso: medir-recuperacion.mjs <src> <repo Laravel> <carpeta casos> [--fallos]'); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), 'recup-')), salida = join(dir, 'w.mjs');
buildSync({ stdin: { contents: `export * from './conocimiento-web';`, resolveDir: resolve(src), loader: 'ts' }, nodePaths: [resolve('node_modules')], bundle: true, format: 'esm', platform: 'node', outfile: salida, logLevel: 'error', banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` } });
const w = await import(pathToFileURL(salida));
const json = (f) => JSON.parse(readFileSync(f, 'utf8')), llano = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const documentos = json(join(casos, 'documentos_sinteticos.json')).documentos.filter((d) => !d.estado || d.estado === 'publicado');
const conCita = ['reservado', 'segundo'].flatMap((f) => json(join(casos, `${f}.json`)).casos.flatMap((c) => c.turnos.map((t, i) => ({ id: `${c.id}#${i}`, q: t.m, previa: i ? c.turnos[i - 1].m : null, cita: t.espera?.cita })).filter((t) => t.cita)));
const lote = (f) => json(new URL(`./fixtures/${f}.json`, import.meta.url)).casos.map(([q, cita, previa], i) => ({ id: `${f[14]}${i + 1}`, q, cita, previa: previa ?? null }));
const LOTES = { 'casos con cita (G y S)': conCita };
for (const f of ['recuperacion-reformulaciones', 'recuperacion-validacion']) try { LOTES[f] = lote(f); } catch { /* aún no existe */ }

/** Páginas de relleno con el vocabulario común de una cámara; ninguna responde los casos. */
function relleno(n) {
	const r = azar(11), de = (xs) => xs[Math.floor(r() * xs.length)], T = ['corrosión', 'metrología', 'logística portuaria', 'ciberseguridad', 'energía solar', 'gestión de residuos', 'motores a gas', 'control de pozos', 'geomecánica', 'medición de flujo'], P = ['Bogotá', 'Houston', 'Puerto Ordaz', 'Lima', 'Madrid', 'San Cristóbal'];
	return Array.from({ length: n }, (_, i) => ({ url: `https://ejemplo.test/n/${i}/`, titulo: de([`Boletín semanal ${i}`, `Nota de prensa: ${de(T)}`, `Reseña: jornada de ${de(T)}`, `Artículo técnico: ${de(T)}`, `Entrevista ${i}`]), publicado: `20${20 + (i % 7)}-0${1 + (i % 9)}-15`, secciones: [
		['Resumen', `Una delegación de empresas del sector conversó sobre ${de(T)} en ${de(P)}. La cámara destacó el trabajo de los equipos técnicos y la importancia de la formación continua.`],
		[de(['Detalles', 'Contexto', 'Opinión']), `El encuentro reunió a ${20 + Math.floor(r() * 200)} personas. Los ponentes hablaron de ${de(T)} y ${de(T)}, del costo de los equipos y de los requisitos de calidad de cada proyecto. ${de(['El documento está disponible para consulta.', 'La empresa anfitriona agradeció la asistencia.', 'Se anunciará una nueva fecha.', 'Los miembros del panel respondieron preguntas del público.'])}`] ] }));
}
const banco = await abrirBanco();
for (const m of readFileSync(join(laravel, 'database/migrations/2026_12_29_120000_create_cira_sitios_tables.php'), 'utf8').matchAll(/<<<'SQL'\r?\n([\s\S]*?)\r?\n\s*SQL\b/g)) await banco.db.exec(m[1]);
const q1 = async (t, p) => (await banco.db.query(t, p)).rows[0];
const { id: sitio } = await q1(`insert into cira_sitios (nombre, url_base, autorizado_respuestas) values ('ZZZ', 'https://ejemplo.test/', true) returning id`);
async function publicar(d) {
	const { id: doc } = await q1(`insert into cira_documentos (sitio_id, url_canonica, titulo, estado, comprobado_at) values ($1, $2, $3, 'publicado', now()) returning id`, [sitio, d.url, d.titulo]);
	const { id: v } = await q1(`insert into cira_documento_versiones (documento_id, n, hash, titulo, texto, publicado, estado) values ($1, 1, $2, $3, 'x', $4, 'vigente') returning id`, [doc, d.url, d.titulo, d.publicado ?? null]);
	for (const [i, [s, t]] of d.secciones.entries()) await banco.db.query(`insert into cira_fragmentos (version_id, documento_id, orden, seccion, texto, huella, busqueda) values ($1, $2, $3, $4, $5, $6, setweight(to_tsvector('spanish', $7), 'A') || setweight(to_tsvector('spanish', $8), 'B') || setweight(to_tsvector('spanish', $9), 'C'))`, [v, doc, i + 1, s, t, createHash('sha256').update(llano(s + '|' + t)).digest('hex'), llano(d.titulo), llano(s), llano(t)]);
	await banco.db.query('update cira_documentos set version_vigente_id = $1 where id = $2', [v, doc]);
}
for (const d of documentos) await publicar(d);
const env = { MCP_TOKEN: 'zzz', HYPERDRIVE: { connectionString: banco.url } }, idDe = new Map(documentos.map((d) => [d.url, d.id]));
const espero = [], ctx = { waitUntil: (p) => espero.push(p) };
let lento = 0;
const buscar = async (consulta, previa) => { const t = performance.now(), r = await (await w.handleConocimientoBuscar(new Request('https://w.test/', { method: 'POST', headers: { Authorization: 'Bearer zzz' }, body: JSON.stringify({ consulta, previa, limite: 8 }) }), env, ctx)).json(); lento += performance.now() - t; return r; };
for (const nombre of ['14 páginas', '14 + 400 de relleno']) {
	if (nombre !== '14 páginas') { for (const d of relleno(400)) await publicar(d); await banco.db.exec('analyze'); }
	for (const [que, casosDe] of Object.entries(LOTES)) {
		let llega = 0, primera = 0, tres = 0, bytes = 0; const fallos = [];
		for (const c of casosDe) {
			const r = await buscar(c.q, c.previa); if (!r.fragmentos) throw new Error(JSON.stringify(r));
			const orden = [...new Set(r.fragmentos.map((f) => idDe.get(f.url) ?? 'relleno'))], pos = c.cita.map((x) => orden.indexOf(x));
			bytes += r.fragmentos.reduce((a, f) => a + f.texto.length, 0);
			if (pos.every((p) => p >= 0)) llega++; else fallos.push(`${c.id} ${c.q} → falta ${c.cita.filter((_, i) => pos[i] < 0)} · llegó ${orden.slice(0, 5)}`);
			if (pos[0] === 0 || pos[1] === 0) primera++; if (pos.every((p) => p >= 0 && p < 3)) tres++;
		}
		console.log(`${nombre} · ${que}: llega ${llega}/${casosDe.length} · entre las 3 primeras páginas ${tres} · primera ${primera} · ${Math.round(bytes / casosDe.length)} caracteres · ${Math.round(lento / casosDe.length)} ms por pregunta en esta base`); lento = 0;
		if (verFallos) for (const f of fallos) console.log('   ' + f);
	}
}
// Mensajes de búsqueda de empresas: ¿cuántos no tocan ninguna página? (lo que ahorraría saberlo sin red)
if (mensajes) { const ms = json(mensajes); let nada = 0; for (const m of ms) if (!(await buscar(m, null)).fragmentos.length) nada++; console.log(`mensajes sin ninguna página: ${nada}/${ms.length} con 414 páginas`); }
for (const [que, rtt, conexion] of [['30 ms por ida y vuelta', 30, 30], ['5 ms', 5, 5]]) {
	await Promise.all(espero.splice(0)); banco.poner({ rtt, conexion, memo: true }); const ts = []; let idas = 0;
	for (const c of [...conCita, ...conCita].slice(0, 60)) { banco.cero(); const t = performance.now(); await buscar(c.q, c.previa); ts.push(performance.now() - t); idas = Math.max(idas, banco.n.idas); await Promise.all(espero.splice(0)); }
	ts.splice(0, conCita.length); ts.sort((a, b) => a - b); console.log(`tiempo SIMULADO, ${que}: p50 ${Math.round(ts[Math.floor(ts.length / 2)])} ms · máximo ${idas} idas y vueltas más la conexión`);
}
await banco.cerrar(); rmSync(dir, { recursive: true, force: true }); process.exit();
