// In-memory backend and captured output, so the client can be tested on its own.
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { CliDeps } from "../src/cli";
import { DIAGRAM_TYPES, PIN_CURVED, PIN_ORTHOGONAL } from "../src/catalog.generated";
import type { DockerResult } from "../src/daemon";

export async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "animark-cli-"));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

export interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface FakeBackend {
  local?: boolean;
  diagnostics?: { ruleId: string; severity: string; message: string; line?: number }[];
  /** what /health reports as `version` (default: nothing, like a runner that predates it) */
  version?: string;
  /** /health `formats` */
  formats?: string[];
  /** false: an older MCP whose validate_dsl has no `style` and silently drops it (default true) */
  style?: boolean;
  /** warnings validate_dsl returns when it is called with style:true */
  styleWarnings?: Record<string, unknown>[];
  /** an old strict runner: /render answers 400 when the body has a locale */
  rejectLocale?: boolean;
  /** list_diagram_types: the full capability data (default), a three-type excerpt, the 2.0.0 shape without capability data, or an error */
  catalog?: "full" | "capabilities" | "legacy" | "error";
  mcpVersion?: string;
}

/** the facts catalog.generated.ts holds, in the shape list_diagram_types answers */
const FULL_TYPES = DIAGRAM_TYPES.map((id) => ({ id, pinMode: [...PIN_CURVED, ...PIN_ORTHOGONAL].includes(id as never) ? "2d" : "none" }));
const CAPABILITY_TYPES = [
  { id: "architecture", pinMode: "2d", edgeStyle: "curved" },
  { id: "flowchart", pinMode: "none" },
  { id: "mindmap", pinMode: "none" },
];

/** DSL containing "BROKEN" is invalid; everything else parses */
export function fakeFetch(options: FakeBackend = {}, calls: Call[] = []): typeof fetch {
  return (async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      if (options.local === false) throw new TypeError("fetch failed");
      return Response.json({ status: "ok", service: "animark-runner", ...(options.version ? { version: options.version } : {}), ...(options.formats ? { formats: options.formats } : {}) });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    if (url.endsWith("/render")) {
      if (options.rejectLocale && body.locale !== undefined) return Response.json({ error: "Invalid request: locale is not allowed" }, { status: 400 });
      if (String(body.dsl).includes("BROKEN")) return Response.json({ error: "The diagram could not be rendered", errors: [{ line: 2, message: "bad node" }] }, { status: 422 });
      return new Response(`${String(body.format)}:${String(body.dsl)}`);
    }
    if (body.method === "tools/list") {
      const properties = options.style === false ? { dsl: {} } : { dsl: {}, style: {} };
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "validate_dsl", inputSchema: { properties } }] } });
    }
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "animark", version: options.mcpVersion ?? "2.1.0" } } });
    const params = body.params as { name: string; arguments: { dsl: string; style?: boolean } };
    if (params?.name === "list_diagram_types") {
      if (options.catalog === "error") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "boom" } });
      const types = options.catalog === "legacy" ? FULL_TYPES.map(({ id }) => ({ id })) : options.catalog === "capabilities" ? CAPABILITY_TYPES : FULL_TYPES;
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { count: types.length, types } } });
    }
    const broken = params?.arguments.dsl.includes("BROKEN");
    const data =
      params?.name === "validate_dsl"
        ? {
            valid: !broken,
            errors: broken ? [{ line: 2, column: 3, code: "PARSE", message: "bad node" }] : [],
            // an old backend drops the unknown `style` field and answers as if it was never sent
            ...(params.arguments.style && options.style !== false ? { warnings: options.styleWarnings ?? [] } : {}),
          }
        : params?.name === "lint_architecture"
          ? { diagnostics: options.diagnostics ?? [] }
          : { valid: !broken, svg: "<svg/>" };
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: data, content: [{ type: "image", data: Buffer.from("PNG").toString("base64") }] } });
  }) as unknown as typeof fetch;
}

export function makeDeps(cwd: string, overrides: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    env: {},
    cwd,
    fetch: fakeFetch(),
    sleep: async () => {},
    docker: async (): Promise<DockerResult> => ({ code: 0, stdout: "", stderr: "" }),
    log: { out: (l) => out.push(l), err: (l) => err.push(l) },
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    signal: () => new AbortController().signal,
    ...overrides,
  };
  return { deps, out, err };
}
