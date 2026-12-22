// Release audit: exit codes, stdout / stderr split, secrets, path boundaries, commercial errors, package metadata.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { run } from "../src/cli";
import { diagramTypeOf, DIAGRAM_TYPES, pinNotice, PIN_TYPES } from "../src/catalog";
import { CLOUD_MCP_URL, localBaseUrl, resolveBackend, RunnerClient } from "../src/client";
import { PRICING_URL } from "../src/commercial";
import { expandInputs } from "../src/files";
import { redact } from "../src/redact";
import { fakeFetch, makeDeps, tree, type Call } from "./helpers";

const DSL = "flowchart\na -> b";
const root = path.resolve(__dirname, "..");
const KEY = "amk_live_abcdef1234567890";

const cloud = (fetch: typeof globalThis.fetch) => new RunnerClient({ kind: "cloud", baseUrl: "https://www.animark.org", mcpUrl: CLOUD_MCP_URL, token: KEY }, { fetch, sleep: async () => {} });
const status = (code: number, body = "") => (async () => new Response(body, { status: code })) as unknown as typeof globalThis.fetch;

describe("exit codes and stream separation", () => {
  it("0 passed, 1 diagram failed, 2 usage / configuration", async () => {
    const dir = await tree({ "ok.amk": DSL, "bad.amk": "BROKEN" });
    expect(await run(["validate", "ok.amk"], makeDeps(dir).deps)).toBe(0);
    expect(await run(["validate", "bad.amk"], makeDeps(dir).deps)).toBe(1);
    expect(await run(["validate", "missing.amk"], makeDeps(dir).deps)).toBe(2);
    expect(await run(["validate", "ok.amk"], makeDeps(dir, { fetch: fakeFetch({ local: false }) }).deps)).toBe(2);
  });

  it("--json writes exactly one JSON document to stdout; progress and warnings go to stderr", async () => {
    const dir = await tree({ "a.amk": "gantt\n@pin t1 10,20\n", "b.amk": DSL });
    const { deps, out, err } = makeDeps(dir, { fetch: fakeFetch({ local: false }), env: { ANIMARK_API_KEY: KEY } });
    expect(await run(["lint", "*.amk", "--json", "--backend", "auto"], deps)).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0])).toMatchObject({ passed: true, errors: 0, warnings: 0 });
    expect(err.join("\n")).toContain("no local runner");
    expect(err.join("\n")).toContain('a.amk: notice: @pin is ignored in "gantt"');
    expect(err.join("\n")).not.toContain(KEY);
  });

  it("--json conflicts with --format text", async () => {
    const { deps, err } = makeDeps(await tree({ "a.amk": DSL }));
    expect(await run(["validate", "a.amk", "--json", "--format", "text"], deps)).toBe(2);
    expect(err.join("\n")).toContain("conflicts");
  });

  it("a bare `animark` prints its usage to stderr", async () => {
    const { deps, out, err } = makeDeps(".");
    expect(await run([], deps)).toBe(2);
    expect(out).toEqual([]);
    expect(err[0]).toContain("Usage:");
  });
});

describe("@pin notice (generated catalog)", () => {
  it("knows 40 types, 16 of which support @pin", () => {
    expect(DIAGRAM_TYPES).toHaveLength(40);
    expect(PIN_TYPES).toHaveLength(16);
    expect(PIN_TYPES.every((t) => DIAGRAM_TYPES.includes(t))).toBe(true);
  });

  it("only warns for known types without @pin support, and never blocks", async () => {
    expect(diagramTypeOf("// c\n\n  Gantt title x")).toBe("gantt");
    expect(pinNotice("gantt\n  @pin a 1,2")).toContain(PIN_TYPES.join(", "));
    expect(pinNotice("flowchart\n@pin a 1,2")).toBeUndefined();
    expect(pinNotice("gantt\na -> b")).toBeUndefined();
    expect(pinNotice("unknowntype\n@pin a 1,2")).toBeUndefined();
    const dir = await tree({ "a.amk": "gantt\n@pin a 1,2" });
    const { deps, err } = makeDeps(dir);
    expect(await run(["lint", "a.amk", "--fail-on", "warning"], deps)).toBe(0);
    expect(err.join("\n")).toContain("notice");
  });
});

