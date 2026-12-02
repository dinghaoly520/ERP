import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { ArchiveFlowService } from './archive-flow.service';

/** 归档待办闭环的两侧对称（2026-12-02 修复）：上传定标/合同附件 → 建待办；
 *  附件被删（不再终结）或项目被移除 → 消解。消解出口此前只有「归档导出」一处，
 *  历史导入重放定标附件再删除项目会留下指向已删项目的僵尸待办（2026-11-30 实录）。 */
describe('ArchiveFlowService — 归档待办触发与消解对称（2026-12-02）', () => {
  let service: ArchiveFlowService;
  let prisma: any;
  let notification: any;

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      notification: { count: jest.fn().mockResolvedValue(0) },
    };
    notification = {
      sendToCompanyRoles: jest.fn().mockResolvedValue({ sent: 0, fallbackAdmin: true, userIds: [] }),
      resolveActionable: jest.fn().mockResolvedValue({ count: 0 }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ArchiveFlowService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: notification },
      ],
    }).compile();
    service = module.get(ArchiveFlowService);
  });

  const pmiWith = (
    stages: Array<{ stageKey?: string; attachments: unknown[] }>,
    extra: Record<string, unknown> = {},
  ) => ({
    title: '便携式全液压岩心钻机（800型）采购',
    companyId: 'co-1',
    archiveExportedAt: null,
    stages,
    ...extra,
  });

  test('定标/合同阶段有附件 → 按公司 leader 建归档待办（§8.1 终结判定）', async () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(
      pmiWith([{ stageKey: 'AWARD_DECISION', attachments: [{ id: 'a1' }] }]),
    );
    await service.onTerminalAttachmentUploaded('pmi-1');
    expect(prisma.notification.count).toHaveBeenCalledWith({
      where: {
        type: 'ARCHIVE_READY',
        link: { in: ['/procurements?archivePmi=pmi-1', '/archive?pmi=pmi-1'] },
        resolvedAt: null,
      },
    });
    expect(notification.sendToCompanyRoles).toHaveBeenCalledWith(
      'co-1',
      ['leader'],
      expect.objectContaining({ type: 'ARCHIVE_READY', title: '项目流程终结，待归档' }),
    );
  });

  test('终结附件删除后不再终结 → 消解该项目全部归档待办（三类型 × 新旧链接）', async () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(
      pmiWith([{ stageKey: 'AWARD_DECISION', attachments: [] }, { stageKey: 'CONTRACT', attachments: [] }]),
    );
    await service.onTerminalAttachmentRemoved('pmi-1');
    const links = ['/procurements?archivePmi=pmi-1', '/archive?pmi=pmi-1'];
    const types = ['ARCHIVE_READY', 'ARCHIVE_TRANSFER_DUE', 'ARCHIVE_OVERDUE'];
    expect(notification.resolveActionable).toHaveBeenCalledTimes(links.length * types.length);
    for (const link of links) {
      for (const type of types) {
        expect(notification.resolveActionable).toHaveBeenCalledWith(type, link);
      }
    }
  });

  test('另一终结阶段仍有附件 → 待办保持不消解（删错一份不误伤）', async () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(
      pmiWith([{ stageKey: 'AWARD_DECISION', attachments: [] }, { stageKey: 'CONTRACT', attachments: [{ id: 'a2' }] }]),
    );
    await service.onTerminalAttachmentRemoved('pmi-1');
    expect(notification.resolveActionable).not.toHaveBeenCalled();
  });

  test('项目本体已不存在（移除路径兜底）→ 消解待办', async () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    await service.onTerminalAttachmentRemoved('pmi-1');
    expect(notification.resolveActionable).toHaveBeenCalled();
  });

  test('已导出归档 → 不再触发也不消解（导出出口已处理过，幂等保持）', async () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(
      pmiWith([], { archiveExportedAt: new Date('2026-12-01T00:00:00Z') }),
    );
    await service.onTerminalAttachmentUploaded('pmi-1');
    await service.onTerminalAttachmentRemoved('pmi-1');
    expect(notification.sendToCompanyRoles).not.toHaveBeenCalled();
    expect(notification.resolveActionable).not.toHaveBeenCalled();
  });
});
