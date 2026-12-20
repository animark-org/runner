// Batch 15b: lint --style, --locale, --timeout, version compatibility, backend catalog.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli";
import { BUNDLED_CATALOG, pinNotice } from "../src/catalog";
import { atLeast, inferLocale, parseVersion } from "../src/compat";
import { CLOUD_MCP_URL, LOCAL_ENCODE_TIMEOUT_MS, LOCAL_TIMEOUT_MS, RENDER_LOCALES, RunnerClient, resolveBackend, type Backend } from "../src/client";
import { exitCodeFor } from "../src/check";
import { fakeFetch, makeDeps, tree, type Call, type FakeBackend } from "./helpers";

const DSL = "flowchart\nA --> B\n";
const styleWarnings = [
  { code: "no-literal-color", severity: "warning", line: 3, column: 1, message: "literal colour", fix: "use a semantic colour", docs: "https://www.animark.org/docs/style" },
  { code: "prefer-short-labels", severity: "info", line: 2, message: "long label" },
  { code: "max-particle-edges", severity: "error", line: 4, message: "too many particle edges", fix: "remove edges" },
];

async function cli(argv: string[], files: Record<string, string>, backend: FakeBackend = {}, env: Record<string, string> = {}) {
  const root = await tree(files);
  const calls: Call[] = [];
  const { deps, out, err } = makeDeps(root, { fetch: fakeFetch(backend, calls), env });
  const code = await run(argv, deps);
  return { code, out, err, calls, root };
}
const toolNames = (calls: Call[]) => calls.map((c) => (c.body.params as { name?: string } | undefined)?.name ?? String(c.body.method));

afterEach(() => vi.restoreAllMocks());

describe("lint --style", () => {
  it("sends style:true to validate_dsl and maps severities, in text", async () => {
    const r = await cli(["lint", "a.animark", "--style"], { "a.animark": DSL }, { styleWarnings });
    const validate = r.calls.find((c) => (c.body.params as { name?: string } | undefined)?.name === "validate_dsl")!;
    expect((validate.body.params as { arguments: unknown }).arguments).toEqual({ dsl: DSL, style: true });
    expect(r.out).toEqual([
      "a.animark:3:1: warning [no-literal-color] literal colour (fix: use a semantic colour)",
      "a.animark:2: info [prefer-short-labels] long label",
      "a.animark:4: error [max-particle-edges] too many particle edges (fix: remove edges)",
      "1 file(s): 1 error(s), 1 warning(s), 1 info",
    ]);
    expect(r.code).toBe(1);
  });

  it("keeps fix and docs in --json and counts every severity", async () => {
    const r = await cli(["lint", "a.animark", "--style", "--json", "--fail-on", "none"], { "a.animark": DSL }, { styleWarnings });
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out[0]);
    expect(report).toMatchObject({ passed: true, errors: 1, warnings: 1, infos: 1, style: true });
    expect(report.files[0].issues).toEqual([
      { severity: "warning", code: "no-literal-color", line: 3, column: 1, message: "literal colour", fix: "use a semantic colour", docs: "https://www.animark.org/docs/style" },
      { severity: "info", code: "prefer-short-labels", line: 2, message: "long label" },
      { severity: "error", code: "max-particle-edges", line: 4, message: "too many particle edges", fix: "remove edges" },
    ]);
  });

  it("--fail-on applies to style findings: info never fails, warning does at --fail-on warning only", async () => {
    const warn = [styleWarnings[0]];
    const info = [styleWarnings[1]];
    expect((await cli(["lint", "a.animark", "--style"], { "a.animark": DSL }, { styleWarnings: warn })).code).toBe(0);
    expect((await cli(["lint", "a.animark", "--style", "--fail-on", "warning"], { "a.animark": DSL }, { styleWarnings: warn })).code).toBe(1);
    expect((await cli(["lint", "a.animark", "--style", "--fail-on", "warning"], { "a.animark": DSL }, { styleWarnings: info })).code).toBe(0);
    expect(exitCodeFor([{ file: "a", issues: [{ severity: "info", message: "x" }] }], "warning")).toBe(0);
  });

  it("a style error does not stop the architecture lint; a parse error does", async () => {
    const styled = await cli(["lint", "a.animark", "--style"], { "a.animark": DSL }, { styleWarnings: [styleWarnings[2]] });
    expect(toolNames(styled.calls)).toContain("lint_architecture");
    const broken = await cli(["lint", "a.animark", "--style"], { "a.animark": "BROKEN\n" }, { styleWarnings });
    expect(toolNames(broken.calls)).not.toContain("lint_architecture");
  });

  it("without --style nothing changes: no tools/list, no style field", async () => {
    const r = await cli(["lint", "a.animark"], { "a.animark": DSL }, { styleWarnings });
    expect(toolNames(r.calls)).toEqual(["validate_dsl", "lint_architecture"]);
    expect((r.calls[0].body.params as { arguments: unknown }).arguments).toEqual({ dsl: DSL });
    expect(r.out.at(-1)).toBe("1 file(s): 0 error(s), 0 warning(s)");
  });

  it("an old backend: one notice naming the minimum version, plain checks only, exit code unchanged", async () => {
    const files = { "a.animark": DSL, "b.animark": DSL };
    const old = await cli(["lint", ".", "--style", "--json"], files, { style: false, styleWarnings });
    expect(old.err.filter((l) => l.includes("--style"))).toHaveLength(1);
    expect(old.err.join("\n")).toContain("MCP 2.1.0");
    expect(old.calls.every((c) => !JSON.stringify(c.body).includes('"style":true'))).toBe(true);
    expect(JSON.parse(old.out[0])).toMatchObject({ passed: true, style: false, errors: 0 });
    const plain = await cli(["lint", ".", "--json"], files, { style: false });
    expect(old.code).toBe(plain.code);
  });

  it("the old-backend notice stays off stdout in text mode", async () => {
    const r = await cli(["lint", "a.animark", "--style"], { "a.animark": DSL }, { style: false });
    expect(r.out.join("\n")).not.toContain("needs a backend");
    expect(r.err.some((l) => l.includes("needs a backend with MCP 2.1.0"))).toBe(true);
  });

  it("is refused outside lint", async () => {
    const r = await cli(["validate", "a.animark", "--style"], { "a.animark": DSL });
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("animark lint");
  });
});

