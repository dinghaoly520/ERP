# 生产数据盘迁移（MinIO 与附件本地目录迁到 vdc/vdb）操作手册

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把生产的 MinIO 数据和接口容器的附件本地目录迁到数据盘 `/data`（vdc 7 TB），用备份盘 `/data-bak`（vdb 1 TB）每天留一份备份。

**Architecture:** 生产上由用户以 root 手工执行（Task 2、3、4、5、7），每一步后面带核对，不是预期结果就停下贴输出；仓库侧由执行者做（Task 1、6）。Task 1 与 Task 2–4 可以并行，Task 5 依赖 Task 1，Task 6 要等 Task 4 验证通过。发版与迁移谁先做都可以：先发版的，发版前必做 Task 3 步骤 7（发版会删掉接口容器，里面新写的附件得先拷到数据盘），Task 4 步骤 5 把发版前拷出来的和发版后新写的并到一起；先迁移的，步骤 7 不做，步骤 5 照样成立。

**Tech Stack:** 麒麟 x86_64、docker-compose v2.24.7（命令仍写 `docker-compose -f …`；`up` 点名服务并带 `--no-deps`，见 Task 4）、GNU parted / mkfs.xfs / findmnt、systemd drop-in、MinIO 自带的 `mc`、bash 自测脚本。

**Spec:** `docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md`

## Global Constraints

