// TASK-0042: pruebas de la copia aislada con `filtros`.
//  1. Identidad: sin `filtros`, la copia devuelve lo mismo que el Worker vivo (mismas empresas, mismo orden, mismo
//     lugar) para el corpus de regresión (32) y 9 consultas de humo con lugar, con y sin perfil de prueba.
//  2. Filtros: cada empresa devuelta cumple el filtro, comprobado contra una instantánea de staging (fuera del repo).
//  3. Esquema: campos desconocidos y combinaciones inválidas se rechazan; `sin_ampliar` evita el respaldo nacional.
// Uso: CPV_MCP_TOKEN=... node scripts/probar-filtros.mjs <url copia /mcp> <url vivo /mcp> <oraculo.json>
import { readFileSync } from 'node:fs';

const [COPIA, VIVO, ORACULO] = process.argv.slice(2);
const TOKEN = (process.env.CPV_MCP_TOKEN || '').trim();
const oraculo = new Map(JSON.parse(readFileSync(ORACULO, 'utf8')).map((e) => [String(e.id), e]));
const casos = JSON.parse(readFileSync(new URL('./fixtures/regression-cases.json', import.meta.url), 'utf8'));

async function llamar(url, args) {
	const res = await fetch(url, {
		method: 'POST',
		headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_empresas', arguments: args } }),
	});
	const txt = await res.text();
	const linea = txt.split('\n').find((l) => l.startsWith('data:'));
	const j = JSON.parse(linea ? linea.slice(5) : txt);
	if (j.error) return { error: j.error.message || JSON.stringify(j.error) };
	if (j.result?.isError) return { error: j.result.content?.[0]?.text || 'isError' };
	const cuerpo = JSON.parse(j.result.content[0].text);
	if (cuerpo.error) return { error: cuerpo.error };
	return Array.isArray(cuerpo) ? { resultados: cuerpo } : cuerpo;
}

const plano = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
let ok = 0, mal = 0;
const anotar = (bien, nombre, detalle = '') => {
	bien ? ok++ : mal++;
	console.log(`${bien ? 'PASS' : 'FAIL'}  ${nombre}${detalle ? '  ' + detalle : ''}`);
};

// 1. Identidad
const consultas = Object.values(casos.groups).flat().map((q) => ({ query: q }));
const humo = [
	{ lugar: 'Machiques' }, { lugar: 'Cabimas' }, { lugar: 'el lago' }, { lugar: 'la faja' }, { lugar: 'Anzoátegui' },
	{ query: 'mantenimiento', lugar: 'Machiques' }, { query: 'inspeccion', lugar: 'Monagas' }, { query: 'operadores', lugar: 'la faja' }, { query: 'construccion', lugar: 'oriente' },
];
const firma = (r) => JSON.stringify({ ids: (r.resultados || []).map((x) => x.id), lugar: r.lugar ? { ...r.lugar, version: undefined } : null, error: r.error || null });
for (const perfil of [undefined, 'test']) {
	let iguales = 0;
	const distintos = [];
	for (const a of [...consultas, ...humo]) {
		const args = { grupos: true, ...(perfil ? { perfil } : {}), ...a };
		const [x, y] = await Promise.all([llamar(COPIA, args), llamar(VIVO, args)]);
		firma(x) === firma(y) ? iguales++ : distintos.push(JSON.stringify(a));
	}
	anotar(distintos.length === 0, `identidad sin filtros, perfil=${perfil ?? 'ninguno'}`, `${iguales}/${consultas.length + humo.length} idénticas${distintos.length ? ' · distintas: ' + distintos.join(' ') : ''}`);
}