describe("--locale", () => {
  it("accepts the five locales of the server schema", () => {
    expect([...RENDER_LOCALES]).toEqual(["en", "zh-CN", "zh-TW", "zh-HK", "ja"]);
  });

  it.each(["en", "zh-CN", "zh-TW", "zh-HK", "ja"])("sends %s to a local runner", async (locale) => {
    const r = await cli(["render", "a.animark", "--locale", locale], { "a.animark": DSL });
    expect(r.code).toBe(0);
    expect(r.calls[0].body.locale).toBe(locale);
  });

  it("rejects values outside the list", async () => {
    const r = await cli(["render", "a.animark", "--locale", "fr"], { "a.animark": DSL });
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("en, zh-CN, zh-TW, zh-HK, ja");
  });

  it("infers from LC_ALL, then LANG: zh* is zh-CN, everything else en", () => {
    expect(inferLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(inferLocale({ LANG: "zh_TW.UTF-8" })).toBe("zh-CN");
    expect(inferLocale({ LANG: "ja_JP.UTF-8" })).toBe("en");
    expect(inferLocale({ LANG: "zh_CN.UTF-8", LC_ALL: "en_US.UTF-8" })).toBe("en");
    expect(inferLocale({ LC_ALL: "", LANG: "zh_CN" })).toBe("zh-CN");
    expect(inferLocale({ LANG: "C" })).toBe("en");
    expect(inferLocale({})).toBe("en");
  });

  it("is sent when not passed, inferred from the environment", async () => {
    expect((await cli(["render", "a.animark"], { "a.animark": DSL }, {}, { LANG: "zh_CN.UTF-8" })).calls[0].body.locale).toBe("zh-CN");
    expect((await cli(["render", "a.animark"], { "a.animark": DSL }, {}, { LANG: "fr_FR.UTF-8" })).calls[0].body.locale).toBe("en");
    expect((await cli(["render", "a.animark", "--locale", "ja"], { "a.animark": DSL }, {}, { LANG: "zh_CN.UTF-8" })).calls[0].body.locale).toBe("ja");
  });

  it("an old runner that rejects it: retried once without locale, one notice, and later files skip it", async () => {
    const r = await cli(["render", ".", "--format", "svg"], { "a.animark": DSL, "b.animark": DSL, "c.animark": DSL }, { rejectLocale: true });
    expect(r.code).toBe(0);
    const renders = r.calls.filter((c) => c.url.endsWith("/render"));
    // a: with, again without; b and c: without, no probing request
    expect(renders.map((c) => c.body.locale)).toEqual(["en", undefined, undefined, undefined]);
    expect(r.err.filter((l) => l.includes("does not accept a locale"))).toHaveLength(1);
  });

  it("a 400 that is about something else is not retried", async () => {
    const fetch = (async (input: string, init: RequestInit = {}) => {
      if (String(input).endsWith("/health")) return Response.json({ status: "ok", service: "animark-runner" });
      void init;
      return Response.json({ error: "Invalid scale" }, { status: 400 });
    }) as unknown as typeof globalThis.fetch;
    const { deps, err } = makeDeps(await tree({ "a.animark": DSL }), { fetch });
    expect(await run(["render", "a.animark"], deps)).toBe(2);
    expect(err.join("\n")).toContain("Invalid scale");
  });

  it("the cloud renders only en and zh-CN", async () => {
    const cloud = await cli(["render", "a.animark", "--backend", "cloud", "--locale", "ja"], { "a.animark": DSL });
    expect(cloud.code).toBe(2);
    expect(cloud.err.join("\n")).toContain("en or zh-CN");
    const ok = await cli(["render", "a.animark", "--backend", "cloud", "--locale", "zh-CN"], { "a.animark": DSL });
    expect(ok.code).toBe(0);
    expect((ok.calls[0].body.params as { arguments: { locale: string } }).arguments.locale).toBe("zh-CN");
  });
});

describe("--timeout", () => {
  const backend = (kind: "local" | "cloud"): Backend =>
    kind === "local" ? { kind, baseUrl: "http://127.0.0.1:8787", mcpUrl: "http://127.0.0.1:8787/api/mcp" } : { kind, baseUrl: "https://www.animark.org", mcpUrl: CLOUD_MCP_URL };
  const timeouts = () => vi.spyOn(AbortSignal, "timeout");
  const client = (b: Backend, seconds?: number) => new RunnerClient(b, { fetch: fakeFetch(), sleep: async () => {} }, { timeoutSeconds: seconds });

  it("local defaults: 180 s, and 700 s for gif / mp4 (above the runner's 600 s limit plus a 60 s proxy margin)", async () => {
    const spy = timeouts();
    await client(backend("local")).render(DSL, { format: "svg" });
    await client(backend("local")).render(DSL, { format: "gif" });
    await client(backend("local")).render(DSL, { format: "mp4" });
    expect(spy.mock.calls.map((c) => c[0])).toEqual([LOCAL_TIMEOUT_MS, LOCAL_ENCODE_TIMEOUT_MS, LOCAL_ENCODE_TIMEOUT_MS]);
    expect(LOCAL_ENCODE_TIMEOUT_MS).toBeGreaterThanOrEqual((600 + 60 + 30) * 1000);
  });

  it("--timeout sets every local request; the cloud never goes above 60 s", async () => {
    const spy = timeouts();
    await client(backend("local"), 900).render(DSL, { format: "mp4" });
    await client(backend("cloud"), 900).render(DSL, { format: "svg" });
    await client(backend("cloud"), 20).render(DSL, { format: "svg" });
    await client(backend("cloud")).render(DSL, { format: "svg" });
    expect(spy.mock.calls.map((c) => c[0])).toEqual([900_000, 60_000, 20_000, 60_000]);
  });

  it("is parsed by the CLI and validated", async () => {
    const spy = timeouts();
    await cli(["render", "a.animark", "--timeout", "42"], { "a.animark": DSL });
    expect(spy).toHaveBeenCalledWith(42_000);
    for (const bad of ["0", "-1", "abc", "99999"]) {
      const r = await cli(["render", "a.animark", `--timeout=${bad}`], { "a.animark": DSL });
      expect(r.code, bad).toBe(2);
      expect(r.err.join("\n")).toContain("--timeout must be a number from 1 to 3600");
    }
  });

  it("a local timeout names the three timeouts and how to raise each", async () => {
    const fetch = (async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }) as unknown as typeof globalThis.fetch;
    const message = await new RunnerClient(backend("local"), { fetch, sleep: async () => {} }, { timeoutSeconds: 5 }).render(DSL, { format: "gif" }).catch((e: Error) => e.message);
    expect(message).toContain("within 5s");
    expect(message).toContain("ANIMARK_RUNNER_RENDER_TIMEOUT_MS");
    expect(message).toContain("proxy_read_timeout");
    expect(message).toContain("660 s");
    expect(message).toContain("--timeout <seconds>");
    expect(message).toContain("at least 30 s above");
  });

  it("a cloud timeout says the cap is fixed", async () => {
    const fetch = (async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }) as unknown as typeof globalThis.fetch;
    const message = await new RunnerClient(backend("cloud"), { fetch, sleep: async () => {} }).render(DSL, { format: "svg" }).catch((e: Error) => e.message);
    expect(message).toContain("at most 60s");
    expect(message).not.toContain("proxy_read_timeout");
  });
});

