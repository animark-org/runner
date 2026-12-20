# 批次 15a：CLI 与 runner 镜像核实

核对时间 2026-12-20。只读核对，没有推送、没有打 tag、没有发布、没有登录任何 registry。

**证据来源**

- `animark-web`（下文简称 `web:`）：先 `git fetch` 一次，之后只用 `git show origin/main:<路径>` 取文件，基线 `4d63b09b`（2026-12-20，含 PR #34 `chore/mcp-diagram-capabilities`）。行号都是该提交上的行号。
- `runner` 仓库：基于本地 `main`（`2782e3f`，1.1.0）。注意本地 `main` 领先 `origin/main` 两个提交（`26b946e` `--theme` / `--color-mode`、`2782e3f` 1.1.0），这两个提交**尚未推送**，npm 上也还没有。所以起分支时没有用 `origin/main`（它停在 1.0.1，缺 `--theme`）。
- npm：`npm view @animark-org/runner` 返回 `latest = 1.0.1`（只读查询）。

**镜像的真实构建来源在 animark-web**：服务端源码是 `web:packages/runner-server/`。`runner` 仓库只有 CLI 和 `deploy/` 模板，没有渲染代码。

---

## 1. runner-server

### 1.1 超时与并发

**渲染、GIF、MP4 没有各自独立的开关。** 只有两套机制：并发和队列是全局的，时限只作用于 GIF / MP4。

| 变量 | 默认 | 范围 | 作用 | 依据 |
| --- | --- | --- | --- | --- |
| `ANIMARK_RUNNER_CONCURRENCY` | `2` | 1–32 | 同时在渲染的任务数，所有格式共用 | `web:packages/runner-server/src/config.ts:34` |
| `ANIMARK_RUNNER_MAX_QUEUE` | `32` | 0–1000 | 排队上限，满了立刻 503 | `config.ts:35`、`queue.ts:25` |
| `ANIMARK_RUNNER_RENDER_TIMEOUT_MS` | 未设置 | 1000–600000 | 固定的单次 GIF / MP4 时限；设置后不再估算 | `config.ts:36`、`render.ts:70` |
| `ANIMARK_RUNNER_RENDER_BASE_MS` | `30000` | 1000–600000 | 估算时限的固定部分 | `config.ts:37` |
| `ANIMARK_RUNNER_RENDER_FRAME_MS` | `500` | 10–60000 | 估算时限里每帧的预算 | `config.ts:38` |
| `ANIMARK_RUNNER_MAX_BODY_BYTES` | `262144` | 1 KiB–4 MiB | 请求体上限，超出 413 | `config.ts:33`、`app.ts:154` |
| `FFMPEG_PATH` | `ffmpeg` | — | ffmpeg 可执行文件 | `config.ts:40` |
| 硬上限 `MAX_RENDER_MS` | `600000` | 不可配置 | 任何时限的天花板 | `config.ts:2` |
| `server.requestTimeout` | `30000` | 不可配置 | 只管**接收请求**要在 30 秒内完成，与渲染时长无关 | `app.ts:196` |

时限公式：`固定值`（如设置）否则 `min(600000, BASE + 帧数 × FRAME)`（`render.ts:69-72`）。

- **SVG / PNG 没有渲染时限。** 时限只在 GIF / MP4 逐帧循环里检查（`encoders.ts:119`、`:138`，`render.ts:92`）。SVG / PNG 只受队列和请求体上限约束。
- **时限从请求开始渲染时算起，不含排队等待**（`render.ts:78` 的 `startedAt` 在 `queue.run` 取到槽位之后）。
- **默认时限的量级**：帧数由 `planFrames`（`encoders.ts:97-104`）算，入场最长 15 秒（`encoders.ts:30`），流动段默认 3–6 秒。
  - 默认 mp4（30 fps）最坏约 21 s × 30 ≈ 630 帧，时限约 345 s。
  - 默认 gif（15 fps）最坏约 315 帧，时限约 190 s。
  - README 举的 250 帧 mp4 是 155 s（`web:packages/runner-server/README.md:84`）。
  - 这是**上限**，不是预期耗时：8f 优化后 250 帧约 11 s（`web:packages/runner-server/CHANGELOG.md:9`）。
- **超出范围的数值静默回落到默认**，而不是被夹到边界（`config.ts:23-26`）。注意 `RENDER_TIMEOUT_MS=900000`（超过 600000）不会变成 600000，而是回落成「未设置」，即按帧数估算（`config.ts:36` 里 `int(...) || undefined`）。
- **客户端断开后渲染不会中止。** `app.ts` 没有监听 `req` / `res` 的 `close`（grep `req.on("close"` / `aborted` / `signal` 为空），任务会跑到时限或完成，占着并发槽。

**超时后的响应**

