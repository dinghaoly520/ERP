/**
 * 水叮当「系统操作指引」共享知识库重建脚本（2026-11-04）。
 *
 * 背景：db:seed 是破坏性的（TRUNCATE 含 KnowledgeBase/DocumentChunk）——系统操作
 * 指引文档必须随仓库版本化（knowledge-seeds/*.md），seed 后跑本脚本重建。
 * 双层设计的库侧：内置骨架在 SYSTEM_KNOWLEDGE（防伪底线），详细分步操作在
 * 本库（RAG 按问检索）；库=共享（isShared）、域=assistant（水叮当专用域）。
 *
 * 2026-12-23 起双库（spec 2026-12-23-assistant-manual-kb）：「系统操作指引」（蒸馏速查）
 * +「岗位操作手册」（讲解版全文，knowledge-seeds/manuals/，由 scripts/manual-to-md.ts 生成）。
 *
 * 用法（apps/api 下）：
 *   npx tsx scripts/seed-assistant-kb.ts            # 默认 admin 种子账号
 *   KB_SEED_USER=x KB_SEED_PASS=y npx tsx scripts/seed-assistant-kb.ts
 *   npx tsx scripts/seed-assistant-kb.ts --force    # 同名文件先删后传（指引改了内容之后用）
 * 幂等：按文件名跳过已存在文件；库不存在则创建；已存在但 chunkCount=0 会重传。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const API = process.env.API_ORIGIN ?? 'http://localhost:4001/api';
const FORCE = process.argv.includes('--force');
const USER = process.env.KB_SEED_USER ?? 'Swhi-CGZX-admin';
const PASS = process.env.KB_SEED_PASS ?? 'Swhi-CGZX-admin@2026';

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

/** 单库种子：找/建共享库（assistant 域）→ 按文件名幂等上传目录内全部 md。 */
async function seedKb(
  cfg: { name: string; dir: string; description: string },
  cookie: string,
): Promise<void> {
  // 找/建共享库（域=assistant）——注意 /knowledge 列表端点硬编码只回审查域
  // （tender_review，2026-11-03 域隔离），assistant 域库须经 Prisma 直查发现
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  let kb = await prisma.knowledgeBase.findFirst({ where: { name: cfg.name, domain: 'assistant' } });
  await prisma.$disconnect();
  if (!kb) {
    const createRes = await fetch(`${API}/knowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal': 'web', cookie },
      body: JSON.stringify({
        name: cfg.name,
        description: cfg.description,
        isShared: true,
        domain: 'assistant',
      }),
    });
    if (!createRes.ok) throw new Error(`建库失败 ${cfg.name}（${createRes.status}）: ${await createRes.text()}`);
    kb = await createRes.json();
    console.log(`已创建共享库「${cfg.name}」(${kb.id})`);
  }

  // 现有文件：文件名 → 文件号（不带 --force 时按文件名跳过）
  const detailRes = await fetch(`${API}/knowledge/${kb.id}`, { headers: { 'X-Portal': 'web', cookie } });
  const detail = await detailRes.json();
  const existing = new Map<string, string>(
    (detail.files ?? []).map((f: { fileName: string; id: string }) => [f.fileName, f.id]),
  );

  // 逐个上传种子目录内 md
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

async function main() {
  // 1) 登录换 token
  const loginRes = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Portal': 'web' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  if (!loginRes.ok) throw new Error(`登录失败（${loginRes.status}）——检查 KB_SEED_USER/KB_SEED_PASS`);
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  const token = /token_web=([^;]+)/.exec(setCookie)?.[1];
  if (!token) throw new Error('登录响应无 token_web cookie');
  const cookie = `token_web=${token}`;

  // 2) 逐库种子
  for (const cfg of KB_SEEDS) await seedKb(cfg, cookie);
  console.log('完成。');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
