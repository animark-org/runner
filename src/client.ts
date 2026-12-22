// Backend selection and the wire protocol. Parsing, linting and rendering all happen on the backend.
import { CODE_MESSAGE, commercialCode, refusal } from "./commercial";
import { CliError } from "./errors";
import { atLeast, type Catalog } from "./compat";

export const DEFAULT_LOCAL_URL = "http://127.0.0.1:8787";
export const CLOUD_MCP_URL = "https://www.animark.org/api/mcp";

export const BACKEND_MODES = ["auto", "local", "cloud"] as const;
export type BackendMode = (typeof BACKEND_MODES)[number];

export const FORMATS = ["svg", "png", "gif", "mp4"] as const;
export type Format = (typeof FORMATS)[number];
export type Theme = "light" | "dark";
/** Diagram themes the render service accepts: paper = light, paper-dark = dark (a `theme` line in the DSL still wins) */
export const RENDER_THEMES = ["paper", "paper-dark", "light", "dark"] as const;
export type RenderTheme = (typeof RENDER_THEMES)[number];
/** Locales of the local runner's render schema (animark-runner >= 1.1.0): they pick the CJK glyph set */
export const RENDER_LOCALES = ["en", "zh-CN", "zh-TW", "zh-HK", "ja"] as const;
export type RenderLocale = (typeof RENDER_LOCALES)[number];
/** The cloud's render_diagram takes only these two */
export const CLOUD_LOCALES: readonly RenderLocale[] = ["en", "zh-CN"];
export const COLOR_MODES = ["semantic", "literal"] as const;
export type ColorMode = (typeof COLOR_MODES)[number];

export interface Backend {
  kind: "local" | "cloud";
  /** origin of a local runner; unused for the cloud */
  baseUrl: string;
  mcpUrl: string;
  token?: string;
  /** what the local runner's /health reported when it was probed */
  health?: Health;
}

export interface Health {
  version?: string;
  formats?: string[];
  diagramTypes?: number;
}

export interface Env {
  ANIMARK_RUNNER_URL?: string;
  ANIMARK_RUNNER_TOKEN?: string;
  ANIMARK_API_KEY?: string;
  ANIMARK_ALLOW_INSECURE_HTTP?: string;
  [key: string]: string | undefined;
}

export interface Issue {
  severity: "error" | "warning" | "info";
  message: string;
  code?: string;
  line?: number;
  column?: number;
  /** style rules: how to resolve the finding, and where it is documented */
  fix?: string;
  docs?: string;
}

export interface RenderOptions {
  format: Format;
  theme?: RenderTheme;
  colorMode?: ColorMode;
  locale?: RenderLocale;
  scale?: number;
}

export interface ClientDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** stderr line; used for compatibility notices */
  notify?: (message: string) => void;
}

export interface ClientOptions {
  /** --timeout: seconds per request; the cloud is capped at CLOUD_TIMEOUT_MS whatever is asked */
  timeoutSeconds?: number;
}

const PROBE_TIMEOUT_MS = 1500;
/** the cloud answers within a minute and never gets more: it is a hard cap, --timeout can only lower it */
export const CLOUD_TIMEOUT_MS = 60_000;
/** local requests; SVG / PNG have no render limit on the runner, so a slow one is a queue */
export const LOCAL_TIMEOUT_MS = 180_000;
/**
 * local GIF / MP4: the runner's own limit reaches 600 s, a proxy needs 60 s more, and this timeout 30 s more than that
 * (docs/ALIGN_AUDIT.md 5.1)
 */
