// Turns CLI arguments (files, directories, glob patterns) into a list of diagram files.
import { glob, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors";

export const EXTENSIONS = [".animark", ".amk"];
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

export interface InputFile {
  path: string;
  /** directory whose structure is reproduced below an output directory */
  base: string;
}

export interface Expanded {
  files: InputFile[];
  /** true when an argument named a directory or a pattern, so `-o` is a directory */
  batch: boolean;
}

export const isDiagram = (file: string) => EXTENSIONS.includes(path.extname(file).toLowerCase());
const isPattern = (input: string) => /[*?{}[\]]/.test(input);

async function walk(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) found.push(...(await walk(full)));
    } else if (entry.isFile() && isDiagram(entry.name)) found.push(full);
  }
  return found;
}

/** True when `file` really lives below `base`, after resolving symlinks */
async function contained(base: string, file: string): Promise<boolean> {
  const [realBase, realFile] = await Promise.all([realpath(base), realpath(file)]).catch(() => [] as string[]);
  if (realBase === undefined || realFile === undefined) return false;
  const relative = path.relative(realBase, realFile);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The leading part of a pattern that has no wildcards */
export function patternBase(pattern: string): string {
  const parts = pattern.split(/[\\/]/);
  const first = parts.findIndex(isPattern);
  return parts.slice(0, first).join("/") || (pattern.startsWith("/") ? "/" : ".");
}

export async function expandInputs(inputs: string[], cwd: string): Promise<Expanded> {
  const files = new Map<string, InputFile>();
  let batch = inputs.length > 1;
  for (const input of inputs) {
    const full = path.resolve(cwd, input);
    // an existing path wins over its reading as a pattern: `app/[id].amk` is a file
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) {
      files.set(full, { path: full, base: path.dirname(full) });
    } else if (info?.isDirectory()) {
      batch = true;
      // a symlink named *.amk must not make the CLI read (and upload) a file elsewhere
      for (const file of await walk(full)) if (await contained(full, file)) files.set(file, { path: file, base: full });
    } else if (isPattern(input)) {
      batch = true;
      const base = path.resolve(cwd, patternBase(input));
      for await (const match of glob(input, { cwd, exclude: (name) => SKIPPED_DIRS.has(path.basename(String(name))) })) {
        const file = path.resolve(cwd, match);
        if (isDiagram(file) && (await stat(file)).isFile() && (await contained(base, file))) files.set(file, { path: file, base });
      }
    } else {
      throw new CliError(`No such file or directory: ${input}`);
    }
  }
  return { files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), batch };
}