- 磁盘对应关系不可写错：**vdc（7 TB）挂 `/data`，vdb（1 TB）挂 `/data-bak`**。
- 分区（Task 3 步骤 2）和格式化（Task 3 步骤 3）各只许执行一次，重复执行会清空盘。
- 生产编排只在服务器上用 Task 4 步骤 7 的两条命令改，不拿任何拷贝整份覆盖。
- 旧数据卷 `water-erp-be-minio-data` 至少保留 7 天（Task 7 才删）。
- 备份只增不删；`/data-bak` 权限 700；数据盘或备份盘没挂上就不备份。
- 自测不得连真的 docker：跑用例之前先核对 PATH 上排第一的 `docker` 是假的。
- 仓库侧：只 `git add` 本任务列出的文件；`CLAUDE.md` 用 Bash 改（Edit/Write 会被守卫拦）；提交后不主动 push。
- 停机窗口要选在没有开评标进行、没有 AI 分析在跑的时候。
- **发版与迁移之间不要再发第二次版。** 发版脚本（`backend.sh`）会删掉接口容器，容器里新写的附件只有 Task 4 步骤 5 拷得出来；中间再发一次，那一段的附件就没了。先发版后迁移的，发版前必做 Task 3 步骤 7，做完马上发版；实在要在迁移前再发一次，先停下来说明情况。
- **用户执行的命令（Task 2–5、7），每一行的显示宽度不超过 80 列**（汉字算 2）。用户是从对话窗口里复制命令的，窗口 100 列宽，超出的行会被折断、带着换行贴进终端（12-16 实录：一行在正好第 100 列处断开，`ls -l /usr/local/bin/docker` 变成了 `ls -l` 和下一条命令）。长命令用 `\` 续行、变量或多行文本（heredoc）拆开。

## Review Focus

1. 数据盘或备份盘没挂上时脚本照常跑，拿空目录当备份 → Task 1 用例 1、2 钉住。
2. `.env.backend` 里凭据带引号、带回车、同名键出现两次，取错值 → Task 1 用例 3 钉住（样本 env 三种情况都带）。
3. 定时任务和手工运行撞在一起，两轮镜像互相覆盖 → Task 1 用例 8 钉住。
4. `mc mirror` 中途失败（备份盘写满、MinIO 没起），脚本仍报成功 → Task 1 用例 6 钉住。
5. 取基线之后还有上传进来，迁移后数字对不上 → Task 4 步骤 2 先停写入方、步骤 3 才取基线，顺序写死在手册里。
6. 发版先于迁移：发版把接口容器连同里面新写的附件一起删掉；或者迁移时把发版前拷出来的那一份当成镜像自带的文件删了 → Task 3 步骤 7 发版前先拷、加法不相等不删；Task 4 步骤 5 先拷到暂存目录再并进去，数据盘上原有的一个不碰。两段都抽出来用假的 docker 试过（情形与变异核对见执行记录）。

---

## 文件结构

| 文件 | 动作 | 职责 |
|---|---|---|
| `backend/backup-databak.sh` | 新建 | 生产每日备份脚本（Task 1），拷到生产 `/home/develop-back/` |
| `backend/backup-databak.selftest.sh` | 新建 | 上面那个脚本的自测，只用临时目录和假的 docker（Task 1） |
| `backend/docker-compose.backend-run.yml` | 修改 | 同步生产的两处挂载（Task 6） |
| `.dockerignore` | 修改 | 排除 `apps/api/uploads`，镜像不再带开发机的上传文件（Task 6） |
| `backend/README.md`、`docs/db-backup.md`、`CLAUDE.md` | 修改 | 记一笔生产存储布局和备份做法（Task 6） |
| `~/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml` | 修改（仓库外） | 生产编排的桌面拷贝，Task 4 完成后同步（Task 6） |

---

### Task 1: 备份脚本与自测（仓库）

**Files:**
- Create: `backend/backup-databak.sh`
- Test: `backend/backup-databak.selftest.sh`

**Interfaces:**
- Consumes: 无。
- Produces: 命令 `backup-databak.sh [--dry-run] [--stdout]`。退出码 0 成功、1 失败。环境变量可覆盖全部路径（自测靠这个）：`DATA_DIR`（缺省 `/data`）、`BAK_DIR`（`/data-bak`）、`APP_HOME`（`/home/develop-back`）、`MINIO_IMAGE`（`minio/minio:latest`）、`MINIO_URL`（`http://127.0.0.1:9000`）、`LOG_FILE`（`/var/log/water-erp-backup.log`）、`LOCK_FILE`（`/var/lock/water-erp-backup.lock`）。Task 5 安装它。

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
Expected: 用例 0 之后的用例全部失败，最后一行 `自测通过：0 项，失败 N 项`（脚本还不存在）。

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
- `copy_tree <源> <目标>`：`mkdir -p` 目标后 `cp -au "<源>/." "<目标>/"`，源不存在就记一句跳过。
- `main`：解析参数；`exec 9>"$LOCK_FILE"` 后 `flock -n 9 || die "上一轮备份还没结束"`；依次 `ensure_mounted` 数据盘、备份盘；读凭据（任一为空就 `die "读不到 MinIO 的账号或口令"`）；`backup_minio`（失败 `die "MinIO 镜像出错"`）；`copy_tree` 私钥目录（`$APP_HOME/data/api-data`）、附件目录（`$DATA_DIR/water-erp/api-uploads`）；`cp -p` 编排与 `.env.backend` 到 `$BAK_DIR/water-erp/config/`；末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒`（`S` 取 `$SECONDS`）。`--dry-run` 时每个动作改成 `log "[干跑] <本来要执行的命令>"`。

- [ ] **Step 4: 跑自测，确认是绿的**

Run: `bash backend/backup-databak.selftest.sh`
Expected: 8 个用例全过，最后一行 `自测通过：N 项，失败 0 项`。

- [ ] **Step 5: 变异核对（改坏一处，自测要变红；每条改完改回去）**

Run: `bash backend/backup-databak.selftest.sh`
Expected:
- 给 `mc mirror` 加上 `--remove`：用例 3、4 变红（假 docker 见到 `--remove` 就以 9 退出）。
- 把 `ensure_mounted` 里数据盘那一次调用删掉：用例 1 变红。
- 把 `-e MINIO_SECRET_KEY` 换成 `-e MINIO_SECRET_KEY="$MINIO_SECRET_KEY"`：用例 3 变红（口令出现在命令行里）。
- 把 `flock -n 9 ||` 去掉：用例 8 变红。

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
- `command -v` 找得到 `flock`、`mountpoint`（都在 `/usr/bin`）和 `docker`（12-16 实测在 `/usr/local/bin`，不在定时任务默认的 PATH 里，所以 Task 5 步骤 4 的定时那一行自带 PATH）。缺哪个就停。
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

- [ ] **Step 7: 发版前先把附件拷到数据盘（只在发版先于 Task 4 时做）**

接口容器的 `uploads/` 现在没有挂卷，发版脚本会把这个容器删掉重建。容器建好以后生产自己写的附件和「完成项目」的归档文件都只在容器里，删了就没了——所以发版前先拷到数据盘。发版以后、Task 4 之前新写的又落在新的容器里，Task 4 步骤 5 把那一份并进来。

容器里是「镜像自带的开发文件」加「生产自己写的」两种。镜像自带的文件，修改时间都早于容器的创建时间；按这个界限分开：先整个拷出来，数一数加法对不对，对了才删掉镜像自带的那部分。

**做完这一步接口是停着的，必须马上发版**，中间不要做别的。做完又不发版、把接口拉起来接着用：这以后再传的附件不在拷出来的这一份里，下次发版时会丢——遇到这种情况先停下来说明，不要原样再跑一遍（整段见到数据盘上已经有文件也会停）。

整段包在 `( … )` 里：数据盘没挂上、数据盘上已经有文件，停在停接口之前；拷不出来、加法不相等，停在删除之前。出现最后一行「接口容器现在是停着的——接着就发版」才算过。

```bash
(
set -e
cd /home/develop-back
F=docker-compose.backend-run.yml
C=water-erp-be-api
U=/data/water-erp/api-uploads
mountpoint -q /data || { echo "/data 没挂上——停在这里"; exit 1; }
if find "$U" -type f 2>/dev/null | grep -q .; then
    echo "$U 里已经有文件——停在这里，把输出贴回来"
    exit 1
fi
docker-compose -f "$F" stop api \
  || { echo "接口停不下来——停在这里，把输出贴回来"; exit 1; }
T=$(docker inspect -f '{{.Created}}' $C)
IMGID=$(docker inspect -f '{{.Image}}' $C)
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
echo "剔除镜像自带的开发文件以后剩下 $LEFT 个"
echo "接口容器现在是停着的——接着就发版"
)
```

Expected: 加法两边相等。`生产自写` 是上次发版以来生产自己写的附件和归档文件数，是 0 也正常；最后一行出现「接口容器现在是停着的——接着就发版」，做完**马上发版**。

出现「…停在这里」的任何一句，或没有最后一行，把输出贴回来，不要原样再跑一遍。「/data 没挂上」「已经有文件」这两句出现在停接口之前，接口没停；其余几句之后接口是停着的——不打算马上发版的话，先执行下面这一条把接口拉起来。

「拷不出来」说明这个镜像里根本没有 `uploads/` 目录、容器里也没写过文件（`.dockerignore` 改过之后的新镜像就是这样）：没有东西要抢救，直接发版。

```bash
cd /home/develop-back && docker-compose -f docker-compose.backend-run.yml \
  start api