| 情形 | 状态码 | 响应体 | 依据 |
| --- | --- | --- | --- |
| GIF / MP4 超过时限（普通请求） | `504` | `{"error":"Rendering exceeded the time limit"}`，`Content-Type: application/json` | `encoders.ts:18-23`、`app.ts:102` |
| GIF / MP4 超过时限（SSE 流已开始） | HTTP 已是 200 | `event: error`，`data: {"status":504,"error":"Rendering exceeded the time limit"}` | `app.ts:146` |
| 队列满 | `503` + `Retry-After: 2` | `{"error":"The render queue is full, retry later"}` | `app.ts:71`、`:101`、`queue.ts:6` |
| MCP `tools/call` 队列满 | `503` + `Retry-After: 2` | JSON-RPC 错误 `{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"The render queue is full, retry later"}}` | `app.ts:91` |
| 代理先超时 | 代理自己的 504 | 没有 JSON 正文 | 部署指南 `web:docs/enterprise/vpc-runner-byok-deployment-guide.md:558` |

其他渲染错误：400 参数错误（`render.ts:45-56`）、422 DSL 无法渲染（带 `errors` 数组）、501 格式不可用（`app.ts:97-104`）。

MCP 的 `tools/call` 同样走队列（`app.ts:88`），但**没有渲染时限**：MCP 的 `render_diagram` 只做静态 SVG + PNG 预览（`web:src/server/mcp/public-server.ts:75`、`:81`）。

### 1.2 `/health`

`/health` 已经返回版本号和 formats，**不需要为此改代码**：

```json
{ "status": "ok", "service": "animark-runner", "version": "<VERSION>", "diagramTypes": 40, "formats": ["svg","png","gif","mp4"], "queue": {"active":0,"queued":0} }
```

依据 `web:packages/runner-server/src/app.ts:179`。`formats` 由 `availableFormats` 实测 sharp 和 ffmpeg 得出（`app.ts:59-62`），所以 `no-ffmpeg` 镜像没有 `mp4`。免鉴权，支持 GET 和 HEAD（`app.ts:178`）。

**版本号来源**：`__RUNNER_VERSION__` 在构建时注入，值取自 `web:packages/runner-server/package.json:3`（`build.mjs:18`、`:33`），读不到时是 `"dev"`（`app.ts:12-13`）。要升版本，改 `web:packages/runner-server/package.json` 的 `version` 并更新 `CHANGELOG.md`，重建镜像，不需要改源码。

**三个缺口**（这三条都是 CLI 做版本检查时要用到的）：

1. `/health` **不含 MCP 服务器版本**（2.0.0 / 2.1.0）。MCP 版本只在 `initialize` 的 `serverInfo.version` 里（`web:src/server/mcp/public-server.ts:42`）。
2. `/health` **不含时限配置**。CLI 无法得知 runner 当前时限。
3. **runner-server 版本号没有跟着 MCP 变动走**：MCP 升到 2.1.0（2026-12-20）时 `packages/runner-server/package.json` 仍是 1.1.0，`CHANGELOG.md` 的 `Unreleased` 为空。见 1.3。

### 1.3 MCP 工具与 2.1.0

- **工具清单与公开端点相同。** `handleMcp` 直接调用 `createPublicMcpServer(studioUrl ?? "")`（`web:packages/runner-server/src/mcp.ts:31`），即同一个函数（`web:src/server/mcp/public-server.ts:41`）。工具共 **5 个**：`list_diagram_types`、`validate_dsl`、`lint_architecture`、`render_diagram`、`sync_from_codebase`（`public-server.ts:44`、`:50`、`:56`、`:66`、`:102`）。
- **与公开端点的差别只有三处**：没有匿名限流（`mcp.ts:1` 注释）；`tools/call` 过渲染队列（`app.ts:88`）；没配 `ANIMARK_STUDIO_URL` 时去掉响应里的 `studioUrl`（`mcp.ts:13-22`）。
- **文档把工具说成 4 个，漏了 `sync_from_codebase`**：`web:packages/runner-server/README.md:43`、部署指南 `web:docs/enterprise/vpc-runner-byok-deployment-guide.md:123`。
- **2.1.0 的能力数据和 `style` 参数不会"自动"随镜像带上。** 它们在公开 MCP 源码里（`public-server.ts:38`、`:42`、`:46`、`:52`），镜像只是把这份源码打进 `server.cjs`（`web:packages/runner-server/Dockerfile:44`，`build.mjs` 打包）。所以**取决于镜像是哪个提交构建的**：
  - 标签 `runner-server-v1.1.0` 指向 `37998bee`（2026-12-19 01:31），那个提交里 MCP 版本是 `2.0.0`，没有 `style`（`git show runner-server-v1.1.0:src/server/mcp/public-server.ts` 第 41 行）。
  - 2.1.0 的提交 `b701a5df`、`c42ebaae` 是 2026-12-20 17:36–17:37，晚于该标签。
  - 所以**按 1.1.0 标签构建出的镜像不带 2.1.0**；要带上，必须在 `4d63b09b` 或更新的提交上重建镜像，并且 runner-server 版本号要改成 1.1.1 或 1.2.0（否则 `/health` 的 `version` 仍是 `1.1.0`，与旧镜像无法区分）。