// 2. Filtros contra la instantánea
const estadoDe = (e) => plano(e.estado);
const ciudadDe = (e) => plano(e.ciudad);
const sectores = (e) => (e.sectores || []).map(plano);
const expAnio = (x) => (/^\d{4}$/.test(String(x.a)) ? Number(x.a) : null);
const pruebas = [
	{ n: 'sede_estados Zulia + texto', a: { query: 'mantenimiento', filtros: { sede_estados: ['Zulia'] } }, c: (e) => estadoDe(e) === 'zulia' },
	{ n: 'sede_ciudades Maturín, sin texto', a: { filtros: { sede_ciudades: ['Maturín'] } }, c: (e) => ciudadDe(e) === 'maturin', min: 1 },
	{ n: 'excluir_sede_estados Distrito Capital', a: { query: 'tanques', filtros: { excluir_sede_estados: ['Distrito Capital'] } }, c: (e) => estadoDe(e) !== 'distrito capital' },
	{ n: 'sectores Operadores', a: { filtros: { sectores: ['OPERADORES'] } }, c: (e) => sectores(e).some((s) => s.includes('operador')), min: 1 },
	{ n: 'excluir_sectores Suplidores + texto', a: { query: 'valvulas', filtros: { excluir_sectores: ['SUPLIDORES'] } }, c: (e) => !sectores(e).some((s) => s.includes('suplidor')) },
	{ n: 'experiencia desde 2023 en Anzoátegui', a: { filtros: { experiencia: { estados: ['Anzoátegui'], desde: 2023 } } }, c: (e) => (e.exps || []).some((x) => expAnio(x) >= 2023), min: 1, ev: true },
	{ n: 'experiencia textos costa afuera desde 2021', a: { filtros: { experiencia: { textos: ['costa afuera', 'offshore'], desde: 2021 } } }, c: (e) => (e.exps || []).some((x) => expAnio(x) >= 2021 && /costa afuera|offshore/.test(plano(x.d))), min: 1, ev: true },
	{ n: 'experiencia en Zulia + texto bombas', a: { query: 'bombas', filtros: { experiencia: { estados: ['Zulia'] } } }, c: () => true, ev: true },
	{ n: 'lugar_cualquiera Cabimas', a: { filtros: { lugar_cualquiera: ['Cabimas'] } }, c: (e) => ciudadDe(e) === 'cabimas' || (e.exps || []).some((x) => /\bcabimas\b/.test(plano(x.d))), min: 2 },
	{ n: 'lugar_cualquiera Machiques', a: { filtros: { lugar_cualquiera: ['Machiques'] } }, c: (e) => ciudadDe(e) === 'machiques' || (e.exps || []).some((x) => /\bmachiques\b/.test(plano(x.d))), min: 1 },
	{ n: 'ids', a: { query: 'construccion', filtros: { ids: [210, 208, 209] } }, c: (e) => ['210', '208', '209'].includes(String(e.id)) },
	{ n: 'excluir_ids', a: { query: 'construccion', filtros: { excluir_ids: [210] } }, c: (e) => String(e.id) !== '210' },
	{ n: 'sede Monagas + texto en dos grupos', a: { query: 'inspeccion', grupos: true, filtros: { sede_estados: ['Monagas'] } }, c: (e) => estadoDe(e) === 'monagas' },
];
for (const p of pruebas) {
	const r = await llamar(COPIA, { grupos: true, perfil: 'test', ...p.a });
	if (r.error) { anotar(false, p.n, r.error); continue; }
	const filas = r.resultados || [];
	const fallan = filas.filter((f) => { const e = oraculo.get(String(f.id)); return !e || !p.c(e); });
	const sinEv = p.ev ? filas.filter((f) => !f.filtro_evidencia) : [];
	anotar(fallan.length === 0 && filas.length >= (p.min ?? 0) && sinEv.length === 0, p.n, `${filas.length} filas, ${fallan.length} incumplen${sinEv.length ? `, ${sinEv.length} sin evidencia` : ''}`);
}

// 3. Esquema y no ampliar
const rechazo = async (n, a) => { const r = await llamar(COPIA, a); anotar(!!r.error, n, r.error ? String(r.error).slice(0, 90) : 'aceptado'); };
await rechazo('campo desconocido dentro de filtros', { query: 'grua', filtros: { desde: 2020 } });
await rechazo('experiencia vacía', { query: 'grua', filtros: { experiencia: {} } });
await rechazo('desde posterior a hasta', { query: 'grua', filtros: { experiencia: { desde: 2024, hasta: 2020 } } });
{
	const sin = await llamar(COPIA, { query: 'mantenimiento', lugar: 'Machiques', grupos: true, perfil: 'test' });
	const con = await llamar(COPIA, { query: 'mantenimiento', lugar: 'Machiques', grupos: true, perfil: 'test', filtros: { sin_ampliar: true } });
	anotar(sin.lugar?.respaldo === true && (con.resultados || []).length === 0 && con.filtros?.respaldo_evitado === true, 'sin_ampliar evita el respaldo nacional', `sin: ${(sin.resultados || []).length} (respaldo ${sin.lugar?.respaldo}) · con: ${(con.resultados || []).length}`);
}
console.log(`\n${ok} PASS, ${mal} FAIL`);
process.exit(mal ? 1 : 0);