```

---

### Task 4: 停机迁移（用户执行）

**Files:** 生产编排 `/home/develop-back/docker-compose.backend-run.yml`（两处）、`/data/water-erp/minio`、`/data/water-erp/api-uploads`。

Task 4 全程在同一个终端里做：步骤 2、5 定下的变量 `F`、`V`、`C`、`T`、`U` 后面要用。任何一步不是预期结果就停下，把输出发回来。

步骤 5 会打印「数据盘上原有 R1 ＋ 容器里新写 R2」。先发版后迁移的，`R1` 是发版前（Task 3 步骤 7）拷到数据盘的数，`R2` 是发版以后新写的；先迁移后发版的，`R1` 是 0。两种都对。从这一次发版到做完 Task 4，中间不要再发版（见 Global Constraints）。

生产的 docker-compose 是 v2。步骤 8–10 的 `up` 一律带 `--no-deps`：只动点名的那个服务，不去启动、不去等、也不去重建它依赖的 postgres、redis——这个窗口里它们一直在正常运行。不带的话，v2 也只会在依赖的配置变了时才重建它们（开发机 Compose 2.40 用两个一次性容器实测过；生产是 2.24.7，没实测），带上就不靠这条规矩。代价是接口启动时不再等 postgres、redis 就绪，所以步骤 9 先看一眼它们在运行。`--force-recreate` 后面一定要跟服务名：不带的话整栈重建。

- [ ] **Step 1: 选窗口**

:3007 上没有开标大厅在进行、评标管理页没有 AI 分析在跑。停机预计几分钟到十分钟（估计值）。

- [ ] **Step 2: 停写入方**

```bash
cd /home/develop-back
F=docker-compose.backend-run.yml
V=/var/lib/docker/volumes/water-erp-be-minio-data/_data
C=water-erp-be-api
T=$(docker inspect -f '{{.Created}}' $C); echo "接口容器创建于 $T"
docker-compose -f "$F" stop api ai-worker
docker ps -a --format '{{.Names}}\t{{.Status}}' \
  | grep -E 'water-erp-be-(api|ai-worker)\b'
