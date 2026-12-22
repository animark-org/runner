// Bundles the CLI into one dist/cli.js and refuses to ship anything unexpected.
import { build } from "esbuild";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.dirname(fileURLToPath(import.meta.url));
// `node build.mjs [outDir]`
const outfile = path.join(path.resolve(process.argv[2] ?? path.join(pkg, "dist")), "cli.js");

rmSync(outfile, { force: true });

const { metafile } = await build({
  absWorkingDir: pkg,
  entryPoints: ["src/main.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  // unminified on purpose: the published file stays reviewable
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
  metafile: true,
  banner: { js: "#!/usr/bin/env node" },
});

function fail(reason) {
  rmSync(outfile, { force: true });
  throw new Error(reason);
}

// Open-source client: only this package's src/, never the engine or the runner service.
const foreign = Object.keys(metafile.inputs).filter((f) => !f.startsWith("src/"));
if (foreign.length) fail(`Bundle pulls in files outside src/:\n  ${foreign.join("\n  ")}`);

// the one address the CLI may print (runner image access); every other one still fails the build
const bundle = readFileSync(outfile, "utf8").replaceAll("ops@animark.org", "");
const FORBIDDEN = [
  ["engine source reference", /src\/(?:core|diagrams)\/|AnimarkEngine|runner-server/],
  ["e-mail address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["API or access token", /(?:amk_live_|sk_live_|sk-ant-|ghp_|ghs_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}/],
  ["JWT", /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["local home path", /\/(?:Users|home)\/[A-Za-z0-9._-]+\//],
];
for (const [label, pattern] of FORBIDDEN) {
  const hit = pattern.exec(bundle);
  if (hit) fail(`Bundle contains a possible ${label} at offset ${hit.index}`);
}
chmodSync(outfile, 0o755);
