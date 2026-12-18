// TASK-0040: tabla de revisión del mapa de lugares (registro, regla y empresas con menciones reales).
// Uso: node scripts/lugares-informe.mjs <experiencias.json> > informe.md   (las experiencias viven fuera del repo)
import fs from 'node:fs';
import { lugaresEnTexto, regionDe } from '../src/lugares/lugares.ts';
import { REGISTROS } from '../src/lugares/catalogo.ts';
const src = fs.readFileSync(new URL('../src/lugares/lugares.ts', import.meta.url), 'utf8');
const exp = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const emp = {}, ej = {};
for (const x of exp) for (const m of lugaresEnTexto(x.descripcion)) {
	const k = m.complemento ? 'prop:' + m.frase : m.id;
	(emp[k] ??= new Set()).add(x.empresa_id);
}
const regla = (id) => { const m = src.match(new RegExp(`'${id}': \\{ modo: '(nombre|contexto)'`)); return m ? m[1] : 'contexto'; };
const nota = (id) => { const m = src.match(new RegExp(`'${id}': \\{[^\\n]*nota: '([^']+)'`)); return m ? m[1] : ''; };
console.log('| Id | Nombre (alias) | Región | Estados | Regla | Empresas con mención | Nota |');
console.log('|---|---|---|---|---|---|---|');
for (const r of REGISTROS) console.log(`| ${r.id} | ${r.nombre}${r.alias.length ? ' (' + r.alias.join(', ') + ')' : ''} | ${r.region} | ${r.estados.join(', ')} | ${regla(r.id) === 'nombre' ? 'nombre' : 'con contexto'} | ${emp[r.id]?.size ?? 0} | ${nota(r.id)} |`);
console.log('\nEvidencias complementos (fuera del catálogo), empresas con mención:');
for (const [k, v] of Object.entries(emp).filter(([k]) => k.startsWith('prop:')).sort((a, b) => b[1].size - a[1].size)) console.log(`- ${k.slice(5)}: ${v.size}`);
const reg = {};
for (const [k, v] of Object.entries(emp)) { const r = regionDe(k.startsWith('prop:') ? '' : k) ?? null; if (r) (reg[r] ??= new Set()); if (r) for (const e of v) reg[r].add(e); }
console.log('\nEmpresas con evidencia por región (sin contar complementos):', Object.entries(reg).map(([k, v]) => k + ' ' + v.size).join(' · '));
