# 生产数据盘迁移（MinIO 与附件本地目录迁到 vdc/vdb）操作手册

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把生产的 MinIO 数据和接口容器的附件本地目录迁到数据盘 `/data`（vdc 7 TB），用备份盘 `/data-bak`（vdb 1 TB）每天留一份备份。

**Architecture:** 生产上由用户以 root 手工执行（Task 2、3、4、5、7），每一步后面带核对，不是预期结果就停下贴输出；仓库侧由执行者做（Task 1、6）。Task 1 与 Task 2–4 可以并行，Task 5 依赖 Task 1，Task 6 要等 Task 4 验证通过。先后顺序：接口容器的 `uploads/` 挂数据盘（Task 3 步骤 7）在发版之前做——发版会删掉接口容器，上次发版以来新写的附件得趁旧容器还在拷到数据盘；做完它，以后每次发版都不丢附件。MinIO 那一半（Task 4）在发版之后做，只迁 MinIO。

**Tech Stack:** 麒麟 x86_64、docker-compose v2.24.7（命令仍写 `docker-compose -f …`；`stop`、`up` 按编排项目名找容器，`up` 点名服务并带 `--no-deps`，见 Task 4）、GNU parted / mkfs.xfs / findmnt、systemd drop-in、MinIO 自带的 `mc`、bash 自测脚本。

**Spec:** `docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md`

## Global Constraints

- 磁盘对应关系不可写错：**vdc（7 TB）挂 `/data`，vdb（1 TB）挂 `/data-bak`**。
- 分区（Task 3 步骤 2）和格式化（Task 3 步骤 3）各只许执行一次，重复执行会清空盘。
- 生产编排只在服务器上用手册里的两段命令改（Task 3 步骤 7 加接口容器的 `uploads/` 挂载，Task 4 步骤 7 换 MinIO 的数据目录），不拿任何拷贝整份覆盖。
- 旧数据卷 `water-erp-be-minio-data` 至少保留 7 天（Task 7 才删）；删它之前先把编排里旧卷那 5 行删掉（两行说明、注释掉的旧卷那一行、卷声明两行）——先改编排、后删卷（Task 7 步骤 1）。
- 备份只增不删；`/data-bak` 权限 700；数据盘或备份盘没挂上就不备份。
- 自测不得连真的 docker：跑用例之前先核对 PATH 上排第一的 `docker` 是假的。
- 仓库侧：只 `git add` 本任务列出的文件；`CLAUDE.md` 用 Bash 改（Edit/Write 会被守卫拦）；提交后不主动 push。
- 停机窗口要选在没有开评标进行、没有 AI 分析在跑的时候。
- **接口容器的 `uploads/` 挂数据盘（Task 3 步骤 7）要先于发版**：发版脚本（`backend.sh`）会删掉接口容器，上次发版以来新写的附件只有旧容器还在时拷得出来。这一步已于 2026-12-17 在生产做完（见执行记录），之后发版与 Task 4 谁先谁后都行，附件不丢；Task 4 的停机窗口里不发版、不重启。
- **用户执行的命令（Task 2–5、7），每一行的显示宽度不超过 80 列**（汉字算 2）。用户是从对话窗口里复制命令的，窗口 100 列宽，超出的行会被折断、带着换行贴进终端（12-16 实录：一行在正好第 100 列处断开，`ls -l /usr/local/bin/docker` 变成了 `ls -l` 和下一条命令）。长命令用 `\` 续行、变量或多行文本（heredoc）拆开。
- **分块粘贴的命令，每一块都自己带上路径和变量**（`cd`、`F=`、`V=`、`U=` 写在块里），不靠上一块留下的变量，也不写「全程在同一个终端里做」。会写盘、会删的步骤包成会自己停的整段，动手之前先核对路径指的地方对不对。12-17 实录：Task 4 步骤 6 原写法的 `cp -a "$V/."` 在 `V` 为空时成了 `cp -a /.`，开发机冒烟时拷了 105 GB 系统盘才发现。
- **状态要自己核，不只看退出码**：`docker-compose stop` 找不到容器时退出码仍是 0（编排项目名对不上就是这样），所以停完要看 `docker ps` 或 `docker inspect` 的状态；会写盘的整段把这种核对写进段里。
- **开工前先对版**：手册改过以后，用户手里可能还留着旧的命令（别的会话转给他的、终端历史里的）。每个由用户执行的任务，开工前先提醒一句「只照本会话现在给的块做，不用别处的旧命令」；他贴回的第一段输出，先看命令是不是当前版本的。12-17 实录：Task 4 一开始照的是 12-16 的旧版，再往下一行就要删掉生产自写的全部附件（见执行记录）。

## Review Focus

1. 数据盘或备份盘没挂上时脚本照常跑，拿空目录当备份 → Task 1 用例 1、2 钉住。
2. `.env.backend` 里凭据带引号、带回车、同名键出现两次，取错值 → Task 1 用例 3 钉住（样本 env 三种情况都带）。
3. 定时任务和手工运行撞在一起，两轮镜像互相覆盖 → Task 1 用例 8 钉住。
4. `mc mirror` 中途失败（备份盘写满、MinIO 没起），脚本仍报成功 → Task 1 用例 6、19 钉住。用例 19 是让自测的假 docker 真执行容器里那段脚本、mc 失败（2026-12-17 末尾评审后补；在那以前只钉住了「docker run 自己失败」那一半，把 `exit $rc` 改成 `exit 0` 自测照样绿）。
5. 取基线之后还有上传进来，迁移后数字对不上 → Task 4 步骤 2 先停写入方、步骤 3 才取基线，顺序写死在手册里；步骤 6 的整段在动手前再核三个容器都不在运行。数据目录的文件数挪到 MinIO 停下以后数（步骤 4）——它运行时会往 `.minio.sys` 里写工作文件，冒烟实测停之前 131、停之后 132，生产 12-17 实测停之前 1515、停之后 1522。
6. 发版先于挂载：发版把接口容器连同上次发版以来新写的附件一起删掉；或者挂载这一步把生产自己写的文件当成镜像自带的删了；或者做到一半断线，接口停在半路 → Global Constraints 规定步骤 7 做完以前不发版；Task 3 步骤 7 加法不相等不删、剔除后数不对不往下走，停接口之后、改编排之前出错（含断线、Ctrl-C）退出时把旧容器拉回来。整段抽出来用假的 docker 试过（情形、信号与变异核对见执行记录）。
7. 用户中途断线、换了终端，后一块命令拿到空的变量去写盘 → Global Constraints 规定每块自带路径和变量；Task 4 步骤 6 是会自己停的整段（假 docker 试 14 项，变异 8 条全部抓到）。
8. 生产容器的编排项目名和编排文件所在目录对不上：`stop` 什么都不停、`up` 撞名 → Task 4 步骤 2 开头先把五个容器的项目名列出来核；步骤 9 用 `docker start`，不看编排也不看项目名（官方 v2.24.7 上用一次性容器实测）。
9. 镜像排除那一行写宽了（把 `apps/api/src` 下上传模块的源码或别的模块的 `uploads` 也排除，接口镜像构建时缺文件），或者抄着这份规则的两处没跟着改（`setup_backend.sh` 拿旧副本盖掉仓库根那份；发布脚本里跟着改的那一行是「几处规则一致」的保险——仓库根 `.gitignore` 已经排除了附件目录，出包预检本来不会把没提交的附件算进去）→ Task 6 步骤 5 的对照构建、步骤 6 的九条判断、步骤 6b 的「两份逐字相同」钉住。
10. 迁移以后有过新上传再回退、删旧数据卷、核对与还原备份——这三处的命令块原先没试过，或者有陷阱（末尾评审指出）→ Task 4 步骤 10b 用假的 docker 试 35 项，开发机上对着真的 MinIO 两个方向各走一遍（20 项）；Task 5 步骤 5、6 用同一个镜像对着真的 MinIO 试（9 种、6 种情形），附件与私钥那一块 18 项；Task 7 步骤 1 的三块 45 项。这几处合起来变异 54 条抓到 53 条，另 1 条等价。情形与数字见执行记录「末尾评审与修复」。

---

## 文件结构

| 文件 | 动作 | 职责 |
|---|---|---|
| `backend/backup-databak.sh` | 新建 | 生产每日备份脚本（Task 1），拷到生产 `/home/develop-back/` |
| `backend/backup-databak.selftest.sh` | 新建 | 上面那个脚本的自测，只用临时目录和假的 docker（Task 1） |
| `backend/docker-compose.backend-run.yml` | 修改 | 同步生产的两处挂载（Task 6） |
| `.dockerignore` | 修改 | 排除 `apps/api/uploads`，镜像不再带开发机的上传文件（Task 6） |
| `scripts/release/_lib.sh`、`scripts/release/release.selftest.sh` | 修改 | 发布脚本里抄着的排除规则跟着改；自测加判断（Task 6 步骤 6、6b） |
| `backend/.dockerignore` | 修改 | `setup_backend.sh` 拷到仓库根用的副本，与仓库根那份逐字相同（Task 6 步骤 6b） |
| `backend/README.md`、`docs/db-backup.md`、`CLAUDE.md` | 修改 | 记一笔生产存储布局和备份做法（Task 6） |
| `~/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml` | 修改（仓库外） | 生产编排的桌面拷贝，Task 4 完成后同步（Task 6） |

---

### Task 1: 备份脚本与自测（仓库）

**Files:**
- Create: `backend/backup-databak.sh`
- Test: `backend/backup-databak.selftest.sh`

**Interfaces:**
- Consumes: 无。
- Produces: 命令 `backup-databak.sh [--dry-run] [--stdout] [--test-alert]`。退出码 0 成功、1 失败。环境变量可覆盖全部路径（自测与定时任务的环境靠这个）：`DATA_DIR`（缺省 `/data`）、`BAK_DIR`（`/data-bak`）、`APP_HOME`（`/home/develop-back`）、`MINIO_IMAGE`（`minio/minio:latest`）、`MINIO_URL`（`http://127.0.0.1:9000`）、`LOG_FILE`（`/var/log/water-erp-backup.log`）、`LOCK_FILE`（`/var/lock/water-erp-backup.lock`）、`STATUS_DIR`（`/var/lib/water-erp-backup`，结果文件 `last-run` 所在的目录）、`DOCKER_BIN_DIR`（`/usr/local/bin`，PATH 里没有就补到最前——定时任务的 PATH 里没有 docker）。Task 5 安装它。

- [ ] **Step 1: 写自测 `backend/backup-databak.selftest.sh`**

写法照 `scripts/release/release.selftest.sh`：`set -uo pipefail`、`mktemp -d`、`pass`/`fail`/`check`/`check_rc` 四个小函数、最后一行 `自测通过：N 项，失败 0 项`。假的 `docker` 和 `mountpoint` 放进临时目录并排到 PATH 最前：

```bash
# 假 docker：记下每次调用的参数和拿到的两个凭据；带 -v 的那次把假桶目录拷进挂载目录，冒充 mc mirror
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
printf 'AK=%s\nSK=%s\n' "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >> "$FAKE_DOCKER_ENV"
[ "${FAKE_DOCKER_RC:-0}" != 0 ] && exit "$FAKE_DOCKER_RC"
# 循环找 -v 的下一个参数，取冒号前的宿主机目录 bak，然后 cp -a "$FAKE_MINIO_ROOT/." "$bak/"

# 假 mountpoint：FAKE_MOUNTED 里用空格列出的目录算已挂载
case " $FAKE_MOUNTED " in *" $2 "*) exit 0 ;; esac
exit 1
```

每个用例一套独立目录 `<临时>/c<N>/{data,bak,app,log,lock}`，`FAKE_DOCKER_LOG` 与 `FAKE_DOCKER_ENV` 也每个用例各一份。假 docker 还有一条：参数里出现 `--remove` 就以 9 退出（备份不许删文件，Step 5 的变异核对靠它）。样本数据：`app/.env.backend` 内容是

```
MINIO_ACCESS_KEY="ak-1"\r\n
MINIO_SECRET_KEY=sk-first\n
MINIO_SECRET_KEY=sk-last\r\n
```

（三行依次带双引号、带回车、同名键取后者）；`app/docker-compose.backend-run.yml`（任意内容）；`app/data/api-data/admin-keystore/k1.pem`；`data/water-erp/api-uploads/project-management/a.pdf`；假桶目录 `water-erp/x/a.txt` 与 `water-erp/y/b.bin`。运行脚本一律 `env PATH="$T/bin:$PATH" FAKE_…=… DATA_DIR=… BAK_DIR=… APP_HOME=… LOG_FILE=… LOCK_FILE=… bash "$SCRIPT" --stdout`。

用例与断言（`check` 的期望值就是下表）：

| # | 用例 | 做法 | 断言 |
|---|---|---|---|
| 0 | PATH 上第一个 docker 是假的 | `command -v docker` | 等于 `$T/bin/docker`；不等则直接终止自测 |
| 1 | 数据盘没挂上 | `FAKE_MOUNTED="$BAK"` | 退出码 1；输出含 `备份失败｜数据盘 $DATA 没挂上`；`$FAKE_DOCKER_LOG` 不存在；`$BAK/water-erp` 不存在 |
| 2 | 备份盘没挂上 | `FAKE_MOUNTED="$DATA"` | 退出码 1；输出含 `备份失败｜备份盘 $BAK 没挂上`；没有 docker 调用 |
| 3 | 正常备份 | `FAKE_MOUNTED="$DATA $BAK"` | 退出码 0；docker 恰好调用 1 次；那行参数含 `--network host`、`-e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY`，不含 `sk-last`；`$FAKE_DOCKER_ENV` 两行是 `AK=ak-1`、`SK=sk-last`；`bak/water-erp/minio` 下 2 个文件；`bak/water-erp/api-data/admin-keystore/k1.pem` 在；`bak/water-erp/api-uploads/project-management/a.pdf` 在；`bak/water-erp/config` 下 2 个文件（`.env.backend`、`docker-compose.backend-run.yml`）；最后一行以 `备份完成｜MinIO 对象 2｜附件文件 1｜` 开头 |
| 4 | 只增不删 | 用例 3 的目录上：删 `api-uploads/project-management/a.pdf`，新写 `b.pdf`，把假桶里 `y/b.bin` 删掉，再跑一次 | 退出码 0；备份里 `a.pdf` 仍在；`b.pdf` 在；`bak/water-erp/minio/water-erp/y/b.bin` 仍在；最后一行以 `备份完成｜MinIO 对象 2｜附件文件 2｜` 开头 |
| 5 | 读不到凭据 | `app/.env.backend` 里没有 `MINIO_SECRET_KEY` | 退出码 1；输出含 `备份失败｜读不到 MinIO 的账号或口令`；没有 docker 调用 |
| 6 | 镜像失败 | `FAKE_DOCKER_RC=1` | 退出码 1；输出含 `备份失败｜MinIO 镜像出错` |
| 7 | 干跑 | 参数加 `--dry-run` | 退出码 0；输出含 `[干跑] docker run`；没有 docker 调用；`$BAK/water-erp` 不存在 |
| 8 | 上一轮没结束 | 自测里先 `exec 9>"$LOCK"; flock -n 9` 占住锁，再跑脚本 | 退出码 1；输出含 `备份失败｜上一轮备份还没结束` |

用例 8 跑完 `flock -u 9`。

- [ ] **Step 2: 跑自测，确认是红的**

Run: `bash backend/backup-databak.selftest.sh`
Expected: 用例 0 之后的用例里，「文件不在」「没有调用」这类反向断言天然成立，其余全部失败；最后一行 `自测通过：… 项，失败 N 项`，失败不是 0（脚本还不存在）。当时的数字在执行记录「Task 1 已完成」里。

- [ ] **Step 3: 实现 `backend/backup-databak.sh`**

接口见上。函数与职责：

- `log <消息>`：打一行 `[YYYY-MM-DD HH:MM:SS] 消息`。没给 `--stdout` 时先 `exec >>"$LOG_FILE" 2>&1`，所以除开头两行外都进日志文件。
- `die <原因>`：`log "备份失败｜<原因>"` 后 `exit 1`。
- `get_env <键> <env 文件>`：`sed -n "s/^<键>=//p" | tail -n1 | tr -d '\r'`，再去掉首尾成对的单双引号。已在开发机验过三种样本。
- `ensure_mounted <挂载点> <叫法>`：`mountpoint -q` 不成立就 `die "<叫法> 没挂上"`。
- `backup_minio`：导出 `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` 后执行下面这一条（凭据按变量名传给容器，不出现在命令行里）：

```bash
docker run --rm --network host -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY \
  -v "$BAK_DIR/water-erp/minio:/backup" --entrypoint sh "$MINIO_IMAGE" -c '
    mc alias set src "'"$MINIO_URL"'" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null &&
    mc mirror --overwrite src /backup >/dev/null; rc=$?; mc alias rm src >/dev/null; exit $rc'
```

  不带 `--remove`。成功后输出 `bak/water-erp/minio` 下的文件数。
