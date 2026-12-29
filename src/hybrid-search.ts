import type { Env } from './index';
import { enLote, getSql } from './db';
import { extractEmbeddingVectors } from './taxonomy-tools';
import { resolveCanonicalQueryWithSql, loadSettings, flagEnabled, weightOf, type CanonicalSearchContext } from './canonical-expansion';
import { categoriasDe, type ConfigBusqueda, type Fuente } from './config-busqueda';

/**
 * Fase MCP-7 (Fase A, ver docs/taxonomia/plan_mcp_cira.md de PerfilAfiliadosCPV): reemplaza el
 * sistema de 6 niveles secuenciales/paralelos de `search_empresas` (Fases MCP-1 a MCP-6.1) por un
 * buscador híbrido de una sola pasada: SQL estructurado + full-text nativo de Postgres + vectorial
 * (3 catálogos) + léxico directo, fusionados con RRF (Reciprocal Rank Fusion) ponderado.
 *
 * Motivo del reemplazo (no una limpieza cosmética): el sistema de 6 niveles requería un umbral o
 * `LIMIT` calibrado A MANO por nivel, y cada fix a un caso regresionaba otro (represas→camiones→
 * TOTAL CLEAN, ver Fases MCP-4.8 a MCP-6.1 en el doc del proyecto) - la causa de fondo era que un
 * termino truncado por el LLM ("repres") podia colisionar por SUBSTRING literal contra nombres
 * reales ("representaciones"), y que un `LIMIT` fijo por frase competia mal entre frases cuando la
 * cantidad de frases candidatas cambiaba. Full-text con stemming en español (`to_tsvector('spanish',
 * ...)`) elimina la primera causa de raiz (opera sobre lexemas normalizados, no substrings), y RRF
 * (que fusiona por POSICION en cada lista, no por score absoluto) elimina la segunda (una empresa
 * relevante acumula señal de varias listas en vez de depender de ganar un unico `LIMIT`).
 *
 * Calibrado en vivo (16 sep 2026) contra `docs/taxonomia/intent_eval_cases.md` completo, primero en
 * PHP/tinker contra la Supabase real (ver "Fase MCP-7" en el doc del proyecto para los 2 bugs reales
 * encontrados en el camino - un `LIMIT` que se aplicaba ANTES de ordenar por score, y una lista
 * "estructurada" a la que le faltaban los chequeos léxicos de experiencia/taxonomía), luego portado
 * acá con los mismos parámetros ya validados.
 *
 * DOS hallazgos de calibración quedan fijados en las constantes de abajo, no son arbitrarios:
 * 1. El `limit` por catálogo vectorial NO es uniforme - ensanchar taxonomía (3.497 categorías, la
 *    más grande y heterogénea) al mismo nivel que experiencia (961, el catálogo que de verdad tenía
 *    el bug de recall) inundaba de ruido "represas"/"grua" con 27-30 empresas sin relación real.
 * 2. RRF sin pesos deja que un solo hit vectorial en un catálogo grande compita en igualdad con
 *    evidencia de alta confianza (certificación real, coincidencia léxica literal) - "ISO 9001" con
 *    66 certificaciones reales quedaba diluido, y "grua" arriesgaba perder sus 2 coincidencias
 *    léxicas reales contra ruido. Evidencia estructurada/léxica pesa más en la fusión.
 *
 * FASE 23A (ver plan en PerfilAfiliadosCPV, diagnóstico de `cabrias`): agrega 2 listas de evidencia
 * NUEVAS - `canonical_cpv` (L0-L3: término exacto/alias/concepto canónico/CPV aprobado, resuelto por
 * `resolveCanonicalQueryWithSql` en `canonical-expansion.ts`) y `canonical_related` (L5: fallback de
 * UN solo salto por `taxonomy_categories.parent_id` a la Familia inmediata, solo si L0-L3 no trajo
 * ninguna empresa, penalizado). Corren en el MISMO `Promise.all` que las 8 listas de siempre, NUNCA
 * como fallback secuencial - insertarlas condicionadas a que las demás fallen reproduciría el bug de
 * cascada de Fase MCP-4.6 (la taxonomía vieja quedó ahogada por el nivel difuso durante días). Las 8
 * listas originales NO se tocan. `canonical-expansion.ts` reduce por su cuenta sinónimos que apuntan
 * al mismo CPV (cabria/derrick/mast) a UN solo match antes de llegar acá - evita triple conteo
 * DENTRO de las listas canónicas. Sigue existiendo la posibilidad de que el MISMO CPV llegue también
 * por `lexicalTaxonomyList` (tabla vieja de sinónimos) o `vectorTaxonomyList` (embedding) de forma
 * independiente - riesgo aceptado y documentado (no distinto en espíritu al ya aceptado arriba para
 * "reciclaje"~"VIALIDAD Y DRENAJES"), verificado explícitamente contra el benchmark de la Fase 23A
 * antes de desplegar (ver `candidate_count_by_source` en `debugCanonicalSearch`).
 */

export const RRF_K = 60;

// Fase MCP-7.2 (17 sep 2026): bajado de 15 a 8. Medido en vivo (usuario reportó el patrón de
// "rellena hasta 20" - confirmado real): servicios genéricos/vagos ("OPERADOR PRIVADO" a 0.572,
// "ADQUISICIÓN, PROCESAMIENTO E INTERPRETACIÓN DE DATOS" a 0.594) NO tienen un salto limpio de
// distancia que los separe de servicios genuinamente relevantes para OTRAS consultas ("SERVICIOS
// LOGÍSTICA TRANSPORTE" mide 0.567-0.593 para "camiones" - un match real, en el MISMO rango que el
// ruido de "criptoactivos") - a diferencia de `TAXONOMY_THRESHOLD` (que sí tuvo un salto limpio
// medible), bajar `SERVICE_THRESHOLD` sacaría ruido real pero también resultados genuinos de otras
// consultas. Como el catálogo de servicios es chico (112 entradas), la mitigación de fondo es
// acotar cuántos candidatos de UNA SOLA señal semántica débil pueden entrar por frase, no perseguir
// un umbral perfecto que no existe en los datos. Limitación conocida y aceptada: esto reduce el
// ruido, no lo elimina del todo - un ajuste más fino (ej. exigir corroboración de otra lista antes
// de mostrar un resultado solo-semántico) queda pendiente si el ruido sigue siendo un problema.
const SERVICE_VECTOR_LIMIT = 8;
const TAXONOMY_VECTOR_LIMIT = 10;
const EXPERIENCIA_VECTOR_LIMIT = 30;
const FULLTEXT_LIMIT = 30;

const SERVICE_THRESHOLD = 0.6;
// Fase MCP-7 (16 sep 2026) - bajado de 0.6 (heredado sin cambios del sistema anterior) a 0.47,
// medido en vivo calibrando esta fase: "represas" tiene su categoría CORRECTA a 0.397 ("Presas",
// CPV-37.11.03S/CPV-31.06.03S - traducción literal), con un salto limpio de ~0.1 hasta el próximo
// resultado real ("Impresoras" a 0.494 - sin relación, coincidencia fonética/estructural del
// embedding). El umbral de 0.6 heredado dejaba pasar 8+ categorías genéricas sin relación real
// (Compresores, Refuerzos, Bombas, Demoliciones...) antes de llegar a cualquiera de ellas - excluir
// atractores uno por uno (ver GENERIC_ATTRACTOR_FAMILY_CODES) no escala si el problema es el
// umbral, no la categoría puntual. 0.47 deja margen sobre el caso ya validado en Fase MCP-4.6
// ("válvulas de cabezal de pozo" a 0.4519) sin dejar pasar el piso de ruido medido acá.
const TAXONOMY_THRESHOLD = 0.47;
const EXPERIENCIA_THRESHOLD = 0.5;

// Mismas familias CPV "atractoras" que ya excluía el nivel semántico de taxonomía del sistema
// anterior (Fase MCP-4.x/4.6) y el comando `empresas:build-search-documents` (Fase MCP-7) - nombre
// lo bastante genérico como para atraer coincidencias sin relación temática real.
// `CPV-22.08` (Armamento) agregada en vivo calibrando Fase MCP-7 (16 sep 2026): "represas" resolvía
// semánticamente MUY cerca de esta familia (sin relación temática real - vocabulario de ingeniería/
// estructuras compartido), inundando el nivel taxonomía de empresas sin relación ("Armamento" como
// único motivo de match para ~10 empresas de construcción/industria general). Mismo criterio de
// exclusión puntual por código ya usado para las otras 3.
const GENERIC_ATTRACTOR_FAMILY_CODES = ['CPV-29.02', 'CPV-12.04', 'CPV-48.02', 'CPV-22.08'];

// Fase MCP-4.7 (heredado del sistema anterior): umbral de tipeo de nombre, calibrado en vivo -
// separa "vincler"~"VINCCLER" (0.70) de falsos positivos tipo "grua"~cualquier "GRUPO..." (0.60,
// motivo del umbral en 0.65, no 0.60). Longitud mínima 5 como segunda barrera barata contra
// palabras cortas. Cubre el caso real de Fase MCP-4.7: un nombre sin sufijo legal (sin "C.A.") puede
// llegar mal enrutado a `search_empresas` en vez de `get_empresa` si el clasificador de intención no
// lo identifica como nombre propio.
const NAME_TYPO_THRESHOLD = 0.65;
const NAME_TYPO_MIN_LENGTH = 5;

export type EvidenceList =
	| 'structured'
	| 'name_typo'
	| 'lexical_experiencia'
	| 'lexical_taxonomy'
	| 'fulltext'
	| 'service'
	| 'taxonomy'
	| 'experiencia'
	| 'canonical_cpv'
	| 'canonical_related'
	| 'sector_focus';

export const LIST_WEIGHTS: Record<EvidenceList, number> = {
	structured: 2.5,
	// TASK-0013 paso 2: especialización en el sector/servicio LEGADO buscado (sector principal o
	// secundario declarado, o mayoría de sus servicios en lo buscado). Decisión del propietario
	// (2026-11-07): los sectores y servicios legados se conservan como dato de primera clase; la
	// taxonomía CPV es información adicional, no su reemplazo.
	sector_focus: 2.0,
	name_typo: 2.0,
	lexical_experiencia: 2.5,
	lexical_taxonomy: 2.5,
	fulltext: 1.5,
	service: 1.0,
	experiencia: 1.0,
	taxonomy: 0.5,
	// Fase 23A: tier alto porque el CPV ya viene de una relación `approved` (curada o heredada de un
	// concepto canónico), no de una coincidencia difusa - mismo orden de magnitud que la evidencia
	// léxica directa (`lexical_taxonomy`), nunca por debajo de `taxonomy` (semántico puro).
	canonical_cpv: 2.0,
	// Deliberadamente bajo - es un fallback de UN salto de familia (L5), tagueado RELATED_CANDIDATE
	// (no DIRECT_MATCH), penalización adicional ya aplicada por `mcp_canonical.level5_fallback_penalty`
	// dentro del propio weight de cada match (ver `canonical-expansion.ts`).
	canonical_related: 0.4,
};

