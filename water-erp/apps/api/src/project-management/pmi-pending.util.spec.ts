import { PMI_PENDING_DEFAULTS, pendingWaitBudgetMs, readPmiPendingConfig } from './pmi-pending.util';

describe('readPmiPendingConfig', () => {
  it('环境变量缺省时全取默认', () => {
    expect(readPmiPendingConfig({})).toEqual(PMI_PENDING_DEFAULTS);
  });
  it('合法正整数覆盖默认', () => {
    expect(readPmiPendingConfig({ PM_PENDING_WAIT_MS: '3000', PM_PENDING_MAX_RUNNING: '4' }))
      .toMatchObject({ waitMs: 3000, maxRunning: 4 });
  });
  it('非法值回落默认并各告警一次', () => {
    const warn = jest.fn();
    const cfg = readPmiPendingConfig({ PM_PENDING_WAIT_MS: 'abc', PM_PENDING_TTL_MS: '0' }, warn);
    expect(cfg.waitMs).toBe(8000);
    expect(cfg.ttlMs).toBe(600_000);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('六个环境变量各归其位', () => {
    expect(readPmiPendingConfig({
      PM_PENDING_WAIT_MS: '1001',
      PM_PENDING_POLL_WAIT_MS: '1002',
      PM_PENDING_MAX_RUNNING: '1003',
      PM_PENDING_TTL_MS: '1004',
      PM_PENDING_TOTAL_BUDGET_MS: '1005',
      PM_PENDING_MIN_WAIT_MS: '1006',
    })).toEqual({
      waitMs: 1001,
      pollWaitMs: 1002,
      maxRunning: 1003,
      ttlMs: 1004,
      totalBudgetMs: 1005,
      minWaitMs: 1006,
    });
  });
  it('负数、小数不是正整数，同样回落默认并告警', () => {
    const warn = jest.fn();
    const cfg = readPmiPendingConfig({ PM_PENDING_MAX_RUNNING: '-1', PM_PENDING_TOTAL_BUDGET_MS: '13000.5' }, warn);
    expect(cfg.maxRunning).toBe(16);
    expect(cfg.totalBudgetMs).toBe(13_000);
    expect(warn).toHaveBeenCalledTimes(2);
  });
  it('空串或纯空白视为未设置：取默认且不告警', () => {
    const warn = jest.fn();
    const cfg = readPmiPendingConfig({ PM_PENDING_WAIT_MS: '', PM_PENDING_POLL_WAIT_MS: '   ' }, warn);
    expect(cfg.waitMs).toBe(8000);
    expect(cfg.pollWaitMs).toBe(10_000);
    expect(warn).not.toHaveBeenCalled();
  });
  it('不传环境变量来源与告警回调：读 process.env，非法值静默回落', () => {
    const saved = {
      PM_PENDING_WAIT_MS: process.env.PM_PENDING_WAIT_MS,
      PM_PENDING_MAX_RUNNING: process.env.PM_PENDING_MAX_RUNNING,
    };
    process.env.PM_PENDING_WAIT_MS = 'abc';
    process.env.PM_PENDING_MAX_RUNNING = '3';
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(readPmiPendingConfig()).toMatchObject({ waitMs: 8000, maxRunning: 3 });
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      consoleWarn.mockRestore();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('pendingWaitBudgetMs', () => {
  it('没有到达时刻：取等待上限', () => expect(pendingWaitBudgetMs(undefined, 1_000_000)).toBe(8000));
  it('刚到达：取等待上限', () => expect(pendingWaitBudgetMs(1_000_000, 1_000_000)).toBe(8000));
  it('已耗 6 秒：只剩 7 秒', () => expect(pendingWaitBudgetMs(1_000_000, 1_006_000)).toBe(7000));
  it('已超总预算：落到下限', () => expect(pendingWaitBudgetMs(1_000_000, 1_030_000)).toBe(2000));

  it('下限大于上限时以上限为准', () => {
    const cfg = { ...PMI_PENDING_DEFAULTS, minWaitMs: 30_000 };
    expect(pendingWaitBudgetMs(1_000_000, 1_000_000, cfg)).toBe(8000);
    expect(pendingWaitBudgetMs(1_000_000, 1_030_000, cfg)).toBe(8000);
  });
  it('到达时刻不是有效数字时按未提供处理：取等待上限', () => {
    expect(pendingWaitBudgetMs(Number.NaN, 1_000_000)).toBe(8000);
    expect(pendingWaitBudgetMs(Number.POSITIVE_INFINITY, 1_000_000)).toBe(8000);
    expect(pendingWaitBudgetMs(Number.NEGATIVE_INFINITY, 1_000_000)).toBe(8000);
  });
});
