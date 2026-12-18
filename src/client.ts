// Backend selection and the wire protocol. Parsing, linting and rendering all happen on the backend.
import { CODE_MESSAGE, commercialCode, refusal } from "./commercial";
import { CliError } from "./errors";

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
export const RENDER_LOCALES = ["en", "zh-CN"] as const;
export type RenderLocale = (typeof RENDER_LOCALES)[number];
export const COLOR_MODES = ["semantic", "literal"] as const;
export type ColorMode = (typeof COLOR_MODES)[number];

export interface Backend {
  kind: "local" | "cloud";
  /** origin of a local runner; unused for the cloud */
  baseUrl: string;
  mcpUrl: string;
  token?: string;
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
}

const PROBE_TIMEOUT_MS = 1500;
/** the cloud answers within a minute; local GIF / MP4 exports may take longer */
export const CLOUD_TIMEOUT_MS = 60_000;
export const LOCAL_TIMEOUT_MS = 180_000;
const MAX_ATTEMPTS = 4;
const MAX_WAIT_MS = 65_000;
export const START_HINT = "Start a local runner with `animark daemon start`, or set ANIMARK_API_KEY to allow the AniMark cloud.";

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

export async function probe(baseUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${baseUrl}/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "error" });
    const body = (await res.json()) as { status?: unknown; service?: unknown };
    return res.ok && body.status === "ok" && body.service === "animark-runner";
  } catch {
    return false;
  }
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
  if (await probe(baseUrl, deps.fetch)) return local;
  if (mode === "local") throw new CliError(`No animark-runner answers at ${baseUrl}. Start one with \`animark daemon start\`.`);
  if (apiKey) {
    notify(`animark: no local runner at ${baseUrl}, sending diagrams to ${cloud.baseUrl}`);
    return cloud;
  }
  throw new CliError(`No animark-runner answers at ${baseUrl} and no cloud credential is configured.\n${START_HINT}`);
}

interface ToolResult {
  structuredContent?: Record<string, unknown>;
  content?: { type?: string; data?: string }[];
  isError?: boolean;
}

export class RunnerClient {
  private nextId = 1;

  constructor(
    readonly backend: Backend,
    private readonly deps: ClientDeps,
  ) {}

  /** POST with bearer auth; waits out rate limits (429) and full queues (503) */
  private async post(url: string, body: string): Promise<Response> {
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
          signal: AbortSignal.timeout(this.backend.kind === "cloud" ? CLOUD_TIMEOUT_MS : LOCAL_TIMEOUT_MS),
        });
      } catch (e) {
        if (e instanceof Error && e.name === "TimeoutError") {
          const seconds = (this.backend.kind === "cloud" ? CLOUD_TIMEOUT_MS : LOCAL_TIMEOUT_MS) / 1000;
          throw new CliError(`${url} did not answer within ${seconds}s. Try again, or render a smaller diagram.`);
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
    const data = (await this.callTool("validate_dsl", { dsl })).structuredContent ?? {};
    if (typeof data.valid !== "boolean") throw new CliError("The backend returned no validation verdict");
    const errors = toIssues(data.errors, "error");
    if (!data.valid && errors.length === 0) errors.push({ severity: "error", message: "The diagram is invalid" });
    return [...errors, ...toIssues(data.warnings, "warning")];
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
    const res = await this.post(`${this.backend.baseUrl}/render`, JSON.stringify({ dsl, format, theme, colorMode, locale, scale }));
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const data = (await res.json().catch(() => ({}))) as { error?: string; errors?: unknown };
    const details = toIssues(data.errors, "error").map((i) => `\n  ${i.line ? `line ${i.line}: ` : ""}${i.message}`);
    throw new CliError(`${data.error ?? `HTTP ${res.status}`}${details.join("")}`, res.status === 422 ? 1 : 2);
  }

  private async renderCloud(dsl: string, { format, theme, colorMode, locale }: RenderOptions): Promise<Buffer> {
    if (format !== "svg" && format !== "png") throw new CliError(`${format} export needs a local runner (animark daemon start)`);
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

function toIssues(value: unknown, severity: Issue["severity"]): Issue[] {
  if (!Array.isArray(value)) return [];
  return (value as (Partial<Issue> | null)[])
    .filter((i): i is Partial<Issue> & { message: string } => typeof i?.message === "string")
    .map((i) => ({
      severity,
      message: i.message,
      ...(i.code ? { code: i.code } : {}),
      ...(typeof i.line === "number" ? { line: i.line } : {}),
      ...(typeof i.column === "number" ? { column: i.column } : {}),
    }));
}