---

## 2. 镜像

### 2.1 Dockerfile 与构建

- 位置：`web:packages/runner-server/Dockerfile`，在 animark-web **仓库根目录**构建（需要根目录的 `package.json`、`yarn.lock`、`src/`），`Dockerfile.dockerignore` 用白名单限制构建上下文。
- 三阶段：`builder`（corepack + yarn 构建 `dist/server.cjs`，第 10-21 行）、`deps`（单独装 `sharp@0.35.6`，第 24-26 行）、`runtime`（`node:24-bookworm-slim` + fontconfig + Noto CJK，第 29-49 行）。以 `node` 用户运行，端口 8787，带 `HEALTHCHECK`。
- **有 ffmpeg 版**（默认）：`ARG ENABLE_FFMPEG=true`（第 31 行），第 34 行 `apt-get install ffmpeg`。
  ```bash
  docker build -f packages/runner-server/Dockerfile -t ghcr.io/animark-org/runner:latest .
  ```
- **无 ffmpeg 版**：传 `--build-arg ENABLE_FFMPEG=false`，只有值恰好为 `true` 才安装（`web:packages/runner-server/README.md:21-22`、`:27`）。
  ```bash
  docker build --build-arg ENABLE_FFMPEG=false -f packages/runner-server/Dockerfile -t ghcr.io/animark-org/runner:no-ffmpeg .
  ```
- 运行时 `/health.formats` 自动不含 `mp4`，请求 MP4 返回 501（`app.ts:59-62`、`:100`）。

### 2.2 打标签

**没有任何脚本或工作流构建、打标签或推送镜像。**

- `web:.github/workflows/` 里只有 `ci.yml` 和 `diagram-visual-regression.yml`。对 `.github`、`scripts`、`package.json` 搜索 `docker push|buildx|build-push-action|docker/login|metadata-action|ghcr` 没有命中。
- `runner` 仓库的 `release.yml` 只发 npm 和 GitHub release（`.github/workflows/release.yml:5-33`），不碰镜像。
- 标签只出现在**手写文档**里：
  - `:latest`：`web:packages/runner-server/README.md:11`、`Dockerfile:3`、`docker-compose.example.yml:3`。
  - `:no-ffmpeg`：`README.md:22`、`deploy/VPC_DEPLOYMENT.md:49`、企业部署指南第 134、174、259 行。
  - `:1.1.0`：只在发布步骤说明里，`web:docs/redesign/batch-8f-pr.md:94`（`-t …:1.1.0 -t …:latest`）。**没有 `no-ffmpeg` 的版本号标签**（例如 `1.1.0-no-ffmpeg`）。
- git 标签：animark-web 只有 `runner-server-v1.1.0`（和 `mcp-v1.1.0`），说明镜像版本靠手工对应。

**缺口**：对外分发的标准镜像是 `no-ffmpeg`（部署指南 `web:docs/enterprise/vpc-runner-byok-deployment-guide.md:75`），但它只有浮动标签，客户无法固定版本；而且没有流水线保证 `latest` 和 `no-ffmpeg` 来自同一提交。

### 2.3 ghcr 上实际有哪些标签

**我查不到，也没有登录。** 仓库里能查到的依据：

- `web:docs/redesign/DOCS_AUDIT.md:91`：2026-12-18 对 `ghcr.io/animark-org/runner:latest` 执行 `docker manifest inspect` 返回 `denied`，结论"镜像确为私有"。
- `web:docs/runbooks/enterprise-onboarding-sop.md:134`：ghcr 仓库是私有的，需要给客户开通拉取凭据，或交付 `docker save` 离线包。

没有任何文件记录**推送过哪些标签**。请在已登录且有拉取权限的机器上执行（都是只读）：

```bash
# 登录由你自己做：echo "$GHCR_PAT" | docker login ghcr.io -u <user> --password-stdin
crane ls ghcr.io/animark-org/runner                              # 列出全部标签（首选）
docker manifest inspect ghcr.io/animark-org/runner:latest | head
docker manifest inspect ghcr.io/animark-org/runner:no-ffmpeg | head
docker manifest inspect ghcr.io/animark-org/runner:1.1.0 | head   # 是否存在版本标签
# 比较 latest 与 no-ffmpeg 是否同一提交，并确认版本与 MCP 版本
docker run --rm -d --name rchk -p 127.0.0.1:18787:8787 ghcr.io/animark-org/runner:latest
curl -s 127.0.0.1:18787/health                                   # version、formats
curl -s -X POST 127.0.0.1:18787/api/mcp -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"chk","version":"0"}}}'
                                                                # serverInfo.version：2.0.0 还是 2.1.0
docker rm -f rchk
# GitHub 上的包版本列表（需要 read:packages）
gh api -H 'Accept: application/vnd.github+json' /orgs/animark-org/packages/container/runner/versions --jq '.[].metadata.container.tags'
```

