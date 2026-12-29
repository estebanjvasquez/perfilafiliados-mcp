import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Env } from './index';
import { cerrar, getSql } from './db';
import { COMPROBAR_SCHEMA, comprobarCondiciones, conComprobado } from './evidencias';
import { computePhraseEvidence, mergePhraseEvidence, rankedIds, countDirectCompanies, debugCanonicalSearch, embebedor, compareTierThenScore, TIER_NAME } from './hybrid-search';
import { buildExplanations } from './search-explain';
import { dedupPhrases, searchTwoGroups, EXPERIENCE_GROUP_LIMIT } from './two-groups';
import { clasificarLugar, planificarLugar, esConsultaOperadoras, type PlanLugar, type EvidenciaEmpresa } from './lugares/filtro-lugar';
import { cargarConfig, configVigente, frasesEquivalentes, type ConfigBusqueda } from './config-busqueda';
import { FILTROS_SCHEMA, prepararFiltros, filtrosAcotan, evidenciaFiltros, type FiltrosPreparados } from './filtros';

/**
 * Fase MCP-3 (ver docs/taxonomia/plan_mcp_cira.md de PerfilAfiliadosCPV): `search_empresas` y
 * `get_empresa`, contra las tablas reales de Postgres/Supabase que ya usa el panel Filament
 * (`empresas`, `empresa_sector_service`, `services`, `sectors`, `cities`, `states`, `countries`) -
 * NO contra la vista MySQL `ChatView` vieja que usa hoy CIRA en producción.
 *
 * Verificado contra Supabase real (11 sep 2026) antes de escribir esto:
 * - `empresa_taxonomy_category` (homologación empresa<->categoría CPV, Fase 3/4 del plan de
 *   taxonomía) estaba en 0 filas al escribir esto - el filtro `categoria_codigo`/`tipo_oferta` de
 *   `search_empresas` quedó armado y funcional para ese día. Tiene datos reales (756+ filas) desde
 *   el 15 sep 2026 - ver el bloque fechado "Fase MCP-4.6" más abajo para el bug de cascada que hizo
 *   falta corregir para que esos datos fueran alcanzables desde una búsqueda real.
 * - El sector/servicio real de cada empresa NO sale de `empresas.sector_principal_id` (está NULL
 *   en muchas filas, ej. las primeras empresas insertadas) sino de la tabla pivote
 *   `empresa_sector_service` (950 filas reales) -> `services` (112 filas) -> `services.sectors_id`
 *   -> `sectors` (8 filas) - el mismo join que ya usa `Empresa::distinctSectorIds()` en Laravel.
 *   Replicado acá para no inventar una fuente de verdad distinta a la que ya usa el panel.
 * - `status_id` en `empresas` es el flag "Activo" que ya controla Filament (ver
 *   `EmpresaResource.php`, columna "Activo", TernaryFilter) - decisión #4 pendiente en la sección 9
 *   del plan ("¿todas las 406, o solo las activas?"): se resuelve acá exponiendo SOLO
 *   `status_id = 1` (hoy coincide con las 406, pero es la semántica correcta a futuro).
 * - `cities.states_id` -> `states.state_name` da el "estado" venezolano (ej. ZULIA) que ChatView
 *   exponía como columna separada (`state`) - el parámetro `ciudad` matchea contra AMBOS
 *   (ciudad o estado) para no complicar el schema del tool con un parámetro más.
 * - Deliberadamente NO se expone contacto personal (tabla `contacts`/`principalContact()`) - esta
 *   tool es un directorio público equivalente a lo que ya expone `ChatView` hoy (datos a nivel de
 *   empresa: teléfono, sitio web, dirección), no datos personales de la persona de contacto.
 *
 * Todo el matching de texto usa `unaccent(columna) ilike unaccent(termino)` en ambos lados -
 * Postgres, a diferencia de MySQL, distingue tildes en ILIKE (bug real encontrado y corregido acá
 * y en `search_taxonomy` de Fase MCP-1 - ver ese archivo).
 *
 * `search_empresas` es HIBRIDO en niveles, pensado para no cambiar el resultado de una busqueda que
 * ya funciona (mismo principio que el hibrido lexico+semantico de `search_taxonomy`, Fase MCP-1) -
 * PERO desde Fase MCP-4.6 (ver mas abajo) la taxonomia CPV nueva YA NO es un ultimo recurso
 * exclusivo: se resuelve en PARALELO al nivel difuso, no despues de el.
 *
 * 1. EXACTO - `unaccent(columna) ilike unaccent(termino)` de siempre. `match_type: 'exact'`. Si
 *    esto encuentra algo, se devuelve tal cual - unico nivel que sigue "ganador unico" sin cambios.
 *    Default de `limit` 150 (no 20 - ver "Fase MCP-4.9" mas abajo), porque acá mas resultados NUNCA
 *    es ruido: es coincidencia literal.
 *
 * BUG REAL DE LIMITE ENCONTRADO EN VIVO (16 sep 2026, Fase MCP-4.9) - reportado por el usuario:
 * "construccion" devolvía 20 empresas, la version anterior de CIRA (SQL libre, sin este limite)
 * devolvía 72, y VINCCLER (que sí pertenece de verdad al sector CONSTRUCCIÓN - 5 servicios propios
 * en ese sector, verificado contra la tabla real) no aparecía. Causa raíz: el nivel EXACTO
 * reutilizaba el mismo `limit ?? 20` que los niveles aproximados (difuso/taxonomía/semántico),
 * donde SÍ tiene sentido un tope bajo (más resultados ahí es más ruido, por diseño). Pero el nivel
 * EXACTO no tiene ese problema - es ILIKE literal, cada fila es una coincidencia real, no una
 * aproximación. Verificado contra Supabase real: "construccion" (nombre/servicio/sector) tiene 84
 * empresas reales (más que las 72 de sector CONSTRUCCIÓN solo, porque también matchea nombre de
 * empresa) - con `order by e.name limit 20`, VINCCLER (posición 79 de 84 alfabéticamente) y otras
 * ~63 empresas reales quedaban cortadas sin ningún criterio de relevancia, solo por orden
 * alfabético. El sector institucional más grande (SERVICIOS ASOCIADOS) tiene 114 empresas activas
 * hoy - un límite de 20 nunca fue suficiente para una consulta de sector completo. Fix: el nivel
 * EXACTO usa su propio default de 150 (`exactMax`, separado de `max`), y el techo del parámetro
 * `limit` del schema sube de 50 a 200 - cubre con margen el sector más grande de hoy sin volverse
 * "traer toda la tabla" (universo total: 406 empresas activas). Los demás niveles NO se tocaron -
 * siguen en `max` (default 20), que es el comportamiento correcto para resultados aproximados.
 *
 * 2. DIFUSO (11 sep 2026, `pg_trgm`, YA estaba instalado en este proyecto de Supabase v1.6 - no
 *    hubo que habilitarlo) - tolera errores de tipeo: transposiciones/letras de mas o de menos
 *    ("consturccion" -> CONSTRUCCIÓN). Usa `word_similarity()` (no `similarity()` a secas) para
 *    comparar el termino del usuario contra nombres de empresa/servicio/sector, que son frases
 *    LARGAS - `similarity()` normaliza por el total de trigramas de ambos strings y castiga
 *    injustamente a un termino corto contra una frase larga (bug real encontrado y corregido acá
 *    mismo: la primera version de este fallback usaba `similarity()` para servicios/sectores y
 *    NO detectaba "soldadura" -> "MATERIALES, EQUIPOS Y ACCESORIOS PARA SOLDAR" pese a ser la
 *    misma raiz). Umbral 0.5 (subido de un 0.35 inicial): calibrado para que seguir aceptando
 *    todos los typos reales verificados (0.53-1.0) pero RECHAZAR falsos positivos por coincidencia
 *    de trigramas sin relacion real - ej. "grua" contra "CEMENTACIÓN Y EMPAQUE CON GRAVA" da 0.4,
 *    una coincidencia de letras sin ninguna relacion semantica (grava != grua). `match_type: 'fuzzy'`.
 *    No se creo indice GIN de trigramas: con este volumen de filas (cientos, no millones) un
 *    sequential scan es instantaneo, un indice seria complejidad sin beneficio medible.
 *
 *    IMPORTANTE - el fallback difuso de `query` compara SOLO contra servicio/sector, NO contra
 *    `e.name` (nombre de empresa). Se probo y se saco a proposito: con 406 nombres de empresa
 *    reales, un termino corto de 4-5 letras choca por coincidencia con MUCHOS nombres sin relacion
 *    (ej. "grua" contra "GRUPO PROMARGON, C.A." da 0.6 - EL MISMO score que el match genuino
 *    "soldadura"->"SOLDAR" - no hay forma de separarlos con un solo umbral). El catalogo de
 *    servicios (112 filas, frases descriptivas) no tiene ese problema. Buscar una empresa por
 *    nombre con errores de tipeo es lo que ya hace `get_empresa` (comparacion 1-a-1 mas acotada,
 *    ahi si sigue aplicando word_similarity contra `e.name`).
 *
 * 3. TAXONOMIA CPV (léxico completo + semántico) - se resuelve SIEMPRE que el nivel EXACTO no
 *    encontró nada, EN PARALELO con el nivel difuso de abajo, no como último recurso (Fase
 *    MCP-4.6, ver el bloque fechado 15 sep 2026 mas abajo). Léxico: `unaccent(nombre/sinonimo)
 *    ilike unaccent(query completo)` contra `taxonomy_categories` (`resolveLexicalTaxonomyMatches`).
 *    Semantico: la parte `source: 'taxonomy'` del paso 4 de abajo. Sus empresas
 *    (`empresa_taxonomy_category`) se UNEN (no reemplazan) a las del nivel difuso.
 *
 * 4. SEMANTICO (rediseñado 12 sep 2026, Fase MCP-4.3 - la v1 del 11 sep embebia el `query`
 *    COMPLETO como un solo vector; ver "Bug de dilucion semantica" mas abajo para por que se
 *    reemplazo) - inspirado en el approach hibrido de Mercadona Tech
 *    (https://newsletter.gemba.es/p/como-construimos-nuestro-buscador, se tomo SOLO la idea de
 *    hibrido lexico+semantico adaptada a nuestra escala real de cientos de empresas, no su stack
 *    de ranking con ML). Solo para el parametro `query` (`sector`/`ciudad` son vocabulario
 *    cerrado/geografico, no texto conceptual libre). Desde Fase MCP-4.6, la fuente `taxonomy` de
 *    este paso se usa arriba en el nivel 3 (paralelo al difuso) - lo que queda como ÚLTIMO recurso
 *    acá es solo la fuente `service` (catálogo viejo). 3 pasos:
 *
 *    a) DESCOMPONER `query` en frases candidatas cortas (`extractCandidatePhrases`) - palabras
 *       significativas sueltas + bigramas de palabras adyacentes, quitando conectores/verbos de
 *       intencion en español ("necesito", "busco", "de", "para", etc.). Nunca se embebe la
 *       oracion completa como un solo vector.
 *
 *    b) RESOLVER cada frase de forma INDEPENDIENTE, en UNA sola llamada al modelo
 *       `@cf/baai/bge-m3` (Workers AI acepta un array de textos y devuelve un vector por cada
 *       uno - ver `extractEmbeddingVectors`), contra DOS catalogos con embedding propio:
 *       - `service_embeddings` (112 servicios + su sector, Fase MCP-4.2) - la fuente que
 *         encuentra empresas HOY, via el pivote `empresa_sector_service` ya poblado.
 *       - `taxonomy_category_embeddings` (3.483+ nodos CPV, Fase MCP-1, ya generados y usados por
 *         `search_taxonomy`) - reusada tal cual, sin generar nada nuevo. `empresa_taxonomy_category`
 *         tiene datos reales desde el 15 sep 2026 (Fase 3/4 del proyecto de taxonomia, 756+ filas) -
 *         la fuente `taxonomy` de este paso encuentra empresas de verdad desde entonces, ver Fase
 *         MCP-4.6 para el bug que hizo falta corregir para que esas empresas fueran alcanzables.
 *       Cada catalogo se resuelve en UNA query SQL (`UNION ALL` de un `ORDER BY <=> LIMIT 1` por
 *       frase, no N round-trips) - 2 queries totales sin importar cuantas frases haya. Umbral de
 *       distancia coseno 0.60 (igual que la v1, sigue calibrado contra los mismos casos reales).
 *
 *    c) UNIR (no intersectar) las empresas encontradas via cualquier concepto resuelto de
 *       cualquiera de las 2 fuentes - "no dejar oportunidades fuera": si "soldadura" resuelve a
 *       un servicio y "tuberia" a otro, el resultado son las empresas de AMBOS servicios, no solo
 *       de uno. Cada fila devuelta trae `match_type: 'semantic'` Y `matched_via` (ej.
 *       `similar a "soldadura" (servicio: MATERIALES, EQUIPOS Y ACCESORIOS PARA SOLDAR)`) -
 *       le dice a quien consuma la tool (el agente de CIRA, o quien sea) POR QUE aparecio esa
 *       empresa. `matched_via` (12 sep 2026, Fase MCP-4.4) no es exclusivo del nivel semantico:
 *       los niveles exacto/difuso TAMBIEN lo traen (mismo texto para todas las filas de esa
 *       respuesta, ej. `sector: servicios a pozos`), porque un `sector` amplio puede agrupar
 *       empresas por motivos bien distintos entre si (ver Fase MCP-4.4 mas abajo) y sin esta
 *       referencia no habia forma de saber, mirando la respuesta, si el match era literal o
 *       aproximado - pedido explicito del usuario ("incluye en todas las consultas una
 *       referencia de proximidad").
 *
 *    No resuelve "grua" (equipos de izamiento): es un hueco real del catalogo, ningun servicio ni
 *    categoria CPV existente cubre eso - ni la v1 ni esta v2 deberian inventar una respuesta ahi,
 *    y no la dan (verificado).
 *
 *    BUG DE DILUCION SEMANTICA encontrado en producción (11-12 sep 2026, reportado por el
 *    usuario probando "sordadura" -> tras corregirse el bug de publicacion de n8n, encontro que
 *    "necesito quien me suelde tuberias" devolvia 20 empresas con la v1 de este nivel) - causa
 *    raiz: el agente de CIRA resume la frase del usuario a un `query` compuesto de 2 conceptos
 *    ("soldadura tuberia"), y un embedding de ESE STRING COMPLETO cae semanticamente cerca de
 *    "TORNILLERÍA" (0.508) - ninguno de los 3 servicios mas cercanos al vector COMBINADO
 *    mencionaba siquiera soldadura. Verificado que descomponer en "soldadura" (solo) SI encuentra
 *    el servicio correcto (0.499, "...PARA SOLDAR") - el problema no era el catalogo ni el
 *    umbral, era comparar un vector que mezcla 2 significados distintos contra catalogos de
 *    conceptos unicos. La v2 de arriba resuelve esto de raiz (nunca embebe mas de un concepto por
 *    vector) en vez de parchear el umbral o pedirle al prompt que no combine terminos (fragil:
 *    dependeria de que el LLM nunca vuelva a hacerlo).
 *
 * BUG REAL DE CASCADA ENCONTRADO EN VIVO (15 sep 2026, Fase MCP-4.6) - reportado por el usuario tras
 * cargar una empresa de prueba en el panel (Fase 4: buscador de autocarga) con categorías CPV
 * nuevas ("Válvulas de Cabezal de Pozo API 6A" y sus hijas) pero SIN ningún servicio del catálogo
 * viejo. Buscándola en CIRA con términos que coincidían exactamente con esas categorías, nunca
 * aparecía - CIRA mostraba en cambio resultados "aproximados" de OTRAS empresas via el catálogo
 * viejo. Causa raíz: la taxonomía (`empresa_taxonomy_category`) solo se consultaba en el nivel 3/4
 * (semántico), que es el ÚLTIMO recurso - si el nivel difuso (2) encontraba CUALQUIER cosa en
 * cualquier otra empresa del directorio (con 406 empresas reales, casi cualquier término de varias
 * letras encuentra algo por `word_similarity`), la cascada se detenía ahí y la taxonomía nunca se
 * llegaba a consultar. Una empresa que dependiera EXCLUSIVAMENTE de la taxonomía nueva (sin
 * servicios viejos) era, en la práctica, invisible para CIRA sin importar qué tan bien coincidiera
 * su categoría con la pregunta - defecto que anulaba el propósito completo de las Fases 3/4 del
 * proyecto de taxonomía. Fix: la taxonomía (léxico completo del `query` + semántico) se resuelve
 * en PARALELO al nivel difuso (`Promise.all`, sin round-trips extra secuenciales), y sus empresas
 * se UNEN a las del difuso en vez de necesitar que el difuso fallara primero. El nivel EXACTO (1)
 * no se tocó - sigue siendo un "ganador único" sin cambios, cero riesgo de regresión ahí.
 *
 * FASE MCP-5 (16 sep 2026, ver docs/taxonomia/plan_mcp_cira.md): 3 fuentes de datos reales que
 * hasta esta fecha CIRA no consultaba en absoluto, pese a existir en el sistema (perfil de afiliado,
 * módulos opcionales - `EmpresaModuleStatus.php` en Laravel) - viven en MySQL producción, se
 * sincronizan a pgsql con comandos Artisan nuevos (`empresas:sync-certifications`,
 * `empresas:sync-sustainability`, `empresas:sync-experiencias`), nunca se escribe en mysql desde
 * acá. Mismo criterio arquitectónico que la taxonomía (Fase MCP-4.6): las 3 se resuelven en
 * PARALELO, no como último recurso, y ninguna requiere un parámetro nuevo en la tool - todas
 * entran por el mismo `query` de siempre, consistente con la "REGLA UNICA" ya establecida en el
 * prompt de CIRA (no se tocó el prompt para esta fase).
 *
 * 1. CERTIFICACIONES (`empresa_certifications`, espejo de `management`/Gestión) - columnas
 *    booleanas reales (ISO9001, ISO14001, ISO45001, ISO27001, ISO50001, ISO17025, ISO37001, DUN,
 *    OVID, PMI). `detectCertificationColumn()` normaliza el `query` (saca todo lo que no sea
 *    letra/número) y busca el token - tolera "ISO 9001"/"iso-9001"/"ISO9001" por igual. También
 *    matchea por ILIKE contra `otras_certificaciones` (texto libre real de 38 empresas que
 *    reportaron una certificación propia no listada, ej. "SISTEMA DE GESTIÓN AMBIENTAL PROPIO").
 *
 * 2. SOSTENIBILIDAD (`empresa_sustainability_areas` + `sustainability_areas`, espejo de
 *    `sustainabilities`/Sostenibilidad) - catálogo cerrado de 8 áreas (modelo de economía circular).
 *    Los nombres reales son la descripción técnica del modelo (ej. "REORIENTACIÓN DEL OBJETO POR Y
 *    PARA LA SOCIEDAD O EL AMBIENTE") - nadie los escribe tal cual, así que cada área tiene
 *    `synonyms` curados a mano (ej. "reciclaje, residuos, desechos" para el área de valorización de
 *    desechos) contra los que también se matchea por ILIKE. Sin embeddings: 8 categorías no
 *    justifican esa complejidad.
 *
 * 3. EXPERIENCIAS (`empresa_experiencias` + `empresa_experiencia_embeddings`, aplanado de
 *    `experiences`/Experiencias) - cada fila es UN proyecto ejecutado (antes vivían todos juntos en
 *    un JSON por empresa). Híbrido léxico + semántico igual que la taxonomía: `resolveLexicalExperiencias`
 *    (ILIKE directo contra la descripción) y una tercera fuente dentro de `resolveSemanticConcepts`
 *    (`source: 'experiencia'`, mismas frases candidatas que ya se arman para la taxonomía - la
 *    descomposición es una propiedad del `query` del usuario, no del catálogo). Es la fuente más
 *    aproximada de las 6 (texto libre idiosincrático por proyecto) - va última en el orden de
 *    prioridad del merge final.
 *
 * Quedan afuera de esta fase (decisión explícita del usuario, revisar después): Presencia
 * (`presences` - oficinas por país, clientes reales) y Recursos/Activos (`assets` - maquinaria/
 * personal/instalaciones, códigos numéricos sin catálogo decodificador confirmado todavía).
 *
 * CALIBRACIÓN DEL UMBRAL SEMÁNTICO DE EXPERIENCIAS (16 sep 2026) - encontrado en vivo probando esta
 * misma fase: con el umbral general (0.6), "ISO 9001"/"reciclaje" (que YA tenían una respuesta
 * perfecta vía certificación/sostenibilidad) TAMBIÉN activaban ruido semántico de experiencias (ej.
 * "iso" resolvía a "Esta es una carga de prueba", distancia 0.54 - un registro de prueba real en la
 * tabla). Medido: coincidencias genuinas (`construccion` 0.38-0.42, `vialidad` 0.48-0.49) vs. ruido
 * (`iso`/`9001` 0.53-0.57, `represas` como hueco real del catálogo 0.50-0.53) - separación limpia en
 * 0.50, ver `EXPERIENCIA_SEMANTIC_DISTANCE_THRESHOLD`.
 *
 * HALLAZGO POSITIVO, NO UNA REGRESIÓN - "grua" (documentado en TODA esta sesión como "hueco real
 * del catálogo, nunca debe dar respuesta", ver `TRGM_THRESHOLD` más abajo) ahora SÍ devuelve 2
 * empresas reales vía coincidencia LÉXICA (no semántica) de experiencias: una tiene literalmente
 * "MANTENIMIENTO PREVENTIVO Y CORRECTIVO DE PUENTE DE GRUAS DE 5 Y 15 TONELADAS" en su historial de
 * proyectos. Esto es exactamente el propósito de esta fase: "grua" seguía siendo un hueco real del
 * catálogo de SERVICIOS (sectors/services nunca tuvo esa categoría), pero SÍ hay evidencia real de
 * experiencia con grúas que ningún otro nivel podía alcanzar. El test de regresión histórico "grua
 * debe dar []" queda actualizado: sigue valiendo para los niveles exacto/difuso/certificación/
 * sostenibilidad/taxonomía (que siguen dando vacío ahí, correctamente) pero YA NO para el conjunto
 * completo de `search_empresas` tras esta fase.
 *
 * LÍMITE ACEPTADO, NO PERSEGUIDO MÁS - una palabra suelta como "represa" o "rehabilitacion" (sin
 * más contexto) puede acercarse semánticamente a proyectos relacionados solo por vocabulario de
 * ingeniería civil compartido pero sin relación temática real (ej. "represa" ~ drenajes de relleno
 * sanitario a 0.49; "rehabilitacion" ~ reformación catalítica de una planta a 0.46) - ambos casos
 * DENTRO del umbral de 0.50 porque bajarlo más excluiría coincidencias genuinas de "vialidad"
 * (0.48-0.49). Mismo criterio ya aceptado en este archivo para "reciclaje"~"VIALIDAD Y DRENAJES"
 * (nivel semántico de servicios, Fase MCP-4.6): un límite documentado y conocido, no perseguido con
 * más ajuste de umbral porque la alternativa (subir el umbral) pierde valor real neto.
 */

