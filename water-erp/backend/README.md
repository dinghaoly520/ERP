# backend —— NestJS API + 基础设施 Docker 部署（第二套·v2 免快照）

| 容器 | 镜像 | 宿主机端口 | 说明 |
|---|---|---|---|
| water-erp-be-api | water-erp-api:1.0.0 | **4001** | NestJS 11 + Prisma 6，前端门户的对接目标 |
| water-erp-be-postgres | pgvector/pgvector:pg16 | 15432→5432 | schema 含 vector 列必须 pgvector |
| water-erp-be-redis | redis:7-alpine | 16380→6379 | BullMQ 队列/会话 |
| water-erp-be-minio | minio/minio:latest | 19000/19001 | 对象存储（文件上传/presigned） |

**v2 关键变化：不再做源码快照（repo/）**。api 镜像的构建上下文直接用仓库根
`/data/water-erp/water-erp`——与前端套同一个 context，仓库根 `.dockerignore` 已把
node_modules/.next/zhishiku 等全部排除（上下文实际只有几百 MB），快照只是它的复制品，纯多余。
本目录共 4 个文件，setup 脚本对仓库的写入仅两个新增文件：`docker/backend/Dockerfile.api` 与仓库根 `.dockerignore`。

端口全部避让（5432/6379/9000/9001 被 dify 等占用）。**pgbouncer 已移除**（该机拉 alpine+apk 不通，
208 核主机 API 直连 PG 足够）。数据卷 `water-erp-be-*` 持久——容器/镜像删了数据还在。

> **本轮已用临时账号在 192.168.3.114 实测通过**：`setup_backend.sh` 全流程 STEP0→STEP8 全绿，
> `water-erp-api:1.0.0` 构建成功、api 容器 healthy、`4001/api/health` 返回 `{"status":"ok","database":"ok","redis":"ok"}`。
> 修复链：EEXIST（补回 `rm -f` corepack 垫片）→ 58 个 TS2307（`.dockerignore` 里 `services` 未锚定误删
> `apps/api/src/**/services/*.ts`，已改为 `/services`）→ 构建通过。

## 一、目录结构（服务器上即此布局）

```
/data/water-erp/backend/
├── docker-compose.backend.yml    ← 本目录归档同名文件（build context = ${REPO_DIR:-/data/water-erp/water-erp}）
├── Dockerfile.api                ← api 镜像构建文件（setup 会拷进仓库 docker/backend/）
├── .dockerignore                 ← 构建忽略清单（setup 会拷到仓库根；services/uploads 等已锚定为顶层）
├── setup_backend.sh              ← 一键部署脚本（幂等，可反复重跑；以 root 执行）
├── backup-databak.sh             ← 生产每日备份（2026-12-17：拷到生产的部署目录，每天 04:10；见「五」第 10 条）
├── backup-databak.selftest.sh    ← 上面那个脚本的自测（只用临时目录和假的 docker；换脚本时一起拷到生产跑一遍）
└── .env.backend                  ← 运行时密钥（setup 自动从仓库 apps/api/.env 派生，勿手改密钥值）
```

旧版遗留的 `/data/water-erp/backend/repo/`、`/home/deploytmp/water-erp-backend/repo/` 快照目录
v2 已不使用，可让 root 直接删除。

> **重新解压 watererp.zip 后**：仓库根的 `.dockerignore` 会被 zip 里的旧版覆盖，但 `setup_backend.sh`
> 的 STEP1 会用本目录的锚定版 `.dockerignore` 重新覆盖它——所以务必用本 develop/backend 里的最新 4 个文件，
> 不要沿用 zip 内可能存在的旧 `.dockerignore`。

## 二、从零部署步骤（新机器/重建）

```bash
# 0. 前提：docker load 离线镜像 —— node:24.16.0-bookworm-slim、pgvector/pgvector:pg16、
#    minio/minio:latest（redis:7-alpine 机器上已有）。STEP0 会自动检查。
# 1. 本目录 3 个文件放到 /data/water-erp/backend/，以 root 执行：
cd /data/water-erp/backend && bash setup_backend.sh
# 脚本步骤：镜像检查→放置 Dockerfile.api→派生 .env.backend（沿用原密钥，保数据兼容）
#           →build api 镜像（上下文=仓库根）→起 pg/redis/minio→migrate（幂等）
#           →seed（User 表非空自动跳过，防 TRUNCATE 清库）→起 api→健康+门户代理验证
# 2. 验证
curl -s http://127.0.0.1:4001/api/health     # {"status":"ok","checks":{"database":"ok","redis":"ok"}}
```

