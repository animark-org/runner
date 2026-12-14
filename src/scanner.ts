// Reads only well-known engineering files and returns a structural summary: names and relations,
// never file contents. Environment files, keys, certificates and ordinary source code are never opened.
// The two exceptions among source files are Drizzle schemas (table and column names) and Next.js
// `app/api/**/route.*` files (only the names of the exported HTTP methods).
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { DRIZZLE_TABLE, prismaProvider, readDrizzle, readPrisma, readSql, type Table, type Tables } from "./tables";
import { asList, asMap, asText, parseYaml, type Yaml } from "./yaml";

export interface Component {
  id: string;
  name?: string;
  kind?: string;
  tech?: string;
  ports?: number[];
}

export interface Dependency {
  from: string;
  to: string;
  kind?: "sync" | "async";
}

export interface Route {
  method: string;
  path: string;
  service?: string;
}

export interface Manifest {
  projectName: string;
  services: Component[];
  datastores: Component[];
  queues: Component[];
  externalApis: Component[];
  dependencies: Dependency[];
  tables: Table[];
  routes: Route[];
  truncated?: boolean;
}

export interface ScanResult {
  manifest: Manifest;
  /** the files that were opened, relative to the scanned directory */
  files: string[];
  warnings: string[];
}

const MAX_ENTRIES = 40_000;
const MAX_DEPTH = 10;
const MAX_FILE_BYTES = 1024 * 1024;
/** the backend's limits (its input schema) */
const LIMITS = { services: 100, datastores: 50, queues: 50, externalApis: 50, dependencies: 500, tables: 150, routes: 300 } as const;
const MAX_COLUMNS = 200;

const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "venv", "__pycache__", "__tests__", "test", "tests", "fixtures", "__fixtures__"]);
/** never opened, whatever else matches */
const FORBIDDEN_FILE = /^\.|\.(pem|key|p12|pfx|crt|cer|der|jks|keystore|asc|gpg)$|^id_(rsa|dsa|ecdsa|ed25519)|secret|credential/i;

const COMPOSE = /^(docker-)?compose([._-][\w.-]+)?\.ya?ml$/i;
const K8S_DIR = /^(k8s|kube|kubernetes|manifests|deploy|deployment|deployments)$/i;
const SQL_DIR = /^(migrations?|db|sql|schema|supabase|prisma|drizzle)$/i;
const SCHEMA_DIR = /^(schema|schemas|drizzle|db|database)$/i;
const APP_ROUTE = /^(?:(.*)\/)?app\/api(?:\/(.*))?\/route\.(?:ts|tsx|js|mjs)$/;
const PAGES_ROUTE = /^(?:(.*)\/)?pages\/api\/(.*)\.(?:ts|js)$/;

interface Engine {
  kind: string;
  group: "datastore" | "queue";
}

const IMAGES: [RegExp, Engine][] = [
  [/^(postgres|postgresql|postgis|timescaledb|pgvector)(-.*)?$/, { kind: "postgres", group: "datastore" }],
  [/^(mysql|mariadb)(-.*)?$/, { kind: "mysql", group: "datastore" }],
  [/^(redis|valkey)(-stack.*)?$/, { kind: "redis", group: "datastore" }],
  [/^(mongo|mongodb)$/, { kind: "mongodb", group: "datastore" }],
  [/^(elasticsearch|opensearch)$/, { kind: "elasticsearch", group: "datastore" }],
  [/^(clickhouse|clickhouse-server)$/, { kind: "clickhouse", group: "datastore" }],
  [/^memcached$/, { kind: "memcached", group: "datastore" }],
  [/^minio$/, { kind: "minio", group: "datastore" }],
  [/^(kafka|cp-kafka|redpanda)$/, { kind: "kafka", group: "queue" }],
  [/^rabbitmq$/, { kind: "rabbitmq", group: "queue" }],
  [/^nats(-server)?$/, { kind: "nats", group: "queue" }],
];

