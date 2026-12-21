// TASK-0041: límite de frecuencia (binding [[ratelimits]] de Cloudflare). Sin dependencias, para probarlo con node.

/**
 * Límite de frecuencia de las rutas del panel. Una sola clave por ruta (el panel es un único servidor): si el token se
 * filtra, quien lo use no puede pasar del límite, y producción no se satura. Si el limitador falla o no existe (pruebas
 * locales), deja pasar: no debe romper el panel.
 */
export async function dentroDelLimite(limitador: { limit(o: { key: string }): Promise<{ success: boolean }> } | undefined, clave: string): Promise<boolean> {
	if (!limitador) return true;
	try {
		return (await limitador.limit({ key: clave })).success;
	} catch {
		return true;
	}
}
