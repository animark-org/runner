// What ships besides the bundle: package metadata and the deployment templates.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import { DEFAULT_IMAGE, DEFAULT_PORT } from "../src/daemon";

const root = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("package", () => {
  it("is publishable on its own: public, no runtime or workspace dependencies", () => {
    expect(pkg.publishConfig.access).toBe("public");
    expect(pkg).not.toHaveProperty("dependencies");
    expect(JSON.stringify(pkg.devDependencies)).not.toContain("workspace:");
    expect(pkg.files).toEqual(["dist", "deploy", "README.md", "CHANGELOG.md", "LICENSE"]);
  });
});

describe("deploy templates", () => {
  const files = readdirSync(path.join(root, "deploy"));

  it("run the image and port the CLI expects, on loopback only", () => {
    const compose = read("deploy/docker-compose.enterprise.yml");
    expect(compose).toContain(DEFAULT_IMAGE);
    expect(compose).toContain(`127.0.0.1:${DEFAULT_PORT}:${DEFAULT_PORT}`);
  });

  it.each(files)("%s carries no private source paths, operator steps or credentials", (file) => {
    const text = read(path.join("deploy", file));
    expect(text).not.toMatch(/packages\/|node scripts\//);
    expect(text).not.toMatch(/(?:amk_live_|sk_live_|sk-ant-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
  });
});

describe("image tag and timeout chain", () => {
  const PINNED = "ghcr.io/animark-org/runner:1.2.0";

  it("daemon defaults to the pinned image without ffmpeg, never a moving tag", () => {
    expect(DEFAULT_IMAGE).toBe(PINNED);
    expect(DEFAULT_IMAGE).not.toMatch(/:(latest|no-ffmpeg)$/);
  });

  it("compose defaults to the same pinned image and can still be overridden", () => {
    const compose = read("deploy/docker-compose.enterprise.yml");
    expect(compose).toContain(`image: \${ANIMARK_RUNNER_IMAGE:-${DEFAULT_IMAGE}}`);
  });

  it("compose writes the runner timeout out explicitly", () => {
    const compose = read("deploy/docker-compose.enterprise.yml");
    expect(compose).toMatch(/ANIMARK_RUNNER_RENDER_TIMEOUT_MS: \$\{ANIMARK_RUNNER_RENDER_TIMEOUT_MS:-600000\}/);
  });

  it("the nginx example reads for longer than the runner's 600s limit", () => {
    const nginx = read("deploy/nginx.enterprise.conf.example");
    expect(nginx).toMatch(/^\s*proxy_read_timeout 660s;/m);
    expect(nginx).toMatch(/^\s*proxy_send_timeout 660s;/m);
  });

  it("the Caddy example waits for longer than the runner's 600s limit", () => {
    const caddy = read("deploy/Caddyfile.example");
    expect(caddy).toMatch(/^\s*response_header_timeout 660s$/m);
  });
});