- `copy_tree <叫法> <源> <目标> [必须]`：`mkdir -p` 目标后每轮整份 `cp -a "<源>/." "<目标>/"`（不删目标里已有的文件；上一轮拷了一半的文件这一轮补全）。带「必须」的（私钥目录）源不存在就停：`备份失败｜私钥目录不存在（路径）`；不带的（附件目录）源不存在就记一句跳过，末行带「｜没备份：附件目录」。
- `main`：解析参数；`exec 9>"$LOCK_FILE"` 后 `flock -n 9 || die "上一轮备份还没结束"`；依次 `ensure_mounted` 数据盘、备份盘；读凭据（任一为空就 `die "读不到 MinIO 的账号或口令"`）；`backup_minio`（失败 `die "MinIO 镜像出错"`）；`copy_tree` 私钥目录（`$APP_HOME/data/api-data`）、附件目录（`$DATA_DIR/water-erp/api-uploads`）；`cp -p` 编排与 `.env.backend` 到 `$BAK_DIR/water-erp/config/`；末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒`（`S` 取 `$SECONDS`）。`--dry-run` 时每个动作改成 `log "[干跑] <本来要执行的命令>"`。

- [ ] **Step 4: 跑自测，确认是绿的**

Run: `bash backend/backup-databak.selftest.sh`
Expected: 用例全过，最后一行 `自测通过：… 项，失败 0 项`（用例清单以仓库里的自测为准，数字随用例增减；当时的数字在执行记录里）。

- [ ] **Step 5: 变异核对（改坏一处，自测要变红；每条改完改回去）**

Run: `bash backend/backup-databak.selftest.sh`
Expected:
- 给 `mc mirror` 加上 `--remove`：用例 3、4 变红（假 docker 见到 `--remove` 就以 9 退出）。
- 把 `ensure_mounted` 里数据盘那一次调用删掉：用例 1 变红。
- 把 `-e MINIO_SECRET_KEY` 换成 `-e MINIO_SECRET_KEY="$MINIO_SECRET_KEY"`：用例 3 变红（口令出现在命令行里）。
- 把 `flock -n 9 ||` 去掉：用例 8 变红。
- 把容器里的 `exit $rc` 改成 `exit 0`、把 `rc=$?` 改成 `rc=0`、把 `$MINIO_SECRET_KEY` 写成别的变量名：用例 19（或 3）变红（2026-12-17 末尾评审后补；在那以前自测不执行容器里那段脚本，这三条改坏都还是绿的）。

- [ ] **Step 6: 提交**

```bash
git add backend/backup-databak.sh backend/backup-databak.selftest.sh
git commit -m "feat(backend): 生产备份盘每日备份脚本与自测"
```

---

### Task 2: 生产预检（只读，用户执行）

**Files:** 无。所有命令在 `/home/develop-back` 以 root 执行。

- [ ] **Step 1: 逐段执行并贴回输出**

```bash
cd /home/develop-back
echo "--- 两块盘 ---"
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT /dev/vdb /dev/vdc
blkid /dev/vdb /dev/vdc
echo "--- 挂载点与 fstab ---"
ls -ld /data /data-bak; grep -n '/data' /etc/fstab
echo "--- Docker ---"
systemctl list-unit-files 'docker*' --no-legend
systemctl is-active docker; docker-compose --version; echo "$SHELL"
echo "--- 备份脚本要用的三个命令 ---"
command -v flock mountpoint docker
echo "--- 旧数据卷 ---"
docker volume inspect water-erp-be-minio-data --format '{{.Mountpoint}}'
echo "--- 编排里要改的两行各出现几次（都应是 1）---"
F=docker-compose.backend-run.yml
grep -c -E '^\s*- water-erp-be-minio-data:/data$' "$F"
grep -c -E '^\s*- \./data/api-data:/app/apps/api/\.data$' "$F"
grep -c 'water-erp/api-uploads' "$F"
docker ps --format '{{.Names}}\t{{.Status}}' | wc -l
```

Expected:
- vdb 是 1000G、vdc 是 7T，TYPE 都是 `disk`，FSTYPE 和 MOUNTPOINT 为空；`blkid` 无输出。
- `ls -ld` 报「没有那个文件或目录」；`grep` 无输出。
- 有 `docker.service enabled`；`is-active` 是 `active`；docker-compose 是 2.x（12-16 实测 v2.24.7）；shell 是 `/bin/bash`。
- `command -v` 找得到 `flock`、`mountpoint`（都在 `/usr/bin`）和 `docker`（12-16 实测在 `/usr/local/bin`，不在定时任务默认的 PATH 里；不往定时那一行里写 PATH，脚本自己把它补到最前，见 Task 5 步骤 4）。缺哪个就停。
- 挂载点是 `/var/lib/docker/volumes/water-erp-be-minio-data/_data`。
- 三个数字依次是 1、1、0；容器数 8。

任何一个不符就停在这里，把输出贴回来。第三个数字是 1 的话，说明之前那一轮 `uploads/` 挂卷已经做过，也要先说。

**12-16 首跑之后补的四条（都只读；已执行，结果见执行记录）：**

```bash
cd /home/develop-back
echo "--- compose 认不认得现有的容器 ---"
docker-compose -f docker-compose.backend-run.yml ps
echo "--- docker 是哪一个、登录 shell 的 PATH、现有的定时任务 ---"
type -a docker; ls -l /usr/local/bin/docker; echo "$PATH"
crontab -l
```

Expected: `ps` 列表里有 `water-erp-be-minio`、`water-erp-be-api`、`water-erp-be-ai-worker`、`water-erp-be-redis`、`water-erp-be-postgres`（列表是空的就停：说明在这个目录下解析出的项目名与现有那套容器对不上，Task 4 的 `up` 会另起一套容器，不会替换现有的）；`type -a docker` 第一行是 `/usr/local/bin/docker`；`crontab -l` 原样贴回来（加定时那一行之前要先知道已有什么）。

---

### Task 3: 分区、格式化、挂载、Docker 依赖（用户执行，不影响服务；步骤 7 例外，它会停一下接口）

**Files:** 生产机 `/etc/fstab`、`/etc/systemd/system/docker.service.d/10-require-data-mount.conf`、目录 `/data/water-erp/{minio,api-uploads}`、`/data-bak/water-erp`。

- [ ] **Step 1: 最后确认是空盘、命令齐全**

```bash
blkid /dev/vdc /dev/vdb
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT /dev/vdb /dev/vdc
command -v parted partprobe mkfs.xfs blkid findmnt mountpoint
```

Expected: `blkid` 无输出；两块盘 FSTYPE 为空（有输出就停）；最后一行是六个路径，缺哪个就停。

- [ ] **Step 2: 分区（每条只执行一次）**

```bash
parted -s /dev/vdc mklabel gpt mkpart primary 1MiB 100%
parted -s /dev/vdb mklabel gpt mkpart primary 1MiB 100%
partprobe /dev/vdb /dev/vdc; udevadm settle
lsblk -o NAME,SIZE,TYPE /dev/vdb /dev/vdc
```

Expected: vdb 下多出 `vdb1`（1000G，part），vdc 下多出 `vdc1`（7T，part）。

- [ ] **Step 3: 格式化（每条只执行一次）并取 UUID**

```bash
mkfs.xfs /dev/vdc1 && mkfs.xfs /dev/vdb1
U_C=$(blkid -s UUID -o value /dev/vdc1); echo "vdc1=$U_C"
U_B=$(blkid -s UUID -o value /dev/vdb1); echo "vdb1=$U_B"
```

Expected: 两次 `mkfs.xfs` 都正常结束；两串 UUID 非空且不同。有空的就停，**不要做下一步**。

- [ ] **Step 4: 写 fstab 并挂载**

整段一起粘贴，包在 `( … )` 里并带 `set -e`：任何一条不对就停在那里，后面的不再执行——UUID 取不到、或者 fstab 里已经有这两块盘的挂载行（重跑了）就不去写 fstab，fstab 有错就不去挂载。UUID 在这一段里重新取，不依赖上一步的变量。fstab 的备份只在没有的时候才建，留着改动前的那份。

挂载点的目录要先建：`mount` 不会自己建目录，目录不存在时报 `mount point does not exist`。已经挂上了就不再挂：对着同一个目录再 `mount` 一次会叠一层。

```bash
(
set -e
U_C=$(blkid -s UUID -o value /dev/vdc1)
U_B=$(blkid -s UUID -o value /dev/vdb1)
[[ -n "$U_C" && -n "$U_B" && "$U_C" != "$U_B" ]]
if grep -qE '^[^#].+ /data(-bak)?[[:space:]]' /etc/fstab; then
    echo "fstab 里已经有数据盘的挂载行——停在这里，把输出贴回来"
    exit 1
fi
mkdir -p /data /data-bak
B=/etc/fstab.bak-20261216
[ -e "$B" ] || cp -p /etc/fstab "$B"
cat >>/etc/fstab <<EOF

# 2026-12-16 业务数据盘 vdc 与备份盘 vdb
UUID=$U_C /data    xfs defaults,nofail,x-systemd.device-timeout=30s 0 0
UUID=$U_B /data-bak xfs defaults,nofail,x-systemd.device-timeout=30s 0 0
EOF
tail -3 /etc/fstab
systemctl daemon-reload
if findmnt --verify 2>&1 | grep -E '\[(E|F)\]'; then
    echo "fstab 有错——停在这里，不要往下做"
    exit 1
fi
echo "fstab 无错误"
mountpoint -q /data || mount /data
mountpoint -q /data-bak || mount /data-bak
findmnt -no TARGET,SOURCE,FSTYPE /data
findmnt -no TARGET,SOURCE,FSTYPE /data-bak
df -hT /data /data-bak
)
```

Expected: `tail` 显示两行 UUID 挂载；`fstab 无错误`；`findmnt` 两行依次是 `/data /dev/vdc1 xfs`、`/data-bak /dev/vdb1 xfs`；`df` 显示 `/data` 约 7T、`/data-bak` 约 1T，类型 xfs。中途停了（最后一行不是 `df` 的那两行），或者出现「fstab 有错」「fstab 里已经有」，把输出贴回来，不要原样再跑一遍；回滚：`cp -p /etc/fstab.bak-20261216 /etc/fstab && systemctl daemon-reload`。

- [ ] **Step 5: 建目录**

```bash
mkdir -p /data/water-erp/minio /data/water-erp/api-uploads /data-bak/water-erp
chmod 700 /data-bak
ls -la /data/water-erp /data-bak
```

Expected: `minio`、`api-uploads` 两个空目录；`/data-bak` 是 `drwx------`。

- [ ] **Step 6: 数据盘没挂上时不让 Docker 启动**

```bash
mkdir -p /etc/systemd/system/docker.service.d
D=/etc/systemd/system/docker.service.d/10-require-data-mount.conf
cat >"$D" <<'EOF'
[Unit]
# 2026-12-16 业务数据盘：/data 没挂上就不启动 Docker，
# 免得 MinIO 对着系统盘上的空目录运行
RequiresMountsFor=/data
EOF
systemctl daemon-reload
systemctl show docker -p RequiresMountsFor
systemctl is-active docker; docker ps -q | wc -l
```

Expected: 输出 `RequiresMountsFor=/data`；Docker 仍是 `active`，容器数仍是 8（这一步不重启 Docker，依赖在下次启动 Docker 时才生效）。

- [ ] **Step 7: 把接口容器的 uploads/ 挂数据盘（发版前做；接口停一到三分钟）**

接口容器的 `uploads/` 现在没有挂卷：生产自己写的附件和「完成项目」的归档文件都在容器里，发版脚本把容器一删就没了。这一步在发版前把它挂到数据盘上，之后每次发版都不丢；MinIO 那一半照旧等发版后做（Task 4）。

做什么：停接口 → 把容器里的 `uploads/` 整个拷到 `/data/water-erp/api-uploads`，按容器的创建时间 `T` 剔除镜像自带的开发文件（它们的修改时间都早于 `T`）→ 在生产编排的 `api` 服务里加一行挂载 → 用现在这个镜像把接口容器重建一次。ai-worker 不动：它只读 `uploads/`，本地没有的那一份它会去 MinIO 拿副本，不需要这个挂载。

**镜像自带的开发文件不带走。** 剔掉的那部分是出镜像那一刻开发机 `apps/api/uploads/` 里的文件。要是生产库里还有种子期的演示附件指向它们（11 月灌库时带进去的演示数据），挂上以后那些演示附件就打不开了——它们本来就只在镜像里，换一个不带这些文件的镜像（Task 6 之后出的镜像都不带）一样打不开；文件在开发机上还有。生产自己写的业务附件不受影响。

**选没有开评标、没有 AI 分析在接口里跑、数据库正常的时段做。** 接口停一到三分钟（估计值：开发机上拷约 1 GB 用了 12 秒，接口启动要几十秒）。做之前不要先 `docker load` 新镜像——整段会核对 `water-erp-api:1.0.0` 还指向接口正在用的那个镜像，不是就停。

整段包在 `( … )` 里，会自己停，而且**停下来的时候尽量把接口拉回来**：

- 停接口之前先查九项（这台机器的 `find` 认不认带时区的时间、已经挂过、数据盘没挂上、接口不健康、镜像换了标签、数据盘上已经有文件、编排里已经有这一行、编排里找不到插入的位置、备份做不成），任何一项不过就停，这时什么都没改。
- 停接口之后、重建之前出错的，退出时会看一眼：接口还停着、编排还是原样（拷不出来、加法不相等；编排加载不了、没加上挂载那两种会先改回原样），就用原来的容器把接口拉起来，并打印「接口已用原来的容器拉起来，什么都没改」——连接断开、按了 Ctrl-C 也算。这时数据盘上可能留了一份拷贝，不要删、不要原样再跑，把输出贴回来。
- 接口一旦重建就没有退路了——旧容器连同里面的文件已经没了。所以重建之前核对了三道：加法对、剔除后的数对、编排里挂载行恰好一行且能加载；重建之后马上核对容器里确实挂着。

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
C=water-erp-be-api
U=/data/water-erp/api-uploads
B=$F.bak-20261217
mounts() {
    docker inspect $C --format '{{range .Mounts}}{{.Destination}} {{end}}'
}
fallback() {
    [ "${STOPPED:-0}" = 1 ] || return 0
    if [ "$(docker inspect -f '{{.State.Running}}' $C 2>/dev/null)" != true ] \
      && { [ ! -e "$B" ] || cmp -s "$B" "$F"; }; then
        docker start "$C" >/dev/null \
          && echo "接口已用原来的容器拉起来，什么都没改——把输出贴回来"
    fi
}
trap fallback EXIT
find . -maxdepth 0 -newermt '1970-01-01T00:00:01Z' 2>/dev/null | grep -q . \
  || { echo "这台机器的 find 不认带时区的时间写法——停在这里"; exit 1; }
if mounts | tr ' ' '\n' | grep -qx /app/apps/api/uploads; then
    echo "接口容器已经带着附件挂载——停在这里，把输出贴回来"
    exit 1
fi
mountpoint -q /data || { echo "/data 没挂上——停在这里"; exit 1; }
[ "$(docker inspect -f '{{.State.Health.Status}}' $C)" = healthy ] \
  || { echo "接口现在不是 healthy——停在这里，把输出贴回来"; exit 1; }
IMGID=$(docker inspect -f '{{.Image}}' $C)
docker image inspect -f '{{.RepoTags}}' "$IMGID" | grep -q water-erp-api:1.0.0 \
  || { echo "镜像标签已不指向接口在用的镜像——停在这里"; exit 1; }
if find "$U" -type f 2>/dev/null | grep -q .; then
    echo "$U 里已经有文件——停在这里，把输出贴回来"
    exit 1
fi
if grep -qE 'water-erp/api-uploads:' "$F"; then
    echo "编排里已经有附件挂载这一行——停在这里，把输出贴回来"
    exit 1
fi
L1='- \./data/api-data:/app/apps/api/\.data'
[ "$(grep -cE "^[[:space:]]*${L1}\$" "$F")" = 1 ] \
  || { echo "编排里 api-data 那一行不是恰好一行——停在这里"; exit 1; }
cp -p "$F" "$B" || { echo "备份没做成——停在这里，把输出贴回来"; exit 1; }
STOPPED=1
docker-compose -f "$F" stop api \
  || { echo "接口停不下来——停在这里，把输出贴回来"; exit 1; }
T=$(docker inspect -f '{{.Created}}' $C)
IMG_N=$(docker run --rm --network none --entrypoint sh "$IMGID" \
  -c 'find /app/apps/api/uploads -type f 2>/dev/null | wc -l')
mkdir -p "$U"
docker cp $C:/app/apps/api/uploads/. "$U/" \
  || { echo "拷不出来——停在这里，把输出贴回来"; exit 1; }
ALL=$(find "$U" -type f | wc -l)
NEW=$(find "$U" -type f -newermt "${T:0:16}:00Z" | wc -l)
echo "镜像自带 $IMG_N ＋ 生产自写 $NEW ＝ $((IMG_N + NEW))；实际拷出 $ALL"
[ "$((IMG_N + NEW))" = "$ALL" ] \
  || { echo "加法不相等——停在这里，什么都没删，把输出贴回来"; exit 1; }
find "$U" -type f ! -newermt "${T:0:16}:00Z" -delete \
  || { echo "剔除出错——停在这里，把输出贴回来"; exit 1; }
LEFT=$(find "$U" -type f | wc -l)
[ "$LEFT" = "$NEW" ] \
  || { echo "剔除后剩下 $LEFT 个，应该是 $NEW 个——停在这里"; exit 1; }
find "$U" -mindepth 1 -type d -empty -delete
echo "数据盘上现在是生产自写的 $LEFT 个文件"
L2='- /data/water-erp/api-uploads:/app/apps/api/uploads'
N1='# 项目管理附件的本地主轨与「完成项目」归档目录（2026-12-16）：'
N2='# 不挂卷则每次重建容器即丢'
sed -i "s|^\(\s*\)${L1}\$|&\n\1${N1}\n\1${N2}\n\1${L2}|" "$F" \
  || { echo "改编排出错——停在这里，把输出贴回来"; exit 1; }
if [ "$(grep -cF -- "$L2" "$F")" != 1 ]; then
    cp -p "$B" "$F"
    echo "编排里没能加上挂载这一行——已改回原样，把输出贴回来"
    exit 1
fi
docker-compose -f "$F" config --quiet || {
    cp -p "$B" "$F"
    echo "编排加载不了——已改回原样，把输出贴回来"
    exit 1
}
diff "$B" "$F" || true
docker-compose -f "$F" up -d --no-deps --force-recreate api \
  || { echo "接口重建没成功——接口可能停着，先把输出贴回来"; exit 1; }
mounts | tr ' ' '\n' | grep -qx /app/apps/api/uploads \
  || { echo "新容器里没有附件挂载——先别动它，把输出贴回来"; exit 1; }
echo "接口已带着挂载重建，等它变 healthy——接着做下面一块核对"
)
```

Expected: 最后两行是「数据盘上现在是生产自写的 M 个文件」（它后面隔着一段 `diff`）和「接口已带着挂载重建，等它变 healthy——接着做下面一块核对」；`diff` 只有一段：`api-data` 那行下面多三行（两行说明、`- /data/water-erp/api-uploads:/app/apps/api/uploads`）。把 `M` 记下来，下面核对要用。

`up` 那一步会先带出四行 `WARN … exists but was not created for project "develop-back"`（网络 `water-erp-backend` 和 redis、minio、postgres 三个数据卷各一行）：这几样带的编排项目名是 `home`，和容器所在的 `develop-back` 不一样，docker-compose 只提醒一句、照常使用。每次发版的 `up` 也会带出这几行，不是出错。

出现「…停在这里」「把输出贴回来」的任何一句，或者没有最后一行：停下贴输出，不要原样再跑。带「接口已用原来的容器拉起来」的，接口已经恢复、什么都没改。「拷不出来」说明镜像里没有 `uploads/`、容器里也没写过文件（现在生产这个镜像不会这样）。「加法不相等」多半是这两种来由：生产运行期间有人删过镜像自带的文件；生产自己写的文件正好和镜像自带的同一路径——都是停下来、什么都没删。「新容器里没有附件挂载」：附件都在数据盘上、没丢，新容器只是没挂着它，不要停它也不要发版。「接口重建没成功」后面跟着 `Conflict. The container name "/water-erp-be-api" is already in use`：接口其实没停成、还在跑——它的编排项目名不是 `develop-back`（`stop`、`up` 都按项目名找容器，`stop` 找不到时什么都不停、退出码还是 0），编排里已经多了挂载那三行、但没生效。

其余没带「拉起来」那句的，接口可能还停着——先看一眼，停着就拉起来，再贴输出（旧容器还在，拉起来的就是它；重建到一半的，能启动的那个新容器也会在这里被启动）：

```bash
docker inspect -f '{{.State.Status}}' water-erp-be-api
docker start water-erp-be-api
docker inspect -f '{{.State.Status}}' water-erp-be-api
```

Expected: 第一行是 `running` 就什么都不用做（对已经在运行的容器 `docker start` 无害）。第一行不是 `running` 时，最后一行应是 `running`。报 `No such container`：接口容器没了，马上把前后输出一起贴回来。

接着核对（下面这一块最多等三分钟，到 `healthy` 就往下走）：

```bash
for i in $(seq 1 36); do
    s=$(docker inspect -f '{{.State.Health.Status}}' water-erp-be-api)
    [ "$s" = healthy ] && break
    sleep 5
done
echo "健康状态：$s"
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/health
docker inspect water-erp-be-api --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
find /data/water-erp/api-uploads -type f | wc -l
```

Expected: `健康状态：healthy`；`200`；两行挂载——`/home/develop-back/data/api-data -> /app/apps/api/.data`、`/data/water-erp/api-uploads -> /app/apps/api/uploads`；文件数等于上面的 `M`（接口起来以后又有人传的话会多）。`健康状态` 不是 `healthy`（等满三分钟还是 `starting`，或者是 `unhealthy`）、不是 `200`、挂载少一行：把输出贴回来。

再在门户上手工过一遍：打开任意项目的一个**以前传的**附件（看得到，说明接口读的是数据盘上那一份）；在项目管理里新传一个附件，再执行一次最后那条 `find`，比刚才多 1。旧附件打不开：把输出贴回来。

**这一步已于 2026-12-17 在生产做完**（`M` = 4），当天接着发了版，接口带着挂载重建。不要再做；时间线见文末执行记录。

做完这一步，以后发版不用再管附件；Task 4 只做 MinIO 那一半。

---

### Task 4: 停机迁移（用户执行；只迁 MinIO）

**Files:** 生产编排 `/home/develop-back/docker-compose.backend-run.yml`（一处：`minio` 的数据目录）、`/data/water-erp/minio`。

**状态：已于 2026-12-17 在生产做完**（接口 14:24 停、14:43 前后起来，停机约 19 分钟）。每一步的实际输出、和这里写的不一样的地方，见文末执行记录「Task 4 在生产上做完」。下面的步骤留作记录，换环境重做时照用。

每一块命令都自己带上要用的路径和变量（`F`、`V`、`C`、`U`），中途断了线、换了终端，接着做下一块就行，不用回头补。任何一步不是预期结果就停下，把输出发回来。

接口容器的 `uploads/` 不在这一次迁：发版前已经挂到数据盘上（Task 3 步骤 7）。步骤 5 只核对它确实挂着，不拷、不改。

**编排项目名**：docker-compose 的 `stop`、`up` 都按「编排项目名 + 服务」找容器。项目名缺省是编排文件所在目录的名字，这里是 `develop-back`；名字对不上时 `stop` 什么都不停、退出码还是 0，`up` 报 `Conflict. The container name "…" is already in use`（v2.24.7 上实测）。生产五个后端容器都在 `develop-back` 下（2026-12-17 核过），步骤 2 开头再核一遍。网络和三个数据卷带的项目名是 `home`，所以 `up` 会带出几行 `WARN … exists but was not created for project "develop-back"`，正常。步骤 8 只点名 MinIO 一个服务时是三行（网络、redis 数据卷、postgres 数据卷；12-17 实测）——MinIO 改用数据盘目录以后不再引用旧数据卷，比发版时少一行。

生产的 docker-compose 是 v2。步骤 8、10 的 `up` 一律带 `--no-deps`：只动 MinIO，不去启动、不去等、也不去重建它依赖的服务。`--force-recreate` 后面一定要跟服务名：不带的话整栈重建。这个写法（`up -d --no-deps --force-recreate` 点名一个服务）在 v2.24.7 上实弹跑过：开发机上用下载来的官方 v2.24.7 对一次性项目跑过重建 MinIO，生产上 Task 3 步骤 7 重建接口容器用的也是它。步骤 9 不用 `up`：接口和分析进程的配置这次没变，`docker start` 把原来那两个容器拉起来就行，不看编排、也不看项目名；所以先看一眼 postgres、redis 在运行。

- [ ] **Step 1: 选窗口**

:3007 上没有开标大厅在进行、评标管理页没有 AI 分析在跑。停机预计十几分钟。12-17 在生产上接口 14:24 停、14:43 前后起来，约 19 分钟，其中十来分钟花在中途对版、换块上（见执行记录）；拷贝、比对（3.3 GB）和改编排合计不到三分钟。

- [ ] **Step 2: 停写入方**

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
P='^water-erp-be-(api|ai-worker|postgres|redis|minio) develop-back$'
docker ps -a --filter name=water-erp-be- \
  --format '{{.Names}}  {{.Label "com.docker.compose.project"}}'
n=$(docker ps -a --filter name=water-erp-be- \
  --format '{{.Names}} {{.Label "com.docker.compose.project"}}' \
  | grep -cE "$P" || true)
[ "$n" = 5 ] || {
    echo "五个后端容器里只有 $n 个在 develop-back 下——停在这里，接口没停"
    exit 1; }
docker-compose -f "$F" stop api ai-worker
docker ps -a --format '{{.Names}}\t{{.Status}}' \
  | grep -E 'water-erp-be-(api|ai-worker)\b'
)
```

Expected: 头一段列出五个后端容器（api、ai-worker、postgres、redis、minio），名字后面都是 `develop-back`（ocr 那一行是 `ocr`，不算）。五个都在 `develop-back` 下才往下做；有一个不是，块自己停下、印「五个后端容器里只有 N 个在 develop-back 下——停在这里，接口没停」（这时 `stop` 对它不起作用，它还在运行），把输出贴回来。最后两个容器都是 `Exited`：接口是 `Exited (137)`（12-17 实测：它没有接停机信号，`stop` 等满 10 秒才把它强制终止，会打印 `Stopped 10.2s` 左右，不是卡住）或 `Exited (143)`（同一天上午、发版前的镜像上是这个），分析进程是 `Exited (0)`。括号里是别的数字也不用管；有一个还是 `Up` 才停下贴输出。

- [ ] **Step 3: 取基线（写入方已停，数字不会再变）**

```bash
docker exec -i water-erp-be-minio sh <<'EOF'
mc alias set chk http://127.0.0.1:9000 \
  "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc ls chk && mc du chk/water-erp