const ENGINE_GROUP: Record<string, "datastore" | "queue"> = {
  postgres: "datastore",
  mysql: "datastore",
  sqlite: "datastore",
  sqlserver: "datastore",
  mongodb: "datastore",
  redis: "datastore",
  elasticsearch: "datastore",
  kafka: "queue",
  rabbitmq: "queue",
  nats: "queue",
  sqs: "queue",
};

/** SDK package → engine; matched exactly (npm, Python, Rust) or as a module prefix (Go) */
const SDKS: Record<string, string> = {
  pg: "postgres", postgres: "postgres", "@neondatabase/serverless": "postgres", "@supabase/supabase-js": "postgres", mysql2: "mysql", mysql: "mysql",
  mongodb: "mongodb", mongoose: "mongodb", redis: "redis", ioredis: "redis", "@upstash/redis": "redis", "@elastic/elasticsearch": "elasticsearch",
  kafkajs: "kafka", amqplib: "rabbitmq", "amqp-connection-manager": "rabbitmq", nats: "nats", "@aws-sdk/client-sqs": "sqs",
  psycopg: "postgres", psycopg2: "postgres", "psycopg2-binary": "postgres", asyncpg: "postgres", pymongo: "mongodb", motor: "mongodb",
  "kafka-python": "kafka", aiokafka: "kafka", "confluent-kafka": "kafka", pika: "rabbitmq", "aio-pika": "rabbitmq", "nats-py": "nats",
  "tokio-postgres": "postgres", rdkafka: "kafka", lapin: "rabbitmq", "async-nats": "nats",
  "github.com/lib/pq": "postgres", "github.com/jackc/pgx": "postgres", "github.com/go-sql-driver/mysql": "mysql", "go.mongodb.org/mongo-driver": "mongodb",
  "github.com/redis/go-redis": "redis", "github.com/go-redis/redis": "redis", "github.com/segmentio/kafka-go": "kafka", "github.com/IBM/sarama": "kafka",
  "github.com/Shopify/sarama": "kafka", "github.com/confluentinc/confluent-kafka-go": "kafka", "github.com/rabbitmq/amqp091-go": "rabbitmq",
  "github.com/nats-io/nats.go": "nats",
};

const EXTERNAL_SDKS: Record<string, string> = {
  stripe: "Stripe", openai: "OpenAI", "@anthropic-ai/sdk": "Anthropic", anthropic: "Anthropic", twilio: "Twilio", "@sendgrid/mail": "SendGrid",
  resend: "Resend", "github.com/stripe/stripe-go": "Stripe",
};

const FRAMEWORKS = ["next", "express", "fastify", "koa", "hono", "@nestjs/core", "nuxt", "@remix-run/node", "@sveltejs/kit", "@hapi/hapi"];

const NAME = /^[A-Za-z0-9@][\w.@/-]{0,99}$/;
const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const dirOf = (file: string) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");

interface Listing {
  files: string[];
  truncated: boolean;
}

/** Symlinks are not followed, so the scan cannot leave the directory */
async function list(root: string): Promise<Listing> {
  const files: string[] = [];
  let seen = 0;
  let truncated = false;
  const walk = async (relative: string, depth: number): Promise<void> => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++seen > MAX_ENTRIES) {
        truncated = true;
        return;
      }
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
        if (depth >= MAX_DEPTH) truncated = true;
        else await walk(child, depth + 1);
      } else if (entry.isFile() && !FORBIDDEN_FILE.test(entry.name)) files.push(child);
    }
  };
  await walk("", 0);
  return { files, truncated };
}

interface Package {
  dir: string;
  name: string;
  tech: string;
  deps: string[];
  /** looks like something that runs, not a library */
  runs: boolean;
}