```

Expected: 两个容器都是 `Exited (0)`。

- [ ] **Step 3: 取基线（写入方已停，数字不会再变）**

```bash
docker exec -i water-erp-be-minio sh <<'EOF'
mc alias set chk http://127.0.0.1:9000 \
  "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc ls chk && mc du chk/water-erp
mc alias rm chk >/dev/null
EOF
echo "MinIO 数据目录文件数: $(find "$V" -type f | wc -l)"
```

Expected: 桶清单（应只有 `water-erp/`）、`mc du` 的对象数与大小、文件数。把这三个数记下来，步骤 6 和步骤 8 要对。

- [ ] **Step 4: 停 MinIO**

```bash
docker-compose -f "$F" stop minio
docker ps -a --format '{{.Names}}\t{{.Status}}' | grep 'water-erp-be-minio'
```

Expected: `Exited (0)`。

- [ ] **Step 5: 迁出附件（接口容器已停，不再有写入）**

接口容器的 `uploads/` 里是「镜像自带的开发文件」加「这个容器建好以后生产自己写的」。镜像自带的文件，修改时间都早于容器的创建时间 `T`；按这个界限分开：先整个拷到数据盘上的暂存目录，数一数加法对不对，对了才删掉镜像自带的那部分，再并进 `/data/water-erp/api-uploads`。数据盘上原有的文件（发版前拷出来的那一份，或者没有）一个不碰，只有路径相同的时候以容器里的为准。

整段包在 `( … )` 里：数据盘没挂上、暂存目录建不出来（多半是重跑）、拷不出来、加法不相等，都停在删除之前。出现最后一行「并进 … 以后共 N 个文件」才算过。

```bash
U=/data/water-erp/api-uploads
(
set -e
mountpoint -q /data || { echo "/data 没挂上——停在这里"; exit 1; }
IMGID=$(docker inspect -f '{{.Image}}' $C)
IMG_N=$(docker run --rm --network none --entrypoint sh "$IMGID" \
  -c 'find /app/apps/api/uploads -type f 2>/dev/null | wc -l')
IN=/data/water-erp/api-uploads.incoming
mkdir "$IN" \
  || { echo "暂存目录建不出来（已经做过这一步？）——停在这里"; exit 1; }
docker cp $C:/app/apps/api/uploads/. "$IN/" \
  || { echo "拷不出来——停在这里，把输出贴回来"; exit 1; }
ALL=$(find "$IN" -type f | wc -l)
NEW=$(find "$IN" -type f -newermt "${T:0:16}:00Z" | wc -l)
echo "镜像自带 $IMG_N ＋ 生产自写 $NEW ＝ $((IMG_N + NEW))；实际拷出 $ALL"
[ "$((IMG_N + NEW))" = "$ALL" ] \
  || { echo "加法不相等——停在这里，什么都没删，把输出贴回来"; exit 1; }
find "$IN" -type f ! -newermt "${T:0:16}:00Z" -delete \
  || { echo "剔除出错——停在这里，把输出贴回来"; exit 1; }
find "$IN" -mindepth 1 -type d -empty -delete
R2=$(find "$IN" -type f | wc -l)
[ "$R2" = "$NEW" ] \
  || { echo "剔除后剩下 $R2 个，应该是 $NEW 个——停在这里"; exit 1; }
mkdir -p "$U"
R1=$(find "$U" -type f | wc -l)
echo "数据盘上原有 $R1 ＋ 容器里新写 $R2 ＝ $((R1 + R2))"
cp -a "$IN/." "$U/" \
  || { echo "并进去出错——停在这里，暂存目录 $IN 保留着"; exit 1; }
echo "并进 $U 以后共 $(find "$U" -type f | wc -l) 个文件"
rm -rf "$IN"
)
```

Expected: 加法两边相等。`生产自写` 是这个容器建好以来生产自己写的附件和归档文件数，是 0 也正常。下一行「数据盘上原有 R1 ＋ 容器里新写 R2」：`R1` 是发版前拷到数据盘的数（Task 3 步骤 7 的最后一行；没做过步骤 7 就是 0），`R2` 等于上一行的 `生产自写`。最后一行的数等于 `R1 ＋ R2`；同一路径发版前后各写过一次的会少几个，以容器里的为准。把这个数记下来，步骤 9 要对。

出现「…停在这里」的任何一句，或没有最后一行，把输出贴回来，不要原样再跑一遍。此时什么都没丢：数据盘上原有的没动；停在「并进去出错」之后的，暂存目录 `/data/water-erp/api-uploads.incoming` 原样留着。

「拷不出来」说明这个镜像里根本没有 `uploads/` 目录、容器里也没写过文件（`.dockerignore` 改过之后的新镜像就是这样）：本步没有东西要迁，执行 `rmdir /data/water-erp/api-uploads.incoming` 把空的暂存目录收掉，继续下一步。

- [ ] **Step 6: 复制 MinIO 数据并比对**

```bash
cp -a "$V/." /data/water-erp/minio/
diff -r "$V" /data/water-erp/minio && echo "旧数据卷与新目录逐字节一致"
N=$(find /data/water-erp/minio -type f | wc -l)
echo "新目录文件数: $N"; du -sh /data/water-erp/minio
```

Expected: `逐字节一致`；文件数等于步骤 3 的文件数。不一致就停（此时什么都没改，直接 `docker-compose … start minio api ai-worker` 恢复原状）。

- [ ] **Step 7: 改编排（整段一起粘贴）**

整段包在 `( … )` 里：已经改过（重跑了）就停，不去改第二遍；备份没做成就不改；改完让 docker-compose 加载一遍，加载不了就停在这里。`diff` 之后出现「编排语法没问题」才算过。

```bash
(
set -e
B=$F.bak-20261216
if grep -qE 'water-erp/(minio|api-uploads):' "$F"; then
    echo "编排已经改过了——停在这里，把输出贴回来"
    exit 1
fi
[ -e "$B" ] || cp -p "$F" "$B" \
  || { echo "备份没做成——停在这里，把输出贴回来"; exit 1; }
L1='- water-erp-be-minio-data:/data'
L2='- /data/water-erp/minio:/data'
N1='# 2026-12-16 迁到数据盘。旧数据卷 water-erp-be-minio-data 保留作回退：'
N2='# 回退时删掉下一行开头的 #，给再下一行开头加上 #'
sed -i "s|^\(\s*\)${L1}\$|\1${N1}\n\1${N2}\n\1# ${L1}\n\1${L2}|" \
  "$F" || { echo "改 MinIO 那一行出错——停在这里"; exit 1; }
L1='- \./data/api-data:/app/apps/api/\.data'
L2='- /data/water-erp/api-uploads:/app/apps/api/uploads'
N1='# 项目管理附件的本地主轨与「完成项目」归档目录（2026-12-16）：'
N2='# 不挂卷则每次重建容器即丢'
sed -i "s|^\(\s*\)${L1}\$|&\n\1${N1}\n\1${N2}\n\1${L2}|" "$F" \
  || { echo "改接口容器那一段出错——停在这里"; exit 1; }
diff "$B" "$F" || true
docker-compose -f "$F" config --quiet \
  || { echo "编排加载不了——停在这里，把输出贴回来"; exit 1; }
echo "编排语法没问题"
)
```

Expected: `diff` 只有两段——原来 `- water-erp-be-minio-data:/data` 那一行换成四行（两行说明、注释掉的旧行、`/data/water-erp/minio:/data`），`api-data` 那行下面多三行（两行说明、`/data/water-erp/api-uploads:/app/apps/api/uploads`）；最后一行是「编排语法没问题」。出现「…停在这里」的任何一句，或者没有最后一行，把输出贴回来，不要原样再跑一遍。

- [ ] **Step 8: 起 MinIO 并核对**

```bash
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

