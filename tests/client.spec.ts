import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { run } from "../src/cli";
import { CLOUD_MCP_URL, resolveBackend, RunnerClient } from "../src/client";
import { daemonCommand, DEFAULT_IMAGE, type Docker, type DockerResult } from "../src/daemon";
import { runBridge } from "../src/mcp-bridge";
import { fakeFetch, makeDeps, type Call } from "./helpers";

const up = { fetch: fakeFetch() };
const down = { fetch: fakeFetch({ local: false }) };
const env = { ANIMARK_API_KEY: "key-for-cloud", ANIMARK_RUNNER_TOKEN: "key-for-runner" };

describe("backend selection", () => {
  it("auto prefers a live local runner and only sends it the runner token", async () => {
    await expect(resolveBackend("auto", env, up)).resolves.toMatchObject({ kind: "local", mcpUrl: "http://127.0.0.1:8787/api/mcp", token: "key-for-runner" });
  });

  it("auto falls back to the cloud only with a credential, and says so", async () => {
    const notify = vi.fn();
    await expect(resolveBackend("auto", env, down, notify)).resolves.toMatchObject({ kind: "cloud", mcpUrl: CLOUD_MCP_URL, token: "key-for-cloud" });
    expect(notify).toHaveBeenCalledOnce();
    await expect(resolveBackend("auto", {}, down)).rejects.toThrow("animark daemon start");
  });

  it("local never falls back; cloud never probes", async () => {
    await expect(resolveBackend("local", env, down)).rejects.toThrow("animark daemon start");
    const fetch = vi.fn();
    await expect(resolveBackend("cloud", {}, { fetch })).resolves.toMatchObject({ kind: "cloud" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not take some other service on the port for a runner", async () => {
    const fetch = (async () => Response.json({ status: "ok" })) as unknown as typeof globalThis.fetch;
    await expect(resolveBackend("local", {}, { fetch })).rejects.toThrow("No animark-runner");
  });

  it("honours ANIMARK_RUNNER_URL, with or without /api/mcp", async () => {
    await expect(resolveBackend("local", { ANIMARK_RUNNER_URL: "https://runner.lan:9000/api/mcp" }, up)).resolves.toMatchObject({ baseUrl: "https://runner.lan:9000" });
  });

  it("waits out 429 / 503 and reports 401", async () => {
    const statuses = [429, 503, 200];
    const sleep = vi.fn(async () => {});
    const backend = await resolveBackend("cloud", {}, up);
    const fetch = (async () => {
      const status = statuses.shift() ?? 401;
      return status === 200 ? Response.json({ jsonrpc: "2.0", id: 1, result: {} }) : new Response("", { status, headers: { "retry-after": "2" } });
    }) as unknown as typeof globalThis.fetch;
    const client = new RunnerClient(backend, { fetch, sleep });
    await client.forward({});
    expect(sleep.mock.calls).toEqual([[2000], [2000]]);
    await expect(client.forward({})).rejects.toThrow("ANIMARK_API_KEY");
  });
});

function collect(stream: PassThrough): () => Record<string, unknown>[] {
  let text = "";
  stream.on("data", (c) => (text += String(c)));
  return () => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

describe("mcp stdio bridge", () => {
  it("frames one message per line across chunk boundaries", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const read = collect(output);
    const forwarded: unknown[] = [];
    const done = runBridge(input, output, async (m) => {
      forwarded.push(m);
      return { jsonrpc: "2.0", id: (m as { id: number }).id, result: { text: "多行\n内容" } };
    });
    const first = '{"jsonrpc":"2.0","id":1,"method":"initialize"}';
    input.write(first.slice(0, 10));
    input.write(`${first.slice(10)}\r\n\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n`);
    input.end('not json\n[]\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
    await done;
    expect(forwarded).toHaveLength(2);
    const replies = read();
    expect(replies.filter((r) => r.result)).toHaveLength(2);
    expect(replies.filter((r) => r.error).map((r) => (r.error as { code: number }).code).sort()).toEqual([-32600, -32700].sort());
  });

  it("answers with the request id when the backend fails", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const read = collect(output);
    const done = runBridge(input, output, async (m) => {
      if ((m as { id: number }).id === 1) throw new Error("offline");
      return { jsonrpc: "2.0", id: null, error: { code: -32000, message: "too large" } };
    });
    input.end('{"id":1,"method":"a"}\n{"id":2,"method":"b"}\n');
    await done;
    expect(read().sort((a, b) => Number(a.id) - Number(b.id))).toMatchObject([
      { id: 1, error: { message: "offline" } },
      { id: 2, error: { message: "too large" } },
    ]);
  });

  it("`animark mcp` forwards to the local runner and keeps stdout clean", async () => {
    const calls: Call[] = [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const read = collect(stdout);
    const { deps, out } = makeDeps(".", { fetch: fakeFetch({}, calls), stdin, stdout });
    const done = run(["mcp"], deps);
    stdin.end('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"validate_dsl","arguments":{"dsl":"flowchart"}}}\n');
    expect(await done).toBe(0);
    expect(read()).toMatchObject([{ id: 7, result: { structuredContent: { valid: true } } }]);
    expect(calls[0].url).toBe("http://127.0.0.1:8787/api/mcp");
    expect(out).toEqual([]);
  });
});

describe("daemon", () => {
  const log = () => ({ out: vi.fn(), err: vi.fn() });
  const fakeDocker = (replies: Partial<DockerResult>[], seen: string[][]): Docker => async (args) => {
    seen.push(args);
    return { code: 0, stdout: "", stderr: "", ...replies.shift() };
  };
  const missing = { code: 1, stderr: "Error: No such container: animark-runner" };

  it("starts on loopback without putting the token on the command line, then waits for /health", async () => {
    const seen: string[][] = [];
    let probes = 0;
    const fetch = (async (url: string) => {
      if (++probes < 3) throw new TypeError("refused");
      return fakeFetch()(url);
    }) as unknown as typeof globalThis.fetch;
    const code = await daemonCommand({ action: "start", port: 9100, image: "img:1", follow: false, token: "s3cret" }, { docker: fakeDocker([missing], seen), fetch, sleep: async () => {} }, log());
    expect(code).toBe(0);
    expect(probes).toBe(3);
    expect(seen[1]).toEqual(expect.arrayContaining(["run", "--publish", "127.0.0.1:9100:8787", "--env", "ANIMARK_RUNNER_TOKEN", "img:1"]));
    expect(seen.flat().join(" ")).not.toContain("s3cret");
  });

  it("stop, status and a running container on another port", async () => {
    const running = { stdout: "running|8787\n" };
    const deps = (replies: Partial<DockerResult>[], seen: string[][] = []) => ({ docker: fakeDocker(replies, seen), fetch: fakeFetch(), sleep: async () => {} });
    const seen: string[][] = [];
    expect(await daemonCommand({ action: "stop", image: "i", follow: false }, deps([running], seen), log())).toBe(0);
    expect(seen[1]).toEqual(["rm", "--force", "animark-runner"]);
    expect(await daemonCommand({ action: "status", image: "i", follow: false }, deps([running]), log())).toBe(0);
    expect(await daemonCommand({ action: "status", image: "i", follow: false }, deps([missing]), log())).toBe(1);
    await expect(daemonCommand({ action: "start", port: 9999, image: "i", follow: false }, deps([running]), log())).rejects.toThrow("already runs on port 8787");
  });

  it("surfaces a docker daemon that is not running", async () => {
    const docker = fakeDocker([{ code: 1, stderr: "Cannot connect to the Docker daemon" }], []);
    await expect(daemonCommand({ action: "start", image: "i", follow: false }, { docker, fetch: fakeFetch(), sleep: async () => {} }, log())).rejects.toThrow("Cannot connect");
  });
});

describe("runner image access", () => {
  const start = (stderr: string, image = DEFAULT_IMAGE) => {
    const docker: Docker = async (args) =>
      args[0] === "inspect" ? { code: 1, stdout: "", stderr: "No such container" } : { code: args[0] === "run" ? 125 : 0, stdout: "", stderr };
    const log = { out: () => {}, err: () => {} };
    return daemonCommand({ action: "start", image, follow: false }, { docker, fetch: fakeFetch(), sleep: async () => {} }, log).then(
      () => "",
      (e: Error) => e.message,
    );
  };

  it.each([
    'Head "https://ghcr.io/v2/animark-org/runner/manifests/1.1.0": unauthorized',
    "Error response from daemon: denied",
    "manifest unknown",
    `failed to resolve reference "${DEFAULT_IMAGE}": ${DEFAULT_IMAGE}: not found`,
  ])("a refused pull says how to get access: %s", async (stderr) => {
    const message = await start(stderr);
    expect(message).toContain("contact ops@animark.org");
    expect(message).toContain("Or use --backend cloud");
  });

  it("other docker failures, and other images, get no access hint", async () => {
    expect(await start("Bind for 127.0.0.1:8787 failed: port is already allocated")).not.toContain("ops@");
    expect(await start("permission denied while trying to connect to the Docker daemon socket")).not.toContain("ops@");
    expect(await start("denied", "registry.corp.example/runner:1")).not.toContain("ops@");
  });

  it.each(["auto", "local"] as const)("a missing local runner points to the cloud (--backend %s)", async (mode) => {
    const fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof globalThis.fetch;
    await expect(resolveBackend(mode, {}, { fetch })).rejects.toThrow("Or use --backend cloud");
  });
});
