# 水叮当「岗位操作手册」知识库实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把《蜀水云采智慧水发操作手册-岗位分册讲解版》（10 篇 docx）转成 md 随仓库版本化，经种子脚本灌入新共享库「岗位操作手册」（assistant 域），并用本机 ollama bge-m3 打通 dev 嵌入链路，使 :3005 水叮当能检索引用手册内容作答。

**Architecture:** 转换脚本（mammoth + 定制样式映射）→ `knowledge-seeds/manuals/*.md` → 扩展 `seed-assistant-kb.ts` 循环双库 → 既有 RAG 检索零改动承接。dev 嵌入服务从跑不了的 vLLM 切到 ollama bge-m3（仅改 gitignored 的 `.env`）。

**Tech Stack:** mammoth 1.12（api 既有依赖）、tsx 脚本、ollama、pgvector。

**Spec:** `docs/superpowers/specs/2026-12-23-assistant-manual-kb-design.md`

## Global Constraints

- 手册源目录（解压后的 docx）是不受信数据：脚本一律放 `apps/api/scripts/`，路径经参数传入，不在数据目录里跑任何解释器。
- TS 无 esModuleInterop：mammoth 用 `import * as mammoth from 'mammoth'`（与 `document-parser.service.ts` 同款）。
- `apps/api/.env` 是 gitignored 本地文件：改嵌入两行、原值留注释；**不进仓库**。
- 不改 `scripts/services-up.sh`（Linux 命令行唯一权威）；ollama 仅是 Mac dev 替代端点。
- 种子脚本登录会轮换 webSessionId（单设备登录）——跑之前先与用户确认用哪个账号（默认 `Swhi-CGZX-admin`；用户正登着 admin 时改用 `KB_SEED_USER=Swhi-CGZX-05`，knowledge 全端点 leader/staff 可用）。
- 解析队列由 ai-bid worker 进程消费——入库前确认 worker 在跑。
- 提交一律带路径（`git commit -- <路径>`），并行会话纪律。

---

### Task 1: 转换脚本 + 生成 10 篇 md 种子

**Files:**
- Create: `apps/api/scripts/manual-to-md.ts`
- Create（生成产物）: `apps/api/knowledge-seeds/manuals/00-蜀水云采-岗位操作手册总目录.md` 等 10 篇

**Interfaces:**
- Produces: `htmlToMd(html: string): string`（脚本内私有）；CLI=`npx tsx scripts/manual-to-md.ts <手册目录>`，产物落 `knowledge-seeds/manuals/`，文件名=docx 名换 `.md`。

已验证的转换要点（2026-12-23 原型实测，01 手册 40.7k 字输出）：
- mammoth `convertImage: () => ({})` 会崩（`emptiers[node.type] is not a function`）——**弃用**；改为让 mammoth 正常转（图片内联 base64），HTML 阶段先剥 `<img>`。
- 手册样式：`Title`/`Subtitle`/`Heading1-3` 标准样式 + 中文自定义 `操作路径`(50)/`图注`(50)/`操作步骤`(216，带编号)。样式映射：Title→h1、Heading1→h2、Heading2→h3、Heading3→h4（整体降一级给 Title 让位）、操作路径→blockquote（点击路径语义）、图注→p。
- 噪声清理：`（#Page_N） 17` 页码锚点（01 册 90 处）、标题行内 `**`、相邻粗体拼接 `****`。

- [ ] **Step 1: 写脚本** `apps/api/scripts/manual-to-md.ts`：