// match_type expuesto en la respuesta final, derivado de qué lista aportó la evidencia de mayor
// peso para esa empresa - mismo espíritu explicativo que `matched_via` ya tenía en el sistema
// anterior (Fase MCP-4.4: "nunca dejar sin explicar por qué apareció una empresa").
export const MATCH_TYPE_BY_LIST: Record<EvidenceList, string> = {
	structured: 'exact',
	name_typo: 'fuzzy',
	lexical_experiencia: 'lexical',
	lexical_taxonomy: 'lexical',
	fulltext: 'fulltext',
	service: 'semantic',
	taxonomy: 'semantic',
	experiencia: 'semantic',
	canonical_cpv: 'canonical_direct',
	canonical_related: 'canonical_related_candidate',
	sector_focus: 'exact',
};

export type Evidence = {
	empresa_id: number;
	label: string;
	// Umbral mínimo (2026-12-07): distancia coseno del embedding, solo en las listas «similar a».
	distance?: number;
	// Fase 24 (corrección de causa raíz H): descriptor de CALIDAD del mapping término↔CPV que originó
	// esta evidencia (exact/strong_lexical/lexical/contextual/explicit_synonym - ver
	// taxonomy_term_cpv_relations.relation_type), solo presente para evidencia de `canonical_cpv`/
	// `canonical_related`. NUNCA reinterpretado como relación ontológica (EQUIPMENT_FOR/USED_FOR/etc
	// - esas no existen todavía) - se expone tal cual la guarda el Auto Mapper, sin adivinar semántica
	// que esos ~9.700 mappings nunca tuvieron.
	relationType?: string | null;
	/** TASK-0029: experiencia que originó la evidencia (listas de experiencias), para mostrarla aparte de las capacidades. */
	experienciaId?: number;
	/** TASK-0029: fragmento de la experiencia (texto real, truncado). */
	fragmento?: string;
};

/**
 * TASK-0029 (alternativa B de la auditoría TASK-0028): modo opcional de dos grupos. Sin `grupos`, el cálculo es
 * exactamente el de siempre; con `grupos`, cada frase devuelve además la evidencia separada en capacidades
 * (catálogo: nombre, servicio, sector, categoría CPV, certificación, sostenibilidad y el texto del perfil que NO
 * viene de experiencias) y experiencias (literal, por significado y el texto del perfil que solo coincide en
 * experiencias), cada una fusionada por su lado, sin mezclar puntajes.
 */
export type PhraseOptions = {
	grupos?: boolean;
	/** TASK-0047: una categoría CPV también coincide por el nombre de sus categorías superiores (solo con `grupos`). */
	ramas?: boolean;
	/** TASK-0041: configuración del perfil de prueba (fuentes apagadas, pesos, vocabulario). null/ausente: la de siempre. */
	config?: ConfigBusqueda | null;
	/**
	 * TASK-0029: otras escrituras de la misma frase (solo cambian tildes o mayúsculas). Las listas léxicas y de texto
	 * ya ignoran tildes, así que se calculan una vez; los embeddings sí cambian (medido: «camion chupon» encuentra
	 * una experiencia que «camión chupón» no), así que las listas vectoriales se calculan con cada escritura y se
	 * intercalan, sin sumar dos veces.
	 */
	variantes?: string[];
	/** TASK-0048: vectores compartidos por toda la búsqueda (ver `embebedor`). */
	embeber?: Embeber;
};

/** Intercala listas ordenadas (1.º de cada una, 2.º de cada una...), sin repetir empresa y con el mismo tope. */
function interleave(lists: Evidence[][], limit: number): Evidence[] {
	if (lists.length === 1) return lists[0];
	const out: Evidence[] = [];
	const seen = new Set<string>();
	const max = Math.max(0, ...lists.map((l) => l.length));
	for (let i = 0; i < max && out.length < limit; i++) {
		for (const l of lists) {
			const r = l[i];
			if (!r || seen.has(String(r.empresa_id))) continue;
			seen.add(String(r.empresa_id));
			out.push(r);
			if (out.length >= limit) break;
		}
	}
	return out;
}

/** Listas que solo describen experiencias (proyectos ejecutados). */
export const EXPERIENCE_LISTS: ReadonlySet<EvidenceList> = new Set(['lexical_experiencia', 'experiencia']);

export type GroupEvidence = {
	namedLists: Record<EvidenceList, Evidence[]>;
	result: Map<number, FusedEvidence>;
	perEmpresaContributions: Map<number, Partial<Record<EvidenceList, number>>>;
};

/**
 * TASK-0013 (pedido del propietario, 2026-11-09): el resultado se ordena primero por NIVEL de la
 * coincidencia y después por el puntaje RRF, como un buscador web que muestra lo más relevante arriba.
 *   1 = declarado: lo que la empresa declaró de sí misma (categoría CPV, sector, servicio; también su
 *       nombre o certificación) coincide con lo buscado;
 *   2 = similar a lo declarado: servicio o categoría CPV parecidos, relación de familia CPV o nombre
 *       con posible error de tipeo;
 *   3 = coincidencia adicional: solo aparece en experiencias o en el texto del perfil.
 * El nivel de una empresa es el MEJOR (el número más bajo) de todas sus fuentes en todas las frases.
 * Para ORDENAR solo se separa el nivel 1 del resto (ver `compareTierThenScore`). Dentro de cada bloque el puntaje sigue sumando todas las fuentes, así que una experiencia que
 * coincide ayuda a desempatar entre empresas del mismo nivel, pero nunca sube una empresa por
 * encima de otra que coincide en lo declarado.
 */
export type EvidenceTier = 1 | 2 | 3;

export const LIST_TIER: Record<EvidenceList, EvidenceTier> = {
	structured: 1,
	sector_focus: 1,
	lexical_taxonomy: 1,
	canonical_cpv: 1,
	service: 2,
	taxonomy: 2,
	canonical_related: 2,
	name_typo: 2,
	lexical_experiencia: 3,
	fulltext: 3,
	experiencia: 3,
};

export const TIER_NAME: Record<EvidenceTier, 'declarado' | 'similar' | 'adicional'> = { 1: 'declarado', 2: 'similar', 3: 'adicional' };

/** Evidencia fusionada de una empresa: puntaje RRF, mejor nivel y la etiqueta de la fuente que la representa. */
/** Bloque de orden: 1 = declarado, 2 = todo lo demás (ver `compareTierThenScore`). */
export function rankGroup(tier: EvidenceTier): 1 | 2 {
	return tier === 1 ? 1 : 2;
}

export type FusedEvidence = {
	score: number;
	matchType: string;
	matchedVia: string;
	tier: EvidenceTier;
	/** Peso de la lista que dio `matchedVia` (para elegir la etiqueta: mejor nivel, después mayor peso). */
	viaWeight: number;
};

/** true si la fuente candidata (nivel, peso) debe reemplazar a la etiqueta actual. */
function betterVia(tier: EvidenceTier, weight: number, current: { tier: EvidenceTier; viaWeight: number }): boolean {
	const a = rankGroup(tier);
	const b = rankGroup(current.tier);
	return a < b || (a === b && weight > current.viaWeight);
}

// Fase 24 (corrección de causa raíz I): ÚNICA definición de qué cuenta como evidencia "directa"
// (coincidencia literal/estructurada, no inferida por taxonomía/semántica) - antes convivían dos
// definiciones divergentes (`countDirectMatches` solo miraba `structuredList`; `debug-search.ts`
// tenía su propia lista `directSources` que sí incluía `lexical_experiencia`/`fulltext`). Usada por
// `classifyEvidence` (abajo) y por el reemplazo de `countDirectMatches` en `empresa-tools.ts`/
// `debug-search.ts` - un solo lugar que editar si esta definición cambia.
export const DIRECT_EVIDENCE_LISTS: ReadonlySet<EvidenceList> = new Set([
	'structured',
	'name_typo',
	'lexical_experiencia',
	'lexical_taxonomy',
	'fulltext',
	'sector_focus',
]);

export function isDirectEvidenceList(list: EvidenceList): boolean {
	return DIRECT_EVIDENCE_LISTS.has(list);
}

export type EvidenceStrength = 'LITERAL_MATCH' | 'CPV_CAPABILITY' | 'RELATED_CAPABILITY' | 'TAXONOMY_INFERENCE' | 'SEMANTIC_INFERENCE';

/**
 * Fase 24 (corrección de causa raíz I, unifica lo que antes era `classifyEvidenceStrength` +
 * `directSources` duplicados en `debug-search.ts`): ÚNICA función de clasificación de evidencia,
 * usada por ranking/debug/conteos - nunca dos listas divergentes de qué significa "directo" o qué
 * significa cada nivel de fuerza. Clasifica por LISTA DE ORIGEN (misma taxonomía ya usada desde Fase
 * 23B), no todavía por `relationType` (deliberado - ver punto 4 del pedido: no reinterpretar
 * `relation_type` como semántica ontológica hasta verificar cómo se generó; queda expuesto en
 * `Evidence.relationType` para que el llamador lo muestre, sin que decida la clasificación aún).
 */
export function classifyEvidence(sources: EvidenceList[]): { isDirect: boolean; strength: EvidenceStrength } {
	if (sources.some((list) => isDirectEvidenceList(list))) return { isDirect: true, strength: 'LITERAL_MATCH' };
	if (sources.includes('canonical_cpv')) return { isDirect: false, strength: 'CPV_CAPABILITY' };
	if (sources.includes('canonical_related')) return { isDirect: false, strength: 'RELATED_CAPABILITY' };
	if (sources.includes('taxonomy')) return { isDirect: false, strength: 'TAXONOMY_INFERENCE' };
	if (sources.includes('service') || sources.includes('experiencia')) return { isDirect: false, strength: 'SEMANTIC_INFERENCE' };
	return { isDirect: false, strength: 'RELATED_CAPABILITY' };
}

export type FusedMatch = { empresa_id: number; score: number; matchType: string; matchedVia: string; tier: EvidenceTier };

/** Un embedding por frase (bge-m3, mismo modelo que ya usan taxonomía/servicios/experiencias). */
export async function embedPhrase(env: Env, phrase: string): Promise<string | null> {
	const result = await env.AI.run('@cf/baai/bge-m3', { text: [phrase] });
	return extractEmbeddingVectors(result)[0] ?? null;
}