mc alias rm chk >/dev/null
EOF
```

Expected: 桶清单（应只有 `water-erp/`）、`mc du` 的对象数与大小。把这两个数记下来，步骤 8 要对。（文件数不在这里数：MinIO 运行时会往 `.minio.sys` 里写自己的工作文件，停之前数和停之后数会差几个——开发机上实弹冒烟差了 1 个，生产 12-17 差了 7 个（1515 → 1522）；所以挪到步骤 4 停下以后数。）

- [ ] **Step 4: 停 MinIO**

```bash
cd /home/develop-back
F=docker-compose.backend-run.yml
docker-compose -f "$F" stop minio
docker ps -a --format '{{.Names}}\t{{.Status}}' | grep 'water-erp-be-minio'
V=/var/lib/docker/volumes/water-erp-be-minio-data/_data
echo "MinIO 数据目录文件数: $(find "$V" -type f | wc -l)"
```

Expected: `Exited (0)`；文件数。把文件数记下来，步骤 6 要对。

- [ ] **Step 5: 核对附件挂载（只读）**

接口容器的 `uploads/` 是发版前挂到数据盘上的（Task 3 步骤 7）。这里只核对它确实挂着、文件都在。

```bash
U=/data/water-erp/api-uploads
C=water-erp-be-api
docker inspect $C --format '{{range .Mounts}}{{.Destination}} {{end}}'
find "$U" -type f | wc -l
mountpoint -q /data && echo "/data 挂着" || echo "/data 没挂上"
```

Expected: 挂载列表里有 `/app/apps/api/uploads`（连同 `/app/apps/api/.data`）；文件数不小于 Task 3 步骤 7 记下的 `M`（发版以后又传过会多）；`/data 挂着`。把这个数记下来，步骤 9 要对。

挂载列表里没有 `/app/apps/api/uploads`，或者是 `/data 没挂上`：停下贴输出，不要往下做——发版前后有人动过编排或容器（附件都还在数据盘上，只是接口没挂着它）。

- [ ] **Step 6: 复制 MinIO 数据并比对（整段一起粘贴）**

整段包在 `( … )` 里，会自己停。路径都写在这一块里，不靠前面的变量：`V` 是空的话，`cp` 会去拷整个系统盘（开发机上冒烟时真发生过一次，见执行记录），所以这一块不留给「变量没设上」机会。动手之前先查四样：MinIO、接口、分析进程都不在运行（拷到一半有人写进去，这份拷贝就和旧数据卷对不上了）；`/data` 挂着；旧数据卷里找得到 `.minio.sys`（MinIO 的数据根目录一定有它，找不到说明路径不对）；数据盘上的目标目录在。然后拷贝、逐字节比对；比对不过就停。拷了一半停下重做这一块没关系，它会接着补齐；但 MinIO 起来以后（步骤 8 之后）不要再做这一块——有那道「还在运行」挡着。

```bash
(
set -e
V=/var/lib/docker/volumes/water-erp-be-minio-data/_data
N=/data/water-erp/minio
for c in water-erp-be-minio water-erp-be-api water-erp-be-ai-worker; do
    [ "$(docker inspect -f '{{.State.Running}}' $c)" != true ] \
      || { echo "$c 还在运行——停在这里，把输出贴回来"; exit 1; }
done
mountpoint -q /data || { echo "/data 没挂上——停在这里"; exit 1; }
[ -d "$V/.minio.sys" ] \
  || { echo "旧数据卷里找不到 .minio.sys——停在这里，把输出贴回来"; exit 1; }
[ -d "$N" ] || { echo "数据盘上没有 $N 这个目录——停在这里"; exit 1; }
cp -a "$V/." "$N/" || { echo "拷贝出错——停在这里，把输出贴回来"; exit 1; }
if diff -r "$V" "$N"; then
    echo "旧数据卷与新目录逐字节一致"
else
    echo "新旧不一致——停在这里，把输出贴回来"
    exit 1
fi
echo "新目录文件数: $(find "$N" -type f | wc -l)"
du -sh "$N"
)
```

Expected: `旧数据卷与新目录逐字节一致`；`新目录文件数` 等于步骤 4 的文件数。拷贝和比对要几分钟，期间没有输出。出现「…停在这里」「把输出贴回来」的任何一句，把输出贴回来，不要往下做（此时旧数据卷、编排都没动，服务还在停机状态；要先把服务拉回来就 `docker start water-erp-be-minio water-erp-be-api water-erp-be-ai-worker`）。

- [ ] **Step 7: 改编排（整段一起粘贴）**

只改 MinIO 的数据目录这一处。整段包在 `( … )` 里，会自己停：已经改过（重跑了）就停，不去改第二遍；找不到要改的那一行（或者它不止一行）就停；备份没做成就不改；改完那一行没换成数据盘，就改回原样；再让 docker-compose 加载一遍，加载不了就停在这里。`diff` 之后出现「编排语法没问题」才算过。

备份文件是 `docker-compose.backend-run.yml.bak-minio`，记的是改这一处之前的编排，也是上面「改回原样」时用的那一份。所以目录里已经有一份同名的、却和现在的编排对不上（不是这一步留的；或者上一次做到一半以后编排又被别人动过），也停，不拿它当改回原样的底。上一次停在改之前、那份备份和现在的编排一模一样：接着做，备份不重做。

写进编排的说明行里带着日期 `2026-12-17`，就是做这一步的日子。换一天做，先把下面 `N1=` 那一行里的日期改成那一天（仓库里的编排要照这一份抄，两边应当逐字相同）。

说明行第二句（`N2`）的措辞 2026-12-17 晚改过。生产上 12-17 写进去的是旧措辞「回退时删掉下一行开头的 #，给再下一行开头加上 #」——它不问有没有新上传：步骤 9 做过以后再照它做，切回去以后新传的对象系统就看不见了（见步骤 10b）。仓库那份编排已换成新措辞；生产上那一行要不要跟着改，等用户定——要改就用下面那一块；不改也行，Task 7 步骤 1 会把它连同旧卷声明一起删掉。

做完这一步，`/home/develop-back` 里有两份编排备份。名字里带日期的那份反而更早，别按日期认先后：

- `docker-compose.backend-run.yml.bak-20261217`：挂附件之前的样子（Task 3 步骤 7 留的），没有附件挂载那一行。拿它恢复，附件挂载就没了。
- `docker-compose.backend-run.yml.bak-minio`：改 MinIO 这一处之前的样子，带着附件挂载。

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
B=$F.bak-minio
if grep -qE 'water-erp/minio:' "$F"; then
    echo "编排已经改过了——停在这里，把输出贴回来"
    exit 1
fi
L1='- water-erp-be-minio-data:/data'
L2='- /data/water-erp/minio:/data'
N1='# 2026-12-17 迁到数据盘。旧数据卷 water-erp-be-minio-data 保留作回退：'
N2='# 有过新上传时不能只换行回退：照手册 Task 4 步骤 10b 把数据搬回去'
[ "$(grep -cE "^[[:space:]]*${L1}\$" "$F")" = 1 ] \
  || { echo "编排里旧数据卷那一行不是恰好一行——停在这里"; exit 1; }
if [ -e "$B" ]; then
    cmp -s "$B" "$F" || {
        echo "已经有一份 $B，和现在的编排对不上——停在这里，把输出贴回来"
        exit 1
    }
else
    cp -p "$F" "$B" \
      || { echo "备份没做成——停在这里，把输出贴回来"; exit 1; }
fi
sed -i "s|^\(\s*\)${L1}\$|\1${N1}\n\1${N2}\n\1# ${L1}\n\1${L2}|" \
  "$F" || { echo "改 MinIO 那一行出错——停在这里"; exit 1; }
if [ "$(grep -cF -- "$L2" "$F")" != 1 ]; then
    cp -p "$B" "$F"
    echo "编排里没能换成数据盘那一行——已改回原样，把输出贴回来"
    exit 1
fi
diff "$B" "$F" || true
docker-compose -f "$F" config --quiet \
  || { echo "编排加载不了——停在这里，把输出贴回来"; exit 1; }
echo "编排语法没问题"
)
```

Expected: `diff` 只有一段——原来 `- water-erp-be-minio-data:/data` 那一行换成四行（两行说明、注释掉的旧行、`/data/water-erp/minio:/data`）；最后一行是「编排语法没问题」。出现「…停在这里」的任何一句，或者没有最后一行，把输出贴回来，不要原样再跑一遍。

**把生产上那一行说明换成新措辞（可选；要改就用这一块，整段一起粘贴）。** 只动这一行注释，不停服务，迁移做过以后什么时候做都行。整段包在 `( … )` 里，会自己停：已经是新措辞就停；现在的编排就加载不了、旧措辞那一行找不到（或者不止一行）也停；先留一份备份（`.bak-n2`），替换完让 docker-compose 加载一遍，哪一步不对就改回原样：

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
O='# 回退时删掉下一行开头的 #，给再下一行开头加上 #'
n='# 有过新上传时不能只换行回退：照手册 Task 4 步骤 10b 把数据搬回去'
if grep -qE "^[[:space:]]*${n}\$" "$F"; then
    echo "这一行已经是新措辞了"; exit 0
fi
docker-compose -f "$F" config --quiet \
  || { echo "现在的编排就加载不了——先不动它，把输出贴回来"; exit 1; }
[ "$(grep -cE "^[[:space:]]*${O}\$" "$F" || true)" = 1 ] \
  || { echo "旧措辞的那一行不是恰好一行——停在这里，把输出贴回来"; exit 1; }
cp -p "$F" "$F.bak-n2" || { echo "备份没做成——停在这里"; exit 1; }
sed -i "s|^\(\s*\)${O}\$|\1${n}|" "$F"
if [ "$(grep -cE "^[[:space:]]*${n}\$" "$F" || true)" != 1 ] \
   || [ -n "$(grep -F -- "$O" "$F")" ]; then
    cp -p "$F.bak-n2" "$F"
    echo "没能换成新措辞——已改回原样，把输出贴回来"; exit 1
fi
docker-compose -f "$F" config --quiet \
  || { cp -p "$F.bak-n2" "$F"
       echo "改完编排加载不了——已改回原样，把输出贴回来"; exit 1; }
echo "说明行已换成新措辞"
diff "$F.bak-n2" "$F" || true
)
```

Expected: 「说明行已换成新措辞」，其后 `diff` 是一段（一行 `<` 旧措辞、一行 `>` 新措辞）。出现「…停在这里」的任何一句，把输出贴回来（这时编排没动）。

- [ ] **Step 8: 起 MinIO 并核对**

```bash
cd /home/develop-back
F=docker-compose.backend-run.yml
docker-compose -f "$F" up -d --no-deps --force-recreate minio
sleep 5
docker inspect -f '{{.State.Status}}' water-erp-be-minio
docker inspect water-erp-be-minio --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker exec -i water-erp-be-minio sh <<'EOF'
mc alias set chk http://127.0.0.1:9000 \
  "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc du chk/water-erp
mc alias rm chk >/dev/null
EOF
```

Expected: 头三行 `WARN … exists but was not created for project` 是正常的（见本任务开头）。然后 `running`；`/data/water-erp/minio -> /data`；对象数与大小等于步骤 3。不一致就走步骤 10 回退。

- [ ] **Step 9: 起接口与分析进程并核对**

```bash
U=/data/water-erp/api-uploads
docker ps --format '{{.Names}}\t{{.Status}}' \
  | grep -E 'water-erp-be-(postgres|redis)\b'
docker start water-erp-be-api water-erp-be-ai-worker
sleep 40
docker inspect -f '{{.State.Health.Status}}' water-erp-be-api
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/health
docker inspect water-erp-be-api --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker ps --format '{{.Names}}\t{{.Status}}' | wc -l
find "$U" -type f | wc -l
```

Expected: 头两行 postgres、redis 都是 `Up`（带健康检查的后面跟着 `(healthy)`；不是就停）。`docker start` 打印两个容器名。然后 `healthy`（启动宽限 90 秒内可能先显示 `starting`，再等一会儿）；`200`；两行挂载（`/home/develop-back/data/api-data`、`/data/water-erp/api-uploads`）；容器数 8；最后一个数是附件文件数，不小于步骤 5 的数。

再在门户上手工过一遍：打开任意项目的一个附件；下载任意一个文件；在项目管理里新传一个附件，然后再执行一次 `find "$U" -type f | wc -l`，比刚才多；MinIO 那边的数用步骤 3 的那一块再查一次，也会多。12-17 实测：新传过以后附件 16 → 18，对象 861 → 870。

- [ ] **Step 9b: 附件先手工备份一次（12-17 已做）**

生产自写的附件在这之前只有一份：Task 3 步骤 7 以前只在接口容器里，以后在数据盘上。每日备份作业（Task 5）装好以后每天往 `/data-bak/water-erp/api-uploads` 拷一份；装好以前先手工备份一次，放在另一个目录里，不和作业写的混在一起。

整段包在 `( … )` 里，会自己停：备份盘没挂上不动手；数据盘上找不到附件目录、拷贝出错、备份和数据盘上的对不上，都停在这里。

```bash
(
set -e
U=/data/water-erp/api-uploads
K=/data-bak/water-erp/manual-20261217/api-uploads
mountpoint -q /data-bak || { echo "/data-bak 没挂上——停在这里"; exit 1; }
[ -d "$U" ] || { echo "找不到 $U——停在这里，把输出贴回来"; exit 1; }
mkdir -p "$K"
cp -a "$U/." "$K/" || { echo "备份拷贝出错——停在这里，把输出贴回来"; exit 1; }
echo "数据盘上的附件文件数: $(find "$U" -type f | wc -l)"
echo "备份盘上的附件文件数: $(find "$K" -type f | wc -l)"
if diff -r "$U" "$K"; then
    echo "备份和数据盘上的逐字节一致"
else
    echo "备份和数据盘上的对不上——停在这里，把输出贴回来"
    exit 1
fi
)
```

Expected: 两个文件数相同，最后一句「备份和数据盘上的逐字节一致」。出现「…停在这里」的任何一句，把输出贴回来（数据盘上的附件没动；是「对不上」那一种的话，`diff` 把它发现的差异列在了上面）。

12-17 在生产上做过这一块（用户答复已做，输出没有贴回来）。换一天做，把 `K=` 那一行里的日期改成那一天。

- [ ] **Step 10: 回退（只在步骤 8 核对不过时用）**

只在步骤 8 核对不过、步骤 9 还没做的时候用：那时接口和分析进程从步骤 2 起一直停着，新目录里一个新对象都没有。步骤 9 做过以后要回退，走步骤 10b——那时只换这两行，迁移后新传的对象就从系统里消失了。只退 MinIO 这一处。接口容器的 `uploads/` 挂载是发版前（Task 3 步骤 7）挂上的，与这次迁移无关，不退。步骤 9 核对不过的不要回退——那时 MinIO 已经核对通过，没有可退的东西，把输出发回来再查。

第一条把旧数据卷那一行前面的 `#` 去掉、给数据盘那一行加上。

```bash
cd /home/develop-back
F=docker-compose.backend-run.yml
sed -i -e 's|^\(\s*\)# \(- water-erp-be-minio-data:/data\)$|\1\2|' \
  -e 's|^\(\s*\)\(- /data/water-erp/minio:/data\)$|\1# \2|' "$F"
diff "$F.bak-minio" "$F"
docker-compose -f "$F" up -d --no-deps --force-recreate minio
```

回到旧数据卷。`diff` 里应当只有 MinIO 那一段多出的三行（两行说明、注释掉的数据盘那一行）。有别的差异就停下贴输出。有两种情况多出来是正常的：步骤 7 后面那个可选块做过以后，MinIO 的说明里 `# 回退时删掉…` 那一行换成了 `# 有过新上传时…`；Task 8 步骤 2 做过以后，附件挂载的说明里日期换成 `（2026-12-17）`、附件挂载那一行后面多三行（结果文件的只读挂载）。

- [ ] **Step 10b: 迁移后（步骤 9 做过以后）要回退**

步骤 9 做过以后，接口和分析进程又开始往新目录里写。这时要回旧数据卷，不能只做步骤 10 那一块：切回去以后，迁移后传上来的对象系统就看不见了（库里记着、MinIO 里找不到；投标文件也在 MinIO 里），回退期间新传的进了旧卷，等再切回数据盘又缺一截。做法是：停写入方和 MinIO → 把新目录的内容原样搬回旧卷 → 切编排、起 MinIO 核对 → 起写入方。下面两块是 2026-12-17 补的，在开发机上用真 docker、官方 docker-compose v2.24.7 和同一个 MinIO 镜像试过（迁移以后新传、覆盖、删除各做过，再搬回去：两边逐字节一致，MinIO 换到另一边以后对象清单与内容哈希一致；两个方向都走了一遍）；生产上没做过，第一次做每一步都把输出贴回来。

前提两条。旧数据卷还在——Task 7 步骤 1 删了它就没有这条路，只能从备份盘还原（Task 5 步骤 6）。数据盘读得出来——读不出来也走备份盘那一条：先停写入方，做步骤 10 那一块切回旧卷、起 MinIO，再照 Task 5 步骤 6 把备份盘上的对象写回去，最后起写入方；缺的是最后一次备份之后传的。

**先停下来、取基线。** 按顺序做步骤 2（停写入方）、步骤 3（记下对象数）、步骤 4（停 MinIO）三块。步骤 4 末行数的是旧卷里的文件数（那一块写死了旧卷的路径），回退的时候它不是正在用的那一份，对不上很正常，不用管；要对的是步骤 8 的对象数和大小。

**搬回去（整段一起粘贴）。** 方向由块自己判断：编排里 MinIO 挂着数据盘，就把数据盘的搬到旧卷；挂着旧卷（回退过、以后再迁回数据盘），就反过来搬。动手之前先核三样，哪一样不过就停、什么都不动：三个容器都找得到、都没在运行；编排里写的和 MinIO 容器上一次挂的是同一个目录（编排改了、MinIO 还没按新编排重建过，两边说的就不是一回事——方向搬反了会把新的盖成旧的）；两边都是 MinIO 的数据目录。搬的时候被搬的那一边多出来的文件和空目录会删掉（迁移以后删掉的对象，回退以后也该是删掉的）。搬完两边逐字节一致才算过。

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
V=/var/lib/docker/volumes/water-erp-be-minio-data/_data
N=/data/water-erp/minio
for c in water-erp-be-minio water-erp-be-api water-erp-be-ai-worker; do
    r=$(docker inspect -f '{{.State.Running}}' "$c") \
      || { echo "找不到容器 $c——停在这里，把输出贴回来"; exit 1; }
    [ "$r" = false ] \
      || { echo "$c 还在运行——先停写入方和 MinIO，再做这一块"; exit 1; }
done
mountpoint -q /data || { echo "/data 没挂上——停在这里"; exit 1; }
A=$(mktemp); B=$(mktemp)
# 两个临时清单：这一块退出时收走，中途停下也收
trap 'rm -f -- "$A" "$B"' EXIT
a=$(grep -cE '^\s*- /data/water-erp/minio:/data$' "$F" || true)
b=$(grep -cE '^\s*- water-erp-be-minio-data:/data$' "$F" || true)
if [ "$a" = 1 ] && [ "$b" = 0 ]; then S=$N; T=$V
elif [ "$b" = 1 ] && [ "$a" = 0 ]; then S=$V; T=$N
else echo "编排里 MinIO 挂的不是数据盘或旧数据卷中的一边——停在这里"; exit 1
fi
MF='{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}'
m=$(docker inspect water-erp-be-minio --format "$MF") \
  || { echo "读不到 MinIO 容器的挂载——停在这里，把输出贴回来"; exit 1; }
[ "$m" = "$S" ] || {
    echo "编排里写的是 $S，MinIO 上次挂的是「${m:-读不到}」——不是同一个目录"
    echo "先弄清楚数据在哪一边，把输出贴回来"
    exit 1
}
[ -d "$S/.minio.sys" ] && [ -d "$T/.minio.sys" ] \
  || { echo "两边有一边找不到 .minio.sys——停在这里，把输出贴回来"; exit 1; }
echo "编排里 MinIO 现在挂着的是 $S：把它的内容原样搬到 $T"
cp -a "$S/." "$T/" || { echo "拷贝出错——停在这里，把输出贴回来"; exit 1; }
( cd "$S" && find . -type f | LC_ALL=C sort ) >"$A"
( cd "$T" && find . -type f | LC_ALL=C sort ) >"$B"
LC_ALL=C comm -13 "$A" "$B" | while IFS= read -r p; do
    rm -f -- "$T/$p" || { echo "删不掉 $T/$p——停在这里"; exit 1; }
done
( cd "$S" && find . -type d | LC_ALL=C sort ) >"$A"
( cd "$T" && find . -type d | LC_ALL=C sort ) >"$B"
LC_ALL=C comm -13 "$A" "$B" | LC_ALL=C sort -r \
  | while IFS= read -r p; do rmdir -- "$T/$p" 2>/dev/null || true; done
if diff -r "$S" "$T" >/dev/null; then
    echo "搬完了，两边逐字节一致"
else
    diff -r "$S" "$T" | head -n 20
    echo "搬完以后两边对不上——停在这里；MinIO 先别起，把输出贴回来"
    exit 1
fi
)
```

Expected: 第一行「编排里 MinIO 现在挂着的是 /data/water-erp/minio：把它的内容原样搬到 /var/lib/docker/volumes/water-erp-be-minio-data/_data」，末行「搬完了，两边逐字节一致」。方向反过来做的时候第一行是反的（旧卷 → 数据盘）。拷贝和比对要几分钟，中间没有输出。出现「…停在这里」「…还在运行」「…不是同一个目录」的任何一句，都把输出贴回来：这时被搬的那一边可能搬了一半，另一边和编排都没动——重做这一块会接着补齐，MinIO 先别起。

**切编排、起 MinIO 并核对。** 步骤 10 那一块，再步骤 8 那一块。对象数应等于步骤 3 记下的数（写入方停着，不会再涨）。这时步骤 8 的挂载那一行是 `/var/lib/docker/volumes/water-erp-be-minio-data/_data -> /data`，和步骤 8 的 Expected 里写的不一样，是对的。

**起写入方。** 步骤 9 那一块。

**以后再迁回数据盘。** 步骤 2、3、4 三块（停）→ 上面「搬回去」那一块再做一遍（方向自己翻过来）→ 下面这一块（与步骤 10 相反，把数据盘那一行换回来）→ 步骤 8 核对 → 步骤 9。步骤 6、7 不用再做。

```bash
cd /home/develop-back
F=docker-compose.backend-run.yml
sed -i -e 's|^\(\s*\)# \(- /data/water-erp/minio:/data\)$|\1\2|' \
  -e 's|^\(\s*\)\(- water-erp-be-minio-data:/data\)$|\1# \2|' "$F"
diff "$F.bak-minio" "$F"
docker-compose -f "$F" up -d --no-deps --force-recreate minio
```

Expected: `diff` 里是 MinIO 那一段多出的三行（两行说明、注释掉的数据盘那一行）；之后同步骤 8。步骤 7 后面那个可选块做过以后多一处（MinIO 的说明换了一行）、Task 8 步骤 2 做过以后再多两处（附件挂载的说明换了日期、后面多三行），都算正常，同步骤 10。

---

### Task 5: 安装备份作业并首跑（用户执行；依赖 Task 1）

**状态：步骤 1–4 已于 2026-12-17 在生产做完**（脚本 16:49 拷到生产，干跑 16:51，首跑 17:00，18:01 装上定时并照定时任务的环境试跑通过）。步骤 5（核对备份盘上的内容）和步骤 6（真出事时怎么还原）可选，都没做；定时任务自己触发的第一次已经确认（12-18 04:10:01，日志六行、末行 `备份完成｜MinIO 对象 905｜附件文件 20｜耗时 0 秒`，见执行记录「Task 5 在生产上做完」）。

**Files:** 生产 `/home/develop-back/backup-databak.sh`、root 的 crontab、`/var/log/water-erp-backup.log`。

- [ ] **Step 1: 把脚本拷到生产（在开发机上做）**

脚本在分支上，合回 main 之前主检出里没有这个文件。合回 main 之后 `SRC` 换成 `/home/asus/桌面/ERP/water-erp/backend/backup-databak.sh`。

```bash
SRC=/home/asus/桌面/ERP/.claude/worktrees/prod-data-disks-minio-migration
SRC=$SRC/water-erp/backend/backup-databak.sh
ls -l "$SRC" && sha256sum "$SRC"
scp "$SRC" root@10.60.14.14:/home/develop-back/
```

生产上：`chmod 700 /home/develop-back/backup-databak.sh; sha256sum /home/develop-back/backup-databak.sh`。
Expected: 开发机上是 `-rwxrwxr-x`（本机检出带组写位；是 `-rwxr-xr-x` 也对）；两边 sha256 相同，都是 `18138753545c545b5d2faaa1f3c9b8959a0323be932f72168bf80f8c4aec88cc`（这是 12-17 装的那一版——写结果文件以前的脚本；现行版本的指纹见 Task 8 步骤 1）。

- [ ] **Step 2: 干跑**

干跑不会起容器，先单独确认备份要用的镜像里有 `mc`：

```bash
docker run --rm --network none --entrypoint sh minio/minio:latest \
  -c 'command -v mc'
```

Expected: `/usr/bin/mc`。没有输出或报错就停，把输出发回来。

```bash
/home/develop-back/backup-databak.sh --dry-run --stdout
```

Expected: 每个动作一行 `[干跑] …`，结尾 `备份完成｜MinIO 对象 0｜附件文件 0｜耗时 0 秒`（数量是备份盘上现有的，第一次是 0）。干跑什么都不落盘——不建锁文件、不写日志、不写结果文件，`/data-bak/water-erp` 下没有新东西。结尾是「备份失败｜私钥目录不存在（…）」的话，说明 `/home/develop-back/data/api-data` 不在，把输出发回来。

- [ ] **Step 3: 首跑**

```bash
S=/home/develop-back/backup-databak.sh
ls -l "$S"
echo "18138753545c545b5d2faaa1f3c9b8959a0323be932f72168bf80f8c4aec88cc  $S" \
  | sha256sum -c - && "$S" --stdout
find /data-bak/water-erp/minio -type f | wc -l
```

Expected: 第一行 `-rwx------ 1 root root …`；第二行 `/home/develop-back/backup-databak.sh: 成功`（英文环境印 `OK`）——步骤 1 那边的指纹在这里再核一遍，对不上（`FAILED`／`失败`）就不往下跑。之后几行是备份输出，末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒`；最后一行的个数等于 N（MinIO 上现在的对象数，另有别的桶时把各桶加起来；只会比 Task 4 那时的数多）。拷 MinIO 那几 GB 的时候有一段没有输出；「开始备份」后面多一个空行不算问题（生产首跑在屏幕上有一个，写日志的那一轮没有）。出现「备份失败｜…」，或者末行带着「没备份：附件目录」就停下贴输出：`/data/water-erp/api-uploads` 应该在（Task 3 步骤 7 建的目录，生产自写的附件当时就拷进去了，发版以后还在往里写）。

- [ ] **Step 4: 加定时**

```bash
(
set -e
systemctl is-enabled crond; systemctl is-active crond
CMD='/home/develop-back/backup-databak.sh'
CMD="$CMD >> /var/log/water-erp-backup.log 2>&1"
E=$(mktemp)
CUR=$(LC_ALL=C crontab -l 2>"$E") || {
    grep -q 'no crontab for' "$E" && CUR='' || {
        echo "读不出现在的定时任务——没动它。报错是："
        cat "$E"; rm -f "$E"; exit 1; }
    }
rm -f "$E"
KEEP=$(printf '%s\n' "$CUR" | grep -v 'backup-databak\.sh' || true)
{ [ -z "$KEEP" ] || printf '%s\n' "$KEEP"
  echo "10 4 * * * $CMD"; } | crontab -
crontab -l
)
```

