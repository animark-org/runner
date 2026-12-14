// Table structure from SQL migrations, Prisma and Drizzle schemas. Only identifiers and type names are
// kept: defaults, string literals and comments can hold secrets and are dropped before reading.

export interface Column {
  name: string;
  type: string;
  primaryKey?: boolean;
  nullable?: boolean;
  unique?: boolean;
  references?: { table: string; column?: string };
}

export interface Table {
  name: string;
  columns: Column[];
}

/** keyed by lower-case name, so a later migration amends the same table */
export type Tables = Map<string, Table>;

const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const unquote = (raw: string): string => {
  const last = raw.trim().split(".").pop() ?? "";
  return last.replace(/^["`[]|["`\]]$/g, "");
};

// ───────────────────────── SQL ─────────────────────────

function cleanSql(sql: string): string {
  return sql.replace(/'(?:''|\\.|[^'\\])*'|--[^\n]*|\/\*[\s\S]*?\*\/|\$([A-Za-z_]*)\$[\s\S]*?\$\1\$|"[^"\n]*"/g, (m) => {
    if (m.startsWith('"')) return m;
    return m.startsWith("'") || m.startsWith("$") ? "''" : " ";
  });
}

function splitTopLevel(body: string, separator = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (c === separator && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

const NAME = String.raw`(?:(?:"[^"]+"|\`[^\`]+\`|[\w$]+)\.)?(?:"[^"]+"|\`[^\`]+\`|[\w$]+)`;
const CREATE = new RegExp(String.raw`^create\s+(?:(?:global|local|temp|temporary|unlogged)\s+)*table\s+(?:if\s+not\s+exists\s+)?(${NAME})\s*\(([\s\S]*)\)`, "i");
const ALTER = new RegExp(String.raw`^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${NAME})\s+([\s\S]*)$`, "i");
const DROP = new RegExp(String.raw`^drop\s+table\s+(?:if\s+exists\s+)?(${NAME})`, "i");
const REFERENCES = new RegExp(String.raw`\breferences\s+(${NAME})\s*(?:\(\s*([^),]+)[^)]*\))?`, "i");
const TYPE = /^([A-Za-z_]\w*(?:\s+(?:precision|varying))?)\s*(\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(\s*\[\])?/i;

function findColumn(table: Table, name: string): Column | undefined {
  return table.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
}

function addColumn(table: Table, item: string): void {
  const m = /^("[^"]+"|`[^`]+`|[\w$]+)\s+([\s\S]+)$/.exec(item);
  if (!m) return;
  const name = unquote(m[1]);
  const type = TYPE.exec(m[2].trim());
  if (!IDENT.test(name) || !type || findColumn(table, name)) return;
  const rest = m[2].slice(type[0].length);
  const primaryKey = /\bprimary\s+key\b/i.test(rest);
  const ref = REFERENCES.exec(rest);
  table.columns.push({
    name,
    type: `${type[1].replace(/\s+/g, "_")}${type[2]?.replace(/\s+/g, "") ?? ""}${type[3] ? "[]" : ""}`,
    ...(primaryKey ? { primaryKey } : {}),
    ...(!primaryKey && !/\bnot\s+null\b/i.test(rest) ? { nullable: true } : {}),
    ...(/\bunique\b/i.test(rest) ? { unique: true } : {}),
    ...(ref ? { references: reference(ref) } : {}),
  });
}

function reference(match: RegExpExecArray): { table: string; column?: string } {
  const column = match[2] ? unquote(match[2]) : "";
  return { table: unquote(match[1]), ...(IDENT.test(column) ? { column } : {}) };
}

/** true when the item was a table constraint */
function addConstraint(table: Table, item: string): boolean {
  const body = item.replace(/^constraint\s+(?:"[^"]+"|`[^`]+`|[\w$]+)\s+/i, "");
  const m = /^(primary\s+key|foreign\s+key|unique(?:\s+key|\s+index)?|check|key|index|exclude)\b[^(]*\(([^)]*)\)/i.exec(body);
  if (!m) return false;
  const kind = m[1].toLowerCase().split(/\s+/)[0];
  const columns = splitTopLevel(m[2]).map((c) => unquote(c.split(/\s+/)[0]));
  for (const name of columns) {
    const column = findColumn(table, name);
    if (!column) continue;
    if (kind === "primary") {
      column.primaryKey = true;
      delete column.nullable;
    } else if (kind === "unique" && columns.length === 1) column.unique = true;
    else if (kind === "foreign") {
      const ref = REFERENCES.exec(body);
      if (ref) column.references = reference(ref);
    }
  }
  return true;
}

export function readSql(sql: string, tables: Tables): void {
  for (const raw of cleanSql(sql).split(";")) {
    const statement = raw.trim();
    const create = CREATE.exec(statement);
    if (create) {
      const name = unquote(create[1]);
      if (!IDENT.test(name) || tables.has(name.toLowerCase())) continue;
      const table: Table = { name, columns: [] };
      // constraints last: they refer to columns
      const items = splitTopLevel(create[2]);
      const constraint = /^(constraint|primary\s+key|foreign\s+key|unique\s*(key|index)?\s*[("`\w]*\s*\(|check\s*\(|key\s|index\s|exclude\s)/i;
      for (const item of items) if (!constraint.test(item)) addColumn(table, item);
      for (const item of items) if (constraint.test(item)) addConstraint(table, item);
      tables.set(name.toLowerCase(), table);
      continue;
    }
    const alter = ALTER.exec(statement);
    if (alter) {
      const table = tables.get(unquote(alter[1]).toLowerCase());
      if (!table) continue;
      for (const clause of splitTopLevel(alter[2])) {
        const drop = /^drop\s+column\s+(?:if\s+exists\s+)?("[^"]+"|`[^`]+`|[\w$]+)/i.exec(clause);
        if (drop) table.columns = table.columns.filter((c) => c.name.toLowerCase() !== unquote(drop[1]).toLowerCase());
        const add = /^add\s+([\s\S]+)$/i.exec(clause);
        if (add && !addConstraint(table, add[1])) addColumn(table, add[1].replace(/^column\s+(?:if\s+not\s+exists\s+)?/i, ""));
      }
      continue;
    }
    const drop = DROP.exec(statement);
    if (drop) tables.delete(unquote(drop[1]).toLowerCase());
  }
}

// ───────────────────────── Prisma ─────────────────────────

const PRISMA_SCALARS = new Set(["String", "Boolean", "Int", "BigInt", "Float", "Decimal", "DateTime", "Json", "Bytes"]);

export function prismaProvider(source: string): string | undefined {
  return /^\s*datasource\s+\w+\s*\{[^}]*?\bprovider\s*=\s*"(\w{1,20})"/m.exec(source)?.[1];
}

export function readPrisma(source: string, tables: Tables): void {
  const text = source.replace(/"(?:\\.|[^"\\\n])*"|\/\/[^\n]*/g, (m) => (m.startsWith('"') ? '""' : ""));
  const models = [...text.matchAll(/^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm)];
  const modelNames = new Set(models.map((m) => m[1]));
  for (const [, model, body] of models) {
    const columns: Column[] = [];
    const relations: { fields: string[]; target: string; references: string[] }[] = [];
    let compound: string[] = [];
    for (const line of body.split("\n").map((l) => l.trim())) {
      const id = /^@@id\(\s*(?:fields\s*:\s*)?\[([^\]]*)\]/.exec(line);
      if (id) compound = id[1].split(",").map((s) => s.trim().replace(/\(.*$/, ""));
      const field = /^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/.exec(line);
      if (!field) continue;
      const [, name, type, list, optional, attrs] = field;
      if (modelNames.has(type)) {
        const fields = /\bfields\s*:\s*\[([^\]]*)\]/.exec(attrs)?.[1];
        const references = /\breferences\s*:\s*\[([^\]]*)\]/.exec(attrs)?.[1];
        const names = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
        if (fields && references) relations.push({ fields: names(fields), target: type, references: names(references) });
        continue;
      }
      const primaryKey = /@id\b/.test(attrs);
      columns.push({
        name,
        // enum names stay as they are
        type: `${PRISMA_SCALARS.has(type) ? type.toLowerCase() : type}${list ? "[]" : ""}`,
        ...(primaryKey ? { primaryKey } : {}),
        ...(optional ? { nullable: true } : {}),
        ...(/@unique\b/.test(attrs) ? { unique: true } : {}),
      });
    }
    for (const column of columns) if (compound.includes(column.name)) column.primaryKey = true;
    for (const r of relations) {
      r.fields.forEach((f, i) => {
        const column = columns.find((c) => c.name === f);
        if (column) column.references = { table: r.target, ...(r.references[i] ? { column: r.references[i] } : {}) };
      });
    }
    tables.set(model.toLowerCase(), { name: model, columns });
  }
}

// ───────────────────────── Drizzle ─────────────────────────

export const DRIZZLE_TABLE = /\b(?:pg|mysql|sqlite)Table\s*\(/;

/** The text between the brace at `open` and its partner, skipping strings */
function braceBody(source: string, open: number): string {
  let depth = 0;
  let quote = "";
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  return "";
}

export function readDrizzle(source: string, tables: Tables): void {
  const text = source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, quoted: string | undefined) => quoted ?? " ");
  const found = [...text.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:pg|mysql|sqlite)Table\s*\(\s*["'](\w+)["']\s*,[^{]{0,80}\{/g)];
  const byVariable = new Map(found.map((m) => [m[1], m[2]]));
  for (const match of found) {
    const columns: Column[] = [];
    for (const item of splitTopLevel(braceBody(text, match.index + match[0].length - 1))) {
      const m = /^(\w+)\s*:\s*(\w+)\s*\(\s*(?:["'](\w+)["'])?([\s\S]*)$/.exec(item);
      if (!m) continue;
      const [, key, type, columnName, rest] = m;
      const primaryKey = /\.primaryKey\s*\(/.test(rest);
      const ref = /\.references\s*\(\s*(?:\(\s*\)\s*(?::\s*\w+\s*)?=>)\s*(\w+)\.(\w+)/.exec(rest);
      columns.push({
        name: columnName ?? key,
        type,
        ...(primaryKey ? { primaryKey } : {}),
        ...(!primaryKey && !/\.notNull\s*\(/.test(rest) ? { nullable: true } : {}),
        ...(/\.unique\s*\(/.test(rest) ? { unique: true } : {}),
        ...(ref ? { references: { table: byVariable.get(ref[1]) ?? ref[1], column: ref[2] } } : {}),
      });
    }
    tables.set(match[2].toLowerCase(), { name: match[2], columns });
  }
}