/**
 * TASK-0048: vectores ya calculados en este isolate, por texto exacto. El vector depende solo del modelo y del texto (no de la base, de quien
 * pregunta ni de permisos), así que no caduca: se vacía con cada versión del Worker. Las llamadas en curso se comparten solo dentro de la misma
 * petición: en Workers una petición no puede esperar la E/S de otra.
 */
const VECTORES = new Map<string, string>();
const MAX_VECTORES = 300;
export type Embeber = (texto: string) => Promise<string | null>;
export function embebedor(env: Env): Embeber {
	const enCurso = new Map<string, Promise<string | null>>();
	return (texto) => {
		let p = enCurso.get(texto);
		if (!p) {
			const listo = VECTORES.get(texto);
			if (listo) { VECTORES.delete(texto); VECTORES.set(texto, listo); }
			p = listo ? Promise.resolve(listo) : embedPhrase(env, texto).then((v) => {
				if (v) { VECTORES.set(texto, v); if (VECTORES.size > MAX_VECTORES) VECTORES.delete(VECTORES.keys().next().value!); }
				return v;
			});
			p.catch(() => {}); // quien lo espera recibe el error
			enCurso.set(texto, p);
		}
		return p;
	};
}

// Fase MCP-7.2 (17 sep 2026): longitud mínima para matchear el NOMBRE de empresa por substring -
// defensa contra la colisión recurrente "represas"~"REPRESENTACIONES..." (5 causas raíz DISTINTAS
// de la MISMA colisión de fondo a lo largo del proyecto: Fase MCP-4.8/5.4/6.1/7/7.2). Esta vez el
// agente externo de n8n truncó la raíz a "repres" (6 letras) - que son literalmente las primeras 6
// letras de "REPRESENTACIONES...", "REPROQUIMICA", etc. - y `ilike '%repres%'` sin conciencia de
// límites de palabra matcheaba por coincidencia. Verificado en vivo contra Supabase real antes de
// fijar el número: "repres" (6) matchea las 6 empresas de la familia REPRESENTACIONES; "represa" (7)
// no matchea NINGUNA empresa por nombre (no hace falta - el caso real se resuelve por experiencia);
// "construccion" (12) sigue encontrando VINCCLER (18 empresas reales, sin pérdida); "camion" (6)
// pierde a DIMACA por ESTA vía puntual, pero full-text (con stemming real, ver `fullTextList`)
// encuentra a DIMACA de todas formas por su nombre indexado - sin pérdida neta. Servicio/sector NO
// llevan este mínimo: son catálogos curados y acotados (112/8 entradas), sin el riesgo de razones
// sociales libres que sí tiene `empresas.name`.
export const NAME_SUBSTRING_MIN_LENGTH = 7;

/**
 * TASK-0013 paso 2: empresas que coinciden con la frase en sus datos LEGADOS (servicios y sectores de
 * `empresa_sector_service`, más `empresas.sector_principal_id`/`sector_secundario_id`), con su grado
 * de especialización:
 *  - tier 0: el sector principal declarado coincide; tier 1: el secundario; tier 2: ninguno de los dos;
 *  - matched/total: cuántos de sus servicios coinciden (por nombre del servicio o de su sector).
 * Antes el orden dentro de esta lista era arbitrario (`select distinct`), y una empresa con 1 de 25
 * servicios en el sector quedaba igual o por encima de una dedicada a ese sector. El sector principal
 * también cuenta como coincidencia aunque la empresa no tenga servicios cargados (ej. una operadora
 * con sector principal OPERADORES y sin servicios no aparecía por esta vía).
 */
type LegacyRow = { empresa_id: number; tier: number; matched: number; total: number; principal: string | null; secundario: string | null };

async function legacySectorServiceRows(sql: ReturnType<typeof getSql>, like: string): Promise<LegacyRow[]> {
	return enLote<LegacyRow>(sql, 'sector', sql`
		with svc as (
			select ess.empresa_id,
				count(distinct sv.id)::int as total,
				count(distinct sv.id) filter (
					where unaccent(sv.name) ilike unaccent(${like}) or unaccent(coalesce(s.name, '')) ilike unaccent(${like})
				)::int as matched
			from empresa_sector_service ess
			join services sv on sv.id = ess.service_id
			left join sectors s on s.id = sv.sectors_id
			group by ess.empresa_id
		)
		select e.id as empresa_id,
			case when unaccent(coalesce(sp.name, '')) ilike unaccent(${like}) then 0
				when unaccent(coalesce(ss.name, '')) ilike unaccent(${like}) then 1
				else 2 end as tier,
			coalesce(svc.matched, 0) as matched,
			coalesce(svc.total, 0) as total,
			sp.name as principal,
			ss.name as secundario
		from empresas e
		left join sectors sp on sp.id = e.sector_principal_id
		left join sectors ss on ss.id = e.sector_secundario_id
		left join svc on svc.empresa_id = e.id
		where e.status_id = 1
			and (coalesce(svc.matched, 0) > 0
				or unaccent(coalesce(sp.name, '')) ilike unaccent(${like})
				or unaccent(coalesce(ss.name, '')) ilike unaccent(${like}))
		order by tier, (coalesce(svc.matched, 0)::float / nullif(svc.total, 0)) desc nulls last, svc.matched desc nulls last, e.id
	`);
}

/** Mínimo de la proporción de servicios en lo buscado para considerar a la empresa especializada. */
export const SECTOR_FOCUS_MIN_SHARE = 0.5;

/**
 * Lista `sector_focus`: solo las empresas especializadas en lo buscado (sector principal/secundario
 * declarado, o al menos la mitad de sus servicios), en el mismo orden de `legacySectorServiceRows`.
 * Es evidencia adicional sobre las que ya están en `structured`: nunca agrega empresas nuevas.
 */
function sectorFocusList(rows: LegacyRow[], phrase: string): Evidence[] {
	const out: Evidence[] = [];
	for (const r of rows) {
		const total = Number(r.total);
		const matched = Number(r.matched);
		const share = total > 0 ? matched / total : 0;
		let label: string | null = null;
		if (Number(r.tier) === 0) label = `especializada en "${phrase}": sector principal ${String(r.principal).trim()}`;
		else if (Number(r.tier) === 1) label = `especializada en "${phrase}": sector secundario ${String(r.secundario).trim()}`;
		else if (share >= SECTOR_FOCUS_MIN_SHARE) label = `especializada en "${phrase}": ${matched} de ${total} servicios`;
		if (label) out.push({ empresa_id: r.empresa_id, label });
	}
	return out;
}

async function structuredList(sql: ReturnType<typeof getSql>, phrase: string, legacyP: Promise<LegacyRow[]>): Promise<Evidence[]> {
	const like = '%' + phrase + '%';
	const nameRowsP =
		phrase.length >= NAME_SUBSTRING_MIN_LENGTH
			? enLote<{ empresa_id: number }>(sql, 'ids', sql`
				select distinct e.id as empresa_id
				from empresas e
				where e.status_id = 1 and unaccent(e.name) ilike unaccent(${like})
			`, 12)
			: [];

	const normalized = phrase.toLowerCase().replace(/[^a-z0-9]/g, '');
	const certColumns = ['iso9001', 'iso14001', 'iso45001', 'iso27001', 'iso50001', 'iso17025', 'iso37001', 'dun', 'ovid', 'pmi'];
	const matchedCertColumn = certColumns.find((c) => normalized.includes(c)) ?? null;

	const certRowsP = matchedCertColumn
		? enLote<{ empresa_id: number }>(sql, 'ids', sql`select empresa_id from empresa_certifications where ${sql(matchedCertColumn)} = true`, 12)
		: enLote<{ empresa_id: number }>(sql, 'ids', sql`
			select empresa_id from empresa_certifications
			where unaccent(coalesce(otras_certificaciones, '')) ilike unaccent(${like})
		`, 12);

	const sustRowsP = enLote<{ empresa_id: number }>(sql, 'ids', sql`
		select distinct esa.empresa_id
		from empresa_sustainability_areas esa
		join sustainability_areas sa on sa.id = esa.area_id
		where unaccent(sa.name) ilike unaccent(${like}) or unaccent(coalesce(sa.synonyms, '')) ilike unaccent(${like})
	`, 12);

	// TASK-0048: las cuatro son independientes; antes iban una tras otra.
	const [nameRows, legacy, certRows, sustRows] = await Promise.all([nameRowsP, legacyP, certRowsP, sustRowsP]);
	const serviceSectorRows = legacy.map((r) => ({ empresa_id: r.empresa_id }));

	const label = matchedCertColumn ? `coincide con la certificación ${matchedCertColumn.toUpperCase()}` : `coincide con "${phrase}"`;

	return [...nameRows, ...serviceSectorRows, ...certRows, ...sustRows].map((r) => ({ empresa_id: r.empresa_id, label }));
}

async function nameTypoList(sql: ReturnType<typeof getSql>, phrase: string): Promise<Evidence[]> {
	if (phrase.length < NAME_TYPO_MIN_LENGTH) return [];

	const rows = await sql<{ empresa_id: number }[]>`
		select id as empresa_id from empresas
		where status_id = 1 and word_similarity(unaccent(${phrase}), unaccent(name)) > ${NAME_TYPO_THRESHOLD}
	`;
	return rows.map((r) => ({ empresa_id: r.empresa_id, label: `similar a "${phrase}" (nombre de empresa, posible diferencia de tipeo)` }));
}

async function lexicalExperienciaList(sql: ReturnType<typeof getSql>, phrase: string, ordered = false): Promise<Evidence[]> {
	// TASK-0029: en el modo de dos grupos el orden es determinista (`order by id`, el orden de carga). Sin él,
	// Postgres devuelve las 20 primeras filas que encuentra, que pueden cambiar entre ejecuciones (TASK-0028 §7).
	const rows = ordered
		? await enLote<{ id: number; empresa_id: number; descripcion: string }>(sql, 'experiencia', sql`
			select id, empresa_id, descripcion from empresa_experiencias
			where unaccent(descripcion) ilike unaccent(${'%' + phrase + '%'})
			order by id
			limit 20
		`)
		: await sql<{ id: number; empresa_id: number; descripcion: string }[]>`
			select empresa_id, descripcion from empresa_experiencias
			where unaccent(descripcion) ilike unaccent(${'%' + phrase + '%'})
			limit 20
		`;
	return rows.map((r) => ({
		empresa_id: r.empresa_id,
		label: `coincide con "${phrase}" (experiencia: ${truncate(r.descripcion)})`,
		...(r.id != null ? { experienciaId: Number(r.id) } : {}),
		fragmento: snippet(r.descripcion, phrase),
	}));
}

