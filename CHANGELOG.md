# Changelog

## 1.0.0

First standalone release of `@animark-org/runner`.

- `animark render`: SVG, PNG, GIF and MP4 from files, directories or globs, with `--watch`
- `animark validate` / `animark lint`: CI gate with `--fail-on` and text or JSON reports
- `animark sync`: build architecture, C4, ER or flowchart diagrams from a codebase, scanned locally
- `animark daemon`: run the `animark-runner` container on loopback
- `animark mcp`: stdio MCP bridge to the local runner or the AniMark cloud
- Enterprise VPC templates in `deploy/`: Docker Compose, Caddy and nginx