Expected: `running`；`/data/water-erp/minio -> /data`；对象数与大小等于步骤 3。不一致就走步骤 10 回退。

- [ ] **Step 9: 起接口与分析进程并核对**

```bash
docker ps --format '{{.Names}}\t{{.Status}}' \
  | grep -E 'water-erp-be-(postgres|redis)\b'
docker-compose -f "$F" up -d --no-deps --force-recreate api
docker-compose -f "$F" up -d --no-deps ai-worker
sleep 40
docker inspect -f '{{.State.Health.Status}}' water-erp-be-api
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/health
docker inspect water-erp-be-api --format \
  '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
docker ps --format '{{.Names}}\t{{.Status}}' | wc -l
find "$U" -type f | wc -l
```

Expected: 头两行 postgres、redis 都是 `Up`（带健康检查的后面跟着 `(healthy)`；不是就停）。然后 `healthy`（启动宽限 90 秒内可能先显示 `starting`，再等一会儿）；`200`；两行挂载（`/home/develop-back/data/api-data`、`/data/water-erp/api-uploads`）；容器数 8；最后一个数是附件文件数，等于步骤 5 最后一行的数。

再在门户上手工过一遍：打开任意项目的一个附件；下载任意一个文件；在项目管理里新传一个附件，然后再执行一次 `find "$U" -type f | wc -l`，比刚才多 1。