/**
 * Fase MCP-7 (Fase A, ver docs/taxonomia/plan_mcp_cira.md): TODO el mecanismo de descomposición
 * mecánica en palabras/bigramas, resolución léxica/semántica por catálogo y merge por especificidad
 * (Fases MCP-1 a MCP-6.1, documentadas en el docblock de arriba) se REEMPLAZÓ por el buscador
 * híbrido de `hybrid-search.ts` (SQL estructurado + full-text nativo de Postgres + vectorial + RRF
 * ponderado) - ver ese archivo para el diseño y los parámetros calibrados. La historia completa de
 * por qué existió cada mecanismo anterior queda documentada arriba (no se borra, es la evidencia de
 * los bugs reales que motivaron este reemplazo), pero el código en sí ya no vive acá.
 */

/**
 * Forma exacta de las filas de `empresaSelectAndJoins()` - anotada explícita porque sin esto
 * TypeScript no infería bien el tipo de fila de `sql\`...\`` cuando la query se declaraba como
 * promesa suelta antes de un `Promise.all` en vez de un `await` directo.
 */
type EmpresaSearchRow = {
	id: number;
	rif: string;
	name: string;
	phone: string | null;
	website: string | null;
	street: string | null;
	ano_fund: number | null;
	city_name: string | null;
	state_name: string | null;
	country_name: string | null;
	sectores: string | null;
	servicios: string | null;
};

