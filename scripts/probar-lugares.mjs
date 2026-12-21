// TASK-0040: pruebas del módulo de lugares (node >= 23, que ejecuta .ts quitando los tipos).
// Uso: node scripts/probar-lugares.mjs [experiencias.json]   (el JSON opcional: [{id, empresa_id, descripcion}], fuera del repo)
import fs from 'node:fs';
import { resolverLugar, lugaresEnTexto, evidenciaLugar, regionDe } from '../src/lugares/lugares.ts';

let fallos = 0, total = 0;
function prueba(nombre, cond, detalle) { total++; if (!cond) { fallos++; console.log('FALLA', nombre, detalle !== undefined ? JSON.stringify(detalle) : ''); } }
const ids = (q) => resolverLugar(q).lugares.map((l) => l.id);
const amb = (q) => resolverLugar(q).ambiguos.map((a) => a.opciones.map((o) => o.id).join('|'));

// ── Consultas (casos del catálogo C01–C22 y los del chat) ──
const C = {
	'eperadores en la fala': ['region:Faja'],
	'operadores en el lago': ['region:Lago'],
	'que empresas explotan la fala?': ['region:Faja'],
	'empresas que operan en la Faja del Orinoco': ['region:Faja'], // C01
	'empresas que han trabajado en la faja en Monagas': ['region:Faja', 'estado:monagas'], // C02
	'empresas de guárico con experiencia en junin 5': ['VE-046', 'estado:guarico'], // C03
	'servicios para el lago': ['region:Lago'], // C04 (no Zulia)
	'revestidores en Lagunillas Lago': ['VE-015'], // C05
	'trabajos en Tía Juana': ['grupo:tia juana'], // C06
	'servicios en Campo Centro del Lago': ['VE-021', 'region:Lago'], // C07
	'proveedores para el bloque Carabobo 1': ['VE-049'], // C08
	'refinerías en el estado Carabobo': ['estado:carabobo'], // C09
	'empresas con trabajos en El Palito': ['VE-057'], // C10
	'mantenimiento en el tablazo': ['VE-060'], // C11
	'mantenimiento de la planta de METOR en Jose': ['VE-062'], // C12 (metor, complemento)
	'empresas de fraccionamiento de gas en Jose': ['VE-062'], // C13: «Jose» suelto es el complejo (decisión 3)
	'empresas en san jose': [], 'jose gregorio hernandez': [], // «San José» y nombres propios no son Jose
	'servicios en cardon iv': ['CPV-001'], 'bloque cardon 4': ['CPV-001'], 'refineria cardon': ['VE-055'], // decisión 5
	'proveedores que trabajaron en Hamaca': [], // C14: «Hamaca» suelta exige contexto (decisión 2)
	'experiencia en Cerro Negro': [], // C15: idem (decisión 2)
	'proveedores del proyecto hamaca': ['VE-038'], 'campo cerro negro': ['VE-042'],
	'camión chupón': [], 'refinery': [], 'floristería para una boda': [], // C16–C18
	'quién trabaja en Zuata Principal': ['pendiente:zuata principal'], // C19
	'mantenimiento en occidente que incluya el lago': ['region:Occidente', 'region:Lago'], // C20
	'perforación en la región Centro Sur, campo Guafita': ['region:Centro Sur', 'VE-052'], // C21
	'empresas en falcon': ['estado:falcon'],
	'caja de herramientas': [], 'servicios para la industria': [], 'planta centro': [], 'muebles de oficina': [],
	'campo el furrial': ['VE-023'], 'furial': ['VE-023'], 'jusepin y orocual': ['VE-024', 'VE-025'],
	'occidente': ['region:Occidente'], 'oriente': ['region:Oriente'], 'bloque junin': ['area:junin'],
};
for (const [q, esperado] of Object.entries(C)) {
	const got = ids(q);
	prueba('consulta «' + q + '»', esperado.every((e) => got.includes(e)) && got.every((g) => esperado.includes(g)), { esperado, got });
}
prueba('C06 Tía Juana ofrece Tierra y Lago', amb('trabajos en Tía Juana').includes('VE-007|VE-014'), amb('trabajos en Tía Juana'));
prueba('C08/C09 «carabobo» suelto es ambiguo', amb('servicios en carabobo').includes('estado:carabobo|area:carabobo'), amb('servicios en carabobo'));
prueba('«fala» corregida a «faja»', resolverLugar('eperadores en la fala').lugares[0]?.corregido === 'faja');
prueba('Faja → Anzoátegui, Guárico, Monagas', JSON.stringify(resolverLugar('la faja').lugares[0].estados.sort()) === JSON.stringify(['Anzoátegui', 'Guárico', 'Monagas']), resolverLugar('la faja').lugares[0].estados);
prueba('Cerro Negro conserva dos estados (C15)', JSON.stringify(resolverLugar('campo cerro negro').lugares[0]?.estados) === JSON.stringify(['Anzoátegui', 'Monagas']), resolverLugar('campo cerro negro').lugares);

