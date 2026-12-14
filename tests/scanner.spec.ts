// The scanner reports structure and nothing else: no secret may reach the manifest.
import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanWorkspace } from "../src/scanner";
import { tree } from "./helpers";

const SECRETS = ["xxx-env-secret", "compose-pass-123", "prisma-url-pass", "sql-default-secret", "sql-comment-secret", "route-body-secret", "k8s-secret-value", "drizzle-default-secret", "linked-secret"];

async function workspace(): Promise<string> {
  const outside = await tree({ "schema.sql": "CREATE TABLE linked_secret (id int);" });
  const root = await tree({
    ".env": "SECRET_KEY=xxx-env-secret\nDATABASE_URL=postgres://u:xxx-env-secret@db/app\n",
    ".env.production.yml": "services:\n  xxx-env-secret:\n    image: redis\n",
    "package.json": JSON.stringify({ name: "@acme/shop", dependencies: { next: "15", "@prisma/client": "6", ioredis: "5", stripe: "17" } }),
    "docker-compose.yml": [
      "services:",
      "  web:",
      "    build: .",
      "    ports:",
      '      - "3000:3000"',
      "    environment:",
      "      STRIPE_KEY: compose-pass-123",
      "    depends_on:",
      "      db:",
      "        condition: service_healthy",
      "      broker: { condition: service_started }",
      "  db:",
      "    image: registry.local:5000/library/postgres:16-alpine",
      "    environment:",
      "      - POSTGRES_PASSWORD=compose-pass-123",
      "  broker:",
      "    image: bitnami/kafka:3.7 # comment",
      "",
    ].join("\n"),
    "prisma/schema.prisma": [
      'datasource db {\n  provider = "postgresql"\n  url      = "postgresql://admin:prisma-url-pass@db/app"\n}',
      "model User {\n  id    String @id @default(uuid())\n  email String @unique\n  posts Post[]\n}",
      "model Post {\n  id       Int     @id\n  title    String?\n  authorId String\n  author   User    @relation(fields: [authorId], references: [id])\n}",
    ].join("\n"),
    "db/migrations/001_init.sql": [
      "-- sql-comment-secret",
      "CREATE TABLE IF NOT EXISTS public.audit_log (",
      "  id bigserial PRIMARY KEY,",
      "  token varchar(64) NOT NULL DEFAULT 'sql-default-secret',",
      '  "actor_id" uuid REFERENCES users(id)',
      ");",
      "INSERT INTO audit_log (token) VALUES ('sql-default-secret; CREATE TABLE nope (a int)');",
    ].join("\n"),
    "db/migrations/002_more.sql": "ALTER TABLE audit_log ADD COLUMN at timestamp NOT NULL;",
    "src/db/schema.ts": [
      'export const teams = pgTable("teams", { id: uuid("id").primaryKey(), key: text("key").default("drizzle-default-secret") });',
      'export const members = pgTable("members", { teamId: uuid("team_id").notNull().references(() => teams.id) });',
    ].join("\n"),
    "src/app/api/orders/[id]/route.ts": 'const k = "route-body-secret";\nexport async function GET() { return k; }\nexport const DELETE = handler;\n',
    "src/app/api/(public)/health/route.ts": "export const { GET, POST } = handlers;\n",
    "src/lib/payments.ts": 'export const key = "route-body-secret";\n',
    "k8s/deploy.yaml": [
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: cache",
      "spec:",
      "  template:",
      "    spec:",
      "      containers:",
      "      - name: cache",
      "        image: redis:7",
      "        env:",
      "        - name: PASSWORD",
      "          value: k8s-secret-value",
      "---",
      "kind: Secret",
      "metadata:",
      "  name: k8s-secret-value",
      "data:",
      "  password: k8s-secret-value",
    ].join("\n"),
    "services/billing/go.mod": "module github.com/acme/billing\n\nrequire (\n\tgithub.com/jackc/pgx/v5 v5.7.0\n)\n",
    "services/ml/pyproject.toml": '[project]\nname = "ml"\ndependencies = [\n  "psycopg[binary]>=3",\n  "aiokafka",\n]\n',
  });
  await symlink(path.join(outside, "schema.sql"), path.join(root, "db/migrations/003_link.sql"));
  return root;
}

describe("scanWorkspace", () => {
  it("recognises services, stores, queues and their connections", async () => {
    const { manifest, warnings } = await scanWorkspace(await workspace());
    expect(warnings).toEqual([]);
    expect(manifest.projectName).toBe("shop");
    expect(manifest.services.map((s) => s.id)).toEqual(["web", "billing", "ml"]);
    expect(manifest.services[0]).toMatchObject({ tech: "Next.js", ports: [3000] });
    expect(manifest.datastores.map((d) => [d.id, d.kind])).toEqual([["db", "postgres"], ["cache", "redis"]]);
    expect(manifest.queues).toEqual([{ id: "broker", kind: "kafka" }]);
    expect(manifest.externalApis).toEqual([{ id: "stripe", name: "Stripe" }]);
    const edges = manifest.dependencies.map((d) => `${d.from}>${d.to}`);
    expect(edges).toEqual(expect.arrayContaining(["web>db", "web>broker", "web>cache", "web>stripe", "billing>db", "ml>db", "ml>broker"]));
    expect(manifest.truncated).toBeUndefined();
  });

  it("reads table structure from Prisma, SQL and Drizzle", async () => {
    const { manifest } = await scanWorkspace(await workspace());
    const tables = Object.fromEntries(manifest.tables.map((t) => [t.name, t.columns]));
    expect(Object.keys(tables).sort()).toEqual(["Post", "User", "audit_log", "members", "teams"]);
    expect(tables.User).toEqual([{ name: "id", type: "string", primaryKey: true }, { name: "email", type: "string", unique: true }]);
    expect(tables.Post).toContainEqual({ name: "authorId", type: "string", references: { table: "User", column: "id" } });
    expect(tables.audit_log.map((c) => c.name)).toEqual(["id", "token", "actor_id", "at"]);
    expect(tables.audit_log[2]).toMatchObject({ references: { table: "users", column: "id" } });
    expect(tables.members).toEqual([{ name: "team_id", type: "uuid", references: { table: "teams", column: "id" } }]);
  });

  it("lists API routes with the methods they export", async () => {
    const { manifest } = await scanWorkspace(await workspace());
    expect(manifest.routes.map((r) => `${r.method} ${r.path} ${r.service}`)).toEqual([
      "GET /api/health web",
      "POST /api/health web",
      "GET /api/orders/[id] web",
      "DELETE /api/orders/[id] web",
    ]);
  });

  it("never opens .env files, follows links or repeats a secret", async () => {
    const result = await scanWorkspace(await workspace());
    expect(result.files.filter((f) => f.includes(".env") || f.includes("payments") || f.includes("003_link"))).toEqual([]);
    const everything = JSON.stringify(result);
    expect(everything).not.toContain("SECRET_KEY");
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(everything).not.toContain("linked_secret");
  });
});