---

## 3. CLI

### 3.1 render 参数与服务端 schema

服务端 schema：`web:packages/runner-server/src/render.ts:44-58`。CLI：`src/client.ts:11-20`、`:222-223`，`src/cli.ts:123-137`。

| 参数 | 服务端 | CLI | 差异 |
| --- | --- | --- | --- |
| `dsl` | 必填字符串 | 文件内容 | — |
| `format` | `svg\|png\|gif\|mp4`，默认 `svg` | 同，默认 `svg`，可由 `-o` 扩展名推断 | 一致 |
| `theme` | `paper\|paper-dark\|light\|dark`（`render-diagram.ts:64`） | 同 | 一致 |
| `colorMode` | `semantic\|literal` | `--color-mode` 同 | 一致 |
| `scale` | 0.5–4，默认 2 | `--scale` 0.5–4，默认 2 | 一致 |
| `locale` | **`en\|zh-CN\|zh-TW\|zh-HK\|ja`**（`RENDER_LANGS`，`render-diagram.ts:84`） | **只有 `en\|zh-CN`**（`client.ts:17`） | **CLI 少三个** |

**CLI 没有用到的参数**：

| 参数 | 服务端 | 影响 |
| --- | --- | --- |
| `locale` 的 `zh-TW` / `zh-HK` / `ja` | 控制汉字字形（`render.ts:51`，CHANGELOG 1.1.0） | 繁体或日文用户无法通过 CLI 选字形，只能回退简体 |
| `grid` | boolean，默认 false（Paper 点阵） | 无法要网格 |
| `intro` | boolean，默认 true | 无法跳过入场 |
| `flowMs` | 500–12000 | 无法控制流动段长度 |
| `fps` | 10–60，默认 gif 15 / mp4 30 | 无法控制帧率 |
| `Accept: text/event-stream` / `?stream=1` | SSE 进度流 | CLI 的 `Accept` 是 `application/json, text/event-stream`（`client.ts:139`），服务端只认**整个头等于** `text/event-stream`（`app.ts:110`），所以不会触发；CLI 没有进度条 |

另外：`sync` 子命令的 `--theme` 只收 `light|dark`（`src/cli.ts:163`），与 `render` 的 `--theme` 取值集合不同。这是两个不同的接口，不算缺陷，但帮助文字容易让人混淆。

**云端路径更窄**：`render_diagram` 只收 `dsl, theme, colorMode, locale`，locale 枚举是 `RENDER_LOCALES = en|zh-CN`（`web:src/server/mcp/public-server.ts:70`、`render-diagram.ts:73`），所以云端这边 CLI 的 `--locale` 与服务端是一致的；只有本地 runner 的 `locale` 更宽。

**旧服务端对新参数的行为**：`parseRenderRequest` 只解构已知字段（`render.ts:46`），未知字段被**静默忽略**，不报 400。所以 CLI 1.1.0 对较旧的 runner 发 `theme` 不会失败，只是不生效。这就是需要版本检查的原因（见 5.2）。

### 3.2 lint 现在调用什么，以及怎么接 `style`

- `validate`：只调 `validate_dsl`，参数只有 `{ dsl }`（`src/client.ts:199-205`）。
- `lint`：先 `validate_dsl`，**没有 error 时**再调 `lint_architecture`，参数只有 `{ dsl }`（`src/check.ts:44-46`，`src/client.ts:207-216`）。没有传 `fanoutThreshold`。
- 另有 `pinNotice`：纯本地、读 `catalog.generated.ts`，只输出 stderr 提示，不影响退出码（`src/check.ts:42-43`，`src/catalog.ts:18-22`）。
- **CLI 没有 `--style`。** `runner` 仓库的全部历史里没有出现过它（`git log -S'--style' -- src` 为空），所以已发布的 1.0.1 也没有。

**与 MCP 2.1.0 `validate_dsl` 的 `style` 参数怎么接**（`web:src/server/mcp/public-server.ts:38`、`:52`；PR 说明 `web:docs/redesign/chore-mcp-capabilities-pr.md:20-25`）：

1. `validate_dsl` 的参数增加 `style: true`，仅在用户传了新标志（建议 `animark lint --style`，也可 `animark validate --style`）时才发送。省略时服务端响应与旧版逐字节一致。
2. 结果在 `warnings` 里，每项带 `code`（规则 id）、`line`、`column`、`severity`、`fix`、`docs`。当前 `toIssues(data.warnings, "warning")` 有两个问题（`src/client.ts:204`、`:245-255`）：
   - 它把 `severity` **强制写成 `warning`**，丢掉服务端给的值。如果有 `info` 级别的提示，`--fail-on warning` 会误判失败。接 `style` 时应优先读服务端的 `severity`。
   - 它丢掉 `fix` 和 `docs`。文本输出应追加 `fix`，JSON 输出应保留 `fix` 和 `docs`。
