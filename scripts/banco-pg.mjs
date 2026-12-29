// TASK-0048: PostgreSQL desechable DENTRO del proceso (pglite) detrás del protocolo real de PostgreSQL, con latencia inyectada y conteo de
// idas y vueltas. El Worker se conecta con su cliente de siempre (postgres.js). Todos los datos son inventados.
// pglite no es dependencia del repo: se pasa su carpeta (CPV_PGLITE=<node_modules/@electric-sql/pglite>).
import net from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// setTimeout en Windows redondea a ~15 ms: las esperas se cumplen girando en setImmediate.
const pendientes = [];
let girando = false;
const girar = () => { const t = performance.now(); for (let i = pendientes.length - 1; i >= 0; i--) if (pendientes[i].t <= t) pendientes.splice(i, 1)[0].f(); if (pendientes.length) setImmediate(girar); else girando = false; };
export const espera = (ms) => (ms <= 0 ? Promise.resolve() : new Promise((f) => { pendientes.push({ t: performance.now() + ms, f }); if (!girando) { girando = true; setImmediate(girar); } }));

export async function abrirBanco() {
	const dir = process.env.CPV_PGLITE;
	if (!dir) { console.error('Falta CPV_PGLITE (carpeta de @electric-sql/pglite).'); process.exit(2); }
	const de = (p) => import(pathToFileURL(join(resolve(dir), 'dist', p)));
	const [{ PGlite }, { vector }, { unaccent }, { pg_trgm }] = await Promise.all([de('index.js'), de('vector/index.js'), de('contrib/unaccent.js'), de('contrib/pg_trgm.js')]);
	const db = await PGlite.create({ extensions: { vector, unaccent, pg_trgm } });
	await db.exec("set client_min_messages to warning; set log_min_messages to panic");
	/** rtt: ida y vuelta por mensaje que espera respuesta; conexion: abrir una; exec: trabajo de la base por consulta o por rama de un lote; cupo: conexiones + IA a la vez. */
	const red = { rtt: 0, conexion: 0, exec: 0, cupo: 0, memo: false };
	const n = { consultas: 0, idas: 0, conexiones: 0, registro: [] };
	const memo = new Map();
	let usados = 0; const cola = [];
	const tomar = () => (!red.cupo || usados < red.cupo ? (usados++, Promise.resolve()) : new Promise((f) => cola.push(f)));
	const soltar = () => { const f = cola.shift(); f ? f() : usados--; };
	let turno = Promise.resolve();
	const crudo = (b) => (turno = turno.then(() => db.execProtocolRaw(b, { syncToFs: false }), () => db.execProtocolRaw(b, { syncToFs: false })));
	const SYNC = Buffer.from([0x53, 0, 0, 0, 4]);
	const tieneError = (b) => { for (let i = 0; i + 5 <= b.length; i += 1 + b.readInt32BE(i + 1)) if (b[i] === 0x45) return true; return false; };
	const cad = (b, i) => { const f = b.indexOf(0, i); return [b.toString('utf8', i, f), f + 1]; };
	const LISTO = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

	const servidor = net.createServer((s) => {
		s.setNoDelay(true); s.on('error', () => {});
		let buf = Buffer.alloc(0), inicio = true, atomo = [], roto = false, salida = Promise.resolve(), cerrado = false;
		const sqlDe = new Map(), mio = tomar();
		s.on('close', () => { if (!cerrado) { cerrado = true; mio.then(soltar); } });
		const responder = (p, ms) => { const llega = performance.now(); salida = salida.then(async () => { const r = await p, b = r.b ?? r; await espera(llega + ms + red.exec * (r.ramas ?? 0) - performance.now()); if (!s.destroyed) s.write(b); }); };
		const correr = async (ms, tipo) => {
			// Mensajes hasta Flush (H) o Sync (S): una ida y vuelta.
			let clave = '', ejecuta = false, texto = '';
			for (const m of ms) {
				if (m[0] === 0x50) { const [nom, i] = cad(m, 5), [q] = cad(m, i); sqlDe.set(nom, q); clave += 'P' + q; texto = q; }
				else if (m[0] === 0x42) { const [, i] = cad(m, 5), [nom, j] = cad(m, i); clave += 'B' + sqlDe.get(nom) + m.toString('latin1', j); texto = sqlDe.get(nom); ejecuta = true; }
				else if (m[0] === 0x51) { clave += 'Q' + m.toString('latin1', 5); ejecuta = true; }
			}
			if (roto) { roto = false; if (tipo === 'S') return { b: LISTO, ramas: 0 }; }
			if (ejecuta) { n.consultas++; n.registro.push(texto); }
			n.idas++;
			const ramas = Math.max(1, texto.split(' as _r, x.*').length - 1), k = tipo + clave, esLectura = !/^\s*(insert|update|delete|create|drop|alter|with d as)/i.test(texto);
			if (red.memo && ejecuta && esLectura && memo.has(k)) return { b: memo.get(k), ramas: ejecuta ? ramas : 0 };
			let b = Buffer.from(await crudo(Buffer.concat(ms)));
			if (tipo === 'H' && tieneError(b)) { roto = true; await crudo(SYNC); }
			if (ejecuta && !tieneError(b)) memo.set(k, b);
			return { b, ramas: ejecuta ? ramas : 0 };
		};
		s.on('data', (d) => {
			buf = Buffer.concat([buf, d]);
			for (;;) {
				if (inicio) {
					if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
					buf = buf.subarray(buf.readInt32BE(0)); inicio = false; n.conexiones++;
					const par = (a, v) => { const x = Buffer.from(`${a}\0${v}\0`), h = Buffer.alloc(5); h[0] = 0x53; h.writeInt32BE(x.length + 4, 1); return Buffer.concat([h, x]); };
					const hola = Buffer.concat([Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]), par('client_encoding', 'UTF8'), par('server_version', '17.0'), LISTO]);
					responder(mio.then(async () => { await espera(red.conexion); return hola; }), 0);
					continue;
				}
				if (buf.length < 5 || buf.length < 1 + buf.readInt32BE(1)) return;
				const l = 1 + buf.readInt32BE(1), m = buf.subarray(0, l); buf = buf.subarray(l);
				const t = String.fromCharCode(m[0]);
				if (t === 'X') { espera(red.rtt).then(() => s.end()); return; }
				atomo.push(Buffer.from(m));
				if (t === 'S' || t === 'H' || t === 'Q') { const a = atomo; atomo = []; responder(correr(a, t), red.rtt); }
			}
		});
	});
	await new Promise((f) => servidor.listen(0, '127.0.0.1', f));
	const url = `postgres://x:x@127.0.0.1:${servidor.address().port}/postgres`;
	return { db, url, red, n, memo, tomar, soltar, poner(o) { Object.assign(red, o); }, cero() { n.consultas = n.idas = n.conexiones = 0; n.registro = []; }, async cerrar() { servidor.close(); await db.close(); } };
}