/**
 * TASK-0047: empresas cuya categoría CPV está DENTRO de una categoría que coincide con la frase. Muchas categorías de
 * último nivel no repiten el nombre de la superior: «Macho» y «Bola» están dentro de «Válvulas», y una empresa que
 * solo marcó esas no coincidía con «válvulas» en su catálogo.
 *  - La frase debe empezar en inicio de palabra (la búsqueda literal acepta cualquier parte del texto).
 *  - Una categoría superior de nombre compuesto («Tuberías, Accesorios y Bridas») no cuenta: quien marcó «Tubos de
 *    Línea» no ofrece por eso «bridas».
 *  - Por empresa queda la categoría superior más específica.
 */
async function branchTaxonomyList(sql: ReturnType<typeof getSql>, phrase: string): Promise<Evidence[]> {
	const plana = phrase.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
	if (plana.length < 4) return [];
	const patron = '\\m' + plana.replace(/[^a-z0-9 ]/g, (c) => '\\' + c).replace(/\s+/g, '\\s+');
	const compuesto = '[,;/&]| y | e | o | and | or ';
	const rows = await enLote<{ empresa_id: number; name: string; superior: string }>(sql, 'ramas', sql`
		with recursive coincide as (
			select tc.id, tc.level, coalesce(es.name, tc.code) as superior
			from taxonomy_categories tc
			left join taxonomy_category_translations es on es.category_id = tc.id and es.locale = 'es'
			left join taxonomy_category_translations en on en.category_id = tc.id and en.locale = 'en'
			where tc.is_active = true
				and tc.code not in ${sql(GENERIC_ATTRACTOR_FAMILY_CODES)}
				and (
					(unaccent(lower(coalesce(es.name, ''))) ~ ${patron} and lower(es.name) !~ ${compuesto})
					or (unaccent(lower(coalesce(en.name, ''))) ~ ${patron} and lower(en.name) !~ ${compuesto})
					or exists (select 1 from taxonomy_category_synonyms syn where syn.category_id = tc.id and unaccent(lower(syn.term)) ~ ${patron})
				)
		), dentro as (
			select c.id, m.level, m.superior from taxonomy_categories c join coincide m on c.parent_id = m.id where c.is_active = true
			union
			select c.id, d.level, d.superior from taxonomy_categories c join dentro d on c.parent_id = d.id where c.is_active = true
		)
		select empresa_id, name, superior from (
			select distinct on (etc.empresa_id) etc.empresa_id, coalesce(tt.name, tc.code) as name, d.superior, d.level, tc.code
			from dentro d
			join taxonomy_categories tc on tc.id = d.id
			join empresa_taxonomy_category etc on etc.category_id = d.id
			left join taxonomy_category_translations tt on tt.category_id = tc.id and tt.locale = 'es'
			where tc.code not in ${sql(GENERIC_ATTRACTOR_FAMILY_CODES)}
			order by etc.empresa_id, d.level desc, tc.code
		) mejor
		order by level desc, empresa_id
	`);
	return rows.map((r) => ({ empresa_id: r.empresa_id, label: `coincide con "${phrase}" (categoría CPV: ${String(r.superior).trim()} › ${String(r.name).trim()})` }));
}

async function lexicalTaxonomyList(sql: ReturnType<typeof getSql>, phrase: string): Promise<Evidence[]> {
	const like = '%' + phrase + '%';
	const rows = await enLote<{ empresa_id: number; name: string }>(sql, 'categoria', sql`
		select distinct etc.empresa_id, coalesce(tt.name, tc.code) as name
		from empresa_taxonomy_category etc
		join taxonomy_categories tc on tc.id = etc.category_id
		left join taxonomy_category_translations tt on tt.category_id = tc.id and tt.locale = 'es'
		left join taxonomy_category_translations tt_en on tt_en.category_id = tc.id and tt_en.locale = 'en'
		left join taxonomy_category_synonyms syn on syn.category_id = tc.id
		where tc.level != 0 and tc.is_active = true
			and tc.code not in ${sql(GENERIC_ATTRACTOR_FAMILY_CODES)}
			and (
				unaccent(coalesce(tt.name, '')) ilike unaccent(${like})
				or unaccent(coalesce(tt_en.name, '')) ilike unaccent(${like})
				or unaccent(coalesce(syn.term, '')) ilike unaccent(${like})
			)
	`);
	return rows.map((r) => ({ empresa_id: r.empresa_id, label: `coincide con "${phrase}" (categoría CPV: ${r.name})` }));
}

/**
 * Fase 23A: empresas con `empresa_taxonomy_category` en alguno de los CPV DIRECTOS que
 * `resolveCanonicalQueryWithSql` ya resolvió para esta frase (L0-L3 - término exacto/alias/concepto
 * canónico/CPV aprobado). No vuelve a tocar `taxonomy_terms` - el contexto ya viene resuelto.
 */
async function canonicalCpvList(sql: ReturnType<typeof getSql>, ctx: CanonicalSearchContext): Promise<Evidence[]> {
	if (ctx.directCpvCodes.length === 0) return [];

	const rows = await enLote<{ empresa_id: number; cpv_code: string }>(sql, 'cpv', sql`
		select distinct etc.empresa_id, tc.code as cpv_code
		from empresa_taxonomy_category etc
		join taxonomy_categories tc on tc.id = etc.category_id
		where tc.code in ${sql(ctx.directCpvCodes)}
	`);
	// Una empresa puede tener MÁS de uno de los `directCpvCodes` a la vez (ej. dos códigos hermanos
	// de un mismo concepto tras el fix de Fase 24) - dedup por empresa acá, quedándose con el primer
	// cpv_code visto, para no duplicar su fila dentro de ESTA MISMA lista (el `distinct etc.empresa_id`
	// original ya lo garantizaba antes de que este fix agregara `tc.code` al select).
	const conceptLabel = ctx.canonicalConcepts[0] ? ` (concepto: ${ctx.canonicalConcepts[0]})` : '';
	const byEmpresa = new Map<number, string>();
	for (const r of rows) if (!byEmpresa.has(r.empresa_id)) byEmpresa.set(r.empresa_id, r.cpv_code);

	return Array.from(byEmpresa.entries()).map(([empresa_id, cpvCode]) => ({
		empresa_id,
		label: `coincide con "${ctx.originalQuery}" vía taxonomía CPV${conceptLabel}`,
		relationType: ctx.relationTypeByCpv[cpvCode] ?? null,
	}));
}

/**
 * Fase 23A: fallback L5 por defecto - Fase 24/Fase 2 (evidence layering) agrega un modo alternativo,
 * detrás de `mcp_canonical.related_candidates_parallel_enabled` (default OFF - preserva el
 * comportamiento actual hasta que se confirme con benchmark, ver Fase 9 punto 11 del pedido):
 *
 * - OFF (default): comportamiento SIN CAMBIOS de Fase 23A - `canonical_related` solo corre si
 *   `canonicalCpvList` no encontró NINGUNA empresa para esta frase (fallback puro).
 * - ON: `canonical_related` corre SIEMPRE que haya `relatedCpvCodes` (coexiste con evidencia directa
 *   - "ambas evidencias pueden coexistir", punto 6 del pedido de Fase 24), pero con 3 guardas nuevas
 *   contra explosión de recall (punto 9), NINGUNA hardcodeada por término:
 *     - `minimum_relation_confidence`: el match L5 que originó `relatedCpvCodes` debe tener weight
 *       >= este umbral (`ctx.matches` ya trae el weight de cada nivel, incl. L5_family_fallback).
 *     - `max_related_candidates`: tope duro de empresas que esta señal puede aportar por frase.
 *     - `generic_relation_penalty`: multiplicador adicional sobre `LIST_WEIGHTS.canonical_related`
 *       en la fusión RRF (aplicado en `computePhraseEvidence`, no acá - ahí es donde vive el peso).
 *   `max_relation_depth` (mencionado en el pedido) no es un parámetro vivo todavía: la única
 *   expansión relacionada implementada es UN salto de `taxonomy_categories.parent_id` (Family
 *   inmediata, ver `canonical-expansion.ts`) - la profundidad está acotada por la propia SQL, no por
 *   un contador en runtime. Agregar un setting que nada en el código respeta sería más engañoso que
 *   útil - queda documentado acá para cuando exista expansión multi-salto real (L4, deliberadamente
 *   sin implementar, ver docblock de `canonical-expansion.ts`).
 *
 * Tag distinto (`canonical_related_candidate` en `MATCH_TYPE_BY_LIST`) para que la respuesta final
 * pueda distinguir DIRECT_MATCH de RELATED_CANDIDATE - nunca se presenta con la misma certeza, y
 * `classifyEvidence` (Fase 24) nunca la asciende a LITERAL_MATCH solo por sobrevivir al ranking.
 */
async function canonicalRelatedList(
	sql: ReturnType<typeof getSql>,
	ctx: CanonicalSearchContext,
	directHits: number,
	settings: Record<string, string>
): Promise<Evidence[]> {
	const parallelEnabled = flagEnabled(settings, 'mcp_canonical.related_candidates_parallel_enabled', false);
	if (!parallelEnabled && directHits > 0) return [];
	if (ctx.relatedCpvCodes.length === 0) return [];

	if (parallelEnabled) {
		const minRelationConfidence = weightOf(settings, 'mcp_canonical.minimum_relation_confidence', 0.3);
		if (ctx.relatedWeight < minRelationConfidence) return [];
	}

	const rows = await enLote<{ empresa_id: number; cpv_code: string }>(sql, 'cpv', sql`
		select distinct etc.empresa_id, tc.code as cpv_code
		from empresa_taxonomy_category etc
		join taxonomy_categories tc on tc.id = etc.category_id
		where tc.code in ${sql(ctx.relatedCpvCodes)}
	`);
	const conceptLabel = ctx.canonicalConcepts[0] ? ` (familia relacionada con: ${ctx.canonicalConcepts[0]})` : '';
	const byEmpresa = new Map<number, string>();
	for (const r of rows) if (!byEmpresa.has(r.empresa_id)) byEmpresa.set(r.empresa_id, r.cpv_code);

	const maxRelatedCandidates = parallelEnabled ? weightOf(settings, 'mcp_canonical.max_related_candidates', 5) : Infinity;
	const entries = Array.from(byEmpresa.entries()).slice(0, maxRelatedCandidates);

	return entries.map(([empresa_id, cpvCode]) => ({
		empresa_id,
		label: `candidato relacionado con "${ctx.originalQuery}"${conceptLabel} - no es coincidencia directa`,
		// Casi siempre null: un código de familia (fallback L5) rara vez coincide con el `cpv_code`
		// propio de algún término visto en esta consulta - se deja explícito en vez de forzar un valor.
		relationType: ctx.relationTypeByCpv[cpvCode] ?? null,
	}));
}