Expected: 头两行是 `enabled`、`active`——哪一个不是，块自己就停在那一句，定时任务没动（crond 没开的话先 `systemctl enable --now crond`，再做一遍）；然后印出现在的全部定时任务——原来的都在，末尾多出一行，内容是 `10 4 * * * /home/develop-back/backup-databak.sh >> /var/log/water-erp-backup.log 2>&1`。重复执行也不会多出相同的一行：先把原有的备份那一行去掉、再写回，别的定时任务原样留着（原来没有定时任务也行）。出现「读不出现在的定时任务——没动它」：读现有的定时任务时出了别的错（不是「没有定时任务」那一种），这时一个字没写进去，把输出贴回来。

这一行不用写 PATH：定时任务默认的 PATH（`/usr/bin:/bin`）里没有 docker（生产在 `/usr/local/bin`），脚本自己把它补进去。输出追加进同一个日志文件：开头两行也落在里面，一轮完整的备份是 6 行（生产 12-17 照定时任务的环境试跑实测：六行，增量一轮 1 秒）。

加完立刻照定时任务的环境再跑一次（环境变量清空，只留 cron 给的那几个；命令就是定时那一行里的 `$CMD`），不用等到第二天才知道它自己跑不跑得通：

```bash
CMD='/home/develop-back/backup-databak.sh'
CMD="$CMD >> /var/log/water-erp-backup.log 2>&1"
env -i HOME=/root LOGNAME=root SHELL=/bin/bash PATH=/usr/bin:/bin \
  /bin/bash -c "$CMD"
echo "rc=$?"
tail -6 /var/log/water-erp-backup.log
```

Expected: 屏幕上只有 `rc=0`；日志最后 6 行是一轮完整的备份——「开始备份」「日志写入」「MinIO 镜像」「私钥目录」「附件目录」「备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒」。附件目录不在时第 5 行是「跳过｜附件目录…」、末行带「没备份：附件目录」。

第二天 04:10 之后执行 `tail -6 /var/log/water-erp-backup.log`：第一行「开始备份」的时间是当天 04:10，末行是「备份完成｜…」——上一条是照着定时任务的环境手工跑的，这一条确认定时任务自己确实触发了；不是就把那几行贴回来。

以后看这份日志只看末行：带「没备份：附件目录」是 `/data/water-erp/api-uploads` 不在；「备份失败｜…」按那句话查。其中「上一轮备份还没结束」连续出现，是有备份容器卡住、占着锁，用 `docker ps --filter ancestor=minio/minio:latest --format '{{.ID}}\t{{.Names}}\t{{.Command}}\t{{.Status}}'` 找出 `water-erp-be-minio` 以外的那一行，`docker rm -f <它的 ID>`。发版带上 Task 8 以前，这套备份没有告警，失败只有日志里这一行；带上以后失败会另给管理员发站内待办。

- [ ] **Step 5（可选）: 核对备份盘上的内容**

只读：备份盘按只读挂进容器，不往生产 MinIO 里写任何东西。逐个对象核对——生产上每个对象在备份盘上有没有一份、大小是否相同、内容是否一致（小对象拿生产上的校验值比，多段上传的大对象从 MinIO 读回来算）。2026-12-17 在开发机上用同一个镜像对着真的 MinIO 试过九种情形（刚备份完、备份之后又新传、备份里一个被截短、一个大小没变内容变了、多段上传的那个变了、生产上的桶没了、备份盘上是空的、备份盘上没有这个目录、MinIO 连不上）；生产上没跑过，第一次跑把输出贴回来。

```bash
(
E=/home/develop-back/.env.backend
getv() { sed -n "s/^$1=//p" "$E" | tail -n 1 | tr -d '\r' \
  | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"; }
export MINIO_ACCESS_KEY="$(getv MINIO_ACCESS_KEY)"
export MINIO_SECRET_KEY="$(getv MINIO_SECRET_KEY)"
[ -n "$MINIO_ACCESS_KEY" ] && [ -n "$MINIO_SECRET_KEY" ] \
  || { echo "读不到 MinIO 的账号或口令——停在这里"; exit 1; }
docker run --rm -i --network host -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY \
  -v /data-bak/water-erp/minio:/backup:ro \
  --entrypoint sh minio/minio:latest <<'EOF'
mc alias set src http://127.0.0.1:9000 \
  "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null ||
  { echo "连不上 MinIO，或账号、口令不对——核对没做成"; exit 1; }
mc ls --recursive --json src/water-erp >/tmp/objs 2>/tmp/err ||
  { echo "列不出生产上的对象——核对没做成"; head -n 3 /tmp/err; exit 1; }
same=0 new=0 size=0 bad=0 big=0 unk=0
while IFS= read -r l; do
    case "$l" in *'"status":"success"'*'"type":"file"'*) ;;
        *) unk=$((unk + 1)); continue ;;
    esac
    n=${l#*\"key\":\"}; n=${n%%\"*}
    s=${l#*\"size\":}; s=${s%%,*}
    e=${l#*\"etag\":\"}; e=${e%%\"*}
    f=/backup/water-erp/$n
    case "$n" in *\\*)
        unk=$((unk + 1)); echo "名字带转义字符，没核：$n"; continue ;;
    esac
    [ -f "$f" ] || { new=$((new + 1)); continue; }
    if [ "$(wc -c <"$f")" != "$s" ]; then
        size=$((size + 1)); echo "大小对不上：$n"; continue
    fi
    case "$e" in
        *-*) want=$(mc cat "src/water-erp/$n" 2>/tmp/err </dev/null | md5sum)
             if [ -s /tmp/err ]; then
                 unk=$((unk + 1)); echo "读不回来：$n"; continue
             fi
             big=$((big + 1)) ;;
        *)   want="$e  -" ;;
    esac
    [ "$(md5sum <"$f")" = "$want" ] && same=$((same + 1)) ||
        { bad=$((bad + 1)); echo "内容对不上：$n"; }
done </tmp/objs
echo "生产上的对象：$((same + new + size + bad + unk))"
echo "与备份盘上的一致：$same（其中多段上传、读回来核的：$big）"
echo "备份盘上没有：$new（上一次备份之后新传的）"
echo "大小对不上：$size"
echo "内容对不上：$bad"
echo "没核成：$unk"
[ "$((size + bad + unk))" = 0 ] || exit 1
[ "$same" != 0 ] || [ "$((same + new + size + bad + unk))" = 0 ] || {
    echo "与备份盘上一致的一个都没有——核对没做成"
    echo "备份盘上是空的，或者 /data-bak 挂的不是备份那块盘"
    exit 1
}
EOF
echo "核对退出码: $?"
)
```

Expected: 末行「核对退出码: 0」，它前面六行依次是「生产上的对象：N」「与备份盘上的一致：M（其中多段上传、读回来核的：K）」「备份盘上没有：N−M（上一次备份之后新传的）」「大小对不上：0」「内容对不上：0」「没核成：0」。白天做「备份盘上没有」会有几十个，是上一次备份（04:10）之后新传的，不算问题，下一次备份会补上；想看它是 0，先跑一遍 `/home/develop-back/backup-databak.sh --stdout`，紧跟着做这一块。后三项哪个不是 0、或末行是「核对退出码: 1」：前面几行点名了是哪几个对象，停下贴输出——坏的只是备份盘上那一份，生产上那份没事；补的办法是把点名的文件从备份盘上删掉，再备份一遍（下一轮只重拷大小不同的）。「与备份盘上一致」是 0 而生产上有对象，这一块自己停下（「与备份盘上一致的一个都没有——核对没做成」、「核对退出码: 1」）：备份盘上是空的，或者 `/data-bak` 挂的不是备份那块盘，先查这个。

别拿 `mc diff` 代替这一步：它只比有没有、大小是否相同，大小没变的内容差异看不出来（2026-12-17 用同一个镜像的 mc 试过，桶与桶之间、桶与目录之间都是这样）。镜像里没有 `grep`、`sed`、`find`，所以这一段只用 `sh` 自己和 `wc`、`md5sum`。

这里原来是一段「还原演练」：要在生产 MinIO 里建一个临时桶、把备份拷进去、删掉。它把「比对没做成」也报成「差异行数: 0」；中途断线时临时桶留在生产里，从第二天起被每轮备份再拷一份。2026-12-17 末尾评审指出，换成了上面这一块。

- [ ] **Step 6（可选，只在出事时用）: 真出事时怎么还原**

备份盘上有四样：MinIO 全部桶的对象（`/data-bak/water-erp/minio/`）、管理方私钥目录（`api-data/`）、接口容器的附件目录（`api-uploads/`）、编排与 env 两份副本（`config/`）。还原的前提是两块盘都挂着、MinIO 在运行——数据盘上的目录空了或坏了、旧数据卷还在的话，先照 Task 4 步骤 10b 切回旧数据卷。动之前先停写入方（Task 4 步骤 2 那一块），免得一边还原一边有人写；还原完照 Task 4 步骤 9 起来。

备份的只有对象：桶的策略、生命周期这类配置不在备份里。备份每天 04:10 做一次，还原回来的是那一次的样子，之后传的没有。数据库不在这套备份里（见 `docs/db-backup.md`）。下面两块 2026-12-17 在开发机上用真的 MinIO 试过（桶整个没了、桶里只剩一个错的、再多一个新传的、备份盘上是空的、备份盘上没有这个目录、MinIO 连不上）；没在生产上做过，第一次做每块都把输出贴回来。

**① MinIO 的对象。** 备份盘按只读挂进容器：

```bash
(
E=/home/develop-back/.env.backend
getv() { sed -n "s/^$1=//p" "$E" | tail -n 1 | tr -d '\r' \
  | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"; }
export MINIO_ACCESS_KEY="$(getv MINIO_ACCESS_KEY)"
export MINIO_SECRET_KEY="$(getv MINIO_SECRET_KEY)"
[ -n "$MINIO_ACCESS_KEY" ] && [ -n "$MINIO_SECRET_KEY" ] \
  || { echo "读不到 MinIO 的账号或口令——停在这里"; exit 1; }
docker run --rm -i --network host -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY \
  -v /data-bak/water-erp/minio:/backup:ro \
  --entrypoint sh minio/minio:latest <<'EOF'
mc alias set src http://127.0.0.1:9000 \
  "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null ||
  { echo "连不上 MinIO，或账号、口令不对——没还原"; exit 1; }
mc ls --recursive /backup/water-erp >/tmp/bobjs 2>/tmp/berr ||
  { echo "读不到备份盘上的 water-erp 目录——没还原"
    head -n 3 /tmp/berr; exit 1; }
[ -s /tmp/bobjs ] || { echo "备份盘上一个对象都没有——没还原"; exit 1; }
mc mb --ignore-existing src/water-erp >/dev/null
mc mirror --overwrite /backup/water-erp src/water-erp >/dev/null; rc=$?
[ "$rc" = 0 ] || {
    echo "还原没做完（mc 的退出码是 $rc）——把上面的报错贴回来"; exit 1; }
echo "备份盘上的对象已写回 water-erp 桶（$(wc -l </tmp/bobjs) 个）"
EOF
echo "还原退出码: $?"
)
```

Expected: 「备份盘上的对象已写回 water-erp 桶（N 个）」「还原退出码: 0」，N 是备份盘上的对象数（生产上 12-17 傍晚是八百多个）。同名的对象被备份盘上那份盖掉；生产上有、备份盘上没有的（备份之后新传的）留着不动。「备份盘上一个对象都没有——没还原」或「读不到备份盘上的 water-erp 目录——没还原」（都是「还原退出码: 1」）：备份盘是空的或者挂错了，生产没被动过，先查 `/data-bak`；别的「还原退出码: 1」：上面有 mc 的报错，停下贴输出。做完接着做步骤 5 的核对，应当全部一致、「备份盘上没有」是 0。

**② 附件目录与私钥目录：**

```bash
(
mountpoint -q /data || { echo "/data 没挂上——停在这里"; exit 1; }
mountpoint -q /data-bak || { echo "/data-bak 没挂上——停在这里"; exit 1; }
B=/data-bak/water-erp
U=/data/water-erp/api-uploads
K=/home/develop-back/data/api-data
for d in api-uploads api-data; do
    [ -d "$B/$d" ] || { echo "备份盘上没有 $B/$d——停在这里"; exit 1; }
done
mkdir -p "$U" "$K" || { echo "建不出 $U 或 $K——停在这里"; exit 1; }
cp -a "$B/api-uploads/." "$U/" || { echo "附件拷不回去——停在这里"; exit 1; }
cp -a "$B/api-data/." "$K/" || { echo "私钥目录拷不回去——停在这里"; exit 1; }
for p in "api-uploads|$U" "api-data|$K"; do
    src=$B/${p%%|*}; dst=${p#*|}
    miss=$( cd "$src" && find . -type f ! -exec cmp -s {} "$dst/{}" \; -print )
    [ -z "$miss" ] || { echo "这些文件拷回去以后对不上：$miss"; exit 1; }
done
echo "附件、私钥目录都拷回去了，与备份盘上的一致"
)
```

Expected: 末行「附件、私钥目录都拷回去了，与备份盘上的一致」。只增不删：原位上已有的文件不删，备份盘上有的都拷回去并逐个比对。出现「…停在这里」或「这些文件拷回去以后对不上」，把输出贴回来。

**③ 编排与 env。** `/data-bak/water-erp/config/` 里的两个文件，部署目录整个没了才用得上：手工 `cp -p` 回 `/home/develop-back/`，权限照备份那份的。

---

### Task 6: 仓库同步与文档（Task 4 核对通过之后；执行者做）

**状态：已于 2026-12-17 做完。** 实际做法与这里不同的地方、验证结果，见文末执行记录「Task 6 做完」。

**Files:**
- Modify: `backend/docker-compose.backend-run.yml`
- Modify: `.dockerignore`
- Modify: `scripts/release/_lib.sh`、`scripts/release/release.selftest.sh`（`dockerignored()` 抄着 `.dockerignore` 的排除规则，`.dockerignore` 里的注释要求改那两处时这里跟着改）
- Modify: `backend/.dockerignore`（`backend/setup_backend.sh` 第 1 步拷到仓库根用的副本，与仓库根那份逐字相同）
- Modify: `backend/README.md`、`docs/db-backup.md`、`CLAUDE.md`
- Modify（仓库外）: `~/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml`

- [ ] **Step 0: 变基**

动手前先把本分支变基到当时的 main：2026-12-16 起仓库编排里多了同事加的 `score-template-backfill` 服务，在旧底稿上改会冲突。对着 `origin/main` 变基，本地的 `main` 是别的工作区在用的，不动它。变基会改提交号——之前报给别的会话的提交号要在变基后重报。

- [ ] **Step 1: 同步仓库编排 `backend/docker-compose.backend-run.yml`**

仓库编排里没有 `ai-worker` 服务（生产上有，所以生产编排不能拿仓库版整份覆盖）；两处要改的行与生产上一致：`api` 的 `volumes:` 列表里 `- ./data/api-data:/app/apps/api/.data` 一行、`minio` 的 `volumes:` 里 `- water-erp-be-minio-data:/data` 一行。

在 `backend/` 下照生产的改法改两处，`F` 指这份文件，结果与生产上一致。这几行自己不留备份，动手前另留一份原文件。

- 接口容器的 `uploads/`：把 Task 3 步骤 7 主段里改编排的那几行原样跑一遍，**只到「加完恰好一行」那道核对**——先核「编排里已经有附件挂载这一行就停」，再是 `L1=…` 那一行和紧跟着的检查，后面的 `L2=…`、`N1=…`、`N2=…` 三行、`sed -i …` 那条语句（带续行），以及它后面那个 `if [ "$(grep -cF -- "$L2" "$F")" != 1 ]`。主段再往下的 `docker-compose … config --quiet || { cp -p "$B" "$F"; … }` 不跑：加载不了时它会把编排改回原样，而在这个目录里加载必然失败（原因见下）。结果：`./data/api-data` 那行下面多两行说明和 `- /data/water-erp/api-uploads:/app/apps/api/uploads`，与生产编排里的三行逐字相同（说明行里的日期写的是 2026-12-16，生产上就是这三个字，照抄）。
- MinIO：把 Task 4 步骤 7 的整段跑一遍，只把 `cd /home/develop-back` 那一行换成 `cd` 到仓库的 `backend/`。旧的 `- water-erp-be-minio-data:/data` 换成两行说明、注释掉的旧行、`- /data/water-erp/minio:/data`。说明行里的日期是 2026-12-17，生产上就是这一天做的，不用改；仓库这份里那四行与生产编排里的逐字相同。

**整段会停在「编排加载不了——停在这里」，在仓库这份和桌面拷贝上都是预期的。** 段里的 `docker-compose -f "$F" config --quiet` 要求同目录有 `.env.backend`：仓库里没有这个文件（不进 git），桌面拷贝那个目录里存的文件名是 `env.backend`（没有点）。停在那一句的时候 MinIO 那几行已经改进去了（上面几行的 `diff` 看得到），不用重跑这一段。加载这一道另外核：把编排拷进一个临时目录、放一个空的 `.env.backend`，在里面跑一遍 `config --quiet`；改之前留底的那一份照样过一遍作对照——对照组也不过，说明是环境的事，不是改坏了。下面的路径都相对 `water-erp/`。

```bash
D=$(mktemp -d /tmp/t6cfg.XXXXXX)
cp backend/docker-compose.backend-run.yml "$D/"
: > "$D/.env.backend"
(cd "$D" && docker-compose -f docker-compose.backend-run.yml config --quiet); echo "rc=$?"
```

Expected: `rc=0`。`$D` 是 `/tmp/t6cfg.` 加六个随机字符的临时目录（里面是编排的一份拷贝和一个空文件），用完删掉；对照组换留底的那一份再拷一次、再跑最后一行。

那一块会在 `backend/` 下留一个备份 `docker-compose.backend-run.yml.bak-minio`：挪走，不进仓库。

不另起 `volumes:` 段——`api` 已经有，重复的键会让编排加载失败。顶层 `volumes:` 里的 `water-erp-be-minio-data` 声明留着。

- [ ] **Step 2: 桌面拷贝同步**

对 `~/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml` 在它所在的目录下把上面两处再各跑一遍（`F` 指这份文件；它不在 git 里，动手前先留一份原文件）。同样会停在「编排加载不了」，加载这一道同样在临时目录里核。跑完那个目录里会多一个备份 `docker-compose.backend-run.yml.bak-minio`，同样挪走。

桌面拷贝做完只在这两处与生产一致。它是 11-10 存的；生产上的编排 11-17 还动过（Task 3 步骤 7 留下的那份备份的修改时间就是那一天），比这份拷贝少 237 字节——差在哪里没核过（生产那份的全文没有拿到开发机上比）。要不要从生产整份拷一份回来，等用户定。

- [ ] **Step 3: 验证两份编排**

Run（在 `water-erp/` 下）:
```bash
python3 -I -c '
import sys, yaml
for p in sys.argv[1:]:
    s = yaml.safe_load(open(p, encoding="utf-8"))["services"]
    print(p); print("  minio:", s["minio"]["volumes"]); print("  api:  ", s["api"]["volumes"])' \
  backend/docker-compose.backend-run.yml "/home/asus/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml"
```
Expected: 两份的 `minio` 都是 `['/data/water-erp/minio:/data']`；`api` 都含 `/data/water-erp/api-uploads:/app/apps/api/uploads`。另外逐字核一遍那七行（Task 4 步骤 7 的四行、Task 3 步骤 7 的三行）在两份里都有、各自紧挨着；`api` 的 `.data` 挂载和顶层的卷声明都还在；没有别的服务挂着旧数据卷。

- [ ] **Step 4: `.dockerignore` 排除 `apps/api/uploads`**

在「运行时数据/日志目录」那一块后面加：

```
# 项目管理附件的本地主轨（开发机上近 1GB 真实文件）：运行时数据，不进镜像（2026-12-17）
# ⚠ 只排除这一层：apps/api/src 下的上传模块源码不受影响（带斜杠的写法只从仓库根算起）
apps/api/uploads
```

- [ ] **Step 5: 验证排除生效**

构建上下文是仓库的 `water-erp/`，下面的命令都在这个目录下跑。隔离工作区里没有 `apps/api/uploads`（没提交的上传文件只在主检出里），先放一个临时文件 `apps/api/uploads/project-management/x.pdf`，试完删掉。

先在改 `.dockerignore` 之前跑一遍作对照——这一遍要建得出镜像，后面「建不出来」才说明是排除生效：

```bash
printf 'FROM alpine:3.20\nCOPY apps/api/uploads/ /x/\n' \
  | docker build --no-cache --progress=plain -t water-erp-tmp-ignore-probe \
  -f - . 2>&1 | tail -3
docker rmi water-erp-tmp-ignore-probe
```
Expected: `tail` 的三行是导出镜像的行（其中有 `naming to docker.io/library/water-erp-tmp-ignore-probe:latest done`）；`docker rmi` 输出 `Untagged: …`。

改完 `.dockerignore` 再跑：

```bash
printf 'FROM alpine:3.20\nCOPY apps/api/uploads/ /x/\n' | docker build --no-cache --progress=plain -f - . 2>&1 | tail -3
```
Expected: 最后一行 `ERROR: failed to build: … "/apps/api/uploads": not found`（目录被整体排除，上下文里没有它；这一次构建失败，不出镜像）。

再拿后端上传模块的源码目录作对照，确认排除的只是那一个目录：

```bash
printf 'FROM alpine:3.20\nCOPY apps/api/src/upload/ /x/\n' \
  | docker build --no-cache --progress=plain -t water-erp-tmp-ignore-probe \
  -f - . 2>&1 | tail -3
docker rmi water-erp-tmp-ignore-probe
```
Expected: 与改之前那个对照一个样子——`tail` 的三行是导出镜像的行，`docker rmi` 输出 `Untagged: …`。试完核对没留下临时镜像（`docker images -f dangling=true` 的条数与试之前相同），临时文件已删。

- [ ] **Step 6: 发布脚本里抄的那份规则跟着改**

`scripts/release/_lib.sh` 的 `dockerignored()` 抄着 `.dockerignore` 的排除规则，出包预检（`10-pack-preflight.sh` 第 3 步）拿它判「没提交的文件会不会进镜像」。`.dockerignore` 加了 `apps/api/uploads`，这里要跟着加，否则两处规则对不上。先在 `scripts/release/release.selftest.sh` 里加判断、看着它们红：第 4 节加六条（排除的三种——深层路径、路径带空格；不排除的三种——名字带前缀的别的目录、别的模块下的 `api/uploads`、`apps/api/src/upload`），「6 附」加三条真跑 `10-pack-preflight.sh` 的（没提交的 `apps/api/uploads/…` 放行；没提交又没被排除的文件照旧停；停下时点名那个文件）。再在 `dockerignored()` 里加一行 `case "$p" in apps/api/uploads/*) return 0 ;; esac`，排在「路径里带空白」那一行前面（docker 不看空格），跑到绿。

Run（在 `water-erp/` 下）:
```bash
bash scripts/release/release.selftest.sh
```
Expected: `自测通过`，失败 0 项（2026-12-17：233 项）。自测自己会造假的 docker、docker-compose，真跑脚本的那两段先核 PATH 上排第一的是假的。

- [ ] **Step 6b: `backend/.dockerignore` 跟上**

`backend/.dockerignore` 是 `backend/setup_backend.sh` 第 1 步拷到仓库根用的副本（整份覆盖），之后构建看的就是它。它落后于仓库根那份：缺 11-10 加的 `*.tar` 那一块，也没有刚加的 `apps/api/uploads`——一跑那个脚本，这两条规则就被换回旧的。把仓库根那份原样拷过去，两份逐字相同；`scripts/release/release.selftest.sh` 第 4 节末尾加一条「两份逐字相同」的判断（先看着它红，再拷过去变绿；变异核对：去掉任一行、多一个空格或空行都要红）。此后改 `.dockerignore` 两处一起改。