3. **必须先确认后端支持 `style`，否则会静默"通过"。** 旧后端的 `validate_dsl` 收到未知的 `style` 字段，按 zod 对象的默认行为会把它丢掉并正常返回，没有任何 style 警告，CLI 会误以为"零告警"。做法：发 `style` 之前先发一次 `tools/list`，检查 `validate_dsl.inputSchema.properties.style` 是否存在；不存在就以退出码 2 报错"后端不支持 style 检查，需要 MCP ≥ 2.1.0"，不要降级为"通过"。
4. `style: true` 的 scope 固定为 `doc`（用户文件那一档，PR 说明第 23 行）。`animark-web` 里有 `--scope template|doc` 和 `--lang`（`web:packages/runner-cli/src/style.ts:11-12`、`:36`），但那个实现是离线直接引用 `packages/style-rules`，**不是**通过 MCP，且不在已发布的 CLI 里（见 4.2）。MCP 路径目前没有 `scope` / `lang` 参数，不要在 CLI 里承诺这两个标志。

### 3.3 `src/catalog.generated.ts` 与 `diagrams-manifest.json`

**一致。** 做法：`git show origin/main:src/diagrams/diagrams-manifest.json` 取出文件（10796 字节，`schemaVersion: 1`，40 个图型），放进临时目录，用 `ANIMARK_WEB_DIR=<临时目录> node scripts/sync-catalog.mjs --check` 校验，输出 `catalog is in sync with animark-web`，退出码 0。工作区没有变化。

生成器 `scripts/sync-catalog.mjs` 只用 `id`、`pinMode`、`edgeStyle`、`chaosMode`；清单里另有 `aliases`、`category`、`aiSummary`，CLI 用不到。2.1.0 的 `list_diagram_types` 现在能运行时给出同样的数据，以及 `maxParticleEdges`、`themes`、`locales` 等（`chore-mcp-capabilities-pr.md:9-12`），所以长期可以让 CLI 在运行时读取，减少对手动 `sync-catalog` 的依赖；但这样会让 `pinNotice` 依赖后端版本，不建议在这个批次改。

---

## 4. 文档站对照

范围：`web:src/features/docs/data/pages/runner.ts`、`install.ts`、`codebase-sync.ts`、`signature-features.ts`、`web:docs/integrations.json`、`web:docs/enterprise/vpc-runner-byok-deployment-guide.md`、`web:docs/runbooks/enterprise-onboarding-sop.md`、`web:packages/runner-server/deploy/*`，对照 `runner` 仓库的 `README.md` 和 `deploy/`。

**网站上没有独立的"VPC 页"。** 搜索 `src/` 里的 `VPC`，只有 contact-sales 页和架构图示例。VPC 内容在：`runner.ts` 的"Run the container on an internal network"代码块，以及不在站点里的 `docs/enterprise/` 手册。

### 4.1 `deploy/` 目录

| 文件 | 结果 |
| --- | --- |
| `Caddyfile.example`、`docker-compose.enterprise.yml`、`nginx.enterprise.conf.example` | 与 `web:packages/runner-server/deploy/` **逐字节相同** |
| `VPC_DEPLOYMENT.md` | **有差异**，是有意的：`runner` 仓库版删去了内部开通步骤（迁移 `027`–`029`、`provision-enterprise.ts`），并把"构建无 GPL 镜像"改成"镜像获取"加标签表 |

**两份 `deploy/` 的代理超时都是 `150s`**（`Caddyfile.example:22`、`nginx.enterprise.conf.example:28-29`），注释写的是"may take up to `ANIMARK_RUNNER_RENDER_TIMEOUT_MS`"。这与 1.1.0 的行为不符，见 5.1。

### 4.2 不一致清单