- [ ] **Step 10: 回退（只在步骤 8 核对不过时用）**

只退 MinIO 这一处。接口容器的 `uploads/` 挂载不退：旧接口容器在步骤 9 重建时就没有了，附件只剩数据盘上这一份，摘掉挂载接口反而看不到它们。步骤 9 核对不过的不要回退——那时 MinIO 已经核对通过，没有可退的东西，把输出发回来再查。

第一条把旧数据卷那一行前面的 `#` 去掉、给数据盘那一行加上（就是步骤 7 写进去的那两行说明说的做法）。

```bash
sed -i -e 's|^\(\s*\)# \(- water-erp-be-minio-data:/data\)$|\1\2|' \
  -e 's|^\(\s*\)\(- /data/water-erp/minio:/data\)$|\1# \2|' "$F"
diff "$F.bak-20261216" "$F"
docker-compose -f "$F" up -d --no-deps --force-recreate minio
```

回到旧数据卷，步骤 8 之后新写入的对象只在新目录里（`/data/water-erp/minio`），不会丢。`diff` 里应当只有这些：接口容器 `uploads/` 那三行（两行说明、一行挂载），MinIO 那一段多出的三行注释（两行说明、注释掉的数据盘那一行）。有别的差异就停下贴输出。

---

### Task 5: 安装备份作业并首跑（用户执行；依赖 Task 1）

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
Expected: 开发机上是 `-rwxr-xr-x`；两边 sha256 相同，都是 `18138753545c545b5d2faaa1f3c9b8959a0323be932f72168bf80f8c4aec88cc`。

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

Expected: 每个动作一行 `[干跑] …`，结尾 `备份完成｜MinIO 对象 0｜附件文件 0｜耗时 0 秒`（数量是备份盘上现有的，第一次是 0）；`/data-bak/water-erp` 下没有新东西。结尾是「备份失败｜私钥目录不存在（…）」的话，说明 `/home/develop-back/data/api-data` 不在，把输出发回来。

- [ ] **Step 3: 首跑**

```bash
/home/develop-back/backup-databak.sh --stdout
find /data-bak/water-erp/minio -type f | wc -l
```

Expected: 末行 `备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒`，文件数等于步骤 3（Task 4）里的对象数（另有别的桶时把各桶加起来）。末行带着「没备份：附件目录」就停下贴输出：`/data/water-erp/api-uploads` 应该在（Task 3 建过、Task 4 迁入）。

- [ ] **Step 4: 加定时（在同一个终端里做）**

```bash
systemctl is-enabled crond; systemctl is-active crond
CMD='/home/develop-back/backup-databak.sh'
CMD="$CMD >> /var/log/water-erp-backup.log 2>&1"
( crontab -l 2>/dev/null; echo "10 4 * * * $CMD" ) | crontab -
crontab -l | grep backup-databak
```

Expected: `enabled`、`active`（crond 没开的话先 `systemctl enable --now crond`）；然后那一行在，内容是 `10 4 * * * /home/develop-back/backup-databak.sh >> /var/log/water-erp-backup.log 2>&1`。第四行只执行一次，重复执行会多出一行相同的。

这一行不用写 PATH：定时任务默认的 PATH（`/usr/bin:/bin`）里没有 docker（生产在 `/usr/local/bin`），脚本自己把它补进去。输出追加进同一个日志文件：开头两行也落在里面，一轮完整的备份是 6 行。

加完立刻照定时任务的环境再跑一次（环境变量清空，只留 cron 给的那几个；命令就是定时那一行里的 `$CMD`），不用等到第二天才知道它自己跑不跑得通：

