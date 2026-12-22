# Changelog

## 1.1.0 - 2026-12-23

Requires an animark-web server from batch 8e or later (a local runner image or the Animark cloud): older services ignore `colorMode` and `locale` and reject the `paper` / `paper-dark` theme names. `light` / `dark` keep working everywhere.

- `animark render --theme` also accepts `paper` / `paper-dark`; new `--color-mode semantic|literal`, forwarded to the render service
- 品牌写法统一为 Animark（仅对外文字：README、CLI 提示与错误信息、部署文档与示例配置注释、包描述；环境变量、包名、命令名、URL 不变）
- `animark lint --style`: runs the visual-spec style rules through `validate_dsl` (`style: true`). Findings keep their own severity (`error` / `warning` / `info`), `--fail-on` applies to them, text output adds `(fix: …)`, `--json` keeps `fix` / `docs` and adds `infos`. A backend without style support (MCP < 2.1.0) is an error (exit 2) that names the minimum version and how to upgrade the runner or use `--backend cloud`; without `--style` nothing changes
- `--locale` accepts `en|zh-CN|zh-TW|zh-HK|ja` (the render service's list; the cloud takes `en` and `zh-CN`). Without it the locale is inferred from `LC_ALL` / `LANG` (`zh*` → `zh-CN`, else `en`) and always sent. A runner that rejects the parameter is retried once without it, with one notice
- `--timeout <seconds>`; local default 180 s, local GIF / MP4 700 s (was 180 s for everything), cloud capped at 60 s. Timeout errors explain how the runner limit, the proxy timeout and the CLI timeout relate and how to raise each
- Version compatibility: `/health` version is kept; options an older runner would ignore (`--theme`, `--color-mode`, `--locale`) are announced once before use. `animark --version` also prints the connected backend (second line)
- The `@pin` notice reads the type list from the backend's `list_diagram_types` (MCP 2.1.0) and falls back to the bundled list; `npm run check-catalog-live` compares the bundled list with the live service and runs before a release
- A 401 from the cloud also says where to generate a new token: avatar menu → API Token, or https://www.animark.org/settings/tokens
- `animark daemon` and the Compose template default to the runner image `ghcr.io/animark-org/runner:1.1.0` (includes ffmpeg: SVG, PNG, GIF, MP4). `ANIMARK_RUNNER_IMAGE` / `--image` still override it
- The runner image is private: when `animark daemon start` cannot pull it, the error says how to get access, and errors about a missing local runner also point to `--backend cloud`
- Enterprise templates: nginx and Caddy read timeouts raised from 150 s to 660 s, and Compose sets `ANIMARK_RUNNER_RENDER_TIMEOUT_MS` (default 600000)

## 1.0.1

Security and CI hardening on top of 1.0.0.

- Exit codes are uniform: `0` passed, `1` a diagram failed, `2` usage, configuration or backend error; a bare `animark` prints its usage to stderr
- `validate` / `lint` accept `--json`; stdout carries only the JSON document
- `@pin` notice (stderr, non-blocking) for the 24 diagram types that do not support it; the type lists are generated from animark-web (`npm run sync-catalog` / `check-catalog`)
- Credentials (`amk_...`, `Bearer ...`, configured tokens) are masked as `***` in all output
- `*.amk` symlinks that leave the input directory are skipped; outputs cannot escape `-o <dir>`
- Plain `http://` runner URLs are refused beyond loopback unless `ANIMARK_ALLOW_INSECURE_HTTP=1`; credentials in the URL are rejected
- Clear messages for 401, 402, 403, 429, `FREE_PROJECT_LIMIT_REACHED`, `TEAM_SUBSCRIPTION_REQUIRED` and the 60 s cloud timeout, with a link to https://www.animark.org/pricing
- `homepage` is https://www.animark.org

## 1.0.0

First standalone release of `@animark-org/runner`.

- `animark render`: SVG, PNG, GIF and MP4 from files, directories or globs, with `--watch`
- `animark validate` / `animark lint`: CI gate with `--fail-on` and text or JSON reports
- `animark sync`: build architecture, C4, ER or flowchart diagrams from a codebase, scanned locally
- `animark daemon`: run the `animark-runner` container on loopback
- `animark mcp`: stdio MCP bridge to the local runner or the Animark cloud
- Enterprise VPC templates in `deploy/`: Docker Compose, Caddy and nginx
