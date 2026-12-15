// Facts about the 40 diagram types. The lists come from catalog.generated.ts (`npm run sync-catalog`).
import { DIAGRAM_TYPES as GENERATED_TYPES, PIN_CURVED, PIN_ORTHOGONAL } from "./catalog.generated";

export const DIAGRAM_TYPES: readonly string[] = GENERATED_TYPES;
export const PIN_TYPES: readonly string[] = [...PIN_CURVED, ...PIN_ORTHOGONAL].sort();

/** First word of the first non-empty, non-comment line, lower-cased. */
export function diagramTypeOf(dsl: string): string | undefined {
  for (const raw of dsl.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("//") || line.startsWith("#")) continue;
    return line.split(/\s+/)[0]?.toLowerCase();
  }
  return undefined;
}

/** Advisory notes that never change an exit code: `@pin` only positions nodes in 16 of the 40 types. */
export function pinNotice(dsl: string): string | undefined {
  const type = diagramTypeOf(dsl);
  if (!type || !DIAGRAM_TYPES.includes(type) || PIN_TYPES.includes(type) || !/^\s*@pin\s/m.test(dsl)) return undefined;
  return `@pin is ignored in "${type}" diagrams. Remove the @pin lines, or use one of: ${PIN_TYPES.join(", ")}.`;
}