export const LOCAL_ENCODE_TIMEOUT_MS = 700_000;
const MAX_ATTEMPTS = 4;
const MAX_WAIT_MS = 65_000;
export const CLOUD_HINT = "Or use --backend cloud (no local image needed).";
export const START_HINT = "Start a local runner with `animark daemon start`, or set ANIMARK_API_KEY to allow the Animark cloud.";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function localBaseUrl(env: Env): string {
  const raw = env.ANIMARK_RUNNER_URL?.trim() || DEFAULT_LOCAL_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`ANIMARK_RUNNER_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CliError("ANIMARK_RUNNER_URL must use http or https");
  if (url.username || url.password) throw new CliError("ANIMARK_RUNNER_URL must not contain credentials; use ANIMARK_RUNNER_TOKEN");
  // the token travels in a header: clear text is accepted on loopback, or when the operator opts in
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname) && env.ANIMARK_ALLOW_INSECURE_HTTP !== "1") {
    throw new CliError(`ANIMARK_RUNNER_URL uses plain http to ${url.hostname}. Use https, or set ANIMARK_ALLOW_INSECURE_HTTP=1 for a trusted network.`);
  }
  return url.toString().replace(/\/+$/, "").replace(/\/api\/mcp$/, "");
}

/** The /health answer of an animark-runner, or undefined when nothing (or something else) answers. Older runners may omit every optional field. */
export async function readHealth(baseUrl: string, fetchImpl: typeof fetch): Promise<Health | undefined> {
  try {
    const res = await fetchImpl(`${baseUrl}/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "error" });
    const body = (await res.json()) as { status?: unknown; service?: unknown; version?: unknown; formats?: unknown; diagramTypes?: unknown };
    if (!(res.ok && body.status === "ok" && body.service === "animark-runner")) return undefined;
    return {
      ...(typeof body.version === "string" ? { version: body.version } : {}),
      ...(Array.isArray(body.formats) ? { formats: body.formats.filter((f): f is string => typeof f === "string") } : {}),
      ...(typeof body.diagramTypes === "number" ? { diagramTypes: body.diagramTypes } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function probe(baseUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  return (await readHealth(baseUrl, fetchImpl)) !== undefined;
}

/**
 * Diagram sources leave the machine only when the user says so: `--backend cloud`,
 * or `auto` with ANIMARK_API_KEY set and no local runner answering.
 */
export async function resolveBackend(mode: BackendMode, env: Env, deps: Pick<ClientDeps, "fetch">, notify: (message: string) => void = () => {}): Promise<Backend> {
  const baseUrl = localBaseUrl(env);
  const apiKey = env.ANIMARK_API_KEY?.trim();
  const local: Backend = { kind: "local", baseUrl, mcpUrl: `${baseUrl}/api/mcp`, token: env.ANIMARK_RUNNER_TOKEN?.trim() || undefined };
  const cloud: Backend = { kind: "cloud", baseUrl: new URL(CLOUD_MCP_URL).origin, mcpUrl: CLOUD_MCP_URL, token: apiKey || undefined };
  if (mode === "cloud") return cloud;
  const health = await readHealth(baseUrl, deps.fetch);
  if (health) return { ...local, health };
  if (mode === "local") throw new CliError(`No animark-runner answers at ${baseUrl}. Start one with \`animark daemon start\`.\n${CLOUD_HINT}`);
  if (apiKey) {
    notify(`animark: no local runner at ${baseUrl}, sending diagrams to ${cloud.baseUrl}`);
    return cloud;
  }
  throw new CliError(`No animark-runner answers at ${baseUrl} and no cloud credential is configured.\n${START_HINT}\n${CLOUD_HINT}`);
}

interface ToolResult {
  structuredContent?: Record<string, unknown>;
  content?: { type?: string; data?: string }[];
  isError?: boolean;
}

export const TIMEOUT_EXPLANATION = [
  "Three timeouts apply, from the inside out:",
  "  1. the runner's render limit (GIF / MP4 only): estimated from the frame count, at most 600 s, or fixed with ANIMARK_RUNNER_RENDER_TIMEOUT_MS on the runner (1000-600000);",
  "  2. the reverse proxy's read timeout (nginx proxy_read_timeout, Caddy response_header_timeout): keep it at least 60 s above 1 (660 s covers the maximum);",
  "  3. this command's timeout: keep it at least 30 s above 2. Raise it with --timeout <seconds>.",
  "Each one must be longer than the one inside it, or the outer one cuts the request off first.",
].join("\n");

export class RunnerClient {
  private nextId = 1;
  private readonly told = new Set<string>();
  private localeRejected = false;
  private styleSupport?: Promise<boolean>;

  constructor(
    readonly backend: Backend,
    private readonly deps: ClientDeps,
    private readonly options: ClientOptions = {},
  ) {}

  /** a stderr line, at most once per key and run */
  notifyOnce(key: string, message: string): void {
    if (this.told.has(key)) return;
    this.told.add(key);
    this.deps.notify?.(message);
  }

  /** Warns (once) when this local runner is known to be older than `minimum`; unknown versions pass silently */
  warnIfOlder(minimum: string, feature: string): void {
    const version = this.backend.health?.version;
    if (this.backend.kind !== "local" || version === undefined || atLeast(version, minimum) !== false) return;
    this.notifyOnce(`version:${feature}`, `animark: this runner is ${version}; ${feature} needs animark-runner ${minimum} or newer and is ignored by older ones. Update the runner image.`);
  }

  private timeoutMs(heavy: boolean): number {
    const requested = this.options.timeoutSeconds === undefined ? undefined : this.options.timeoutSeconds * 1000;
    if (this.backend.kind === "cloud") return Math.min(requested ?? CLOUD_TIMEOUT_MS, CLOUD_TIMEOUT_MS);
    return requested ?? (heavy ? LOCAL_ENCODE_TIMEOUT_MS : LOCAL_TIMEOUT_MS);
  }

  /** POST with bearer auth; waits out rate limits (429) and full queues (503). `heavy`: a GIF / MP4 export, which may run for minutes */
  private async post(url: string, body: string, heavy = false): Promise<Response> {
    const timeoutMs = this.timeoutMs(heavy);
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.deps.fetch(url, {
          method: "POST",
          // a redirect must not carry the Authorization header elsewhere
          redirect: "error",
          headers: {
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "User-Agent": "animark-cli",
            ...(this.backend.token ? { Authorization: `Bearer ${this.backend.token}` } : {}),
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (e instanceof Error && e.name === "TimeoutError") {
          const seconds = timeoutMs / 1000;
          if (this.backend.kind === "cloud") {
            throw new CliError(`${url} did not answer within ${seconds}s (the cloud allows at most ${CLOUD_TIMEOUT_MS / 1000}s per request). Try again, or render a smaller diagram, or use a local runner.`);
          }
          throw new CliError(`${url} did not answer within ${seconds}s.\n${TIMEOUT_EXPLANATION}`);
        }
        throw new CliError(`Cannot reach ${url} (${e instanceof Error ? e.message : String(e)})`);
      }
      if ((res.status === 429 || res.status === 503) && attempt < MAX_ATTEMPTS) {
        const seconds = Number(res.headers.get("retry-after"));
        await res.body?.cancel();
        await this.deps.sleep(Math.min(MAX_WAIT_MS, seconds > 0 ? seconds * 1000 : 1000 * 2 ** (attempt - 1)));
        continue;
      }
      if ([401, 402, 403, 429].includes(res.status)) {
        const message = refusal(res.status, await res.clone().text().catch(() => ""), this.backend.kind);
        if (message) throw new CliError(message);
      }
      return res;
    }
  }

  /** Forwards one JSON-RPC message unchanged (used by `animark mcp`) */
  async forward(message: unknown): Promise<unknown> {
    const res = await this.post(this.backend.mcpUrl, JSON.stringify(message));
    const text = await res.text();
    try {
      // error statuses of the endpoint still carry a JSON-RPC error object
      const reply = JSON.parse(text) as { jsonrpc?: unknown };
      if (reply.jsonrpc === "2.0") return reply;
    } catch {
      // fall through
    }
    throw new CliError(`${this.backend.mcpUrl} returned HTTP ${res.status} without a JSON-RPC response`);
  }

  /** The raw JSON-RPC answer of one `tools/call` */
  async request(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.forward({ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } });
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const reply = (await this.request(name, args)) as {
      result?: ToolResult;
      error?: { message?: string };
    };
    const code = commercialCode(JSON.stringify(reply.error ?? reply.result?.structuredContent?.error ?? ""));
    if (code && this.backend.kind === "cloud") throw new CliError(CODE_MESSAGE[code]);
    if (reply.error) throw new CliError(`The backend reported: ${reply.error.message ?? "unknown error"}`);
    if (!reply.result?.structuredContent || reply.result.isError) throw new CliError("The backend could not process the diagram");
    return reply.result;
  }

  async validate(dsl: string): Promise<Issue[]> {
    return (await this.validateDetailed(dsl)).issues;
  }

  /** `valid` is the parser's verdict; with `style`, style findings come back as issues of their own severity and do not change it */
  async validateDetailed(dsl: string, style = false): Promise<{ valid: boolean; issues: Issue[] }> {
    const data = (await this.callTool("validate_dsl", { dsl, ...(style ? { style: true } : {}) })).structuredContent ?? {};
    if (typeof data.valid !== "boolean") throw new CliError("The backend returned no validation verdict");
    const errors = toIssues(data.errors, "error");
    if (!data.valid && errors.length === 0) errors.push({ severity: "error", message: "The diagram is invalid" });
    return { valid: data.valid, issues: [...errors, ...toIssues(data.warnings, "warning", true)] };
  }

  /**
   * Whether validate_dsl takes `style`. Asked of the backend (tools/list), not guessed from a version number:
   * an older backend would drop the unknown field and answer "no warnings", which must not be read as a pass.
   */
  supportsStyle(): Promise<boolean> {
    this.styleSupport ??= (async () => {
      const reply = (await this.forward({ jsonrpc: "2.0", id: this.nextId++, method: "tools/list" })) as { result?: { tools?: { name?: string; inputSchema?: { properties?: Record<string, unknown> } }[] } };
      const tool = reply.result?.tools?.find((t) => t.name === "validate_dsl");
      return tool?.inputSchema?.properties?.style !== undefined;
    })();
    return this.styleSupport;
  }

  /** pin / chaos facts from the backend's list_diagram_types (MCP >= 2.1.0); undefined when it cannot provide them */
  async diagramCatalog(): Promise<Catalog | undefined> {
    try {
      const data = (await this.callTool("list_diagram_types", {})).structuredContent ?? {};
      const types = data.types;
      if (!Array.isArray(types) || types.length === 0) return undefined;
      const entries = types as { id?: unknown; pinMode?: unknown }[];
      // MCP 2.0.0 lists the types without capability data
      if (!entries.every((t) => typeof t.id === "string" && typeof t.pinMode === "string")) return undefined;
      return { types: entries.map((t) => t.id as string), pin: entries.filter((t) => t.pinMode === "2d").map((t) => t.id as string) };
    } catch {
      return undefined;
    }
  }

  /** version of the MCP server behind this backend (serverInfo of `initialize`), if it says */
  async mcpVersion(): Promise<string | undefined> {
    try {
      const reply = (await this.forward({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "animark-cli", version: "0" } },
      })) as { result?: { serverInfo?: { version?: unknown } } };
      const version = reply.result?.serverInfo?.version;
      return typeof version === "string" ? version : undefined;
    } catch {
      return undefined;
    }
  }

  async lint(dsl: string): Promise<Issue[]> {
    const data = (await this.callTool("lint_architecture", { dsl })).structuredContent ?? {};
    if (!Array.isArray(data.diagnostics)) throw new CliError("The backend returned no lint diagnostics");
    return (data.diagnostics as { ruleId?: string; severity?: string; message?: string; line?: number }[]).map((d) => ({
      severity: d.severity === "error" || d.severity === "warning" ? d.severity : "info",
      message: String(d.message ?? ""),
      ...(d.ruleId ? { code: d.ruleId } : {}),
      ...(typeof d.line === "number" ? { line: d.line } : {}),
    }));
  }

  async render(dsl: string, options: RenderOptions): Promise<Buffer> {
    return this.backend.kind === "local" ? this.renderLocal(dsl, options) : this.renderCloud(dsl, options);
  }

  private async renderLocal(dsl: string, { format, theme, colorMode, locale, scale }: RenderOptions): Promise<Buffer> {
    const heavy = format === "gif" || format === "mp4";
    const send = (withLocale: boolean) => this.post(`${this.backend.baseUrl}/render`, JSON.stringify({ dsl, format, theme, colorMode, locale: withLocale ? locale : undefined, scale }), heavy);
    let res = await send(locale !== undefined && !this.localeRejected);
    if (res.status === 400 && locale !== undefined && !this.localeRejected && /locale/i.test(await res.clone().text().catch(() => ""))) {
      // an older runner validates strictly and does not know the parameter: once without it, and the rest of the run too
      this.localeRejected = true;
      this.notifyOnce("locale", `animark: this runner does not accept a locale (it needs animark-runner 1.1.0 or newer); rendering without it`);
      res = await send(false);
    }
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const data = (await res.json().catch(() => ({}))) as { error?: string; errors?: unknown };
    const details = toIssues(data.errors, "error").map((i) => `\n  ${i.line ? `line ${i.line}: ` : ""}${i.message}`);
    throw new CliError(`${data.error ?? `HTTP ${res.status}`}${details.join("")}`, res.status === 422 ? 1 : 2);
  }

  private async renderCloud(dsl: string, { format, theme, colorMode, locale }: RenderOptions): Promise<Buffer> {
    if (format !== "svg" && format !== "png") throw new CliError(`${format} export needs a local runner (animark daemon start)`);
    if (locale !== undefined && !CLOUD_LOCALES.includes(locale)) throw new CliError(`The cloud renders only ${CLOUD_LOCALES.join(" or ")}; use a local runner for --locale ${locale}`);
    const { structuredContent: data = {}, content = [] } = await this.callTool("render_diagram", { dsl, ...(theme ? { theme } : {}), ...(colorMode ? { colorMode } : {}), ...(locale ? { locale } : {}) });
    if (data.valid !== true || typeof data.svg !== "string") {
      const details = toIssues(data.errors, "error").map((i) => `\n  ${i.line ? `line ${i.line}: ` : ""}${i.message}`);
      throw new CliError(`The diagram could not be rendered${details.join("")}`, 1);
    }
    if (format === "svg") return Buffer.from(data.svg, "utf8");
    // the cloud only offers its preview bitmap: its size is chosen by the service, not by --scale
    const png = content.find((c) => c.type === "image")?.data;
    if (!png) throw new CliError("The cloud did not return a PNG for this diagram; use a local runner or --format svg");
    return Buffer.from(png, "base64");
  }
}

const SEVERITIES = ["error", "warning", "info"] as const;

/** @param honorSeverity take the severity the backend gave (style rules use all three), `severity` being the default */
function toIssues(value: unknown, severity: Issue["severity"], honorSeverity = false): Issue[] {
  if (!Array.isArray(value)) return [];
  return (value as (Partial<Issue> | null)[])
    .filter((i): i is Partial<Issue> & { message: string } => typeof i?.message === "string")
    .map((i) => ({
      severity: honorSeverity && SEVERITIES.includes(i.severity as Issue["severity"]) ? (i.severity as Issue["severity"]) : severity,
      message: i.message,
      ...(i.code ? { code: i.code } : {}),
      ...(typeof i.line === "number" ? { line: i.line } : {}),
      ...(typeof i.column === "number" ? { column: i.column } : {}),
      ...(typeof i.fix === "string" ? { fix: i.fix } : {}),
      ...(typeof i.docs === "string" ? { docs: i.docs } : {}),
    }));
}
