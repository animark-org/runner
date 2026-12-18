import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import { run, VERSION } from "../src/cli";
import { expandInputs, patternBase } from "../src/files";
import { fakeFetch, makeDeps, tree, type Call } from "./helpers";

const DSL = "flowchart\na -> b";
const names = (root: string, files: { path: string }[]) => files.map((f) => path.relative(root, f.path));

describe("arguments", () => {
  it("keeps the version in step with package.json", () => {
    expect(VERSION).toBe(pkg.version);
    expect(pkg.bin.animark).toBe("dist/cli.js");
  });

  it.each([
    [["render"], "needs a file"],
    [["render", "a.amk", "--format", "bmp"], "--format must be one of"],
    [["render", "a.amk", "--scale", "9"], "--scale must be a number"],
    [["render", "a.amk", "--theme", "blue"], "--theme must be one of"],
    [["render", "a.amk", "--color-mode", "neon"], "--color-mode must be one of"],
    [["render", "a.amk", "--locale", "fr"], "--locale must be one of"],
    [["lint", "a.amk", "--fail-on", "info"], "--fail-on must be one of"],
    [["lint", "a.amk", "--backend", "remote"], "--backend must be one of"],
    [["daemon", "restart"], "daemon must be one of"],
    [["daemon", "start", "--image=-v"], "--image must be"],
    [["render", "--nope"], "Unknown option"],
    [["explode"], "Unknown command"],
  ])("rejects %j with exit code 2", async (argv, message) => {
    const { deps, err } = makeDeps(await tree({ "a.amk": DSL }));
    expect(await run(argv, deps)).toBe(2);
    expect(err.join("\n")).toContain(message);
  });

  it("prints usage", async () => {
    const { deps, out } = makeDeps(".");
    expect(await run(["--help"], deps)).toBe(0);
    expect(out[0]).toContain("animark render");
  });
});

describe("input expansion", () => {
  const files = { "docs/a.animark": DSL, "docs/sub/b.amk": DSL, "docs/notes.md": "x", "docs/node_modules/c.amk": DSL, "docs/app/[id].amk": DSL };

  it("walks directories, skipping node_modules and other extensions", async () => {
    const root = await tree(files);
    const result = await expandInputs(["docs"], root);
    expect(names(root, result.files)).toEqual(["docs/a.animark", "docs/app/[id].amk", "docs/sub/b.amk"]);
    expect(result.batch).toBe(true);
  });

  it("expands globs relative to their literal prefix", async () => {
    const root = await tree(files);
    const result = await expandInputs(["docs/**/*.amk"], root);
    expect(names(root, result.files)).toEqual(["docs/app/[id].amk", "docs/sub/b.amk"]);
    expect(result.files[0].base).toBe(path.join(root, "docs"));
    expect(patternBase("*.amk")).toBe(".");
  });

  it("prefers an existing file over its reading as a pattern and fails on a missing one", async () => {
    const root = await tree(files);
    expect((await expandInputs(["docs/app/[id].amk"], root)).batch).toBe(false);
    await expect(expandInputs(["missing.amk"], root)).rejects.toThrow("No such file");
  });
});

