/** Hand-written types for the AI key check, so the guard tests can call it. */
/** The secret names a Worker needs for the route its wrangler.jsonc names. */
export function needed(config: string): string[];
/** Those of them that are not among the Worker's secret names. */
export function missing(config: string, names: string[]): string[];