/** Columnas + joins compartidos entre las tools de este archivo - evita repetir el mismo SQL. */
function empresaSelectAndJoins(sql: ReturnType<typeof getSql>) {
	return sql`
		select
			e.id, e.rif, e.name, e.phone, e.website, e.street, e.ano_fund,
			c.city_name, st.state_name, co.country_name,
			(
				select string_agg(distinct s.name, ', ' order by s.name)
				from sectors s
				where s.id in (e.sector_principal_id, e.sector_secundario_id)
					or s.id in (select sv.sectors_id from empresa_sector_service ess join services sv on sv.id = ess.service_id where ess.empresa_id = e.id)
			) as sectores,
			(
				select string_agg(distinct sv.name, ', ' order by sv.name)
				from empresa_sector_service ess
				join services sv on sv.id = ess.service_id
				where ess.empresa_id = e.id
			) as servicios
		from empresas e
		left join cities c on c.id = e.city_id
		left join states st on st.id = c.states_id
		left join countries co on co.id = c.country_id
	`;
}

const SEARCH_INPUT = {
		query: z.string().min(2).optional().describe('Texto libre: nombre de empresa, servicio o sector'),
		sector: z.string().optional().describe('Nombre (parcial) de uno de los 8 sectores institucionales, ej. "construccion"'),
		ciudad: z.string().optional().describe('Nombre (parcial) de ciudad o estado, ej. "maracaibo" o "zulia"'),
		lugar: z
			.string()
			.min(2)
			.max(120)
			.optional()
			.describe(
				'TASK-0040: lugar tal como lo escribió el usuario (región, campo, bloque, refinería, complejo, estado o ' +
					'ciudad; tolera erratas como "la fala"). Si es ambiguo devuelve las opciones sin buscar.'
			),
		categoria_codigo: z
			.string()
			.optional()
			.describe('Código CPV (prefijo, ej. "CPV-05") de la taxonomía nueva - con datos reales desde el 15 sep 2026'),
		tipo_oferta: z
			.string()
			.optional()
			.describe('Filtra además por tipo de oferta de la categoría CPV - solo aplica junto con categoria_codigo'),
		limit: z
			.number()
			.int()
			.min(1)
			.max(200)
			.optional()
			.describe(
				'Máximo de resultados (default 20, o 150 para el nivel EXACTO cuando la coincidencia es amplia - ' +
					'ej. un sector institucional completo puede tener 100+ empresas reales, no es ruido a recortar)'
			),
		queryIntent: z
			.enum(['SECTOR', 'SERVICE', 'COMPANY', 'RIF', 'CITY', 'MIXED'])
			.optional()
			.describe(
				'La clasificación de intención que ya calculaste para este mensaje (mismo valor que ponés en ' +
					'tu JSON de salida) - úsala tal cual, no la repitas si no la tenés clara. Ayuda a la tool a no ' +
					'confundir un término de negocio genérico con un intento de nombre de empresa.'
			),
		resolvedPhrases: z
			.array(z.string())
			.optional()
			.describe(
				'Solo si llamaste antes a resolve_search_intent para este mensaje: pasá acá tal cual su ' +
					'"search_phrases" (una frase compuesta única, o varios conceptos independientes - cada uno se ' +
					'busca por separado y se combinan los resultados). Si no llamaste a resolve_search_intent, ' +
					'omitilo - "query" solo sigue funcionando igual que siempre.'
			),
		explain: z
			.boolean()
			.optional()
			.describe(
				'Uso de presentación (CIRA de pruebas): si es true, cada empresa trae además "explain" con ' +
					'las fuentes que la encontraron (nombre, servicio, sector, experiencia, taxonomía CPV, texto ' +
					'del perfil...), el aporte de cada una y el puntaje con el que quedó ordenada. No cambia el ' +
					'orden, el corte ni los resultados.'
			),
		grupos: z
			.boolean()
			.optional()
			.describe(
				'Uso de presentación (CIRA de pruebas, TASK-0029): si es true, separa el resultado en dos grupos, ' +
					'primero "capacidad" (coincide su catálogo: servicio, sector, categoría CPV...) y después ' +
					'"experiencia" (solo coincide en proyectos ejecutados). Cada fila trae "grupo", "capacidad" y ' +
					'"experiencias_relacionadas". Sin este parámetro la respuesta no cambia.'
			),
		debug: z
			.boolean()
			.optional()
			.describe(
				'Fase 23A - uso interno de administración/benchmark, NUNCA para el flujo normal de CIRA. Si es ' +
					'true, en vez de buscar empresas devuelve el objeto de diagnóstico de expansión canónica ' +
					'(término detectado, conceptos, CPVs, conteo de candidatos por señal) para "query".'
			),
	filtros: FILTROS_SCHEMA.optional().describe(
		'TASK-0042: filtros obligatorios tipados (sede, sector, experiencia con lugar y años, ids). Se aplican antes de ordenar y cortar y nunca se relajan; campos desconocidos se rechazan. Sin este parámetro la búsqueda no cambia.'
	),
	comprobar: COMPROBAR_SCHEMA.optional().describe('TASK-0048: condiciones por comprobar. Cada empresa trae en `comprobado` los textos de experiencias y certificaciones que las mencionan. Sin este parámetro la respuesta no cambia.'),
	tema_proyecto: z.array(z.string().trim().min(3).max(80)).min(1).max(12).optional().describe('TASK-0048: con filtros.experiencia, dice en `mismo_proyecto` si la obra que cumple lugar y fecha también menciona el tema. No filtra ni ordena.'),
	ramas: z
		.boolean()
		.optional()
		.describe('TASK-0047: con `grupos`, una categoría CPV también coincide por el nombre de sus categorías superiores. Sin este parámetro la búsqueda no cambia.'),
	perfil: z
		.enum(['test'])
		.optional()
		.describe('TASK-0041: perfil del configurador del buscador. Solo lo envía CIRA Test; sin él, la búsqueda es la de siempre.'),
};
const SEARCH_OBJECT = z.object(SEARCH_INPUT);
export type BuscarArgs = z.infer<typeof SEARCH_OBJECT>;

