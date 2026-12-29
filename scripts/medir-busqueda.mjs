// TASK-0048: search_empresas y /cira-conocimiento/buscar, antes y después, sobre una base desechable con latencia simulada.
//   CPV_PGLITE=<pglite> node scripts/medir-busqueda.mjs igual  <src de referencia> [args.json]   misma entrada → misma salida, byte a byte
//   CPV_PGLITE=<pglite> node scripts/medir-busqueda.mjs tiempo <src de referencia> [args.json] [redes, p. ej. 02]   idas y vueltas y tiempo SIMULADO
// La referencia es otra copia de src (p. ej. `git archive 05d299a src`). args.json: lista de argumentos de search_empresas (fuera del repo).
import { buildSync } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { abrirBanco, sembrar, vectorDe, espera, azar } from './banco-pg.mjs';

const [modo, refSrc, extra, cuales] = process.argv.slice(2);
if (!['igual', 'tiempo'].includes(modo) || !refSrc) { console.error('Uso: medir-busqueda.mjs igual|tiempo <src de referencia> [args.json]'); process.exit(2); }
const dir = mkdtempSync(join(tmpdir(), 'medir-'));
const armar = async (src, n) => {
	const salida = join(dir, `${n}.mjs`);
	buildSync({ stdin: { contents: `export { buscarEmpresas } from './empresa-tools';`, resolveDir: resolve(src), loader: 'ts' }, nodePaths: [resolve('node_modules')], bundle: true, format: 'esm', platform: 'node', outfile: salida, logLevel: 'error', banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` } });
	let v = 0; return () => import(pathToFileURL(salida) + `?v=${v++}`); // cada import es un isolate nuevo: cachés vacías
};
const isolate = { antes: await armar(refSrc, 'antes'), ahora: await armar('src', 'ahora') };
const banco = await abrirBanco(); await sembrar(banco.db, { categorias: 3000, experiencias: 2000 });
const ia = { ms: 0, llamadas: 0 };
const env = { HYPERDRIVE: { connectionString: banco.url }, AI: { async run(_m, { text }) { ia.llamadas++; await banco.tomar(); await espera(ia.ms); banco.soltar(); return { data: text.map(vectorDe) }; } } };
const correr = async (w, args) => {
	const espero = [], ctx = { waitUntil: (p) => espero.push(p) };
	banco.cero(); ia.llamadas = 0; const t = performance.now();
	let texto; try { texto = (await w.buscarEmpresas(env, args, undefined, ctx)).content[0].text; } catch (e) { texto = `ERROR ${e.message}`; }
	const ms = performance.now() - t; await Promise.allSettled(espero);
	return { texto, ms, consultas: banco.n.consultas, idas: banco.n.idas, conexiones: banco.n.conexiones, ia: ia.llamadas };
};

// Como llama CIRA: grupos, perfil de prueba, ramas y explicación.
const C = (x) => ({ explain: true, limit: 40, filtros: { sin_ampliar: true }, ...x, grupos: true, perfil: 'test', ramas: true });
const Q = (query, ...resolvedPhrases) => ({ queryIntent: 'SERVICE', query, ...(resolvedPhrases.length ? { resolvedPhrases } : {}) });
const TIPICAS = [
	C(Q('soldadura', 'soldadura', 'soldad', 'SOLDAR')), C(Q('valvulas', 'válvulas', 'valvul', 'Suministro de válvulas')),
	C({ ...Q('mantenimiento de compresores', 'mantenimiento de compresores', 'compresor', 'compresores de gas'), filtros: { sin_ampliar: true, lugar_cualquiera: ['Zulia'] } }),
	C({ ...Q('gruas', 'grúas', 'grua', 'alquiler de grúas', 'izamiento'), filtros: { sin_ampliar: true, experiencia: { estados: ['Monagas'], desde: 2015 } }, tema_proyecto: ['grua', 'izamiento'], comprobar: [{ id: 'r1', textos: ['iso 9001'] }, { id: 'r2', textos: ['costa afuera'] }] }),
	C({ ...Q('tratamiento de aguas', 'tratamiento de aguas', 'aguas residuales'), lugar: 'la Faja' }), C({ queryIntent: 'SECTOR', filtros: { sin_ampliar: true, sectores: ['CONSTRUCCIÓN'], sede_estados: ['Zulia'] } }),
];
const corpus = () => {
	const r = azar(7), de = (xs) => xs[Math.floor(r() * xs.length)], out = [...TIPICAS];
	const T = ['soldadura', 'válvulas', 'compresores', 'gandolas', 'grúas', 'tuberias', 'cementación', 'perforación direccional', 'guaya eléctrica', 'balancines', 'vialidad', 'inspección no destructiva', 'pintura', 'catering', 'control de sólidos', 'reciclaje', 'cabrias', 'mecha', 'revestidores', 'gasoductos', 'calderas', 'buceo industrial', 'machín', 'caballito', 'chupón', 'flare', 'ISO 9001', 'API Q1', 'consturccion', 'soldadra', 'zapatos deportivos', 'xqzv', 'ab', 'energia solar', 'sísmica', 'FICTICIA 19', 'bombas de cavidad progresiva para pozos', 'operadores', 'medico cirujano infantil', 'tractocamión', "d'agua; drop", '50% de "algo" _x'];
	const V = ['', 'mantenimiento de ', 'alquiler de ', 'fabricantes de '], L = ['Zulia', 'Monagas', 'Maracaibo', 'la Faja', 'Lago', 'El Furrial', 'Carabobo', 'Anaco', 'Cerro Negro', 'Atlantis'];
	const F = [{ sede_estados: ['Zulia'] }, { sede_ciudades: ['Anaco'] }, { excluir_sede_estados: ['Zulia', 'Monagas'] }, { excluir_sede_ciudades: ['Caracas'] }, { sectores: ['AMBIENTE', 'TRANSPORTE'] }, { excluir_sectores: ['CONSTRUCCIÓN'] }, { lugar_cualquiera: ['Zulia', 'Punto Fijo'] }, { texto_cualquiera: ['costa afuera', 'planta'] }, { experiencia: { estados: ['Zulia', 'Falcón'], desde: 2018 } }, { experiencia: { textos: ['petropiar'], hasta: 2020 } }, { ids: [1, 5, 9, 40, 77, 120, 200, 333] }, { excluir_ids: [1, 2, 3, 4, 5, 6] }];
	const llano = (s) => s.normalize('NFD').replace(/\p{M}/gu, '');
	for (const t of T) for (const v of V) {
		const q = v + t, frases = [q, llano(q), t.slice(0, Math.max(3, t.length - 2)), de(T)].slice(0, 1 + Math.floor(r() * 4)), x = Q(llano(q), ...frases);
		if (r() < 0.4) x.filtros = { sin_ampliar: r() < 0.6, ...de(F) }; if (r() < 0.25) x.lugar = de(L);
		if (r() < 0.25) x.comprobar = [{ id: 'r1', textos: [de(['iso 9001', 'api q1', 'aws'])] }, { id: 'r2', textos: [de(['lago', 'faja', 'personal propio']), 'planta'] }];
		if (x.filtros?.experiencia) x.tema_proyecto = [llano(t).slice(0, 80), 'servicio'].filter((s) => s.length >= 3);
		out.push(C(x));
	}
	for (const t of T) { out.push({ query: t }, { query: t, explain: true, resolvedPhrases: [t, de(T)] }, { query: t, grupos: true, limit: 5 }, { query: t, perfil: 'test', ciudad: 'maracaibo' }, { query: t, lugar: de(L), sector: de(['construccion', 'pozos', undefined]) }); }
	for (const l of L) out.push({ lugar: l }, { lugar: l, perfil: 'test', explain: true }, { query: 'operadores', lugar: l }, C({ query: 'operadoras', lugar: l }), { lugar: l, filtros: { sin_ampliar: true, sectores: ['OPERADOR'] } });
	for (const f of F) out.push({ filtros: f }, C({ filtros: { sin_ampliar: true, ...f }, comprobar: [{ id: 'r1', textos: ['pdvsa'] }], tema_proyecto: ['valvula', 'soldadura'] }));
	out.push({ sector: 'construccion' }, { ciudad: 'zulia', explain: true }, { categoria_codigo: 'CPV-05' }, { categoria_codigo: 'CPV-05', tipo_oferta: 'servicio' }, { query: 'valvulas', categoria_codigo: 'CPV-02' }, {}, { query: 'gandola', debug: true });
	return out;
};
const med = (xs, p = 0.5) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const externos = extra ? JSON.parse(readFileSync(extra, 'utf8')) : [];

if (modo === 'igual') {
	const casos = [...corpus(), ...externos.map((g) => ({ ...g, grupos: true, perfil: 'test', ramas: true }))];
	// El mismo isolate en las dos versiones (cachés calientes) y uno nuevo cada 25 búsquedas (cachés frías).
	let a, b, mal = 0, vacias = 0, errores = 0, bytes = 0; const suma = { antes: [0, 0], ahora: [0, 0] };
	const sinTiempos = (t) => t.replace(/"(timings?_?[mM]s|timingsMs|[a-z_]*_ms)": (\{[^}]*\}|[\d.]+)/g, '"$1": 0');
	for (const [i, g] of casos.entries()) {
		if (i % 25 === 0) { a = await isolate.antes(); b = await isolate.ahora(); }
		const x = await correr(a, g), y = await correr(b, g);
		if (sinTiempos(x.texto) !== sinTiempos(y.texto)) { mal++; if (mal <= 5) { let k = 0; while (x.texto[k] === y.texto[k]) k++; console.log(`DISTINTA ${JSON.stringify(g)}\n  antes …${x.texto.slice(Math.max(0, k - 80), k + 120)}\n  ahora …${y.texto.slice(Math.max(0, k - 80), k + 120)}`); } }
		if (x.texto.length < 200) vacias++;  if (x.texto.startsWith('ERROR')) { errores++; if (errores < 4) console.log(x.texto.slice(0, 160), JSON.stringify(g).slice(0, 200)); } bytes += x.texto.length;
		for (const [n, z] of [['antes', x], ['ahora', y]]) { suma[n][0] += z.consultas; suma[n][1] += z.idas; }
	}
	console.log(`${casos.length} búsquedas (${externos.length} externas) · ${casos.length - mal} idénticas · ${mal} distintas · ${vacias} con respuesta vacía o corta · ${errores} con error en las dos · ${bytes} bytes comparados`);
	console.log(`consultas/idas en total: antes ${suma.antes.join('/')} · ahora ${suma.ahora.join('/')}`);
	process.exitCode = mal ? 1 : 0;
} else {
	const lote = [...TIPICAS, ...externos.filter((_, i) => i % Math.ceil(externos.length / 14 || 1) === 0).map((g) => ({ ...g, grupos: true, perfil: 'test', ramas: true }))];
	const REDES = [['ida y vuelta 30 ms, sin más', { rtt: 30 }, 0], ['30 ms + IA 394', { rtt: 30 }, 394], ['5 ms, base 10 ms/consulta, IA 394', { rtt: 5, conexion: 5, exec: 10 }, 394], ['ídem con cupo de 6 a la vez', { rtt: 5, conexion: 5, exec: 10, cupo: 6 }, 394], ['5 ms, base 20 ms/consulta, IA 394', { rtt: 5, conexion: 5, exec: 20 }, 394]];
	banco.poner({ memo: true });
	for (const n of ['antes', 'ahora']) { const w = await isolate[n](); for (const g of lote) await correr(w, g); } // llena la memoria del banco: el tiempo medido es solo el simulado
	console.log(`${lote.length} búsquedas como las de CIRA · tiempos SIMULADOS (ms), p50 / p90`);
	for (const [nombre, red, ms] of REDES.filter((_, i) => !cuales || cuales.includes(String(i)))) for (const cache of ['caliente', 'fría']) {
		banco.poner({ rtt: 0, conexion: 0, exec: 0, cupo: 0, ...red }); ia.ms = ms; const f = {};
		for (const n of ['antes', 'ahora']) { let w = await isolate[n](); await correr(w, { query: 'calderas', perfil: 'test' }); const rs = []; for (const g of lote) { if (cache === 'fría') w = await isolate[n](); rs.push(await correr(w, g)); } f[n] = rs; }
		const t = (n) => `${Math.round(med(f[n].map((x) => x.ms)))} / ${Math.round(med(f[n].map((x) => x.ms), 0.9))}`, m = (n, c) => med(f[n].map((x) => x[c]));
		console.log(`${nombre} · config ${cache}: antes ${t('antes')} · ahora ${t('ahora')} | consultas ${m('antes', 'consultas')} → ${m('ahora', 'consultas')} · idas ${m('antes', 'idas')} → ${m('ahora', 'idas')} · conexiones ${m('antes', 'conexiones')} → ${m('ahora', 'conexiones')} · IA ${m('antes', 'ia')} → ${m('ahora', 'ia')}`);
	}
}
await banco.cerrar(); rmSync(dir, { recursive: true, force: true }); process.exit();
