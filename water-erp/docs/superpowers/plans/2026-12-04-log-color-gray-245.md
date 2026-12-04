# 日志灰字改用 256 色固定灰（245）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 控制台日志的灰色段落不再跟终端调色板走，固定为 256 色的 245（`#8a8a8a`）——黑底上清楚可读，仍比正文暗一档。

**Architecture:** 只改 `logging/log-color.util.ts`：色调表里一个色调可以从「一段码」变成「多段码」，`paint` 按顺序把各段拼进同一个转义序列；灰色由 `90` 改为 `38;5;245`。四个 spec 里 18 处旧序列字面量机械替换，加一条叠加用例，一条剥离正则改认多段。CLAUDE.md 同步一句。无迁移、无新环境变量、无接口变化。

**Tech Stack:** TypeScript（API，`target: ES2021`）、jest + ts-jest；ANSI SGR 256 色序列 `ESC[38;5;245m`。

**Spec:** `water-erp/docs/superpowers/specs/2026-11-26-backend-logging-upgrade-design.md` 第 12 节（追加 2026-12-04：灰色改用 256 色的固定灰）

## Global Constraints

- 灰色 = 256 色的 245（`#8a8a8a`），转义序列 `ESC[38;5;245m`；源码里写成 `\u001b[38;5;245m`。
- 重置仍是 `ESC[0m`。其它色调不变，仍是 16 色序列：加粗 1、红 31、绿 32、黄 33、洋红 35、青 36。
- 着色关闭时输出不变：纯文本，与着色前逐字一致，一个转义码都不带。
- 转义码只出自 `paint`，只包已净化的文本；不许放宽净化。
- 不加灰度环境变量。
- `paint` 的签名不变：`paint(on: boolean, tones: LogTone | LogTone[], text: string): string`；`LogTone` 的取值不变。
- 在 `.worktrees/` 下的隔离工作区里做（主工作区有别的会话的未提交改动，`:4001` 带着监听，在主工作区改源码会重启它）；依赖用符号链接接主工作区的，不装包。
- 测试：在隔离工作区的 `water-erp/apps/api` 下用 `node_modules/.bin/jest` 直跑；类型检查用 API 自己的 `node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false`（别在 `apps/api` 跑根目录的 tsc，会毁掉运行中的 `dist`）。
- 只 `git add` 明确的路径（工作区里永远不 `-A`）；提交信息末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- CLAUDE.md 经 Bash 改（ARS 守卫拦 Edit/Write），在主工作区单独一个提交，不放进分支提交。
- 不推送。生产要重新出接口镜像（api 与 ai-worker 一并 recreate），由用户决定。

## Review Focus

- **灰与加粗叠加，灰在前或在后**：必须仍是一个合法的转义序列，结束后复位。→ Task 1 Step 1 新用例的两条断言。
- **测试里剥离转义码的正则只认一段可选的分号**：遇到 `38;5;245` 会漏剥，长度断言失真。→ Task 1 Step 1 把 `?` 改成 `*`；原长度断言在漏剥时会红（漏剥后 551 > 540）。
- **着色关闭时的输出**：不许因为改了色调表而多出一个字符。→ 现有用例守着（`paint(false, …)`、`formatRequestLine(…, { color: false })`、`AppLogger` 默认策略那条），Task 1 Step 4 重跑即核。
- **净化不放宽**：转义码只能包净化后的文本。→ 现有用例「着色不放松净化」两条（`app-logger.spec.ts`、`request-line.util.spec.ts`），Task 1 Step 4 重跑即核。
- **没法用用例覆盖，记在这里**：不支持 256 色的终端会把 `38;5;245` 就近近似成它有的颜色（多半仍是亮黑，或变成白）。用户已在生产那个网页运维终端上试过 245；别的终端要清楚就 `LOG_COLOR=off` 回纯文本。

---

### Task 1: 灰色改 256 色 245（实现与用例）

**Files:**
- Modify: `water-erp/apps/api/src/logging/log-color.util.ts:17-35`
- Test: `water-erp/apps/api/src/logging/log-color.util.spec.ts:7`
- Test: `water-erp/apps/api/src/logging/app-logger.spec.ts:36,59-60`
- Test: `water-erp/apps/api/src/logging/request-line.util.spec.ts:48-88`
- Test: `water-erp/apps/api/src/logging/request-line.spec.ts:56,60`

**Interfaces:**
- Consumes: 无（不依赖其它任务）。
- Produces: `paint(on, tones, text)` 签名不变；`'gray'` 色调的输出由 `ESC[90m` 变为 `ESC[38;5;245m`。Task 2 的文档引用这一取值。

- [ ] **Step 1: 把四个 spec 里的旧序列改成新的，加一条叠加用例（RED）**

机械替换——四个文件里共 18 处 `\u001b[90m`（依次 1 / 3 / 11 / 3）全部换成 `\u001b[38;5;245m`：

```bash
cd water-erp/apps/api/src/logging
sed -i 's/\\u001b\[90m/\\u001b[38;5;245m/g' log-color.util.spec.ts app-logger.spec.ts request-line.util.spec.ts request-line.spec.ts
grep -c 'u001b\[90m' log-color.util.spec.ts app-logger.spec.ts request-line.util.spec.ts request-line.spec.ts   # 四个都是 0
```

`request-line.util.spec.ts:88` 的剥离正则由只认一段改成认多段：