/**
 * Cuerpo de search_empresas, aparte para que la vista previa del configurador (TASK-0041) corra la misma búsqueda con
 * la configuración vigente y con un borrador. `configForzada`: la del borrador (solo con perfil de prueba).
 */
export async function buscarEmpresas(env: Env, args: BuscarArgs, configForzada?: ConfigBusqueda | null, ctx?: Pick<ExecutionContext, 'waitUntil'>) {
	let { query } = args;
	const { sector, ciudad, lugar, categoria_codigo, tipo_oferta, limit, resolvedPhrases, explain, grupos, debug, perfil, filtros, ramas, comprobar, tema_proyecto } = args;
	if (!query && !sector && !ciudad && !lugar && !categoria_codigo && !filtrosAcotan(filtros)) {
		return {
			content: [
				{
					type: 'text' as const,
					text: JSON.stringify({
						error: 'Debe indicar al menos un filtro (query, sector, ciudad o categoria_codigo) - no se puede listar todas las empresas sin filtrar.',
					}),
				},
			],
		};
	}

	const max = limit ?? 20;
	// Mismo criterio que el nivel EXACTO del sistema anterior (Fase MCP-4.9): un match literal
	// nunca es ruido a recortar - un sector institucional completo puede tener 100+ empresas
	// reales.
	const exactMax = limit ?? 150;
	const sql = getSql(env);
	// TASK-0041: el perfil de prueba (CIRA Test) usa la configuración del configurador; sin perfil, la de siempre.
	const embeber = embebedor(env);
	// TASK-0048: si hay que leer la configuración, los vectores se van pidiendo mientras tanto. Con `lugar` puede que no haga falta buscar.
	if (perfil === 'test' && grupos && query && !lugar && !debug && !configForzada && !configVigente())
		for (const g of dedupPhrases([query, ...(resolvedPhrases ?? [])])) for (const t of [g.frase, ...g.variantes]) void embeber(t);
	const config: ConfigBusqueda | null = perfil === 'test' ? configForzada ?? (await cargarConfig(sql)) : null;

	// Fase 23A: modo diagnóstico - nunca lo usa CIRA en el flujo normal (el prompt de n8n no lo
	// conoce), solo administración/benchmark vía curl/Postman con debug:true explícito.
	if (debug && query) {
		try {
			const diagnostics = await debugCanonicalSearch(sql, env, query);
			return { content: [{ type: 'text' as const, text: JSON.stringify(diagnostics, null, 2) }] };
		} finally {
			await cerrar(sql, ctx);
		}
	}

	// TASK-0042: filtros obligatorios tipados, preparados al entrar al try (leen catálogos de la base).
	// TASK-0048: se preparan mientras se busca; quien los usa espera `fxP`.
	let fx: FiltrosPreparados | null = null;
	let fxP: Promise<unknown> = Promise.resolve();

	/** Lo que se lee de las empresas elegidas, todo a la vez: condiciones por comprobar y experiencia que prueba los filtros. */
	const pedirPruebas = (ids: (number | string)[], respaldo: boolean) => {
		const conFiltro = respaldo && filtros?.sin_ampliar ? [] : ids;
		const p = Promise.all([
			comprobar ? comprobarCondiciones(sql, ids, comprobar) : null,
			fxP.then(() => (fx ? evidenciaFiltros(sql, fx, conFiltro) : null)),
			// TASK-0048: si la misma obra que cumple lugar y fecha también trata del tema, esa es la prueba que se muestra.
			fxP.then(() => (fx && tema_proyecto && fx.expCond ? evidenciaFiltros(sql, fx, conFiltro, tema_proyecto) : null)),
		]);
		p.catch(() => {});
		return { ids: ids.join(), p };
	};
	let adelanto: ReturnType<typeof pedirPruebas> | null = null;

	/** Filtros estructurados (sector/ciudad/categoria_codigo) - iguales para el filtro puro y para acotar el resultado fusionado. */
	function structuredFilters() {
		const conditions: ReturnType<typeof sql>[] = [...(fx?.condiciones ?? [])];
		if (sector) {
			conditions.push(sql`exists (
				select 1 from empresa_sector_service ess
				join services sv on sv.id = ess.service_id
				join sectors s on s.id = sv.sectors_id
				where ess.empresa_id = e.id and unaccent(s.name) ilike unaccent(${'%' + sector + '%'})
			)`);
		}
		if (ciudad) {
			conditions.push(
				sql`(unaccent(c.city_name) ilike unaccent(${'%' + ciudad + '%'}) or unaccent(st.state_name) ilike unaccent(${'%' + ciudad + '%'}))`
			);
		}
		if (categoria_codigo) {
			conditions.push(sql`exists (
				select 1 from empresa_taxonomy_category etc
				join taxonomy_categories tc on tc.id = etc.category_id
				where etc.empresa_id = e.id
					and tc.code like ${categoria_codigo + '%'}
					${tipo_oferta ? sql`and unaccent(tc.tipo_oferta) ilike unaccent(${tipo_oferta})` : sql``}
			)`);
		}
		return conditions;
	}

	/** TASK-0040: la respuesta con `lugar` es {resultados, lugar}; sin él, la lista de siempre. */
	// TASK-0042: con `filtros`, la respuesta es {resultados, lugar?, filtros}; con `sin_ampliar`, el respaldo nacional
	// del lugar se sustituye por cero empresas, y cada fila trae la experiencia que prueba el filtro.
	const responder = async (sinComprobar: unknown[], plan: PlanLugar | null, respaldo = false) => {
		const elegidas = (sinComprobar as { id: number }[]).map((r) => r.id);
		const [comprobado, evidencias, mismas] = await (adelanto?.ids === elegidas.join() ? adelanto : pedirPruebas(elegidas, respaldo)).p;
		const resultados = comprobado ? conComprobado(sinComprobar as { id: number }[], comprobado) : sinComprobar;
		if (!fx) {
			return {
				content: [{ type: 'text' as const, text: JSON.stringify(lugar && plan ? { resultados, lugar: { ...plan.meta, respaldo } } : resultados, null, 2) }],
			};
		}
		const evitado = respaldo && !!fx.filtros.sin_ampliar;
		const filas = (evitado ? [] : resultados) as { id: number | string }[];
		const ev = evidencias!;
		const conEv = filas.map((r) => { const k = String(r.id); return ev.has(k) ? { ...r, filtro_evidencia: mismas?.get(k) ?? ev.get(k), ...(mismas ? { mismo_proyecto: mismas.has(k) } : {}) } : r; });
		const meta = { aplicados: fx.filtros, terminos: Object.fromEntries(Object.entries(fx.terminos).map(([k, v]) => [k, v.length])), respaldo_evitado: evitado };
		const cuerpo = { resultados: conEv, ...(lugar && plan ? { lugar: { ...plan.meta, respaldo: evitado ? false : respaldo } } : {}), filtros: meta };
		return { content: [{ type: 'text' as const, text: JSON.stringify(cuerpo, null, 2) }] };
	};
	/** Cada fila con evidencia en el lugar lleva la frase de la experiencia que lo prueba. */
	// Región: sin trabajos documentados pero con sede en uno de sus estados, la fila lleva lugar_sede (la sede no prueba
	// trabajo allí; la interfaz lo dice).
	const conEvidencia = <T extends { id: number | string; state_name?: string | null }>(rows: T[], plan: PlanLugar | null, respaldo = false) =>
		!plan?.evidencia || respaldo
			? rows
			: rows.map((r) => {
					const ev = plan.evidencia!.get(String(r.id));
					if (ev) return { ...r, lugar_evidencia: ev };
					const estado = plan.sedeEn?.(r) ?? null;
					return estado ? { ...r, lugar_sede: { estado, region: plan.sedeRegion!.region } } : r;
				});

	/**
	 * TASK-0040: operadoras de un lugar.
	 *  - Lugar probado por experiencias (región, campo, instalación): operadora verificada = sector Operadores Y una
	 *    experiencia que describe la operación de un campo o bloque del lugar (o la participación en una empresa
	 *    mixta). El resto de las empresas con evidencia allí son contratistas: trabajo (fragmento) y cliente.
	 *  - Estado o ciudad (sede): operadoras del sector con sede allí; si no hay, las del país (respaldo), sin contratistas.
	 */
	async function operadorasEn(plan: PlanLugar) {
		const delSector = sql`exists (
			select 1 from empresa_sector_service ess
			join services sv on sv.id = ess.service_id
			join sectors s on s.id = sv.sectors_id
			where ess.empresa_id = e.id and unaccent(s.name) ilike ${'%operador%'}
		)`;
		const totalP = sql<{ total: number }[]>`select count(*)::int as total from empresas e where e.status_id = 1 and ${delSector}`.then(([r]) => r.total);
		totalP.catch(() => {});
		const base = async () => ({ rol: 'operadoras' as const, operadoras_directorio: await totalP });
		const fila = (r: EmpresaSearchRow, seccion: 'operadoras' | 'operadoras_sede' | 'contratistas', ev: EvidenciaEmpresa | undefined) => ({
			...r,
			seccion,
			grupo: seccion === 'contratistas' ? ('experiencia' as const) : ('capacidad' as const),
			match_type: 'exact' as const,
			matched_via: seccion === 'contratistas' ? 'experiencia en el lugar' : seccion === 'operadoras_sede' ? 'sector: OPERADORES · sede en la región' : 'sector: OPERADORES',
			match_level: 'declarado',
			capacidad: null,
			capacidades: [],
			experiencias_relacionadas: ev ? [{ experiencia_id: ev.experiencia_id, fragmento: ev.fragmento, via: 'literal' as const }] : [],
			nota_experiencia: ev ? 'La experiencia no acredita por sí sola fabricación o comercialización' : null,
			...(ev ? { lugar_evidencia: ev } : {}),
		});
		const extra = structuredFilters();
		if (plan.evidencia && plan.ids) {
			const ev = plan.evidencia;
			const ids = plan.ids;
			const porEvidencia = ids.length ? [sql`e.status_id = 1`, sql`e.id in ${sql(ids)}`, ...extra].reduce((a, c) => sql`${a} and ${c}`) : null;
			// Operadoras del sector (todas: son pocas) para cruzar con la evidencia y con la sede en los estados de la región.
			const whereOps = [sql`e.status_id = 1`, delSector, ...extra].reduce((a, c) => sql`${a} and ${c}`);
			const [rows, ops] = await Promise.all([
				porEvidencia ? sql<EmpresaSearchRow[]>`${empresaSelectAndJoins(sql)} where ${porEvidencia}` : Promise.resolve([] as EmpresaSearchRow[]),
				sql<EmpresaSearchRow[]>`${empresaSelectAndJoins(sql)} where ${whereOps} order by e.name`,
			]);
			const esOp = new Set(ops.map((o) => String(o.id)));
			const RANGO = { exacto: 3, region: 2, sin_precisar: 1 } as const;
			const orden = (a: EmpresaSearchRow, b: EmpresaSearchRow) => {
				const x = ev.get(String(a.id))!, y = ev.get(String(b.id))!;
				return Number(y.especifico) - Number(x.especifico) || RANGO[y.nivel] - RANGO[x.nivel] || y.experiencias - x.experiencias || a.name.localeCompare(b.name);
			};
			// 1. Verificadas: sector Operadores + experiencia que describe la operación de un campo o bloque del lugar.
			const verificadas = rows.filter((r) => esOp.has(String(r.id)) && ev.get(String(r.id))!.opera).sort(orden);
			const idsVer = new Set(verificadas.map((r) => String(r.id)));
			// 2. Con sede en los estados de la región (decisión del propietario, 2026-12-18): no prueba que operen allí.
			const enSede = plan.sedeEn ? ops.filter((r) => !idsVer.has(String(r.id)) && plan.sedeEn!(r)) : [];
			const idsSede = new Set(enSede.map((r) => String(r.id)));
			// 3. Contratistas: el resto de las empresas con trabajos documentados en el lugar.
			const contratistas = rows.filter((r) => !idsVer.has(String(r.id)) && !idsSede.has(String(r.id))).sort(orden);
			return {
				filas: [
					...verificadas.map((r) => fila(r, 'operadoras', ev.get(String(r.id)))),
					...enSede.map((r) => ({ ...fila(r, 'operadoras_sede', ev.get(String(r.id))), lugar_sede: { estado: plan.sedeEn!(r), region: plan.sedeRegion!.region } })),
					...contratistas.slice(0, EXPERIENCE_GROUP_LIMIT).map((r) => fila(r, 'contratistas', ev.get(String(r.id)))),
				],
				meta: { ...(await base()), operadoras_verificadas: verificadas.length, operadoras_sede_region: enSede.length, contratistas_total: contratistas.length, respaldo: false },
			};
		}
		// Estado o ciudad: operadoras del sector con sede allí; si no hay, las de todo el país.
		const where = [sql`e.status_id = 1`, delSector, ...extra].reduce((a, c) => sql`${a} and ${c}`);
		const todas = await sql<EmpresaSearchRow[]>`${empresaSelectAndJoins(sql)} where ${where} order by e.name`;
		const enSede = plan.acepta ? todas.filter(plan.acepta) : todas;
		const respaldo = enSede.length === 0;
		return {
			filas: (respaldo ? todas : enSede).map((r) => fila(r, 'operadoras', undefined)),
			meta: { ...(await base()), operadoras_verificadas: enSede.length, contratistas_total: null, respaldo },
		};
	}

	try {
		if (filtros) {
			fxP = prepararFiltros(sql, filtros).then((p) => (fx = p));
			fxP.catch(() => {});
		}
		// TASK-0040: el lugar se resuelve sin base de datos; si es ambiguo o pendiente, no se busca.
		let planP: Promise<PlanLugar> | null = null;
		if (lugar) {
			const previo = clasificarLugar(lugar, config?.mapa);
			if (previo.meta.modo === 'ambiguo' || previo.meta.modo === 'pendiente') {
				return await responder([], { meta: previo.meta, acepta: null, evidencia: null, ids: null });
			}
			// En paralelo con la búsqueda: solo lee las experiencias que pueden probar el lugar.
			planP = planificarLugar(sql, lugar, { mapa: config?.mapa, sedeRegion: config?.sedeRegion });
			planP.catch(() => {});
		}

		// TASK-0040 (pedido del propietario, 2026-12-18): «operadores de la Faja» muestra primero las operadoras con
		// evidencia de operar un campo o bloque del lugar, y aparte los contratistas con trabajos documentados allí.
		// Si no hay operadoras verificadas, se dice; nunca se completa ese espacio con contratistas.
		if (query && planP && esConsultaOperadoras(query)) {
			const [plan] = await Promise.all([planP, fxP]);
			const { filas, meta } = await operadorasEn(plan);
			return await responder(filas, { ...plan, meta: { ...plan.meta, ...meta } }, meta.respaldo);
		}

		// Sin "query": filtro estructurado puro (sector/ciudad/categoria_codigo) - no hay texto
		// libre que interpretar, no hace falta el buscador híbrido.
		sinTexto: if (!query) {
			const [plan] = await Promise.all([planP, fxP]);
			const conditions = [sql`e.status_id = 1`, ...structuredFilters()];
			if (plan?.ids) {
				// Región: trabajos documentados O sede en uno de sus estados (decisión del propietario, 2026-12-18).
				const porSede = plan.sedeRegion?.estados.length
					? plan.sedeRegion.estados.map((s) => sql`unaccent(st.state_name) ilike ${'%' + s + '%'}`).reduce((a, c) => sql`${a} or ${c}`)
					: null;
				if (plan.ids.length === 0 && !porSede) return await responder([], plan);
				const porEvidencia = plan.ids.length ? sql`e.id in ${sql(plan.ids)}` : null;
				conditions.push(porEvidencia && porSede ? sql`(${porEvidencia} or ${porSede})` : porEvidencia ? porEvidencia : sql`(${porSede!})`);
			}
			const sede = plan && !plan.ids ? plan.sede : null;
			if (sede?.estados.length) {
				const alguno = sede.estados.map((s) => sql`unaccent(st.state_name) ilike ${'%' + s + '%'}`).reduce((a, c) => sql`${a} or ${c}`);
				conditions.push(sql`(${alguno})`);
			} else if (sede?.ciudad) {
				conditions.push(
					sql`(unaccent(c.city_name) ilike unaccent(${'%' + sede.ciudad + '%'}) or unaccent(st.state_name) ilike unaccent(${'%' + sede.ciudad + '%'}))`
				);
			}
			const where = conditions.reduce((acc, c) => sql`${acc} and ${c}`);
			const rows = await sql<EmpresaSearchRow[]>`
				${empresaSelectAndJoins(sql)}
				where ${where}
				order by e.name
				limit ${exactMax}
			`;
			// TASK-0040: lugar que el mapa no reconoce y sin empresas con sede allí («Cerro Negro» suelto, que por
			// decisión del propietario no se lee como el campo): se busca como texto libre, como antes del mapa.
			if (rows.length === 0 && plan && sede?.ciudad && !sede.estados.length && !sector && !categoria_codigo && !ciudad) {
				query = sede.ciudad;
				const meta = { ...plan.meta, como_texto: true };
				planP = Promise.resolve({ meta, acepta: null, evidencia: null, ids: null });
				break sinTexto;
			}
			const matchedVia = [
				sector ? `sector: ${sector}` : null,
				ciudad ? `ciudad o estado: ${ciudad}` : null,
				lugar && plan ? `lugar: ${plan.meta.lugares.map((l) => l.nombre).join(', ') || lugar}` : null,
				categoria_codigo ? `categoría CPV: ${categoria_codigo}` : null,
			]
				.filter((p): p is string => !!p)
				.join(' · ');
			// TASK-0040: con lugar probado por experiencias, primero la evidencia exacta y la más repetida.
			const ev = plan?.evidencia ?? null;
			const RANGO = { exacto: 3, region: 2, sin_precisar: 1 } as const;
			// Primero los trabajos documentados (exactos y repetidos), después las empresas solo con sede en la región.
			const ordered = ev
				? [...rows].sort((a, b) => {
						const x = ev.get(String(a.id)), y = ev.get(String(b.id));
						if (!x || !y) return Number(!!y) - Number(!!x) || a.name.localeCompare(b.name);
						return RANGO[y.nivel] - RANGO[x.nivel] || y.experiencias - x.experiencias || a.name.localeCompare(b.name);
					})
				: rows;
			const tagged = ordered.map((r, i) => {
				const e = ev?.get(String(r.id));
				const estadoSede = !e && plan?.sedeEn ? plan.sedeEn(r) : null;
				return {
					...(estadoSede
						? { grupo: 'experiencia' as const, match_level: 'adicional', capacidad: null, capacidades: [], experiencias_relacionadas: [], nota_experiencia: null, lugar_sede: { estado: estadoSede, region: plan!.sedeRegion!.region } }
						: {}),
					...r,
					match_type: 'exact' as const,
					matched_via: matchedVia,
					// Con lugar probado por experiencias, la tarjeta es de «experiencia» con el fragmento que lo prueba.
					...(e
						? {
								grupo: 'experiencia' as const,
								match_level: 'declarado',
								capacidad: null,
								capacidades: [],
								experiencias_relacionadas: [{ experiencia_id: e.experiencia_id, fragmento: e.fragmento, via: 'literal' as const }],
								nota_experiencia: 'La experiencia no acredita por sí sola fabricación o comercialización',
								lugar_evidencia: e,
							}
						: {}),
					...(explain
						? {
								explain: {
									posicion: i + 1,
									puntaje: null,
									puntaje_relativo: null,
									fuentes: [{ fuente: 'Filtro', tipo: 'coincide', detalle: matchedVia }],
									formula: e
										? 'sin texto libre: empresas con experiencias en el lugar (primero la mención exacta y la más repetida)'
										: 'sin texto libre: filtro estructurado, orden alfabético',
								},
							}
						: {}),
				};
			});
			return await responder(tagged, plan);
		}

		// TASK-0040: si el lugar deja 0 empresas, se muestran las de todo el país y la respuesta lo dice.
		const estadoLugar = { respaldo: false };
		// TASK-0041: el vocabulario de prueba suma frases equivalentes («chupón» → «camión de vacío»).
		const equivalentes = frasesEquivalentes(config, [query ?? '', ...(resolvedPhrases ?? [])].filter(Boolean));
		const frasesResueltas = equivalentes.length ? [...(resolvedPhrases ?? []), ...equivalentes] : resolvedPhrases;

		// TASK-0029: alternativa B (dos grupos), solo si se pide. Mismo filtro de empresas activas y de
		// sector/ciudad/categoría que el camino de siempre.
		if (grupos) {
			const grouped = await searchTwoGroups<EmpresaSearchRow>(
				sql,
				env,
				query,
				frasesResueltas,
				{ max, exactMax },
				async (ids) => {
					if (ids.length === 0) return [];
					await fxP;
					const conditions = [sql`e.status_id = 1`, sql`e.id in ${sql(ids)}`, ...structuredFilters()];
					const where = conditions.reduce((acc, c) => sql`${acc} and ${c}`);
					return sql<EmpresaSearchRow[]>`
						${empresaSelectAndJoins(sql)}
						where ${where}
					`;
				},
				!!explain,
				planP
					? {
							filtro: planP.then((p) => p.acepta as ((row: EmpresaSearchRow) => boolean) | null),
							preferente: planP.then((p) => (p.evidencia ? (row: EmpresaSearchRow) => p.evidencia!.has(String(row.id)) : null)),
							estado: estadoLugar,
						}
					: undefined,
				config,
				!!ramas,
				{ embeber, alElegir: (ids) => (adelanto = pedirPruebas(ids, estadoLugar.respaldo)) }
			);
			const plan = planP ? await planP : null;
			return await responder(conEvidencia(grouped, plan, estadoLugar.respaldo), plan, estadoLugar.respaldo);
		}

		// Con "query": buscador híbrido de Fase MCP-7 (SQL estructurado + full-text + vectorial +
		// léxico, fusionados por RRF ponderado) - ver hybrid-search.ts para el diseño completo.
		// `resolvedPhrases` (de `resolve_search_intent`) SUMA conceptos - nunca reemplaza a
		// `query`. Bug real encontrado calibrando esta fase: "empresas de construccion en
		// maracaibo" -> el agente mandó query:"construccion" (la raíz correcta, REGLA UNICA) PERO
		// resolvedPhrases:["empresas de construcción en Maracaibo"] (la oración completa, con la
		// ciudad todavía pegada - resolve_search_intent no tiene forma de saber que "ciudad" ya se
		// extrajo aparte). Si resolvedPhrases reemplazaba a query, se perdía la raíz limpia que sí
		// encuentra a VINCCLER por substring (el caso de Fase MCP-4.9) - RRF es composicional,
		// sumar `query` como una frase más no tiene costo cuando ya coincide con resolvedPhrases,
		// y rescata la evidencia cuando no coincide.
		const phrases = Array.from(new Set([query, ...(frasesResueltas ?? [])]));
		// Fase 24: `computePhraseEvidence` reemplaza a `resolvePhraseEvidence` acá (mismas queries,
		// mismo costo - ver docblock de esa función) para poder derivar `directCompanyCount` de los
		// `namedLists` de la frase raíz (`phrases[0]` = `query`) sin una consulta aparte (antes
		// `countDirectMatches` volvía a golpear la BD solo para `structuredList`, y con una
		// definición de "directo" más angosta que la que ya usa DEBUG - ver `countDirectCompanies`).
		const phraseDetails = await Promise.all(phrases.map((phrase) => computePhraseEvidence(sql, env, phrase, { config, embeber })));
		const fusedEvidence = mergePhraseEvidence(phraseDetails.map((d) => d.result));
		const ranked = rankedIds(fusedEvidence);

		if (ranked.length === 0) {
			return await responder([], planP ? await planP : null);
		}

		const directCompanyCount = countDirectCompanies(phraseDetails[0].namedLists);
		const effectiveLimit = directCompanyCount > max ? exactMax : max;

		const candidateIds = ranked.map((r) => r.empresa_id);
		await fxP;
		const conditions = [sql`e.status_id = 1`, sql`e.id in ${sql(candidateIds)}`, ...structuredFilters()];
		const where = conditions.reduce((acc, c) => sql`${acc} and ${c}`);

		const todas = await sql<EmpresaSearchRow[]>`
			${empresaSelectAndJoins(sql)}
			where ${where}
		`;
		// TASK-0040: mismo filtro por lugar que el modo de dos grupos, antes del corte y con respaldo.
		const plan = planP ? await planP : null;
		let rows: EmpresaSearchRow[] = todas;
		if (plan?.acepta) {
			const enLugar = todas.filter(plan.acepta);
			if (enLugar.length) rows = enLugar;
			else estadoLugar.respaldo = true;
		}

		const evidenceByEmpresaId = new Map(ranked.map((r) => [r.empresa_id, r]));
		const tagged = rows
			.map((r) => {
				const evidence = evidenceByEmpresaId.get(r.id);
				return {
					row: {
						...r,
						match_type: evidence?.matchType ?? 'exact',
						matched_via: evidence?.matchedVia ?? '',
						// TASK-0013 (2026-11-09): declarado | similar | adicional - ver LIST_TIER.
						match_level: TIER_NAME[evidence?.tier ?? 3],
					},
					score: evidence?.score ?? 0,
					tier: evidence?.tier ?? 3,
				};
			})
			.sort(compareTierThenScore)
			.slice(0, effectiveLimit);

		if (!explain) {
			return await responder(conEvidencia(tagged.map((c) => c.row), plan, estadoLugar.respaldo), plan, estadoLugar.respaldo);
		}

		// TASK-0013: explicación por resultado, calculada DESPUÉS de ordenar y cortar - solo lee.
		const explanations = await buildExplanations(
			sql,
			phrases,
			phraseDetails,
			tagged.map((c) => String(c.row.id)),
			new Map(tagged.map((c) => [String(c.row.id), c.score]))
		);
		const withExplain = tagged.map((c) => ({ ...c.row, explain: explanations.get(String(c.row.id)) ?? null }));
		return await responder(conEvidencia(withExplain, plan, estadoLugar.respaldo), plan, estadoLugar.respaldo);
	} finally {
		await cerrar(sql, ctx);
	}
}