```bash
env -i HOME=/root LOGNAME=root SHELL=/bin/bash PATH=/usr/bin:/bin \
  /bin/bash -c "$CMD"
echo "rc=$?"
tail -6 /var/log/water-erp-backup.log
```

Expected: 屏幕上只有 `rc=0`；日志最后 6 行是一轮完整的备份——「开始备份」「日志写入」「MinIO 镜像」「私钥目录」「附件目录」「备份完成｜MinIO 对象 N｜附件文件 M｜耗时 S 秒」。附件目录不在时第 5 行是「跳过｜附件目录…」、末行带「没备份：附件目录」。

第二天 04:10 之后执行 `tail -6 /var/log/water-erp-backup.log`：第一行「开始备份」的时间是当天 04:10，末行是「备份完成｜…」——上一条是照着定时任务的环境手工跑的，这一条确认定时任务自己确实触发了；不是就把那几行贴回来。

以后看这份日志只看末行：带「没备份：附件目录」是 `/data/water-erp/api-uploads` 不在；「备份失败｜…」按那句话查。其中「上一轮备份还没结束」连续出现，是有备份容器卡住、占着锁，用 `docker ps --filter ancestor=minio/minio:latest --format '{{.ID}}\t{{.Names}}\t{{.Command}}\t{{.Status}}'` 找出 `water-erp-be-minio` 以外的那一行，`docker rm -f <它的 ID>`。这套备份没有告警，失败只有日志里这一行。

- [ ] **Step 5（可选）: 还原演练**

第二行把 env 文件里 MinIO 账号、口令两行导出成变量，要求这两行的值不带引号、不带空格（生产 env 的桌面拷贝核对过是这样；不是的话先手工 `export` 这两个变量，跳过这一行）。

```bash
E=/home/develop-back/.env.backend
export $(grep -E '^MINIO_(ACCESS|SECRET)_KEY=' "$E" | tr -d '\r')
docker run --rm -i --network host \
  -e MINIO_ACCESS_KEY -e MINIO_SECRET_KEY \
  -v /data-bak/water-erp/minio:/backup:ro \
  --entrypoint sh minio/minio:latest <<'EOF'
mc alias set src http://127.0.0.1:9000 \
  "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null &&
mc mb src/restore-drill >/dev/null &&
mc mirror /backup/water-erp src/restore-drill >/dev/null &&
echo "差异行数: $(mc diff src/water-erp src/restore-drill | wc -l)" &&
mc rb --force src/restore-drill >/dev/null && echo "临时桶已删"
EOF
unset MINIO_ACCESS_KEY MINIO_SECRET_KEY
```

Expected: `差异行数: 0`、`临时桶已删`。会在生产 MinIO 里建一个临时桶再删掉，不想做可以跳过（开发机上用 1371 个对象演练过，零差异）。

---

### Task 6: 仓库同步与文档（Task 4 核对通过之后；执行者做）

**Files:**
- Modify: `backend/docker-compose.backend-run.yml`
- Modify: `.dockerignore`
- Modify: `backend/README.md`、`docs/db-backup.md`、`CLAUDE.md`
- Modify（仓库外）: `~/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml`

- [ ] **Step 1: 同步仓库编排 `backend/docker-compose.backend-run.yml`**

动手前先把本分支变基到当时的 main：2026-12-16 起仓库编排里多了同事加的 `score-template-backfill` 服务，在旧底稿上改会冲突。

把 Task 4 步骤 7 那一段原样跑一遍（在 `backend/` 下，`F` 指这份文件），结果与生产上一致：`minio` 的 `volumes:` 里旧的 `- water-erp-be-minio-data:/data` 换成两行说明、注释掉的旧行、`- /data/water-erp/minio:/data`；`api` 的 `volumes:` 列表（已经有了，在 `extra_hosts:` 之前）里 `./data/api-data` 那行下面多两行说明和 `- /data/water-erp/api-uploads:/app/apps/api/uploads`。不另起 `volumes:` 段——`api` 已经有，重复的键会让编排加载失败。顶层 `volumes:` 里的 `water-erp-be-minio-data` 声明留着。

- [ ] **Step 2: 桌面拷贝同步**

对 `~/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml` 在它所在的目录下再跑一遍同一段（`F` 指这份文件）。

- [ ] **Step 3: 验证两份编排**