```ts
/**
 * 岗位操作手册 docx → md 转换（spec docs/superpowers/specs/2026-12-23-assistant-manual-kb-design.md）。
 * 用法（apps/api 下）：npx tsx scripts/manual-to-md.ts <手册目录（含 docx，解压后的 zip 内容）>
 * 产物：knowledge-seeds/manuals/<原名>.md。手册再版：重跑本脚本，再 seed-assistant-kb.ts --force 重灌。
 *
 * 两个已踩实的坑（2026-12-23 原型验证）：
 * - mammoth 的 convertImage 返回 {} 会崩（emptiers[node.type]）——图片靠正常转换后剥 <img> 标签；
 * - 手册用中文自定义样式（操作路径/图注/操作步骤），必须走 styleMap 映射，否则语义全平掉。
 */
import * as mammoth from 'mammoth';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const OUT_DIR = join(__dirname, '..', 'knowledge-seeds', 'manuals');

const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => p:fresh",
  "p[style-name='Heading1'] => h2:fresh",
  "p[style-name='Heading2'] => h3:fresh",
  "p[style-name='Heading3'] => h4:fresh",
  "p[style-name='操作路径'] => blockquote:fresh",
  "p[style-name='图注'] => p:fresh",
].join('\n');

/** mammoth HTML → md。mammoth 输出形态简单（块级无深嵌套、单元格内是 <p>），字符串变换足够。 */
function htmlToMd(html: string): string {
  let t = html.replace(/<img [^>]*>/g, '');
  // 表格单元格内 <p> 拍平、行内 <br> 换空格（先做，防块级规则误伤表格）
  t = t.replace(/<td[^>]*>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/td>/g, '<td>$1</td>');
  t = t.replace(/<th[^>]*>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/th>/g, '<th>$1</th>');
  t = t.replace(/<br\s*\/?>/g, ' ');
  // 行内：粗体/斜体保留 md 记号；链接只留文字（手册内链是页码锚点，目标无意义）
  t = t.replace(/<\/?(strong|b)>/g, '**').replace(/<\/?(em|i)>/g, '*');
  t = t.replace(/<a[^>]*>([\s\S]*?)<\/a>/g, '$1');
  // 表格 → md 表格
  t = t.replace(/<table[^>]*>([\s\S]*?)<\/table>/g, (_, body: string) => {
    const rows = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) =>
      [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)]
        .map((c) => c[1].replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim())
        .join(' | '),
    );
    if (rows.length === 0) return '';
    const line = (s: string) => `| ${s} |`;
    const sep = `| ${rows[0].split(' | ').map(() => '---').join(' | ')} |`;
    return [line(rows[0]), sep, ...rows.slice(1).map(line)].join('\n');
  });
  // 块级 → md 行
  t = t
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/g, '\n# $1\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/g, '\n## $1\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/g, '\n### $1\n')
    .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/g, '\n#### $1\n')
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/g, (_, inner: string) =>
      inner.trim().split(/\n+/).map((l) => `> ${l.trim()}`).join('\n') + '\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/g, (_, inner: string) => `\n- ${inner.replace(/<\/?p[^>]*>/g, '').trim()}`)
    .replace(/<\/?[ou]l[^>]*>/g, '\n')
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/g, '\n$1\n');
  t = t.replace(/<[^>]+>/g, '');
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  t = t.replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  // 文档内页码锚点（（#Page_17） 17 形态，01 册 90 处）——对检索是纯噪声
  t = t.replace(/（#Page_\d+）\s*(?:\*\*\d+\*\*)?/g, '');
  // 标题行内的粗体标记、相邻粗体拼接残留（**01 ****查项目** → **01 **查项目**）
  t = t.replace(/^(#{1,6} .*)$/gm, (m) => m.replace(/\*\*/g, ''));
  t = t.replace(/\*\*\s*\*\*/g, '**');
  return t;
}

async function main() {
  const srcDir = process.argv[2];
  if (!srcDir) throw new Error('用法: npx tsx scripts/manual-to-md.ts <手册目录（含 docx）>');
  const files = (await readdir(srcDir)).filter((f) => f.endsWith('.docx')).sort();
  if (files.length === 0) throw new Error(`目录内没有 docx: ${srcDir}`);
  await mkdir(OUT_DIR, { recursive: true });
  for (const name of files) {
    const { value: html } = await mammoth.convertToHtml(
      { buffer: await readFile(join(srcDir, name)) },
      { styleMap: STYLE_MAP },
    );
    const md = htmlToMd(html);
    // 守卫：残留已知 HTML 标签或 base64 内联图=转换器回归，中止不产出脏种子
    if (/<(?:p|td|tr|table|h[1-6]|li|ul|ol|blockquote|img|a|strong|em)\b/i.test(md) || md.includes('src="data:')) {
      throw new Error(`${name}: 转换残留 HTML 标签或内联图片——检查 htmlToMd 规则`);
    }
    const out = join(OUT_DIR, name.replace(/\.docx$/, '.md'));
    await writeFile(out, md, 'utf8');
    console.log(`${name} → ${(md.length / 1000).toFixed(1)}k 字`);
  }
  console.log(`完成，共 ${files.length} 篇 → ${OUT_DIR}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