export function registerEmpresaTools(server: McpServer, env: Env, ctx?: ExecutionContext): void {
	server.registerTool(
		'search_empresas',
		{
			description:
				'Busca empresas afiliadas a la Cámara Petrolera de Venezuela. Requiere al menos un filtro ' +
				'(query, sector, ciudad o categoria_codigo) - no permite listar todas las empresas sin filtrar. ' +
				'"query" busca por nombre de empresa, servicio o sector en texto libre, y TAMBIÉN por ' +
				'certificaciones (ej. "ISO 9001"), áreas de sostenibilidad (ej. "reciclaje", "energías ' +
				'renovables") y experiencia en proyectos ejecutados (ej. "represas", "vialidad") - no hace ' +
				'falta ningún parámetro especial para esto, "query" ya lo resuelve todo junto. "ciudad" ' +
				'matchea ciudad o estado venezolano. "categoria_codigo" filtra por la taxonomía CPV nueva ' +
				'(con datos reales desde el 15 sep 2026, Fase 3/4 de taxonomía) - rara vez hace falta usarlo ' +
				'porque "query" en texto libre ya encuentra esas categorías automáticamente; reservarlo para ' +
				'cuando el usuario da un código CPV exacto o pide explícitamente navegar la taxonomía por código. ' +
				'"lugar" (TASK-0040) recibe el lugar tal como lo escribió el usuario: región petrolera (Faja, Lago, ' +
				'Occidente, Oriente, Centro, Centro Sur), campo, bloque, refinería o complejo (El Furrial, Junín 5, ' +
				'El Palito, Jose...), estado o ciudad. Regiones, campos e instalaciones se prueban con las experiencias ' +
				'de la empresa; estados y ciudades, con su sede. Con "lugar" la respuesta es {resultados, lugar}. ' +
				'Si antes llamaste a "resolve_search_intent" para esta misma consulta, pasá su resultado en ' +
				'"resolvedPhrases" (ver ese parámetro) - si te devolvió una pregunta de aclaración, no llames a ' +
				'esta tool todavía, respondé esa pregunta primero.',
			inputSchema: SEARCH_INPUT,
		},
		(args) => buscarEmpresas(env, args, undefined, ctx)
	);

	server.registerTool(
		'get_empresa',
		{
			description:
				'Devuelve la ficha completa de UNA empresa afiliada, por RIF exacto o por nombre (parcial). ' +
				'Requiere al menos uno de los dos parámetros. Si el nombre es ambiguo puede devolver varias ' +
				'coincidencias - en ese caso hay que pedirle al usuario que precise cuál. ' +
				'Con "id" (id interno estable, el que trae una tarjeta de resultados) devuelve esa empresa y tiene prioridad.',
			inputSchema: {
				id: z.number().int().positive().optional().describe('Id interno de la empresa (el de una tarjeta de resultados). Tiene prioridad'),
				rif: z.string().optional().describe('RIF exacto, ej. J070093501 (con o sin guiones/espacios/letra minúscula)'),
				nombre: z.string().optional().describe('Nombre o parte distintiva del nombre de la empresa'),
				comprobar: COMPROBAR_SCHEMA.optional().describe('TASK-0048: igual que en search_empresas'),
			},
		},
		async ({ id, rif, nombre, comprobar }) => {
			if (!id && !rif && !nombre) {
				return {
					content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Debe indicar id, rif o nombre.' }) }],
				};
			}

			const sql = getSql(env);

			try {
				// Misma normalizacion que Empresa::setRifAttribute() en Laravel: mayusculas, sin
				// guiones/espacios/simbolos - para que "j-07-040984-3"/"J070409843" matcheen igual.
				const normalizedRif = rif ? rif.toUpperCase().replace(/[^A-Z0-9]/g, '') : null;

				// TASK-0032: el id de una tarjeta identifica la empresa sin depender de cómo el agente reescriba
				// el nombre. Mismo criterio de pertenencia al Perfil de Afiliados que el resto (status_id = 1);
				// `chamber_empresa` (afiliaciones a OTRAS cámaras) no interviene.
				let rows = id
					? await sql`
						${empresaSelectAndJoins(sql)}
						where e.status_id = 1 and e.id = ${id}
						limit 1
					`
					: normalizedRif
					? await sql`
						${empresaSelectAndJoins(sql)}
						where e.status_id = 1 and e.rif = ${normalizedRif}
						limit 1
					`
					: await sql`
						${empresaSelectAndJoins(sql)}
						where e.status_id = 1 and unaccent(e.name) ilike unaccent(${'%' + nombre + '%'})
						order by e.name
						limit 5
					`;

				// Mismo fallback de tolerancia a errores de tipeo que search_empresas (ver docblock de
				// arriba) - solo aplica a busqueda por nombre, un RIF exacto no tiene "aproximado".
				if (rows.length === 0 && nombre && !id) {
					rows = await sql`
						${empresaSelectAndJoins(sql)}
						where e.status_id = 1 and word_similarity(unaccent(${nombre}), unaccent(e.name)) > 0.5
						order by e.name
						limit 5
					`;
				}

				// TASK-0032: siglas con o sin puntos ("ioed" frente a "I.O.E.D COMPANY"). Solo si lo anterior no
				// encontró nada: se comparan nombre y término sin signos de puntuación, conservando los espacios
				// para no unir palabras distintas. Lo que ya encontraba algo no cambia.
				const bare = nombre ? nombre.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim() : '';
				if (rows.length === 0 && nombre && !id && bare.length >= 3) {
					rows = await sql`
						${empresaSelectAndJoins(sql)}
						where e.status_id = 1
							and regexp_replace(regexp_replace(lower(unaccent(e.name)), '[^a-z0-9 ]', '', 'g'), '\\s+', ' ', 'g') like ${'%' + bare + '%'}
						order by e.name
						limit 5
					`;
				}

				if (rows.length === 0) {
					return {
						content: [
							{
								type: 'text' as const,
								text: JSON.stringify({ found: false, message: 'No se encontró ninguna empresa afiliada que coincida.' }),
							},
						],
					};
				}

				const salida = comprobar ? conComprobado(rows as unknown as { id: number }[], await comprobarCondiciones(sql, rows.map((r) => r.id), comprobar)) : rows;
				return { content: [{ type: 'text' as const, text: JSON.stringify(salida, null, 2) }] };
			} finally {
				await cerrar(sql, ctx);
			}
		}
	);
}