// ── Evidencia en textos (trampas reales de la calibración) ──
const lt = (s) => lugaresEnTexto(s).map((m) => m.id);
prueba('Planta Centro no es campo Centro', !lt('agua cruda de las unidades 1, 2, 3 y 4 de planta centro').includes('VE-021'));
prueba('campo Centro sí', lt('pozos del campo Centro, lago de maracaibo').includes('VE-021'));
prueba('municipio Mara no es campo Mara', !lt('derrame en estacion municipio mara').includes('VE-004'));
prueba('campo Mara, La Paz', ['VE-004', 'VE-003'].every((i) => lt('derrame de crudo campo mara, la paz.').includes(i)), lt('derrame de crudo campo mara, la paz.'));
prueba('La Victoria de Aragua no es el campo', !lt('derramado en ee/ss de la victoria, estado aragua').includes('VE-053'));
prueba('Las Mercedes de Caracas no es el campo', !lt('estacion de servicio texaco las mercedes (caracas)').includes('VE-035'));
prueba('campo San José no es Jose', !lt('localizaciones del campo san jose, bloque dzo').includes('VE-062'));
prueba('complejo Jose sí', lt('planta metor, s.a. complejo jose, venezuela').includes('VE-062'));
prueba('Paquete Sur-Centro no es campo Centro', !lt('vias de acceso en campo boscan paquete sur-centro 2').includes('VE-021'), lt('vias de acceso en campo boscan paquete sur-centro 2'));
prueba('Centro de Refinación Paraguaná no es campo Centro', !lt('proyecto parc. centro de refinacion paraguana').includes('VE-021'));
prueba('sector Urdaneta de Maracaibo no es Urdaneta', !lt('reasfaltado del sector urdaneta, parroquia cecilia acosta').some((i) => i === 'grupo:urdaneta'));
prueba('proyecto Rafael Urdaneta (Golfo de Venezuela) no es Urdaneta', !lt('datos sismicos 3d en el mar territorial cardon bloque ii proyecto rafael urdaneta cliente pdvsa').some((i) => i === 'grupo:urdaneta'));
prueba('campo Urdaneta sí (sin precisar)', lt('pozos del campo urdaneta').includes('grupo:urdaneta'), lt('pozos del campo urdaneta'));
prueba('Cardón IV no es la refinería', !lt('facilidades de cardon iv').includes('VE-055'));
prueba('Cardón IV es su propio registro (decisión 5)', lt('facilidades de cardon iv').includes('CPV-001'), lt('facilidades de cardon iv'));
prueba('Cardón IV está en Occidente', regionDe('CPV-001') === 'Occidente');
prueba('Santa Bárbara por su termoeléctrica (decisión 4)', lt('mantenimiento de la termoelectrica santa barbara, monagas').includes('VE-028'), lt('mantenimiento de la termoelectrica santa barbara, monagas'));
prueba('Petropiar es evidencia de Faja (decisión 1)', evidenciaLugar('mantenimiento en el mejorador de petropiar', resolverLugar('la faja').lugares[0]).coincide);
prueba('refinería Cardón sí', lt('unidad fcc de la refineria cardon').includes('VE-055'));
prueba('crudo Guafita blend no es el campo', !lt('procesara crudo guafita blend (gb)').includes('VE-052'));
prueba('faja transportadora no es la Faja', !lt('cambio de faja transportadora en planta').includes('region:Faja'));
prueba('Faja Petrolífera del Orinoco', lt('division carabobo de la faja petrolifera del orinoco').includes('region:Faja'));
prueba('división Carabobo es área de la Faja', evidenciaLugar('division carabobo de la faja', resolverLugar('bloque carabobo').lugares[0]).coincide);
prueba('estado Carabobo no es la Faja', !lugaresEnTexto('moron, estado carabobo').some((m) => regionDe(m.id) === 'Faja'));
prueba('Lagunillas Lago no se prueba con Lagunillas Tierra (C05)', !evidenciaLugar('campo bachaquero tierra y lagunillas tierra', resolverLugar('lagunillas lago').lugares[0]).coincide);
prueba('Lagunillas sin precisar queda como tal', evidenciaLugar('via de servicio, municipio lagunillas, estado zulia', resolverLugar('lagunillas lago').lugares[0]).nivel === 'sin_precisar');
prueba('Faja se prueba con Huyaparí (región por registro)', evidenciaLugar('macollas del campo huyapari', resolverLugar('la faja').lugares[0]).nivel === 'region');
prueba('El Tablazo (C11)', evidenciaLugar('caldera c-12 del complejo petroquimico ana maria campos', resolverLugar('el tablazo').lugares[0]).coincide);
prueba('Lago no es todo Zulia (C04)', !evidenciaLugar('obras en maracaibo, estado zulia', resolverLugar('el lago').lugares[0]).coincide);

console.log(`\npruebas: ${total - fallos}/${total} PASS`);

// ── Cobertura con experiencias reales (opcional) ──
const expPath = process.argv[2];
if (expPath) {
	const exp = JSON.parse(fs.readFileSync(expPath, 'utf8'));
	const porRegion = {}, porId = {}, complementos = {};
	for (const x of exp) for (const m of lugaresEnTexto(x.descripcion)) {
		const r = regionDe(m.id) ?? '(sin región única)';
		(porRegion[r] ??= new Set()).add(x.empresa_id);
		(porId[m.id] ??= new Set()).add(x.empresa_id);
		if (m.complemento) (complementos[m.frase] ??= new Set()).add(x.empresa_id);
	}
	console.log('\nempresas con evidencia por región:', Object.fromEntries(Object.entries(porRegion).map(([k, v]) => [k, v.size])));
	const soloPropuesta = {};
	console.log('empresas por lugar:', Object.fromEntries(Object.entries(porId).sort((a, b) => b[1].size - a[1].size).map(([k, v]) => [k, v.size])));
	console.log('evidencias complementos (fuera del catálogo):', Object.fromEntries(Object.entries(complementos).map(([k, v]) => [k, v.size])));
}
process.exit(fallos ? 1 : 0);
