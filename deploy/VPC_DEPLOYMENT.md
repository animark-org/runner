# AniMark 企业隔离部署：ZDR 控制面 + VPC 隔离渲染面

## 架构

```
                 公网                                         客户 VPC
┌───────────────────────────────────┐     ┌──────────────────────────────────────────────┐
│ 控制面 www.animark.org             │     │ CI (自托管 GitHub Actions) / 开发机 CLI / IDE │
│ · 账号、组织、席位、项目           │     │            │ HTTPS 443 + Bearer token         │
│ · Enterprise: BYOK + ZDR           │     │            ▼                                  │
│ · AI 请求 → 企业自有模型端点       │     │  Caddy / nginx (TLS)                          │
└───────────────────────────────────┘     │            │ http://127.0.0.1:8787            │
                                          │            ▼                                  │
                                          │  animark-runner 容器 (无状态、无出网)         │
                                          └──────────────────────────────────────────────┘
```

两个面彼此独立：渲染面**不连接**控制面，DSL 只在 VPC 内流转、不落盘。

部署前请确认以下边界：

- **Studio 与 AI Copilot 属于控制面**。在 Studio 中编辑的项目会保存在控制面数据库；只走 runner 的图表不会离开 VPC。
- **ZDR 覆盖的范围**：控制面不记录提示词与回复内容（只记录用量元数据：用户、模型、token 数、状态），对 OpenAI 追加 `store: false`。供应商侧的留存取决于企业与供应商的协议。
- **BYOK 端点必须是公网可达的 https 地址**。控制面会拒绝回环与内网地址，因此只在 VPC 内可达的推理服务不能直接接入。

## 防火墙端口清单

| 方向 | 来源 → 目标 | 端口 | 说明 |
| --- | --- | --- | --- |
| 入站 | CI / 开发网段 → runner 主机 | TCP 443 | 唯一对外端口 |
| 本机 | 反向代理 → 容器 | TCP 8787（仅 `127.0.0.1`） | 不得对网卡开放 |
| 出站 | runner 容器 → 任意 | **全部拒绝** | 渲染不需要网络 |
| 出站（仅部署期） | 构建 / 拉取镜像 → 镜像仓库、npm、apt | TCP 443 / 80 | 离线环境用 `docker save` / `docker load` |

出网限制需要在安全组或主机防火墙上实施（Compose 文件本身不阻断出网）。例如在 `DOCKER-USER` 链中丢弃
runner 网络发起的新连接：

```bash
SUBNET=$(docker network inspect animark-runner_default -f '{{(index .IPAM.Config 0).Subnet}}')
iptables -I DOCKER-USER -s "$SUBNET" -m conntrack --ctstate NEW -j DROP
```

## 镜像获取

`ghcr.io/animark-org/runner` 通过私有 / 企业仓库分发，拉取前需向 AniMark 申请访问权限并执行
`docker login ghcr.io`。渲染引擎为闭源软件，本仓库只包含 CLI 与部署模板。

| 标签 | 说明 |
| --- | --- |
| `latest` | 包含 Debian 的 `ffmpeg`（GPL 构建），支持 SVG / PNG / GIF / MP4 |
| `no-ffmpeg` | 不含 GPL 编解码器。SVG / PNG / GIF 可用，MP4 返回 501 |

`no-ffmpeg` 的基础镜像仍含 `bash`、`coreutils` 等 GPL 系统工具，分发前请做 SBOM 审计。

搬运到离线环境：

```bash
docker save ghcr.io/animark-org/runner:no-ffmpeg | gzip > animark-runner.tar.gz
docker load < animark-runner.tar.gz
```

## 部署

```bash
export ANIMARK_RUNNER_TOKEN="$(openssl rand -hex 32)"          # 存入密钥管理系统
export ANIMARK_RUNNER_IMAGE=ghcr.io/animark-org/runner:no-ffmpeg
docker compose -f docker-compose.enterprise.yml up -d
```

然后二选一配置 TLS 反向代理（装在同一台主机上）：`Caddyfile.example` 或 `nginx.enterprise.conf.example`。
替换域名与证书路径。证书由内部 CA 签发时，客户端需要信任该 CA：

- Node 系客户端（CLI、GitHub Action）：`export NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem`
- curl：`--cacert /path/to/corp-ca.pem`

## 端到端验收

在一台**客户端机器**（不是 runner 主机）上执行：

```bash
BASE=https://animark-runner.corp.example.com

# 1. 健康检查（免鉴权）；no-ffmpeg 镜像的 formats 不含 mp4
curl -fsS "$BASE/health"

# 2. 未带 token 必须是 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/render" -d '{}'

# 3. 带 token 渲染出 SVG
curl -fsS -X POST "$BASE/render" \
  -H "Authorization: Bearer $ANIMARK_RUNNER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"dsl":"flowchart\nA[Start] --> B[End]","format":"svg"}' -o smoke.svg

# 4. CLI
ANIMARK_RUNNER_URL="$BASE" animark render diagram.animark -o diagram.svg

# 5. 8787 不可从外部访问（应超时或拒绝连接）
curl -m 5 http://animark-runner.corp.example.com:8787/health
```

自托管 GitHub Action（runner 必须能访问该地址）：

```yaml
- uses: animark-org/github-action@v1
  env:
    NODE_EXTRA_CA_CERTS: /etc/ssl/corp-ca.pem
  with:
    api_url: https://animark-runner.corp.example.com/api/mcp
    api_key: ${{ secrets.ANIMARK_RUNNER_TOKEN }}
```

最后确认出网已阻断（应输出 `blocked`）：

```bash
docker compose -f docker-compose.enterprise.yml exec animark-runner \
  node -e "fetch('https://example.com',{signal:AbortSignal.timeout(5000)}).then(()=>console.log('OPEN'),()=>console.log('blocked'))"
```

## 控制面开通

企业套餐、席位与合同开通由 AniMark 完成。开通后，组织 Owner / Admin 在
「设置 → 团队 → Security & AI Governance」中录入密钥、端点与 ZDR 开关。
