import { apiFetch } from '@/lib/api/api-fetch';

/* ═══════════════════════════════════════════════════════════════
   系统健康页共用取数层（2026-10-30 合并操作日志重构）：
   类型 + api() 取数函数 + 格式化工具，page 与 overview-tab 共用
   ═══════════════════════════════════════════════════════════════ */

export type Probe = { ok: boolean; latencyMs: number; error?: string };
export type HealthReport = {
  checkedAt: string;
  components: {
    db: Probe & { activeConns: number; maxConns: number; sizeBytes: number; product: string; versionRaw: string };
    redis: Probe & { usedMemoryBytes: number; clients: number; uptimeSec: number };
    minio: Probe;
    ocr: {
      ok: boolean; upCount: number; total: number; replicas: Array<{ url: string; ok: boolean; latencyMs: number }>;
      // 在线识别档位：旧版 OCR 服务的 health 没有这一段、探不到时也什么都不上报——所以可选
      online?: { enabled: boolean; level: 'full' | 'degraded' | 'local'; concurrency: number };
    };
  };
  api24h: { total: number; errors: number; errorRate: number; p95ms: number; series: Array<{ hour: string; total: number; errors: number }> };
  // label：这条路由「是哪个功能在做什么」的中文说法（后端给）；看不出是哪个功能、或后端还没升级时没有
  topErrors: Array<{ method: string; route: string; count: number; lastAt: string | null; label?: string | null }>;
  topSlow: Array<{ method: string; path: string; count: number; p95ms: number; maxMs: number; label?: string | null }>;
  queues: Record<'tenderProcessing' | 'bidderProcessing', {
    waiting: number; active: number; failed: number; lastFinishedAt: string | null;
    failedJobs: Array<{ id: string; name: string; failedReason: string; failedAt: string | null; attempts: number }>;
  } | null>;
  worker: { alive: boolean; count: number; lastBeatAgoSec: number | null };
};
export type RecentError = { method: string; path: string; statusCode: number; durationMs: number; createdAt: string; ipAddress: string | null; label?: string | null };

export async function healthApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(`/api/system-config${path}`, {
    ...init, credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-Portal': 'web', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body?.error ?? `请求失败（${res.status}）`);
  }
  return res.json();
}

export const fmtBytes = (n: number): string =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(0)} MB` : `${(n / 1024).toFixed(0)} KB`;

/** 耗时的人话（2026-11-30 文案裁定）：不到一秒说毫秒，一分钟以内说秒（最多一位小数），再长说几分钟几秒。 */
export const fmtDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 1000) return `${Math.max(0, Math.round(ms))} 毫秒`;
  if (ms < 60000) return `${Number((ms / 1000).toFixed(1))} 秒`;
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec ? `${min} 分钟 ${sec} 秒` : `${min} 分钟`;
};

export const fmtAgo = (iso: string | null): string => {
  if (!iso) return '—';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`;
};

/** 分析服务瓷片的徽标与副行（2026-11-30 文案裁定）：回答「我提交的 AI 分析有没有人在处理」。
 *  不写心跳秒数与进程数——心跳只证明进程在、不证明在处理，进程数恒为 1 不携带信息。
 *  处理进度只看队列快照：都读不到时只说读不到；只读到一部分时点明哪一类读不到——不虚构「空闲」。 */
const ANALYSIS_QUEUE_NAMES: ReadonlyArray<{ key: 'tenderProcessing' | 'bidderProcessing'; name: string }> = [
  // 名称与运行总览「AI 分析任务队列」表的行名一致
  { key: 'tenderProcessing', name: '采购文件解析' },
  { key: 'bidderProcessing', name: '投递文件逐项分析' },
];

export const analysisServiceView = (
  worker: HealthReport['worker'], queues: HealthReport['queues'],
): { pill: string; sub: string } => {
  type Readable = { name: string; q: NonNullable<HealthReport['queues']['tenderProcessing']> };
  const pill = worker.alive ? '运行中' : '未运行';
  const snapshots = ANALYSIS_QUEUE_NAMES.map((a) => ({ name: a.name, q: queues[a.key] }));
  const known = snapshots.filter((s): s is Readable => s.q != null);
  if (known.length === 0) return { pill, sub: '任务情况暂时读不到' };
  const unreadable = snapshots.filter((s) => s.q == null).map((s) => s.name).join('、');
  const note = unreadable ? `（${unreadable}的任务情况读不到）` : '';
  const active = known.reduce((s, a) => s + a.q.active, 0);
  const waiting = known.reduce((s, a) => s + a.q.waiting, 0);
  if (!worker.alive) {
    // 服务没在跑时，「执行中」的任务同样没做完——一并计入等待数
    const unfinished = waiting + active;
    return { pill, sub: (unfinished > 0 ? `有 ${unfinished} 个分析任务在等待` : '当前没有待处理的分析任务') + note };
  }
  if (active > 0) {
    return { pill, sub: (waiting > 0 ? `正在处理 ${active} 个分析任务，另有 ${waiting} 个在等待` : `正在处理 ${active} 个分析任务`) + note };
  }
  if (waiting > 0) return { pill, sub: `有 ${waiting} 个分析任务在等待${note}` };
  // 有一类读不到时不带「最近完成」——那只是读得到的那一类的半截信息
  if (note) return { pill, sub: `暂无待处理任务${note}` };
  const lastFin = known.reduce<string | null>((m, a) => {
    if (!a.q.lastFinishedAt) return m;
    return !m || Date.parse(a.q.lastFinishedAt) > Date.parse(m) ? a.q.lastFinishedAt : m;
  }, null);
  return { pill, sub: lastFin ? `暂无待处理任务 · 最近完成 ${fmtAgo(lastFin)}` : '暂无待处理任务' };
};

/** OCR 识别服务瓷片的副行（2026-11-30 文案裁定）：回答「扫描件现在由谁识别」。
 *  不写副本数——单实例下恒为 1/1、不携带信息，且与瓷片右上角的徽标重复。
 *  并发数取自接口上报的值。够不到服务时不声称任何档位：返回 undefined——副行随后显示什么由瓷片自己决定。
 *  服务够得到但在线没开（含旧版服务没有 online 段）时说「本机识别」。 */
export const ocrEngineSub = (ocr: HealthReport['components']['ocr']): string | undefined => {
  if (!ocr.ok) return undefined;
  const online = ocr.online;
  // 开关没开（含旧版服务没有 online 段）：在识别的是本机。开关关闭时上报的并发数只是配置值，所以先看开关
  if (!online?.enabled) return '本机识别';
  switch (online.level) {
    case 'full': return `在线识别 · ${online.concurrency} 路并发`;
    case 'degraded': return `在线识别 · 已降至 ${online.concurrency} 路并发`;
    // 开关开着、只是此刻在线不可用——已转由本机识别
    case 'local': return '在线识别暂不可用，已转本机识别';
    // 前端不认识的档位值（服务端日后新增档位）：只说在线，不拼不认识的并发数
    default: return '在线识别';
  }
};
