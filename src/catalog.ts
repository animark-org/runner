// Facts about the 40 diagram types. The lists come from catalog.generated.ts (`npm run sync-catalog`);
// a backend with MCP >= 2.1.0 supplies the same facts at run time (RunnerClient.diagramCatalog), and wins.
import { DIAGRAM_TYPES as GENERATED_TYPES, PIN_CURVED, PIN_ORTHOGONAL } from "./catalog.generated";
import type { Catalog } from "./compat";

export const DIAGRAM_TYPES: readonly string[] = GENERATED_TYPES;
export const PIN_TYPES: readonly string[] = [...PIN_CURVED, ...PIN_ORTHOGONAL].sort();
/** the fallback when the backend cannot say */
export const BUNDLED_CATALOG: Catalog = { types: DIAGRAM_TYPES, pin: PIN_TYPES };

/** First word of the first non-empty, non-comment line, lower-cased. */
export function diagramTypeOf(dsl: string): string | undefined {
  for (const raw of dsl.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("//") || line.startsWith("#")) continue;
    return line.split(/\s+/)[0]?.toLowerCase();
  }
  return undefined;
}

/** Advisory notes that never change an exit code: `@pin` only positions nodes in some of the types. */
export function pinNotice(dsl: string, catalog: Catalog = BUNDLED_CATALOG): string | undefined {
  const type = diagramTypeOf(dsl);
  if (!type || !catalog.types.includes(type) || catalog.pin.includes(type) || !/^\s*@pin\s/m.test(dsl)) return undefined;
  return `@pin is ignored in "${type}" diagrams. Remove the @pin lines, or use one of: ${[...catalog.pin].sort().join(", ")}.`;
}
