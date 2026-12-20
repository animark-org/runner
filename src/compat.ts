// Version arithmetic and the shared shape of the diagram catalog.

export interface Catalog {
  /** every diagram type id */
  types: readonly string[];
  /** the types where `@pin` positions nodes */
  pin: readonly string[];
}

/** [major, minor, patch] of a plain semver ("1.2.0", "v1.2.0-rc.1"); undefined for "dev" and anything else */
export function parseVersion(version: string): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** true / false, or undefined when either side is not a version (a dev build is never judged) */
export function atLeast(version: string, minimum: string): boolean | undefined {
  const a = parseVersion(version);
  const b = parseVersion(minimum);
  if (!a || !b) return undefined;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/** Language of the diagram text the render service draws itself. LC_ALL wins over LANG; any zh* is zh-CN, everything else en. */
export function inferLocale(env: Record<string, string | undefined>): "en" | "zh-CN" {
  const raw = env.LC_ALL?.trim() || env.LANG?.trim() || "";
  return /^zh/i.test(raw) ? "zh-CN" : "en";
}

/** Oldest animark-runner whose /render knows --theme, --color-mode and --locale (docs/ALIGN_AUDIT.md 5.2) */
export const MIN_RUNNER_RENDER_OPTIONS = "1.1.0";
/** The MCP server that carries `validate_dsl` style:true and list_diagram_types capability data */
export const MIN_MCP_CAPABILITIES = "2.1.0";
