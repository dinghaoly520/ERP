# 智慧水发·蜀水云采 ERP — 技术栈与端口概览

2026-12-21 按仓库代码核对。以下为本地开发默认值，命令在 `water-erp/` 执行。首次安装、数据库初始化和部署详见[项目技术手册](../../docs/项目技术手册.md)。

## 应用与登录入口

在依赖和数据库准备好后，分别在两个终端运行 `pnpm dev:api` 和目标门户的启动命令。若需登录开评标管理端，还要启动专家门户。

| 端口 | 应用目录（相对 `apps/`） | 启动命令 | 入口与会话 |
|---|---|---|---|
| 4001 | `api` | `pnpm dev:api` | HTTP 前缀 `/api`，非生产环境提供 `/api/docs` |
| 3002 | `public-portal` | `pnpm dev:public` | 信息门户，公开浏览、跳转到各业务登录页 |
| 3004 | `supplier-portal-next` | `pnpm dev:supplier` | 供应商 `supplier`，使用 `token_supplier` |
| 3005 | `web` | `pnpm dev:web` | 采购管理工作台，`leader`、`staff`、`admin` 使用 `token_web` |
| 3006 | `expert-portal` | `pnpm dev:expert` | 在线开评标登录页，`bid_expert` 使用 `token_expert`，管理人员从“管理员登录”进入 3007 |
| 3007 | `bid-portal` | `pnpm dev:bid` | 开评标管理端，`admin`、`bid_host`、`leader`、`staff` 使用独立的 `token_bid` |
| 3008 | `assistant` | `pnpm dev:assistant` | 水叮当助手，访客会话使用 `X-Assistant-Guest` |
| 3010 | `bigscreen` | `pnpm dev:bigscreen` | 公开大屏，`/api/bigscreen/overview` 每 60 秒刷新 |
| 3011 | `mobile-portal` | `pnpm dev:mobile` | 移动驾驶舱，复用 `token_web`，另有账号白名单 |

[端口表](../packages/config/src/ports.ts)中的 3020 是供应商迁移兼容别名。旧商城 3003 已退出开发启动序列。[鸿蒙应用](../apps/mobile-harmony/README.md)用 ArkWeb 加载驾驶舱，独立构建。前端 Compose 默认只有 3002、3004 至 3007 五个门户，且 3002 的默认映射 `13002:13002` 与容器监听端口 3002 不一致，部署前应核对目标端口。

## 技术栈和转发

- 工作区使用 pnpm 10.33.0，CI 使用 Node.js 24。八个 Web 门户均依赖 Next.js 16.2.3 和 React 19.2.4。四个 TypeScript 共享包为 `@water-erp/config`、`@water-erp/shared`、`@water-erp/client` 和 `@water-erp/ukey`。
- API 使用 NestJS 11、Prisma 6、BullMQ 和 Socket.IO。投标分析另起 `pnpm dev:ai-worker`。角色与会话见[门户角色表](../apps/api/src/auth/port-roles.ts)和[凭证解析](../apps/api/src/auth/portal-cookie.ts)。
- 浏览器默认请求同源 `/api`。开评标、通知和聊天使用 `/bid`、`/notifications`、`/chat` 命名空间。按[地址配置](../packages/config/src/urls.ts)，端口模式默认直连当前主机的 4001，配置的域名家族内默认通过同源 `/socket.io/` 转发。

## 基础设施与辅助服务

| 本机端口 | 作用 | 配置位置 |
|---|---|---|
| 5432 / 6432 | PostgreSQL 16（含 pgvector 扩展）直连 / PgBouncer 连接池 | [开发 Compose](../docker-compose.yml) |
| 6380 | Redis 7，容器内为 6379 | 开发 Compose |
| 9000 / 9001 | MinIO 对象接口 / 管理控制台 | 开发 Compose |
| 5434 | 可选独立向量库，需启用 `vector-sidecar` | 开发 Compose |
| 8110 | OCR，API 用 `OCR_SERVICE_URL` 指定 | [常驻服务脚本](../scripts/services-up.sh) |
| 8003 | 脚本启动的 bge-m3，API 的 `EMBEDDING_BASE_URL` 默认指向 8001，联调时应显式对齐到 `http://localhost:8003/v1` | [嵌入服务](../apps/api/src/local-ai/embedding.service.ts) |

`pnpm dev` 包含大屏、移动门户、API、分析 Worker、API 守护脚本和两项常驻服务的启动检查。它会先执行[进程清理](../scripts/dev-kill.sh)，按端口终止进程，范围也包含旧端口 3003。共享机器上优先按上表单独启动。