Run（在 `water-erp/` 下）:
```bash
bash scripts/release/release.selftest.sh
```
Expected: `自测通过`，失败 0 项（2026-12-17：234 项，比步骤 6 多的一条是这一条）。

- [ ] **Step 7: 文档**

- `backend/README.md`「一、目录结构」加 `backup-databak.sh` 一行；「五、要点与注意」加第 10 条「生产存储布局（2026-12-17 上线）」：接口容器的 `uploads/` 与 MinIO 在生产都挂在数据盘 `/data/water-erp/`，`/data` 没挂上时 Docker 不启动，备份脚本 `backend/backup-databak.sh` 每天 04:10 写 `/data-bak`；详见设计文档与本手册。同一条里写明：生产机上的编排以生产机上的文件为准，要加新服务只把那一段加进去，不拿仓库版整份覆盖；停、起、重建容器在编排目录下做（项目名 `develop-back`，`up` 带出几行 `WARN … not created for project` 属正常）；`stop api` 要等满 10 秒、接口是 `Exited (137)`，属现状；`.dockerignore` 有两份（仓库根、`backend/`），改一处要两处一起改。
- `backend/README.md`「三」第 5 条（`score-template-backfill` 那一条，2026-12-16 加的）原写着「先把仓库版 compose 拷过去（diff 确认后覆盖）」：改成进接口容器直接跑，不改编排（2026-12-17 发版后生产上就是这么做的）。两个脚本都在镜像里（`scripts/`、`knowledge-seeds/` 随 `COPY apps/api/` 打进去，`tsx` 装着），库连接继承接口容器的（生产直连金仓；仓库版把连库地址写成开发机的 postgres，本来也对不上）。README 里写这段命令和三点说明：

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

  ①第二条是走 HTTP 调接口的，地址取 `API_ORIGIN`（缺省 localhost:4001，在接口容器里正好是它自己）——显式传，不靠环境里有没有这个键。②第二条默认用种子管理员账号和种子口令，在生产登不上（12-17 实录 401）：要带上生产上的管理员账号与口令；`read` 进来的变量要 `export`——`-e` 只写名字时 docker 从自己的环境里取，没导出的带不进容器（开发机上用一次性容器试过）；口令不进 shell 历史、不出现在命令行里；它会顶掉该账号在 :3005 的会话，挑没人在用的时候跑。③`--force` 是同名文件先删后传，传完是「解析中」，要等分析进程和向量服务处理完才生效（脚本打印的分块数是 `?` 属正常）。

  同时把那句提醒改对：拿仓库版整份覆盖仍然不行——原因不再是数据盘的挂载（仓库版已经同步），而是仓库版把连库地址写成开发机的 postgres、没有 `ai-worker`：覆盖以后接口连不上库，发版脚本的 `up -d api ai-worker` 也会因为没有这个服务而失败。
- `docs/db-backup.md` 第 40 行那条「MinIO 文件不在本备份内」后面补一句：生产上另由 `backend/backup-databak.sh` 每天 04:10 把 MinIO 全部桶、管理方私钥目录、接口容器的附件目录镜像到备份盘 `/data-bak/water-erp/`（装在生产部署目录；不备份数据库）。
- `CLAUDE.md` 在「运维环境变量（2026-07 production hardening）」列表里加一条「**生产存储布局（2026-12-17 上线）**」：vdc 挂 `/data`（MinIO 数据与接口容器 `uploads/` 都在上面）、vdb 挂 `/data-bak`（每日备份，`backend/backup-databak.sh`）、`docker.service` 有 `RequiresMountsFor=/data`、`apps/api/uploads` 不进镜像（发布脚本 `dockerignored()` 同步；`backend/.dockerignore` 是 `setup_backend.sh` 用的副本，两份须逐字相同）、设计文档与手册的路径。同一条里写明：生产上停起、重建容器都在 `/home/develop-back` 下做（编排项目名 `develop-back`；`docker-compose` 的 `stop`、`up` 都按项目名找容器，`up` 带出几行 `WARN … not created for project` 属正常；`stop` 之后接口是 `Exited (137)`，等满 10 秒被强制终止）；生产机上的编排以生产机上的文件为准，不拿仓库版整份覆盖。用 Bash 改（python 定位到「pnpm db:backup / db:restore」那一条后面插入）。

- [ ] **Step 8: 提交**

在仓库根（工作区的根目录）下：

```bash
git add water-erp/backend/docker-compose.backend-run.yml water-erp/.dockerignore \
  water-erp/backend/README.md water-erp/docs/db-backup.md CLAUDE.md
git add water-erp/scripts/release/_lib.sh water-erp/scripts/release/release.selftest.sh
git commit -m "chore(backend): 生产存储布局同步——MinIO 与附件目录挂数据盘、镜像排除开发机上传文件"
```

步骤 6b 另起一个提交（`water-erp/backend/.dockerignore`、`water-erp/backend/README.md`、`water-erp/scripts/release/release.selftest.sh`、`CLAUDE.md` 四个文件）。

CLAUDE.md 若被钩子或守卫改动，单独核对后再并入同一提交。

---

### Task 7: 收尾（之后做）

- [ ] **Step 1: 删旧数据卷（稳定运行 7 天以后；最早 2026-12-24）**

迁移是 2026-12-17 做的。顺序是**先改编排、后删卷**：编排里那两行说明和顶层的卷声明要是留着，删卷以后照说明去「回退」、或者哪一次 `up` 让 docker-compose 按声明再建出一个空的同名卷，MinIO 就对着空目录启动——看起来文件全没了，新传的还写进空卷。要删的是迁移前的数据在这台机器上的最后一份原件，动手之前先核四样：MinIO 在新位置上跑着、没有容器在用旧卷、每天的备份是好的、生产上的对象数不大于备份盘上的文件数；日期不到 2026-12-24，第三块自己就不往下走。

三块都是 2026-12-17 补的，在开发机上用假的 docker 试过（② 对着仓库里的编排和一份照生产现状造的编排各走一遍，编排能不能加载由真的 docker-compose v2.24.7 判；情形与变异见执行记录「末尾评审与修复」），生产上没做过，第一次做每一块都把输出贴回来。

**① 只读核对：**

```bash
date '+%F'
docker inspect -f '{{.State.Status}}  {{.State.StartedAt}}' water-erp-be-minio
docker inspect water-erp-be-minio --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker ps -a --filter volume=water-erp-be-minio-data \
  --format '{{.Names}}' | wc -l
tail -1 /var/log/water-erp-backup.log
docker exec -i water-erp-be-minio sh <<'EOF'
mc alias set chk http://127.0.0.1:9000 \
  "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc du chk/water-erp
mc alias rm chk >/dev/null
EOF
```

Expected: 日期不早于 2026-12-24；`running`，启动时间在 2026-12-17 之后（中间重建过不要紧，看下一行）；挂载只有一行 `/data/water-erp/minio -> /data`；`0`（没有容器在用旧数据卷）；日志末行以当天的「`[日期 04:10:..] 备份完成｜MinIO 对象 N｜`」开头；`mc du` 的对象数不大于 N（N 是备份盘上的文件数，只增不删，所以只多不少）。哪一条不是这样，停在这里贴输出。

**② 先改编排（整段一起粘贴）。** 把旧卷那 5 行删掉——MinIO 那里的两行说明（第二句新旧两种措辞都认）、注释掉的旧卷那一行，顶层卷声明的两行。这几行不是预期的样子（多了、少了、改过字）就停，把相关的那几行连行号列出来，编排不动；过了这一关才留一份备份（`.bak-volrm`），删完没删干净或者 docker-compose 加载不了就改回原样：

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
B=$F.bak-volrm
P1='# 2026-12-17 迁到数据盘。旧数据卷 water-erp-be-minio-data 保留作回退：'
P2='# 回退时删掉下一行开头的 #，给再下一行开头加上 #'
P3='# 有过新上传时不能只换行回退：照手册 Task 4 步骤 10b 把数据搬回去'
P4='# - water-erp-be-minio-data:/data'
P5='water-erp-be-minio-data:'
P6='name: water-erp-be-minio-data'
E="^[[:space:]]*(${P1}|${P2}|${P3}|${P4}|${P5}|${P6})\$"
docker-compose -f "$F" config --quiet \
  || { echo "现在的编排就加载不了——先不动它，把输出贴回来"; exit 1; }
if ! grep -qE "$E" "$F" && ! grep -q 'water-erp-be-minio-data' "$F"; then
    echo "编排里已经没有旧数据卷了——这一块做过了"; exit 0
fi
cnt() { grep -cE "^[[:space:]]*($1)\$" "$F" || true; }
show=0
[ "$(cnt "$P1")" = 1 ] || show=1
[ "$(cnt "($P2)|($P3)")" = 1 ] || show=1
for p in "$P4" "$P5" "$P6"; do
    [ "$(cnt "$p")" = 1 ] || show=1
done
[ "$(grep 'water-erp-be-minio-data' "$F" | grep -cvE "$E")" = 0 ] || show=1
if [ "$show" = 1 ]; then
    echo "编排里旧数据卷那 5 行不是预期的样子——停在这里，把输出贴回来："
    grep -nE "$E|water-erp-be-minio-data" "$F" || true
    exit 1
fi
if [ -e "$B" ]; then
    cmp -s "$B" "$F" || {
        echo "已经有一份 $B，和现在的编排对不上——停在这里"; exit 1; }
else
    cp -p "$F" "$B" || { echo "备份没做成——停在这里"; exit 1; }
fi
grep -vE "$E" "$F" >"$F.new" \
  || { echo "改编排出错——停在这里"; exit 1; }
cat "$F.new" >"$F" && rm -f "$F.new"
if grep -qE "$E" "$F" || grep -q 'water-erp-be-minio-data' "$F"; then
    cp -p "$B" "$F"
    echo "编排里没能把那 5 行删干净——已改回原样，把输出贴回来"; exit 1
fi
docker-compose -f "$F" config --quiet \
  || { cp -p "$B" "$F"
       echo "改完编排加载不了——已改回原样，把输出贴回来"; exit 1; }
echo "编排已改：旧数据卷那 5 行删掉了"
diff "$B" "$F" || true
)
```

Expected: 「编排已改：旧数据卷那 5 行删掉了」，其后 `diff` 列出 5 行以 `<` 开头的（被删的那 5 行）。出现「…停在这里」的任何一句，把输出贴回来（这时编排没动）。重做这一块会停在「编排里已经没有旧数据卷了」，编排不再变。

**③ 最后才删卷（整段一起粘贴）。** 日期不到 2026-12-24 不往下走；①里能由命令核的几样在这里再核一遍（外加编排里已经没有旧卷那几行），哪一样不过就不删；重复执行时第二遍是「旧数据卷已经不在了」，无害：

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
V=water-erp-be-minio-data
[ "$(date '+%F')" \> 2026-12-23 ] \
  || { echo "还没到 2026-12-24——旧数据卷留到那时候再删"; exit 1; }
[ "$(docker ps -a --filter volume="$V" --format '{{.Names}}' | wc -l)" = 0 ] \
  || { echo "还有容器在用旧数据卷——停在这里，把输出贴回来"; exit 1; }
[ "$(docker inspect -f '{{.State.Running}}' water-erp-be-minio)" = true ] \
  || { echo "MinIO 没在运行——停在这里，把输出贴回来"; exit 1; }
docker inspect water-erp-be-minio \
  --format '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' \
  | grep -qx '/data/water-erp/minio' \
  || { echo "MinIO 挂的不是 /data/water-erp/minio——停在这里"; exit 1; }
if grep -q "$V" "$F"; then echo "编排里还写着旧数据卷——先做上一块"; exit 1; fi
last=$(tail -n 1 /var/log/water-erp-backup.log)
d0=$(date '+%F'); d1=$(date -d yesterday '+%F')
case "$last" in
    "[$d0 "*'] 备份完成｜'*|"[$d1 "*'] 备份完成｜'*) ;;
    *) echo "最近一轮备份不是今天或昨天完成的——停在这里；日志末行是："
       printf '%s\n' "$last"; exit 1 ;;
esac
if [ "$(docker volume ls --format '{{.Name}}' | grep -cx "$V")" = 0 ]; then
    echo "旧数据卷已经不在了"
    exit 0
fi
docker volume rm "$V" || { echo "删除失败——把输出贴回来"; exit 1; }
echo "旧数据卷已删除"
)
```

Expected: 末行「旧数据卷已删除」。出现「…停在这里」的任何一句，或者「还没到 2026-12-24」，把输出贴回来；这时卷没删。

**④ 仓库那份编排和桌面拷贝。** 当天把同样的 5 行删掉：照②的做法（两个目录里都没有 `.env.backend`，加载核对过不了——拷到临时目录、配一个空的再核，同 Task 6 步骤 1、2）。仓库那份改完提交；文档照步骤 3 同步。


- [ ] **Step 2: 重启前后核对（用户执行）**

第一次重启（2026-12-17 下午，Task 4 之前）已经做过，前后核对都符合预期：两块盘都挂着、`RequiresMountsFor=/data`、八个容器都自己回来、接口 `200` 带两条挂载、附件文件数重启前后都是 10（`erp-embed` 开机后两分钟显示 healthy 只是失败计数清零，不是好了，见执行记录）。以后再重启（同发版的时机：没有开评标在进行、没有 AI 分析在跑——重启会打断在跑的任务），照下面两块做。

重启前先记下底数（都是只读命令）：

```bash
for d in /data /data-bak; do
    mountpoint -q "$d" && echo "$d 挂着：$(findmnt -no SOURCE,FSTYPE "$d")" \
      || echo "$d 没挂上"
done
systemctl show docker -p RequiresMountsFor
docker ps -a --format '{{.Names}}\t{{.Status}}'
find /data/water-erp/api-uploads -type f | wc -l
```

Expected: 两行「挂着」——`/data 挂着：/dev/vdc1 xfs`、`/data-bak 挂着：/dev/vdb1 xfs`；`RequiresMountsFor=/data`（Docker 等 `/data` 挂上才启动，Task 3 步骤 6 加的）；八个容器都是 `Up`；文件数记下来。哪一行是「没挂上」，或者没有 `RequiresMountsFor=/data`：先别重启，把输出贴回来。

`findmnt` 一次只认一个挂载点：写成 `findmnt … /data /data-bak` 是空输出、退出码 1，看着像「没挂上」（12-17 实录）。也别改用 `-T`：对一个不是挂载点的目录，`-T` 会冒出它所在的文件系统。所以这里先用 `mountpoint` 判，再把 `findmnt` 的结果接在后面。

重启之后：

```bash
for d in /data /data-bak; do
    mountpoint -q "$d" && echo "$d 挂着：$(findmnt -no SOURCE,FSTYPE "$d")" \
      || echo "$d 没挂上"
done
systemctl is-active docker
docker ps -a --format '{{.Names}}\t{{.Status}}'
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/health
docker inspect water-erp-be-api --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker inspect water-erp-be-minio --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
find /data/water-erp/api-uploads -type f | wc -l
```

Expected: 两行「挂着」，和重启前一样；`active`；八个容器都 `Up`（它们重启后都会自己回来：后端六个是 `unless-stopped`，`erp-llm`、`erp-embed` 是 `always`，12-17 核过；`erp-embed` 过一阵会显示 `(unhealthy)`，是已知的假警报——健康检查探 8080、服务监听 8003——不算）；`200`；接口三行挂载（`/home/develop-back/data/api-data`、`/data/water-erp/api-uploads`、`/var/lib/water-erp-backup`——最后这条是 Task 8 步骤 2 加的只读挂载，Task 8 以前是两行）；MinIO 一行挂载（`/data/water-erp/minio -> /data`——MinIO 迁到数据盘是 12-17 下午的事，第一次重启在它之前，这一条要到下一次重启才第一次核到）；文件数不小于重启前的数。再到工作台打开一份以前传的附件，下载一个存在 MinIO 里的文件。

Docker 没起来：先看 `systemctl status data.mount docker`。`/data` 没挂上时 Docker 按设计不启动——把 `/data` 挂好（`mount /data`），再 `systemctl start docker`。

- [ ] **Step 3: 文档同步（执行者做）**

旧数据卷删掉以后，下面几处还写着「保留一周作回退」「编排里旧那一行留作注释」，都改成「已于（日期）删除，要回退只能从备份盘还原」：`CLAUDE.md`「生产存储布局」那一条里「旧卷保留一周作回退，编排里旧那一行留作注释」；`backend/README.md`「五」第 10 条里「回退 MinIO 的挂载分两种」那一条（旧卷已经不在，只留从备份盘还原那一条）；设计文档「迁移步骤」第 4、6 条和「回退」那一段；本手册 Global Constraints 那一条和 Task 4 步骤 7、10、10b 的前提（旧数据卷还在）各加一句「旧卷已于（日期）删除」。

- [ ] **Step 4: 更新记忆**

把 `minio-retention-and-prod-location.md` 改成迁移后的布局，索引行同步。

### Task 8: 备份失败站内告警与接口停机（发版前后做；用户执行）

**状态：待做（2026-12-21 写的，在开发机上用替身试过，生产上没做过）。** 设计：`docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md`。

两件事：

1. **备份失败了有人知道。** 每日备份的脚本每跑一轮写一份结果文件（系统盘 `/var/lib/water-erp-backup/last-run`），接口每 5 分钟读一次。备份失败、开始后超过 6 小时没跑完、超过 26 小时没有新的成功备份，就给每个在用的管理员账号发一条站内「待办」；之后的备份成功，这条待办自动办结。只走站内通知，没有短信、没有邮件。
2. **接口停得干净。** 接口收到停机信号后自己收尾退出：正常不到 1 秒，最迟 8 秒，退出码 0。发版、重建容器时不再等满 10 秒被强杀（`Exited (137)`）。

生产上一共六步，另有一小步收尾（步骤 7）是执行者做的。步骤 1、2 在发版前做，做完对现网没有影响（新脚本只是多写一个小文件；编排多一条挂载，接口容器不重建就不生效）。**前两步不做完不要发版**：接口读不到结果文件时这部分不工作、也不报错，要等到下一次改编排才会发现。步骤 3 发版，步骤 4、5 发版后核对，步骤 6 可选。都在后端机（`10.60.14.14`）上做，只有步骤 1 的第一块在开发机上。第一次做每一块都把输出贴回来。

- [ ] **Step 1: 换备份脚本**（脚本要写结果文件，指纹变了；顺带把自测也拷过去，在生产上跑一遍）

挑白天做，别赶在 04:10 前后（那一轮在跑的时候不换它）。开发机上，合回 main 之后：

```bash
(
set -e
SRC=/home/asus/桌面/ERP/water-erp/backend
cd "$SRC"
ls -l backup-databak.sh backup-databak.selftest.sh
sha256sum backup-databak.sh backup-databak.selftest.sh
D=root@10.60.14.14:/home/develop-back
scp backup-databak.sh "$D/backup-databak.sh.new"
scp backup-databak.selftest.sh "$D/backup-databak.selftest.sh.new"
)
```

Expected: 两个指纹依次是 `fc0b276408201948fee003301f23c4dbd3f3dd4048f80949287d421429840ef4`、`7c13046991d3b56321b4cedc03f1d00c7bce3e48cecb8a6b3177f4d373d5f241`——对不上就别拷，说明拿的不是这一次的文件。`scp` 没有报错。两个文件以 `.new` 结尾的名字落在生产的部署目录里，不在原位覆盖：正在跑的那一轮不受影响，传坏了也碰不到现在那一份。

生产上（root；整段一起粘贴）：

```bash
(
set -e
cd /home/develop-back
S=/home/develop-back/backup-databak.sh
T=/home/develop-back/backup-databak.selftest.sh
K=$S.bak-before-alert
[ -f "$S.new" ] && [ -f "$T.new" ] || {
    echo "没找到 $S.new 和 $T.new——没拷过来，或者这一块做过了"
    exit 1; }
[ -f "$S" ] || { echo "现在的 $S 不在——停在这里"; exit 1; }
A=fc0b276408201948fee003301f23c4dbd3f3dd4048f80949287d421429840ef4
B=7c13046991d3b56321b4cedc03f1d00c7bce3e48cecb8a6b3177f4d373d5f241
printf '%s  %s\n%s  %s\n' "$A" "$S.new" "$B" "$T.new" | sha256sum -c -
[ -e "$K" ] || cp -p "$S" "$K" || { echo "留底没做成——停在这里"; exit 1; }
chmod 700 "$S.new" "$T.new"
mv -f "$S.new" "$S"
mv -f "$T.new" "$T"
printf '%s  %s\n%s  %s\n' "$A" "$S" "$B" "$T" | sha256sum -c -
sha256sum "$K"
bash "$T"
"$S" --dry-run --stdout
"$S" --stdout
echo "---- 结果文件 ----"
cat /var/lib/water-erp-backup/last-run
ls -ld /var/lib/water-erp-backup /var/lib/water-erp-backup/last-run
)
```

Expected:

- 四行「`/home/develop-back/…: 成功`」（英文环境印 `OK`）：先是两个 `.new`，换上去以后再核一遍现在的两个。哪一行是 `FAILED` 就停在那里，这时什么都没换（文件传坏了，重拷）。
- `sha256sum "$K"` 是 `18138753545c545b5d2faaa1f3c9b8959a0323be932f72168bf80f8c4aec88cc`——生产上现在这一份（12-17 拷过去的那一版）的指纹，留的底就是它；不是这个数说明那之后有人换过脚本，贴回来。
- 自测的最后一行 `自测通过：187 项，失败 0 项`。自测只用临时目录和假的 docker、假的 mountpoint，不连真的 docker，不碰生产上任何目录，跑完临时目录自己删掉。不是「失败 0 项」就停在这里：新脚本已经换上去了，定时任务要到第二天 04:10 才用它，有时间处理（要换回旧的见本步末尾）。
- 干跑：每个动作一行 `[干跑] …`，末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 0 秒`（N、M 是备份盘上现有的数）。干跑什么都不落盘——锁文件、日志、结果文件都不写。
- 真跑：末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒`。附件与私钥两个目录现在是每轮整份重拷（上一轮拷了一半的文件这一轮补全），多花不了几秒。
- 结果文件七行，样子是：

  ```
  VERSION=1
  STATUS=OK
  STARTED_AT=2026-12-22T06:30:12Z
  FINISHED_AT=2026-12-22T06:30:13Z
  MINIO_OBJECTS=905
  ATTACHMENT_FILES=20
  SECONDS=1
  ```

  时刻是世界时（比北京时间早 8 小时）；三个数与末行的相同。最后两行 `ls`：目录 `drwxr-xr-x`、文件 `-rw-r--r--`，属主都是 root——接口容器里的进程不是 root，靠这两位的读权限读它。新脚本自己把这两位定成这样，不看当时的 umask；不是这样贴回来。
- 出现「备份失败｜…」：照那句话查，和以前一样。多了一句不算失败的话——「结果文件没写成：…」，这时备份照常做完、退出码 0，只是接口收不到结果；贴回来。

用不着的时候要换回旧脚本（旧脚本不写结果文件）：

```bash
(
set -e
cd /home/develop-back
cp -p backup-databak.sh.bak-before-alert backup-databak.sh
sha256sum backup-databak.sh
)
```

Expected: `18138753545c545b5d2faaa1f3c9b8959a0323be932f72168bf80f8c4aec88cc`。接口那边超过 26 小时见不到新的结果，会报一条「数据备份没有按时运行」；换回新脚本跑一轮就办结。

- [ ] **Step 2: 改生产编排**（接口加一条只读挂载；接口容器不动，发版时才带上）

