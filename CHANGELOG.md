# Changelog

## 1.1.0 - 2026-12-18

Requires an animark-web server from batch 8e or later (a local runner image or the Animark cloud): older services ignore `colorMode` and `locale` and reject the `paper` / `paper-dark` theme names. `light` / `dark` keep working everywhere.

- `animark render --theme` also accepts `paper` / `paper-dark`; new `--color-mode semantic|literal` and `--locale en|zh-CN` (default `en`), forwarded to the render service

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
- `animark mcp`: stdio MCP bridge to the local runner or the AniMark cloud
- Enterprise VPC templates in `deploy/`: Docker Compose, Caddy and nginx