```

- [ ] **Step 2: 跑转换**（手册已在 `/tmp/manual-extract/蜀水云采智慧水发操作手册-岗位分册讲解版`；若清理过则重新解压 zip 到新的空目录）：

```bash
cd water-erp/apps/api && npx tsx scripts/manual-to-md.ts "/tmp/manual-extract/蜀水云采智慧水发操作手册-岗位分册讲解版"
```

Expected: 10 行 `xx.docx → Nk 字` + `完成，共 10 篇`，无守卫报错。合计约 140k 字（docx 裸文本 135k + md 记号）。

- [ ] **Step 3: 抽查产物质量**：`head -30 knowledge-seeds/manuals/01-*.md`（Title 作 `#`、章标题 `##`、操作路径 `> `、步骤 `- ` 列表）；`grep -c '（#Page_' knowledge-seeds/manuals/*.md` 全部为 0；`grep -c 'src="data:'` 为 0。

- [ ] **Step 4: api tsc 过一遍**（脚本在 tsconfig 范围内）：

```bash
pnpm --filter api exec tsc --noEmit
```

Expected: 无错误。

- [ ] **Step 5: 提交**

```bash
git add apps/api/scripts/manual-to-md.ts apps/api/knowledge-seeds/manuals/
git commit -m "feat(api): 岗位操作手册转换脚本与 10 篇 md 种子——mammoth 定制样式映射（操作路径→引用块、标题降级），页码锚点清理（spec 2026-12-23-assistant-manual-kb）" -- apps/api/scripts/manual-to-md.ts apps/api/knowledge-seeds/manuals/
```

---

### Task 2: 种子脚本双库扩展

**Files:**
- Modify: `apps/api/scripts/seed-assistant-kb.ts`

**Interfaces:**
- Consumes: Task 1 的 `knowledge-seeds/manuals/*.md`。
- Produces: CLI 行为扩展——同一条命令灌两个库；`--force` 语义不变（同名先删后传）。

- [ ] **Step 1: 改造脚本**——登录部分不动（步骤 1 原样），步骤 2-4 抽成 `seedKb(cfg, cookie)` 循环。完整改造后的关键代码（替换原 main 的 2-4 步）：

