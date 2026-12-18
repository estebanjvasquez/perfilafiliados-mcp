// TASK-0040: genera src/lugares/catalogo.ts a partir del catálogo del propietario (src/lugares/catalogo-cira.json).
// El JSON es la fuente; el .ts solo lo expone a TypeScript sin depender de import attributes.
import fs from 'node:fs';
const src = new URL('../src/lugares/catalogo-cira.json', import.meta.url);
const out = new URL('../src/lugares/catalogo.ts', import.meta.url);
const j = JSON.parse(fs.readFileSync(src, 'utf8'));
const ts = `// GENERADO por scripts/lugares-generar.mjs desde catalogo-cira.json (catálogo del propietario, ${j.version}). No editar a mano.
// Alcance del propietario: ${j.alcance}
export interface RegistroCatalogo { id: string; region: string; estados: string[]; actividad: string; tipo: string; nombre: string; alias: string[]; contexto: string; fuentes: string[] }
export const CATALOGO_VERSION = ${JSON.stringify(j.version)};
export const REGIONES_CATALOGO = ${JSON.stringify(j.regiones, null, '\t')};
export const REGISTROS: RegistroCatalogo[] = ${JSON.stringify(j.registros, null, '\t')};
export const PENDIENTES = ${JSON.stringify(j.pendientes, null, '\t')};
`;
fs.writeFileSync(out, ts);
console.log('catalogo.ts:', j.registros.length, 'registros,', j.pendientes.length, 'pendientes');
