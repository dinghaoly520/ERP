import {
  assertNudgeWindowOpen, assertOpeningDeadlineRelation, deriveDeadlineFromOpenTime, deriveOpenTimeFromDeadline, modeFor, nudgeWindowOpen,
} from './opening-deadline.util';
import { BID_DEADLINE_BEFORE_OPENING_MS } from '@water-erp/shared';

describe('opening-deadline.util', () => {
  const base = new Date('2026-09-01T10:00:00Z');

  it('align：合规（deadline = openTime − 间隔）不抛', () => {
    expect(() => assertOpeningDeadlineRelation({
      openTime: base, deadline: new Date(base.getTime() - BID_DEADLINE_BEFORE_OPENING_MS), mode: 'align',
    })).not.toThrow();
  });
  it('align：差 2 分钟（不足间隔）→ DEADLINE_OPENING_GAP_INVALID 且 error 含期望值', () => {
    expect(() => assertOpeningDeadlineRelation({
      openTime: base, deadline: new Date(base.getTime() - (BID_DEADLINE_BEFORE_OPENING_MS - 2 * 60_000)), mode: 'align',
    })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'DEADLINE_OPENING_GAP_INVALID' }) }));
  });
  it('align：超间隔 2 分钟 → 同码', () => {
    expect(() => assertOpeningDeadlineRelation({
      openTime: base, deadline: new Date(base.getTime() - (BID_DEADLINE_BEFORE_OPENING_MS + 2 * 60_000)), mode: 'align',
    })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'DEADLINE_OPENING_GAP_INVALID' }) }));
  });
  it('align：±1min 容差边界（差间隔+50s → 合规；差间隔+70s → 400；间隔）', () => {
    const ok = new Date(base.getTime() - BID_DEADLINE_BEFORE_OPENING_MS - 50_000);
    const bad = new Date(base.getTime() - BID_DEADLINE_BEFORE_OPENING_MS - 70_000);
    expect(() => assertOpeningDeadlineRelation({ openTime: base, deadline: ok, mode: 'align' })).not.toThrow();
    expect(() => assertOpeningDeadlineRelation({ openTime: base, deadline: bad, mode: 'align' })).toThrow();
  });
  it('derive 双向：roundtrip（deriveDeadlineFromOpenTime → deriveOpenTimeFromDeadline 回原值）', () => {
    expect(deriveOpenTimeFromDeadline(deriveDeadlineFromOpenTime(base)).getTime()).toBe(base.getTime());
  });
  it('frozen：deadline 传值与 prev 不同 → DEADLINE_FROZEN', () => {
    const prev = { openTime: base, deadline: new Date(base.getTime() - BID_DEADLINE_BEFORE_OPENING_MS) };
    expect(() => assertOpeningDeadlineRelation({
      openTime: base, deadline: new Date(prev.deadline.getTime() + 1), prev, mode: 'frozen',
    })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'DEADLINE_FROZEN' }) }));
  });
  it('frozen：openTime < deadline + 间隔（10 分钟）→ DEADLINE_OPENING_GAP_INVALID；openTime 延后合规', () => {
    const prev = { openTime: base, deadline: new Date(base.getTime() - BID_DEADLINE_BEFORE_OPENING_MS) };
    expect(() => assertOpeningDeadlineRelation({
      openTime: new Date(base.getTime() - 3_600_000), deadline: prev.deadline, prev, mode: 'frozen',
    })).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'DEADLINE_OPENING_GAP_INVALID' }) }));
    expect(() => assertOpeningDeadlineRelation({
      openTime: new Date(base.getTime() + 2 * BID_DEADLINE_BEFORE_OPENING_MS), deadline: prev.deadline, prev, mode: 'frozen',
    })).not.toThrow();
  });
  it('modeFor：prev.deadline 已过 → frozen；未过/无 prev → align', () => {
    const past = new Date(Date.now() - 3_600_000);
    const future = new Date(Date.now() + 3_600_000);
    expect(modeFor(past)).toBe('frozen');
    expect(modeFor(future)).toBe('align');
    expect(modeFor(undefined)).toBe('align');
  });

  // ── 2026-11-30 报错直出用户检查清单 漏点 11：提示里的「应为几点」是北京时间，不夹字段名 ──
  const messageOf = (fn: () => void): string => {
    try {
      fn();
    } catch (e: any) {
      return String(e.getResponse().error);
    }
    throw new Error('应当被拒绝');
  };
  // base = 2026-09-01T10:00Z，即北京时间 18:00；间隔 10 分钟 → 截标应为 17:50

  it('align：截标时间不合规 → 提示按北京时间给出应有的截标时间', () => {
    const msg = messageOf(() => assertOpeningDeadlineRelation({
      openTime: base, deadline: new Date(base.getTime() - (BID_DEADLINE_BEFORE_OPENING_MS - 2 * 60_000)), mode: 'align',
    }));
    expect(msg).toContain('17:50');
    expect(msg).not.toMatch(/[A-Za-z]/);
  });

  it('frozen：开标时间早于「截标加间隔」→ 提示按北京时间给出最早的开标时间', () => {
    const prev = { openTime: base, deadline: new Date(base.getTime() - BID_DEADLINE_BEFORE_OPENING_MS) };
    const msg = messageOf(() => assertOpeningDeadlineRelation({
      openTime: new Date(base.getTime() - 3_600_000), deadline: prev.deadline, prev, mode: 'frozen',
    }));
    expect(msg).toContain('18:00');
    expect(msg).not.toMatch(/[A-Za-z]/);
  });
});

describe('催促窗口（距开标不足间隔时长通道整体关闭，2026-09-01）', () => {
  const now = new Date('2026-09-01T10:00:00Z');
  it('开标在间隔外→ 窗口开放，不抛', () => {
    const openTime = new Date(now.getTime() + BID_DEADLINE_BEFORE_OPENING_MS + 60_000);
    expect(nudgeWindowOpen(openTime, now)).toBe(true);
    expect(() => assertNudgeWindowOpen(openTime, now)).not.toThrow();
  });
  it('开标不足间隔时长（含已过期）→ NUDGE_WINDOW_CLOSED', () => {
    const soon = new Date(now.getTime() + BID_DEADLINE_BEFORE_OPENING_MS - 60_000);
    expect(nudgeWindowOpen(soon, now)).toBe(false);
    expect(() => assertNudgeWindowOpen(soon, now)).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'NUDGE_WINDOW_CLOSED' }) }),
    );
    const past = new Date(now.getTime() - 86_400_000);
    expect(nudgeWindowOpen(past, now)).toBe(false);
  });
  it('openTime 未登记 → 无从判定，不拦（沿用旧语义）', () => {
    expect(nudgeWindowOpen(null, now)).toBe(true);
    expect(nudgeWindowOpen(undefined, now)).toBe(true);
    expect(() => assertNudgeWindowOpen(null, now)).not.toThrow();
  });
});