整段一起粘贴。块先核现状：现在的编排能加载；附件挂载那一行恰好一行；两处说明各是认识的写法。再生成新文件、核新文件：那三行落在附件挂载那一行后面、结果文件的挂载全篇只有一处、能加载。都过了才留一份备份（`.bak-status`）、把新内容写回原文件（权限、属主不变）。哪一步不对就停，编排不动。现状是哪一种都对：MinIO 回退的说明是旧的一句（生产现在是这样）或新的一句；结果文件那三行还没有，或者已经加过——加过的做完不再变，重复跑也没事。编排里旧数据卷那几行已经删掉的（先做过 Task 7 步骤 1②）也认：这时 MinIO 的说明不用改，块只改附件挂载那一处。所以 Task 7 步骤 1② 和这一步先做后做都行。

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
N=$F.new-status
B=$F.bak-status
OLD2='      # 回退时删掉下一行开头的 #，给再下一行开头加上 #'
NEW2='      # 有过新上传时不能只换行回退：照手册 Task 4 步骤 10b 把数据搬回去'
D16='      # 项目管理附件的本地主轨与「完成项目」归档目录（2026-12-16）：'
D17='      # 项目管理附件的本地主轨与「完成项目」归档目录（2026-12-17）：'
U='      - /data/water-erp/api-uploads:/app/apps/api/uploads'
C1='      # 每日备份的结果文件（backup-databak.sh 写 '
C1="$C1/var/lib/water-erp-backup/last-run）："
C2='      # 接口每 5 分钟读一次，失败或没按时跑就给管理员发站内通知；只读挂载'
C3='      - /var/lib/water-erp-backup:/backup-status:ro'
cnt() { grep -cxF -- "$1" "$2" || true; }
quit() { rm -f "$N" "$N.three"; echo "$1——停在这里，把输出贴回来"; exit 1; }
docker-compose -f "$F" config --quiet || quit "现在的编排就加载不了（没动它）"
[ "$(cnt "$U" "$F")" = 1 ] || {
    echo "附件挂载那一行不是恰好一行——停在这里，把输出贴回来："
    grep -nF 'api-uploads:/app/apps/api/uploads' "$F" || true
    exit 1; }
[ "$(( $(cnt "$D16" "$F") + $(cnt "$D17" "$F") ))" = 1 ] || {
    echo "附件挂载的说明不是预期的写法——停在这里，把输出贴回来："
    grep -n '归档目录（2026-12-1' "$F" || true
    exit 1; }
# 编排里还有旧数据卷那几行时（Task 7 步骤 1② 没做），MinIO 的说明要是认识的写法
if grep -q 'water-erp-be-minio-data' "$F"; then OLDV=1; else OLDV=0; fi
[ "$OLDV" = 0 ] \
  || [ "$(( $(cnt "$OLD2" "$F") + $(cnt "$NEW2" "$F") ))" = 1 ] || {
    echo "MinIO 回退的说明不是预期的写法——停在这里，把输出贴回来："
    grep -nE '回退时删掉|有过新上传|water-erp-be-minio-data:/data' "$F" || true
    exit 1; }
awk -v o2="$OLD2" -v n2="$NEW2" -v d16="$D16" -v d17="$D17" -v u="$U" \
    -v c1="$C1" -v c2="$C2" -v c3="$C3" '
    function put() {
        if (want) { out[++n] = c1; out[++n] = c2; out[++n] = c3; want = 0 } }
    /^[^ \t#]/ { top = $0; sub(/:.*/, "", top); svc = "" }
    top == "services" && /^  [A-Za-z0-9_.-]+:[ \t]*$/ {
        s = $0; sub(/:[ \t]*$/, "", s); svc = substr(s, 3) }
    svc == "minio" && $0 == o2 { out[++n] = n2; next }
    svc == "api" && $0 == d16 { out[++n] = d17; next }
    want && ($0 == c1 || $0 == c2 || $0 == c3) { next }
    { put(); out[++n] = $0 }
    svc == "api" && $0 == u { want = 1; nu++; svc_u = svc }
    END {
        put()
        if (nu != 1 || svc_u != "api") exit 3
        for (i = 1; i <= n; i++) print out[i]
    }
' "$F" >"$N" || { rc=$?; quit "改不出来（awk 的退出码是 $rc）"; }
k=$(grep -nF -- "$U" "$N" | cut -d: -f1)
sed -n "$((k + 1)),$((k + 3))p" "$N" >"$N.three"
printf '%s\n' "$C1" "$C2" "$C3" | cmp -s - "$N.three" \
  || quit "结果文件那三行没落在附件挂载那一行后面"
if [ "$(grep -c 'backup-status' "$N")" != 1 ]; then
    echo "结果文件的挂载在全篇里不是恰好一处——停在这里，把输出贴回来："
    grep -n 'backup-status' "$N" || true
    rm -f "$N" "$N.three"; exit 1
fi
if cmp -s "$F" "$N"; then
    rm -f "$N" "$N.three"
    echo "编排已经是对的样子——这一块做过了（没动它）"
    exit 0
fi
docker-compose -f "$N" config --quiet \
  || quit "改完的编排加载不了（没动它）"
if [ -e "$B" ]; then
    cmp -s "$B" "$F" || {
        rm -f "$N" "$N.three"
        echo "已经有一份 $B，和现在的编排对不上——停在这里"; exit 1; }
else
    cp -p "$F" "$B" || { rm -f "$N" "$N.three"
        echo "备份没做成——停在这里"; exit 1; }
fi
cat "$N" >"$F"
if ! cmp -s "$N" "$F" || ! docker-compose -f "$F" config --quiet; then
    cp -p "$B" "$F"; rm -f "$N" "$N.three"
    echo "换上去以后没写全或加载不了——已改回原样，把输出贴回来"
    exit 1
fi
rm -f "$N" "$N.three"
if [ "$OLDV" = 1 ]; then
    echo "编排已改：接口加了结果文件的只读挂载，两处说明改对了（容器没动）"
else
    echo "编排已改：接口加了结果文件的只读挂载，附件挂载的说明改对了"
    echo "旧数据卷那几行已经不在编排里，MinIO 的说明没改"
fi
diff "$B" "$F" || true
ls -l "$F"
sha256sum "$F"
sed -E 's/^([[:space:]]*[-"]?[A-Z][A-Z0-9_]*[[:space:]]*[:=]).*/\1x/' "$F" \
  | sha256sum
)
```

Expected:

- 「编排已改：接口加了结果文件的只读挂载，两处说明改对了（容器没动）」。先做过 Task 7 步骤 1② 的，这一句是「…附件挂载的说明改对了」，后面另有一行「旧数据卷那几行已经不在编排里，MinIO 的说明没改」。
- `diff` 只有这几行（带 `<` 的是换掉的，带 `>` 的是新写的）：MinIO 那里 `# 回退时删掉…` 换成 `# 有过新上传时…`；附件挂载的说明里 `（2026-12-16）` 换成 `（2026-12-17）`；附件挂载那一行后面多三行——两行说明和 `- /var/lib/water-erp-backup:/backup-status:ro`。先做过 Task 7 步骤 1② 的，没有 MinIO 那一处，只有后两处。别的行出现了就贴回来（这一块只会改这三处，列出来的却带着别的，说明生产上的编排与想的不一样）。
- `ls -l` 一行：`-rw-------`、`root root`，文件名不变。
- 末尾两个指纹是给步骤 7 同步桌面拷贝时对账用的，不挡这一步。第一个是整份文件的：生产上的编排与桌面那份拷贝逐字相同时，它是 `60c8a07a8aeaccc43fd4e2ee6514c5d6db1bb335ac023107704902c89318fa88`。对不上多半是两边本来到处就不一样（桌面拷贝是 11-10 存的，12-17 只把两处挂载同步成与生产逐字相同；此外比生产 11-17 那份大 237 字节，差在哪里没核过）——那就看第二个：它把环境变量那类行的值全换成 `x` 以后再算，只差值的时候两边一样，应当是 `29cf130a4c9963cf315fcf286635214851b4876ee20b3d9f759fd99e927c4bce`。第二个也对不上：除了值还有别的不一样（多半就是那 237 字节），不影响这一块的三处改动和发版，把输出贴回来，步骤 7 同步桌面拷贝时连它一起核。这一块改得对不对看上面的 `diff`，不看这两个数。

这一块只改生产上这一份的这三处，不拿别的文件覆盖它。出现「…停在这里，把输出贴回来」：编排没动。出现「已经有一份 …bak-status，和现在的编排对不上」：以前做过半截，贴回来。再做一遍是「编排已经是对的样子——这一块做过了（没动它）」。目录里留下的一份 `docker-compose.backend-run.yml.bak-status` 是改之前的样子，留着。

接口容器这一步没动：挂载要到它重建（发版）才生效。要撤回这份改动（容器同样不动）：

```bash
(
set -e
cd /home/develop-back
cp -p docker-compose.backend-run.yml.bak-status docker-compose.backend-run.yml
docker-compose -f docker-compose.backend-run.yml config --quiet
echo "编排已撤回这次的改动（容器没动）"
)
```

- [ ] **Step 3: 发版**

按平时的流程发，**接口镜像和门户包在同一次发版里一起换**：

- 接口镜像里有盯备份结果和停机的新代码；接口容器因为编排变了会重建，重建时带上新挂载。
- 工作台（:3005）的门户包要认得两个新的通知类型，才会把它们标成「待办」、显示中文名。只换接口不换门户包，告警照发，页面上显示成「其他通知」、归在待阅里。
- 开评标管理端（:3007）里看不到这两个类型，手机端驾驶舱（:3011）也没有通知铃铛，这两处的门户包换不换与这件事无关（步骤 5 的 Expected 里写了为什么）。

这一批没有数据库迁移。两边都换完再做步骤 4。

- [ ] **Step 4: 发版后核对**（只读）

```bash
docker inspect water-erp-be-api --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker exec water-erp-be-api cat /backup-status/last-run
docker exec water-erp-be-api date -u '+%Y-%m-%dT%H:%M:%SZ'
docker logs water-erp-be-api 2>&1 | grep -F '备份告警' | tail -n 5
```

Expected:

1. 挂载里有这三条（顺序不一定）：`/home/develop-back/data/api-data -> /app/apps/api/.data`、`/data/water-erp/api-uploads -> /app/apps/api/uploads`、`/var/lib/water-erp-backup -> /backup-status`。没有最后那条：发版时接口容器没重建，或者步骤 2 没做成，贴回来。
2. 结果文件的内容与步骤 1 看到的同样子（04:10 之后是新的一轮）。
3. 容器里的世界时。拿它比第 2 项的 `FINISHED_AT`：早不了（时钟对得上），也晚不过 26 小时。
4. 日志里有一行 `备份告警：开始盯每日备份的结果（读 /backup-status/last-run）`，在接口启动后半分钟左右。没有这一行：容器里读不到结果文件，或者镜像还是旧的，贴回来。

第 3 项晚过 26 小时的话（步骤 1 之后隔了一天以上才发版，中间 04:10 那一轮又没有成功），日志里会多一行「备份告警：数据备份没有按时运行｜…」，管理员也已经收到待办——那是真的没按时运行，照步骤 5 的后半段跑一轮真的备份就办结。

- [ ] **Step 5: 测试告警这条路是通的**

```bash
/home/develop-back/backup-databak.sh --test-alert --stdout \
  && cat /var/lib/water-erp-backup/last-run
```

Expected: 三行「测试告警｜…」——不跑备份，只写一份「失败」的结果；结果文件 `STATUS=FAILED`、`REASON=测试告警：人工触发，不是真的备份失败`。出现「测试告警｜没写成：上一轮备份还没结束」：有一轮备份卡住了（Task 5 步骤 4 末尾那段写了怎么找卡住的容器），先处理它。

等 5 分钟（接口每 5 分钟查一次），再看：

```bash
docker logs water-erp-be-api 2>&1 | grep -F '备份告警' | tail -n 5
```

Expected: 多了一行 `备份告警：数据备份失败｜12月22日 14:30 的每日数据备份没有成功：测试告警：人工触发，不是真的备份失败。请系统维护人员处理；之后的备份成功后，这条待办会自动办结。`。这时用管理员账号登录采购管理工作台：「待办」里有一条「数据备份失败」，正文就是这一句；点开以后处理窗里是「关闭」和「标记已办」两个按钮，没有「跳转页面」。每个在用的管理员账号都收到，领导账号不在其列。能看到的只有采购管理工作台这一处：开评标管理端里看不到，那里只放开开评标相关的通知，是正常的；手机端驾驶舱顶部没有通知铃铛，也看不到——那两个用手机号登录的董事长账号名下有这条待办，手机端没处看。日志里有、采购管理工作台的页面上没有：门户包没换，或者还没点开过通知页，贴回来。

跑一轮真的备份，让这条待办自己办结：

```bash
/home/develop-back/backup-databak.sh --stdout
```

Expected: 末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒`。再等 5 分钟：

```bash
docker logs water-erp-be-api 2>&1 | grep -F '备份告警' | tail -n 5
```

Expected: 最后一行 `备份告警：备份已恢复，办结 N 条`。N 是办结的条数：每个收到告警的管理员账号各一条，名下有这条的都算（手机端那两个董事长账号的也在内），所以多半不是 1。页面上那条待办从「待办」里消失（在已办结里）。结果文件回到 `STATUS=OK`。

- [ ] **Step 6（可选）: 停一次接口，看退出码**

会让接口中断十几秒到半分钟，挑没人用的时候做：没有开评标在进行，没有文件在上传（正在处理的长请求最多再等 8 秒）。整段一起粘贴：

```bash
s=$(date +%s)
docker stop water-erp-be-api
echo "停机用了 $(( $(date +%s) - s )) 秒"
docker inspect -f '{{.State.Status}}  退出码 {{.State.ExitCode}}' \
  water-erp-be-api
docker logs water-erp-be-api 2>&1 \
  | grep -F -e '接口开始停止' -e '接口已停止' -e '还没完成' | tail -n 3
docker start water-erp-be-api
```

Expected: 「停机用了 0 秒」（至多 1 秒）；`exited  退出码 0`；两行日志 `收到 SIGTERM，接口开始停止`、`接口已停止（用时 N 毫秒）`。「停机用了 10 秒」「退出码 137」：接口镜像还是旧的（步骤 3 没换成），发版以后再做。「退出码 1」并带着「停止超过 8000 毫秒还没完成，直接退出」：收尾超时了，把这几行和它前面的日志贴回来。

过一两分钟，确认接口回来了：

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/health
docker ps --filter name=water-erp-be-api --format '{{.Names}}\t{{.Status}}'
```

Expected: `200`；`water-erp-be-api` 那一行是 `Up …`。

- [ ] **Step 7: 同步桌面拷贝与文档**（执行者做；生产上步骤 2 的两个指纹贴回来以后）

桌面的编排拷贝照步骤 2 改这三处，再去掉值的那个指纹与生产上对得上（整份的那个对不上时，把差在哪里核清楚，一起同步）；`backend/README.md`、`CLAUDE.md` 里的说明核对一遍；本手册的执行记录接着写。

---

## 执行记录（2026-12-16 ～ 12-17）

执行方式：Native（执行者逐项做，末尾一次全新评审）。Task 1、6 执行者做；Task 2–5、7 用户在生产上做。

**Task 1 已完成。** 实际做法与本文件 Task 1 写法不同的地方，以这里为准：

- 自测 16 个用例、81 项（上面写的是 9 个）。Step 2 的红：脚本不存在时通过 19 项、失败 52 项——「文件不在」「没有调用」这类反向断言天然成立，不是「通过 0 项」。
- 脚本比 Step 3 多定了几种输入：复制私钥目录、附件目录、部署配置失败也以 1 退出（`备份失败｜复制…出错`）；锁文件打不开写「备份失败｜打不开锁文件」；不认识的参数报用法、退出 1；`--dry-run` 不写日志文件。
- **私钥目录不存在 = 失败**（`备份失败｜私钥目录不存在（路径）`）。附件目录不存在 = 跳过，末行带「｜没备份：附件目录」。Step 3 原文「源不存在就记一句跳过」只对附件目录成立——评审指出，私钥丢了补不回来，不能静默缺项还报成功。
- 验证：31 条改坏方式全部被自测抓到。开发机上对着真的 MinIO：3189 个对象 6–18 秒，`mc diff` 零差异；只让一部分对象拷不动时 `mc` 报错、脚本以 1 退出。
- 评审（Task 1 区间）：严重 0、要紧 1（上面那条，已修）、小项 3 条没改——①日志文件打不开时脚本照常备份、这一轮的输出退回标准输出（没加「打不开日志就停」，那样比没日志更糟）；②干跑「不写任何东西」说得偏宽，锁文件照真建；③上面 Task 1 Step 2、Step 4 的期望文字没改。
- 进度：Task 2–5 等用户在生产上执行；Task 6 等 Task 4 核对通过。

**Task 2 预检通过（12-16）。** 输出与 Expected 逐项对上。有两处是手册原先的假设不对，已按实测改在正文里；脚本跟着改了一处：

- 生产的 `docker-compose` 是 **v2.24.7**，不是 v1（v1 的说法出自 `backend.sh` 里 11-10 的一句注释）。命令写法不变。Task 4 的 `up` 改成点名服务并带 `--no-deps`（理由见该任务开头）。
- `docker` 在 **`/usr/local/bin`**，定时任务默认的 PATH 里没有它。不写在定时那一行里（那样只有手册守着它），改进脚本：PATH 里没有这个目录就补到最前；找不到 docker 时说「备份失败｜找不到 docker 命令」，不再说成「MinIO 镜像出错」。自测添了用例 17（定时任务的环境）、18（找不到 docker）：18 个用例 93 项，变异 38 条全部抓到。开发机照定时任务的环境对真的 MinIO 跑过两轮（按定时那一行的写法：日志一轮 6 行，第二轮增量 1 秒）。
- 定时那一行改成输出追加进日志文件（原先不重定向）：开头两行和重定向之前的失败也落在同一个日志里，不依赖本机邮件。Task 5 步骤 4 加一条照定时任务环境的试跑。
- Task 2 补四条只读检查（compose `ps`、docker 的位置、PATH、现有的 crontab），Task 5 步骤 1 的源文件路径改成分支上的（合回 main 之前主检出里没有这个文件）。
- **Task 2 补查通过（12-16）**：`docker-compose -f docker-compose.backend-run.yml ps` 在 `/home/develop-back` 下列出 5 个容器（api、ai-worker、minio、postgres、redis），说明 Task 4 的 `up` 会作用在现有这套容器上；`type -a docker` 只有 `/usr/local/bin/docker` 一个；登录 shell 的 PATH 里有 `/usr/local/bin`；`no crontab for root`。**顺带发现复制会折行**：用户是从 100 列宽的窗口里复制命令的，一行在正好第 100 列处断成了两条命令（`ls -l /usr/local/bin/docker` 变成 `ls -l` 和裸的 `docker`，都无害）。手册里原本有 52 行命令超过 80 列（写 fstab 的那行 224 列），照原样复制会把 fstab 写坏。规则见开头 Global Constraints；Task 2–5、7 都已按它改写（Task 4、5、7 在用户做到之前改完并逐段试过）。
- **Task 3 步骤 4 用户执行通过（12-16）**：fstab 两行 UUID 挂载、「fstab 无错误」、`findmnt` 两行（`/data /dev/vdc1 xfs`、`/data-bak /dev/vdb1 xfs`）、`df` 7.0T 与 1000G 都是 xfs。新格式化的 xfs 显示「已用」约 0.7%（元数据预留），正常。
- **Task 4、5、7 的命令按 80 列改完并逐段试过**（用户做到之前）：Task 4 步骤 2 先定下 `F`、`V`、`C`、`T`，步骤里用变量代替长路径；`mc` 命令改成多行文本经 `docker exec -i … sh` 送进去（开发机上对真的 MinIO 跑过，`mc ls`、`mc du` 都对）；步骤 5 的 `find` 在临时目录里用新旧两批文件核过（加法相等、剔除后只剩生产自写的）；步骤 7 的两条 `sed` 改成用变量拼；定时那一行与试跑共用变量 `CMD`（假 `crontab` 接住，写进去的那一行与试跑的命令是同一个字符串）；还原演练改成多行文本（开发机对小桶演练，零差异）。
- **改写时又发现两处手册的毛病，一并改了**：①Task 4 步骤 7 原写法重跑会给接口容器再加一遍挂载——第一条 `sed` 改完就不再匹配，第二条的匹配行（`./data/api-data` 那行）却还在。现在整段会自己停：已经改过就停、备份没做成就不改、改完 docker-compose 加载不了就停（四种情形 × 两种上下文都试过）。②Task 4 步骤 3 的 Expected 原写「步骤 5 和步骤 8 要对」，文件数是在步骤 6 比对的，已改。
- 改写时踩的一个坑（写这类「自己会停」的整段时通用）：`( set -e; … )` 放在 `a && b && . 整段` 这种上下文里，`set -e` 不生效——一条命令失败了整段照常往下走、最后还报成功。用户直接粘贴在提示符下是顶层上下文，不受影响；但要点是「失败必须停」的那几步，都另写了 `|| { echo …; exit 1; }`，不单靠 `set -e`。
- Task 3 步骤 4 在用户执行之前改了三处（都是重读手册时发现的）：①补「先建挂载点目录」——原写法没有建目录，而 `/data`、`/data-bak` 在生产上还不存在，`mount` 会报 `mount point does not exist`（在一次性的命名空间里试出来的）；②挂载改成「已经挂上就不再挂」（对着同一个目录再 `mount` 一次会叠一层）；③整段包进带 `set -e` 的子 shell、UUID 在段内重新取——任何一条不对就停在那里，UUID 取不到、fstab 里已有这两块盘的挂载行都不去写 fstab，fstab 有错不去挂载；fstab 的备份与 Task 4 步骤 7 编排的备份都只在还没有的时候才建（重跑不覆盖改动前的那份）。步骤 1 补一行六个命令的位置检查。这一段抽出来用假命令试过八种情形。
- **发版与迁移的先后（12-16 晚）**：另一会话转告，用户定的是先发版、后迁移（用户还没对本会话说；另一会话同时转来用户 20:50 的原话「迁移我只进行了 Task 4 以前的步骤」）。发版脚本会删掉接口容器，容器里上次发版以来新写的附件只在容器里——不先拷出来就没了。手册照「谁先做都可以」改，两种顺序都试过：
  - 新增 Task 3 步骤 7（发版前把附件拷到数据盘；做完接口是停着的，必须马上发版）。Task 4 步骤 5 改成「先拷到暂存目录 → 剔除镜像自带的 → 并进数据盘」，数据盘上原有的一个不碰；先迁移后发版的「原有」是 0，同一段照样成立。
  - 两段都包成会自己停的整段：加法不相等不删、剔除后数不对不往下走、数据盘没挂上不动手。用假的 docker 试了 13 种情形 × 两种上下文（全过），变异 16 条全部抓到（删错一半、去掉任一道核对、并的方向反了、删错对象……）。开发机上用一次性容器实测：`docker cp` 从停着的容器往外拷，修改时间保留（截到秒）；源目录不存在时报 `Could not find the file …`；compose 对已经停掉的容器再 `stop` 返回 0（发版脚本第一步就是 `stop api ai-worker || true`，步骤 7 先停接口不妨碍发版）。
  - 顺带改了一处原先的毛病：步骤 10 回退原是拿备份整份盖回去，会把接口容器的 `uploads/` 挂载一起摘掉——那时旧容器已经没了，附件只在数据盘上，摘掉挂载接口就看不到它们。现在只退 MinIO 那一处（对着生产编排的桌面拷贝试过：步骤 7 → 步骤 10 → 再跑一遍步骤 10，`uploads/` 挂载都在、编排能加载、重复执行不再改动；没做过步骤 7 就跑步骤 10 什么都不变）。
  - 留给 Task 6：main 上的 `backend/README.md`（12-16 加的）写着用 `score-template-backfill` 前「先把仓库版 compose 拷过去覆盖」，迁移后照做会冲掉两处挂载——Task 6 改那句，动手前先变基。
