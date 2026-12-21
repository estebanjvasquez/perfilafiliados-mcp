// TASK-0041: pruebas de los ajustes del mapa de lugares (configurador del buscador). node >= 23.
// Uso: node scripts/probar-ajustes-lugar.mjs
import { crearMapa, MAPA_BASE } from '../src/lugares/lugares.ts';
import { planificarLugar, clasificarLugar } from '../src/lugares/filtro-lugar.ts';

let fallos = 0, total = 0;
function prueba(nombre, cond, detalle) { total++; if (!cond) { fallos++; console.log('FALLA', nombre, detalle !== undefined ? JSON.stringify(detalle) : ''); } }
const ids = (m, q) => m.resolverLugar(q).lugares.map((l) => l.id);
const enTexto = (m, t) => m.lugaresEnTexto(t).map((x) => x.id);

// 1. Sin ajustes: idéntico al mapa base.
const vacio = crearMapa({});
for (const q of ['eperadores en la fala', 'operadores en el lago', 'trabajos en Tía Juana', 'refinerías en el estado Carabobo', 'mantenimiento en el tablazo', 'servicios en cardon iv', 'empresas en carabobo', 'proyecto rafael urdaneta'])
	prueba('sin ajustes = base: ' + q, JSON.stringify(vacio.resolverLugar(q)) === JSON.stringify(MAPA_BASE.resolverLugar(q)));
for (const t of ['mantenimiento en el campo El Furrial para PDVSA', 'servicios a Petrocedeño en la Faja', 'obras en el proyecto Rafael Urdaneta', 'estación de flujo Sinco D'])
	prueba('sin ajustes = base (texto): ' + t, JSON.stringify(vacio.lugaresEnTexto(t)) === JSON.stringify(MAPA_BASE.lugaresEnTexto(t)));
prueba('versión base sin sufijo', vacio.version === MAPA_BASE.version);

// 2. Estados cuya sede cuenta en una región.
const sede = crearMapa({ version: 'a1', estados_sede: [{ region: 'Lago', estados: ['zulia', 'Falcon'] }] });
const lago = sede.resolverLugar('el lago').lugares[0];
prueba('estados_sede: Lago → Zulia y Falcón', JSON.stringify(lago?.estados) === JSON.stringify(['Zulia', 'Falcón']), lago?.estados);
prueba('estados_sede: versión con sufijo', sede.version.endsWith('+a1'), sede.version);
prueba('estados_sede: la Faja no cambia', JSON.stringify(sede.resolverLugar('la faja').lugares[0].estados) === JSON.stringify(MAPA_BASE.resolverLugar('la faja').lugares[0].estados));

// 3. Alias de una región (solo consulta) y de un registro (consulta y texto).
const alias = crearMapa({ alias: [
	{ destino: 'region:Oriente', frase: 'oriente venezolano', uso: 'consulta' },
	{ destino: 'VE-023', frase: 'complejo furrial', uso: 'ambos' },
	{ destino: 'VE-024', frase: 'jusepin viejo', uso: 'texto' },
] });
prueba('alias consulta: «oriente venezolano»', ids(alias, 'empresas del oriente venezolano').includes('region:Oriente'), ids(alias, 'empresas del oriente venezolano'));
prueba('alias consulta: no prueba en textos', !alias.lugaresEnTexto('trabajos en el oriente venezolano').some((m) => m.frase === 'oriente venezolano'));
prueba('alias ambos: consulta', ids(alias, 'servicios en el complejo furrial').includes('VE-023'));
prueba('alias ambos: texto', enTexto(alias, 'obras en el complejo furrial').includes('VE-023'));
prueba('alias texto: en textos', enTexto(alias, 'trabajos en jusepin viejo').includes('VE-024'));

// 4. Frases que nunca son lugar.
const excl = crearMapa({ excluir: ['furrial'] });
prueba('excluir: consulta', !ids(excl, 'trabajos en furrial').includes('VE-023'), ids(excl, 'trabajos en furrial'));
prueba('excluir: texto', !enTexto(excl, 'mantenimiento en furrial').includes('VE-023'));
prueba('excluir: lo demás sigue', ids(excl, 'trabajos en jusepin').includes('VE-024'));

// 5. Complementos (empresa o frase que prueba la región).
const comp = crearMapa({ complementos: [{ destino: 'region:Faja', frase: 'petrolera xyz' }] });
const mc = comp.lugaresEnTexto('suministro a petrolera xyz durante 2020');
prueba('complemento: prueba la Faja', mc.some((m) => m.id === 'region:Faja' && m.complemento), mc);
prueba('complemento: base no lo tiene', !MAPA_BASE.lugaresEnTexto('suministro a petrolera xyz durante 2020').length);