async function fullTextList(sql: ReturnType<typeof getSql>, phrase: string): Promise<Evidence[]> {
	const rows = await enLote<{ empresa_id: number }>(sql, 'texto', sql`
		select esd.empresa_id
		from empresa_search_documents esd, websearch_to_tsquery('spanish', unaccent(${phrase})) q
		where esd.search_vector @@ q
		order by ts_rank_cd(esd.search_vector, q, 1) desc
		limit ${FULLTEXT_LIMIT}
	`);
	return rows.map((r) => ({ empresa_id: r.empresa_id, label: `coincide en texto con "${phrase}"` }));
}

/** Patrón compartido por las 3 listas vectoriales: mejor score POR EMPRESA primero (subconsulta), recién ahí orden+limit globales - un `LIMIT` aplicado antes de reordenar por score devuelve filas casi arbitrarias (bug real encontrado calibrando esta fase). */
async function vectorServiceList(sql: ReturnType<typeof getSql>, vector: string, phrase: string): Promise<Evidence[]> {
	const rows = await enLote<{ empresa_id: number; name: string; score: number }>(sql, 'vector', sql`
		select empresa_id, score, name from (
			select distinct on (ess.empresa_id) ess.empresa_id, sv.name, (se.embedding <=> ${vector}::vector) as score
			from service_embeddings se
			join services sv on sv.id = se.service_id
			join empresa_sector_service ess on ess.service_id = sv.id
			where upper(sv.name) not in ('X', 'OTROS') and (se.embedding <=> ${vector}::vector) < ${SERVICE_THRESHOLD}
			order by ess.empresa_id, score asc
		) best
		order by score asc
		limit ${SERVICE_VECTOR_LIMIT}
	`);
	return rows.map((r) => ({ empresa_id: r.empresa_id, label: `similar a "${phrase}" (servicio: ${r.name})`, distance: Number(r.score) }));
}

async function vectorTaxonomyList(sql: ReturnType<typeof getSql>, vector: string, phrase: string): Promise<Evidence[]> {
	const rows = await enLote<{ empresa_id: number; name: string; score: number }>(sql, 'vector', sql`
		select empresa_id, score, name from (
			select distinct on (etc.empresa_id) etc.empresa_id, coalesce(tt.name, tc.code) as name, (tce.embedding <=> ${vector}::vector) as score
			from taxonomy_category_embeddings tce
			join taxonomy_categories tc on tc.id = tce.category_id
			left join taxonomy_category_translations tt on tt.category_id = tc.id and tt.locale = 'es'
			join empresa_taxonomy_category etc on etc.category_id = tc.id
			where tc.code not in ${sql(GENERIC_ATTRACTOR_FAMILY_CODES)} and (tce.embedding <=> ${vector}::vector) < ${TAXONOMY_THRESHOLD}
			order by etc.empresa_id, score asc
		) best
		order by score asc
		limit ${TAXONOMY_VECTOR_LIMIT}
	`);
	return rows.map((r) => ({ empresa_id: r.empresa_id, label: `similar a "${phrase}" (categoría CPV: ${r.name})`, distance: Number(r.score) }));
}

async function vectorExperienciaList(sql: ReturnType<typeof getSql>, vector: string, phrase: string): Promise<Evidence[]> {
	const rows = await enLote<{ empresa_id: number; descripcion: string; id: number; score: number }>(sql, 'vector exp', sql`
		select empresa_id, score, descripcion, id from (
			select distinct on (ee.empresa_id) ee.empresa_id, ee.descripcion, ee.id, (eee.embedding <=> ${vector}::vector) as score
			from empresa_experiencia_embeddings eee
			join empresa_experiencias ee on ee.id = eee.experiencia_id
			where (eee.embedding <=> ${vector}::vector) < ${EXPERIENCIA_THRESHOLD}
			order by ee.empresa_id, score asc
		) best
		order by score asc
		limit ${EXPERIENCIA_VECTOR_LIMIT}
	`);
	return rows.map((r) => ({
		empresa_id: r.empresa_id,
		label: `similar a "${phrase}" (experiencia: ${truncate(r.descripcion)})`,
		distance: Number(r.score),
		experienciaId: Number(r.id),
		fragmento: snippet(r.descripcion, null),
	}));
}

/**
 * TASK-0029: de las empresas que encontró `fullTextList`, cuáles coinciden también SIN el texto de sus
 * experiencias. El documento de `empresa_search_documents` mezcla catálogo y experiencias (64 % del texto,
 * TASK-0028 §2); se quita cada experiencia del documento (la más larga primero, igual que `esd_noexp` de la
 * auditoría) y se vuelve a probar la misma consulta de texto. Una sola consulta, solo sobre esas empresas: no
 * regenera ni escribe nada. Las que no coinciden sin experiencias son evidencia de experiencia, no de capacidad.
 */
async function fulltextCatalogIds(sql: ReturnType<typeof getSql>, phrase: string, ids: number[]): Promise<Set<number>> {
	if (ids.length === 0) return new Set();
	const rows = await enLote<{ empresa_id: number }>(sql, 'catalogo', sql`
		with recursive exps as (
			select ee.empresa_id, ee.descripcion,
				row_number() over (partition by ee.empresa_id order by length(ee.descripcion) desc, ee.id) as rn
			from empresa_experiencias ee
			where ee.empresa_id in ${sql(ids)} and coalesce(ee.descripcion, '') <> ''
		),
		strip(empresa_id, doc, rn) as (
			select esd.empresa_id, esd.document, 0 from empresa_search_documents esd where esd.empresa_id in ${sql(ids)}
			union all
			select s.empresa_id, replace(s.doc, e.descripcion, ' '), s.rn + 1
			from strip s join exps e on e.empresa_id = s.empresa_id and e.rn = s.rn + 1
		),
		final as (select distinct on (empresa_id) empresa_id, doc from strip order by empresa_id, rn desc)
		select f.empresa_id
		from final f, websearch_to_tsquery('spanish', unaccent(${phrase})) q
		where to_tsvector('spanish', unaccent(f.doc)) @@ q
	`);
	return new Set(rows.map((r) => Number(r.empresa_id)));
}

function truncate(text: string, max = 100): string {
	return text.length > max ? text.slice(0, max).trimEnd() + '…' : text;
}

/**
 * TASK-0029: fragmento de una experiencia en una sola línea y, si la frase aparece (sin distinguir tildes ni
 * mayúsculas), centrado en ella, para que el usuario vea por qué coincidió.
 */
export function snippet(text: string, phrase: string | null, max = 220): string {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
	if (!phrase || flat.length <= max) return truncate(flat, max);
	const foldChar = (ch: string) => {
		const f = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
		return f.length === 1 ? f : ch.toLowerCase().slice(0, 1) || ' ';
	};
	const folded = Array.from(flat, foldChar).join('');
	const needle = Array.from(phrase.replace(/\s+/g, ' ').trim(), foldChar).join('');
	const at = needle ? folded.indexOf(needle) : -1;
	if (at < 0 || Array.from(flat).length !== flat.length) return truncate(flat, max);
	const start = Math.max(0, at - 70);
	const end = Math.min(flat.length, start + max);
	return (start > 0 ? '…' : '') + flat.slice(start, end).trim() + (end < flat.length ? '…' : '');
}

/**
 * Resuelve TODA la evidencia (estructurada + léxica + full-text + vectorial) para UNA frase y la
 * fusiona por RRF ponderado. Para `multi_concept` (varias frases independientes de
 * `resolve_search_intent`), el llamador corre esta función una vez por frase y suma los mapas de
 * score resultantes - RRF es composicional, cada frase adicional es simplemente más evidencia.
 */
export type PhraseEvidenceDetail = {
	namedLists: Record<EvidenceList, Evidence[]>;
	canonicalCtx: CanonicalSearchContext;
	result: Map<number, FusedEvidence>;
	/** Fase 23B: contribución RRF que CADA señal aportó a CADA empresa - ya se calculaba al vuelo
	 * dentro del loop de fusión de abajo, solo faltaba guardarla desagregada en vez de colapsarla
	 * directo al score final. Usado por `/debug-search` para el desglose por empresa (nunca por el
	 * flujo normal de `search_empresas`). */
	perEmpresaContributions: Map<number, Partial<Record<EvidenceList, number>>>;
	/** Fase 23B: `performance.now()` antes/después de cada señal - medir no cambia el orden de
	 * ejecución (siguen corriendo en el mismo `Promise.all`), solo se envuelve cada promesa. */
	timingsMs: Record<string, number>;
	/** TASK-0013 paso 2: si el texto libre dejó de sumar empresas nuevas para esta frase (ver `applyTextOnlyGate`). */
	textOnlyGate: TextOnlyGate;
	/** TASK-0013 paso 3: empresas de una sola vía «similar a» quitadas para esta frase (ver `applySingleSimilarGate`). */
	singleSimilarGate: SingleSimilarGate;
	/** TASK-0029: solo con `grupos`. Evidencia de capacidades y de experiencias, fusionadas por separado. */
	groups?: { capacidad: GroupEvidence; experiencia: GroupEvidence };
};

/** Fase 23B: envuelve una promesa de señal para medir su duración sin alterar cuándo se resuelve ni su valor - el `Promise.all` de abajo sigue esperando exactamente las mismas promesas, en paralelo, en el mismo orden. */
function timed<T>(timingsMs: Record<string, number>, label: string, promise: Promise<T>): Promise<T> {
	const start = performance.now();
	return promise.then((value) => {
		timingsMs[label] = Math.round((performance.now() - start) * 100) / 100;
		return value;
	});
}

