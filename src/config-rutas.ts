// TASK-0041: rutas del configurador del buscador (perfil de prueba de CIRA).
//
//   GET  /cira-config/reglas       Bearer MCP_TOKEN (n8n, CIRA Test): reglas del agente aprobadas, en texto, y
//                                  fuentes de conocimiento vigentes (TASK-0046; ?borradores=1 en la copia de revisión).
//   GET  /cira-config/inventario   Bearer CIRA_CONFIG_TOKEN o EMBED_TOKEN (panel de Laravel): fuentes con su peso por omisión, registros y
//                                  regiones del mapa vigente (para la IA del chat y para validar propuestas).
//   POST /cira-config/vista-previa Bearer CIRA_CONFIG_TOKEN o EMBED_TOKEN (panel de Laravel): corre consultas de prueba con la configuración
//                                  vigente y con un borrador, y devuelve qué empresas entran y salen.
//
// Solo leen: nada de aquí escribe en la base de datos.
import { z } from 'zod';
import type { Env } from './index';
import { getSql } from './db';
import { buscarEmpresas } from './empresa-tools';
import { cargarConocimiento } from './fuentes';
import { hayWeb } from './conocimiento-web';
import { cargarConfig, configDeBorrador, textoReglas, FUENTES, type ConfigBusqueda } from './config-busqueda';
import { LIST_WEIGHTS } from './hybrid-search';
import { ESTADOS_VENEZUELA } from './lugares/lugares.ts';
import { dentroDelLimite } from './limite.ts';

const autorizado = (request: Request, token: string | undefined) => !!token && (request.headers.get('Authorization') ?? '') === `Bearer ${token}`;
// El panel usa un token propio del configurador; también se acepta el de /embed para no depender de uno solo.
const panelAutorizado = (request: Request, env: Env) => autorizado(request, env.CIRA_CONFIG_TOKEN) || autorizado(request, env.EMBED_TOKEN);

const demasiadas = () =>
	Response.json({ error: 'demasiadas_solicitudes', detalle: 'Límite de frecuencia del configurador; reintente en un minuto.' }, { status: 429, headers: { 'Retry-After': '60' } });
const noAutorizado = () => Response.json({ error: 'unauthorized' }, { status: 401 });

export async function handleReglas(request: Request, env: Env): Promise<Response> {
	if (!autorizado(request, env.MCP_TOKEN)) return noAutorizado();
	const sql = getSql(env);
	try {
		const borradores = new URL(request.url).searchParams.get('borradores') === '1';
		// Un fallo al leer las fuentes no debe dejar a CIRA sin sus reglas: se avisa aparte y quien consulta conserva lo que tenía.
		const [config, manual, web] = await Promise.all([cargarConfig(sql), cargarConocimiento(sql, borradores).catch(() => undefined), hayWeb(sql).catch(() => false)]);
		const conocimiento = manual && { ...manual, web };
		return Response.json({ perfil: 'test', version: config.version, reglas: config.reglas.map((r) => r.texto), texto: textoReglas(config), ...(conocimiento === undefined ? { conocimiento_error: true } : { conocimiento }) });
	} finally {
		await sql.end({ timeout: 1 });
	}
}

export async function handleInventario(request: Request, env: Env): Promise<Response> {
	if (!panelAutorizado(request, env)) return noAutorizado();
	if (!(await dentroDelLimite(env.LIMITE_INVENTARIO, 'inventario'))) return demasiadas();
	const sql = getSql(env);
	try {
		const config = await cargarConfig(sql, { sinCache: true });
		return Response.json({
			perfil: 'test',
			version: config.version,
			fuentes: FUENTES.map((f) => ({ clave: f, peso_omision: LIST_WEIGHTS[f], apagada: config.apagadas.has(f), peso: config.pesos[f] ?? null })),
			sede_region: config.sedeRegion,
			mapa: { version: config.mapa.version, ...config.mapa.inventario() },
			estados: ESTADOS_VENEZUELA,
		});
	} finally {
		await sql.end({ timeout: 1 });
	}
}

const CONSULTA = z.object({
	query: z.string().trim().min(2).max(200).optional(),
	lugar: z.string().trim().min(2).max(120).optional(),
	sector: z.string().trim().min(2).max(80).optional(),
	ciudad: z.string().trim().min(2).max(80).optional(),
});
const PEDIDO = z.object({
	consultas: z.array(CONSULTA).min(1).max(5),
	borrador: z.unknown(),
});