// 6. Registro nuevo.
const reg = crearMapa({ registros: [{ id: 'T41-001', region: 'Oriente', estados: ['monagas'], tipo: 'Campo', nombre: 'Quebracho Alto', alias: ['Quebracho'], modo: 'nombre' }] });
prueba('registro nuevo: consulta', ids(reg, 'servicios en quebracho alto').includes('T41-001'), ids(reg, 'servicios en quebracho alto'));
prueba('registro nuevo: texto y región', reg.lugaresEnTexto('mantenimiento en Quebracho Alto').some((m) => m.id === 'T41-001') && reg.regionDe('T41-001') === 'Oriente');
prueba('registro nuevo: estado con tilde', JSON.stringify(reg.resolverLugar('quebracho alto').lugares[0].estados) === '["Monagas"]');
prueba('registro nuevo: prueba la región', reg.evidenciaLugar('obra en Quebracho Alto', reg.resolverLugar('oriente').lugares[0]).coincide);

// 7. Región nueva.
const rn = crearMapa({ regiones: [{ clave: 'Costa Afuera', nombre: 'Costa afuera', consulta: ['costa afuera', 'offshore'], frases: ['costa afuera', 'offshore'], estados: ['Falcon', 'Sucre'] }] });
const ca = rn.resolverLugar('empresas offshore').lugares[0];
prueba('región nueva: consulta', ca?.id === 'region:Costa Afuera', ca);
prueba('región nueva: estados', JSON.stringify(ca?.estados) === '["Falcón","Sucre"]', ca?.estados);
prueba('región nueva: evidencia', rn.evidenciaLugar('perforación costa afuera en 2019', ca).coincide);
prueba('región nueva: no pisa una existente', crearMapa({ regiones: [{ clave: 'Lago', nombre: 'Otro', consulta: ['xx'] }] }).nombreDe('region:Lago') === 'Lago de Maracaibo');

// 8. Desactivar y modo.
const des = crearMapa({ desactivar: ['VE-023'] });
prueba('desactivar: consulta', !ids(des, 'trabajos en el furrial').includes('VE-023'));
prueba('desactivar: texto', !enTexto(des, 'mantenimiento en El Furrial').includes('VE-023'));
const modo = crearMapa({ modo: [{ destino: 'VE-027', modo: 'nombre' }] });
prueba('modo base: Pirital necesita contexto', !ids(MAPA_BASE, 'trabajos en pirital').includes('VE-027'));
prueba('modo nombre: Pirital suelto', ids(modo, 'trabajos en pirital').includes('VE-027'), ids(modo, 'trabajos en pirital'));
prueba('destino inexistente se ignora', crearMapa({ alias: [{ destino: 'VE-999', frase: 'algo' }], modo: [{ destino: 'VE-999', modo: 'nombre' }] }).resolverLugar('algo').lugares.length === 0);

// 9. Inventario para el configurador.
const inv = crearMapa({ registros: [{ id: 'T41-001', region: 'Oriente', estados: ['Monagas'], tipo: 'Campo', nombre: 'Quebracho Alto' }] }).inventario();
prueba('inventario: registros y regiones', inv.registros.some((r) => r.id === 'T41-001') && inv.regiones.some((r) => r.id === 'region:Lago'));

// 10. Filtro: el interruptor de la sede en la región y el mapa con ajustes.
const sqlVacio = () => Promise.resolve([]);
const p1 = await planificarLugar(sqlVacio, 'la faja');
const p2 = await planificarLugar(sqlVacio, 'la faja', { sedeRegion: false });
prueba('sede de región por omisión', p1.meta.estados_sede.length === 3, p1.meta.estados_sede);
prueba('sede de región apagada', p2.meta.estados_sede.length === 0 && p2.sedeRegion === null, p2.meta.estados_sede);
const p3 = await planificarLugar(sqlVacio, 'el lago', { mapa: sede });
prueba('filtro con mapa ajustado', JSON.stringify(p3.meta.estados_sede) === '["Zulia","Falcón"]' && p3.meta.version.endsWith('+a1'), p3.meta);
prueba('clasificar con mapa ajustado', clasificarLugar('offshore', rn).meta.modo === 'experiencia');

console.log(`\npruebas: ${total - fallos}/${total} ${fallos ? 'FALLAN ' + fallos : 'PASS'}`);
process.exit(fallos ? 1 : 0);
