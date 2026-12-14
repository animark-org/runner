// A small YAML subset reader, enough to walk compose and Kubernetes files: block maps and lists,
// quoted and plain scalars, one-line [..] lists. Block scalars are skipped; anchors are not resolved.
export type Yaml = string | Yaml[] | { [key: string]: Yaml };

interface Line {
  indent: number;
  text: string;
}

const MAX_DEPTH = 32;

function stripComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      // a quote only opens a scalar at its start, not inside a word such as don't
      if (i === 0 || /[\s[{,:-]/.test(line[i - 1])) quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function scalar(raw: string): Yaml {
  const text = raw.trim().replace(/^&\S+\s*/, "");
  if (text.startsWith("[") && text.endsWith("]")) return text.slice(1, -1).split(",").map((s) => scalar(s)).filter((s) => s !== "");
  if (text.startsWith("{")) return Object.create(null) as Record<string, Yaml>;
  if (/^(["']).*\1$/.test(text)) return text.slice(1, -1);
  return text;
}

const KEY = /^("[^"]*"|'[^']*'|[^\s"'][^:]*?|):(?:\s+(.*))?$/;

function parseBlock(lines: Line[], cursor: { at: number }, depth: number): Yaml {
  const first = lines[cursor.at];
  if (!first || depth > MAX_DEPTH) return "";
  const indent = first.indent;
  if (first.text === "-" || first.text.startsWith("- ")) {
    const list: Yaml[] = [];
    while (cursor.at < lines.length && lines[cursor.at].indent === indent && /^-(\s|$)/.test(lines[cursor.at].text)) {
      const rest = lines[cursor.at].text.slice(1).trimStart();
      if (rest === "") {
        cursor.at++;
        list.push(lines[cursor.at]?.indent > indent ? parseBlock(lines, cursor, depth + 1) : "");
      } else if (KEY.test(rest)) {
        // `- key: value` opens a map indented to the column of `key`
        lines[cursor.at] = { indent: indent + (lines[cursor.at].text.length - rest.length), text: rest };
        list.push(parseBlock(lines, cursor, depth + 1));
      } else {
        list.push(scalar(rest));
        cursor.at++;
      }
    }
    return list;
  }

  const map = Object.create(null) as Record<string, Yaml>;
  while (cursor.at < lines.length && lines[cursor.at].indent >= indent) {
    const line = lines[cursor.at];
    const match = line.indent === indent ? KEY.exec(line.text) : null;
    cursor.at++;
    if (!match) continue;
    const key = String(scalar(match[1]));
    const value = (match[2] ?? "").trim();
    if (/^[|>][+-]?\d*$/.test(value)) {
      while (cursor.at < lines.length && lines[cursor.at].indent > indent) cursor.at++;
      map[key] = "";
    } else if (value === "" || /^&\S+$/.test(value)) {
      const next = lines[cursor.at];
      const nested = next && (next.indent > indent || (next.indent === indent && /^-(\s|$)/.test(next.text)));
      map[key] = nested ? parseBlock(lines, cursor, depth + 1) : "";
    } else map[key] = scalar(value);
  }
  return map;
}

/** One value per `---` document */
export function parseYaml(source: string): Yaml[] {
  return source.split(/^---[^\n]*$/m).map((doc) => {
    const lines: Line[] = [];
    for (const raw of doc.split(/\r?\n/)) {
      const text = stripComment(raw).trimEnd();
      if (text.trim() !== "") lines.push({ indent: text.length - text.trimStart().length, text: text.trimStart() });
    }
    return parseBlock(lines, { at: 0 }, 0);
  });
}

export const asMap = (value: Yaml | undefined): Record<string, Yaml> | undefined =>
  typeof value === "object" && !Array.isArray(value) ? value : undefined;
export const asList = (value: Yaml | undefined): Yaml[] => (Array.isArray(value) ? value : []);
export const asText = (value: Yaml | undefined): string => (typeof value === "string" ? value : "");
