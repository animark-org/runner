#!/usr/bin/env node
// Regenerates src/catalog.generated.ts from animark-web's src/diagrams/diagrams-manifest.json (read-only access).
//   node scripts/sync-catalog.mjs --write   regenerate
//   node scripts/sync-catalog.mjs --check   exit 1 if the file is out of date (default)
// Exit codes: 0 in sync / written, 1 out of date, 2 unusable manifest (missing, wrong schemaVersion, bad edgeStyle).
// Source: ANIMARK_WEB_DIR (default ../animark-web). Regenerate the JSON there with
//   UPDATE_DIAGRAMS_MANIFEST=1 npx vitest run src/diagrams/__tests__/DiagramsManifestExport.spec.ts
// The output is sorted and carries no timestamp, so it is byte-stable.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateCatalog } from "./catalog-lib.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const web = path.resolve(process.env.ANIMARK_WEB_DIR ?? path.join(root, "..", "animark-web"));
const source = path.join(web, "src", "diagrams", "diagrams-manifest.json");
const out = path.join(root, "src", "catalog.generated.ts");
const write = process.argv.includes("--write");

const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};
if (!existsSync(source)) fail(`${source} not found (set ANIMARK_WEB_DIR, or generate the manifest in animark-web)`);
let manifest;
try {
  manifest = JSON.parse(readFileSync(source, "utf8"));
} catch (e) {
  fail(`${source} is not valid JSON: ${e.message}`);
}
if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.diagrams)) fail("unsupported diagrams-manifest.json (expected schemaVersion 1)");

let generated;
try {
  generated = generateCatalog(manifest.diagrams);
} catch (e) {
  fail(e.message);
}
const { text, counts } = generated;

const current = existsSync(out) ? readFileSync(out, "utf8") : "";
if (write) {
  writeFileSync(out, text);
  console.error(`wrote ${path.relative(root, out)}: ${counts.types} types, ${counts.pin} pin, ${counts.chaos} chaos`);
} else if (current !== text) {
  console.error("src/catalog.generated.ts is out of date with animark-web. Run: npm run sync-catalog");
  process.exit(1);
} else {
  console.error("catalog is in sync with animark-web");
}