type Fila = {
	id: number | string;
	name?: string;
	grupo?: string;
	seccion?: string;
	matched_via?: string;
	lugar_evidencia?: { lugar?: string; mencion?: string };
	lugar_sede?: { estado?: string };
};

/** Lo que el panel muestra de una búsqueda: pocas columnas, sin datos de contacto. */
function resumen(texto: string) {
	const datos = JSON.parse(texto) as unknown;
	const filas: Fila[] = Array.isArray(datos) ? (datos as Fila[]) : Array.isArray((datos as { resultados?: unknown })?.resultados) ? ((datos as { resultados: Fila[] }).resultados) : [];
	const lugar = !Array.isArray(datos) ? (datos as { lugar?: Record<string, unknown> })?.lugar ?? null : null;
	return {
		total: filas.length,
		empresas: filas.slice(0, 20).map((r) => ({
			id: Number(r.id),
			nombre: r.name ?? '',
			grupo: r.grupo ?? null,
			seccion: r.seccion ?? null,
			motivo: r.lugar_evidencia ? `trabajo en ${r.lugar_evidencia.lugar}` : r.lugar_sede ? `sede en ${r.lugar_sede.estado}` : r.matched_via ?? null,
		})),
		ids: filas.map((r) => Number(r.id)),
		lugar: lugar
			? {
					modo: lugar.modo ?? null,
					lugares: Array.isArray(lugar.lugares) ? (lugar.lugares as { nombre: string; estados: string[] }[]).map((l) => ({ nombre: l.nombre, estados: l.estados })) : [],
					estados_sede: lugar.estados_sede ?? [],
					respaldo: !!lugar.respaldo,
					ambiguos: lugar.ambiguos ?? [],
				}
			: null,
	};
}

async function correr(env: Env, consulta: z.infer<typeof CONSULTA>, config?: ConfigBusqueda) {
	try {
		const r = await buscarEmpresas(env, { ...consulta, perfil: 'test', grupos: true }, config);
		return resumen(r.content[0].text);
	} catch (e) {
		return { error: String((e as Error)?.message ?? e).slice(0, 200), total: 0, empresas: [], ids: [], lugar: null };
	}
}

export async function handleVistaPrevia(request: Request, env: Env): Promise<Response> {
	if (!panelAutorizado(request, env)) return noAutorizado();
	if (!(await dentroDelLimite(env.LIMITE_VISTA_PREVIA, 'vista-previa'))) return demasiadas();
	let pedido: z.infer<typeof PEDIDO>;
	try {
		pedido = PEDIDO.parse(await request.json());
	} catch (e) {
		return Response.json({ error: 'pedido_invalido', detalle: String((e as Error)?.message ?? e).slice(0, 500) }, { status: 400 });
	}
	if (pedido.consultas.some((c) => !c.query && !c.lugar && !c.sector && !c.ciudad)) {
		return Response.json({ error: 'pedido_invalido', detalle: 'cada consulta necesita query, lugar, sector o ciudad' }, { status: 400 });
	}
	let borrador: ReturnType<typeof configDeBorrador>;
	try {
		borrador = configDeBorrador(pedido.borrador);
	} catch (e) {
		return Response.json({ error: 'borrador_invalido', detalle: String((e as Error)?.message ?? e).slice(0, 500) }, { status: 400 });
	}
	const sql = getSql(env);
	let vigente: ConfigBusqueda;
	try {
		vigente = await cargarConfig(sql, { sinCache: true });
	} finally {
		await sql.end({ timeout: 1 });
	}
	// Una búsqueda a la vez: cada una abre su propio cliente de base de datos y el Worker limita las conexiones simultáneas.
	const resultados = [];
	for (const consulta of pedido.consultas) {
		const antes = await correr(env, consulta, vigente);
		const despues = await correr(env, consulta, borrador);
		const a = new Set(antes.ids), d = new Set(despues.ids);
		resultados.push({
			consulta,
			antes: { ...antes, ids: undefined },
			despues: { ...despues, ids: undefined },
			entran: despues.empresas.filter((e) => !a.has(e.id)).map((e) => ({ id: e.id, nombre: e.nombre, motivo: e.motivo })),
			salen: antes.empresas.filter((e) => !d.has(e.id)).map((e) => ({ id: e.id, nombre: e.nombre })),
			salen_total: [...a].filter((id) => !d.has(id)).length,
			entran_total: [...d].filter((id) => !a.has(id)).length,
		});
	}
	return Response.json({ version_vigente: vigente.version, version_borrador: borrador.version, descartados: borrador.descartados, resultados });
}