- **改成「路二」（12-17）**：另一会话转告，用户 12-17 09:30 选了路二——接口挂载这一小半提前到发版前做，MinIO 那一半照旧等发版后（用户还没对本会话说）。上一条里「发版前拷到数据盘、做完接口停着、必须马上发版」的做法不再用（留在提交 `1fb97c1b9` 的手册里）。设计文档的「迁移步骤」「回退」「已验证与未验证」同步改了。
  - Task 3 步骤 7 改成：拷到数据盘 → 在编排里加挂载 → 用接口正在用的那个镜像把接口容器重建一次。做完接口是起着的，不再依赖发版时机。Task 4 步骤 5 改成只核对（接口容器确实挂着 `uploads/`、文件数不小于步骤 7 记下的 `M`），步骤 7 只改 MinIO 一行，步骤 9、10 的期望跟着改；Task 6 步骤 1、2 改成两处各跑一遍。
  - 设计上定的两处：①整段自己重建接口，不停在「接口已停」——发版还远，生产早上还出过 P1001，不该让接口停着等发版；重建丢的只有进程内的后台任务，与每次发版相同。②ai-worker 不挂——它对 `uploads/` 只读，本地读不到就去 MinIO 拿副本，挂上会改变它读到的东西（本地独有的分析缓存会突然可见），仓库版 compose 里也没有这个服务。
  - 整段包成会自己停的：停接口之前查九项（这台机器的 `find` 认不认带时区的时间、已经挂过、数据盘没挂上、接口不健康、镜像标签、数据盘上已经有文件、编排里已经有这一行、插入的位置恰好一行、备份做得成），任何一项不过就停，这时什么都没改。加法不相等不删；剔除后数不对不往下走；编排里挂载行不是恰好一行、加载不了就改回原样；重建之后核对确实挂着。停接口之后、改编排之前出错的（含连接断开、Ctrl-C、被人 kill），退出时用原来的容器把接口拉起来——条件是编排还是原样；重建没成功、编排已改的不拉，由用户按手册里「接口停着的时候」那一块先拉起来再贴输出。
  - 验证：假的 docker、编排交给真的 docker-compose 解析，26 种情形（多数各在「顶层粘贴」「链式」两种上下文里跑）共 50 项全过——九项检查各一种（`find` 那一种是用一个不认 `-newermt` 的假 `find` 装的）、拷不出来、加法不相等、编排加载不了、重建没成功、新容器没有挂载、以前留过备份、没设防的一步出错、做成以后再做一次、生产文件写在容器建起来那一分钟里、修改时间与阈值同一秒、连接断开／Ctrl-C／被人 kill、停在「停接口」那一刻、接口本来就是别人停的、接口停不下来。变异 26 条全部抓到（去掉任一道核对、删错一半、两处阈值不取整、兜底改回按退出码判、兜底里改回 `docker-compose start`、「停过了」的记号挪到停接口之后……），另有 1 条等价的（去掉空目录的清理）杀不死，预期如此。开发机真 docker 实弹：下载官方 docker-compose v2.24.7（与生产同版本，校验和核对过）对着一次性项目跑了三种——正常；加法不相等（停下、旧容器被拉回来、编排不变）；拷到一半 Ctrl-C（停下、旧容器被拉回来、编排不变，照原样重跑做成交付）。v5.1.0 上跑了正常那一种。做成以后再做一次都停在第一关；依赖服务的容器始终没被建出来。
  - Task 4 步骤 7（只改 MinIO）对着桌面拷贝试过：先照 Task 3 步骤 7 加上接口挂载，再跑这一段——正常、重跑、改完加载不了、备份做不成、旧数据卷那一行没有或有两遍、那一行没换成数据盘（改回原样并停下）、以前留过备份，各在两种上下文里跑，全部符合；步骤 10 回退以后对备份只多 MinIO 那 3 行，接口的 `uploads/` 挂载还在，第二遍不再改动。
  - 过程中抓到并改掉的毛病：①兜底原按退出码判（`trap 'fallback $?' EXIT`）——被信号打断时 bash 里 `$?` 是上一条命令的 0，接口停着也不拉；改成只看「是不是这一段停的接口」。②兜底原用 `docker-compose … start api`，依赖的容器不在时它会拒绝（开发机实弹：`api is missing dependency postgres`）；改用 `docker start`。③备份原是「有了就不覆盖」，会把以前留下的那份当成原件盖回去；改成动手前一定重做。④`grep -c` 核对挂载行时没算缩进，永远数出 0；改成 `grep -cF`。⑤Task 4 步骤 7 补两道核对：旧数据卷那一行不是恰好一行就停；改完没换成数据盘那一行就改回原样。
**Task 3 步骤 7 在生产上做完，当天发了版；Task 4 按生产实况又改了一轮（12-17；另一会话转告，输出由它转来、本会话逐项核过）**

- 三块输出对上 Expected：`镜像自带 855 ＋ 生产自写 4 ＝ 859；实际拷出 859`、`数据盘上现在是生产自写的 4 个文件`、`diff` 一段（`api-data` 那行下面多三行）、`Container water-erp-be-api Started`；核对是 `healthy`、`200`、两行挂载、文件数 4——**`M` = 4**。那四个文件是同一个询比采购项目的需求、采购文件、公告、专家抽取四份文档，都是前一天下午那次重建之后写的。时间线：路二主块 → 第三块核对 → `backend.sh` 五步全过，接口带着挂载重建，同一个目录、同一个项目名，全程没撞名。
- **四行 `WARN` 引出一个原先没验证的假设**（`a network / volume … exists but was not created for project "develop-back"`）。查清的事实（官方 v2.24.7 + 一次性容器实测）：docker-compose 的 `stop`、`up` 都按「编排项目名 + 服务」找容器，项目名缺省是编排文件所在目录的名字；名字对不上时 `stop` 什么都不停、退出码还是 0，`up` 报 `Conflict. The container name "…" is already in use`。生产只读核对：五个后端容器都在 `develop-back` 下，网络和三个数据卷带的是 `home`（12-16 那次 `compose ps` 列出五个容器，只说明容器这一半）。WARN 正常，每次发版的 `up` 都会带出。
- 随之改手册：Task 4 开头写明项目名这回事；步骤 2 最前面加一行列出五个容器的项目名，期望都是 `develop-back`；步骤 9 把接口和分析进程拉起来改用 `docker start`（它们的配置这次没变，不必重建，也不看项目名）；步骤 6 的恢复写法、步骤 8 的期望（WARN 正常）跟着改。Task 3 步骤 7 那一段一个字没动（已经执行过），只在期望里写明 WARN 正常、`Conflict` 是怎么回事，并标明「已于 12-17 在生产做完」。
- **冒烟时的一次失误（开发机；没碰到生产、没丢东西，占了 105 GB 磁盘约十分钟）**：第一版整流程冒烟把各块放在子 shell 里跑，步骤 2 定下的 `V` 没传到步骤 6，`cp -a "$V/."` 成了 `cp -a /.`，把系统盘往临时目录里拷——发现后杀掉进程、删干净，磁盘占用回到原样。它暴露的是手册的真毛病：Task 4 步骤 6 的 `cp` 靠前一步留下的变量，变量是空的就会去拷整个系统盘，用户中途断了线、换了终端就会这样。改法：**Task 4 每一块命令都自带路径和变量**，不再要求「全程在同一个终端」；步骤 6 改成会自己停的整段（见下）。Task 5 步骤 4 的第二块同样补上两行 `CMD`。
- **步骤 6 改成会自己停的整段**：动手之前先查——MinIO、接口、分析进程都不在运行（拷到一半有人写进去，这份拷贝就和旧数据卷对不上）、`/data` 挂着、旧数据卷里找得到 `.minio.sys`、目标目录在；然后 `cp -a`、`diff -r`，拷贝出错或比对不过就停。拷了一半重做会补齐；MinIO 起来以后再做会被「还在运行」挡住。测试（假的 docker、mountpoint，临时目录）14 项全过，变异 8 条全部抓到（守卫去掉、少查一个容器、出错不停、比对不过不退出、比对失败当成通过……）。
- 另外改掉两处期望里的错：①步骤 2 原写「两个容器都是 `Exited (0)`」——接口进程没有接停机信号，是被系统直接终止的，显示 `Exited (143)`；现在只要求都是 `Exited`。②数据目录的文件数原在步骤 3（MinIO 运行中）数、要和步骤 6（停机后）的数对——MinIO 运行时会往 `.minio.sys` 里写工作文件，冒烟时停之前数是 131、停之后是 132，照原样写必然「不相等」。文件数挪到步骤 4 停下以后数。
- **Task 4 整条流程实弹冒烟（开发机）**：真 docker（29.1.3）+ 官方 docker-compose v2.24.7 + 生产同款 MinIO 镜像，步骤 2–10 的命令块原样跑，每块一个新的 shell、只换路径。61 个对象（60 个 200 字节到 2.4 MB 的、一个 150 MB 的分片上传，其中一个覆盖过一次）：迁移前后对象清单（大小、修改时间、etag、对象名）与逐个对象的内容哈希一致；步骤 7 重跑两遍都停在「编排已经改过了」；MinIO 起来以后再做步骤 6 被挡住；步骤 9 `docker start` 把两个容器拉起来；步骤 10 回退到旧数据卷以后清单与哈希仍与最初一致。`cp -a` 保住了 MinIO 写在 `.minio.sys/format.json` 上的 `user.total_writes` 扩展属性。量到：MinIO 重建以后不到一秒能应答（步骤 8 等 5 秒够用）。
- 步骤 7、10 的测试跟着改（两块自带路径以后，改成从别的目录、前面留着一个错的变量去跑）：步骤 7 16 项、步骤 10 9 项全过。Task 3 步骤 7 的三段与发给对方时逐字节相同，仿真与变异的结论不变。
- 冒烟与生产不同的地方（只能到生产上验证）：开发机没有 root——命名数据卷后面接的是编排目录下的一个目录，MinIO 写完数据后整个改归当前用户再拷；数据只有 214 MB；docker 是 29.1.3，系统不是麒麟。
- 发版后两件手工事（另一会话在做，记在这里备查）：评分模板补灌 `docker exec water-erp-be-api npx tsx scripts/backfill-score-templates.ts`，插入 7 份；指引重灌 `seed-assistant-kb.ts --force` 默认的种子管理员账号在生产登不上（401），要带真实的 `KB_SEED_USER`、`KB_SEED_PASS`，并显式传 `API_ORIGIN=http://127.0.0.1:4001/api`——不进接口容器跑的话，地址默认是 localhost。README 里「先把仓库版 compose 拷过去覆盖」那句，Task 6 改成这个做法。

**发版后、第一次重启前的核对（12-17 下午；另一会话转来，本会话核过）**

- 发版后：指纹 `seed-20260708-6466-gdac419172`；健康 `200`；后端六个容器都在运行；前端也发成功。数据盘上附件文件数 10（路二主块之后是 4，发版后新写了 6 个）——新门户加新接口在往数据盘上写。
- 重启前九条全过：fstab 两行与手册逐字对上（`defaults,nofail,x-systemd.device-timeout=30s`）；`systemctl is-enabled docker` 是 `enabled`；**`systemctl show docker -p RequiresMountsFor` 回 `RequiresMountsFor=/data`——Task 3 步骤 6 确认做了**（此前只有用户的一句话、没有输出）。八个容器的重启策略：后端六个是 `unless-stopped`，`erp-llm`、`erp-embed` 是 `always`，重启后都会自己回来。两块盘的「已用」是 51G 与 7.1G，与 12-16 格式化完当场的 50G、7.1G 相近——新格式化的 XFS 自己显示的元数据预留（约 0.7%，随容量线性），不是数据；开发机上没装 xfsprogs，这个比例没法在开发机上复验。
- **一处我写错的命令**：给对方的那条重启前核对里，把 `findmnt` 写成了 `findmnt -no TARGET,SOURCE,FSTYPE /data /data-bak`——`findmnt` 一次只认一个位置参数，给两个就空输出、退出码 1，看着像「没挂上」（对方在开发机上复现，我也复现了；手册 Task 7 步骤 2 原来的 `findmnt /data /data-bak` 是同一个毛病）。那是没试过就发的——Task 3 步骤 4 里那两行是各写一个，才对。改法：`mountpoint` 先判，再接 `findmnt` 的结果，一块一行、有字有据（`/data 挂着：/dev/vdc1 xfs` 或 `/data 没挂上`）；别改用 `-T`，对不是挂载点的目录它会冒出所在文件系统。Task 7 步骤 2 改成「重启前记底数」「重启后核对」两块，第一次重启（12-17）就照它做。给用户的命令块先在开发机上跑一遍再发——只读的也一样。

**第一次重启之后、Task 4 开工之前（12-17 下午；另一会话转来，本会话核过）**

- 重启后核对全部符合：`/data 挂着：/dev/vdc1 xfs`、`/data-bak 挂着：/dev/vdb1 xfs`；docker `active`；八个容器都是 `Up 2 minutes`（接口、postgres、redis、ocr、erp-llm、erp-embed 带 `healthy`）；接口 `200`、两条挂载；附件文件数 10，与重启前相同。这是数据盘启用、Docker 加上 `RequiresMountsFor=/data` 之后第一次走开机路径。`erp-embed` 重启后两分钟时显示 healthy，**不是重启把它修好了**：它的 unhealthy 是已知的假警报（健康检查是镜像自带的 `curl localhost:8080/health`，服务监听的是 8003——12-17 看容器 inspect 核的），重启后失败计数清零，头几次检查会过，过一阵还会回到 unhealthy；服务本身是否在干活没有核（`curl 127.0.0.1:8003/health`）。还差工作台打开一份 12-17 之前传的附件这一条，结果待用户。
- **Task 4 步骤 7 动手前改了三处**（改的时候生产上还没做）：①备份文件由 `docker-compose.backend-run.yml.bak-20261216` 改名 `.bak-minio`——原来的日期是计划编写日，和 Task 3 步骤 7 留下的 `.bak-20261217` 放在一起会认反先后（日期晚的那份反而更早、没有附件挂载）。②目录里已经有一份同名的、和现在的编排对不上的备份就停——原写法是「有就不重做」，那样一份来路不明的备份会在「没换成数据盘」时被拿去覆盖编排；已有的备份和现在的编排一样（上次停在改之前）才接着做。③写进编排的说明行日期由 2026-12-16 改成 2026-12-17（做这一步的日子；换一天做要先改，仓库那份照生产抄）。
- 验证：步骤 7 的试跑加了三种情形（对不上的备份→停、一样的备份→接着做、上一次没换成→再跑一遍），两种上下文共 20 项；步骤 10 共 9 项；都过。变异自查 16 个变异体都抓住、对照组全绿——**顺带查出原有的一个漏洞**：试跑里「没换成数据盘」原是把那条 `sed` 换成空操作，文件根本没被动过，「改回原样」那条判断不靠恢复那一步也成立（去掉恢复照样绿）；现在换成一条真会动文件的 `sed`（把旧数据卷那一行换成别的注释、不写数据盘那一行），去掉恢复或恢复错对象都会红。
- 实弹冒烟重跑（真 docker 29.1.3 ＋ 官方 docker-compose v2.24.7 ＋ MinIO 以 root 运行，81 秒）：步骤 7 前后多演两段——目录里先放一份对不上的同名备份，那一块停在「已经有一份 … 和现在的编排对不上」，编排和那份备份都没动；正常做完一遍以后，把编排放回改之前、备份留着（修改时间设成 2026-01-01）再跑一遍，接着做完、编排与上一遍相同、备份没有被重做。其余同前：61 个对象迁移前后与回退后的清单、内容哈希一致；文件数 132 对 132；重跑停在「编排已经改过了」；MinIO 起来以后步骤 6 被「还在运行」挡住；回退后挂载回到旧数据卷。冒烟里接口替身收到停机信号后是 `Exited (137)`（生产接口是 143、分析进程是 0，期望里只要求都是 `Exited`）。
- 一处没改、记下：Task 3 步骤 7 已经写进生产编排的说明行是「（2026-12-16）」，实际是 12-17 做的。那一块与执行时逐字节相同，不回头改；生产编排上那处注释的日期要不要改正，等用户定。

**Task 4 在生产上做完（12-17 下午；用户在本会话里直接贴的输出，逐项核过）**

- 结果：MinIO 的数据挪到 `/data/water-erp/minio`，编排里 MinIO 那一行换成四行（说明行日期 2026-12-17）。接口 14:24 停、14:43 前后起来，停机约 19 分钟。迁移后门户里能下载；新传的附件本地、MinIO 各落一份，都在数据盘上。旧数据卷原样留着（1522 个文件），2026-12-24 以后再删（Task 7 步骤 1）。
- **险情：一开始照的是 12-16 的旧版。** 用户手里是另一会话 10:54 转过去的块，里面还是 12-16 旧版的 Task 4，终端历史里也留着。他照它做完了步骤 2、3、4 和旧版步骤 5 的前一半（`docker cp`，按「镜像自带／生产自写」算数），得「镜像自带 925 ＋ 生产自写 0 ＝ 925；实际拷出 16」。旧版步骤 5 的后一半是 `find … -newermt … -delete`——那会把数据盘上 16 个生产附件全删掉，当时它们只有这一份；旧版步骤 6 的 `cp -a "$V/."` 靠前面留下的 `V`，断了线、换了终端就是空的、会去拷整个系统盘。已经跑过的那几句无害：接口带着挂载，那句 `docker cp` 等于把目录拷回它自己；算数只是打印。发现后立刻叫停（另一会话同时转告），之后每一步只用本会话当天给的块。手册里加了一条 Global Constraints「开工前先对版」。
- 各步实测（步骤号按现在的手册）：
  - 步骤 2：接口 `Exited (137)`——`docker-compose stop` 打印 `Stopped 10.2s`，是等满 10 秒被强制终止；分析进程 `Exited (0)`。上午发版前（旧镜像）停接口是 `Exited (143)`。两个都算停下。列项目名那一段用户没跑；`stop` 确实停掉了两个容器，项目名对得上。
  - 步骤 3：一个桶 `water-erp/`，861 个对象，3.2 GiB。
  - 步骤 4：`Exited (0)`；数据目录文件数停之前 1515、停之后 1522——MinIO 停机时又写了 7 个工作文件，比冒烟时（差 1 个）多。
  - 步骤 5：挂载 `/app/apps/api/uploads`、`/app/apps/api/.data`；附件 16 个；`/data 挂着`。
  - 步骤 6：「旧数据卷与新目录逐字节一致」，新目录 1522 个文件，3.3G。从贴回上一块到贴回这一块不到两分半钟，以 root 拷贝、逐字节比对（3.3 GB）连同步骤 7 都在其中。
  - 步骤 7：`diff` 一段 `93c93,96`，「编排语法没问题」。`.bak-minio` 7306 字节、修改时间 12-17 11:02（`cp -p` 留的是原文件的）；改编排以后的编排 7513 字节、14:39。
  - 步骤 8：`WARN` 三行（网络、redis 数据卷、postgres 数据卷——MinIO 不再引用旧数据卷，比发版时少一行）；`running`；`/data/water-erp/minio -> /data`；`3.2GiB 861 objects`，与基线相同。
  - 步骤 9：postgres、redis `Up 2 hours (healthy)`；`docker start` 两个容器；`healthy`、`200`、两条挂载、8 个容器、附件 16 个。
  - 手工过一遍：能下载。新传过附件以后附件 16 → 18，对象 861 → 865 → 870。`/data` 已用 51G → 54G，`/data-bak` 7.1G。
  - 步骤 9b（附件手工备份，当时是在对话里给的一块）：用户答复已做，输出没有贴回来。
- 跟着实测改的手册：Task 4 开头加状态行；步骤 2 的期望写上 137 与 10 秒；步骤 3 写上生产差的个数；Task 4 开头和步骤 8 的 `WARN` 写成三行；步骤 9 的手工过一遍写上两个数都会涨；加步骤 9b（生产上跑过的那一段原样收进来；对着临时目录试 11 项全过，变异 15 条——抓住 13 条，另 2 条是等价的：`diff` 两个参数对调、去掉 `set -e`〔每一步都有自己的 `|| { …; exit 1; }`，建目录出错时下一句拷贝也会失败〕）；Task 5 步骤 1 的权限位改成 `-rwxrwxr-x`；Task 6、7 里几处随之改；Task 7 步骤 2 重启后的核对加一行看 MinIO 的挂载（MinIO 迁到数据盘以后还没有重启过）。
- 查不清的两件事，记下查法：
  - 接口和分析进程的容器都是 `06:07:43Z`（北京时间 14:07:43）建的，也就是机器重启之后、Task 4 之前被重建过一次。用户说是他自己重建的，用的什么命令没说。不影响迁移：编排从 11:02（路二改完）到 14:39（步骤 7）没动过，镜像仍是上午发版的那个（`water-erp-api:1.0.0`，10:01 构建），两个容器是同一秒建成的。
  - `docker events` 查不到十几分钟以前的事：daemon 的事件缓冲只留最近 256 条，健康检查每回打三条，几分钟就冲掉了（开发机上实测）。我发给用户的那条里还用了 `hasPrefix`——docker 的模板没有这个函数，没试就发了，随后更正，没有造成影响。
- 顺带发现（不在本计划范围，已报告用户）：新镜像的接口进程停的时候 10 秒内退不出来、被强制终止（`Exited (137)`）；上午旧镜像是 `143`。原因没有查。

**Task 6 做完（12-17 下午；执行者做）**

- 结果：两个提交——`7004cc50f`（7 个文件：仓库编排、`.dockerignore`、发布脚本两份、README、`docs/db-backup.md`、CLAUDE.md）和补做的 `b5f78e443`（`backend/.dockerignore`、README、自测、CLAUDE.md）。仓库编排和桌面拷贝在两处挂载上与生产逐字相同。没推送。提交号是变基到 `origin/main` 的 `778e4eb9e` 之后的（动手前变基过两次，都零冲突）。
- 实际做法与原先写法不同的地方（Task 6 那一节已经照实际改过）：
  - 步骤 1、2：`docker-compose config --quiet` 在仓库的 `backend/` 和桌面拷贝的目录里都过不了——两个目录里都没有 `.env.backend`（仓库里不进 git；桌面那个目录里存的文件名没有点）。所以 Task 3 步骤 7 的那几行只跑到「加完恰好一行」的核对（再往下那一句加载不了时会把编排改回原样，照跑等于白改）；Task 4 步骤 7 的整段照跑，如预期停在「编排加载不了」，那时 MinIO 的四行已经落进去了。加载这一道在临时目录里配一个空的 `.env.backend` 核：改后的两份、留底的两份（改之前）都是 `rc=0`。原先写的「里面的 `config --quiet` 照跑」「`.bak-minio` 删掉」都改了。
  - 步骤 3：两份各核七项全过（MinIO 的数据目录、接口带附件挂载、两组说明与挂载行逐字且紧挨着、接口的 `.data` 挂载还在、顶层的卷声明还在、没有别的服务挂着旧数据卷）；改之前两份各有四项不过。
  - 步骤 5：多做了两个对照。改之前 `COPY apps/api/uploads/` 建得出镜像；改之后报 `"/apps/api/uploads": not found`（送进构建的上下文从 217 字节降到 2 字节）；拿 `apps/api/src/upload/` 作对照照样建得出（159 kB）。临时镜像都删了，悬空镜像前后都是 16 个。
  - 步骤 6（原计划没有这一步）：`.dockerignore` 里的注释要求发布脚本那两处跟着改。`dockerignored()` 加一行；自测第 4 节加 6 条，「6 附」加 3 条真跑出包预检的：红 226/3 → 改 `_lib.sh` → 230/0 → 加上真跑的三条红 229/4 → 233/0。变异 8 条全部抓到（去掉这一行、写得太宽 `apps/api/uploads*`、写成任意一层的 `uploads`、写成任意一层的 `api/uploads`、返回值反了、挪到「带空格」那一行后面、只认目录本身、路径写错一层）。
  - 步骤 6b（原计划没有这一步）：`backend/.dockerignore` 是 `setup_backend.sh` 第 1 步拷到仓库根用的副本，落后于仓库根那份——缺 11-10 加的 `*.tar` 那一块，也没有刚加的这一行。在临时上下文里实测：拿旧副本当 `.dockerignore`，`COPY apps/api/uploads/` 建得出镜像。两份改成逐字相同；自测加一条「两份逐字相同」，红 233/1 → 绿 234/0；变异 8 条全部抓到。
  - 步骤 7：README 那段命令的写法与计划不同。计划写的是 `-e KB_SEED_USER=… -e KB_SEED_PASS=…`（值在命令行里，进 shell 历史）；改成 `read` 读进来、`export`、`-e` 只写名字（发版会话的建议）。开发机上用一次性容器核过：没导出的变量 `-e` 带不进容器，导出的带得进。「不能拿仓库版整份覆盖」的原因也换了：计划说「数据盘的两处挂载就没了」，仓库同步以后这句不成立，真正的原因是连库地址和 `ai-worker`（README「三」第 5 条）。CLAUDE.md 那一条用 Bash 改。
  - Task 6 那一节改完，九个命令块照写法逐块跑过一遍（33 项全过）：加载核对连同两份对照组、两份编排、三个构建探针、两次自测（都是 234 项）、提交那段的路径。
