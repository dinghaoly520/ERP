# 识别服务访问日志不记成功的健康探测 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 识别服务（`services/ocr`）的 uvicorn 访问日志不再打「`GET /health` 且 2xx」的行，其余访问行一行不少；版本升到 1.4.1 供出镜像。

**Architecture:** `main.py` 里给 `uvicorn.access` 这个 logger 挂一个 `logging.Filter`，模块导入时安装；判据只认 uvicorn 打访问行带的五元组。开发链 `start.sh` 与镜像 CMD 共用这一份代码，不加配置项、不改启动命令。

**Tech Stack:** Python 3.10、uvicorn 0.34.2（`uvicorn[standard]`，访问行按 `'%s - "%s %s HTTP/%s" %d'` 打）、`unittest`。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-11-ocr-access-log-health-probe-design.md`

## Global Constraints

- 只拦「方法 `GET`、路径 `/health`（原样，不带查询串）、状态码 2xx」；其余访问行照记，参数形状对不上的也照记。
- 过滤器挂在 **logger**（`uvicorn.access`）上，不挂在 handler 上；不加配置项。
- `main.py:49`（`app = FastAPI(… version="…")`）不挪，新代码放在它后面。
- 版本号只在 `main.py` 定义一处；`docker-compose.yml`、`docker-compose.ocr.yml`、`Dockerfile` 里写的 `water-erp-ocr:x.y.z` 标签与它一致（`test_dockerfile.py::ImageVersionTest` 守着）。
- 不动：健康检查间隔、接口侧探测频率、接口代码、`start.sh`、Dockerfile 的 `CMD`/`HEALTHCHECK`。
- 单测命令：`services/ocr` 下 `.venv/bin/python -m unittest discover`（发布链出包前跑的就是它）；新用例写进 `test_main.py`，不新建测试文件。
- 在隔离工作区 `.worktrees/ocr-health-log`、分支 `feat/ocr-health-log` 上做；只 `git add` 明确的文件路径；**不推送**，合回本地 main 前先问用户。

## Review Focus

规格隐含、最容易伤到使用方的五种输入——都由任务 1 的用例钉住：

1. uvicorn 升级后访问行的参数形状变了（过滤器要么失效、噪声回来，要么误丢别的行）→ 真 uvicorn 用例两头都会红。
2. `/health` 带查询串、或方法是 `HEAD` → 不是健康检查的那一下，照记。
3. 状态码读不出（不是整数）→ 照记。
4. `/health` 回 4xx（路由改名、404）→ 照记：健康检查失败必须看得见。
5. 一行访问日志都没捕获到时用例空过 → 用例里「识别请求」「别的 GET」必须各读到一行。

---

### Task 1: 过滤器与用例

**Files:**
- Modify: `water-erp/services/ocr/main.py`（紧跟第 49 行 `app = FastAPI(…)` 之后）
- Test: `water-erp/services/ocr/test_main.py`（新增 `AccessLogTest`，放在 `HealthConfigReportTest` 之后；顶部补 `import contextlib`、`import http.client`、`import socket`、`import uvicorn`，`from fastapi import FastAPI, HTTPException`、`from fastapi.responses import JSONResponse`）

**Interfaces:**
- Produces: `main._SkipSuccessfulHealthProbe(logging.Filter)`，`filter(self, record: logging.LogRecord) -> bool`（False = 不记）；导入 `main` 即挂在 `logging.getLogger("uvicorn.access").filters` 上。

- [x] **Step 1: 写失败的用例**（`test_main.py`，类 `AccessLogTest`，三条）

  - `test_import_installs_the_filter_on_the_access_logger`：`any(isinstance(f, main._SkipSuccessfulHealthProbe) for f in logging.getLogger("uvicorn.access").filters)` 为真。
  - `test_rule_only_drops_successful_get_health`：用 `logging.LogRecord(name="uvicorn.access", level=logging.INFO, msg='%s - "%s %s HTTP/%s" %d', args=…)` 逐种喂给 `main._SkipSuccessfulHealthProbe().filter`，期望值如下（五元组＝客户端、方法、路径、HTTP 版本、状态码）：

    | 说明 | args | 记不记 |
    |---|---|---|
    | 健康检查成功 | `("127.0.0.1:47534", "GET", "/health", "1.1", 200)` | 不记 |
    | 接口侧探测成功 | `("172.19.0.6:55486", "GET", "/health", "1.1", 200)` | 不记 |
    | 健康检查失败 500 / 503 | 同上形状，状态码 500、503 | 记 |
    | `/health` 回 404 | 同上形状，状态码 404 | 记 |
    | 识别请求 | `("172.19.0.5:50314", "POST", "/ocr", "1.1", 200)` | 记 |
    | 别的 GET 成功 | `("127.0.0.1:1", "GET", "/openapi.json", "1.1", 200)` | 记 |
    | `HEAD /health` | `("127.0.0.1:1", "HEAD", "/health", "1.1", 200)` | 记 |
    | `/health` 带查询串 | `("127.0.0.1:1", "GET", "/health?x=1", "1.1", 200)` | 记 |
    | 路径大小写不同 | `("127.0.0.1:1", "GET", "/Health", "1.1", 200)` | 记 |
    | 状态码不是整数 | `("127.0.0.1:1", "GET", "/health", "1.1", "200")` | 记 |
    | 参数不是五元组 | `("something else",)` | 记 |
    | 没有参数 | `()` | 记 |

  - `test_real_uvicorn_keeps_every_line_but_successful_health_probes`：起一个真的 uvicorn 伺服一个迷你 FastAPI 应用（`/health` 的状态码取自 `app.state.health_status`，`/ocr` 回 `{"ok": True}`），用 `http.client` 依次请求并断言访问日志缓冲：
    1. `GET /health` ×3 都 200 → 缓冲里含 `"GET /health HTTP/1.1"` 的行数为 0；
    2. `POST /ocr` 200 → 含 `"POST /ocr HTTP/1.1"` 的行恰 1 条、以 `200 OK` 结尾；
    3. `app.state.health_status = 503` 后 `GET /health` 503 → 含 `"GET /health HTTP/1.1"` 的行恰 1 条、以 `503 Service Unavailable` 结尾；
    4. `GET /openapi.json` 200 → 含 `"GET /openapi.json HTTP/1.1"` 的行恰 1 条、以 `200 OK` 结尾。

  辅助函数（模块级，写在类前面）：
  - `_strip_ansi(text) -> str`：去掉 `\x1b[…m` 着色码（终端里跑时 uvicorn 会着色）。
  - `_uvicorn_on_a_thread(app)`：`contextmanager`，产出 `(端口号, 访问日志缓冲 io.StringIO)`。做法：先记下 `asyncio.get_event_loop_policy()` 与 `uvicorn`、`uvicorn.error`、`uvicorn.access` 三个 logger 的（级别、处理器、propagate）；`socket.socket()` 绑 `("127.0.0.1", 0)`、`listen(8)`；在 `contextlib.redirect_stdout(缓冲)` 里构造 `uvicorn.Config(app, lifespan="off", loop="asyncio")`（访问 handler 按此时的 `sys.stdout` 建；`loop="asyncio"` 是为了不把全局事件循环策略切成 uvloop）；把 `uvicorn`、`uvicorn.error` 压到 WARNING（启动行不刷测试输出，`uvicorn.access` 保持 INFO）；`uvicorn.Server(config)` 放进守护线程 `run(sockets=[监听套接字])`，轮询 `server.started` 至多 10 秒，没起来抛 `RuntimeError`。退出时 `server.should_exit = True`、`join(10)`（线程还活着抛 `RuntimeError`）、关套接字、还原事件循环策略与三个 logger。

- [x] **Step 2: 跑一遍确认是红的**

Run: `cd water-erp/services/ocr && .venv/bin/python -m unittest test_main.AccessLogTest`
Expected: 3 条全 ERROR，报 `AttributeError: module 'main' has no attribute '_SkipSuccessfulHealthProbe'`。

- [x] **Step 3: 实现**（`main.py`，第 49 行之后）

`class _SkipSuccessfulHealthProbe(logging.Filter)`，`filter(self, record: logging.LogRecord) -> bool`：`record.args` 是长度 5 的元组时取 `(_, method, path, _, status)`，三者同时成立才返回 False——`method == "GET"`、`path == "/health"`、`isinstance(status, int) and 200 <= status < 300`；其余一律 True。类后面一行 `logging.getLogger("uvicorn.access").addFilter(_SkipSuccessfulHealthProbe())`。注释写清：来源（容器健康检查 15 秒一次、接口侧送识别前探一次）、只拦成功的原因、挂在 logger 上的原因。

- [x] **Step 4: 跑一遍确认是绿的**

Run: `cd water-erp/services/ocr && .venv/bin/python -m unittest test_main.AccessLogTest -v`
Expected: 3 条 OK。再跑全量 `python -m unittest discover`：472 + 3 = 475 条 OK。

- [x] **Step 5: 提交**

```bash
git add water-erp/services/ocr/main.py water-erp/services/ocr/test_main.py
git commit -m "fix(ocr): 访问日志不记成功的健康探测——GET /health 2xx 的行不打，其余照记"
```

---

### Task 2: 版本号 1.4.1 与四处对齐

**Files:**
- Modify: `water-erp/services/ocr/main.py:49`（`version="1.4.1"`）
- Modify: `water-erp/services/ocr/docker-compose.yml:23`（`image: water-erp-ocr:1.4.1`）
- Modify: `water-erp/services/ocr/docker-compose.ocr.yml:14,26`（注释里的构建命令、`${OCR_TAG:-1.4.1}`）
- Modify: `water-erp/services/ocr/Dockerfile:12-14`（三条手工命令里的标签）与其下补一段 v1.4.1 说明
- Modify: `water-erp/services/ocr/ARCHITECTURE.md`（第 3–4 行的日期与适用版本、头部加一条变更摘要、§12 表加一行）

**Interfaces:**
- Consumes: 任务 1 的改动（进镜像的文件变了，按 Dockerfile 头注释的规矩升版本号）。

- [x] **Step 1: 只改 `main.py` 的版本号，跑守卫确认是红的**

Run: `cd water-erp/services/ocr && .venv/bin/python -m unittest test_dockerfile.ImageVersionTest`
Expected: FAIL——三个文件里写着的标签还是 1.4.0。

- [x] **Step 2: 三处标签对齐，跑守卫确认是绿的**

Run: 同上。Expected: OK。

- [x] **Step 3: 文档**

Dockerfile 头注释补 `v1.4.1（2026-12-11）` 一段（访问日志不记成功的健康探测，失败的探测与识别请求照旧）；ARCHITECTURE.md 的「最后更新」改 2026-12-11、适用版本改 v1.4.1、头部加一条变更摘要，§12 故障排查表加一行「日志里找不到 `GET /health … 200 OK` → 正常（v1.4.1 起）→ 成功的健康探测不进访问日志，失败的照记；确认探测到没到看 `docker inspect -f '{{.State.Health.Status}}' water-erp-be-ocr` 与系统健康页」。

- [x] **Step 4: 全量单测**

Run: `cd water-erp/services/ocr && .venv/bin/python -m unittest discover`
Expected: 475 条 OK。

- [x] **Step 5: 提交**

```bash
git add water-erp/services/ocr/main.py water-erp/services/ocr/docker-compose.yml water-erp/services/ocr/docker-compose.ocr.yml water-erp/services/ocr/Dockerfile water-erp/services/ocr/ARCHITECTURE.md
git commit -m "chore(ocr): 版本 1.4.1，两份编排与 Dockerfile 的标签对齐，文档补访问日志口径"
```

---

### Task 3: 真容器对比与文档入库

**Files:**
- Modify: 本计划文末「执行记录」
- Create（入库）: 上面两份文档（设计稿与本计划）

- [x] **Step 1: 用工作区的源码构建一个临时镜像**（验证完删除，正式的 1.4.1 由用户出包）

Run: `docker build -t water-erp-ocr:verify-1.4.1 water-erp/services/ocr`（工作区里的目录，先 `unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY`）
Expected: 构建成功。

- [x] **Step 2: 新旧两个容器打同样的请求，比对日志**

现成的 `water-erp-ocr:1.4.0` 与 `water-erp-ocr:verify-1.4.1` 各起一个（`-p 127.0.0.1:18141:8100`、`-p 127.0.0.1:18142:8100`），等 `/health` 出 `num_workers`；对两个容器各打：`GET /health` ×5、`POST /ocr`（一页带文字层的 PDF）、`GET /nope`（404）。
Expected: 1.4.0 的日志里 `"GET /health HTTP/1.1" 200 OK` 5 行；新镜像里 0 行，而 `POST /ocr` 的 200 与 `GET /nope` 的 404 两边都有。

- [x] **Step 3: 清理**

删两个容器与 `water-erp-ocr:verify-1.4.1`；`docker images | grep ocr` 只剩 1.3.0、1.4.0。

- [x] **Step 4: 记录与入库**

结果写进本计划「执行记录」；设计稿与本计划一并提交（文档提交排最后）。

```bash
git add water-erp/docs/superpowers/specs/2026-12-11-ocr-access-log-health-probe-design.md water-erp/docs/superpowers/plans/2026-12-11-ocr-access-log-health-probe.md
git commit -m "docs(ocr): 访问日志不记成功的健康探测——设计稿与实施计划"
```

---

## 执行记录（2026-12-11，Native 执行）

| 任务 | 提交 | 结果 |
|---|---|---|
| 1 过滤器与用例 | `d3d1f28ef` | 三条新用例先红（真 uvicorn 那条红的时候打出了生产原样的三行）后绿；全量 472 → 475 条 OK |
| 2 版本号与对齐 | `bddc05a82` | 只改版本号时 `test_dockerfile.ImageVersionTest` 三个文件都红，对齐后绿；版本号那一行还在 `main.py:49`；全量 475 条 OK |
| 3 真容器对比 | 无代码改动 | 见下表；验完容器与临时镜像已删，本机只剩 1.3.0、1.4.0 |

**任务 3 实测**：拿本工作区的源码（即提交 `bddc05a82`）构建临时镜像 `water-erp-ocr:verify-1.4.1`，与现成的 `water-erp-ocr:1.4.0` 各起一个容器，打同样的请求。

| 请求 | 1.4.0 | 1.4.1 |
|---|---|---|
| `GET /health` ×7（含就绪探测与状态打印各一次） | 7 行 `GET /health HTTP/1.1" 200 OK` | 0 行 |
| `POST /ocr`（一页带文字层的 PDF） | 200，有访问行 | 200，有访问行；应答与 1.4.0 逐字节相同 |
| `GET /nope` | 404，有访问行 | 404，有访问行 |
| 镜像自带健康检查跑 3 轮（来源 `127.0.0.1`，与生产那条同形） | healthy；3 行 `127.0.0.1:… - "GET /health HTTP/1.1" 200 OK` | healthy（退出码 0 0 0）；0 行 |

**与计划的出入**：

- 任务 1 的 RED：实际是 1 条 ERROR + 2 条 FAIL（计划写的是 3 条 ERROR）。红的原因都是「功能还没有」：规则表那条报 `AttributeError`，另两条是过滤器没装、真 uvicorn 把三行成功探测原样打了出来。
- 真 uvicorn 用例的 `Config` 多带了 `ws="none"`（计划只写了 `loop="asyncio"`、`lifespan="off"`）：uvicorn 起服时会导入自带的 websocket 协议模块，那个模块还在用已弃用的 `websockets.legacy`，一导入就打弃用提示。本用例不起 websocket；访问行是在 HTTP 协议层打的，与此无关。
- 文档入库挪到终审之后，这一段才带得上评审结论。

**终审**（独立评审者，全新上下文、只读、不派子代理；范围 `3e55f6ca3..bddc05a82` 加两份文档与台账）：结论「能合入」——Critical 0、Important 0、Minor 4（第 1 条「规格与用例对不上」按下文的裁定改了规格那一句，其余 3 条没修），另有 2 条可选的润色建议。

- 它自己跑的：全量单测 3 次（475 条 OK）；`AccessLogTest` 同进程连跑 20 次、独立进程 12 次、伪终端下 6 次、8 个占满 CPU 的进程压着 8 次，全绿；用例前后的全局状态（三个 uvicorn logger 的处理器/级别/propagate、事件循环策略、线程、文件描述符、`sys.stdout`）一致；辅助函数的三条失败路径（起服线程抛异常、用例体断言失败、停服挂住）都还原干净；11 种写坏的过滤器逐个看哪条用例变红（10 种被抓住，见下面没修的第 1 条）；按镜像 CMD 的同一条命令行在进程外起服务（`--workers 1`、`--workers 2`、`--reload`），成功的 `/health` 一行都没有、别的行都在。没跑 docker，任务 3 的容器对比只核对了数字自洽。
- 核过的口径：过滤器在 logger 上，uvicorn 一构造 `Config` 就用 `dictConfig` 重装 handler，而 `dictConfig` 从不删 logger 上已有的过滤器——先装后配（用例的次序）、先配后导（生产的次序）都成立；真实调用方发的都是字面的 `GET /health`（容器健康检查、接口侧三处探测 `ocr.service.ts:293`、`:380`、`:398`、发布脚本、打包机冒烟）；仓库里没有任何脚本或文档拿 `GET /health … 200 OK` 当信号；版本与标签对齐有守卫，`ocr_service_version` 对工作区文件取出的是 `1.4.1`。

**与规格的一处出入**（终审指出）：规格第 3 条把真 uvicorn 用例的第四个请求写成 `GET /nope` 404，计划与用例用的是 `GET /openapi.json` 200。裁定按用例走、规格那一句改成一致——后者能拦住「不判路径」「丢掉所有 2xx」这两种写坏的过滤器，前者拦不住；404 与 `POST /ocr` 在过滤器里是同一个判断，由规则表与任务 3 的容器对比覆盖。代价：若错，404 的真实链路只有规则表的合成记录与容器对比撑着，没有过真 uvicorn 的用例。

**没修的（Minor，留给用户定）**：

1. 规则表没有 3xx 的边界行。把上界放宽成 `< 400` 的变异体三条用例全绿、抓不住（执行时复现过）。补一行 `("127.0.0.1:1", "GET", "/health", "1.1", 307) → 记`（可再加 304）即可。
2. `ARCHITECTURE.md:4`「`main.py` 从 833 行长到 1061 行」被这次改动推旧了：基点正是 1061 行，加了 23 行后是 1084 行。同一段里的 `main.py:49` 是准的，文首也声明了行号会漂。
3. 起服线程自己退出时，辅助函数的报错仍是「uvicorn 10 秒内没起来（线程还活着＝False）」——措辞不对（应是「线程已退出，看上面的堆栈」），状态还原与线程清理没问题。

**评审者没有评判的 14 条**（逐条裁定，都维持现状）：

| 条目 | 裁定 |
|---|---|
| 生产编排与健康检查本身（不在仓库） | 本次不改它——规格的非目标 |
| 仓库外有没有人或采集器把这些行当心跳看 | 仓库里没有这样的消费方；换上 1.4.1 后要确认探测到没到，看 `docker inspect` 的健康状态与系统健康页 |
| 仓库外的两个脚本（生产 `ocr.sh`、回退）没看没跑 | 执行者读过生产 `ocr.sh`：标签取自 `docker load` 的输出并写进编排，等 `/health` 出 `num_workers`；换镜像由用户来做 |
| 任务 3 的容器对比没复跑 | 执行者跑过并记了数字，评审者用同一条命令行在进程外补验 |
| gunicorn 加 `UvicornWorker` 的起法 | 本服务不用（依赖清单里没有 gunicorn） |
| 存量的过时陈述（`ARCHITECTURE.md` 里「现网 1.3.0」、两份编排头注释的 `/root/ocr`、当例子的 1.4.0、发布操作单快照） | 不是这次改动造成的，没动；`/root/ocr` → `/home/OCR` 的对齐此前就在待用户点头的清单里 |
| 接口侧探测的频率与缓存、健康检查间隔 | 规格列为非目标 |
| 服务挂死时探测超时不产生访问行 | uvicorn 既有行为，改动前后一样；挂死由容器约 5 分钟后转 unhealthy（20 次 × 15 秒）与接口侧的探测告警暴露 |
| 畸形请求回 400 不写访问行 | uvicorn 既有行为 |
| `--workers N`、`--reload` 该不该用于本服务 | 本服务是单进程串行；评审者实测这两种起法下过滤器照样生效 |
| `test_dockerfile.py` 既有的十几条 ResourceWarning | 与本次无关（基线同数） |
| 1xx 状态码边界 | ASGI 的 `http.response.start` 不带 1xx 终态，到不了 |
| 用户记忆文件里关于 1.4.0 的条目 | 不在仓库内，由执行者收尾时更新 |
| 计划 Task 3 Step 4 未勾选、两份文档未入库 | 按裁定等终审，现已做完 |

**没采纳的可选建议**：`main.py` 类注释补半句「访问行里的路径带查询串，所以带查询串的探测不拦」；启动时打一行「成功的健康探测不记访问日志」（`ARCHITECTURE.md` §12 已有说明，不再加）。