export async function computePhraseEvidence(
	sql: ReturnType<typeof getSql>,
	env: Env,
	phrase: string,
	opts: PhraseOptions = {}
): Promise<PhraseEvidenceDetail> {
	const timingsMs: Record<string, number> = {};
	// TASK-0041: una fuente apagada en el configurador no se consulta (ni suma tiempo). Sin perfil, todas encendidas.
	const on = (f: EvidenceList) => !opts.config?.apagadas.has(f as Fuente);
	const none = (): Promise<Evidence[]> => Promise.resolve([]);
	const anyVector = on('service') || on('taxonomy') || on('experiencia');
	// TASK-0048: el vector se pide primero y solo lo esperan las listas por significado; el resto de la búsqueda no depende de él.
	const embeber = opts.embeber ?? embebedor(env);
	const vectorP = anyVector ? embeber(phrase) : Promise.resolve(null);
	// TASK-0029: con variantes de escritura, un embedding por variante (solo en el modo de dos grupos).
	const variantes = anyVector && opts.grupos ? (opts.variantes ?? []) : [];
	const pairsP = Promise.all([phrase, ...variantes].map(async (t, i) => [i ? await embeber(t) : await vectorP, t] as const)).then((ps) => ps.filter((p): p is [string, string] => !!p[0]));
	const vectorList = async (
		label: string,
		fn: (sql: ReturnType<typeof getSql>, vector: string, phrase: string) => Promise<Evidence[]>,
		limit: number
	): Promise<Evidence[]> => {
		const pairs = await pairsP;
		if (pairs.length === 0) return [];
		if (pairs.length === 1) return timed(timingsMs, label, fn(sql, pairs[0][0], pairs[0][1]));
		return timed(timingsMs, label, Promise.all(pairs.map(([vec, p]) => fn(sql, vec, p))).then((ls) => interleave(ls, limit)));
	};

	const legacyRows = on('structured') || on('sector_focus') ? legacySectorServiceRows(sql, '%' + phrase + '%') : Promise.resolve([] as LegacyRow[]);
	const ramasP = opts.ramas && opts.grupos && on('lexical_taxonomy') ? timed(timingsMs, 'ramas', branchTaxonomyList(sql, phrase)) : none();
	// TASK-0048: cada cadena de consultas dependientes avanza por su lado, sin esperar a las demás listas ni al vector.
	const canonicalCtxP = timed(timingsMs, 'canonical_resolver', resolveCanonicalQueryWithSql(sql, phrase));
	const settingsP = canonicalCtxP.then(() => loadSettings(sql));
	const canonicalDirectP = canonicalCtxP.then((ctx) => {
		// TASK-0041: el vocabulario de prueba suma categorías CPV a la frase, como una relación aprobada de la taxonomía.
		const extraCpv = categoriasDe(opts.config, phrase).filter((c) => !ctx.directCpvCodes.includes(c));
		const ctxCpv = extraCpv.length ? { ...ctx, directCpvCodes: [...ctx.directCpvCodes, ...extraCpv] } : ctx;
		return on('canonical_cpv') ? timed(timingsMs, 'canonical_cpv', canonicalCpvList(sql, ctxCpv)) : [];
	});
	const fulltextP = on('fulltext') ? timed(timingsMs, 'fulltext', fullTextList(sql, phrase)) : none();
	const catalogFtP = opts.grupos
		? fulltextP.then((rows) => timed(timingsMs, 'fulltext_origen', fulltextCatalogIds(sql, phrase, Array.from(new Set(rows.map((r) => Number(r.empresa_id)))))))
		: Promise.resolve(new Set<number>());
	const [ramas, structured, lexExp, lexTax, fulltext, service, taxonomy, experiencia, canonicalCtx, settings, canonicalDirect, canonicalRelated, catalogFt] = await Promise.all([
		ramasP,
		on('structured') ? timed(timingsMs, 'structured', structuredList(sql, phrase, legacyRows)) : none(),
		on('lexical_experiencia') ? timed(timingsMs, 'lexical_experiencia', lexicalExperienciaList(sql, phrase, !!opts.grupos)) : none(),
		on('lexical_taxonomy') ? timed(timingsMs, 'lexical_taxonomy', lexicalTaxonomyList(sql, phrase)) : none(),
		fulltextP,
		on('service') ? vectorList('service', vectorServiceList, SERVICE_VECTOR_LIMIT) : none(),
		on('taxonomy') ? vectorList('taxonomy', vectorTaxonomyList, TAXONOMY_VECTOR_LIMIT) : none(),
		on('experiencia') ? vectorList('experiencia', vectorExperienciaList, EXPERIENCIA_VECTOR_LIMIT) : none(),
		canonicalCtxP,
		settingsP,
		canonicalDirectP,
		on('canonical_related')
			? Promise.all([canonicalCtxP, canonicalDirectP, settingsP]).then(([ctx, direct, st]) => timed(timingsMs, 'canonical_related', canonicalRelatedList(sql, ctx, direct.length, st)))
			: none(),
		catalogFtP,
	]);

	// Fase 23A: canonicalRelated depende del RESULTADO de canonicalDirect (¿hubo 0 empresas directas?
	// - decisión explícita, no una starvation accidental como la de Fase MCP-4.6) - por eso va
	// encadenada DESPUÉS de esa consulta. Nunca agrega una consulta si `resolveCanonicalQuery`
	// no encontró ningún concepto para esta frase (`canonicalCpvList`/`canonicalRelatedList` retornan
	// [] sin tocar la base cuando `directCpvCodes`/`relatedCpvCodes` vienen vacíos).
	// Fase 24, Fase 2: `loadSettings` es un cache de módulo (canonical-expansion.ts) - ya se llamó
	// dentro de `resolveCanonicalQueryWithSql` más arriba, así que esto es un cache hit, no una query
	// nueva. Necesario acá para leer `generic_relation_penalty` (aplicado más abajo, en la fusión RRF)
	// y para pasarle a `canonicalRelatedList` el resto de los settings de evidence layering.

	// Fase MCP-5.4 (heredado): "represas" volvía a colisionar con "REPRESENTACIONES..." la primera
	// vez que se probó esto hoy - el tipeo de nombre corría SIEMPRE, sin las salvaguardas que esa
	// fase ya había probado necesarias. Mismo fix de fondo: tipeo de nombre es el ÚLTIMO recurso,
	// solo se considera si NINGÚN otro nivel encontró ya una coincidencia de concepto real - evidencia
	// objetiva calculada acá mismo, no depende de ningún clasificador externo.
	// Umbral mínimo (2026-12-07): sin NINGUNA coincidencia fuerte (catálogo, texto, literal o canónica), la frase
	// solo tiene parecido de significado, y ahí los umbrales de siempre dejan pasar ruido («costura de telas» →
	// pinturas, tornillería). Solo en ese caso se exige una distancia mucho menor (`SOLO_SEMANTIC_MAX_DISTANCE`).
	const strongCount =
		structured.length + lexExp.length + lexTax.length + fulltext.length + canonicalDirect.length + canonicalRelated.length;
	// Excepción: si una palabra importante de la frase, sola, sí coincide en texto con el directorio («transporte de
	// gandolas» → «gandolas»), la frase es del sector y se mantienen los umbrales de siempre. Solo corre en el caso
	// raro sin coincidencias fuertes (una consulta de texto por palabra, como máximo 4).
	// TASK-0048: el tipeo de nombre se pide a la vez (también solo corre sin coincidencias fuertes) y se usa si nada más queda.
	const [wordAnchored, nameTypoRows] =
		strongCount === 0
			? await Promise.all([timed(timingsMs, 'word_anchor', anyWordMatchesDirectory(sql, phrase)), on('name_typo') ? timed(timingsMs, 'name_typo', nameTypoList(sql, phrase)) : none()])
			: [false, [] as Evidence[]];
	const semanticOnly = applySemanticOnlyGate(wordAnchored ? 1 : strongCount, { service, taxonomy, experiencia });
	const [serviceKept, taxonomyKept, experienciaKept] = [semanticOnly.lists.service, semanticOnly.lists.taxonomy, semanticOnly.lists.experiencia];

	const hasConceptMatch =
		strongCount > 0 || serviceKept.length > 0 || taxonomyKept.length > 0 || experienciaKept.length > 0;
	const nameTypo = hasConceptMatch ? [] : nameTypoRows;

	const namedLists: Record<EvidenceList, Evidence[]> = {
		structured,
		name_typo: nameTypo,
		lexical_experiencia: lexExp,
		lexical_taxonomy: lexTax,
		fulltext,
		service: serviceKept,
		taxonomy: taxonomyKept,
		experiencia: experienciaKept,
		canonical_cpv: canonicalDirect,
		canonical_related: canonicalRelated,
		sector_focus: on('sector_focus') ? sectorFocusList(await legacyRows, phrase) : [],
	};

	// Fase 24, Fase 2 (evidence layering, punto 9 del pedido): multiplicador GENERAL adicional sobre
	// el peso de `canonical_related` en la fusión RRF - independiente de `level5_fallback_penalty`
	// (que ya descuenta el weight de CADA match L5 dentro de `canonical-expansion.ts`). Da un segundo
	// dial: cuánto confiar en la SEÑAL completa de relacionados frente a las demás señales, sin tocar
	// el peso de otras listas. Default 1.0 - sin penalización adicional, preserva el comportamiento
	// actual mientras `related_candidates_parallel_enabled` esté OFF (canonical_related casi siempre
	// vacío en ese modo, así que el multiplicador no tiene nada que multiplicar).
	const genericRelationPenalty = weightOf(settings, 'mcp_canonical.generic_relation_penalty', 1.0);

	if (opts.grupos) {
		// TASK-0029: dos fusiones separadas. Capacidades: las listas de catálogo y el texto del perfil que coincide
		// sin experiencias; las compuertas se aplican solo sobre ellas (como la variante A de la auditoría).
		// Experiencias: listas literal y por significado, más el texto del perfil que solo coincide por
		// experiencias; sin compuertas, porque se muestran en su propio grupo y no compiten con el catálogo.
		// Compuerta «similar a» única sobre TODAS las listas, igual que el camino de siempre: si la frase tiene
		// evidencia más fuerte (aunque sea en experiencias), las empresas de una sola vía «similar a» no entran.
		// Medido: aplicada solo al catálogo, dejaba pasar «servicio parecido» de una sola vía cuando la evidencia
		// fuerte estaba en experiencias (ruido en el top 5 de 27 a 30 en las consultas etiquetadas).
		const singleSimilarGate = applySingleSimilarGate(namedLists);
		const empty = Object.fromEntries(Object.keys(namedLists).map((k) => [k, [] as Evidence[]])) as unknown as Record<EvidenceList, Evidence[]>;
		const capLists: Record<EvidenceList, Evidence[]> = {
			...namedLists,
			lexical_experiencia: [],
			experiencia: [],
			fulltext: namedLists.fulltext.filter((r) => catalogFt.has(Number(r.empresa_id))),
		};
		const expLists: Record<EvidenceList, Evidence[]> = {
			...empty,
			lexical_experiencia: namedLists.lexical_experiencia,
			experiencia: namedLists.experiencia,
			fulltext: namedLists.fulltext.filter((r) => !catalogFt.has(Number(r.empresa_id))),
		};
		const textOnlyGate = applyTextOnlyGate(capLists);
		// TASK-0047: se suman al final y después de las compuertas, así solo agregan empresas: no mueven las que ya
		// coinciden por el nombre de su categoría ni activan una compuerta que saque a otras.
		const conCategoria = new Set(capLists.lexical_taxonomy.map((r) => String(r.empresa_id)));
		capLists.lexical_taxonomy = [...capLists.lexical_taxonomy, ...ramas.filter((r) => !conCategoria.has(String(r.empresa_id)))];
		const capacidad = { namedLists: capLists, ...fuseNamedLists(capLists, genericRelationPenalty, opts.config?.pesos) };
		const experienciaGroup = { namedLists: expLists, ...fuseNamedLists(expLists, genericRelationPenalty, opts.config?.pesos) };
		return {
			namedLists: capLists,
			canonicalCtx,
			result: capacidad.result,
			perEmpresaContributions: capacidad.perEmpresaContributions,
			timingsMs,
			textOnlyGate,
			singleSimilarGate,
			groups: { capacidad, experiencia: experienciaGroup },
		};
	}

	const textOnlyGate = applyTextOnlyGate(namedLists);
	const singleSimilarGate = applySingleSimilarGate(namedLists);
	const { result, perEmpresaContributions } = fuseNamedLists(namedLists, genericRelationPenalty, opts.config?.pesos);

	return { namedLists, canonicalCtx, result, perEmpresaContributions, timingsMs, textOnlyGate, singleSimilarGate };
}

