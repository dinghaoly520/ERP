import { ConflictException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { stripComments } from '../../test/helpers/strip-comments';
import { assertBidProjectNotPastRound } from './bid-past-round.util';

/** 旧轮 BidProject 写闸（2026-12-07，spec 2026-12-07-pmi-past-round-bid-confirm-readonly）：
 *  流标再采后历史轮次仅供查看——:3005 旧轮开标确认面板只读的服务端兜底。 */
const mkPrisma = (bp: unknown, pmi: unknown) => ({
  bidProject: { findUnique: jest.fn().mockResolvedValue(bp) },
  projectManagementItem: { findUnique: jest.fn().mockResolvedValue(pmi) },
});

describe('assertBidProjectNotPastRound', () => {
  it('旧轮（round 1 < currentRound 2）→ 409 PAST_ROUND_READONLY', async () => {
    const prisma = mkPrisma({ round: 1, projectManagementItemId: 'pmi-1' }, { currentRound: 2 });
    const err = await assertBidProjectNotPastRound(prisma as never, 'bp-1').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'PAST_ROUND_READONLY', error: '该项目属已完成的历史轮次，仅供查看' });
  });

  it('当前轮（round = currentRound）→ 放行', async () => {
    const prisma = mkPrisma({ round: 2, projectManagementItemId: 'pmi-1' }, { currentRound: 2 });
    await expect(assertBidProjectNotPastRound(prisma as never, 'bp-1')).resolves.toBeUndefined();
  });

  it('无 PMI 挂载的存量投标项目（无轮次概念）→ 放行且不查 PMI', async () => {
    const prisma = mkPrisma({ round: 1, projectManagementItemId: null }, { currentRound: 9 });
    await expect(assertBidProjectNotPastRound(prisma as never, 'bp-1')).resolves.toBeUndefined();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('BP 不存在 → 静默返回（存在性检查与错误契约归调用方）', async () => {
    const prisma = mkPrisma(null, null);
    await expect(assertBidProjectNotPastRound(prisma as never, 'bp-1')).resolves.toBeUndefined();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('PMI.currentRound 缺省（null）→ 按 1 计，round 1 不算旧轮 → 放行', async () => {
    const prisma = mkPrisma({ round: 1, projectManagementItemId: 'pmi-1' }, { currentRound: null });
    await expect(assertBidProjectNotPastRound(prisma as never, 'bp-1')).resolves.toBeUndefined();
  });
});

/** 接线绊线：面板可达且终态下仍可写的写端点，方法体内必须先过旧轮闸。
 *  updateProject 另计：ABORTED「流标重启前修正」是正当窗口但仅指当前轮——旧轮 PATCH 会
 *  污染历史（新轮快照/台账已按旧轮终值落档），故同闸（全 null PATCH 无实义写入不触发）。
 *  其余 bid 写端点依赖阶段状态机（旧轮恒为 ABORTED/ARCHIVED 终态已天然挡住），不在此列；
 *  platform-push dispatch 剔除：条目是公告/合同域（383 号文法定报送，旧轮流标公告仍可报）；
 *  swap-expert 剔除：终态已被 EXPERT_SWAP_LOCKED 阶段闸双保险拦截；
 *  bond-return/bond-ledger 剔除：流标后退还旧轮供应商保证金是合法收尾业务。 */
describe('旧轮写闸接线', () => {
  const GUARDED: Array<[string, string]> = [
    ['./bid.service.ts', 'updateProject'],
    ['./bid.service.ts', 'registerArchiveTransfer'],
    ['./bid.service.ts', 'registerManualArchiveItem'],
    ['./bid.service.ts', 'archiveAll'],
    ['./bid.service.ts', 'deliverAwardLetter'],
    ['./bid.service.ts', 'pushSunshineAwardResult'],
    ['./bid-opening-record.service.ts', 'setOpeningFieldConfig'],
    ['../supervision-push/supervision-push.service.ts', 'push'],
  ];

  test.each(GUARDED)('%s：%s() 方法体内调用旧轮闸', (file, method) => {
    const src = stripComments(readFileSync(join(__dirname, file), 'utf8'));
    // 方法体切片：从签名行起，到同级下一个方法签名（或类内下一个二级缩进成员）为止
    const sig = src.search(new RegExp(`\\n  (?:private |public )?async ${method}\\(`));
    expect(sig).toBeGreaterThanOrEqual(0);
    const rest = src.slice(sig + 1);
    const next = rest.search(/\n  (?:private |public )?(?:async )?[A-Za-z_]+\(/);
    const body = next > 0 ? rest.slice(0, next) : rest;
    expect(body).toContain('assertBidProjectNotPastRound');
  });
});
