// MCP stdio transport (one JSON-RPC message per line) bridged to the backend's HTTP endpoint.
// stdout carries protocol messages only; everything else goes to stderr.
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { CliError } from "./errors";
import { checkOutput, inside, scan, SYNC_TOOL, synchronise } from "./sync";

export type Forward = (message: unknown) => Promise<unknown>;

const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

export async function runBridge(input: Readable, output: Writable, forward: Forward): Promise<void> {
  const write = (message: unknown) => output.write(`${JSON.stringify(message)}\n`);
  const pending = new Set<Promise<void>>();

  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === "") continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      write(failure(null, -32700, "Parse error"));
      continue;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      write(failure(null, -32600, "Invalid Request"));
      continue;
    }
    const { id, method } = message as { id?: unknown; method?: unknown };
    // the backend is stateless: notifications and client responses have nowhere to go
    if (id === undefined || typeof method !== "string") continue;

    const task: Promise<void> = forward(message)
      .then(
        (reply) => {
          // endpoint-level errors come back with `id: null`; the client needs the request id
          const body = reply as { id?: unknown; error?: unknown };
          write(body.error !== undefined && body.id === null ? { ...body, id } : body);
        },
        (e: unknown) => {
          write(failure(id, -32000, e instanceof Error ? e.message : String(e)));
        },
      )
      .finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}

interface ToolSchema {
  properties?: Record<string, unknown>;
  required?: string[];
}

interface Rpc {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: Record<string, unknown> };
  result?: { tools?: { name?: string; description?: string; inputSchema?: ToolSchema }[] };
}

const LOCAL_ARGS = {
  workspacePath: { type: "string", description: "Directory to scan locally for the manifest (default: the directory animark mcp works in)" },
  outputPath: { type: "string", description: "The .animark file to merge into and write, relative to workspacePath" },
  dryRun: { type: "boolean", description: "Return the merged DSL without writing outputPath" },
};

/** Advertises the arguments this bridge handles, and drops `manifest` from the required ones */
function describeSync(reply: unknown): unknown {
  const tool = (reply as Rpc).result?.tools?.find((t) => t.name === SYNC_TOOL);
  if (!tool?.inputSchema) return reply;
  tool.inputSchema.properties = { ...tool.inputSchema.properties, ...LOCAL_ARGS };
  tool.inputSchema.required = (tool.inputSchema.required ?? []).filter((r) => r !== "manifest");
  tool.description = `${tool.description ?? ""} Omit manifest to scan the workspace locally: only the structural summary is sent.`;
  return reply;
}

const text = (value: unknown, name: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) throw new CliError(`${name} must be a non-empty string`);
  return value;
};

/**
 * Adds the local half of `sync_from_codebase`: scan the workspace, read and write the diagram file.
 * `root` bounds both, because the arguments come from a model.
 */
export function withCodebaseSync(forward: Forward, root: string): Forward {
  return async (message) => {
    const rpc = message as Rpc;
    if (rpc.method === "tools/list") return describeSync(await forward(message));
    if (rpc.method !== "tools/call" || rpc.params?.name !== SYNC_TOOL) return forward(message);

    const { workspacePath, outputPath, dryRun, ...args } = rpc.params.arguments ?? {};
    const local = workspacePath !== undefined || outputPath !== undefined || args.manifest === undefined;
    if (!local) return forward({ ...rpc, params: { name: SYNC_TOOL, arguments: args } });
    try {
      const workspace = await inside(root, text(workspacePath, "workspacePath") ?? ".");
      const output = text(outputPath, "outputPath");
      if (output !== undefined) checkOutput(output);
      const file = output === undefined ? undefined : await inside(root, path.resolve(workspace, output));
      const scanned = workspacePath !== undefined || args.manifest === undefined ? await scan(workspace) : undefined;
      const { raw, reply, written } = await synchronise(
        { output: file, dryRun: dryRun === true, args: { ...args, manifest: args.manifest ?? scanned?.manifest } },
        (merged) => forward({ ...rpc, params: { name: SYNC_TOOL, arguments: merged } }),
      );
      const data = {
        ...reply,
        ...(file === undefined ? {} : { outputPath: file, written, dryRun: dryRun === true }),
        ...(scanned ? { scannedFiles: scanned.files, scanWarnings: scanned.warnings } : {}),
      };
      return { ...(raw as object), result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data } };
    } catch (e) {
      // a tool error, so the model can read the reason and retry
      const data = { error: { code: "SYNC_FAILED", message: e instanceof Error ? e.message : String(e) } };
      return { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: true } };
    }
  };
}
