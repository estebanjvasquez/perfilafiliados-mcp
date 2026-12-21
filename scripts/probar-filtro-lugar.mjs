// TASK-0040: pruebas del filtro por lugar (sin base de datos). Con el JSON de experiencias (fuera del repo) mide la
// cobertura y comprueba que el prefiltro de SQL (frasesObjetivo) no deja fuera ninguna evidencia.
// Uso: node scripts/probar-filtro-lugar.mjs [experiencias.json]
import fs from 'node:fs';
import { clasificarLugar, evidenciaPorEmpresa, fragmentoDe, clienteDe, pruebaOperacion, esConsultaOperadoras, planificarLugar } from '../src/lugares/filtro-lugar.ts';
import { frasesObjetivo, normalizar } from '../src/lugares/lugares.ts';

let fallos = 0, total = 0;
const prueba = (nombre, cond, det) => { total++; if (!cond) { fallos++; console.log('FALLA', nombre, det !== undefined ? JSON.stringify(det) : ''); } };
const modo = (t) => clasificarLugar(t).meta.modo;

prueba('la fala → experiencia', modo('la fala') === 'experiencia');
prueba('Monagas → sede', modo('Monagas') === 'sede' && clasificarLugar('Monagas').estados[0] === 'monagas');
prueba('Maracaibo → sede por ciudad', modo('Maracaibo') === 'sede' && clasificarLugar('Maracaibo').ciudad === 'maracaibo');
prueba('«en la zona de Puerto La Cruz» → ciudad «puerto la cruz»', clasificarLugar('en la zona de Puerto La Cruz').ciudad === 'puerto la cruz', clasificarLugar('en la zona de Puerto La Cruz').ciudad);
prueba('Carabobo suelto → ambiguo', modo('carabobo') === 'ambiguo');
prueba('estado Carabobo → sede', modo('estado carabobo') === 'sede');
prueba('Tía Juana → experiencia (sin precisar, decisión 6)', modo('Tía Juana') === 'experiencia');
prueba('Zuata Principal → pendiente', modo('Zuata Principal') === 'pendiente');
prueba('Faja en Monagas → experiencia con estado', modo('la faja en monagas') === 'experiencia' && clasificarLugar('la faja en monagas').estados.includes('monagas'));
prueba('fragmento con tildes y guiones', fragmentoDe('Mantenimiento mayor en el Mejorador de PETRO-SAN FÉLIX, estado Anzoátegui', 'petro san felix').includes('PETRO-SAN FÉLIX'));
const largo = 'x '.repeat(200) + 'trabajos en el campo El Furrial para PDVSA ' + 'y '.repeat(200);
prueba('fragmento centrado en la mención', fragmentoDe(largo, 'el furrial').includes('El Furrial') && fragmentoDe(largo, 'el furrial').length < 260);

const sintetico = [
	{ id: 1, empresa_id: 10, descripcion: 'Mantenimiento en el mejorador de Petropiar' },
	{ id: 2, empresa_id: 11, descripcion: 'Construcción de macollas, Faja Petrolífera del Orinoco, estado Monagas' },
	{ id: 3, empresa_id: 12, descripcion: 'Bombas para el campo El Furrial' },
	{ id: 4, empresa_id: 13, descripcion: 'Faja transportadora para minería' },
	{ id: 5, empresa_id: 14, descripcion: 'Obras en Tía Juana' },
	{ id: 6, empresa_id: 14, descripcion: 'Obras en Tía Juana Lago' },
];
const ev = (lugar, filas = sintetico) => { const c = clasificarLugar(lugar); return evidenciaPorEmpresa(filas, c.objetivos, c.estados); };
prueba('Faja: Petropiar y macollas sí; faja transportadora no', JSON.stringify([...ev('la faja').keys()].sort()) === JSON.stringify(['10', '11']), [...ev('la faja').keys()]);
prueba('Faja en Monagas: solo la que nombra Monagas (C02)', JSON.stringify([...ev('la faja en monagas').keys()]) === JSON.stringify(['11']), [...ev('la faja en monagas').keys()]);
prueba('El Furrial exacto', ev('el furrial').get('12')?.nivel === 'exacto');
prueba('Tía Juana: la exacta gana y cuenta 2 experiencias', ev('tia juana').get('14')?.nivel === 'exacto' && ev('tia juana').get('14')?.experiencias === 2, ev('tia juana').get('14'));
prueba('Tía Juana Lago con «Tía Juana» suelta: sin precisar', ev('tia juana lago', [sintetico[4]]).get('14')?.nivel === 'sin_precisar');

