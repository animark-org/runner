// Argument parsing and command dispatch. `main.ts` is the executable entry point.
import path from "node:path";
import { parseArgs } from "node:util";
import { checkCommand, FAIL_ON, REPORT_FORMATS } from "./check";
import { inferLocale, MIN_RUNNER_RENDER_OPTIONS } from "./compat";
import { BACKEND_MODES, COLOR_MODES, FORMATS, RENDER_LOCALES, RENDER_THEMES, resolveBackend, RunnerClient, type BackendMode, type Env } from "./client";
import { DAEMON_ACTIONS, daemonCommand, DEFAULT_IMAGE, type Docker } from "./daemon";
import { CliError } from "./errors";
import { redact } from "./redact";
import { runBridge, withCodebaseSync } from "./mcp-bridge";
import { renderCommand, watchCommand, type Log } from "./render";
import { SYNC_VIEWS } from "./sync";
import { syncCommand } from "./sync-command";

export const VERSION = "1.1.0";

export const USAGE = `animark ${VERSION}

Usage:
  animark render <file|dir|glob>... [-o <file|dir>] [--format svg|png|gif|mp4] [--theme paper|paper-dark|light|dark] [--color-mode semantic|literal] [--locale en|zh-CN|zh-TW|zh-HK|ja]
                                      [--scale 2] [--timeout <seconds>] [--watch]
  animark validate <file|dir|glob>... [--fail-on error|warning|none] [--format text|json | --json]
  animark lint <file|dir|glob>...     [--fail-on error|warning|none] [--format text|json | --json] [--style]
  animark sync [dir] -o <file.animark> [--view architecture|c4|er|flowchart] [--prune] [--dry-run]
                                      [--direction TB|LR] [--theme light|dark]
  animark daemon <start|stop|status|logs> [--port 8787] [--image <ref>] [--follow]
  animark mcp [--workspace <dir>]

Options:
  --backend auto|local|cloud   default: auto
  --timeout <seconds>          per request; default 180 (local), 700 for local gif / mp4; the cloud is capped at 60
  --locale                     language of text a diagram draws itself; default from LC_ALL / LANG (zh* -> zh-CN, else en)
  --image <ref>                (daemon) default ghcr.io/animark-org/runner:1.2.0, the pinned build without ffmpeg (SVG, PNG, GIF).
                               For MP4 export use the ffmpeg build: --image ghcr.io/animark-org/runner:1.2.0-ffmpeg
  --style                      (lint) also run the visual-spec style rules; needs a backend with MCP 2.1.0 or newer

Environment:
  ANIMARK_RUNNER_URL    local runner (default http://127.0.0.1:8787)
  ANIMARK_RUNNER_TOKEN  bearer token of the local runner
  ANIMARK_API_KEY       cloud credential; allows \`auto\` to fall back to www.animark.org

  ANIMARK_ALLOW_INSECURE_HTTP=1  accept plain http to a non-loopback ANIMARK_RUNNER_URL

Output: results go to stdout (with --json: one JSON document and nothing else);
progress, warnings and errors go to stderr.
Exit codes: 0 ok, 1 a diagram failed, 2 usage, configuration or backend error`;

export interface CliDeps {
  env: Env;
  cwd: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  docker: Docker;
  log: Log;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  /** ends `render --watch` */
  signal: () => AbortSignal;
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        format: { type: "string" },
        theme: { type: "string" },
        "color-mode": { type: "string" },
        locale: { type: "string" },
        timeout: { type: "string" },
        style: { type: "boolean" },
        scale: { type: "string" },
        watch: { type: "boolean", short: "w" },
        backend: { type: "string" },
        "fail-on": { type: "string" },
        port: { type: "string" },
        image: { type: "string" },
        follow: { type: "boolean", short: "f" },
        json: { type: "boolean" },
        view: { type: "string" },
        prune: { type: "boolean" },
        "dry-run": { type: "boolean" },
        direction: { type: "string" },
        workspace: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  }
}

function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new CliError(`${flag} must be one of: ${allowed.join(", ")}`);
  return value as T;
}

function numberIn(flag: string, value: string | undefined, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !(n >= min && n <= max)) throw new CliError(`${flag} must be a number from ${min} to ${max}`);
  return n;
}

