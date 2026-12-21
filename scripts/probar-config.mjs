// TASK-0041: pruebas de la configuración del perfil de prueba (configurador del buscador). node >= 23.
// Uso: node scripts/probar-config.mjs
import { configDesde, configDeBorrador, frasesEquivalentes, categoriasDe, textoReglas, cargarConfig, MAX_REGLAS } from '../src/config-busqueda.ts';
import { MAPA_BASE } from '../src/lugares/lugares.ts';
import { dentroDelLimite } from '../src/limite.ts';

let fallos = 0, total = 0;
function prueba(nombre, cond, detalle) { total++; if (!cond) { fallos++; console.log('FALLA', nombre, detalle !== undefined ? JSON.stringify(detalle) : ''); } }
const vacio = { fuentes: {}, pesos: {}, sede_region: true, ajustes: [] };

// 1. Sin nada: todas encendidas, sin pesos, mapa base.
const c0 = configDesde(vacio);
prueba('vacía: ninguna apagada', c0.apagadas.size === 0);
prueba('vacía: sin pesos', Object.keys(c0.pesos).length === 0);
prueba('vacía: mapa base', c0.mapa.version === MAPA_BASE.version, c0.mapa.version);
prueba('vacía: sede de región', c0.sedeRegion === true);

// 2. Fuentes y pesos: solo las conocidas y en rango.
const c1 = configDesde({ ...vacio, fuentes: { fulltext: false, experiencia: true, inventada: false }, pesos: { structured: 3, taxonomy: 99, fulltext: -1, service: 0 } });
prueba('fuente apagada', c1.apagadas.has('fulltext') && c1.apagadas.size === 1, [...c1.apagadas]);
prueba('pesos válidos', c1.pesos.structured === 3 && c1.pesos.service === 0 && !('taxonomy' in c1.pesos) && !('fulltext' in c1.pesos), c1.pesos);
prueba('versión cambia', c1.version !== c0.version);

// 3. Ajustes: válidos se aplican, inválidos se descartan.
const ajustes = [
	{ area: 'lugar', tipo: 'estados_sede', datos: { region: 'Lago', estados: ['Zulia', 'Falcón'] } },
	{ area: 'lugar', tipo: 'excluir', datos: { frase: 'planta centro' } },
	{ area: 'lugar', tipo: 'alias', datos: { destino: 'VE-023', frase: 'furrial norte' } },
	{ area: 'lugar', tipo: 'registro', datos: { id: 'T41-1', region: 'Oriente', estados: ['Monagas'], tipo: 'Campo', nombre: 'Quebracho Alto' } },
	{ area: 'vocabulario', tipo: 'equivalente', datos: { frase: 'Chupón', equivalentes: ['camión de vacío'] } },
	{ area: 'vocabulario', tipo: 'categoria', datos: { frase: 'balancines', codigos: ['CPV-29.04.02G'] } },
	{ area: 'regla', tipo: 'regla', datos: { texto: 'Si el usuario dice «operadores», busca operadoras del sector.' } },
	// inválidos
	{ area: 'lugar', tipo: 'alias', datos: { destino: 'DROP TABLE', frase: 'x' } },
	{ area: 'lugar', tipo: 'registro', datos: { id: 'VE-001', region: 'Oriente', estados: [], tipo: 'Campo', nombre: 'Pisa base' } },
	{ area: 'vocabulario', tipo: 'categoria', datos: { frase: 'x', codigos: ['no-cpv'] } },
	{ area: 'regla', tipo: 'regla', datos: { texto: 'x'.repeat(401) } },
	{ area: 'otra', tipo: 'regla', datos: { texto: 'hola' } },
	'texto suelto',
];
const c2 = configDesde({ ...vacio, ajustes });
prueba('descartados', c2.descartados === 6, c2.descartados);
prueba('mapa ajustado: Lago con Falcón', JSON.stringify(c2.mapa.resolverLugar('el lago').lugares[0].estados) === '["Zulia","Falcón"]');
prueba('mapa ajustado: alias', c2.mapa.resolverLugar('servicios en furrial norte').lugares.some((l) => l.id === 'VE-023'));
prueba('mapa ajustado: registro nuevo', c2.mapa.resolverLugar('quebracho alto').lugares.some((l) => l.id === 'T41-1'));
prueba('mapa ajustado: versión con sufijo', c2.mapa.version.startsWith(MAPA_BASE.version + '+'), c2.mapa.version);
prueba('reglas', c2.reglas.length === 1 && textoReglas(c2).startsWith('- Si el usuario'), textoReglas(c2));

