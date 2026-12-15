// Shared by `animark sync` and the MCP bridge: scan locally, let the backend merge, write the file.
import { mkdir, readFile, realpath, rename, stat, writeFile, lstat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors";
import { isDiagram } from "./files";
import { scanWorkspace, type Manifest, type ScanResult } from "./scanner";

export const SYNC_TOOL = "sync_from_codebase";
export const SYNC_VIEWS = ["architecture", "c4", "er", "flowchart"] as const;

export interface SyncSummary {
  addedNodes: string[];
  removedNodes: string[];
  updatedNodes: { id: string }[];
  staleNodes: string[];
  addedEdges: string[];
  removedEdges: string[];
  preservedPinsCount: number;
  preservedLinksCount: number;
}

export interface SyncReply {
  view: string;
  dsl: string;
  changed: boolean;
  summary: SyncSummary;
  warnings: string[];
  validation: { valid: boolean; errors: { line?: number; message: string }[] };
}

/** The `structuredContent` of the backend's answer, or an error that explains what it said */
export function parseSyncReply(reply: unknown): SyncReply {
  const { result, error } = reply as {
    result?: { structuredContent?: Partial<SyncReply> & { error?: { message?: string } }; isError?: boolean; content?: { text?: string }[] };
    error?: { message?: string };
  };
  if (error) throw new CliError(`The backend reported: ${error.message ?? "unknown error"}`);
  const data = result?.structuredContent;
  if (result?.isError || typeof data?.dsl !== "string" || !data.summary || !data.validation) {
    const reason = data?.error?.message ?? result?.content?.[0]?.text?.slice(0, 500);
    throw new CliError(`The backend could not synchronise the diagram${reason ? `: ${reason}` : ""}`);
  }
  return data as SyncReply;
}

export function checkOutput(output: string): void {
  if (!isDiagram(output)) throw new CliError("The output file must end in .animark or .amk");
}

export async function readExisting(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Resolves a path through its closest existing ancestor, so symlinks decide where it really is */
async function resolveReal(target: string): Promise<string> {
  let existing = path.resolve(target);
  const rest: string[] = [];
  while (!(await lstat(existing).catch(() => null))) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(await realpath(existing).catch(() => path.parse(existing).root), ...rest);
}

/** Resolves `target` and refuses anything, including through symlinks, that is not below `root` (which may not exist yet) */
export async function inside(root: string, target: string): Promise<string> {
  const realRoot = await resolveReal(root);
  const full = await resolveReal(path.resolve(realRoot, target));
  const relative = path.relative(realRoot, full);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new CliError(`${target} is outside ${root}`);
  return full;
}

/** Replaces the file in one step, so a failure never leaves half a diagram */
export async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const mode = (await stat(file).catch(() => null))?.mode;
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
  await rename(temporary, file);
}

export async function scan(root: string): Promise<ScanResult> {
  try {
    return await scanWorkspace(root);
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  }
}

export interface SyncRequest {
  /** absolute path of the diagram file; nothing is read or written without it */
  output?: string;
  dryRun: boolean;
  args: Record<string, unknown> & { manifest: Manifest | unknown };
}

export interface SyncOutcome {
  reply: SyncReply;
  /** the backend's raw JSON-RPC answer */
  raw: unknown;
  written: boolean;
}

export async function synchronise(request: SyncRequest, call: (args: Record<string, unknown>) => Promise<unknown>): Promise<SyncOutcome> {
  const { output, dryRun, args } = request;
  const onDisk = output === undefined ? undefined : await readExisting(output);
  const existingDsl = onDisk ?? args.existingDsl;
  const raw = await call({ ...args, ...(existingDsl === undefined ? {} : { existingDsl }) });
  const reply = parseSyncReply(raw);
  // a diagram the parser rejects must not replace a file
  const write = output !== undefined && !dryRun && reply.validation.valid && reply.dsl !== onDisk;
  if (write) {
    // the file may have been edited while the backend worked
    if ((await readExisting(output)) !== onDisk) throw new CliError(`${output} changed during the sync; run it again`);
    await writeAtomic(output, reply.dsl);
  }
  return { reply, raw, written: write };
}