| # | 文档说法 | 实际 / 对照 | 位置 | 处理建议 |
| --- | --- | --- | --- | --- |
| 1 | CLI "closed beta / 内测，申请访问后安装" | `@animark-org/runner` **已公开在 npm**（`latest = 1.0.1`，`web:docs/redesign/DOCS_AUDIT.md:90`、`:100` 也确认）。`runner` 的 README 直接写 `npm install -g @animark-org/runner`（`README.md:21-24`） | `web:…/pages/runner.ts:10`、`:24`；`install.ts:61`；`codebase-sync.ts:34-40`；`signature-features.ts:361`；`integrations.json:35`、`:42` | 站点与 README 必须统一口径：真正私有的只有 ghcr 镜像。DOCS_AUDIT 第 100 行已经提出过，等产品决定后改 `integrations.json` 的 `status` 与 `install` |
| 2 | "尚未发布到 npm" | 站点当前**没有**这句话（已在 11a 改掉，`DOCS_AUDIT.md:92` 说明）。`rg` 搜索 `未发布到`、`尚未发布`、`not on npm` 在 `src/features/docs`、`docs/` 里无命中 | — | 无需处理；但 `runner` README 的 1.1.0 功能（`--theme`、`--color-mode`）**npm 上还没有**（本地 `main` 领先 `origin/main` 两个提交，未推送、未发版） |
| 3 | `animark lint --style` 存在 | **已发布的 CLI 没有 `--style`**。它只存在于 `web:packages/runner-cli/`（1.0.0 的镜像副本，`cli.ts:22`、`:66`、`:110`），那里直接引用 `packages/style-rules`，离线运行。`runner` 仓库和 npm 1.0.1 都没有 | `web:docs/redesign/DOCS_STYLE.md:23-25`、`DIAGRAM_REVIEW.md:183`、`IMPORT_AUDIT.md`、`TEMPLATES_AUDIT.md:17`、`batch-10a/10b-pr.md` 等 | 站点页面没有提到 `--style`，只是内部文档把它当成现成命令。要么在 CLI 里按 3.2 实现，要么把这些内部文档里的命令改成"`validate_dsl` 的 `style: true`"或仓库内脚本 |
| 4 | `packages/runner-cli` 是 CLI 源码 | 它只是**过期镜像**：版本 `1.0.0`（`web:packages/runner-cli/package.json:3`），无 `sync`、`--theme` 等；真正的源码在 `runner` 仓库 | `web:docs/integrations.json:37`（`"manifest": "packages/runner-cli/package.json"`） | 文档站的版本与 `engines` 检查读的是这个过期文件（DOCS_AUDIT 第 98 行已指出同类问题）；应改为读 npm 或独立仓库 |
| 5 | `runner.ts` 的 Docker 代码块先构建 `:no-ffmpeg`，然后运行 `:latest` | 两个标签是不同镜像（有 / 无 ffmpeg）。读者会以为刚构建的就是运行的 | `web:…/pages/runner.ts:73-90` | 运行命令改成与构建一致的标签，或分成两个块说明 |
| 6 | `runner.ts` 给读者的镜像构建命令 | 构建需要 animark-web 仓库根目录和闭源源码，用户没有（`web:packages/runner-server/README.md:6`、`Dockerfile:2-3`） | `runner.ts:73-75` | 对外页面应该写 `docker pull`（拉取私有镜像），不要写构建命令 |
| 7 | 镜像标签 | 手册和 README 写 `latest` / `no-ffmpeg`；**没有版本标签、没有构建流水线**，ghcr 上实际有哪些标签无依据（见 2.2、2.3）。企业手册要求对外分发 `no-ffmpeg`（`vpc-runner-byok-deployment-guide.md:75`），而 `runner` 的 `docker-compose.enterprise.yml:12` 与站点页面默认是 `latest`（带 GPL 的 ffmpeg） | `runner/README.md:50-53`、`:61`；`deploy/docker-compose.enterprise.yml:12`；`runner.ts:78`、`:81` | 统一为：对外默认 `no-ffmpeg`，并增加不可变的版本标签 |
| 8 | 工具清单为 4 个 | 实际 5 个，缺 `sync_from_codebase` | `web:packages/runner-server/README.md:43`；`vpc-runner-byok-deployment-guide.md:123` | 补上 |
| 9 | `POST /render` 示例 `"theme":"light"`，"theme 取 light / dark" | 服务端现在是 `paper\|paper-dark\|light\|dark`，另有 `colorMode`、`locale`（5 个值）、`grid`、`intro`、`flowMs`、`fps` | `vpc-runner-byok-deployment-guide.md:122` | 对齐 `web:packages/runner-server/README.md:44` |
| 10 | 代理读超时 `≥150s`，`150s`（"须大于 Runner 超时"） | 1.1.0 起 Runner 时限最高 600 s。**部署指南自己前后矛盾**：第 203-204 行的 nginx 示例已经是 `660s`，第 348 行（≥150s）、第 558 行（150s）仍是旧值；`deploy/` 模板是 `150s`；SOP 第 164 行还写"默认 120000" | 见左；`web:docs/runbooks/enterprise-onboarding-sop.md:164` | 统一改为 5.1 的值。`web:docs/redesign/batch-8f-pr.md:96` 说"部署指南已更新"，但 `deploy/` 目录没有更新 |
| 11 | "CLI 单次请求超时 180 秒" | 与 `src/client.ts:62` 一致，但小于 runner 默认估算时限上限（约 345 s） | 手册第 408 行 | 见 5.1 |
| 12 | `runner` README："Cloud requests time out after 60 s"，没有写本地 180 s | `src/client.ts:61-62`：云 60 s，本地 180 s | `runner/README.md:114` | 补上本地值，并随 5.1 改动 |
| 13 | `runner` README `--locale en\|zh-CN` | 与 CLI 一致，但落后于服务端（缺 `zh-TW`、`zh-HK`、`ja`）；站点 `runner.ts` 没有提及 `--locale` | `runner/README.md:136` | 随 CLI 增加三个值后同步 |
| 14 | `runner` README 把镜像称为"not public"，站点称"closed beta" | 两者同向，但 README 说拉取需 `docker login ghcr.io`，站点说"申请访问后发送安装方式" | `runner/README.md:47-48` | 统一为同一个申请入口 |
| 15 | `runner` README 的 Output 表："SaaS cloud: SVG, PNG preview" | 与 `client.ts:231`、`:238-241` 一致 | — | 一致，无需处理 |
| 16 | `/health` 文档 | 站点、README、手册都写了"状态、版本、可用格式"，与 `app.ts:179` 一致 | — | 一致 |

