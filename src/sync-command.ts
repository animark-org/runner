// `animark sync [dir] -o <file>`: exit 0 when the diagram is valid, 1 when it is not (nothing is written).
import path from "node:path";
import type { RunnerClient } from "./client";
import type { Log } from "./render";
import { checkOutput, scan, SYNC_TOOL, synchronise, type SyncReply } from "./sync";

export interface SyncCommand {
  dir: string;
  output?: string;
  cwd: string;
  view: string;
  prune: boolean;
  dryRun: boolean;
  direction?: "TB" | "LR";
  theme?: "light" | "dark";
}

function report({ view, summary, changed }: SyncReply, target: string, state: string, log: Log): void {
  log.out(`animark sync: ${view} → ${target} (${changed ? state : "up to date"})`);
  log.out(`  nodes  +${summary.addedNodes.length} -${summary.removedNodes.length}   edges +${summary.addedEdges.length} -${summary.removedEdges.length}`);
  log.out(`  preserved ${summary.preservedPinsCount} @pin, ${summary.preservedLinksCount} @link`);
  for (const [label, values] of [
    ["added", summary.addedNodes],
    ["removed", summary.removedNodes],
    ["updated", summary.updatedNodes.map((n) => n.id)],
  ] as const) {
    if (values.length) log.out(`  ${label}: ${values.join(", ")}`);
  }
}

export async function syncCommand(connect: () => Promise<RunnerClient>, command: SyncCommand, log: Log): Promise<number> {
  if (command.output !== undefined) checkOutput(command.output);
  const output = command.output === undefined ? undefined : path.resolve(command.cwd, command.output);
  const { manifest, warnings } = await scan(command.dir);
  for (const warning of warnings) log.err(`warning: ${warning}`);

  const client = await connect();
  const args = {
    view: command.view,
    manifest,
    pruneRemoved: command.prune,
    ...(command.direction ? { direction: command.direction } : {}),
    ...(command.theme ? { theme: command.theme } : {}),
  };
  const { reply, written } = await synchronise({ output, dryRun: command.dryRun, args }, (merged) => client.request(SYNC_TOOL, merged));

  for (const warning of reply.warnings) log.err(`warning: ${warning}`);
  if (!reply.validation.valid) {
    for (const error of reply.validation.errors) log.err(`error: ${error.line ? `line ${error.line}: ` : ""}${error.message}`);
    log.err("animark: the merged diagram is invalid, nothing was written");
    return 1;
  }
  // without a file the diagram itself is the output
  if (output === undefined) log.out(reply.dsl);
  else report(reply, path.relative(command.cwd, output), written ? "written" : "dry run, not written", log);
  return 0;
}