// ── Directorio inventado ──
export function azar(semilla) { let a = semilla >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const llano = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Vector determinista por trigramas: frases parecidas quedan cerca. Hace de bge-m3 (no lo imita en calidad). */
export function vectorDe(texto) {
	const v = new Float64Array(1024), t = ` ${llano(texto).replace(/[^a-z0-9]+/g, ' ')} `;
	for (let i = 0; i + 3 <= t.length; i++) { let h = 2166136261; for (let j = i; j < i + 3; j++) h = Math.imul(h ^ t.charCodeAt(j), 16777619); v[(h >>> 0) % 1024] += 1; }
	const m = Math.hypot(...v) || 1; return Array.from(v, (x) => Math.round((x / m) * 1e6) / 1e6);
}
const SECTORES = ['CONSTRUCCIÓN', 'SERVICIOS A POZOS', 'OPERADOR PRIVADO', 'SERVICIOS ASOCIADOS', 'AMBIENTE', 'TRANSPORTE Y LOGÍSTICA', 'INGENIERÍA Y CONSULTORÍA', 'PROCURA Y SUMINISTRO'];
const TEMAS = ['soldadura', 'válvulas', 'compresores', 'gandolas', 'grúas', 'tuberías', 'cementación', 'perforación direccional', 'guaya eléctrica', 'balancines', 'bombas de cavidad progresiva', 'tratamiento de aguas', 'vialidad y drenajes', 'inspección no destructiva', 'pintura industrial', 'andamios', 'catering', 'control de sólidos', 'fluidos de perforación', 'automatización', 'instrumentación', 'transporte de carga pesada', 'camiones de vacío', 'saneamiento de fosas', 'reciclaje de aceites', 'cabrias', 'mechas de perforación', 'revestidores', 'gasoductos', 'tanques de almacenamiento', 'motores eléctricos', 'generadores', 'seguridad industrial', 'laboratorio de crudos', 'geología', 'sísmica', 'capacitación técnica', 'buceo industrial', 'mechurrios', 'calderas'];
const VERBOS = ['Mantenimiento de', 'Fabricación de', 'Suministro de', 'Alquiler de', 'Reparación de', 'Inspección de', 'Construcción de', 'Servicios de'];
const CIUDADES = [['Maracaibo', 'ZULIA'], ['Cabimas', 'ZULIA'], ['Ciudad Ojeda', 'ZULIA'], ['Maturín', 'MONAGAS'], ['Punta de Mata', 'MONAGAS'], ['Anaco', 'ANZOÁTEGUI'], ['Barcelona', 'ANZOÁTEGUI'], ['El Tigre', 'ANZOÁTEGUI'], ['Caracas', 'DISTRITO CAPITAL'], ['Valencia', 'CARABOBO'], ['Punto Fijo', 'FALCÓN'], ['Barinas', 'BARINAS']];
const LUGARES = ['el Lago de Maracaibo', 'la Faja Petrolífera del Orinoco', 'El Furrial', 'Refinería El Palito', 'Zulia', 'Monagas', 'Anaco', 'el Complejo Jose', 'Punto Fijo', 'Petrocedeño', 'campo Boscán', 'costa afuera'];
const NOMBRES = ['Ficticia', 'Inventada', 'Imaginaria', 'Ejemplar', 'Supuesta', 'Hipotética', 'Simulada', 'Teórica', 'Modelo', 'Muestra'];

export async function sembrar(db, { empresas = 400, categorias = 900, experiencias = 1100 } = {}) {
	await db.exec(`create extension if not exists unaccent; create extension if not exists pg_trgm; create extension if not exists vector;
		create table countries (id bigint primary key, country_name text); create table states (id bigint primary key, state_name text); create table cities (id bigint primary key, city_name text, states_id bigint, country_id bigint);
		create table sectors (id bigint primary key, name text); create table services (id bigint primary key, name text, sectors_id bigint);
		create table empresas (id bigint primary key, rif text, name text, phone text, website text, street text, ano_fund int, city_id bigint, status_id bigint, sector_principal_id bigint, sector_secundario_id bigint);
		create table empresa_sector_service (id bigserial primary key, empresa_id bigint, service_id bigint);
		create table taxonomy_categories (id bigint primary key, code text, parent_id bigint, level int, tipo_oferta text, is_active boolean default true);
		create table taxonomy_category_translations (id bigserial primary key, category_id bigint, locale text, name text);
		create table taxonomy_category_synonyms (id bigserial primary key, category_id bigint, term text);
		create table empresa_taxonomy_category (id bigserial primary key, empresa_id bigint, category_id bigint, origen text, es_principal boolean default false);
		create table service_embeddings (id bigserial primary key, service_id bigint, embedding vector(1024)); create table taxonomy_category_embeddings (id bigserial primary key, category_id bigint, embedding vector(1024));
		create table empresa_experiencias (id bigserial primary key, empresa_id bigint, descripcion text, exp_year varchar(10));
		create table empresa_experiencia_embeddings (id bigserial primary key, experiencia_id bigint, embedding vector(1024));
		create table empresa_certifications (id bigserial primary key, empresa_id bigint unique, iso9001 bool default false, iso14001 bool default false, iso45001 bool default false, iso27001 bool default false, iso50001 bool default false, iso17025 bool default false, iso37001 bool default false, dun bool default false, ovid bool default false, pmi bool default false, otras_certificaciones text);
		create table sustainability_areas (id bigint primary key, name text, synonyms text); create table empresa_sustainability_areas (id bigserial primary key, empresa_id bigint, area_id bigint);
		create table empresa_search_documents (empresa_id bigint primary key, document text, search_vector tsvector); create index on empresa_search_documents using gin (search_vector);
		create table taxonomy_settings (key varchar(100) primary key, value numeric(6,4));
		create table cira_config_ajustes (id bigserial primary key, perfil text, area text, tipo text, datos jsonb, activo boolean);
		create table taxonomy_terms (id bigserial primary key, term text, canonical_term text, region text[] default '{}', term_type text);
		create table taxonomy_term_aliases (id bigserial primary key, term_id bigint, alias text);
		create table taxonomy_term_cpv_relations (id bigserial primary key, term_id bigint, cpv_code text, category_id bigint, relation_type text, weight numeric(5,4), status text);
		create table taxonomy_canonical_concepts (id bigserial primary key, canonical_name_en text, canonical_name_es text); create table taxonomy_term_concepts (id bigserial primary key, term_id bigint, concept_id bigint);`);
	const r = azar(48), de = (xs) => xs[Math.floor(r() * xs.length)], may = (s) => s.toUpperCase(), filas = {};
	const mete = (t, o) => (filas[t] ??= []).push(o);
	mete('countries', { id: 1, country_name: 'Venezuela' });
	const estados = [...new Set(CIUDADES.map((c) => c[1]))]; estados.forEach((s, i) => mete('states', { id: i + 1, state_name: s }));
	CIUDADES.forEach(([c, s], i) => mete('cities', { id: i + 1, city_name: c, states_id: estados.indexOf(s) + 1, country_id: 1 }));
	SECTORES.forEach((s, i) => mete('sectors', { id: i + 1, name: s }));
	const servicios = []; for (let i = 0; i < 112; i++) { const s = { id: i + 1, name: may(`${VERBOS[i % 8]} ${TEMAS[(i * 7) % 40]}`), sectors_id: (i % 8) + 1 }; servicios.push(s); mete('services', s); mete('service_embeddings', { service_id: s.id, embedding: JSON.stringify(vectorDe(s.name)) }); }
	const cats = []; for (let i = 0; i < categorias; i++) {
		const nivel = i < 40 ? 0 : i < 240 ? 1 : 2, padre = nivel === 0 ? null : nivel === 1 ? (i % 40) + 1 : 41 + (i % 200), tema = TEMAS[nivel === 0 ? i : ((padre - 1) % 40)];
		const c = { id: i + 1, code: nivel === 0 ? `CPV-${String(i + 1).padStart(2, '0')}` : `CPV-${String((i % 40) + 1).padStart(2, '0')}.${i}`, parent_id: padre, level: nivel, tipo_oferta: de(['servicio', 'producto', 'alquiler']) };
		cats.push(c); mete('taxonomy_categories', c);
		const es = nivel === 0 ? tema : `${de(VERBOS)} ${tema}${nivel === 2 && r() < 0.4 ? ' ' + de(['de alta presión', 'para pozos', 'en planta', 'portátiles']) : ''}`; Object.defineProperty(c, 'es', { value: es });
		mete('taxonomy_category_translations', { category_id: c.id, locale: 'es', name: es }); mete('taxonomy_category_translations', { category_id: c.id, locale: 'en', name: `Item ${i} ${de(['welding', 'valves', 'pumps', 'drilling', 'cranes'])}` });
		if (r() < 0.3) mete('taxonomy_category_synonyms', { category_id: c.id, term: de(TEMAS) });
		mete('taxonomy_category_embeddings', { category_id: c.id, embedding: JSON.stringify(vectorDe(es)) });
	}
	const docs = new Map();
	for (let i = 1; i <= empresas; i++) {
		const n = `${may(de(TEMAS).split(' ')[0])} ${may(de(NOMBRES))} ${i}, C.A.`, ciudad = Math.floor(r() * 12) + 1, sp = r() < 0.6 ? Math.floor(r() * 8) + 1 : null;
		mete('empresas', { id: i, rif: `J${String(100000000 + i)}`, name: n, phone: `0000-${i}`, website: r() < 0.5 ? `https://e${i}.test` : null, street: `Calle ${i}`, ano_fund: 1960 + (i % 60), city_id: ciudad, status_id: r() < 0.97 ? 1 : 2, sector_principal_id: sp, sector_secundario_id: r() < 0.2 ? Math.floor(r() * 8) + 1 : null });
		const partes = [n];
		for (let k = Math.floor(r() * 5); k > 0; k--) { const s = de(servicios); mete('empresa_sector_service', { empresa_id: i, service_id: s.id }); partes.push(s.name, SECTORES[s.sectors_id - 1]); }
		for (let k = Math.floor(r() * 4); k > 0; k--) { const c = de(cats); mete('empresa_taxonomy_category', { empresa_id: i, category_id: c.id, origen: de(['self_declared', 'validated', 'suggested']) }); partes.push(c.es); }
		if (r() < 0.4) { mete('empresa_certifications', { empresa_id: i, iso9001: r() < 0.6, iso14001: r() < 0.2, otras_certificaciones: r() < 0.3 ? de(['API Q1', 'API 6A vigente', 'Soldadura AWS D1.1']) : null }); }
		if (r() < 0.2) mete('empresa_sustainability_areas', { empresa_id: i, area_id: Math.floor(r() * 3) + 1 });
		docs.set(i, partes);
	}
	[['EFICIENCIA ENERGÉTICA', 'ahorro de energia'], ['VALOR A PARTIR DE LOS DESECHOS', 'reciclaje, residuos, economia circular'], ['ENERGÍAS RENOVABLES', 'energia solar, energia eolica']].forEach(([name, synonyms], i) => mete('sustainability_areas', { id: i + 1, name, synonyms }));
	for (let i = 1; i <= experiencias; i++) {
		const e = Math.floor(r() * empresas) + 1, d = `${de(VERBOS)} ${de(TEMAS)} en ${de(LUGARES)} para ${de(['PDVSA', 'un cliente privado', 'Petropiar', 'una contratista'])}. ${r() < 0.5 ? `Incluyó ${de(VERBOS).toLowerCase()} ${de(TEMAS)} y ${de(TEMAS)} durante ${Math.floor(r() * 20) + 1} meses, con personal propio y sin incidentes registrados en la obra. ` : ''}${r() < 0.05 ? 'Operación del campo bajo contrato.' : ''}`.trim();
		mete('empresa_experiencias', { empresa_id: e, descripcion: d, exp_year: r() < 0.9 ? String(2005 + Math.floor(r() * 21)) : null }); mete('empresa_experiencia_embeddings', { experiencia_id: i, embedding: JSON.stringify(vectorDe(d.slice(0, 120))) }); docs.get(e).push(d);
	}
	for (const [id, p] of docs) mete('empresa_search_documents', { empresa_id: id, document: p.join('. ') });
	const TERMINOS = [['machín', 'balancín', 'regional_slang', 10], ['caballito', 'balancín', 'regional_slang', 10], ['balancín', 'balancín', 'standard', 10], ['gandola', 'gandola', 'regional_variant', 4], ['cabria', 'cabria', 'regional_variant', 26], ['mechurrio', 'mechurrio', 'regional_slang', 39], ['chuto', 'gandola', 'regional_slang', 4], ['mecha', 'mecha de perforación', 'regional_variant', 27]];
	TERMINOS.forEach(([term, canonical_term, term_type, tema], i) => { mete('taxonomy_terms', { term, canonical_term, term_type }); for (const c of cats.filter((c) => c.level === 2 && ((c.parent_id - 1) % 40) + 1 === tema).slice(0, 3)) mete('taxonomy_term_cpv_relations', { term_id: i + 1, cpv_code: c.code, category_id: c.id, relation_type: 'offers', weight: 0.9, status: 'approved' }); });
	mete('taxonomy_term_aliases', { term_id: 4, alias: 'tractocamión' });
	[['Pumping unit', 'Unidad de bombeo'], ['Truck', 'Camión tractor']].forEach(([en, es]) => mete('taxonomy_canonical_concepts', { canonical_name_en: en, canonical_name_es: es }));
	[[1, 1], [2, 1], [3, 1], [4, 2], [7, 2]].forEach(([term_id, concept_id]) => mete('taxonomy_term_concepts', { term_id, concept_id }));
	mete('taxonomy_settings', { key: 'mcp_canonical.level0_weight', value: 1 }); mete('taxonomy_settings', { key: 'cira_test.peso.fulltext', value: 1.5 });
	mete('cira_config_ajustes', { perfil: 'test', area: 'vocabulario', tipo: 'equivalente', datos: JSON.stringify({ frase: 'chupon', equivalentes: ['camiones de vacío'] }), activo: true });
	mete('cira_config_ajustes', { perfil: 'test', area: 'vocabulario', tipo: 'categoria', datos: JSON.stringify({ frase: 'flare', codigos: ['CPV-39'] }), activo: true });
	for (const [t, xs] of Object.entries(filas)) for (let i = 0; i < xs.length; i += 300) { const cols = [...new Set(xs.flatMap(Object.keys))]; await db.query(`insert into ${t} (${cols.join(',')}) select ${cols.join(',')} from jsonb_populate_recordset(null::${t}, $1::jsonb)`, [JSON.stringify(xs.slice(i, i + 300))]); }
	await db.exec(`update empresa_search_documents set search_vector = to_tsvector('spanish', unaccent(document)); analyze;`);
}