- 脚手架的毛病（都在临时脚本里，手册的命令块没问题）：同步编排的那一段跑挂过四次，每次都在仓库编排上留下改了一半的状态，从留底恢复后重跑——留底路径在 `cd` 之后成了相对路径、少了原有的「已经有这一行就停」、`grep -c` 数到 0 时在 `pipefail` 下退出码是 1、对照组把 `git show` 的输出重定向到了一个目录。变异脚本两处：对照组在临时拷贝里本来就有三条红的（与这次改动无关，只看盯着的几条）；想造一个「只认一层」的变异体造不出来——bash 5.1 的 `case` 里 `[^/]*` 后面不接东西时照样跨斜杠。核那一节的命令块时自己写错过两处断言（构建输出只留最后三行、`git add --dry-run` 对没改动的文件不打印），都在测试脚本里。
- 没做、等用户定的两件：①桌面拷贝与生产上的编排在两处之外还差 237 字节（拷贝是 11-10 存的，比生产 11-17 那份大），差在哪里没核——生产那份的全文没有拿到开发机上比；要不要从生产整份拷一份回来。②生产编排里接口挂载的说明行日期是 2026-12-16（实际 12-17 做的，Task 4 记录里已记），要不要改正。

**Task 5 在生产上做完（12-17 傍晚；用户在本会话里贴的输出，逐项核过）**

- 脚本拷到生产：`-rwx------ 1 root root 7376`，指纹核对通过（`/home/develop-back/backup-databak.sh: 成功`，与 `18138753…` 相同）。开发机那一边的 `ls -l`、`sha256sum` 和 scp 的输出没贴；生产的指纹是在首跑那一块里核的。
- 干跑（16:51）：每个动作一行，结尾 `备份完成｜MinIO 对象 0｜附件文件 0｜耗时 0 秒`，没有「私钥目录不存在」。用户先敲了不带路径的 `backup-databak.sh --dry-run --stdout`，回「未找到命令」（root 的 PATH 里没有当前目录），什么都没执行；随后用 `bash backup-databak.sh …` 跑的。
- 首跑（17:00）：`备份完成｜MinIO 对象 876｜附件文件 20｜耗时 4 秒`，`find` 也是 876。屏幕输出里「开始备份」后面有一个空行，写日志的那几轮里没有。
- 加定时（18:01）：crond `enabled`、`active`；装进去一行 `10 4 * * * /home/develop-back/backup-databak.sh >> /var/log/water-erp-backup.log 2>&1`。照定时任务的环境试跑：屏幕上 `rc=0`，日志六行（开始备份、日志写入、MinIO 镜像、私钥目录、附件目录、备份完成），`MinIO 对象 887｜附件文件 20｜耗时 1 秒`——比首跑多 11 个对象，是那一个多小时里新进来的；增量一轮 1 秒。
- 动手前改了手册（发出去之前先改，手册和发出去的命令一致）：步骤 3 的块前面并上指纹核对（用户贴回的输出里没有步骤 1 那一遍，并进同一块由 shell 保证「对不上就不跑」）；步骤 4 装定时改成可以重复执行（原写法再贴一遍会多出相同的一行）。三块在开发机上照写法试过：23 项、18 项、12 项，全过。
- **定时任务第一次自己触发（12-18 04:10:01，已确认）**：第二天贴回的 `tail -6 /var/log/water-erp-backup.log` 正好是六行，时间都是 04:10:01——「开始备份｜数据盘 /data｜备份盘 /data-bak」「日志写入 /var/log/water-erp-backup.log」「MinIO 镜像｜备份盘上 905 个文件」「私钥目录｜备份盘上 1 个文件」「附件目录｜备份盘上 20 个文件」「备份完成｜MinIO 对象 905｜附件文件 20｜耗时 0 秒」。对象数比 12-17 18:01 那一轮的 887 多 18 个，是那一夜新进来的。这一轮备份盘上的文件数与对象数相同（都是 905）；这套备份只增不删，以后对象删过以后两个数会拉开，是正常的。同一天还贴了 `crontab -l`：root 的定时任务只有备份这一行——步骤 4 那一块在读不出原有定时任务时会清掉其余任务（见下面「没改的次要」第 1 条），这次没有别的任务被清掉。
- 还没做的：步骤 5（核对备份盘上的内容）和步骤 6（真出事时怎么还原）在生产上没跑过。原来的「步骤 5 还原演练」当晚被末尾评审指出有问题，换成了这两块，见下面「末尾评审与修复」。

**末尾评审与修复（12-17 晚；执行者做）**

- **评审**：全新上下文的评审员看了整条分支（`778e4eb9e` 之后的 25 个提交）——严重 0、要紧 4、次要 8，结论「修完能合」。评审员自己跑过两个自测（93/0、234/0）、手册 44 块的 `bash -n`、备份脚本的变异（50 条抓到 36 条）。按后果重新分级：四条要紧的都在「以后会被照着做的东西」里，留在要紧，只做一轮修复；次要的 8 条记在本节末尾，不进这一轮。评审员的说法逐条对着代码或实测核过才动手。
- **要紧-1（备份自测不执行容器里那段脚本）**：自测的假 docker 原先只在参数里找 `--remove`、`--overwrite`，容器里那段脚本从来不跑——「`mc mirror` 失败、脚本以 1 退出」只靠脚本里的半行 `exit $rc`，把它改成 `exit 0` 自测照样绿。修在自测里：假 docker 真执行那段脚本（`mc` 用 shell 函数顶替），加用例 19。红 93/6 → 绿 100/0；变异 50 条抓到 36 → 40 条。`backup-databak.sh` 一个字没动，指纹仍是 `18138753…cc`，生产上那份不用重拷。开发机上用真 mc 试过（一次性容器）：一部分对象拷不动、拷到一半服务没了，`mc mirror` 都以 1 退出。
- **要紧-2（Task 5 原来的步骤 5「还原演练」）**：原块把「比对没做成」报成「差异行数: 0」——用假的 mc 重放原块，`mc diff` 出错时照样打印「差异行数: 0」「临时桶已删」、退出码 0；中途断线还会把临时桶留在生产 MinIO 里，从第二天起被每轮备份再拷一份。换成两块，都不在生产 MinIO 里建桶：步骤 5「核对备份盘上的内容」（备份盘只读挂进容器，逐个对象比——小对象拿生产上的校验值比，多段上传的大对象从 MinIO 读回来算）、步骤 6「真出事时怎么还原」（对象、附件与私钥、编排与 env）。`mc diff` 不能代替核对：用同一个镜像的 mc 试过，它只比有没有、大小是否相同。取凭据改成与备份脚本同一套写法（带引号、带回车、同名键取最后一个）。验证（开发机，真的 MinIO）：步骤 5 九种情形——刚备份完、「备份之后又新传」只是数出来、不算问题，其余七种（一个被截短、一个大小没变内容变了、多段上传的那个变了、生产上的桶没了、备份盘上是空的、备份盘上没有这个目录、MinIO 连不上）都停下、核对退出码是 1；步骤 6 的对象那一块六种情形——桶整个没了、桶里只剩一个错的、再多一个新传的，还原后接着跑步骤 5 的核对全部一致；备份盘上是空的、备份盘上没有这个目录、MinIO 连不上，都不还原、退出码是 1；附件与私钥那一块 18 项（临时目录，含 5 条变异对照）。两块在生产上都没跑过，第一次做每块把输出贴回来。
  - 这两块写完以后又试出两处报假成功，都在「备份盘上是空的」这一种情形下（原先的手册把这一种写进了「试过」，其实没试）：核对那一块「与备份盘上一致：0」也退出 0；还原那一块一个对象都没写回，也说「已写回」。各加一道核对——一致的一个都没有（而生产上有对象）就不算核对过；备份盘上一个对象都没有、目录读不到就不还原，写回的提示带上个数。两块都是先看着它退出 0（红），改完再跑同一种情形退出 1（绿）；其余情形的结果不变。
- **要紧-3（Task 7 步骤 1 删旧卷）**：原块把「数一下有几个容器在用它」和 `docker volume rm` 放在同一块里，删之前不核 MinIO 是不是已经跑在数据盘上；「随后把编排里那两行注释和顶层声明删掉」只是一句说明，行数也数错了；顺序还是反的——卷先删、编排后改，中间照着编排里「回退时删掉下一行开头的 #」做，docker-compose 会新建一个空的同名卷，MinIO 对着空目录启动，看着像文件全没了。改成三块：① 只读核对 → ② 先改编排（删旧卷那 5 行：两行说明、注释掉的旧卷那一行、卷声明两行）→ ③ 最后才删卷。② 动手之前先看编排能不能加载、那 5 行是不是预期的样子，不是就停下并把相关行带行号列出来；留一份改之前的备份；改完核一遍删干净没有、能不能加载，不对就改回原样。③ 日子不到 2026-12-24 不删；还有容器在用旧卷、MinIO 没在运行、挂的不是 `/data/water-erp/minio`、编排里还写着旧卷、最近一轮备份不是今天或昨天完成的，都不删。步骤 3「文档同步」里做完以后要改的几处（CLAUDE.md、README、设计文档里「旧卷保留作回退」「回退分两种」的说法）也按这个顺序重写了。
  - 写 ② 时被测试抓住的毛病：一开始数的是「含卷名的行有 5 行」，实际是 4 行（第二行说明里没有卷名）——照那个写法放到生产上会永远停在「不是预期的样子」；别处多一行提到旧卷时，会把它删掉、却留下第二行说明；`grep -c` 数到 0 时在 `set -e` 下不出声就退出。③ 一开始没有日期那一道。
  - 验证：三块用假的 docker 试 45 项（编排能不能加载交给真的 docker-compose v2.24.7 判；起点两种——仓库编排、生产编排的桌面拷贝），全过；对着旧块跑是 16 项不符。变异 ② 15 条抓到 14 条，③ 11 条全部抓到；存活的那 1 条等价（`cnt` 里的 `|| true`：它只在 `[ … ] || show=1` 里被调用，那里本来就不靠它，对照实验做过）。变异核对时补了 ③ 一条情形——日志里有多轮、今天早些时候成功过一轮、后来一轮失败了，只看末行才判得出来。
- **要紧-4（迁移以后有过新上传再回退）**：步骤 10 只在步骤 8 核对不过、还没起过写入方的时候用，这条路是干净的；但编排里的说明要在生产上留 7 天，它不分时间——迁移后第 3 天照着它回退，迁移以后传上来的对象系统就看不见了，手册却写「不会丢」。改了三处：①手册加步骤 10b——先停写入方和 MinIO，按「编排里现在挂着哪一边」定方向（挂着数据盘，就把数据盘的内容搬回旧卷；回退过以后要再迁回数据盘就反过来），再核对 MinIO 上次挂的确实是这一边，`cp -a` 过去、删掉目标里多出来的文件和目录、`diff -r` 逐字节比过才算完。②仓库编排里那行说明换成新措辞（有过新上传时不能只换行回退，照步骤 10b 把数据搬回去）；生产上那一行没动，要不要换由用户定——手册 Task 4 步骤 7 后面备了一块可选的（16 项全过，变异 11 条全部抓到）。③步骤 10 的说明、步骤 8 的期望、设计文档、CLAUDE.md、README 都改成「回退分两种」。
  - 写 10b 时被测试抓住的毛病（都是会出事的）：`comm -23` 列出的是来源独有的文件，目标里多出来的根本没删，只剩最后那道比对拦着；`comm` 在中文字符序下报「没有被正确排序」，结果不可靠；找不到容器被当成没在运行；删不掉时不出声；中途停下时临时文件没收走；没有「编排与 MinIO 上次挂的是不是同一边」这道核对。
  - 验证：假的 docker 35 项全过（对着第一版是 21 项不符），变异 17 条全部抓到。开发机真 docker 冒烟（一次性项目、同一个 MinIO 镜像、以 root 跑）迁移 → 回退 → 再迁回，20 项全过：新传的对象、覆盖过的对象、删掉的对象和空目录，搬完两边逐字节一致、修改时间也一样，反过来一遍也一样。冒烟用的容器、数据卷、网络都清掉了，悬空镜像前后都是 16 个。
- **全部改完以后整分支再跑一遍**：备份自测 100/0，变异 50 条抓到 40 条；发布脚本自测 234/0；手册 Task 4、5、7 的 38 段命令 `bash -n` 全过；用户执行的命令 671 行里超 80 列的 12 行都在 Task 1、Task 6（那两段的命令不是给用户贴的）。逐块试跑：Task 4 步骤 6（14 项）、步骤 7（20 项，变异 16 条全部抓到）、步骤 9b（11 项）、步骤 10（9 项）；Task 5 步骤 3（23 项）、步骤 4（18 项）和照定时任务环境的试跑（12 项）；Task 6 的核对全部符合。
- **没改的次要 8 条**（留给用户定）：
  1. 加定时那一块（Task 5 步骤 4，已在生产做过）在 `crontab -l` 因为别的原因读不出来时，会把其余的定时任务清掉，块里的核对只看备份那一行在不在。12-16 生产上是「no crontab for root」，当时没有别的任务可丢；以后再用这一块之前先改它，或者先 `crontab -l` 看一眼整份。
  2. 备份自测还有 10 条变异没抓住。4 条是自测缺口（都不是现在的毛病）：日志的 `>>` 改成 `>`、`docker run` 去掉 `--rm`、部署配置的副本 `cp -p` 改 `cp`、去掉「MinIO 镜像｜备份盘上 N 个文件」那一行日志；6 条评审员判为等价：去掉起镜像前的 `mkdir -p`、去掉 `pipefail`、`flock` 改成等 600 秒、取 env 不锚定行首、容器里不做 `mc alias rm`、末行的「耗时」写死。另一条在发布脚本的自测里：`backend/.dockerignore` 不存在时那一项判断静默跳过。
  3. 附件与私钥两个目录用 `cp -au` 拷，上一轮拷了一半的文件（断电、被杀、盘写满时留下）以后每一轮都跳过它——改成每轮重拷、或者拷完 `diff -rq` 比一次。改脚本指纹会变，生产上那份要重拷、手册里的指纹要跟着改。
  4. 过时的句子：Task 2 步骤 2 的说明里说「定时那一行自带 PATH」（现在是脚本自己补）；Task 1 接口那一句说 `copy_tree` 的源不存在就跳过（只对附件目录成立，私钥目录不存在是失败）；Task 1 的环境变量表少 `DOCKER_BIN_DIR`；CLAUDE.md 那一句的「只增不删」对 `config/` 里每轮覆盖的两个文件不成立；`docs/ops/pmi-attachment-volume-mount-runbook.md` 还是把附件挂在用户目录下的旧做法，没在文件头注明已作废。
  5. Task 4 步骤 2 里「项目名不是 `develop-back` 就停下」在同一块里拦不住（块尾的状态检查能兜住；这一步已在生产做过）。
  6. `release.selftest.sh` 有三句落在真的 docker 上（`docker compose version`、`docker info`、`docker compose config -q`，都是只读；既有代码，文件头的说法不准）。
  7. 报错措辞两处：起镜像前 `mkdir -p` 失败也说成「MinIO 镜像出错」；干跑说「不写任何东西」，其实会建锁文件。
  8. Review Focus 第 9 条的前提说重了：仓库根 `.gitignore` 第 20 行已经排除了附件目录，出包预检本来就不会把没提交的附件算进去；发布脚本里跟着改的那一行是「几处规则一致」的保险，不是在修一个现实会发生的停机。
- **评审员搁下没下结论的 18 条**：都是设计文档写明的取舍或已经报给用户的待定项，裁定维持——备份失败没有告警渠道，只有日志末行；备份只增不删、备份盘没有清理策略；不做异地备份；口令在容器里 `mc alias set` 的参数中出现不到一秒；凭据导出给脚本的子进程；`mc mirror` 不备桶的策略和配置；数据库不在这套备份里；脚本被强杀时锁会放开；日志文件打不开时照常备份；干跑也建锁文件；MinIO 镜像用的是 `latest` 标签；`/data` 没挂上时整机容器都不起；镜像里那 855 个开发文件没带过来；构建用的 `docker-compose.backend.yml` 和 `setup_backend.sh` 没跟着改；生产编排的三件待定（接口挂载说明行的日期、桌面拷贝与生产差 237 字节、MinIO 的 root 口令与对外端口）；接口停机被强杀等别的线在跟的三件；04:10 正在写的文件可能拷到一半、下一轮补上；原先没有正式的「真出事时怎么还原」一节。最后这条随这一轮有了变化——已经补上（Task 5 步骤 6）。评审建议里没做的两条：仓库编排改成长写法挂载并带 `create_host_path: false`（改了要和生产编排对齐，另议）；给备份留一个「最近一次成功」的落点（已报给用户）。
- **还没做的**：下一次按新规则构建镜像并发版以后，看一眼接口和分析进程的启动日志；Task 7 步骤 1（最早 12-24）。（定时任务自己触发的第一次已于 12-18 04:10 确认，见上面「Task 5 在生产上做完」。）

**次要项的处理（12-21；执行者做）**

上面「没改的次要 8 条」里跟着这一轮（备份失败站内告警、接口停机）一起处理的，逐条记在这里。设计 `docs/superpowers/specs/2026-12-18-prod-backup-alerting-and-graceful-shutdown-design.md`，计划 `docs/superpowers/plans/2026-12-21-prod-backup-alerting-and-graceful-shutdown.md`。

- **次要 8 条的结果**：
  1. 加定时那一块（Task 5 步骤 4）改了：整块放进子 shell、`set -e`；读现有的定时任务时出的错不是「no crontab」那一种，就停下、一个字不写进去，并把报错带出来；装好以后印出全部定时任务（原来只印备份那一行）。生产上这一步 12-17 已经做过，新版块只在以后重装定时任务时用。开发机上用假的 `crontab`、`systemctl` 试跑：块本身的核对 1 项，十种情形（有别的定时任务、已经有备份这一行、原来没有、原来只有备份这一行、带注释与空行、备份那一行夹在中间且时刻不同、读不出来、装不进去、crond 没在运行、没设自启）全过；对着旧块有 6 项不符——其中「读不出来」那一种，旧块把别的定时任务清掉了。变异 14 条抓到 13 条，1 条等价（不加 `LC_ALL=C`：假的 `crontab` 只印英文；生产上是中文环境时，少了它这一句会变成「停下」，方向是安全的）。
  2. 备份自测没抓住的变异：4 条自测缺口（日志的 `>>` 改 `>`、`docker run` 去掉 `--rm`、部署配置的副本 `cp -p` 改 `cp`、去掉「MinIO 镜像｜…个文件」那一行日志）在 Task 6 补了用例，现在都抓得到（Task 6 的变异核对 21 条全部抓到，这 4 条在里面）。评审员判等价的 6 条对着 Task 6 以后的脚本重跑：4 条仍然等价（去掉 `pipefail`、取 env 不锚定行首、容器里不做 `mc alias rm`、末行的「耗时」写死）；2 条不再等价、现在抓得到（去掉起镜像前的 `mkdir -p`：184 过 3 败；`flock` 改成等 600 秒：186 过 1 败）。发布脚本的自测里 `backend/.dockerignore` 不存在时静默跳过那一条：改了，现在报一条失败、退出码非 0（变异核对 18 条抓到 17 条；事先写明会存活的那 1 条是「两份逐字相同」那条判断本身没有反向用例，12-17 加的、这次没动）。
  3. `cp -au` 跳过拷了一半的文件：Task 6 改成每轮整份 `cp -a`、不删目标里已有的文件。生产上那份在 Task 8 步骤 1 换成新版。
  4. 过时的句子都改了：Task 1 步骤 2、4 的期望不再写死数字（当时的数字在「Task 1 已完成」里）；`copy_tree` 那句写成「带『必须』的源不存在就停，不带的跳过」；环境变量表补 `DOCKER_BIN_DIR`、`STATUS_DIR`；「定时那一行自带 PATH」改成「脚本自己补」（那句在 Task 2 步骤 1 的期望里，上面记成了步骤 2）；CLAUDE.md「生产存储布局」那一条改了（「只增不删」后补上 `config/` 里编排与 env 两个文件每轮覆盖；备份与停接口两句按现在的做法写）；`docs/ops/pmi-attachment-volume-mount-runbook.md` 文件头加了作废说明。
  5. Task 4 步骤 2（停写入方）改了：先数五个后端容器是不是都在 `develop-back` 下，不是就停下、不调 `stop`、说明接口没停。生产上这一步 12-17 已经做过，新版块只在以后停机时用。开发机上用假的 `docker`、`docker-compose` 试跑：块本身的核对 1 项，九种情形（五个都在；接口不在；redis 不在；五个都不在；少一个；名字相近的 `water-erp-be-api-old`；名字前面带前缀、项目名后面带后缀；`stop` 自己出错；停完分析进程还在运行）全过；对着旧块有 8 项不符。变异 6 条抓到 5 条，1 条等价（不先 `cd`：假的 `docker-compose` 不读编排文件）。
  6. `release.selftest.sh` 文件头的说法改准了：只有「9 附」末尾一处落在真的 docker 上，三句都是只读的查询（`docker compose version`、`docker info`、`docker compose config -q`）；PATH 上排第一的 docker 是假的时那三项跳过。
  7. 报错措辞两处：Task 6 改了（起镜像前 `mkdir -p` 失败另有原因；干跑真的什么都不落盘——不建锁文件、不写日志、不写结果文件）。
  8. Review Focus 第 9 条的前提改准了：仓库根 `.gitignore` 已经排除了附件目录，出包预检本来不会把没提交的附件算进去；发布脚本里跟着改的那一行是「几处规则一致」的保险。

  两个新块和改过的句子都在开发机上验过：两个块的试跑 22 项全过（对着旧块 14 项不符）；变异 20 条抓到 18 条、2 条等价；手册 61 个 bash 块 `bash -n` 全过；命令行里超 80 列的仍是登记过的 12 行（都在 Task 1、Task 6，那两段的命令不是给用户贴的）。
- **「评审员搁下没下结论的 18 条」里有了变化的三条**：备份失败没有告警渠道——有了（Task 8：失败、没按时跑、没跑完都给管理员发站内待办，恢复后自动办结）；干跑也建锁文件——不建了（Task 6）；接口停机被强杀——发版换上的新镜像自己收尾（接口进程接管停止信号，关完服务再退，8 秒没关完直接退；Task 8 步骤 3 起生效，步骤 6 可以亲眼看一次）。另有几条用户 12-18 定了不做：异地备份、MinIO 的 root 口令、9000 与 9001 两个端口。其余照旧。
- **还没做的**：Task 8（发版前后做）；Task 7 步骤 1（最早 12-24）。发版以后看一眼接口和分析进程的启动日志，并入 Task 8 步骤 4。