## 三、异机部署：A 机打包镜像 → B 机直接跑（B 机无需源码、无需联网构建）

**分工**：A 机只需 Docker + 能访问 npm（构建期联网）；B 机**只要有 Docker**——api 镜像里已
打进 prisma schema、迁移文件、seed 脚本和全部 node_modules，migrate/seed 都在容器内执行，B 机不需要仓库。

```bash
# ========== A 机 ==========
# 1. 构建 api 镜像（上下文=仓库根，setup 已放好 Dockerfile.api）
cd /data/water-erp/backend
docker compose -f docker-compose.backend.yml build api
# 2. 导出 api 镜像
docker save water-erp-api:1.0.0 -o water-erp-api.tar
# 3. 三个基础镜像若 B 机没有，同样从 A 机 save（本机都是 load 进来的，A 机也 load 过就能直接导）
docker save pgvector/pgvector:pg16 -o pgvector.tar
docker save redis:7-alpine         -o redis7.tar
docker save minio/minio:latest     -o minio.tar
# 4. 传到 B 机同一目录（约 1.7GB：api 镜像 + 3 个基础镜像 tar）
scp water-erp-api.tar pgvector.tar redis7.tar minio.tar docker-compose.backend-run.yml .env.backend user@B机IP:/opt/water-erp-api/

# ========== B 机 ==========
cd /opt/water-erp-api
# 5. 导入 4 个镜像
docker load -i water-erp-api.tar
docker load -i pgvector.tar
docker load -i redis7.tar
docker load -i minio.tar
docker images | grep -E 'water-erp-api|pgvector|redis|minio'   # 4 个都在
# 6. ⚠ 改 .env.backend 里 MINIO_ENDPOINT 为 B 机自己的 IP（presigned URL 面向浏览器）
sed -i "s#^MINIO_ENDPOINT=.*#MINIO_ENDPOINT=<B机IP>#" .env.backend
# 7. 起基础设施（用 run 版：无 build 段，不会尝试构建）
docker compose -f docker-compose.backend-run.yml up -d postgres redis minio
# 8. 建表 + 灌数据（空库才 seed；都在容器内跑，无需源码）
docker compose -f docker-compose.backend-run.yml --profile tools run --rm migrate
docker compose -f docker-compose.backend-run.yml --profile tools run --rm seed   # 已有数据可跳过
docker compose -f docker-compose.backend-run.yml --profile tools run --rm score-template-backfill   # 已有数据的库补公共评分模板（幂等，不 TRUNCATE）
# 9. 起 API
docker compose -f docker-compose.backend-run.yml up -d api
curl -s http://127.0.0.1:4001/api/health     # 期望 {"status":"ok",...,"database":"ok","redis":"ok"}
```

B 机后续运维（同样用 run 版文件）：
```bash
docker compose -f docker-compose.backend-run.yml restart api
docker compose -f docker-compose.backend-run.yml ps
```

**注意点**：
1. **前后端可分机，但要改前端构建**：前端 3002/3006/3007 门户把后端地址 `host.docker.internal:4001`
   固化进了镜像。若后端放 B 机、前端也放 B 机，则无碍；若前后端分两台机，前端镜像必须在 A 机
   build 时用 `--build-arg API_ORIGIN=http://<后端机IP>:4001` 重打，否则门户连不上后端。
   3004/3005 走运行期代理，改 `.env.frontend` 的 API_ORIGIN 即可、无需重建。
2. **架构匹配**：A、B 同为 x86_64 Linux 则镜像通用；若 A 是 ARM（Mac），A 机 build 用
   `docker buildx build --platform linux/amd64`，save 出来的 tar 才能在 B(x86_64) 上跑。
3. **密钥一致性**：`.env.backend` 从 A 机原样带过去（JWT/KMS 等沿用仓库原值），
   保证 B 机新 seed 的数据与密钥自洽。不要改密钥，除非打算重灌数据。