async function dispatch(argv: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parse(argv);
  const timeoutSeconds = numberIn("--timeout", values.timeout, 1, 3600);
  const mode: BackendMode = oneOf("--backend", values.backend, BACKEND_MODES) ?? "auto";
  const connect = async () => new RunnerClient(await resolveBackend(mode, deps.env, deps, deps.log.err), { ...deps, notify: deps.log.err }, { timeoutSeconds });
  if (values.version) {
    deps.log.out(VERSION);
    deps.log.out(await backendLine(connect));
    return 0;
  }
  const [command, ...inputs] = positionals;
  if (values.help || command === undefined || command === "help") {
    // a bare `animark` is a usage error: it must not pollute stdout
    if (command === undefined && !values.help) {
      deps.log.err(USAGE);
      return 2;
    }
    deps.log.out(USAGE);
    return 0;
  }
  if (values.style && command !== "lint") throw new CliError("--style belongs to `animark lint`");
  const needInputs = () => {
    if (inputs.length === 0) throw new CliError(`animark ${command} needs a file, directory or pattern`);
  };

  switch (command) {
    case "render": {
      needInputs();
      const options = {
        inputs,
        cwd: deps.cwd,
        output: values.output,
        format: oneOf("--format", values.format, FORMATS),
        theme: oneOf("--theme", values.theme, RENDER_THEMES),
        colorMode: oneOf("--color-mode", values["color-mode"], COLOR_MODES),
        // always sent: the diagram's own text (legends, counts) is drawn in the language of the shell unless told otherwise
        locale: oneOf("--locale", values.locale, RENDER_LOCALES) ?? inferLocale(deps.env),
        scale: numberIn("--scale", values.scale, 0.5, 4) ?? 2,
      };
      const client = await connect();
      // only what the user asked for: an inferred locale is not worth a notice
      const asked = [values.theme && "--theme", values["color-mode"] && "--color-mode", values.locale && "--locale"].filter(Boolean);
      if (asked.length > 0) client.warnIfOlder(MIN_RUNNER_RENDER_OPTIONS, asked.join(", "));
      return values.watch ? watchCommand(client, options, deps.log, deps.signal()) : renderCommand(client, options, deps.log);
    }
    case "validate":
    case "lint": {
      needInputs();
      if (values.json && values.format !== undefined && values.format !== "json") throw new CliError("--json conflicts with --format");
      const options = {
        kind: command,
        inputs,
        cwd: deps.cwd,
        failOn: oneOf("--fail-on", values["fail-on"], FAIL_ON) ?? "error",
        format: values.json ? "json" : (oneOf("--format", values.format, REPORT_FORMATS) ?? "text"),
        style: values.style ?? false,
      } as const;
      return checkCommand(await connect(), options, deps.log);
    }
    case "sync": {
      if (inputs.length > 1) throw new CliError("animark sync takes one directory");
      const dryRun = values["dry-run"] ?? false;
      if (values.output === undefined && !dryRun) throw new CliError("animark sync needs -o <file.animark> (or --dry-run)");
      const options = {
        dir: path.resolve(deps.cwd, inputs[0] ?? "."),
        output: values.output,
        cwd: deps.cwd,
        view: oneOf("--view", values.view, SYNC_VIEWS) ?? "architecture",
        prune: values.prune ?? false,
        dryRun,
        direction: oneOf("--direction", values.direction, ["TB", "LR"] as const),
        theme: oneOf("--theme", values.theme, ["light", "dark"] as const),
      };
      return syncCommand(connect, options, deps.log);
    }
    case "daemon": {
      const action = oneOf("daemon", inputs[0], DAEMON_ACTIONS);
      if (!action) throw new CliError(`animark daemon needs one of: ${DAEMON_ACTIONS.join(", ")}`);
      const port = numberIn("--port", values.port, 1, 65535);
      if (port !== undefined && !Number.isInteger(port)) throw new CliError("--port must be an integer");
      const image = values.image ?? DEFAULT_IMAGE;
      // a value starting with "-" would be read by docker as a flag
      if (image.startsWith("-")) throw new CliError("--image must be an image reference");
      return daemonCommand({ action, port, image, follow: values.follow ?? false, token: deps.env.ANIMARK_RUNNER_TOKEN?.trim() || undefined }, deps, deps.log);
    }
    case "mcp": {
      // resolved on first use and again after a failure, so a runner started later is picked up
      let client: Promise<RunnerClient> | undefined;
      const forward = async (message: unknown) => {
        client ??= connect();
        try {
          return await (await client).forward(message);
        } catch (e) {
          client = undefined;
          // the message goes to the MCP client's transcript
          throw new Error(redact(e instanceof Error ? e.message : String(e), secrets(deps.env)));
        }
      };
      const root = path.resolve(deps.cwd, values.workspace ?? ".");
      await runBridge(deps.stdin as import("node:stream").Readable, deps.stdout as import("node:stream").Writable, withCodebaseSync(forward, root));
      return 0;
    }
    default:
      throw new CliError(`Unknown command: ${command}\n\n${USAGE}`);
  }
}

/** second line of `animark --version`; never fails, a missing backend is information too */
async function backendLine(connect: () => Promise<RunnerClient>): Promise<string> {
  let client: RunnerClient;
  try {
    client = await connect();
  } catch {
    return "backend: not connected";
  }
  const mcp = await client.mcpVersion();
  const detail = mcp ? ` (MCP ${mcp})` : "";
  const { backend } = client;
  return backend.kind === "local"
    ? `backend: animark-runner ${backend.health?.version ?? "unknown version"} at ${backend.baseUrl}${detail}`
    : `backend: Animark cloud at ${backend.baseUrl}${detail}`;
}

const secrets = (env: Env) => [env.ANIMARK_API_KEY, env.ANIMARK_RUNNER_TOKEN];

export async function run(argv: string[], raw: CliDeps): Promise<number> {
  // nothing printed may carry a credential: CI logs outlive the job
  const mask = (line: string) => redact(line, secrets(raw.env));
  const deps: CliDeps = { ...raw, log: { out: (line) => raw.log.out(mask(line)), err: (line) => raw.log.err(mask(line)) } };
  try {
    return await dispatch(argv, deps);
  } catch (e) {
    deps.log.err(`animark: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof CliError ? e.exitCode : 2;
  }
}
