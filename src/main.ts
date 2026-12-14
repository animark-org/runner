import { run } from "./cli";
import { docker } from "./daemon";

run(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  fetch: globalThis.fetch,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  docker,
  log: {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
  stdin: process.stdin,
  stdout: process.stdout,
  signal: () => {
    const controller = new AbortController();
    for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => controller.abort());
    return controller.signal;
  },
}).then((code) => {
  process.exitCode = code;
});
