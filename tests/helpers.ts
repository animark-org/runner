// In-memory backend and captured output, so the client can be tested on its own.
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { CliDeps } from "../src/cli";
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
}

/** DSL containing "BROKEN" is invalid; everything else parses */
export function fakeFetch(options: FakeBackend = {}, calls: Call[] = []): typeof fetch {
  return (async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      if (options.local === false) throw new TypeError("fetch failed");
      return Response.json({ status: "ok", service: "animark-runner" });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    if (url.endsWith("/render")) {
      if (String(body.dsl).includes("BROKEN")) return Response.json({ error: "The diagram could not be rendered", errors: [{ line: 2, message: "bad node" }] }, { status: 422 });
      return new Response(`${String(body.format)}:${String(body.dsl)}`);
    }
    const params = body.params as { name: string; arguments: { dsl: string } };
    const broken = params?.arguments.dsl.includes("BROKEN");
    const data =
      params?.name === "validate_dsl"
        ? { valid: !broken, errors: broken ? [{ line: 2, column: 3, code: "PARSE", message: "bad node" }] : [] }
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