describe("version compatibility", () => {
  it("compares versions and judges nothing it cannot read", () => {
    expect(parseVersion("1.2.3")).toEqual([1, 2, 3]);
    expect(parseVersion("v1.2.3-rc.1")).toEqual([1, 2, 3]);
    expect(parseVersion("dev")).toBeUndefined();
    expect(atLeast("1.1.0", "1.1.0")).toBe(true);
    expect(atLeast("1.0.1", "1.1.0")).toBe(false);
    expect(atLeast("1.10.0", "1.9.9")).toBe(true);
    expect(atLeast("2.0.0", "1.9.9")).toBe(true);
    expect(atLeast("dev", "1.1.0")).toBeUndefined();
  });

  it("keeps the /health fields on the backend", async () => {
    const backend = await resolveBackend("local", {}, { fetch: fakeFetch({ version: "1.1.0", formats: ["svg", "png"] }) });
    expect(backend.health).toEqual({ version: "1.1.0", formats: ["svg", "png"] });
    expect((await resolveBackend("local", {}, { fetch: fakeFetch() })).health).toEqual({});
  });

  it("an older runner: one notice before the first render that uses a new option", async () => {
    const r = await cli(["render", ".", "--theme", "paper-dark", "--locale", "ja"], { "a.animark": DSL, "b.animark": DSL }, { version: "1.0.1" });
    expect(r.code).toBe(0);
    const notices = r.err.filter((l) => l.includes("1.0.1"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("--theme, --locale");
    expect(notices[0]).toContain("1.1.0 or newer");
  });

  it("stays quiet when the runner is new enough, the version is unknown, or no new option was used", async () => {
    for (const [version, argv] of [["1.1.0", ["--theme", "dark"]], [undefined, ["--theme", "dark"]], ["dev", ["--theme", "dark"]], ["1.0.1", []]] as const) {
      const r = await cli(["render", "a.animark", ...argv], { "a.animark": DSL }, { version });
      expect(r.err, `${version} ${argv}`).toEqual([]);
    }
  });

  it("the cloud is never judged by a runner version", async () => {
    const r = await cli(["render", "a.animark", "--backend", "cloud", "--theme", "dark"], { "a.animark": DSL });
    expect(r.err).toEqual([]);
  });

  it("--version prints the CLI version, then the backend's", async () => {
    const local = await cli(["--version"], {}, { version: "1.2.0", mcpVersion: "2.1.0" });
    expect(local.code).toBe(0);
    expect(local.out).toEqual(["1.1.0", "backend: animark-runner 1.2.0 at http://127.0.0.1:8787 (MCP 2.1.0)"]);
    const noVersion = await cli(["--version"], {}, { mcpVersion: "2.0.0" });
    expect(noVersion.out[1]).toBe("backend: animark-runner unknown version at http://127.0.0.1:8787 (MCP 2.0.0)");
    const cloud = await cli(["--version", "--backend", "cloud"], {});
    expect(cloud.out[1]).toBe("backend: AniMark cloud at https://www.animark.org (MCP 2.1.0)");
  });

  it("--version without a reachable backend still succeeds", async () => {
    const r = await cli(["--version"], {}, { local: false });
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["1.1.0", "backend: not connected"]);
  });
});

describe("diagram catalog from the backend", () => {
  const pinned = (type: string) => `${type}\n@pin A 1 2\nA --> B\n`;

  it("uses list_diagram_types: its facts, not the bundled list", async () => {
    // the fake says only architecture takes @pin, so a mindmap is advised against and the list comes from the backend
    const r = await cli(["validate", "a.animark"], { "a.animark": pinned("mindmap") }, { catalog: "capabilities" });
    expect(r.err.join("\n")).toContain('@pin is ignored in "mindmap" diagrams');
    expect(r.err.join("\n")).toContain("use one of: architecture.");
    // bundled data would call `architecture` pinnable too, but c4 is only in the bundled list: the backend wins
    const c4 = await cli(["validate", "a.animark"], { "a.animark": pinned("c4") }, { catalog: "capabilities" });
    expect(c4.err.join("\n")).not.toContain("@pin is ignored");
  });

  it("falls back to catalog.generated.ts: a 2.0.0 backend without capability data, or a failing call", async () => {
    for (const catalog of ["legacy", "error"] as const) {
      const r = await cli(["validate", "a.animark"], { "a.animark": pinned("mindmap") }, { catalog });
      const notice = r.err.join("\n");
      expect(notice, catalog).toContain('@pin is ignored in "mindmap" diagrams');
      expect(notice, catalog).toContain(BUNDLED_CATALOG.pin.join(", "));
    }
  });

  it("asks at most once, and only when a file uses @pin", async () => {
    const many = await cli(["validate", "."], { "a.animark": pinned("mindmap"), "b.animark": pinned("flowchart") }, { catalog: "capabilities" });
    expect(toolNames(many.calls).filter((n) => n === "list_diagram_types")).toHaveLength(1);
    const none = await cli(["validate", "."], { "a.animark": DSL }, {});
    expect(toolNames(none.calls)).not.toContain("list_diagram_types");
  });

  it("pinNotice works on any catalog", () => {
    expect(pinNotice(pinned("mindmap"), { types: ["mindmap", "x"], pin: ["x"] })).toContain("use one of: x.");
    expect(pinNotice(pinned("x"), { types: ["mindmap", "x"], pin: ["x"] })).toBeUndefined();
    expect(pinNotice(pinned("unknown"), { types: ["mindmap"], pin: [] })).toBeUndefined();
  });
});

describe("scripts/check-catalog-live.mjs", () => {
  const script = path.resolve(__dirname, "..", "scripts", "check-catalog-live.mjs");

  async function against(answer: (body: string) => object | string, status = 200) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(status, { "Content-Type": "application/json" });
        const out = answer(body);
        res.end(typeof out === "string" ? out : JSON.stringify(out));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const child = spawn(process.execPath, [script, `http://127.0.0.1:${port}/api/mcp`], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    server.close();
    return { code, stderr };
  }

  /** the real manifest facts, rebuilt from the bundled file so the test needs no animark-web */
  async function bundledTypes() {
    const text = (await import("node:fs")).readFileSync(path.resolve(__dirname, "..", "src", "catalog.generated.ts"), "utf8");
    const list = (name: string) => JSON.parse(new RegExp(`${name} = (\\[.*?\\]) as const`).exec(text)![1]) as string[];
    const [types, curved, orthogonal, graph, sequence] = ["DIAGRAM_TYPES", "PIN_CURVED", "PIN_ORTHOGONAL", "CHAOS_GRAPH", "CHAOS_SEQUENCE"].map(list);
    return types.map((id) => ({
      id,
      pinMode: curved.includes(id) || orthogonal.includes(id) ? "2d" : "none",
      ...(curved.includes(id) ? { edgeStyle: "curved" } : orthogonal.includes(id) ? { edgeStyle: "orthogonal" } : {}),
      ...(graph.includes(id) ? { chaosMode: "graph" } : sequence.includes(id) ? { chaosMode: "sequence" } : {}),
    }));
  }
  const reply = (types: unknown) => ({ jsonrpc: "2.0", id: 1, result: { structuredContent: { types } } });

  let types: unknown[] = [];
  it("exit 0 / 1 / 3 for same, different and undecidable", async () => {
    types = await bundledTypes();
    expect((await against(() => reply(types))).code).toBe(0);

    const changed = types.map((t) => ({ ...(t as object) }));
    (changed[0] as { pinMode: string }).pinMode = (changed[0] as { pinMode: string }).pinMode === "2d" ? "none" : "2d";
    (changed[0] as { edgeStyle?: string }).edgeStyle = "curved";
    const differs = await against(() => reply(changed));
    expect(differs.code).toBe(1);
    expect(differs.stderr).toContain("differs");

    const legacy = await against(() => reply(types.map((t) => ({ id: (t as { id: string }).id }))));
    expect(legacy.code).toBe(3);
    expect(legacy.stderr).toContain("predates MCP 2.1.0");
    expect((await against(() => "not json")).code).toBe(3);
    expect((await against(() => ({}), 500)).code).toBe(3);
  });

  it("is reachable through npm run and knows the unreachable case", () => {
    expect(() => execFileSync(process.execPath, [script, "http://127.0.0.1:1/api/mcp"], { stdio: "pipe" })).toThrow(/not reachable/);
  });
});