4. 端口若与 B 机已有服务冲突，改 run 版文件里的 `15432/16380/19000/19001` 映射即可（4001 尽量保留，前端固化的是它）。
5. **compose 是手工副本，改了仓库版不要整份覆盖过去**：生产机部署目录（如 `/root/develop-back`）里的
   `docker-compose.backend-run.yml` 不会随发布自动更新，上面是生产机逐项改过的——仓库版把连库地址写成
   开发机的 postgres（`api` 的 `environment` 与一次性任务用的 `*task-env`），也没有生产上的 `ai-worker`
   服务；拿仓库版整份覆盖，接口就连不上库，发版脚本的 `up -d api ai-worker` 也会因为没有这个服务而失败。
   要用仓库版 `tools` profile 的 `score-template-backfill` 一次性任务（2026-12-16）补公共评分模板，不必拷
   compose：两个脚本都在接口镜像里（`scripts/` 随 `COPY apps/api/` 打进去，`tsx` 装着），进接口容器直接跑，
   库连接沿用接口容器的（2026-12-17 生产上就是这么做的）：

   ```bash
   # 补公共评分模板（幂等：按「名称 + 创建人为空」查重，只增不改不删，可重复执行）
   docker exec water-erp-be-api npx tsx scripts/backfill-score-templates.ts
   # 重灌水叮当的「系统操作指引」（--force：同名文件先删后传）
   read -rp '管理员账号: ' KB_SEED_USER; export KB_SEED_USER
   read -rsp '管理员口令（不回显）: ' KB_SEED_PASS; echo; export KB_SEED_PASS
   docker exec -e API_ORIGIN=http://127.0.0.1:4001/api -e KB_SEED_USER -e KB_SEED_PASS \
     water-erp-be-api npx tsx scripts/seed-assistant-kb.ts --force
   unset KB_SEED_USER KB_SEED_PASS
   ```

   ①第二条走 HTTP 调接口，地址取 `API_ORIGIN`（缺省 `localhost:4001`，在接口容器里正好是它自己）——显式传，
   不靠环境里有没有这个键。②第二条默认用种子管理员账号和种子口令，生产上登不上（2026-12-17 实录 401）：
   要带上生产上的管理员账号与口令；`read` 进来的变量要 `export`，`-e` 只写名字才带得进容器（口令不进
   shell 历史、不出现在命令行里）。它会顶掉该账号在工作台（:3005）的会话，挑没人在用的时候跑。
   ③`--force` 传完是「解析中」，要等分析进程和向量服务处理完才生效（脚本打印的分块数是 `?` 属正常）。
   模板数据本身在镜像内（`apps/api/prisma/seed-data/ScoreTemplate.json` 随 `COPY apps/api/` 打包），
   换新版镜像即可。

## 四、日常运维

```bash
cd /data/water-erp/backend
docker compose -f docker-compose.backend.yml restart api       # 重启 API
docker logs -f water-erp-be-api                                # 跟日志
docker compose -f docker-compose.backend.yml stop api          # 只停 API（数据服务继续跑）
docker exec water-erp-be-postgres psql -U water_erp -d water_erp -c 'select count(*) from "User"'
```

## 五、要点与注意

1. **连接串**：API 容器内 DATABASE_URL 直连 `postgres:5432`；MinIO 用
   `MINIO_ENDPOINT=192.168.3.114:19000`（presigned URL 要浏览器可达）。
2. **NODE_ENV=development**（默认）：CORS 全放行、Swagger 在 `/api/docs`。上生产改 production 前先在 .env.backend 配 `CORS_ORIGINS`。
3. **密钥与数据兼容**：JWT_SECRET/KMS_SECRET 沿用仓库 apps/api/.env 原值，保证 seed 加密数据可解；换密钥必须同步重灌数据。
4. **seed 会 TRUNCATE 重载**：脚本已自动判空跳过；手动重跑前确认这是你要的。
5. **构建需要 npm 可达**：走 npmmirror + `network: host`（绕该机构建容器 DNS 缺陷）+ store 缓存挂载；与前端套共用缓存层，重建很快。
6. 数据卷 `down -v` 会清空，慎用；普通 `down` 不删数据。
7. 金仓数据库未启用（Prisma provider 是 postgresql）；切换属独立专项，见仓库 scripts/db-migrate-kingbase.sh。
8. **UKey 验签**：镜像构建期删除了 packages/ukey 里引用缺失源文件（scca-*）的两行导出；
   api 主链路不受影响，需要真实 UKey 功能时补齐源文件重新 build。
