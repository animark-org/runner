#!/usr/bin/env node
// Compares src/catalog.generated.ts with what a live MCP backend says (list_diagram_types, MCP >= 2.1.0).
// Needs no animark-web checkout: the only input is a public, anonymous endpoint.
//   node scripts/check-catalog-live.mjs [url]     default https://www.animark.org/api/mcp (or ANIMARK_CATALOG_MCP_URL)
// Exit codes: 0 same, 1 differs (run `npm run sync-catalog` in a checkout that has animark-web),
//             3 cannot decide (unreachable, no capability data yet, bad answer).
// Why this is not part of every CI run: see docs/batch-15b-pr.md. It runs before a release (release.yml)
// and by hand (`npm run check-catalog-live`).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateCatalog } from "./catalog-lib.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const url = process.argv[2] ?? process.env.ANIMARK_CATALOG_MCP_URL ?? "https://www.animark.org/api/mcp";
const undecided = (msg) => {
  console.error(`check-catalog-live: ${msg}`);
  process.exit(3);
};

let res;
try {
  res = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": "animark-cli" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_diagram_types", arguments: {} } }),
  });
} catch (e) {
  undecided(`${url} is not reachable (${e.message})`);
}
if (!res.ok) undecided(`${url} answered HTTP ${res.status}`);
let text = await res.text();
// a streamable-HTTP server may answer with one SSE event
if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) text = text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "";
let types;
try {
  types = JSON.parse(text).result?.structuredContent?.types;
} catch {
  undecided(`${url} did not return JSON`);
}
if (!Array.isArray(types) || types.length === 0) undecided("the backend lists no diagram types");
if (!types.every((t) => typeof t?.pinMode === "string")) undecided("the backend predates MCP 2.1.0 (no capability data in list_diagram_types); nothing to compare against yet");

let live;
try {
  live = generateCatalog(types).text;
} catch (e) {
  undecided(e.message);
}
const bundled = readFileSync(path.join(root, "src", "catalog.generated.ts"), "utf8");
if (bundled !== live) {
  const lines = (t) => new Set(t.split("\n"));
  const have = lines(bundled);
  const want = lines(live);
  console.error(`check-catalog-live: src/catalog.generated.ts differs from ${url}`);
  for (const l of want) if (!have.has(l) && !l.startsWith("//")) console.error(`  live:    ${l.slice(0, 200)}`);
  for (const l of have) if (!want.has(l) && !l.startsWith("//")) console.error(`  bundled: ${l.slice(0, 200)}`);
  console.error("Regenerate with `npm run sync-catalog` (needs animark-web next to this repo).");
  process.exit(1);
}
console.error(`check-catalog-live: catalog matches ${url} (${types.length} types)`);