Run:
```bash
python3 -I -c '
import sys, yaml
for p in sys.argv[1:]:
    s = yaml.safe_load(open(p, encoding="utf-8"))["services"]
    print(p); print("  minio:", s["minio"]["volumes"]); print("  api:  ", s["api"]["volumes"])' \
  backend/docker-compose.backend-run.yml "/home/asus/桌面/生产服务器脚本/10.60.14.14/docker-compose.backend-run.yml"
```
Expected: 两份的 `minio` 都是 `['/data/water-erp/minio:/data']`；`api` 都含 `/data/water-erp/api-uploads:/app/apps/api/uploads`。

- [ ] **Step 4: `.dockerignore` 排除 `apps/api/uploads`**

在「运行时数据/日志目录」那一块后面加：

```
# 项目管理附件的本地主轨（开发机上近 1GB 真实文件）：运行时数据，不进镜像（2026-12-16）
apps/api/uploads
```

- [ ] **Step 5: 验证排除生效**

Run:
```bash
printf 'FROM alpine:3.20\nCOPY apps/api/uploads/ /x/\n' | docker build --no-cache --progress=plain -f - . 2>&1 | tail -3
```
Expected: 构建报找不到 `apps/api/uploads`（目录被整体排除，上下文里没有它）。

- [ ] **Step 6: 文档**

- `backend/README.md`「五、要点与注意」加第 10 条：接口容器的 `uploads/` 与 MinIO 在生产必须挂到数据盘 `/data/water-erp/…`，`/data` 没挂上时 Docker 不启动（systemd drop-in），备份脚本 `backend/backup-databak.sh` 每天 04:10 写 `/data-bak`；详见设计文档与本手册。同一条里写明：生产机上的编排以生产机上的文件为准，要加新服务只把那一段加进去，不拿仓库版整份覆盖。
- `backend/README.md` 里 `score-template-backfill` 那一条（2026-12-16 加的）写着「先把仓库版 compose 拷过去（diff 确认后覆盖）」：改成只把那一段加到生产机上的文件里。迁移以后拿仓库版整份覆盖，数据盘的两处挂载就没了——接口容器回到「附件只在容器里」、MinIO 对着一个新建的空数据卷运行（数据还在 `/data/water-erp/minio`，只是看不到）。
- `docs/db-backup.md` 第 40 行那条「MinIO 文件不在本备份内」后面补一句：生产由 `backend/backup-databak.sh` 每日镜像到备份盘 `/data-bak`。
- `CLAUDE.md` 在「运维环境变量（2026-07 production hardening）」列表里加一条「**生产存储布局（2026-12-16）**」：vdc 挂 `/data`（MinIO 数据卷与接口容器 `uploads/` 都在上面）、vdb 挂 `/data-bak`（每日备份，`backend/backup-databak.sh`）、`docker.service` 有 `RequiresMountsFor=/data`、`apps/api/uploads` 不进镜像；设计 `docs/superpowers/specs/2026-12-16-prod-data-disks-minio-migration-design.md`。用 Bash 改（python 定位那一行后插入）。

- [ ] **Step 7: 提交**

```bash
git add backend/docker-compose.backend-run.yml .dockerignore backend/README.md docs/db-backup.md CLAUDE.md
git commit -m "chore(backend): 生产存储布局同步——MinIO 与附件目录挂数据盘、镜像排除开发机上传文件"
```

CLAUDE.md 若被钩子或守卫改动，单独核对后再并入同一提交。

---

### Task 7: 收尾（之后做）

- [ ] **Step 1: 稳定运行 7 天后删旧数据卷（用户执行）**

```bash
docker ps -a --filter volume=water-erp-be-minio-data --format '{{.Names}}' \
  | wc -l
docker volume rm water-erp-be-minio-data
```

Expected: 第一条是 0（没有容器再用它），第二条输出卷名。随后把生产编排里那两行注释和顶层 `water-erp-be-minio-data` 声明删掉（三份：生产、桌面拷贝、仓库）。

- [ ] **Step 2: 下一次重启后核对（用户执行）**

```bash
findmnt /data /data-bak
systemctl is-active docker
docker ps -q | wc -l
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/health
```

Expected: 两行挂载；`active`；容器数 8；`200`。Docker 没起来的话先看 `systemctl status data.mount`。

- [ ] **Step 3: 更新记忆**

把 `minio-retention-and-prod-location.md` 改成迁移后的布局，索引行同步。

---

## 执行记录（2026-12-16）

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
