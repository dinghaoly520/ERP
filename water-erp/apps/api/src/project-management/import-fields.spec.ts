import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ProjectManagementService } from './project-management.service';
import { TimelineService } from './timeline.service';

/**
 * 历史数据导入（2026-11-30 台账「历史数据导入」向导）后端三闸：
 * ① extractImportFields 字段草稿归一（未知键剔除/空串丢弃/金额字符串→数字/LLM 失败回退人工）；
 * ② applyImportFields 仅放行 importedAt 标记项目（防成为绕过「变更/补遗」留痕的旁路）；
 * ③ completeProject 采购日期直传仅对标记项目生效（常规归档仍走公告/邀请节点推导）。
 */

describe('历史数据导入（台账向导）后端', () => {
  const makeService = () => {
    const aiService = { chat: jest.fn() };
    const documentParser = {
      parse: jest.fn().mockResolvedValue(''),
      parseWithOcr: jest.fn().mockResolvedValue(''),
    };
    const llm = { chatJson: jest.fn().mockResolvedValue({}) };
    const prisma: Record<string, any> = {
      projectManagementItem: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 'pm-01' }),
      },
      projectManagementStage: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      department: {
        findFirst: jest.fn().mockResolvedValue({ id: 'dept-1' }),
        create: jest.fn(),
      },
      project: { create: jest.fn().mockResolvedValue({ id: 'proj-1' }) },
      procurementRound: { create: jest.fn().mockResolvedValue({ id: 'round-1' }) },
      bidProject: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
      bidExpert: { findMany: jest.fn().mockResolvedValue([]) },
      announcement: { findMany: jest.fn().mockResolvedValue([]) },
      invitation: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (arg: (tx: any) => unknown) => arg(prisma)),
    };
    const service = new ProjectManagementService(
      prisma as never,
      { allocateProjectCode: async () => 'GB-TEST' } as never,
      aiService as never,
      llm as never,
      {} as never, // ocr（第 5 位必选，df6127cfa 挪入必选区）
      documentParser as never,
      {} as never, // storage
      { checkStageGate: jest.fn().mockResolvedValue([]) } as never,
      {} as never, // archiveFlow
      { getRules: async () => ({ checkpoints: [], source: 'builtin' as const }) } as never,
      {} as never, // notificationService
      { assertScoreStandardComplete: jest.fn() } as never,
      {} as never, // companyScope
      {} as never, // aiFieldExtract（2026-12-29 统一字段提取；本文件的用例不触达）
    );
    return { service, prisma, llm, documentParser };
  };

  const mkFile = (name: string, buffer = Buffer.from('x')) =>
    ({ originalname: name, mimetype: 'application/pdf', size: buffer.length, buffer }) as Express.Multer.File;

  describe('extractImportFields 识别任务（202+后台+轮询，穿 15 秒代理时限）', () => {
    /** 等待后台任务执行体结束（测试直达任务登记表） */
    const awaitTask = async (service: ProjectManagementService, taskId: string) => {
      const task = (service as unknown as { importExtractTasks: Map<string, { running?: Promise<void> }> })
        .importExtractTasks.get(taskId);
      await task?.running;
    };

    it('无文件请求 400（同步校验，不产生任务）', async () => {
      const { service } = makeService();
      await expect(service.startImportExtract([])).rejects.toBeInstanceOf(BadRequestException);
    });

    it('白名单外扩展名拒绝（同阶段附件口径）', async () => {
      const { service } = makeService();
      await expect(service.startImportExtract([mkFile('需求.exe')])).rejects.toThrow(BadRequestException);
    });

    it('并发守卫：已有 3 个运行中任务时 409', async () => {
      const { service, documentParser } = makeService();
      documentParser.parse.mockImplementation(() => new Promise(() => undefined)); // 永不完成
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await service.startImportExtract([mkFile(`f${i}.pdf`)])).taskId);
      await expect(service.startImportExtract([mkFile('f3.pdf')])).rejects.toBeInstanceOf(ConflictException);
      void ids;
    });

    it('归一化：未知键剔除、空串丢弃、金额字符串转数字（任务完成后经轮询读端返回）', async () => {
      const { service, llm, documentParser } = makeService();
      documentParser.parse.mockResolvedValue('采购事项名称：办公家具采购 预算 484000 元');
      llm.chatJson.mockResolvedValue({
        procurementTitle: '  办公家具采购  ',
        requesterDepartment: '',
        budgetAmount: '484000.00',
        contractAmount: 'not-a-number',
        hackedField: '应该被剔除',
      });

      const { taskId } = await service.startImportExtract([mkFile('采购文件.pdf')]);
      expect(service.getImportExtract(taskId)).toEqual({ status: 'running' }); // 启动即返回
      await awaitTask(service, taskId);

      expect(service.getImportExtract(taskId)).toEqual({
        status: 'done',
        fields: { procurementTitle: '办公家具采购', budgetAmount: 484000 },
        sources: ['采购文件.pdf'],
      });
      const [system, user] = llm.chatJson.mock.calls[0];
      expect(system).toContain('只输出 json');
      expect(user).toContain('【文件1：采购文件.pdf】');
      expect(user).toContain('金额一律为元');
    });

    it('LLM 失败回退空草稿（人工填写），任务仍 done 不中断向导', async () => {
      const { service, llm, documentParser } = makeService();
      documentParser.parse.mockResolvedValue('有内容的文本');
      llm.chatJson.mockRejectedValue(new Error('timeout'));

      const { taskId } = await service.startImportExtract([mkFile('合同.pdf')]);
      await awaitTask(service, taskId);

      expect(service.getImportExtract(taskId)).toEqual({
        status: 'done',
        fields: {},
        sources: ['合同.pdf'],
      });
    });

    it('全部取文失败返回空 sources（字段留人工），不调 LLM', async () => {
      const { service, llm, documentParser } = makeService();
      documentParser.parse.mockResolvedValue('');
      documentParser.parseWithOcr.mockResolvedValue('');

      const { taskId } = await service.startImportExtract([mkFile('扫描件.pdf')]);
      await awaitTask(service, taskId);

      expect(service.getImportExtract(taskId)).toEqual({ status: 'done', fields: {}, sources: [] });
      expect(documentParser.parse).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(String),
        '扫描件.pdf',
        undefined,
        { source: '历史项目导入' },
      );
      expect(documentParser.parseWithOcr).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(String),
        '扫描件.pdf',
        undefined,
        { source: '历史项目导入' },
      );
      expect(llm.chatJson).not.toHaveBeenCalled();
    });

    it('multipart 中文文件名 latin1 乱码归一（2026-11-30 生产实录：识别来源全乱码）', async () => {
      const { service, llm, documentParser } = makeService();
      documentParser.parse.mockResolvedValue('有内容的文本');
      llm.chatJson.mockResolvedValue({});
      const cleanName = '15、钻机购销合同（E202604062）.pdf';
      const mangled = Buffer.from(cleanName, 'utf8').toString('latin1');

      const { taskId } = await service.startImportExtract([mkFile(mangled)]);
      await awaitTask(service, taskId);

      const snapshot = service.getImportExtract(taskId) as { sources?: string[] };
      expect(snapshot.sources).toEqual([cleanName]);
    });

    it('未知/过期任务 404', async () => {
      const { service } = makeService();
      expect(() => service.getImportExtract('no-such-task')).toThrow(NotFoundException);
    });
  });

  describe('applyImportFields 导入闸', () => {
    const DTO = { awardedSupplier: '某公司', contractAmount: 100000 } as any;

    it('项目不存在 404', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue(null);
      await expect(service.applyImportFields('pm-01', DTO)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('非导入项目（无 importedAt 标记）403 IMPORT_PROJECT_ONLY——防绕过变更留痕', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({ importedAt: null });

      const err = await service.applyImportFields('pm-01', DTO).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.response?.code).toBe('IMPORT_PROJECT_ONLY');
    });

    it('导入项目放行并经 updateExtractedInfo(internal:true) 落库', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique
        .mockResolvedValueOnce({ importedAt: new Date() }) // applyImportFields 标记检查
        .mockResolvedValue({ id: 'pm-01', status: 'ACTIVE' }); // assertPmiMutable + updateExtractedInfo 读

      const res = await service.applyImportFields('pm-01', DTO);

      expect(res).toEqual({ ok: true });
      expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pm-01' },
          data: expect.objectContaining({ awardedSupplier: '某公司', contractAmount: 100000 }),
        }),
      );
    });
  });

  describe('completeProject 采购日期直传（仅导入项目）', () => {
    const STAGES = ['INITIATION', 'TENDER_DOCUMENT', 'EXPERT_SELECTION', 'BID_EVALUATION', 'AWARD_DECISION', 'CONTRACT']
      .map((stageKey, i) => ({ stageKey, stageOrder: i + 1, status: 'COMPLETED', attachments: [] }));
    const PMI = {
      id: 'pm-01', title: '办公家具采购', requesterName: '张三', requesterDepartment: '采购中心',
      procurementMethod: '公开招标', budgetAmount: 380000, currentStage: 'CONTRACT', status: 'ACTIVE',
      projectCode: 'SWHI-GK-2026113001',
    };

    it('格式非法 400', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({ ...PMI, importedAt: new Date() });
      await expect(
        service.completeProject('pm-01', { confirmedCompleted: true, procurementDate: '2026/11/30' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('导入项目直传日期覆盖节点推导', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        ...PMI, importedAt: new Date(),
        requesterDepartment: '采购中心',
      });
      // 标记闸命中时推导根本不执行（timeline 不会被调用）——直传值原样落轮次
      prisma.projectManagementStage.findMany.mockResolvedValue(STAGES);

      await service.completeProject('pm-01', {
        confirmedCompleted: true, allowIncomplete: true, procurementDate: '2024-05-10',
      });

      const round = prisma.procurementRound.create.mock.calls[0][0].data;
      expect(round.procurementDate).toEqual(new Date('2024-05-10T00:00:00'));
    });

    it('常规项目带 procurementDate 不生效（仍走公告节点推导）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        ...PMI, importedAt: null,
        requesterDepartment: '采购中心',
      });
      // 采购日期推导走 TimelineService（构造器体内实例化）——桩原型方法给公告节点
      const tlSpy = jest
        .spyOn(TimelineService.prototype as unknown as { getTimeline: () => Promise<unknown> }, 'getTimeline')
        .mockResolvedValue({
          currentRound: 1,
          rounds: [{ round: 1, nodes: [{ key: 'bidNoticePublish', time: '2026-11-01T10:00:00' }] }],
        } as never);
      prisma.projectManagementStage.findMany.mockResolvedValue(STAGES);

      try {
        await service.completeProject('pm-01', {
          confirmedCompleted: true, procurementDate: '2024-05-10',
        });
      } finally {
        tlSpy.mockRestore();
      }

      const round = prisma.procurementRound.create.mock.calls[0][0].data;
      expect(round.procurementDate).toEqual(new Date('2026-11-01T00:00:00'));
    });
  });
});
