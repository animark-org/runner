// The published file must not carry engine sources, personal data or secrets.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const pkg = path.resolve(__dirname, "..");
let bundle = "";

beforeAll(() => {
  execFileSync(process.execPath, [path.join(pkg, "build.mjs")], { stdio: "pipe" });
  bundle = readFileSync(path.join(pkg, "dist/cli.js"), "utf8");
}, 60_000);

describe("dist/cli.js", () => {
  it("is an executable single file", () => {
    expect(bundle.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(execFileSync(process.execPath, [path.join(pkg, "dist/cli.js"), "--version"]).toString()).toMatch(/^1\.1\.0\nbackend: /);
  });

  it("requires only node built-ins", () => {
    const required = [...bundle.matchAll(/\brequire\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(required.filter((r) => !r.startsWith("node:"))).toEqual([]);
  });

  it.each([
    ["engine layout or render code", /src\/(?:core|diagrams)\/|AnimarkEngine|PluginRegistry|TimelineCommander|drawSvg|generateInstructions|runner-server/],
    ["e-mail address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
    ["API or access token", /(?:amk_live_|sk_live_|sk-ant-|ghp_|ghs_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}/],
    ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["local home path", /\/(?:Users|home)\/[A-Za-z0-9._-]+\//],
  ])("contains no %s", (_label, pattern) => {
    // the role address for runner image access is the one allowed exception
    expect(bundle.replaceAll("ops@animark.org", "")).not.toMatch(pattern);
  });

  it("has no source import that leaves the package", () => {
    for (const file of readdirSync(path.join(pkg, "src"))) {
      const imports = [...readFileSync(path.join(pkg, "src", file), "utf8").matchAll(/(?:from\s+|import\()\s*["']([^"']+)["']/g)].map((m) => m[1]);
      expect(imports.filter((i) => !i.startsWith("node:") && !/^\.\/[\w.-]+$/.test(i)), file).toEqual([]);
    }
  });
});
