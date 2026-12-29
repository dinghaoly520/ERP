// apps/api/scripts/site-monitor-smoke.ts
/**
 * 现场监控·真机冒烟（2026-12-29，spec docs/superpowers/specs/2026-12-29-site-monitor-design.md）
 *
 * 不登录任何账号就把「监督令牌页」链路的输入备齐（2026-12-29 冒烟改造：登录种子账号会把在线用户的
 * :3005 会话挤下线——单设备登录；本脚本全程直写库、零登录、零会话踢除）：
 *   1. 三个真实点位摄像机按 host 幂等落库（存在则按本脚本的值覆盖，不存在则新建；密码经 sealPii 密封）；
 *   2. 取一个开标中（OPENING）的投标项目，没有就建一个最小的冒烟项目；
 *   3. 直接铸造一枚监督令牌（库中只存 sha256；与 MonitorTokenService.issue 同一把 hashToken），
 *      有效期 2 小时、说明「真机冒烟」，并落一条 issue 访问留痕；此前仍在生效的「真机冒烟」令牌先吊销
 *      （否则 :3005 监督链接列表会被反复冒烟的旧链接堆满）；
 *   4. 打印三条可直接 curl / 直接打开的地址（令牌只在本次输出里出现）。
 *
 * 之后手工核对（期望值见 spec §10）：
 *   curl -s "…/api/site-monitor/view?t=<token>"                                  → status OK + 3 cameras + project
 *   curl -s -o /tmp/snap.jpg "…/api/site-monitor/view/cameras/<id>/snapshot?t=<token>" → file 认 704×576 JPEG
 *   curl -s "…/api/site-monitor/view?t=bogus"                                      → status INVALID + cameras []
 *   浏览器（不登录）打开 http://localhost:3007/bid/supervision?t=<token>            → 页头「开评标现场监控」+ 快照轮询
 *
 * 用法（在 apps/api 下；连接串、FIELD_ENC_SECRET 与摄像机密码 SMOKE_CAMERA_PASSWORD 只从进程环境读，开发机用 --env-file 给）：
 *   node --env-file=.env ./node_modules/tsx/dist/cli.mjs scripts/site-monitor-smoke.ts
 * 冒烟留下的摄像机 / 冒烟项目 / 令牌都留在开发库：摄像机是真点位不算脏数据，令牌 2 小时后自然失效。
 */
import * as crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import type { MonitorCamera } from '@prisma/client';
import { sealPii } from '../src/common/crypto/sm-field-crypto';
import { hashToken } from '../src/site-monitor/monitor-token.service';

/** 开评标室海康摄像机真实点位（开发机可直通）；账号与密码见下方 CAMERA_USERNAME / cameraPassword */
const CAMERAS = [
  { name: '3F-1号机', host: '10.20.194.43', sortOrder: 1 },
  { name: '3F-2号机', host: '10.20.194.44', sortOrder: 2 },
  { name: '3F-3号机', host: '10.20.194.45', sortOrder: 3 },
] as const;
const CAMERA_USERNAME = 'admin';
const CHANNEL_MAIN = 101;
const CHANNEL_SUB = 102;

/**
 * 摄像机密码只从进程环境读（2026-12-29 终审修复：真机凭据不入仓库）。脚本没有缺省口令——没设就明说并退出。
 * 延后到 ensureCameras 才取：单测引入本文件不连库、也不该因为没配密码而导入失败。
 */
function cameraPassword(): string {
  const v = process.env.SMOKE_CAMERA_PASSWORD;
  if (!v) {
    throw new Error('未设置环境变量 SMOKE_CAMERA_PASSWORD（摄像机密码）：冒烟脚本不内置口令，请经 --env-file 或进程环境提供后再跑');
  }
  return v;
}

/** 冒烟令牌：说明文案既是 :3005 列表里的「发放对象」，也是本脚本识别旧冒烟令牌的键——改一处须同改 */
const SMOKE_NOTE = '真机冒烟';
const SMOKE_TOKEN_TTL_HOURS = 2;
/** 令牌行 createdById/createdByName 是无外键的快照字符串；本脚本没有登录人，落一个看得懂的来源 */
const SMOKE_ACTOR_ID = 'site-monitor-smoke-script';
const SMOKE_ACTOR_NAME = '冒烟脚本';

const API_BASE = process.env.SMOKE_API_BASE ?? 'http://localhost:4001';
const PAGE_BASE = process.env.SMOKE_PAGE_BASE ?? 'http://localhost:3007';

type SmokePrisma = Pick<PrismaClient, 'monitorCamera' | 'monitorAccessToken' | 'monitorAccessLog' | 'bidProject' | '$disconnect'>;