```ts
/** 库名 → 种子目录（相对 apps/api）。手册再版：重跑 manual-to-md.ts 后加 --force 重灌。 */
const KB_SEEDS: { name: string; dir: string; description: string }[] = [
  {
    name: '系统操作指引',
    dir: 'knowledge-seeds',
    description: '各采购方式在系统中的实际操作步骤（从流程图册蒸馏）——回答操作类问题的事实源',
  },
  {
    name: '岗位操作手册',
    dir: 'knowledge-seeds/manuals',
    description: '各岗位的系统操作手册（讲解版全文，2026-12-23 入库）——回答操作类问题的事实源',
  },
];

async function seedKb(
  cfg: { name: string; dir: string; description: string },
  cookie: string,
): Promise<void> {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  let kb = await prisma.knowledgeBase.findFirst({ where: { name: cfg.name, domain: 'assistant' } });
  await prisma.$disconnect();
  if (!kb) {
    const createRes = await fetch(`${API}/knowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal': 'web', cookie },
      body: JSON.stringify({ name: cfg.name, description: cfg.description, isShared: true, domain: 'assistant' }),
    });
    if (!createRes.ok) throw new Error(`建库失败 ${cfg.name}（${createRes.status}）: ${await createRes.text()}`);
    kb = await createRes.json();
    console.log(`已创建共享库「${cfg.name}」(${kb.id})`);
  }
  const detailRes = await fetch(`${API}/knowledge/${kb.id}`, { headers: { 'X-Portal': 'web', cookie } });
  const detail = await detailRes.json();
  const existing = new Map<string, string>(
    (detail.files ?? []).map((f: { fileName: string; id: string }) => [f.fileName, f.id]),
  );
  const dir = join(__dirname, '..', cfg.dir);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  if (files.length === 0) throw new Error(`目录无 md 文件: ${dir}`);
  for (const name of files) {
    const existingId = existing.get(name);
    if (existingId && !FORCE) {
      console.log(`跳过（已存在）: [${cfg.name}] ${name}`);
      continue;
    }
    if (existingId) {
      const delRes = await fetch(`${API}/knowledge/${kb.id}/files/${existingId}`, {
        method: 'DELETE',
        headers: { 'X-Portal': 'web', cookie },
      });
      if (!delRes.ok) {
        console.error(`删除旧文件失败 [${cfg.name}] ${name}（${delRes.status}）`);
        process.exitCode = 1;
        continue;
      }
    }
    const buf = await readFile(join(dir, name));
    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'text/markdown' }), name);
    const upRes = await fetch(`${API}/knowledge/${kb.id}/files`, {
      method: 'POST',
      headers: { 'X-Portal': 'web', cookie },
      body: form,
    });
    const raw = await upRes.text();
    if (!upRes.ok) {
      console.error(`上传失败 [${cfg.name}] ${name}（${upRes.status}）: ${raw.slice(0, 200)}`);
      process.exitCode = 1;
      continue;
    }
    const m = /"chunkCount":(\d+)/.exec(raw);
    console.log(`已上传: [${cfg.name}] ${name}（分块 ${m?.[1] ?? '?'}）`);
  }
}
```

main 主体改为：登录（原步骤 1，不动）→ `for (const cfg of KB_SEEDS) await seedKb(cfg, cookie);` → `console.log('完成。')`。文件头注释补一行「2026-12-23 起双库：系统操作指引 + 岗位操作手册（manuals/）」。

- [ ] **Step 2: tsc**

```bash
pnpm --filter api exec tsc --noEmit
```

Expected: 无错误。

- [ ] **Step 3: 提交**

```bash
git add apps/api/scripts/seed-assistant-kb.ts
git commit -m "feat(api): seed-assistant-kb 双库循环——新增「岗位操作手册」共享库（knowledge-seeds/manuals），幂等/--force 语义不变" -- apps/api/scripts/seed-assistant-kb.ts
```

---

### Task 3: dev 嵌入基建（ollama bge-m3，无提交）

**Files:**
- Modify（本地，gitignored）: `apps/api/.env`

- [ ] **Step 1: 启动 ollama 并拉模型**

```bash
brew services start ollama
# 等 11434 起来后：
ollama pull bge-m3     # ~1.2GB 一次性下载；官方库名不存在则停下来向用户报告，勿瞎换模型
```

- [ ] **Step 2: 验证端点与维度**（curl 走绝对路径，`/opt/homebrew/opt/curl/bin/curl` 或系统 curl）：

```bash
curl -s http://localhost:11434/v1/models | head -c 300
curl -s http://localhost:11434/v1/embeddings -H 'Content-Type: application/json' \
  -d '{"model":"bge-m3","input":["测试"]}' | python3 -c "import json,sys; d=json.load(sys.stdin); print('dim=', len(d['data'][0]['embedding']))"