---

## 5. 结论

### 5.1 超时链路建议值

**原则**：链路从内向外必须严格递增：**runner 时限 L < 代理读超时 P < CLI 超时 C**。原因：

- 非流式请求在渲染完成前**一个字节都不发送**（`app.ts:160-168`），代理只能靠读超时判断死活。
- 谁先超时谁先断开，但 runner **不会因为客户端断开而停止渲染**（见 1.1），所以外层先断只会白白占着并发槽，还会触发 CLI 对 503 的重试堆积。

**现状对不上**：

| 层 | 现值 | 依据 |
| --- | --- | --- |
| runner L | 默认：`min(600, 30 + 0.5×帧数)` s，默认 mp4 最坏约 345 s，gif 约 190 s | `render.ts:69-72` |
| 代理 P | `deploy/` 模板 150 s；手册 nginx 示例 660 s | 4.1、4.2 第 10 项 |
| CLI C | 本地 180 s，云 60 s，不可配置 | `client.ts:61-62` |

按现值，估算时限在 150 s 以上的渲染一定被 `deploy/` 模板里的代理切断（504 无 JSON 正文），长于 180 s 的被 CLI 先放弃。实际耗时通常远低于时限（250 帧约 11 s），所以平时看不出来，慢机器或大图才会触发。

**建议值（runner 保持默认估算模式）**

| 层 | 建议 |
| --- | --- |
| runner L | 不设 `RENDER_TIMEOUT_MS`；最大 600 s |
| 代理 P | **660 s**（600 + 60 余量）：`proxy_read_timeout` / `proxy_send_timeout` / Caddy `response_header_timeout` |
| CLI C | gif / mp4 **700 s**；svg / png 保持 **180 s**（它们没有渲染时限，慢通常是队列） |

**调大 runner 时限时，另外两项怎么跟**（设 `ANIMARK_RUNNER_RENDER_TIMEOUT_MS = T`，毫秒，范围 1000–600000）：

| 项 | 取值 |
| --- | --- |
| runner | `L = T` |
| 代理 | `P ≥ T + 60 s` |
| CLI | `C ≥ P + 30 s`，即 `T + 90 s` |
| 例 | `T = 300000` → 代理 ≥ 360 s → CLI ≥ 390 s |
| 上限 | `T` 最大 600000。超出不会被夹住，而是静默回落成按帧估算（`config.ts:36`）；真要更长就要改 `MAX_RENDER_MS`（`config.ts:2`）并重建镜像 |
| 排队 | 请求在队列里等的时间**不计入 L**，但计入 P 和 C。最坏等待约 `MAX_QUEUE / CONCURRENCY × L`，默认 32 / 2 = 16 轮。要保证不被代理切断，要么降低 `MAX_QUEUE`，要么用 SSE（见下） |

**需要改的代码和文档**（本批次只写审计，不改，建议后续批次做）：

1. CLI：本地超时按格式取值（gif / mp4 700 s，其余 180 s），并允许用环境变量覆盖（如 `ANIMARK_TIMEOUT_MS`）。当前不可配置。
2. CLI：对 gif / mp4 发送 `Accept: text/event-stream`（整个头只写这一个类型，`app.ts:110`），把超时改成"空闲超时"（每收到一个 `progress` 事件就重置）。这样 P 和 C 都不再需要跟着 L 调，并且 runner 的 `progress` 本来就是为此设计的（`web:packages/runner-server/README.md:61-71`）。
3. `/health` 增加 `limits`（如 `renderTimeoutMs` 或 `renderBaseMs`、`renderFrameMs`、`maxRenderMs`、`concurrency`、`maxQueue`），CLI 才能据此算 C。
4. 两份 `deploy/` 模板与手册统一为 660 s（nginx、Caddy、Ingress 说明和排错表），并改掉 SOP 的"默认 120000"。

### 5.2 版本兼容检查

