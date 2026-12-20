# @animark-org/runner

[![CI](https://github.com/animark-org/runner/actions/workflows/ci.yml/badge.svg)](https://github.com/animark-org/runner/actions/workflows/ci.yml)

Render, validate and lint [AniMark](https://www.animark.org) diagrams from the command line, and deploy the
AniMark runner inside your own VPC.

This package is a thin client: parsing and rendering happen in a backend. Pick one of two modes.

| | SaaS cloud | Enterprise VPC |
| --- | --- | --- |
| Backend | `https://www.animark.org/api/mcp` | your own `animark-runner` container |
| Diagram source | sent to AniMark | stays in your network |
| Output | SVG, PNG preview | SVG, PNG, GIF, MP4 (MP4 needs ffmpeg in the image) |
| Needs | `ANIMARK_API_KEY` | Docker and access to the runner image |

## Install

Node.js 22.17 or newer.

```bash
npx @animark-org/runner --help          # no install
npm install -g @animark-org/runner      # installs the `animark` command
```

## SaaS cloud mode

```bash
export ANIMARK_API_KEY="<your key>"
printf 'flowchart\nA[Start] --> B[End]\n' > hello.animark

animark validate hello.animark --backend cloud
animark render hello.animark -o hello.svg --backend cloud
```

`--backend cloud` always uses the cloud. Without the flag (`auto`), a local runner wins if one answers and the
cloud is used only when `ANIMARK_API_KEY` is set.

To give an AI assistant the same backend over stdio:

```bash
claude mcp add animark -- animark mcp --backend cloud
```

## Enterprise VPC mode

> The `animark-runner` image is **not public**. It is distributed through a private registry: ask AniMark for
> access, then `docker login ghcr.io`. This repository holds the client and the deployment templates only.

| Image | Contents |
| --- | --- |
| `ghcr.io/animark-org/runner:latest` | includes Debian's ffmpeg (a GPL build) for MP4 export |
| `ghcr.io/animark-org/runner:no-ffmpeg` | no GPL codecs; SVG, PNG and GIF only |

**1. Start the runner** on the host inside your VPC:

```bash
git clone https://github.com/animark-org/runner.git && cd runner

export ANIMARK_RUNNER_TOKEN="$(openssl rand -hex 32)"                # keep it in your secret manager
export ANIMARK_RUNNER_IMAGE=ghcr.io/animark-org/runner:no-ffmpeg     # omit for :latest

docker compose -f deploy/docker-compose.enterprise.yml pull
docker compose -f deploy/docker-compose.enterprise.yml up -d
curl -fsS http://127.0.0.1:8787/health
```

**2. Put HTTPS in front.** The container listens on the host's loopback only. On the same host, use one of:

- [`deploy/Caddyfile.example`](deploy/Caddyfile.example): replace the host name and certificate paths, then
  `caddy validate --config Caddyfile && caddy reload`
- [`deploy/nginx.enterprise.conf.example`](deploy/nginx.enterprise.conf.example): copy to `/etc/nginx/conf.d/`,
  replace the host name, certificate paths and allowed networks, then `nginx -t && systemctl reload nginx`

**3. Point clients at it:**

```bash
export ANIMARK_RUNNER_URL=https://animark-runner.corp.example.com
export ANIMARK_RUNNER_TOKEN="<token from step 1>"
export NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem     # only with an internal CA

animark render docs/ -o build/diagrams --backend local
```

`--backend local` guarantees that nothing falls back to the cloud.

The templates ship in the npm package too (`$(npm root -g)/@animark-org/runner/deploy`). Firewall rules,
offline image transfer and acceptance checks: [`deploy/VPC_DEPLOYMENT.md`](deploy/VPC_DEPLOYMENT.md) (Chinese).

For a quick trial on a single machine, `animark daemon start` runs the image on `127.0.0.1:8787` without a proxy.

## Command reference

### Backends

| `--backend` | Behaviour |
| --- | --- |
| `auto` (default) | Use the local runner if `/health` answers. Otherwise use the cloud **only if `ANIMARK_API_KEY` is set**. Otherwise fail with instructions. |
| `local` | Local runner only. |
| `cloud` | `https://www.animark.org/api/mcp`. Your diagram source is sent to that service. |

The cloud offers SVG and a fixed-size PNG preview (`--scale` does not apply). GIF and MP4 need a local runner.
The cloud is rate limited; the client waits and retries.

| Variable | Meaning |
| --- | --- |
| `ANIMARK_RUNNER_URL` | Local runner, default `http://127.0.0.1:8787` |
| `ANIMARK_RUNNER_TOKEN` | Bearer token of the local runner (only ever sent to it) |
| `ANIMARK_API_KEY` | Cloud credential (only ever sent to the cloud) |
| `ANIMARK_ALLOW_INSECURE_HTTP` | Set to `1` to accept plain `http://` for a non-loopback `ANIMARK_RUNNER_URL` (default: https only) |

Credentials (`amk_...` keys, `Bearer ...` headers and the configured token values) are replaced by `***` in
everything the CLI prints. Files are processed one at a time, and 429 / 503 answers are retried with the
server's `Retry-After`. Cloud requests time out after 60 s.

| Cloud answer | What the CLI tells you |
| --- | --- |
| 401 / 403 | check `ANIMARK_API_KEY` |
| 402, `FREE_PROJECT_LIMIT_REACHED`, `TEAM_SUBSCRIPTION_REQUIRED` | upgrade at <https://www.animark.org/pricing> |
| 429 after retries | wait, or render fewer files at once |

### Commands

#### render

```bash
animark render diagram.amk                          # -> diagram.svg next to the source
animark render diagram.amk -o out.png --scale 2     # format follows the extension
animark render docs/ -o build/diagrams --format gif # keeps the directory structure
animark render "docs/**/*.animark" --theme dark
animark render diagram.amk --theme paper-dark --color-mode literal   # keep the DSL colours as written
animark render docs/ --watch                        # re-render on save
```

Directories and patterns pick up `.animark` and `.amk` files, skipping `node_modules`. Quote patterns.
`--theme` takes `paper` (default, same as `light`), `paper-dark` (same as `dark`), `light` or `dark`; a `theme` declared in the diagram wins. `--locale en|zh-CN` (default `en`) sets the language of the text a diagram draws by itself (legends, counts, card labels); text from the DSL is never translated. `--color-mode semantic` (default) maps colour names onto the Paper palette, `literal` keeps them as written. Static formats (svg / png) match the Studio export: status rings, danger edges and edge-label chips, no particles.

#### validate / lint

```bash
animark validate "docs/**/*.amk" --format json
animark lint docs/ --fail-on warning
```

`lint` validates first, then checks for architecture anti-patterns. `--fail-on error|warning|none`
(default `error`). Exit codes: `0` passed, `1` the gate failed, `2` usage, configuration or backend error.

`--json` (same as `--format json`) prints one JSON document to stdout and nothing else; progress and
warnings go to stderr, so `animark lint docs/ --json | jq .` is safe in CI. `@pin` only positions nodes in 16
of the 40 diagram types; in the others the CLI prints a `notice:` on stderr. It never changes the exit code.

Lefthook:

```yaml
pre-commit:
  commands:
    animark:
      glob: "*.{animark,amk}"
      run: animark lint {staged_files}
```

Husky (`.husky/pre-commit`):

```bash
animark lint "docs/**/*.animark"
```

#### sync

```bash
animark sync . -o docs/architecture.animark                 # services, datastores, queues
animark sync . -o docs/schema.animark --view er             # Prisma, SQL migrations, Drizzle
animark sync . -o docs/requests.animark --view flowchart    # Next.js API routes
animark sync . -o docs/architecture.animark --prune --dry-run
```

The scan runs on your machine and sends the backend a structural summary only: component, table, column
and route names and how they connect. It reads compose and Kubernetes files, Prisma / SQL / Drizzle
schemas, `package.json`, `go.mod`, `pyproject.toml` and `Cargo.toml`, and the exported method names of
`app/api/**/route.*`. It never opens `.env*`, key or certificate files, and it does not send file contents,
environment values, column defaults or comments. `--backend` applies as for the other commands.

Syncing into an existing file keeps your `@pin` positions, `@link` drill-downs, comments, labels and groups.
A `// animark-sync` comment records which nodes and edges came from the code. `--prune` removes only those
once the code no longer has them; nodes you added by hand stay.

#### daemon

```bash
animark daemon start [--port 8787] [--image ghcr.io/animark-org/runner:latest]
animark daemon status
animark daemon logs --follow
animark daemon stop
```

The container is published on `127.0.0.1` only. If `ANIMARK_RUNNER_TOKEN` is set, the runner requires it.

#### mcp

A stdio MCP server that forwards to the selected backend, so AI tools can validate and render diagrams
in air-gapped environments.

```bash
claude mcp add animark-local -- animark mcp --backend local
```

`sync_from_codebase` through this bridge also accepts `workspacePath`, `outputPath` and `dryRun`: the
workspace is scanned locally and the file is written for you. Both paths must stay inside the directory
`animark mcp` runs in, or the one given with `--workspace`.

Cursor (`.cursor/mcp.json`):

```json
{ "mcpServers": { "animark-local": { "command": "animark", "args": ["mcp", "--backend", "local"] } } }
```

## Development

```bash
npm ci
npm run typecheck && npm test && npm run build
npm run sync-catalog    # regenerate src/catalog.generated.ts from ../animark-web (ANIMARK_WEB_DIR overrides)
npm run check-catalog   # exit 1 when it is out of date
```

Pushing a `v*` tag that matches the version in `package.json` publishes to npm and creates a GitHub release.

## License

MIT, for this client and the deployment templates. The `animark-runner` image is distributed separately under
its own terms.