```ts
expect(long.replace(/\u001b\[\d+(;\d+)*m/g, '').length).toBeLessThan(540);
```

`log-color.util.spec.ts` 的 `describe('paint（着色的唯一出口）')` 里新增一条：

```ts
it('灰色用 256 色的 245（#8a8a8a），不用 16 色的「亮黑」——亮黑多亮由终端调色板决定，网页运维终端里黑底上看不清（2026-12-04 用户四档选定）', () => {
  // 多段码的色调与加粗叠加（灰在前或在后）：仍拼成一个转义序列，结束后复位
  expect(paint(true, ['bold', 'gray'], 'x')).toBe('\u001b[1;38;5;245mx\u001b[0m');
  expect(paint(true, ['gray', 'bold'], 'x')).toBe('\u001b[38;5;245;1mx\u001b[0m');
});
```

- [ ] **Step 2: 跑一遍，确认是红的**

Run（隔离工作区的 `water-erp/apps/api` 下）：`node_modules/.bin/jest src/logging`
Expected: FAIL——四个套件里带灰色段的用例都红，差异是收到的 `ESC[90m` 对期望的 `ESC[38;5;245m`；新加的叠加用例红在收到的 `ESC[1;90m` 与 `ESC[90;1m`。

- [ ] **Step 3: 改 `log-color.util.ts`**

- `TONE_CODES` 的值类型由 `number` 改为 `number | readonly number[]`（一个色调对应一段或多段 SGR 码），`gray: [38, 5, 245]`，其余六项不动；表上方用注释写明为什么不用 `90`（亮黑多亮随终端调色板走；2026-12-04 生产网页运维终端黑底上看不清；用户在四档里选定 245）。
- `paint`：把每个色调展开成它的码段（多段的按顺序原样展开），再 `join(';')` 拼进同一个序列；其余逻辑不变（关闭时原样返回、空文本不包、结尾 `\u001b[0m`）。

- [ ] **Step 4: 跑一遍，确认是绿的**

Run：`node_modules/.bin/jest src/logging`
Expected: PASS，5 个套件 59 项（原 58 项加新增 1 项）。

- [ ] **Step 5: 类型、规范与全量回归**

Run:

```bash
node_modules/.bin/tsc --noEmit -p tsconfig.json --incremental false
node_modules/.bin/eslint src/logging
node_modules/.bin/jest --forceExit
```

Expected: tsc 无输出、退出码 0；eslint 无输出（不带 `--fix`）；全量单测全过。若有失败，先在主工作区同一提交上跑同一个套件对照——属别人的既有失败就记下，不在本任务里修。

- [ ] **Step 6: 提交**

```bash
git add water-erp/apps/api/src/logging/log-color.util.ts water-erp/apps/api/src/logging/log-color.util.spec.ts water-erp/apps/api/src/logging/app-logger.spec.ts water-erp/apps/api/src/logging/request-line.util.spec.ts water-erp/apps/api/src/logging/request-line.spec.ts
git commit -m "fix(logging): 灰字改用 256 色的固定灰（245）——黑底上看不清"
```

### Task 2: 文档同步与合回后的核对

**Files:**
- Modify: `CLAUDE.md:562`（「后端日志口径」里「着色（2026-12-02…）」那一条）

**Interfaces:**
- Consumes: Task 1 的取值（`ESC[38;5;245m`、245、`#8a8a8a`）。
- Produces: 无代码。

前提：分支已变基、在新基点上重跑过 Step 4 与 Step 5，并快进合回 main。

- [ ] **Step 1: 在主工作区改 CLAUDE.md**

先确认 `git status --short -- CLAUDE.md` 为空（没有别的会话的未提交改动）。经 Bash，在第 562 行「……在 api 与 ai-worker 两个容器设 `LOG_COLOR=on`**。」之后、「转义码只出自」之前插入这一句：

> 灰色固定为 256 色的 245（`ESC[38;5;245m`，`#8a8a8a`）——**不用 16 色的「亮黑」（SGR 90）**：它多亮随终端调色板走，网页运维终端里黑底上看不清（2026-12-04 生产实录，用户在四档里选定 245）；要固定亮度的色调写成多段码，`paint` 按顺序拼进同一个序列；浅色底的终端里灰字会淡，要清楚就 `LOG_COLOR=off`。

核对：`git diff --stat -- CLAUDE.md` 是 `1 file changed, 1 insertion(+), 1 deletion(-)`；`git diff -- CLAUDE.md | grep -c '^[-+][^-+]'` 为 2（只动了这一行）。

- [ ] **Step 2: 提交**

```bash
git commit --only -m "docs(logging): CLAUDE.md 同步——灰字改用 256 色的固定灰（245）" -- CLAUDE.md
```

- [ ] **Step 3: 核对开发接口起来了**

合回后监听会自动重编译并重启 `:4001`。拿 `git reflog -1 --date=format:'%T' main` 的合回时刻与 `:4001` 进程的启动时刻比，确认重启发生在合回之后。

Run：`curl -s --noproxy '*' -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4001/api/docs`
Expected: `200`。

在跑的 `:4001` 进程环境里没有 `LOG_COLOR`，开发链里仍是纯文本——要在开发链里看到新灰色须 `pnpm dev:kill && pnpm dev`；别的会话在用开发服务器，重启由用户定。

---

## 执行记录

（执行后补：提交号、验证结果、与计划的出入。）