/**
 * Umbral mínimo (2026-12-07), calibrado con 70 preguntas reales del CIRA de producción y 25 ajenas al sector
 * (zapatos, floristería, celulares, viajes…) contra el Worker con la base real:
 *  - las 25 ajenas no tienen ninguna coincidencia fuerte; su menor distancia fue servicio ≥ 0.518, categoría
 *    ≥ 0.385 y experiencia ≥ 0.467;
 *  - las del sector sin coincidencia fuerte que se conservan: «refinery» (categoría 0.25), «manejo de aguas
 *    residuales» (0.29), «tratamiento de aguas… en el lago» (experiencia 0.37), «arbolitos para pozos» (0.44),
 *    «mechas de perforación» (0.43), «fluidos de perforación» (servicio 0.37).
 *  - se pierden («transporte de gandolas» categoría 0.47, «grafox» 0.49, «balacines» 0.50): no se pueden separar
 *    del ruido por distancia; «gandolas» y «balancines» solos sí tienen coincidencias fuertes.
 * Con alguna coincidencia fuerte en la frase no cambia nada (las compuertas de siempre siguen aplicando).
 */
export const SOLO_SEMANTIC_MAX_DISTANCE = { service: 0.5, taxonomy: 0.38, experiencia: 0.45 } as const;

/** Palabras demasiado genéricas para anclar una frase al sector por sí solas. */
const ANCHOR_STOPWORDS = new Set([
	'empresa', 'empresas', 'venta', 'ventas', 'servicio', 'servicios', 'alquiler', 'fabricantes', 'fabricacion', 'fabricación',
	'mantenimiento', 'reparacion', 'reparación', 'necesito', 'busco', 'quiero', 'tienda', 'clases', 'escuela', 'agencia',
	'venezuela', 'caracas', 'maracaibo', 'proveedores', 'proveedor', 'consultorio', 'hogar', 'usados', 'personal',
]);

async function anyWordMatchesDirectory(sql: ReturnType<typeof getSql>, phrase: string): Promise<boolean> {
	const words = Array.from(
		new Set(
			phrase
				.toLowerCase()
				.split(/[^\p{L}\p{N}]+/u)
				.filter((w) => w.length >= 5 && !ANCHOR_STOPWORDS.has(w))
		)
	);
	if (words.length < 2) return false; // una sola palabra ya se buscó tal cual
	return (await Promise.all(words.slice(0, 4).map((word) => fullTextList(sql, word)))).some((rows) => rows.length > 0);
}

export type SemanticOnlyGate = {
	applied: boolean;
	removed: number;
	lists: { service: Evidence[]; taxonomy: Evidence[]; experiencia: Evidence[] };
};

export function applySemanticOnlyGate(
	strongCount: number,
	lists: { service: Evidence[]; taxonomy: Evidence[]; experiencia: Evidence[] }
): SemanticOnlyGate {
	if (strongCount > 0) return { applied: false, removed: 0, lists };
	const keep = (rows: Evidence[], max: number) => rows.filter((r) => typeof r.distance === 'number' && r.distance < max);
	const kept = {
		service: keep(lists.service, SOLO_SEMANTIC_MAX_DISTANCE.service),
		taxonomy: keep(lists.taxonomy, SOLO_SEMANTIC_MAX_DISTANCE.taxonomy),
		experiencia: keep(lists.experiencia, SOLO_SEMANTIC_MAX_DISTANCE.experiencia),
	};
	const before = lists.service.length + lists.taxonomy.length + lists.experiencia.length;
	const after = kept.service.length + kept.taxonomy.length + kept.experiencia.length;

	return { applied: true, removed: before - after, lists: kept };
}

/** Fusión RRF ponderada de las listas de UNA frase (el bucle de siempre, extraído para poder fusionar los dos grupos de TASK-0029). */
function fuseNamedLists(
	namedLists: Record<EvidenceList, Evidence[]>,
	genericRelationPenalty: number,
	/** TASK-0041: pesos del perfil de prueba (reemplazan a LIST_WEIGHTS en las fuentes que traen). */
	pesos?: Partial<Record<Fuente, number>>
): { result: Map<number, FusedEvidence>; perEmpresaContributions: Map<number, Partial<Record<EvidenceList, number>>> } {
	const result = new Map<number, FusedEvidence>();
	const perEmpresaContributions = new Map<number, Partial<Record<EvidenceList, number>>>();

	for (const [listName, rows] of Object.entries(namedLists) as [EvidenceList, Evidence[]][]) {
		const base = pesos?.[listName as Fuente] ?? LIST_WEIGHTS[listName];
		const weight = listName === 'canonical_related' ? base * genericRelationPenalty : base;
		const seen = new Set<number>();
		let rank = 0;
		for (const row of rows) {
			if (seen.has(row.empresa_id)) continue;
			seen.add(row.empresa_id);
			rank++;
			const contribution = weight / (RRF_K + rank);

			// Fase 23B: guardar la contribución de ESTA señal para ESTA empresa, desagregada - el
			// score final sigue siendo la suma (sin cambios de comportamiento), esto es puramente
			// para poder mostrar el desglose en /debug-search.
			const contributions = perEmpresaContributions.get(row.empresa_id) ?? {};
			contributions[listName] = Math.round(contribution * 10000) / 10000;
			perEmpresaContributions.set(row.empresa_id, contributions);

			const existing = result.get(row.empresa_id);
			const tier = LIST_TIER[listName];
			if (!existing) {
				result.set(row.empresa_id, { score: contribution, matchType: MATCH_TYPE_BY_LIST[listName], matchedVia: row.label, tier, viaWeight: weight });
			} else {
				// La etiqueta explicativa es la de la fuente de MEJOR nivel (lo declarado antes que la
				// experiencia o el texto) y, a igual nivel, la de mayor peso - RRF suma el score de TODAS
				// las listas, pero mostrar todas las razones a la vez satura `matched_via`.
				// TASK-0013 (2026-11-09): antes elegía solo por peso y, en empate, la primera lista
				// recorrida; con «balancin», Lukiven mostraba la experiencia aunque también coincidía
				// por su categoría CPV (mismo peso 2.5).
				const replace = betterVia(tier, weight, existing);
				result.set(row.empresa_id, {
					score: existing.score + contribution,
					matchType: replace ? MATCH_TYPE_BY_LIST[listName] : existing.matchType,
					matchedVia: replace ? row.label : existing.matchedVia,
					tier: Math.min(existing.tier, tier) as EvidenceTier,
					viaWeight: replace ? weight : existing.viaWeight,
				});
			}
		}
	}

	return { result, perEmpresaContributions };
}

/**
 * TASK-0013 paso 2: listas que solo encuentran la palabra en texto libre (perfil completo,
 * experiencias). El full-text en español reduce a la misma raíz palabras distintas ("operadores",
 * "operaciones", "operativo" -> "oper"), y las experiencias mencionan de todo ("Sala de Operadores"
 * de una empresa de telecomunicaciones). Útiles cuando no hay otra evidencia (ej. "transporte de
 * gandolas", que solo aparece en experiencias), ruido cuando la frase ya tiene coincidencias en el
 * catálogo.
 */
export const TEXT_ONLY_LISTS: ReadonlySet<EvidenceList> = new Set(['fulltext', 'lexical_experiencia', 'experiencia']);

/**
 * Listas de catálogo con coincidencia DIRECTA: nombre, sector, servicio, certificación, sostenibilidad y el nombre
 * literal de una categoría CPV. `canonical_cpv` no cuenta: es capacidad inferida (CPV_CAPABILITY en
 * `classifyEvidence`), y con ella activando la compuerta «gandolas» perdía a la única empresa que la menciona
 * literalmente en su experiencia (regresión congelada, 2026-11-07).
 */
export const CATALOG_LISTS: ReadonlySet<EvidenceList> = new Set(['structured', 'lexical_taxonomy']);

/** Cuántas empresas con coincidencia de catálogo hacen falta para que el texto libre deje de sumar empresas nuevas. */
export const TEXT_ONLY_GATE_MIN = 3;

export type TextOnlyGate = { active: boolean; catalogCompanies: number; removed: Partial<Record<EvidenceList, number>> };

/**
 * Si la frase tiene al menos TEXT_ONLY_GATE_MIN empresas con coincidencia de catálogo, las listas de
 * texto libre solo conservan empresas que alguna otra lista ya respalda: siguen sumando puntaje a
 * esas, pero no agregan empresas nuevas. Modifica `namedLists` en el lugar, antes de la fusión, así
 * el ranking, el corte de 20/150, el conteo de evidencia directa y la explicación ven lo mismo.
 */
export function applyTextOnlyGate(namedLists: Record<EvidenceList, Evidence[]>): TextOnlyGate {
	const catalog = new Set<string>();
	for (const list of CATALOG_LISTS) for (const r of namedLists[list]) catalog.add(String(r.empresa_id));
	const gate: TextOnlyGate = { active: catalog.size >= TEXT_ONLY_GATE_MIN, catalogCompanies: catalog.size, removed: {} };
	if (!gate.active) return gate;

	const backed = new Set<string>();
	for (const [list, rows] of Object.entries(namedLists) as [EvidenceList, Evidence[]][]) {
		if (TEXT_ONLY_LISTS.has(list)) continue;
		for (const r of rows) backed.add(String(r.empresa_id));
	}
	for (const list of TEXT_ONLY_LISTS) {
		const before = namedLists[list].length;
		namedLists[list] = namedLists[list].filter((r) => backed.has(String(r.empresa_id)));
		if (namedLists[list].length !== before) gate.removed[list] = before - namedLists[list].length;
	}
	return gate;
}

/**
 * TASK-0013 paso 3: listas «similar a» (parecido de significado por embeddings): servicio, categoría CPV y
 * experiencia parecidos. `canonical_related` no entra: es una relación de familia CPV curada, con su propia etiqueta.
 */