// ── Operadoras y contratistas (pedido del propietario, 2026-12-18) ──
prueba('«operadores» es consulta de operadoras', esConsultaOperadoras('operadores') && esConsultaOperadoras('empresas operadoras') && esConsultaOperadoras('explotan'));
prueba('«operadores de gruas» no lo es', !esConsultaOperadoras('operadores de gruas') && !esConsultaOperadoras('mantenimiento'));
prueba('cliente: el primero que aparece', clienteDe('Línea en el Mejorador de Petrocedeño para PDVSA') === 'Petrocedeño');
prueba('cliente: PDVSA Gas antes que PDVSA', clienteDe('Planta de extracción de PDVSA Gas, Santa Bárbara') === 'PDVSA Gas');
prueba('cliente: «total» no es Total', clienteDe('un total de 18 pozos') === null);
prueba('operación del campo sí prueba operación', pruebaOperacion('Operación del campo Junín 5 desde 2010'));
prueba('socio de empresa mixta sí', pruebaOperacion('Socio de la empresa mixta Petropiar'));
prueba('construir en un campo no es operarlo', !pruebaOperacion('Construcción de macollas en el campo Junín 5'));
prueba('gerencia de operaciones de la empresa mixta no es operarla', !pruebaOperacion('Suministro de absorbentes para la gerencia de operaciones de la empresa mixta Petro San Felix'));
prueba('servicios para la operación del campo no es operarlo', !pruebaOperacion('Servicios de apoyo para la operación del campo Junín'));
prueba('operación y mantenimiento de planta no es operar un campo', !pruebaOperacion('Operación y mantenimiento de la planta compresora'));
const evm = evidenciaPorEmpresa([{ id: 9, empresa_id: 50, descripcion: 'Faja Petrolífera del Orinoco: línea en el Mejorador de Petrocedeño' }], clasificarLugar('la faja').objetivos, []).get('50');
prueba('mención concreta antes que «Faja»', evm?.especifico === true && evm?.mencion === 'Petrocedeño' && evm?.cliente === 'Petrocedeño', evm);
const evg = evidenciaPorEmpresa([{ id: 8, empresa_id: 51, descripcion: 'Servicios en la Faja' }], clasificarLugar('la faja').objetivos, []).get('51');
prueba('solo «Faja»: no específica', evg?.especifico === false && evg?.opera === false, evg);

// ── Región: también la sede en los estados de sus campos (decisión del propietario, 2026-12-18) ──
const sqlFalso = async () => [];
const plan = (q) => planificarLugar(sqlFalso, q);
const faja = await plan('la faja');
prueba('Faja: sede en Monagas cuenta', faja.sedeEn({ state_name: 'MONAGAS' }) === 'Monagas' && faja.acepta({ id: 1, state_name: 'Anzoátegui' }));
prueba('Faja: sede en Zulia no', faja.sedeEn({ state_name: 'ZULIA' }) === null && !faja.acepta({ id: 1, state_name: 'Zulia' }));
prueba('Faja: estados_sede en la meta', JSON.stringify(faja.meta.estados_sede.slice().sort()) === JSON.stringify(['Anzoátegui', 'Guárico', 'Monagas']), faja.meta.estados_sede);
prueba('Occidente: Zulia, Trujillo, Falcón', (await plan('occidente')).sedeEn({ state_name: 'FALCON' }) === 'Falcón');
prueba('Oriente: Sucre', (await plan('oriente')).sedeEn({ state_name: 'Sucre' }) === 'Sucre');
prueba('Centro Sur: Barinas', (await plan('centro sur')).sedeEn({ state_name: 'BARINAS' }) === 'Barinas');
const lago = await plan('el lago');
prueba('Lago: la sede en Zulia cuenta aparte (decisión 2026-12-21)', lago.sedeEn({ state_name: 'ZULIA' }) === 'Zulia' && lago.acepta({ id: 1, state_name: 'Zulia' }) && JSON.stringify(lago.meta.estados_sede) === JSON.stringify(['Zulia']), lago.meta.estados_sede);
prueba('Lago: la sede en Falcón no', lago.sedeEn({ state_name: 'FALCON' }) === null);
prueba('Tía Juana (grupo): la sede en Zulia no cuenta (C05)', (await plan('tia juana')).sedeRegion === null);
prueba('Faja en Monagas: solo Monagas', (await plan('la faja en monagas')).sedeEn({ state_name: 'Anzoátegui' }) === null && (await plan('la faja en monagas')).sedeEn({ state_name: 'Monagas' }) === 'Monagas');
prueba('campo El Furrial: la sede no cuenta (C05, C10)', (await plan('el furrial')).sedeRegion === null);

const archivo = process.argv[2];
if (archivo) {
	const exps = JSON.parse(fs.readFileSync(archivo, 'utf8').replace(/^\uFEFF/, ''));
	const consultas = ['la faja', 'el lago', 'occidente', 'oriente', 'centro sur', 'region centro', 'el furrial', 'tia juana', 'jose', 'el palito', 'cardon iv', 'amuay', 'anaco', 'junin 5', 'bloque junin', 'la faja en monagas', 'cerro negro', 'campo cerro negro', 'santa barbara'];
	for (const q of consultas) {
		const c = clasificarLugar(q);
		if (c.meta.modo !== 'experiencia') { console.log(q.padEnd(20), c.meta.modo); continue; }
		const frases = [...new Set(c.objetivos.flatMap(frasesObjetivo))];
		const re = new RegExp(' (' + frases.join('|') + ') ');
		const pre = exps.filter((x) => re.test(normalizar(x.descripcion)));
		const conPre = evidenciaPorEmpresa(pre, c.objetivos, c.estados), sinPre = evidenciaPorEmpresa(exps, c.objetivos, c.estados);
		prueba('prefiltro sin pérdidas: ' + q, conPre.size === sinPre.size, { conPre: conPre.size, sinPre: sinPre.size });
		const niveles = {}; for (const e of sinPre.values()) niveles[e.nivel] = (niveles[e.nivel] ?? 0) + 1;
		console.log(q.padEnd(20), 'empresas', String(sinPre.size).padStart(3), 'experiencias leídas', String(pre.length).padStart(3), JSON.stringify(niveles));
	}
}
console.log(`\npruebas: ${total - fallos}/${total} ${fallos ? 'CON FALLAS' : 'PASS'}`);
process.exitCode = fallos ? 1 : 0;