describe("render", () => {
  it("writes next to the source, or follows the -o extension", async () => {
    const root = await tree({ "a.amk": DSL });
    const { deps } = makeDeps(root);
    expect(await run(["render", "a.amk"], deps)).toBe(0);
    expect(await readFile(path.join(root, "a.svg"), "utf8")).toBe(`svg:${DSL}`);
    expect(await run(["render", "a.amk", "-o", "out/x.png"], deps)).toBe(0);
    expect(await readFile(path.join(root, "out/x.png"), "utf8")).toBe(`png:${DSL}`);
  });

  it("mirrors the directory structure and keeps going after a broken diagram", async () => {
    const root = await tree({ "docs/a.amk": "BROKEN", "docs/sub/b.amk": DSL });
    const { deps, err } = makeDeps(root);
    expect(await run(["render", "docs", "-o", "out", "--format", "gif"], deps)).toBe(1);
    expect(existsSync(path.join(root, "out/sub/b.gif"))).toBe(true);
    expect(existsSync(path.join(root, "out/a.gif"))).toBe(false);
    expect(err.join("\n")).toContain("line 2: bad node");
  });

  it("refuses colliding outputs and overwriting a source", async () => {
    const root = await tree({ "a.amk": DSL, "a.animark": DSL, "b.svg": DSL });
    const { deps } = makeDeps(root);
    expect(await run(["render", "a.amk", "a.animark"], deps)).toBe(2);
    expect(await run(["render", "b.svg"], deps)).toBe(2);
    expect(await readFile(path.join(root, "b.svg"), "utf8")).toBe(DSL);
  });

  it("limits the cloud backend to svg and png", async () => {
    const root = await tree({ "a.amk": DSL });
    const { deps, err } = makeDeps(root);
    expect(await run(["render", "a.amk", "--backend", "cloud", "--format", "png"], deps)).toBe(0);
    expect(await readFile(path.join(root, "a.png"), "utf8")).toBe("PNG");
    expect(await run(["render", "a.amk", "--backend", "cloud", "--format", "mp4"], deps)).toBe(2);
    expect(err.join("\n")).toContain("needs a local runner");
  });

  it("--watch re-renders after a save and stops on abort", async () => {
    const root = await tree({ "a.amk": DSL });
    const stop = new AbortController();
    const calls: Call[] = [];
    const { deps, out } = makeDeps(root, { fetch: fakeFetch({}, calls), signal: () => stop.signal });
    const done = run(["render", "a.amk", "--watch"], deps);
    await expect.poll(() => out.length).toBe(1);
    // the watcher is installed right after the first render
    await new Promise((r) => setTimeout(r, 300));
    await writeFile(path.join(root, "a.amk"), `${DSL}\nb -> c`);
    await expect.poll(() => readFile(path.join(root, "a.svg"), "utf8"), { timeout: 5000 }).toContain("b -> c");
    // rewriting identical content must not render again
    await writeFile(path.join(root, "a.amk"), `${DSL}\nb -> c`);
    await new Promise((r) => setTimeout(r, 500));
    stop.abort();
    expect(await done).toBe(0);
    expect(calls.length).toBe(2);
  });
});

describe("validate / lint gate", () => {
  const warning = [{ ruleId: "ARCH_ORPHAN", severity: "warning", message: "orphan", line: 3 }];

  it.each([
    ["error", 0],
    ["warning", 1],
    ["none", 0],
  ])("--fail-on %s with a warning exits %i", async (failOn, code) => {
    const { deps, out } = makeDeps(await tree({ "a.amk": DSL }), { fetch: fakeFetch({ diagnostics: warning }) });
    expect(await run(["lint", "a.amk", "--fail-on", failOn], deps)).toBe(code);
    expect(out[0]).toBe("a.amk:3: warning [ARCH_ORPHAN] orphan");
  });

  it("fails on invalid DSL without linting it", async () => {
    const calls: Call[] = [];
    const { deps, out } = makeDeps(await tree({ "a.amk": "BROKEN", "b.amk": DSL }), { fetch: fakeFetch({}, calls) });
    expect(await run(["lint", "*.amk", "--format", "json"], deps)).toBe(1);
    const report = JSON.parse(out.join("\n"));
    expect(report).toMatchObject({ passed: false, errors: 1, files: [{ file: "a.amk", issues: [{ line: 2, column: 3, code: "PARSE" }] }, { file: "b.amk", issues: [] }] });
    expect(calls.map((c) => (c.body.params as { name: string }).name)).toEqual(["validate_dsl", "validate_dsl", "lint_architecture"]);
  });

  it("validate exits 0 / 1", async () => {
    const root = await tree({ "ok.amk": DSL, "bad.amk": "BROKEN" });
    expect(await run(["validate", "ok.amk"], makeDeps(root).deps)).toBe(0);
    expect(await run(["validate", "bad.amk"], makeDeps(root).deps)).toBe(1);
  });
});