export const SIMILAR_LISTS: ReadonlySet<EvidenceList> = new Set(['service', 'taxonomy', 'experiencia']);

export type SingleSimilarGate = { active: boolean; strongCompanies: number; removedCompanies: number };

/**
 * TASK-0013 paso 3: una empresa que solo aparece en UNA lista «similar a» (sin coincidencia literal, de catálogo ni
 * otra vía) es la principal fuente de ruido señalada por el cliente (lote 001). Si la frase tiene al menos una
 * empresa con respaldo más fuerte (otra lista, o «similar a» por dos o más vías), esas empresas de una sola vía se
 * quitan. Si no hay ninguna más fuerte (ej. «camión chupón», solo en una experiencia), no se toca nada.
 * Medido sobre las consultas juzgadas por el cliente: ruido top 5 44->31, top 10 49->34, sin perder relevantes.
 */
export function applySingleSimilarGate(namedLists: Record<EvidenceList, Evidence[]>): SingleSimilarGate {
	const listsByCompany = new Map<string, Set<EvidenceList>>();
	for (const [list, rows] of Object.entries(namedLists) as [EvidenceList, Evidence[]][]) {
		for (const r of rows) {
			const id = String(r.empresa_id);
			const set = listsByCompany.get(id) ?? new Set<EvidenceList>();
			set.add(list);
			listsByCompany.set(id, set);
		}
	}
	const weak = new Set<string>();
	for (const [id, lists] of listsByCompany) {
		if (lists.size === 1 && SIMILAR_LISTS.has([...lists][0])) weak.add(id);
	}
	const strongCompanies = listsByCompany.size - weak.size;
	const gate: SingleSimilarGate = { active: strongCompanies >= 1 && weak.size > 0, strongCompanies, removedCompanies: 0 };
	if (!gate.active) return gate;
	for (const list of SIMILAR_LISTS) namedLists[list] = namedLists[list].filter((r) => !weak.has(String(r.empresa_id)));
	gate.removedCompanies = weak.size;
	return gate;
}

/**
 * Resuelve TODA la evidencia (estructurada + léxica + full-text + vectorial + canónica, Fase 23A)
 * para UNA frase y la fusiona por RRF ponderado. Para `multi_concept` (varias frases independientes
 * de `resolve_search_intent`), el llamador corre esta función una vez por frase y suma los mapas de
 * score resultantes - RRF es composicional, cada frase adicional es simplemente más evidencia.
 */
export async function resolvePhraseEvidence(
	sql: ReturnType<typeof getSql>,
	env: Env,
	phrase: string
): Promise<Map<number, FusedEvidence>> {
	return (await computePhraseEvidence(sql, env, phrase)).result;
}

/**
 * Fase 23A: diagnóstico opcional (punto 16 del pedido) - mismo pipeline exacto que
 * `resolvePhraseEvidence`, pero devuelve el desglose completo por señal en vez de solo el mapa
 * fusionado. NO se expone como tool MCP de cara a CIRA - `search_empresas` lo activa solo con
 * `debug: true` (ver `empresa-tools.ts`), para uso manual de administración/benchmark.
 * `candidate_count_by_source` es OBLIGATORIO revisar contra el benchmark completo antes de
 * desplegar - es la única forma de detectar si el mismo CPV llega duplicado por `canonical_cpv` Y
 * por `lexical_taxonomy`/`taxonomy` (riesgo aceptado y documentado, ver docblock de este archivo).
 */
export async function debugCanonicalSearch(sql: ReturnType<typeof getSql>, env: Env, phrase: string) {
	const { namedLists, canonicalCtx, result, timingsMs } = await computePhraseEvidence(sql, env, phrase);

	const candidateCountBySource = Object.fromEntries(
		(Object.entries(namedLists) as [EvidenceList, Evidence[]][]).map(([list, rows]) => [list, new Set(rows.map((r) => r.empresa_id)).size])
	);
	const candidatesRawTotal = (Object.values(namedLists) as Evidence[][]).reduce((sum, rows) => sum + rows.length, 0);

	const fallbackLevelUsed: 'none' | 'L0_L3_direct' | 'L5_family_fallback' =
		namedLists.canonical_cpv.length > 0 ? 'L0_L3_direct' : namedLists.canonical_related.length > 0 ? 'L5_family_fallback' : 'none';

	return {
		original_query: canonicalCtx.originalQuery,
		normalized_query: canonicalCtx.normalizedTerm,
		detected_intent: canonicalCtx.detectedIntent,
		regional_terms: canonicalCtx.regionalTerms,
		canonical_concepts: canonicalCtx.canonicalConcepts,
		expanded_terms: canonicalCtx.matches.map((m) => m.term),
		cpv_relations: canonicalCtx.matches.map((m) => ({ level: m.level, cpv_code: m.cpvCode, weight: m.weight, via_term: m.viaTerm })),
		candidate_sources: Object.keys(namedLists).filter((list) => candidateCountBySource[list] > 0),
		candidate_count_by_source: candidateCountBySource,
		candidates_before_dedup: candidatesRawTotal,
		deduplicated_candidate_count: result.size,
		fallback_level_used: fallbackLevelUsed,
		early_stop_triggered: false as const,
		final_count: result.size,
		timings_ms: timingsMs,
		diagnostic_flags: buildDiagnosticFlags(canonicalCtx, namedLists),
	};
}

/**
 * Fase 23B: banderas de diagnóstico derivadas SOLO de datos ya calculados en esta misma corrida -
 * nunca una heurística nueva ni una consulta adicional. Ver plan de Fase 23B, sección "DIAGNOSTIC
 * FLAGS" para el razonamiento de cada una.
 */
export function buildDiagnosticFlags(canonicalCtx: CanonicalSearchContext, namedLists: Record<EvidenceList, Evidence[]>): string[] {
	const flags: string[] = [];

	const hasRegionalOrConcept = canonicalCtx.regionalTerms.length > 0 || canonicalCtx.canonicalConcepts.length > 0;
	if (hasRegionalOrConcept && canonicalCtx.matches.length === 0) {
		flags.push('CANONICAL_TERM_WITHOUT_CPV');
	}
	if (canonicalCtx.directCpvCodes.length > 0 && namedLists.canonical_cpv.length === 0) {
		flags.push('CPV_WITHOUT_COMPANIES');
	}
	if (canonicalCtx.matches.length > 0 && namedLists.canonical_cpv.length === 0 && namedLists.canonical_related.length === 0) {
		flags.push('EXPANSION_NOT_PROPAGATED');
	}

	const canonicalCompanies = new Set(namedLists.canonical_cpv.map((r) => r.empresa_id));
	const overlapWithOldTaxonomy = namedLists.lexical_taxonomy.some((r) => canonicalCompanies.has(r.empresa_id)) || namedLists.taxonomy.some((r) => canonicalCompanies.has(r.empresa_id));
	if (canonicalCompanies.size > 0 && overlapWithOldTaxonomy) {
		flags.push('POSSIBLE_DOUBLE_COUNTING');
	}

	if (flags.length === 0) flags.push('NO_ISSUES_DETECTED');

	return flags;
}

/**
 * Fase 24 (corrección de causa raíz I del diagnóstico A-J): reemplaza `countDirectMatches`, que
 * disparaba una consulta APARTE (`structuredList` solamente - nombre/servicio/sector) y por eso no
 * contaba evidencia literal real que sí venía de `lexical_experiencia`/`fulltext` (ej. "gandolas"
 * encontrando a CONSORCIO PALDACA por texto de experiencia - `direct_match_count` daba 0 mientras
 * DEBUG sí mostraba `LITERAL_MATCH` para esa misma empresa, dos definiciones de "directo" sin
 * reconciliar). Ahora deriva el conteo de `namedLists` que `computePhraseEvidence` YA calculó para
 * esta frase - cero consultas nuevas, y usa la MISMA `DIRECT_EVIDENCE_LISTS` que `classifyEvidence`,
 * así que nunca puede volver a divergir de lo que DEBUG reporta como evidencia directa. Cuenta
 * EMPRESAS distintas (no evidencias) - mismo significado que ya tenía para decidir el límite final
 * de salida (Fase MCP-4.9): "un match literal nunca es ruido a recortar".
 */
export function countDirectCompanies(namedLists: Record<EvidenceList, Evidence[]>): number {
	const ids = new Set<number>();
	for (const list of DIRECT_EVIDENCE_LISTS) {
		for (const row of namedLists[list]) ids.add(row.empresa_id);
	}
	return ids.size;
}

/** Fusiona los mapas de score de varias frases (multi_concept) sumando contribuciones - mismo principio RRF, cada frase es una fuente de evidencia mas. */
export function mergePhraseEvidence(
	maps: Map<number, FusedEvidence>[]
): Map<number, FusedEvidence> {
	if (maps.length === 1) return maps[0];

	const merged = new Map<number, FusedEvidence>();
	for (const map of maps) {
		for (const [empresaId, evidence] of map) {
			const existing = merged.get(empresaId);
			if (!existing) {
				merged.set(empresaId, { ...evidence });
			} else {
				// Etiqueta: la frase con mejor nivel; a igual nivel, la de mayor puntaje (como antes).
				const ga = rankGroup(evidence.tier);
				const gb = rankGroup(existing.tier);
				const replace = ga < gb || (ga === gb && evidence.score > existing.score);
				merged.set(empresaId, {
					score: existing.score + evidence.score,
					matchType: replace ? evidence.matchType : existing.matchType,
					matchedVia: replace ? evidence.matchedVia : existing.matchedVia,
					tier: Math.min(existing.tier, evidence.tier) as EvidenceTier,
					viaWeight: replace ? evidence.viaWeight : existing.viaWeight,
				});
			}
		}
	}
	return merged;
}

/**
 * Orden final: primero las empresas cuyo dato declarado coincide (nivel 1) y después todas las demás,
 * cada bloque por puntaje RRF. «Similar» (2) y «adicional» (3) NO se separan entre sí para ordenar:
 * medido con el lote 001 (G1-03 «revestidor»), forzar lo similar por encima subía servicios solo
 * parecidos («revestimientos») sobre la empresa relevante que coincide literalmente en su experiencia
 * («Integridad de Revestidores»). La distinción se mantiene en la explicación (`nivel`).
 */
export function compareTierThenScore(a: { tier: EvidenceTier; score: number }, b: { tier: EvidenceTier; score: number }): number {
	return rankGroup(a.tier) - rankGroup(b.tier) || b.score - a.score;
}

export function rankedIds(evidence: Map<number, FusedEvidence>): FusedMatch[] {
	return Array.from(evidence.entries())
		.map(([empresa_id, e]) => ({ empresa_id, score: e.score, matchType: e.matchType, matchedVia: e.matchedVia, tier: e.tier }))
		.sort(compareTierThenScore);
}
