// `animark daemon`: a thin wrapper around the local docker CLI.
import { spawn } from "node:child_process";
import { CLOUD_HINT, probe } from "./client";
import { CliError } from "./errors";
import type { Log } from "./render";

export const CONTAINER_NAME = "animark-runner";
export const DEFAULT_IMAGE = "ghcr.io/animark-org/runner:1.1.0";
/** the runner image is private: how docker words a refused or failed pull from ghcr ("permission denied" is the local socket) */
const PULL_REFUSED = /unauthorized|(?<!permission )denied|manifest unknown|(?:manifest|ghcr\.io)[^\n]*not found/i;
export const IMAGE_ACCESS_HINT = "The local runner image needs access to be granted: contact ops@animark.org.";
export const DEFAULT_PORT = 8787;
export const DAEMON_ACTIONS = ["start", "stop", "status", "logs"] as const;
export type DaemonAction = (typeof DAEMON_ACTIONS)[number];

export interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** `inherit` streams docker's output straight to the terminal (used for logs) */
export type Docker = (args: string[], inherit?: boolean) => Promise<DockerResult>;

export const docker: Docker = (args, inherit = false) =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c) => (stdout += String(c)));
    child.stderr?.on("data", (c) => (stderr += String(c)));
    child.on("error", () => reject(new CliError("The `docker` command was not found. Install Docker to use `animark daemon`.")));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

export interface DaemonCommand {
  action: DaemonAction;
  port?: number;
  image: string;
  follow: boolean;
  token?: string;
}

export interface DaemonDeps {
  docker: Docker;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}

const HEALTH_ATTEMPTS = 120;

interface Container {
  state: string;
  port?: number;
}

async function inspect(run: Docker): Promise<Container | null> {
  const result = await run(["inspect", "--type", "container", "--format", '{{.State.Status}}|{{range (index .HostConfig.PortBindings "8787/tcp")}}{{.HostPort}}{{end}}', CONTAINER_NAME]);
  if (result.code !== 0) {
    if (/no such/i.test(result.stderr)) return null;
    throw new CliError(`docker failed: ${result.stderr.trim()}`);
  }
  const [state, port] = result.stdout.trim().split("|");
  return { state, port: Number(port) || undefined };
}

async function waitForHealth(port: number, deps: DaemonDeps): Promise<boolean> {
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt++) {
    if (await probe(`http://127.0.0.1:${port}`, deps.fetch)) return true;
    await deps.sleep(500);
  }
  return false;
}

export async function daemonCommand(command: DaemonCommand, deps: DaemonDeps, log: Log): Promise<number> {
  const container = await inspect(deps.docker);

  if (command.action === "stop") {
    if (!container) log.out(`${CONTAINER_NAME} is not running`);
    else {
      const removed = await deps.docker(["rm", "--force", CONTAINER_NAME]);
      if (removed.code !== 0) throw new CliError(`docker rm failed: ${removed.stderr.trim()}`);
      log.out(`${CONTAINER_NAME} stopped`);
    }
    return 0;
  }

  if (command.action === "status") {
    if (!container) {
      log.out(`${CONTAINER_NAME}: not created`);
      return 1;
    }
    const port = container.port ?? DEFAULT_PORT;
    const healthy = container.state === "running" && (await probe(`http://127.0.0.1:${port}`, deps.fetch));
    log.out(`${CONTAINER_NAME}: ${container.state}${healthy ? `, healthy at http://127.0.0.1:${port}` : ", not answering"}`);
    return healthy ? 0 : 1;
  }

  if (command.action === "logs") {
    if (!container) throw new CliError(`${CONTAINER_NAME} is not created`);
    return (await deps.docker(["logs", "--tail", "200", ...(command.follow ? ["--follow"] : []), CONTAINER_NAME], true)).code;
  }

  const port = command.port ?? DEFAULT_PORT;
  if (container?.state === "running") {
    const current = container.port ?? DEFAULT_PORT;
    if (command.port !== undefined && command.port !== current) throw new CliError(`${CONTAINER_NAME} already runs on port ${current}. Run \`animark daemon stop\` first.`);
    if (!(await waitForHealth(current, deps))) throw new CliError(`${CONTAINER_NAME} is running but not healthy; see \`animark daemon logs\``);
    log.out(`${CONTAINER_NAME} already running at http://127.0.0.1:${current}`);
    return 0;
  }
  if (container) await deps.docker(["rm", "--force", CONTAINER_NAME]);

  const started = await deps.docker([
    "run",
    "--detach",
    "--name",
    CONTAINER_NAME,
    "--restart",
    "unless-stopped",
    // loopback only: the runner is not meant to be reachable from the network
    "--publish",
    `127.0.0.1:${port}:8787`,
    // by name, so the value never appears in the process list
    ...(command.token ? ["--env", "ANIMARK_RUNNER_TOKEN"] : []),
    command.image,
  ]);
  if (started.code !== 0) {
    await deps.docker(["rm", "--force", CONTAINER_NAME]);
    const hint = command.image.startsWith("ghcr.io/animark-org/") && PULL_REFUSED.test(started.stderr) ? `\n${IMAGE_ACCESS_HINT}\n${CLOUD_HINT}` : "";
    throw new CliError(`docker run failed: ${started.stderr.trim()}${hint}`);
  }
  if (!(await waitForHealth(port, deps))) throw new CliError(`${CONTAINER_NAME} did not become healthy; see \`animark daemon logs\``);
  log.out(`${CONTAINER_NAME} ready at http://127.0.0.1:${port}`);
  if (port !== DEFAULT_PORT) log.out(`Set ANIMARK_RUNNER_URL=http://127.0.0.1:${port} so other commands find it.`);
  return 0;
}