describe("secrets never reach the logs", () => {
  it("redact masks amk_ keys, Bearer tokens and the configured values", () => {
    expect(redact(`key ${KEY} and Authorization: Bearer abc.def-123`)).toBe("key *** and Authorization: Bearer ***");
    expect(redact("token is hunter2-secret", ["hunter2-secret"])).toBe("token is ***");
    expect(redact("short", ["abc"])).toBe("short");
  });

  it("errors from the backend that echo the key are masked", async () => {
    const fetch = (async (url: string) =>
      String(url).endsWith("/health")
        ? Response.json({ status: "ok", service: "animark-runner" })
        : Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: `bad credential ${KEY}` } })) as unknown as typeof globalThis.fetch;
    const { deps, err } = makeDeps(await tree({ "a.amk": DSL }), { fetch, env: { ANIMARK_API_KEY: KEY } });
    expect(await run(["validate", "a.amk"], deps)).toBe(2);
    expect(err.join("\n")).toContain("bad credential ***");
    expect(err.join("\n")).not.toContain("abcdef1234567890");
  });

  it("sends the key only to the cloud, over the default https endpoint", async () => {
    expect(CLOUD_MCP_URL).toBe("https://www.animark.org/api/mcp");
    const calls: Call[] = [];
    const dir = await tree({ "a.amk": DSL });
    const { deps } = makeDeps(dir, { fetch: fakeFetch({}, calls), env: { ANIMARK_API_KEY: KEY } });
    await run(["validate", "a.amk", "--backend", "cloud"], deps);
    expect(calls[0].url).toBe(CLOUD_MCP_URL);
    expect(calls[0].headers.Authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("transport boundary", () => {
  it("refuses plain http beyond loopback unless opted in, and credentials in the URL", () => {
    expect(localBaseUrl({ ANIMARK_RUNNER_URL: "http://localhost:9000" })).toBe("http://localhost:9000");
    expect(localBaseUrl({ ANIMARK_RUNNER_URL: "https://runner.corp:443" })).toContain("https://runner.corp");
    expect(() => localBaseUrl({ ANIMARK_RUNNER_URL: "http://runner.lan:8787" })).toThrow("plain http");
    expect(localBaseUrl({ ANIMARK_RUNNER_URL: "http://runner.lan:8787", ANIMARK_ALLOW_INSECURE_HTTP: "1" })).toBe("http://runner.lan:8787");
    expect(() => localBaseUrl({ ANIMARK_RUNNER_URL: "https://user:pw@runner.corp" })).toThrow("credentials");
  });

  it("never follows a redirect with the Authorization header", async () => {
    const fetch = vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }));
    await cloud(fetch as unknown as typeof globalThis.fetch).forward({});
    expect((fetch.mock.calls as unknown as [string, RequestInit][])[0][1]).toMatchObject({ redirect: "error" });
    await expect(resolveBackend("cloud", {}, { fetch: fetch as unknown as typeof globalThis.fetch })).resolves.toMatchObject({ mcpUrl: CLOUD_MCP_URL });
  });
});

describe("directory boundary", () => {
  it("ignores *.amk symlinks that point outside the directory or pattern", async () => {
    const dir = await tree({ "docs/a.amk": DSL, "secret/passwd.txt": "root:x" });
    await symlink(path.join(dir, "secret/passwd.txt"), path.join(dir, "docs/leak.amk"));
    const viaDir = await expandInputs(["docs"], dir);
    const viaGlob = await expandInputs(["docs/*.amk"], dir);
    for (const result of [viaDir, viaGlob]) expect(result.files.map((f) => path.basename(f.path))).toEqual(["a.amk"]);
  });

  it("refuses to write an output through a symlinked subdirectory", async () => {
    const dir = await tree({ "docs/sub/a.amk": DSL });
    await mkdir(path.join(dir, "out"));
    await mkdir(path.join(dir, "elsewhere"));
    await symlink(path.join(dir, "elsewhere"), path.join(dir, "out/sub"));
    const { deps, err } = makeDeps(dir);
    expect(await run(["render", "docs", "-o", "out"], deps)).toBe(2);
    expect(err.join("\n")).toContain("is outside");
    expect(existsSync(path.join(dir, "elsewhere/a.svg"))).toBe(false);
  });

  it("still renders into a not yet existing output directory", async () => {
    const dir = await tree({ "docs/sub/a.amk": DSL });
    expect(await run(["render", "docs", "-o", "build/new"], makeDeps(dir).deps)).toBe(0);
    expect(await readFile(path.join(dir, "build/new/sub/a.svg"), "utf8")).toBe(`svg:${DSL}`);
  });
});

describe("batch pacing", () => {
  it("sends one request at a time", async () => {
    const dir = await tree({ "a.amk": DSL, "b.amk": DSL, "c.amk": DSL });
    let active = 0;
    let peak = 0;
    const inner = fakeFetch();
    const fetch = (async (url: string, init: RequestInit) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return inner(url, init);
    }) as unknown as typeof globalThis.fetch;
    expect(await run(["validate", "*.amk"], makeDeps(dir, { fetch }).deps)).toBe(0);
    expect(peak).toBe(1);
  });
});

