import { BadRequestException } from '@nestjs/common';
import { BID_DEADLINE_BEFORE_OPENING_MS, BID_OPENING_GAP_TOLERANCE_MS, formatDurationCn } from '@water-erp/shared';

/** 间隔时长中文标签（随共享常量自动更新） */
const GAP_LABEL = formatDurationCn(BID_DEADLINE_BEFORE_OPENING_MS);

export type DeadlineOpenMode = 'align' | 'frozen';

export function deriveDeadlineFromOpenTime(openTime: Date): Date {
  return new Date(openTime.getTime() - BID_DEADLINE_BEFORE_OPENING_MS);
}
export function deriveOpenTimeFromDeadline(deadline: Date): Date {
  return new Date(deadline.getTime() + BID_DEADLINE_BEFORE_OPENING_MS);
}

/** 提示里「应为几点」按北京时间显示（固定 +08，不取进程时区——与页面上的时间一致） */
function formatBeijing(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  const bj = new Date(d.getTime() + 8 * 3600_000);
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
}
export function modeFor(prevDeadline: Date | undefined, now: Date = new Date()): DeadlineOpenMode {
  return prevDeadline && prevDeadline.getTime() < now.getTime() ? 'frozen' : 'align';
}

/** 催促投递窗口是否仍开放（距开标超过间隔时长之外）。now 缺省取当前时刻。 */
export function nudgeWindowOpen(openTime: Date | null | undefined, now: Date = new Date()): boolean {
  if (!openTime) return true; // 无开标时间无从判定窗口，不拦（沿用旧语义）
  return openTime.getTime() - now.getTime() > BID_DEADLINE_BEFORE_OPENING_MS;
}

/** 距开标不足间隔时长后催促通道整体关闭（定时/立即均不可，2026-09-01 拍板）。 */
export function assertNudgeWindowOpen(openTime: Date | null | undefined, now: Date = new Date()): void {
  if (!nudgeWindowOpen(openTime, now)) {
    throw new BadRequestException({
      error: `距开标已不足 ${GAP_LABEL}，催促通道已关闭，无法发送催促通知`,
      code: 'NUDGE_WINDOW_CLOSED',
    });
  }
}

export function assertOpeningDeadlineRelation(opts: {
  openTime: Date; deadline: Date; prev?: { openTime: Date; deadline: Date }; mode: DeadlineOpenMode;
}): void {
  const { openTime, deadline, prev, mode } = opts;
  if (mode === 'frozen') {
    if (prev && deadline.getTime() !== prev.deadline.getTime()) {
      throw new BadRequestException({ error: '投标截止时间已固化，不得变更', code: 'DEADLINE_FROZEN' });
    }
    if (openTime.getTime() < deadline.getTime() + BID_DEADLINE_BEFORE_OPENING_MS) {
      throw new BadRequestException({
        error: `开标时间须不早于投标截止后 ${GAP_LABEL}（按投标截止时间推算，开标时间应不早于北京时间 ${formatBeijing(deriveOpenTimeFromDeadline(deadline))}）`,
        code: 'DEADLINE_OPENING_GAP_INVALID',
      });
    }
    return;
  }
  const expected = deriveDeadlineFromOpenTime(openTime).getTime();
  if (Math.abs(deadline.getTime() - expected) > BID_OPENING_GAP_TOLERANCE_MS) {
    throw new BadRequestException({
      error: `投标截止时间须比开标时间早 ${GAP_LABEL}（按开标时间推算，投标截止时间应为北京时间 ${formatBeijing(new Date(expected))}）`,
      code: 'DEADLINE_OPENING_GAP_INVALID',
    });
  }
}