**现状**：CLI 的 `probe` 只看 `status === "ok"` 和 `service === "animark-runner"`，丢弃 `version` 和 `formats`（`src/client.ts:86-94`）。云端（`kind: "cloud"`）没有 `/health`。

**做法**

1. `resolveBackend` 探测时保留 `/health` 的整个 JSON（本来就多一次读取，没有额外请求），挂在 `Backend` 上：`{ version, formats, diagramTypes }`。`version` 为 `"dev"` 或不是 semver 时，视为**未知**，只给一行警告，不拦截。
2. **功能与最低版本对照**（均有依据）：

   | 功能 | 需要 | 依据 |
   | --- | --- | --- |
   | `--theme`、`--color-mode`；`locale` 的 `en\|zh-CN` | runner-server ≥ 1.1.0 | `theme` / `colorMode` 在 1.1.0 标签的 `render.ts:46-50`；旧版会静默忽略，没有错误 |
   | `--locale zh-TW\|zh-HK\|ja`；`grid`、`intro`、`flowMs`、`fps`；SSE 进度；按帧数估算时限 | runner-server ≥ 1.1.0 | `web:packages/runner-server/CHANGELOG.md:17-32` |
   | `mp4` | `/health.formats` 含 `mp4` | `app.ts:59-62` |
   | `list_diagram_types` 能力数据、`validate_dsl` 的 `style` | MCP `serverInfo.version` ≥ 2.1.0，对应 runner-server **≥ 重建后的新版本（建议 1.2.0）**；1.1.0 不含 | 1.3 |

3. **MCP 版本**不在 `/health` 里。两种取法，推荐第一种：
   - 在 `/health` 里加 `mcpVersion` 字段（需改服务端 `app.ts:179`，在新镜像里才有）。
   - 或者 CLI 发 `initialize` 取 `serverInfo.version`，或发 `tools/list` 检查 `validate_dsl.inputSchema.properties.style`。后者**不依赖版本号**，直接检查功能是否存在，最可靠。
4. **检查时机与动作**

   | 场景 | 动作 |
   | --- | --- |
   | `render` 且用了 `--theme` / `--color-mode` / `--locale`（`zh-TW\|zh-HK\|ja`）/ `grid` 等，但 `version < 1.1.0` | 退出码 2，提示"此 runner（x.y.z）不支持 `<参数>`，需要 ≥ 1.1.0，请更新镜像"。不要静默降级，因为服务端会无声地忽略这些参数 |
   | `render --format mp4` 且 `formats` 不含 `mp4` | 在发请求前报错"此镜像不含 ffmpeg（no-ffmpeg 构建），请用 gif 或换 `:latest`"，不必等服务端 501 |
   | `lint --style`，后端没有 `style` 参数 | 退出码 2，提示"需要 MCP ≥ 2.1.0"（3.2 第 3 点）。**不能**当作零告警通过 |
   | 未用到新功能 | 不检查，不输出任何东西，避免噪音 |
   | `version` 缺失或为 `dev` | 只在 stderr 提示一次"无法确认 runner 版本"，不拦截 |
   | 云端后端 | 跳过 `/health` 检查；云端 MCP 总是最新，只对 gif / mp4 按现有逻辑拒绝（`client.ts:231`） |

5. **前置条件**：要让检查有意义，`runner-server` 必须在 2.1.0 之后重新发版（1.2.0 或 1.1.1，同时更新 CHANGELOG），否则新旧镜像都自称 `1.1.0`，CLI 无法用版本号区分，只能靠 `tools/list` 的功能探测。

### 5.3 本批发现的待办汇总（均未处理）

按影响排序：

1. 站点与 README 对 CLI 是否公开的口径不一致（4.2 第 1 项）。
2. 当前的 1.1.0 镜像不含 MCP 2.1.0；runner-server 需要发新版，并给镜像加版本标签和构建流水线（1.3、2.2）。
3. 代理超时模板 150 s 与 1.1.0 的时限不匹配；CLI 本地 180 s 偏小（5.1）。
4. CLI 缺 `--style`、`locale` 的三个新值、`fps` / `grid` / `intro` / `flowMs`、SSE 进度（3.1、3.2）。
5. 内部文档把不存在的 `animark lint --style` 当成现成命令（4.2 第 3 项）。
6. `runner` 仓库本地 `main` 领先 `origin/main` 两个提交，npm 仍是 1.0.1（只是状态，由你决定何时推送与发版）。
7. **GIF / MP4 改用 SSE 进度和空闲超时**（15b 之后的待办）：目前 CLI 对本地 GIF / MP4 用 700 秒总超时（5.1 的三层关系）。改为对 gif / mp4 发送 `Accept: text/event-stream`、每收到 `progress` 事件就重置空闲超时后，代理和 CLI 超时就不必再跟着 runner 时限调。等 runner-server 1.2.0 发版之后做。
