# 品牌写法统一：AniMark → Animark（批次 21a，runner）

规则：对外可见的文字一律写 Animark；环境变量、包名、命令名、配置键、URL 等标识符不动。

## 分类（改动前 `git grep -n 'AniMark'` 共 19 处，分布在 11 个文件）

| 类 | 含义 | 处数 | 位置 |
|---|---|---|---|
| A | 对外文字，已改为 Animark | 19 | README.md(4)、CHANGELOG.md(1)、package.json description(1)、deploy/VPC_DEPLOYMENT.md(3)、deploy/Caddyfile.example(1)、deploy/nginx.enterprise.conf.example(1)、deploy/docker-compose.enterprise.yml(1)、src/cli.ts(1)、src/client.ts(1)、src/commercial.ts(4)、tests/align15b.spec.ts(1) |
| B | 第 2 条例外（标识符、URL、商标条款等） | 0 | — |
| C | 被程序用来匹配的字符串 | 0 | — |

## C 类排查结果（runner）

- CLI 帮助文本、错误信息：`src/commercial.ts`、`src/client.ts` 的提示仅用于显示，无代码按文字匹配。
- `animark --version` 第二行 `backend: AniMark cloud at …`（src/cli.ts）：仅显示；全仓库没有任何代码解析该行。仅 `tests/align15b.spec.ts` 做文本断言，已同步；`tests/dist.spec.ts` 只匹配前缀 `backend: `。
- Docker 镜像 label：仓库内没有 Dockerfile，也没有 LABEL；CI 没有 docker build。
- 测试快照：没有 `.snap` 文件，也没有含该写法的快照。
- 结论：runner 无 C 类，无行为变化。

## 剩余例外

改后 `git grep -n 'AniMark'` 为 0 处，没有剩余例外。

## 含「AniMark」字样的图片

仓库内没有被跟踪的图片文件（png/jpg/gif/svg/webp/ico），清单为空。