// 4. Vocabulario de prueba.
prueba('equivalente por palabra', JSON.stringify(frasesEquivalentes(c2, ['camion chupon'])) === '["camión de vacío"]', frasesEquivalentes(c2, ['camion chupon']));
prueba('equivalente con tildes', frasesEquivalentes(c2, ['Camión Chupón']).length === 1);
prueba('equivalente: no por subcadena', frasesEquivalentes(c2, ['chupones']).length === 0);
prueba('equivalente: sin config', frasesEquivalentes(null, ['chupon']).length === 0);
prueba('categoría', JSON.stringify(categoriasDe(c2, 'reparación de balancines')) === '["CPV-29.04.02G"]');
prueba('categoría: otra frase', categoriasDe(c2, 'bombas').length === 0);

// 5. Reglas: tope de cantidad y de texto.
const muchas = Array.from({ length: MAX_REGLAS + 5 }, (_, i) => ({ area: 'regla', tipo: 'regla', datos: { texto: `Regla número ${i} ` + 'a'.repeat(300) } }));
const c3 = configDesde({ ...vacio, ajustes: muchas });
prueba('tope de reglas', c3.reglas.length === MAX_REGLAS, c3.reglas.length);
prueba('tope de caracteres', textoReglas(c3).length <= 4000, textoReglas(c3).length);

// 6. Borrador de la vista previa.
const b = configDeBorrador({ fuentes: { name_typo: false }, sede_region: false, ajustes: ajustes.slice(0, 2) });
prueba('borrador', b.apagadas.has('name_typo') && b.sedeRegion === false && b.descartados === 0);
let lanzo = false;
try { configDeBorrador({ pesos: { structured: 'mucho' } }); } catch { lanzo = true; }
prueba('borrador inválido lanza', lanzo);
prueba('borrador vacío', configDeBorrador(undefined).apagadas.size === 0);

// 7. Carga desde la base (simulada): tablas ausentes = configuración de siempre.
const sqlRoto = () => Promise.reject(new Error('relation "cira_config_ajustes" does not exist'));
const c4 = await cargarConfig(sqlRoto, { sinCache: true });
prueba('sin tablas: la de siempre', c4.apagadas.size === 0 && c4.mapa.version === MAPA_BASE.version);
let llamada = 0;
const sqlFalso = (partes) => {
	llamada++;
	const q = partes.join('?');
	if (q.includes('taxonomy_settings')) return Promise.resolve([{ key: 'cira_test.fuente.fulltext', value: 0 }, { key: 'cira_test.peso.structured', value: 3.5 }, { key: 'cira_test.lugar.sede_region', value: 0 }, { key: 'cira_test.fuente.service', value: 1 }]);
	return Promise.resolve([{ id: 7, area: 'regla', tipo: 'regla', datos: '{"texto":"Regla de prueba"}' }, { id: 9, area: 'lugar', tipo: 'excluir', datos: { frase: 'planta centro' } }]);
};
const c5 = await cargarConfig(sqlFalso, { sinCache: true });
prueba('desde la base: fuentes', c5.apagadas.has('fulltext') && !c5.apagadas.has('service'));
prueba('desde la base: pesos y sede', c5.pesos.structured === 3.5 && c5.sedeRegion === false);
prueba('desde la base: reglas con id', c5.reglas[0]?.id === 7 && c5.reglas[0]?.texto === 'Regla de prueba', c5.reglas);
const antes = llamada;
await cargarConfig(sqlFalso);
prueba('caché: no vuelve a leer', llamada === antes);

// Límite de frecuencia de las rutas del panel.
const limitador = (n) => { let usados = 0; const claves = []; return { claves, limit: async ({ key }) => { claves.push(key); return { success: ++usados <= n }; } }; };
const l2 = limitador(2);
const r = [await dentroDelLimite(l2, 'vista-previa'), await dentroDelLimite(l2, 'vista-previa'), await dentroDelLimite(l2, 'vista-previa')];
prueba('límite: pasa hasta el tope y corta después', r.join() === 'true,true,false', r);
prueba('límite: usa la clave de la ruta', l2.claves.every((k) => k === 'vista-previa'), l2.claves);
prueba('límite: sin limitador deja pasar', (await dentroDelLimite(undefined, 'x')) === true);
prueba('límite: si el limitador falla deja pasar', (await dentroDelLimite({ limit: async () => { throw new Error('caído'); } }, 'x')) === true);

console.log(`\npruebas: ${total - fallos}/${total} ${fallos ? 'FALLAN ' + fallos : 'PASS'}`);
process.exit(fallos ? 1 : 0);
