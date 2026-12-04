import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { AssignedHostGuard } from './assigned-host.guard';
import { BidCompanyScopeGuard } from './bid-company-scope.guard';
import { BidController } from './bid.controller';

/**
 * 重新生成 AI 分析报告的入口（2026-12-03）——路由、权限、分派。
 * 与「重新分析」「单家重试」是同族：:3007 评标管理的进度卡上，收尾时报告出错后单独重做报告用。
 */
describe('BidController — 重新生成 AI 分析报告（regenerate-ai-report）', () => {
  const handler: object = BidController.prototype.regenerateAiReport;

  it('路由：POST /bid/projects/:id/regenerate-ai-report（挂在投标控制器下，与同族两条挨着）', () => {
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('projects/:id/regenerate-ai-report');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(PATH_METADATA, BidController)).toBe('bid');
  });

  it('角色：四个内部角色，与「重新分析」「单家重试」逐项相同', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, handler);
    expect(roles).toEqual(['admin', 'bid_host', 'leader', 'staff']);
    expect(roles).toEqual(Reflect.getMetadata(ROLES_KEY, BidController.prototype.rerunAiAnalysis));
    expect(roles).toEqual(Reflect.getMetadata(ROLES_KEY, BidController.prototype.retryAiBidders));
  });

  it('守卫：沿用类级的登录与公司隔离；不挂主持人指派守卫——同族两条也没挂，这不是主持现场动作', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, BidController)).toContain(BidCompanyScopeGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []).not.toContain(AssignedHostGuard);
  });

  it('分派：把项目编号与登录人交给 BidService.regenerateAiReport，原样返回它的结果', async () => {
    const result = { taskId: 't1', docxFileId: 'fa1' };
    const controller = Object.create(BidController.prototype) as BidController;
    (controller as any).bidService = { regenerateAiReport: jest.fn().mockResolvedValue(result) };

    await expect(controller.regenerateAiReport('p1', 'u1')).resolves.toEqual(result);

    expect((controller as any).bidService.regenerateAiReport).toHaveBeenCalledTimes(1);
    expect((controller as any).bidService.regenerateAiReport).toHaveBeenCalledWith('p1', 'u1');
  });
});