```

Expected: models 列表含 `bge-m3`；`dim= 1024`。

- [ ] **Step 3: 改 `apps/api/.env`** 第 32-33 行（原值留注释）：

```ini
# 原 dev vLLM（Linux 路径，macOS 跑不了）：EMBEDDING_BASE_URL=http://localhost:8003/v1
# EMBEDDING_MODEL=/home/asus/models/bge-m3
EMBEDDING_BASE_URL=http://localhost:11434/v1
EMBEDDING_MODEL=bge-m3
```

- [ ] **Step 4: 重启 API 与 ai-worker**。env 构造期读取、watch 不重载。先摸清当前 dev 链形态（`ps aux | grep -E "nest|next|pnpm"`，找 :4001 与 worker 的进程树），macOS 上杀 :4001 要追父链杀整棵 nest watch 树（`dev:kill` 在 mac 有已知缺陷）。杀完确认由谁拉起：`pnpm dev` 的 concurrently 不复活退出成员——需重跑 `pnpm dev` 或单独 `pnpm dev:api` + `pnpm --filter api dev:worker:ai-bid-analysis`。

- [ ] **Step 5: 验证探活转绿**：API 启动日志无 `Embedding OFFLINE`/probe failed；`curl -s localhost:4001/api/health`（或系统健康页 OCR 卡片旁的嵌入状态端点——以实际存在的端点为准，`VllmMonitorService.getStatus` 的暴露面）确认 embedding online。

---

### Task 4: 种子入库 + 索引验证（无提交）

- [ ] **Step 1: 确认 ai-bid worker 在跑**（解析队列消费方）；不在则 `pnpm --filter api dev:worker:ai-bid-analysis`。

- [ ] **Step 2: 与用户确认种子账号**（登录会轮换 webSessionId 踢同账号在线会话）。用户没登 admin → 默认；登着 admin → `KB_SEED_USER=Swhi-CGZX-05 KB_SEED_PASS=Swhi-CGZX-05@2026 npx tsx scripts/seed-assistant-kb.ts`。

```bash
cd water-erp/apps/api && npx tsx scripts/seed-assistant-kb.ts
```

Expected: `已创建共享库「岗位操作手册」` + 10 行 `已上传: [岗位操作手册] xx.md（分块 N）`；`[系统操作指引]` 4 行跳过或上传。

- [ ] **Step 3: 轮询解析状态**（异步队列，md 秒级；用 Prisma 直查避免再登录）：

```bash
cd water-erp/apps/api && node --env-file=.env ./node_modules/tsx/dist/cli.mjs -e "
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
p.knowledgeBase.findMany({ where: { domain: 'assistant' }, include: { files: true } }).then(async (kbs) => {
  for (const kb of kbs) {
    const bad = kb.files.filter((f) => f.status !== 'READY' || f.indexed === false);
    console.log(kb.name, '文件', kb.files.length, '未就绪', bad.length, bad.map((f) => f.fileName).join(','));
  }
  await p.\$disconnect();
});"
```

（`files` 关系名以 schema 实测为准，先 `grep -n "model KnowledgeBase" -A 15 prisma/schema.prisma` 核对。）Expected: 两库 `未就绪 0`。注意：模型上若无 `indexed` 列则看文件行的对应嵌入标记列（先核对 schema）。

- [ ] **Step 4: reindex「系统操作指引」**（存量 4 篇嵌入于旧环境失败）：用种子账号 cookie `POST /api/knowledge/<库id>/reindex`（或让用户在面板点「重新收录」）。之后再次轮询至 `未就绪 0`。

---

### Task 5: 收尾验证

- [ ] **Step 1: `pnpm verify`**（water-erp 根；改了仓库内文件，收尾必跑）。Expected: 全绿。
- [ ] **Step 2: 用户 UAT**：请用户在 :3005 水叮当问手册问题（例：「采购经办人怎么发布公告？」「供应商怎么绑定 CA U盾？」），确认回答引用 `[岗位操作手册] 01-蜀水云采-采购经办人操作手册.md` 类来源。**勿代登验证。**
- [ ] **Step 3: 汇报生产部署步骤**（手工）：发布后 `cd apps/api && npx tsx scripts/seed-assistant-kb.ts`（生产嵌入服务在跑，传完自动索引）。

## Self-Review

- Spec 覆盖：转换（Task 1）、双库种子（Task 2）、ollama 基建（Task 3）、入库+reindex（Task 4）、验证与生产步骤（Task 5）——全覆盖；spec「检索零改动」无需任务。
- 占位符：无 TBD；Task 3 Step 4 的「摸清进程树再动手」是刻意的运行时判断（macOS 杀树无幂等命令），非占位。
- 类型一致：`seedKb(cfg, cookie)` 签名与调用一致；`htmlToMd` 只在 Task 1 内部使用。
