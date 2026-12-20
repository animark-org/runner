// `animark render`, including --watch.
import { watch } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { FORMATS, type Format, type RunnerClient, type RenderTheme, type ColorMode, type RenderLocale } from "./client";
import { CliError } from "./errors";
import { expandInputs, type InputFile } from "./files";
import { inside } from "./sync";

export interface RenderCommand {
  inputs: string[];
  cwd: string;
  output?: string;
  format?: Format;
  theme?: RenderTheme;
  colorMode?: ColorMode;
  locale?: RenderLocale;
  scale: number;
}

export interface Log {
  out: (line: string) => void;
  err: (line: string) => void;
}

interface Plan {
  /** set when `-o` is a directory: every output must stay below it */
  root?: string;
  format: Format;
  target: (file: InputFile) => string;
}

async function plan(command: RenderCommand, batch: boolean): Promise<Plan> {
  const output = command.output === undefined ? undefined : path.resolve(command.cwd, command.output);
  const toDirectory =
    output !== undefined && (batch || /[\\/]$/.test(command.output ?? "") || (await stat(output).then((s) => s.isDirectory(), () => false)));
  const extension = output && !toDirectory ? path.extname(output).slice(1).toLowerCase() : "";
  const inferred = FORMATS.find((f) => f === extension);
  const format = command.format ?? inferred ?? "svg";
  const renamed = (file: string) => `${file.slice(0, file.length - path.extname(file).length)}.${format}`;
  return {
    format,
    root: toDirectory ? output : undefined,
    target: (file) => {
      if (output === undefined) return renamed(file.path);
      if (!toDirectory) return output;
      return path.join(output, renamed(path.relative(file.base, file.path)));
    },
  };
}

function checkTargets(files: InputFile[], target: Plan["target"]): void {
  const sources = new Set(files.map((f) => f.path));
  const taken = new Map<string, string>();
  for (const file of files) {
    const out = target(file);
    if (sources.has(out)) throw new CliError(`Refusing to overwrite the source file ${out}`);
    const other = taken.get(out);
    if (other) throw new CliError(`${other} and ${file.path} would both write ${out}`);
    taken.set(out, file.path);
  }
}

/** @param seen last successfully rendered source per file: watchers also report events that changed nothing */
async function renderFile(client: RunnerClient, command: RenderCommand, { format, target, root }: Plan, file: InputFile, log: Log, seen?: Map<string, string>): Promise<void> {
  const out = root === undefined ? target(file) : await inside(root, target(file));
  const dsl = await readFile(file.path, "utf8");
  if (seen?.get(file.path) === dsl) return;
  const data = await client.render(dsl, { format, theme: command.theme, colorMode: command.colorMode, locale: command.locale, scale: command.scale });
  await mkdir(path.dirname(out), { recursive: true });
  // previewers watching the output must never see half a file
  const partial = `${out}.${process.pid}.tmp`;
  await writeFile(partial, data);
  await rename(partial, out);
  seen?.set(file.path, dsl);
  log.out(`${path.relative(command.cwd, file.path)} -> ${path.relative(command.cwd, out)}`);
}

/** @returns the process exit code: 1 when a diagram could not be rendered */
export async function renderCommand(client: RunnerClient, command: RenderCommand, log: Log, seen?: Map<string, string>): Promise<number> {
  const { files, batch } = await expandInputs(command.inputs, command.cwd);
  if (files.length === 0) throw new CliError("No .animark / .amk files matched");
  const planned = await plan(command, batch);
  checkTargets(files, planned.target);
  let code = 0;
  for (const file of files) {
    try {
      await renderFile(client, command, planned, file, log, seen);
    } catch (e) {
      code = Math.max(code, e instanceof CliError ? e.exitCode : 2);
      log.err(`${path.relative(command.cwd, file.path)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return code;
}

const DEBOUNCE_MS = 150;

/** Re-renders on save until the signal aborts. New files matching the inputs are picked up too. */
export async function watchCommand(client: RunnerClient, command: RenderCommand, log: Log, signal: AbortSignal): Promise<number> {
  const seen = new Map<string, string>();
  await renderCommand(client, command, log, seen);
  const initial = await expandInputs(command.inputs, command.cwd);
  const planned = await plan(command, initial.batch);

  const timers = new Map<string, NodeJS.Timeout>();
  // renders run one after another, so two quick saves of a file cannot finish out of order
  let queue = Promise.resolve();
  const changed = (changedPath: string) => {
    clearTimeout(timers.get(changedPath));
    timers.set(
      changedPath,
      setTimeout(() => {
        timers.delete(changedPath);
        queue = queue.then(async () => {
          try {
            const { files } = await expandInputs(command.inputs, command.cwd);
            const file = files.find((f) => f.path === changedPath);
            if (file) await renderFile(client, command, planned, file, log, seen);
          } catch (e) {
            log.err(`${path.relative(command.cwd, changedPath)}: ${e instanceof Error ? e.message : String(e)}`);
          }
        });
      }, DEBOUNCE_MS),
    );
  };

  // directories are watched rather than files: editors often save by renaming over the original
  const roots = new Map<string, boolean>();
  for (const file of initial.files) roots.set(initial.batch ? file.base : path.dirname(file.path), initial.batch);
  const watchers = [...roots].map(([dir, recursive]) =>
    watch(dir, { recursive }, (_event, name) => {
      if (name) changed(path.join(dir, name.toString()));
    }),
  );
  log.err("animark: watching for changes (Ctrl+C to stop)");

  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  for (const watcher of watchers) watcher.close();
  for (const timer of timers.values()) clearTimeout(timer);
  await queue;
  return 0;
}