function readPackageJson(dir: string, text: string): Omit<Package, "runs"> & { starts: boolean } {
  const data = JSON.parse(text) as { name?: unknown; scripts?: Record<string, unknown>; dependencies?: Record<string, unknown> };
  const deps = Object.keys(data.dependencies ?? {});
  const name = typeof data.name === "string" ? data.name.replace(/^@[^/]+\//, "") : "";
  return { dir, name, tech: deps.includes("next") ? "Next.js" : "Node.js", deps, starts: typeof data.scripts?.start === "string" || FRAMEWORKS.some((f) => deps.includes(f)) };
}

function readGoMod(dir: string, text: string): Package {
  const module = /^module\s+(\S+)/m.exec(text)?.[1] ?? "";
  const deps = [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[a-z]{2,}\/[\w./-]+)\s+v\d/gm)].map((m) => m[1]);
  return { dir, name: module.replace(/\/v\d+$/, "").split("/").pop() ?? "", tech: "Go", deps, runs: true };
}

/** Section headers and names only: enough for pyproject.toml and Cargo.toml */
function readToml(dir: string, text: string, tech: "Python" | "Rust"): Package | null {
  let section = "";
  let name = "";
  let listing = false;
  const deps: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header && !listing) {
      section = header[1].trim();
      continue;
    }
    if (/^(project|package|tool\.poetry)$/.test(section)) name ||= /^name\s*=\s*["']([^"']+)["']/.exec(line)?.[1] ?? "";
    if (section === "project" && /^dependencies\s*=\s*\[/.test(line)) listing = true;
    if (listing) {
      // only the quoted requirement's leading package name
      for (const m of line.matchAll(/["']\s*([A-Za-z0-9._-]+)/g)) deps.push(m[1].toLowerCase());
      // a "]" outside quotes closes the list ("psycopg[binary]" does not)
      if (line.replace(/"[^"]*"|'[^']*'/g, "").includes("]")) listing = false;
    } else if (/(^|\.)dependencies$/.test(section)) {
      const dep = /^([A-Za-z0-9._-]+)\s*=/.exec(line)?.[1];
      if (dep) deps.push(dep.toLowerCase());
    }
  }
  // a Cargo workspace root has no package of its own
  return name || deps.length ? { dir, name, tech, deps, runs: true } : null;
}

interface Workload {
  name: string;
  image: string;
  ports: number[];
  dependsOn: string[];
  /** directory the image is built from */
  build?: string;
}

/** `registry:5000/team/postgres:16@sha256:..` → `postgres`; anything with a variable is ignored */
function imageName(raw: string): string {
  if (raw.includes("$") || raw.includes("{")) return "";
  return (raw.split("@")[0].split("/").pop() ?? "").split(":")[0].toLowerCase();
}

function port(value: Yaml): number | undefined {
  const map = asMap(value);
  const text = map ? asText(map.target) : asText(value);
  const n = Number(text.split("/")[0].split(":").pop());
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

const isPort = (n: number | undefined): n is number => n !== undefined;

function composeWorkloads(file: string, docs: Yaml[]): Workload[] {
  const services = asMap(asMap(docs[0])?.services);
  return Object.entries(services ?? {}).map(([name, raw]) => {
    const service = asMap(raw) ?? {};
    const build = asText(service.build) || asText(asMap(service.build)?.context);
    const depends = asMap(service.depends_on);
    return {
      name,
      image: imageName(asText(service.image)),
      ports: asList(service.ports).map(port).filter(isPort),
      dependsOn: [...(depends ? Object.keys(depends) : asList(service.depends_on).map(asText)), ...asList(service.links).map((l) => asText(l).split(":")[0])],
      ...(build && !build.includes("$") ? { build: path.posix.normalize(path.posix.join(dirOf(file), build)).replace(/^\.$|\/$/g, "") } : {}),
    };
  });
}

function kubernetes(docs: Yaml[]): { workloads: Workload[]; ports: Map<string, number[]>; external: string[] } {
  const workloads: Workload[] = [];
  const ports = new Map<string, number[]>();
  const external: string[] = [];
  for (const doc of docs) {
    const resource = asMap(doc);
    const kind = asText(resource?.kind);
    const name = asText(asMap(resource?.metadata)?.name);
    const spec = asMap(resource?.spec);
    if (!name || !spec) continue;
    if (kind === "Deployment" || kind === "StatefulSet" || kind === "DaemonSet") {
      const containers = asList(asMap(asMap(spec.template)?.spec)?.containers).map((c) => asMap(c) ?? {});
      workloads.push({
        name,
        image: imageName(asText(containers[0]?.image)),
        ports: containers.flatMap((c) => asList(c.ports).map((p) => Number(asText(asMap(p)?.containerPort)))).filter((n) => n > 0 && n < 65536),
        dependsOn: [],
      });
    } else if (kind === "Service") {
      if (asText(spec.type) === "ExternalName") external.push(name);
      else ports.set(key(name), asList(spec.ports).map((p) => Number(asText(asMap(p)?.port))).filter((n) => n > 0 && n < 65536));
    }
  }
  return { workloads, ports, external };
}

function routePath(segments: string): string | null {
  const parts = segments.split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@") && s !== "index");
  return parts.every((s) => /^[\w.[\]-]+$/.test(s)) ? `/api${parts.map((s) => `/${s}`).join("")}` : null;
}

const METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";

function exportedMethods(source: string): string[] {
  const found = new Set<string>();
  for (const m of source.matchAll(new RegExp(`^export\\s+(?:async\\s+)?(?:function|const|let)\\s+(${METHODS})\\b`, "gm"))) found.add(m[1]);
  for (const block of source.matchAll(/^export\s*(?:const\s*)?\{([^}]*)\}/gm)) {
    for (const m of block[1].matchAll(new RegExp(`\\b(${METHODS})\\b`, "g"))) found.add(m[1]);
  }
  return METHODS.split("|").filter((m) => found.has(m));
}

export async function scanWorkspace(root: string): Promise<ScanResult> {
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`Not a directory: ${root}`);
  const listing = await list(root);
  const warnings: string[] = [];
  const opened: string[] = [];
  let truncated = listing.truncated;
  if (truncated) warnings.push("The directory is too large to scan completely");

  const read = async (file: string): Promise<string | null> => {
    const full = path.join(root, file);
    const size = (await stat(full)).size;
    if (size > MAX_FILE_BYTES) {
      truncated = true;
      warnings.push(`${file} is larger than 1 MiB and was skipped`);
      return null;
    }
    opened.push(file);
    return readFile(full, "utf8");
  };

  const tables: Tables = new Map();
  const packages: Package[] = [];
  const nodePackages: (Omit<Package, "runs"> & { starts: boolean })[] = [];
  const workloads: Workload[] = [];
  const k8sPorts = new Map<string, number[]>();
  const externalNames: string[] = [];
  const providers: { dir: string; engine: string }[] = [];
  const routeFiles: { base: string; path: string; file?: string }[] = [];
  const dockerDirs = new Set<string>();
  const migrations: string[] = [];

  for (const file of listing.files) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    const segments = file.split("/").slice(0, -1);
    const dir = dirOf(file);
    const inDir = (pattern: RegExp) => segments.some((s) => pattern.test(s));
    const appRoute = APP_ROUTE.exec(file);
    const pagesRoute = appRoute ? null : PAGES_ROUTE.exec(file);
    try {
      if (/^Dockerfile(\..+)?$/.test(name)) dockerDirs.add(dir);
      else if (name === "package.json") {
        const text = await read(file);
        if (text !== null) nodePackages.push(readPackageJson(dir, text));
      } else if (name === "go.mod" || name === "pyproject.toml" || name === "Cargo.toml") {
        const text = await read(file);
        const found = text === null ? null : name === "go.mod" ? readGoMod(dir, text) : readToml(dir, text, name === "Cargo.toml" ? "Rust" : "Python");
        if (found) packages.push(found);
      } else if (COMPOSE.test(name)) {
        const text = await read(file);
        if (text !== null) workloads.push(...composeWorkloads(file, parseYaml(text)));
      } else if (/\.ya?ml$/.test(name) && inDir(K8S_DIR)) {
        const text = await read(file);
        if (text !== null) {
          const found = kubernetes(parseYaml(text));
          workloads.push(...found.workloads);
          externalNames.push(...found.external);
          for (const [service, ports] of found.ports) k8sPorts.set(service, ports);
        }
      } else if (name.endsWith(".prisma")) {
        const text = await read(file);
        if (text !== null) {
          readPrisma(text, tables);
          const provider = prismaProvider(text);
          const engine = provider === "postgresql" ? "postgres" : provider === "cockroachdb" ? "postgres" : provider;
          if (engine && ENGINE_GROUP[engine]) providers.push({ dir, engine });
        }
      } else if (name.endsWith(".sql") && !/seed/i.test(name) && (inDir(SQL_DIR) || /^(schema|init|structure)\.sql$/i.test(name))) {
        migrations.push(file);
      } else if (/\.(ts|js)$/.test(name) && !name.endsWith(".d.ts") && !appRoute && !pagesRoute && (/schema/i.test(name) || inDir(SCHEMA_DIR))) {
        const text = await read(file);
        if (text !== null && DRIZZLE_TABLE.test(text)) readDrizzle(text, tables);
      } else if (appRoute) {
        const route = routePath(appRoute[2] ?? "");
        if (route) routeFiles.push({ base: (appRoute[1] ?? "").replace(/(^|\/)src$/, ""), path: route, file });
      } else if (pagesRoute) {
        // the path says it all: the file is not opened
        const route = routePath(pagesRoute[2]);
        if (route) routeFiles.push({ base: (pagesRoute[1] ?? "").replace(/(^|\/)src$/, ""), path: route });
      }
    } catch (e) {
      // the file name only: parse errors can quote file contents
      warnings.push(`${file} could not be read (${e instanceof Error ? e.name : "error"})`);
      truncated = true;
    }
  }
  // migrations apply in path order; tables already declared by Prisma or Drizzle win
  const fromSql: Tables = new Map();
  for (const file of migrations) {
    const text = await read(file);
    if (text !== null) readSql(text, fromSql);
  }
  for (const [name, table] of fromSql) if (!tables.has(name)) tables.set(name, table);

  // ── services ──
  for (const p of nodePackages) {
    const runs = p.starts || dockerDirs.has(p.dir) || /(^|\/)(apps|services)\//.test(`${p.dir}/`);
    packages.push({ dir: p.dir, name: p.name, tech: p.tech, deps: p.deps, runs });
  }
  // a repository with a single package is that service, even without a start script
  const runnable = packages.filter((p) => p.runs);
  const apps = runnable.length || workloads.length ? runnable : packages.filter((p) => p.dir === "");

  const projectName = (nodePackages.find((p) => p.dir === "")?.name || path.basename(path.resolve(root))).slice(0, 100);
  const services = new Map<string, Component>();
  const datastores = new Map<string, Component>();
  const queues = new Map<string, Component>();
  const external = new Map<string, Component>();
  const dependencies = new Map<string, Dependency>();
  /** normalized name → component id */
  const ids = new Map<string, string>();
  const groupOf = new Map<string, "service" | "datastore" | "queue" | "external">();
  const maps = { service: services, datastore: datastores, queue: queues, external };

  const add = (group: keyof typeof maps, component: Component): string => {
    const k = key(component.id);
    const known = ids.get(k);
    if (known) {
      if (groupOf.get(known) === group) {
        const target = maps[group].get(known) as Component;
        target.tech ??= component.tech;
        if (component.ports?.length) target.ports ??= component.ports;
        return known;
      }
      component = { ...component, id: `${component.id}-${group}` };
    }
    ids.set(key(component.id), component.id);
    groupOf.set(component.id, group);
    maps[group].set(component.id, component);
    return component.id;
  };
  const connect = (from: string, to: string) => {
    if (from !== to) dependencies.set(`${from}>${to}`, { from, to, ...(groupOf.get(to) === "queue" ? { kind: "async" as const } : {}) });
  };

  const byWorkload = new Map<string, string>();
  const byBuild = new Map<string, string>();
  for (const w of workloads) {
    if (!NAME.test(w.name)) continue;
    const engine = IMAGES.find(([pattern]) => pattern.test(w.image))?.[1];
    const ports = w.ports.length ? w.ports : k8sPorts.get(key(w.name));
    const id = add(engine?.group ?? "service", {
      id: w.name,
      ...(engine ? { kind: engine.kind } : /^(nginx|traefik|envoy|haproxy|kong|caddy)$/.test(w.image) ? { kind: "gateway" } : {}),
      ...(ports?.length ? { ports: [...new Set(ports)].slice(0, 20) } : {}),
    });
    byWorkload.set(w.name, id);
    if (w.build !== undefined && !engine) byBuild.set(w.build, id);
  }
  for (const w of workloads) {
    const from = byWorkload.get(w.name);
    if (!from) continue;
    for (const target of w.dependsOn) {
      const to = byWorkload.get(target);
      if (to) connect(from, to);
    }
  }
  for (const name of externalNames) if (NAME.test(name)) add("external", { id: name });

  const serviceDirs = new Map<string, string>();
  for (const p of apps.sort((a, b) => a.dir.localeCompare(b.dir))) {
    const base = p.dir ? p.dir.slice(p.dir.lastIndexOf("/") + 1) : projectName;
    const name = NAME.test(p.name) ? p.name : NAME.test(base) ? base : "app";
    const id = byBuild.get(p.dir) ?? add("service", { id: name, tech: p.tech });
    const service = services.get(id);
    if (service) service.tech ??= p.tech;
    serviceDirs.set(p.dir, id);
  }
  /** the service whose directory contains `dir` */
  const owner = (dir: string): string | undefined => {
    for (let current = dir; ; current = dirOf(current)) {
      const id = serviceDirs.get(current);
      if (id || current === "") return id;
    }
  };

  const engineId = (engine: string, from: string): string => {
    const group = ENGINE_GROUP[engine];
    const same = [...maps[group].values()].filter((c) => c.kind === engine);
    // prefer one the service already depends on
    return same.find((c) => dependencies.has(`${from}>${c.id}`))?.id ?? same[0]?.id ?? add(group, { id: engine, kind: engine });
  };
  const use = (from: string, engine: string) => connect(from, engineId(engine, from));

  for (const p of apps) {
    const from = serviceDirs.get(p.dir);
    if (!from) continue;
    for (const dep of p.deps) {
      const module = Object.keys(SDKS).find((s) => s === dep || (s.includes(".") && dep.startsWith(`${s}/`)));
      if (module) use(from, SDKS[module]);
      const vendor = Object.keys(EXTERNAL_SDKS).find((s) => s === dep || (s.includes(".") && dep.startsWith(`${s}/`)));
      if (vendor) connect(from, add("external", { id: EXTERNAL_SDKS[vendor].toLowerCase(), name: EXTERNAL_SDKS[vendor] }));
    }
  }
  for (const { dir, engine } of providers) {
    const from = owner(dir);
    if (from) use(from, engine);
    else engineId(engine, "");
  }

  const routes: Route[] = [];
  for (const r of routeFiles) {
    const service = owner(r.base);
    const text = r.file ? await read(r.file) : null;
    const methods = text === null ? [] : exportedMethods(text);
    for (const method of methods.length ? methods : ["ANY"]) routes.push({ method, path: r.path, ...(service ? { service } : {}) });
  }

  const cap = <T>(list: T[], name: keyof typeof LIMITS): T[] => {
    if (list.length <= LIMITS[name]) return list;
    truncated = true;
    warnings.push(`Only the first ${LIMITS[name]} of ${list.length} ${name} are included`);
    return list.slice(0, LIMITS[name]);
  };
  const manifest: Manifest = {
    projectName,
    services: cap([...services.values()], "services"),
    datastores: cap([...datastores.values()], "datastores"),
    queues: cap([...queues.values()], "queues"),
    externalApis: cap([...external.values()], "externalApis"),
    dependencies: cap([...dependencies.values()], "dependencies"),
    tables: cap([...tables.values()], "tables").map((t) => ({ name: t.name, columns: t.columns.slice(0, MAX_COLUMNS) })),
    routes: cap(routes, "routes"),
    ...(truncated ? { truncated } : {}),
  };
  return { manifest, files: opened, warnings };
}