describe("commercial errors", () => {
  it.each([
    [401, "", "ANIMARK_API_KEY"],
    [402, "", PRICING_URL],
    [403, "", "ANIMARK_API_KEY"],
    [403, '{"error":{"code":"TEAM_SUBSCRIPTION_REQUIRED"}}', PRICING_URL],
    [402, '{"error":{"code":"FREE_PROJECT_LIMIT_REACHED"}}', "project limit"],
  ])("cloud HTTP %i %s points to: %s", async (code, body, expected) => {
    await expect(cloud(status(code, body)).forward({})).rejects.toThrow(expected);
  });

  it("says on a cloud 401 where to generate a new token", async () => {
    await expect(cloud(status(401)).forward({})).rejects.toThrow("avatar menu → API Token, or at https://www.animark.org/settings/tokens");
  });

  it("explains an exhausted 429 retry budget", async () => {
    const sleep = vi.fn(async () => {});
    const client = new RunnerClient({ kind: "cloud", baseUrl: "https://www.animark.org", mcpUrl: CLOUD_MCP_URL }, { fetch: status(429), sleep });
    await expect(client.forward({})).rejects.toThrow(`rate limiting`);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("maps commercial codes inside a tool result, and a local 401 to the runner token", async () => {
    const reply = { jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent: { error: { code: "FREE_PROJECT_LIMIT_REACHED" } } } };
    const fetch = (async () => Response.json(reply)) as unknown as typeof globalThis.fetch;
    await expect(cloud(fetch).validate("flowchart")).rejects.toThrow(PRICING_URL);
    const local = new RunnerClient({ kind: "local", baseUrl: "http://127.0.0.1:8787", mcpUrl: "http://127.0.0.1:8787/api/mcp" }, { fetch: status(401), sleep: async () => {} });
    await expect(local.forward({})).rejects.toThrow("ANIMARK_RUNNER_TOKEN");
  });

  it("reports the 60s cloud timeout", async () => {
    const fetch = (async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof globalThis.fetch;
    await expect(cloud(fetch).forward({})).rejects.toThrow("within 60s");
  });
});

describe("package", () => {
  it("has the 1.0.1 release metadata", () => {
    expect(pkg).toMatchObject({ name: "@animark-org/runner", version: "1.1.0", homepage: "https://www.animark.org", bin: { animark: "dist/cli.js" } });
    expect(pkg.repository.url).toContain("animark-org/runner");
    expect(pkg.files).not.toEqual(expect.arrayContaining(["src", "scripts", "tests"]));
    expect(pkg.scripts["sync-catalog"]).toContain("sync-catalog.mjs");
    expect(pkg.scripts["check-catalog"]).toContain("--check");
    // node:fs `glob` is stable from 22.17: a lower floor would crash on first use
    expect(pkg.engines.node).toBe(">=22.17");
  });

  it("documents 1.0.1 and the current endpoint", () => {
    expect(readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toContain("## 1.0.1");
    const readme = readFileSync(path.join(root, "README.md"), "utf8");
    expect(readme).toContain("https://www.animark.org/api/mcp");
    expect(readme).toContain("ANIMARK_API_KEY");
  });

  it("is executable and carries its shebang once built", () => {
    execFileSync(process.execPath, [path.join(root, "build.mjs")], { stdio: "pipe" });
    const cli = path.join(root, "dist/cli.js");
    expect(readFileSync(cli, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    if (process.platform !== "win32") expect(statSync(cli).mode & 0o111).toBe(0o111);
  }, 60_000);

  it("never leaves a localhost or preview endpoint in the cloud path", () => {
    const client = readFileSync(path.join(root, "src/client.ts"), "utf8");
    expect(client).not.toMatch(/vercel\.app|animark\.dev|staging|ngrok/);
    expect(client.match(/https?:\/\/[^\s"'`)]+/g)?.filter((u) => !/127\.0\.0\.1|animark\.org/.test(u))).toEqual([]);
  });
});

describe("catalog guard against animark-web", () => {
  const web = path.resolve(process.env.ANIMARK_WEB_DIR ?? path.join(root, "..", "animark-web"));
  const manifest = path.join(web, "src/diagrams/diagrams-manifest.json");
  const script = path.join(root, "scripts/sync-catalog.mjs");

  it.skipIf(!existsSync(manifest))("src/catalog.generated.ts matches diagrams-manifest.json", () => {
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe", env: { ...process.env, ANIMARK_WEB_DIR: web } })).not.toThrow();
  });

  it("exits 2 on an unsupported schemaVersion or a bad edgeStyle, and 1 on drift", async () => {
    const exit = (dir: string) => {
      try {
        execFileSync(process.execPath, [script, "--check"], { stdio: "pipe", env: { ...process.env, ANIMARK_WEB_DIR: dir } });
        return 0;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    const fake = async (manifestJson: unknown) => {
      const dir = await tree({});
      await mkdir(path.join(dir, "src/diagrams"), { recursive: true });
      await writeFile(path.join(dir, "src/diagrams/diagrams-manifest.json"), JSON.stringify(manifestJson));
      return dir;
    };
    expect(exit(await tree({}))).toBe(2);
    expect(exit(await fake({ schemaVersion: 2, diagrams: [] }))).toBe(2);
    expect(exit(await fake({ schemaVersion: 1, diagrams: [{ id: "x", pinMode: "2d", edgeStyle: "wavy" }] }))).toBe(2);
    expect(exit(await fake({ schemaVersion: 1, diagrams: [{ id: "x", pinMode: "none", edgeStyle: null }] }))).toBe(1);
  });
});
