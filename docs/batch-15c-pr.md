# 批次 15c：镜像标签与部署模板

不推送、不打 tag、不 `docker push`。依据 `docs/ALIGN_AUDIT.md` 的 2.2、4.2 第 7/10 项和 5.1。

## 标签决定（审计建议版）

| 标签 | 含义 |
| --- | --- |
| `1.2.0` | **默认**，固定版本、不含 ffmpeg（SVG / PNG / GIF） |
| `1.2.0-ffmpeg` | 固定版本，含 ffmpeg，多 MP4 |
| `latest`、`no-ffmpeg` | 浮动别名，指向最新的不含 ffmpeg 构建，不被任何默认值使用 |
| `ffmpeg` | 浮动别名，指向最新的含 ffmpeg 构建 |

## 改动

1. **标签统一**：`src/daemon.ts` 的 `DEFAULT_IMAGE`、compose 默认值、README、VPC 文档都改为 `:1.2.0`；`ANIMARK_RUNNER_IMAGE` 仍可覆盖。`animark --help` 增加 `--image` 一行，说明 MP4 用 `:1.2.0-ffmpeg`。
2. **超时链路**：nginx `proxy_read_timeout` / `proxy_send_timeout` 与 Caddy `response_header_timeout` 由 150s 改为 660s（runner 最长 600s + 60s）。compose 显式写出 `ANIMARK_RUNNER_RENDER_TIMEOUT_MS`（默认 600000，可被同名环境变量覆盖），并注释 L < P < C 的关系。VPC 文档新增「导出 MP4 需要更长超时时，三处一起改」。
3. **命名**：README 与 VPC 文档开头各一句，区分 Animark CLI（npm 包）与 runner 镜像（ghcr）。
4. **验收**：VPC 文档验收步骤增加 1b，核对 `/health` 的 `version` 与镜像标签。
5. **测试**（`tests/package.spec.ts`）：daemon 默认镜像、compose 镜像默认值与超时变量、nginx 超时、Caddy 超时各一条。

## 验证

- `npx vitest run`：7 个文件、128 个测试通过（含新增 5 条）；`tsc --noEmit` 无输出。
- `ANIMARK_RUNNER_TOKEN=x docker compose -f deploy/docker-compose.enterprise.yml config` 能解析，镜像为 `ghcr.io/animark-org/runner:1.2.0`，超时为 `600000`。不设 token 时按设计报错。
- **未验证**：本机没有 `caddy` 和 `nginx`，两个代理示例没有跑 `caddy validate` / `nginx -t`，只用测试锁定了超时值。

## 合并前需要注意

- **镜像 `1.2.0` 与 `1.2.0-ffmpeg` 尚未发布**，由 animark-web 批次 15e 的工作流构建；CLI 发布前会核对。在此之前按新默认拉取会失败。
- 审计 5.1 里 CLI 超时 gif / mp4 700s 已由 15b 完成；本批次不改 CLI 超时。
- 审计提到的 animark-web 侧文档（部署指南、SOP 的 150s / 默认 120000）不在本仓库，未处理。