/** 按 host 幂等落摄像机：命中就按本脚本的值覆盖（凭据轮换 / 改名后重跑即对齐），没有就新建。返回按点位顺序的三行 */
export async function ensureCameras(prisma: SmokePrisma): Promise<MonitorCamera[]> {
  const password = cameraPassword();
  // 密封失败不能静默落空串：空 passwordEnc 会让快照恒 503、冒烟看起来像摄像机不通（2026-12-29 终审修复）
  const passwordEnc = sealPii(password);
  if (!passwordEnc) {
    throw new Error('摄像机密码密封失败：没有写入任何摄像机，请检查 FIELD_ENC_SECRET 是否已配置');
  }
  const rows: MonitorCamera[] = [];
  for (const cam of CAMERAS) {
    const data = {
      name: cam.name,
      username: CAMERA_USERNAME,
      passwordEnc,
      channelMain: CHANNEL_MAIN,
      channelSub: CHANNEL_SUB,
      enabled: true,
      sortOrder: cam.sortOrder,
    };
    const existing = await prisma.monitorCamera.findFirst({ where: { host: cam.host }, orderBy: { createdAt: 'asc' } });
    rows.push(existing
      ? await prisma.monitorCamera.update({ where: { id: existing.id }, data })
      : await prisma.monitorCamera.create({ data: { ...data, host: cam.host } }));
  }
  return rows;
}

/** 取一个开标中的项目；没有就建一个最小的冒烟项目（编号带时间戳保证唯一；公司归属留空） */
export async function ensureOpenProject(prisma: SmokePrisma) {
  const existing = await prisma.bidProject.findFirst({ where: { stage: 'OPENING' }, orderBy: { updatedAt: 'desc' } });
  if (existing) return { project: existing, created: false };
  const now = Date.now();
  const project = await prisma.bidProject.create({
    data: {
      projectCode: `SMOKE-${now}`,
      name: '现场监控冒烟',
      procurementMethod: '公开招标',
      openTime: new Date(now),
      deadline: new Date(now + 3600_000),
      stage: 'OPENING',
    },
  });
  return { project, created: true };
}

/** 先吊销此前仍在生效的冒烟令牌（逐条留 revoke 痕），再铸新令牌并落 issue 痕。令牌明文只在本函数返回值里出现 */
export async function mintSmokeToken(prisma: SmokePrisma, projectId: string) {
  const now = new Date();
  const stale = await prisma.monitorAccessToken.findMany({
    where: { note: SMOKE_NOTE, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true },
  });
  for (const row of stale) {
    await prisma.monitorAccessToken.update({ where: { id: row.id }, data: { revokedAt: now } });
    await prisma.monitorAccessLog.create({ data: { tokenId: row.id, action: 'revoke', ip: '', ua: null } });
  }

  const token = crypto.randomBytes(24).toString('base64url');
  const row = await prisma.monitorAccessToken.create({
    data: {
      tokenHash: hashToken(token),
      projectId,
      note: SMOKE_NOTE,
      createdById: SMOKE_ACTOR_ID,
      createdByName: SMOKE_ACTOR_NAME,
      expiresAt: new Date(now.getTime() + SMOKE_TOKEN_TTL_HOURS * 3600_000),
    },
  });
  await prisma.monitorAccessLog.create({ data: { tokenId: row.id, action: 'issue', ip: '', ua: null } });
  return { id: row.id, token, expiresAt: row.expiresAt.toISOString(), revokedStale: stale.length };
}

/** 主流程：备齐输入、打印地址。连接默认在这里才建（单测引入本文件时不连库） */
export async function main(prisma: SmokePrisma = new PrismaClient()): Promise<void> {
  const cameras = await ensureCameras(prisma);
  const duplicates = (await prisma.monitorCamera.groupBy({ by: ['host'], where: { host: { in: CAMERAS.map(c => c.host) } }, _count: { _all: true } }))
    .filter(g => g._count._all > 1);
  const { project, created } = await ensureOpenProject(prisma);
  const minted = await mintSmokeToken(prisma, project.id);
  await prisma.$disconnect();

  const t = encodeURIComponent(minted.token);
  const first = cameras[0];
  console.log(`摄像机（${cameras.length} 台，按 host 幂等）：`);
  for (const c of cameras) console.log(`  ${c.sortOrder}. ${c.name}  ${c.host}  id=${c.id}`);
  if (duplicates.length > 0) {
    console.warn(`  注意：这些地址各有不止一条摄像机记录（管理页手动建过），本脚本只更新最早的一条：${duplicates.map(d => d.host).join('、')}`);
  }
  console.log(`项目：${project.projectCode} · ${project.name}（id=${project.id}${created ? '，本次新建' : '，沿用现有开标中项目'}）`);
  console.log(`令牌：id=${minted.id}  有效期至 ${minted.expiresAt}  吊销旧冒烟令牌 ${minted.revokedStale} 条`);
  console.log('');
  console.log(`会话信息：${API_BASE}/api/site-monitor/view?t=${t}`);
  console.log(`首台快照：${API_BASE}/api/site-monitor/view/cameras/${first.id}/snapshot?t=${t}`);
  console.log(`令牌页面：${PAGE_BASE}/bid/supervision?t=${t}`);
  console.log('');
  // 给脚本消费的一行（前面的人类可读行可变，这一行的形状不变）
  console.log(`JSON ${JSON.stringify({ token: minted.token, tokenId: minted.id, projectId: project.id, projectCode: project.projectCode, cameras: cameras.map(c => ({ id: c.id, name: c.name, host: c.host })) })}`);
}

/** 报错原文里若带连接串，口令那一段打掉再打印 */
function safeMessage(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw.replace(/:\/\/[^\s/@]+@/g, '://***@');
}

if (require.main === module) {
  main().catch(err => { console.error(`冒烟准备没有跑完：${safeMessage(err)}`); process.exit(1); });
}
