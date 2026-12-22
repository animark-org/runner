# @animark-org/runner

[![CI](https://github.com/animark-org/runner/actions/workflows/ci.yml/badge.svg)](https://github.com/animark-org/runner/actions/workflows/ci.yml)

Render, validate and lint [Animark](https://www.animark.org) diagrams from the command line, and deploy the
Animark runner inside your own VPC.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/animark-org/runner/main/assets/readme/hero-dark.png">
  <img alt="Kubernetes deployment diagram rendered from an .animark file" src="https://raw.githubusercontent.com/animark-org/runner/main/assets/readme/hero-light.png" width="420">
</picture>

*[Source](assets/readme/hero.animark), fictional example.*

**Cloud rendering is the recommended default (`--backend cloud`, no local image needed). The rendering image for local or private deployment needs access: contact ops@animark.org.**

Two things share this name: the **Animark CLI** is the npm package `@animark-org/runner`, and the **runner image** is the
container `ghcr.io/animark-org/runner`. The CLI talks to a runner; this repository ships the CLI and the runner's deployment templates.

This package is a thin client: parsing and rendering happen in a backend. Pick one of two modes.

| | SaaS cloud (recommended) | Enterprise VPC |
| --- | --- | --- |
| Backend | `https://www.animark.org/api/mcp` | your own `animark-runner` container |
| Diagram source | sent to Animark | stays in your network |
| Output | SVG, PNG preview | SVG, PNG, GIF, MP4 |
| Needs | nothing else; `ANIMARK_API_KEY` is optional | Docker and access to the runner image |

## Install

Node.js 22.17 or newer.

```bash
npm install -g @animark-org/runner      # installs the `animark` command (1.1.0 or newer)
```

## SaaS cloud mode

```bash
printf 'flowchart\nA[Start] --> B[End]\n' > hello.animark

animark validate hello.animark --backend cloud
animark render hello.animark -o hello.svg --backend cloud
```

Requests are rate limited per IP address. With `export ANIMARK_API_KEY="<your key>"` they are counted against your
account instead ([quota table](https://www.animark.org/docs/integrations/mcp-server#hosted-endpoint-quota-requests-per-minute)).

`--backend cloud` always uses the cloud. Without `--backend`, the CLI first looks for a local runner. If none answers
and `ANIMARK_API_KEY` is not set, it stops with an error that suggests `--backend cloud`; if the key is set, it uses
the cloud.

To give an AI assistant the same backend over stdio:

```bash
claude mcp add animark -- animark mcp --backend cloud
```

## Enterprise VPC mode

> The `animark-runner` image is **not public**. It is distributed through a private registry: contact
> ops@animark.org for access, then `docker login ghcr.io`. This repository holds the client and the deployment templates only.

| Image | Contents |
| --- | --- |
| `ghcr.io/animark-org/runner:1.1.0` | **default.** Pinned version with ffmpeg (a GPL build); SVG, PNG, GIF and MP4 |
| `ghcr.io/animark-org/runner:1.1.0-no-ffmpeg` | pinned version without ffmpeg; no MP4 export |
| `ghcr.io/animark-org/runner:latest` | moving tag, not used by any default; avoid it in production |

Upgrade by changing the tag on purpose. `animark daemon` and the Compose file both default to `:1.1.0`;
after starting, `curl /health` must report version `1.1.0`.

**1. Start the runner** on the host inside your VPC:

```bash
git clone https://github.com/animark-org/runner.git && cd runner

export ANIMARK_RUNNER_TOKEN="$(openssl rand -hex 32)"                # keep it in your secret manager
# export ANIMARK_RUNNER_IMAGE=ghcr.io/animark-org/runner:1.1.0-no-ffmpeg  # build without ffmpeg; the default is :1.1.0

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

animark validate docs/ --backend local
```

`--backend local` (use it for rendering and linting too) guarantees that nothing falls back to the cloud.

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
server's `Retry-After`.

#### Timeouts

`--timeout <seconds>` (1–3600) sets how long one request may take. Defaults: **180 s** for a local runner,
**700 s** for a local GIF / MP4 export, **60 s** for the cloud. The cloud cap is fixed: `--timeout` can lower
it, never raise it.

Three timeouts sit on the way from the command to the renderer, and each must be longer than the one inside it,
or the outer one cuts the request off first (the runner keeps rendering after a client leaves):

| Layer | Setting | Needs |
| --- | --- | --- |
| runner render limit (GIF / MP4 only; SVG / PNG have none) | estimated from the frame count, at most 600 s; fixed with `ANIMARK_RUNNER_RENDER_TIMEOUT_MS` (1000–600000) on the runner | — |
| reverse proxy read timeout | `proxy_read_timeout` (nginx), `response_header_timeout` (Caddy) | at least 60 s above the runner limit: **660 s** covers the maximum |
| this CLI | `--timeout` | at least 30 s above the proxy: the **700 s** default covers 660 s |

If you pin the runner limit to *T* seconds, set the proxy to at least *T* + 60 and `--timeout` to at least *T* + 90.
Time spent waiting in the runner's queue counts for the proxy and the CLI, not for the runner limit.

#### Versions

The CLI reads the `version` of a local runner from `/health`. When you use an option an older runner would
silently ignore (`--theme`, `--color-mode`, `--locale` need animark-runner 1.1.0), it says so once on stderr
before rendering. A runner that reports no version, or `dev`, is not judged. `animark --version` prints the CLI
version, then the backend it can reach:

```
<cli version>
backend: animark-runner <version> at http://127.0.0.1:8787 (MCP <version>)
```

or `backend: not connected`; the exit code is `0` either way.

| Cloud answer | What the CLI tells you |
| --- | --- |
| 401 / 403 | check `ANIMARK_API_KEY` |
| 402, `FREE_PROJECT_LIMIT_REACHED`, `TEAM_SUBSCRIPTION_REQUIRED` | upgrade at <https://www.animark.org/pricing> |
| 429 after retries | wait, or render fewer files at once |

### Commands

#### render

```bash
animark render diagram.amk --backend cloud                        # -> diagram.svg next to the source
animark render diagram.amk -o out.png --backend cloud             # format follows the extension
animark render docs/ -o build/diagrams --format png --backend cloud   # keeps the directory structure
animark render "docs/**/*.animark" --theme dark --backend cloud
animark render diagram.amk --theme paper-dark --color-mode literal --backend cloud   # keep the DSL colours as written
animark render docs/ --watch --backend cloud                      # re-render on save
```

GIF and MP4 export, and `--scale`, need a local runner (`--backend local`).

Directories and patterns pick up `.animark` and `.amk` files, skipping `node_modules`. Quote patterns.
`--theme` takes `paper` (default, same as `light`), `paper-dark` (same as `dark`), `light` or `dark`; a `theme` declared in the diagram wins. `--locale en|zh-CN|zh-TW|zh-HK|ja` sets the language of the text a diagram draws by itself (legends, counts, card labels) and the CJK glyph set; text from the DSL is never translated. Without it the locale comes from `LC_ALL`, then `LANG`: anything starting with `zh` is `zh-CN`, everything else `en`. The cloud renders `en` and `zh-CN` only. A local runner older than 1.1.0 that rejects the parameter is asked again without it, once, with one notice. `--timeout <seconds>`: see Timeouts. `--color-mode semantic` (default) maps colour names onto the Paper palette, `literal` keeps them as written. Static formats (svg / png) match the Studio export: status rings, danger edges and edge-label chips, no particles.

#### validate / lint

```bash
animark validate "docs/**/*.amk" --format json --backend cloud
animark lint docs/ --fail-on warning --backend cloud
animark lint docs/ --style --fail-on warning --backend cloud   # also run the visual-spec style rules
```

`lint` validates first, then checks for architecture anti-patterns. `--fail-on error|warning|none`
(default `error`). Exit codes: `0` passed, `1` the gate failed, `2` usage, configuration or backend error.

`lint --style` asks the backend to run the style rules too (`max-particle-edges`, `no-literal-color`,
`unsupported-semantic`, …) on documents that parse. Each finding keeps the severity the rule gives it (`error`,
`warning` or `info`), so `--fail-on` covers them: `error` fails on errors, `warning` on errors and warnings, `info`
never fails. Text output ends a finding with `(fix: …)`; `--json` keeps `fix` and `docs` and adds `infos`. A backend without MCP 2.1.0 (an older runner image) cannot run them: the CLI
stops with exit code `2` and says what to do: update the runner image, or use `--backend cloud`. It never
reports "no findings" for rules that did not run. Without `--style`, `lint` behaves as before.

`--json` (same as `--format json`) prints one JSON document to stdout and nothing else; progress and
warnings go to stderr, so `animark lint docs/ --json --backend cloud | jq .` is safe in CI. `@pin` only positions nodes in some
diagram types; in the others the CLI prints a `notice:` on stderr. It never changes the exit code. The list of
types comes from the backend (`list_diagram_types`, MCP 2.1.0) and falls back to the list built into the CLI.

Lefthook:

```yaml
pre-commit:
  commands:
    animark:
      glob: "*.{animark,amk}"
      run: animark lint {staged_files} --backend cloud
```

Husky (`.husky/pre-commit`):

```bash
animark lint "docs/**/*.animark" --backend cloud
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
animark daemon start [--port 8787] [--image ghcr.io/animark-org/runner:1.1.0]
animark daemon status
animark daemon logs --follow
animark daemon stop
```

The container is published on `127.0.0.1` only. If `ANIMARK_RUNNER_TOKEN` is set, the runner requires it.

#### mcp

A stdio MCP server that forwards to the selected backend, so AI tools can validate and render diagrams.
With `--backend local` the diagrams stay on your machine or inside your own network.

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