9. **已知限制（本机实测）：容器内访问 `192.168.3.114:19000`（LAN IP 回环 hairpin）超时**，
   导致 UploadService 启动时 MinIO bucket 初始化报 `connect ETIMEDOUT`（仅记日志，不阻塞 API 启动与其余接口）。
   同网络内走服务名 `minio:9000` 正常（实测 200）。影响面=文件上传/下载功能；若需要修复：
   把 .env.backend 的 `MINIO_ENDPOINT=minio`、`MINIO_PORT=9000`（上传即通，但 presigned 下载链接
   主机名是 minio，需在访问端 hosts 加 `192.168.3.114 minio`），或后续给 api 容器改 host 网络方案。
10. **生产存储布局（2026-12-17 上线）**：生产机上接口容器的 `uploads/`（项目管理附件的本地主轨）和 MinIO 的数据
    都挂在数据盘 `/data/water-erp/`（`api-uploads/`、`minio/`，vdc 7 TB）；备份盘 `/data-bak`（vdb 1 TB）由
    `backend/backup-databak.sh` 每天 04:10 写一份（MinIO 镜像、管理方私钥目录、附件目录、编排与 env），日志在
    `/var/log/water-erp-backup.log`。每轮另写一份结果文件 `/var/lib/water-erp-backup/last-run`（目录 755、文件 644，不看 umask）；接口容器只读挂进去（编排里多一行 `/var/lib/water-erp-backup:/backup-status:ro`）、每 5 分钟读一次：备份失败、开始后超 6 小时没跑完、上一轮结束超过 26 小时（没按时跑），就给每个在用的管理员账号发一条站内待办，之后的备份成功自动办结（2026-12-18 的设计；接口镜像与门户包同一次发版带上——门户的通知类型表是构建时打进去的，只换接口的话显示成「其他通知」；生产上的步骤见手册 Task 8）。发版后跑一次 `backup-databak.sh --test-alert --stdout`（只写一份「失败」的结果、不跑备份）确认这条路是通的，再跑一轮真的备份，待办自动办结。附件与私钥两个目录每轮整份重拷（不删备份盘上已有的文件；上一轮拷了一半的这次补全）。`/data` 没挂上时 Docker 不启动（`docker.service` 的 `RequiresMountsFor=/data`），
    MinIO 不会对着系统盘上的空目录运行。设计与操作手册：
    `docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md`、
    `docs/superpowers/plans/2026-12-16-prod-data-disks-minio-migration.md`。几点提醒：
    - **生产机上的编排以生产机上的文件为准**（`/home/develop-back/docker-compose.backend-run.yml`）。要加新服务，
      只把那一段加进去，不拿仓库版整份覆盖（原因见「三」第 5 条）。仓库版里这两处数据盘挂载与生产上的逐字相同
      （2026-12-17 同步；这两行上面那两行说明的措辞当天晚上改过，生产上要不要跟着改见手册 Task 4 步骤 7）；用仓库版编排新建的环境要先建好 `/data/water-erp/minio`、`/data/water-erp/api-uploads`。
    - **回退 MinIO 的挂载分两种**（手册 Task 4 步骤 10、10b）：接口和分析进程没再起过时，编排里换回旧卷那一行、重建 MinIO 即可；起过以后（迁移后有过新上传）不能只换行——先停写入方和 MinIO，把数据盘上的内容原样搬回旧卷，两边一致了再切编排。旧数据卷 `water-erp-be-minio-data` 保留到 2026-12-24 以后；删它以前先把编排里旧卷那 5 行删掉（手册 Task 7）。
    - 停、起、重建容器都在编排目录下做——编排项目名是 `develop-back`，`docker-compose` 的 `stop`、`up` 都按
      「项目名 + 服务」找容器；`up` 会带出几行 `WARN … exists but was not created for project`，正常。
    - 停接口：带上 2026-12-18 那次改动（接口接停机信号）的镜像，`docker-compose stop api` 几秒内就返回，容器显示
      `Exited (0)`——正在处理的请求最多再等 8 秒，8 秒没关完是 `Exited (1)`。更早的镜像没有接信号，要等满 10 秒
      被强制终止、显示 `Exited (137)`，不是卡住。
    - 2026-12-17 起仓库根 `.dockerignore` 排除了 `apps/api/uploads`：那是运行时数据，此后构建的镜像不再带
      开发机的上传文件（此前每版镜像带着约 1 GB）。`backend/.dockerignore` 是 `setup_backend.sh` 第 1 步拷到
      仓库根用的副本，两份逐字相同（`scripts/release/release.selftest.sh` 守着）——改一处要两处一起改；
      它曾落后仓库根那份（缺 11-10 加的 `*.tar` 那一块），2026-12-17 补齐。
