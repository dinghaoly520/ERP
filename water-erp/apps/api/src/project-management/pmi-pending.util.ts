/** 项目管理「处理中」任务的等待预算与配置（2026-11-25 spec §4.1：项目管理慢接口「处理中 + 自动重取」）。
 *  纯函数：不依赖配置服务与日志，告警经参数注入；任务登记表在构造时读一次配置。 */

export interface PmiPendingConfig {
  /** 等待上限：一个请求最多同步等计算多久，超过就转后台 */
  waitMs: number;
  /** 凭单号重取时，一次长轮询最多等多久 */
  pollWaitMs: number;
  /** 在途任务数上限，超出即 503 PM_SYSTEM_BUSY */
  maxRunning: number;
  /** 已结束任务的保留时长，过后清理 */
  ttlMs: number;
  /** 总预算：自请求头到达 API 起，一个请求最多等多久 */
  totalBudgetMs: number;
  /** 下限：请求已耗时再长，也至少还要等多久 */
  minWaitMs: number;
}

export const PMI_PENDING_DEFAULTS: Readonly<PmiPendingConfig> = {
  waitMs: 8_000,
  pollWaitMs: 10_000,
  maxRunning: 16,
  ttlMs: 600_000,
  totalBudgetMs: 13_000,
  minWaitMs: 2_000,
};

/** 读六个 PM_PENDING_* 环境变量。缺省取默认；非正整数回落默认并告警（每个变量各一次）。
 *  空串或纯空白按未设置处理，不告警；不传 warn 则只回落、不输出。 */
export function readPmiPendingConfig(
  env: NodeJS.ProcessEnv = process.env,
  warn?: (msg: string) => void,
): PmiPendingConfig {
  const read = (name: string, def: number): number => {
    const raw = env[name];
    // 空串或纯空白视为未设置：部署文件里留空等于没配，告警只会是噪音
    if (raw !== undefined && raw.trim() !== '') {
      // Number 严格解析：'20abc' 得 NaN 被拒收；小数虽能解析，但不是正整数，同样拒收
      const val = Number(raw);
      if (Number.isInteger(val) && val > 0) return val;
      warn?.(`环境变量 ${name}=${raw} 不是正整数，回落默认 ${def}`);
    }
    return def;
  };
  return {
    waitMs: read('PM_PENDING_WAIT_MS', PMI_PENDING_DEFAULTS.waitMs),
    pollWaitMs: read('PM_PENDING_POLL_WAIT_MS', PMI_PENDING_DEFAULTS.pollWaitMs),
    maxRunning: read('PM_PENDING_MAX_RUNNING', PMI_PENDING_DEFAULTS.maxRunning),
    ttlMs: read('PM_PENDING_TTL_MS', PMI_PENDING_DEFAULTS.ttlMs),
    totalBudgetMs: read('PM_PENDING_TOTAL_BUDGET_MS', PMI_PENDING_DEFAULTS.totalBudgetMs),
    minWaitMs: read('PM_PENDING_MIN_WAIT_MS', PMI_PENDING_DEFAULTS.minWaitMs),
  };
}

/** 这次请求最多还能同步等多久（毫秒）。
 *  总预算从请求头到达 API 起算，不从任务开始起算：附件上传在轮到后台任务之前，先要花时间
 *  转发请求体和落盘（上限 500 MB），固定等 8 秒会让大文件撞上门户代理的 15 秒时限，所以
 *  等待上限随请求已耗的时间收缩。先抬到下限、再压到上限：下限调得比上限大时，仍以上限为准。
 *  没有到达时刻（请求到达打点中间件未挂）就无从扣减，取整段等待上限。 */
export function pendingWaitBudgetMs(
  arrivedAt: number | undefined,
  now: number,
  cfg: PmiPendingConfig = PMI_PENDING_DEFAULTS,
): number {
  // 防御：正常来源不会给出非有限数的到达时刻（打点中间件写的是 Date.now()，未挂时是 undefined）。
  // 真出现了同样按未提供处理——放任算出 NaN 的话，定时器会把 NaN 当成 1 毫秒，请求立刻转后台
  if (arrivedAt === undefined || !Number.isFinite(arrivedAt)) return cfg.waitMs;
  return Math.min(cfg.waitMs, Math.max(cfg.minWaitMs, cfg.totalBudgetMs - (now - arrivedAt)));
}
