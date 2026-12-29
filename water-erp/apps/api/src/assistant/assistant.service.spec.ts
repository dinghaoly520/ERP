import { Test, TestingModule } from '@nestjs/testing';
import { AssistantService } from './assistant.service';
import { PrismaService } from '../prisma/prisma.service';
import { DeepSeekProvider } from './model/deepseek.provider';
import { ToolRegistry } from './tools/tool-registry';
import { GlobalOverviewTool } from './tools/global-overview.tool';
import { PmiTool } from './tools/pmi.tool';
import { AwardTool } from './tools/award.tool';
import { ContractTool } from './tools/contract.tool';
import { ProcurementTool } from './tools/procurement.tool';
import { BidTool } from './tools/bid.tool';
import { SupplierTool } from './tools/supplier.tool';
import { ExpertTool } from './tools/expert.tool';
import { AnnouncementTool } from './tools/announcement.tool';
import { NotificationTool } from './tools/notification.tool';
import { CockpitTool } from './tools/cockpit.tool';
import { AssistantRagService } from './knowledge/rag-retrieval.service';
import type { ChatMessage } from './model/assistant-model-provider';

describe('AssistantService', () => {
  let service: AssistantService;
  let prisma: any;
  let model: any;
  let moduleRef: TestingModule;

  const mockConversation = {
    id: 'conv-1',
    title: '测试会话',
    userId: null as string | null,
    guestKey: null as string | null,
    messages: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    prisma = {
      assistantConversation: {
        findUnique: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      assistantMessage: {
        create: jest.fn(),
      },
      announcement: { findMany: jest.fn().mockResolvedValue([]) },
      procurementProject: { count: jest.fn() },
      projectManagementItem: { count: jest.fn() },
      bidProject: { count: jest.fn() },
      supplier: { count: jest.fn() },
      expertProfile: { count: jest.fn(), groupBy: jest.fn().mockResolvedValue([]) }, // groupBy=E6 四态派生分母查询
      bidExpert: { findMany: jest.fn().mockResolvedValue([]) }, // E6 四态派生在途并集查询
      notification: { count: jest.fn() },
      // chat() 解析工具上下文用（AssistantToolCtx 基建，2026-10-22）
      user: { findUnique: jest.fn().mockResolvedValue(null) },
    };

    model = {
      chat: jest.fn().mockResolvedValue({
        text: '这是助手的回复，基于系统知识和数据分析。',
      }),
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        AssistantService,
        { provide: PrismaService, useValue: prisma },
        { provide: DeepSeekProvider, useValue: model },
        ToolRegistry,
        { provide: GlobalOverviewTool, useValue: { name: 'global_overview', description: 'mock', execute: jest.fn() } },
        { provide: PmiTool, useValue: { name: 'pmi', description: 'mock', execute: jest.fn() } },
        { provide: AwardTool, useValue: { name: 'award', description: 'mock', execute: jest.fn() } },
        { provide: ContractTool, useValue: { name: 'contract', description: 'mock', execute: jest.fn() } },
        { provide: ProcurementTool, useValue: { name: 'procurement', description: 'mock', execute: jest.fn() } },
        { provide: BidTool, useValue: { name: 'bid', description: 'mock', execute: jest.fn() } },
        { provide: SupplierTool, useValue: { name: 'supplier', description: 'mock', execute: jest.fn() } },
        { provide: ExpertTool, useValue: { name: 'expert', description: 'mock', execute: jest.fn() } },
        { provide: AnnouncementTool, useValue: { name: 'announcement', description: 'mock', execute: jest.fn() } },
        { provide: NotificationTool, useValue: { name: 'notification', description: 'mock', execute: jest.fn() } },
        { provide: CockpitTool, useValue: { name: 'cockpit', description: 'mock', execute: jest.fn() } },
        { provide: AssistantRagService, useValue: { buildContext: jest.fn().mockResolvedValue(null) } },
      ],
    }).compile();

    service = moduleRef.get<AssistantService>(AssistantService);
  });

  describe('chat', () => {
    it('无 conversationId 时应创建新会话', async () => {
      prisma.assistantConversation.create.mockResolvedValue({
        ...mockConversation,
        messages: [],
      });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });

      const result = await service.chat({ message: '你好' }, { guestKey: 'guest-aaaaaaaa' });

      expect(prisma.assistantConversation.create).toHaveBeenCalled();
      expect(result.conversationId).toBe('conv-1');
      expect(result.answer).toBeDefined();
    });

    it('有 conversationId 时应追加消息到已有会话（属主匹配）', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({
        ...mockConversation,
        guestKey: 'guest-aaaaaaaa',
        messages: [{ id: 'm1', role: 'user', content: '之前的问题' }],
      });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-2' });

      const result = await service.chat(
        { conversationId: 'conv-1', message: '继续' },
        { guestKey: 'guest-aaaaaaaa' },
      );

      expect(prisma.assistantConversation.findUnique).toHaveBeenCalledWith({
        where: { id: 'conv-1' },
        /* 历史窗口取最近 20 条（2026-11-04 P0：asc+take20 曾取最旧 20 条） */
        include: { messages: { orderBy: { createdAt: 'desc' }, take: 20 } },
      });
      expect(result.conversationId).toBe('conv-1');
    });

    it('RAG 命中 → 系统提示注入知识片段，回答尾部标注来源文件（2026-11-03 水叮当知识库）', async () => {
      const rag = moduleRef.get(AssistantRagService) as any;
      rag.buildContext.mockResolvedValue({
        block: '【用户知识库资料——回答时优先参考以下片段，引用时注明来源文件】\n【制度.pdf】报销标准…',
        fileNames: ['制度.pdf'],
      });
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      prisma.user.findUnique.mockResolvedValue({ companyId: 'co-1' });

      const result = await service.chat(
        { message: '报销标准是什么' },
        { userId: 'u-1', role: 'leader' },
      );

      expect(rag.buildContext).toHaveBeenCalledWith(
        '报销标准是什么',
        { sub: 'u-1', role: 'leader', companyId: 'co-1' },
      );
      expect(model.chat).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ role: 'system', content: expect.stringContaining('【用户知识库资料') }),
      ]));
      expect(result.answer).toContain('（参考知识库：制度.pdf）');
    });

    it('RAG 降级（null）→ 系统提示无知识片段，回答无标注', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      prisma.user.findUnique.mockResolvedValue({ companyId: 'co-1' });

      const result = await service.chat({ message: '你好' }, { userId: 'u-1', role: 'leader' });
      expect(result.answer).not.toContain('参考知识库');
    });

    it('P0 会话隔离：他人的会话（userId 不匹配）应按"会话不存在"拒绝且不落消息', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({
        ...mockConversation,
        userId: 'user-other',
        messages: [{ id: 'm1', role: 'user', content: '别人的对话' }],
      });

      const result = await service.chat(
        { conversationId: 'conv-1', message: '偷看' },
        { userId: 'user-1', role: 'staff' },
      );

      expect(result.conversationId).toBe('');
      expect(result.answer).toContain('会话不存在');
      expect(prisma.assistantMessage.create).not.toHaveBeenCalled();
    });

    it('P0 会话隔离：无任何属主（未认证且无访客键）时他人/存量无主会话不可见', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({
        ...mockConversation,
        messages: [],
      });

      const result = await service.chat({ conversationId: 'conv-1', message: '你好' });

      expect(result.conversationId).toBe('');
      expect(result.answer).toContain('会话不存在');
    });

    it('模型调用失败时应返回错误但不抛异常', async () => {
      prisma.assistantConversation.create.mockResolvedValue({
        ...mockConversation,
        messages: [],
      });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      /* 「测试」词典无法定型 → 首次 model.chat 是 L0 分型调用（2026-12-29 五层约束），
       * 分型失败按设计落 general、对话照常；故模型故障须持续到主对话那一轮才验到本用例
       * 的主流程 catch（原先的 mockRejectedValueOnce 只失败在分型上） */
      model.chat.mockRejectedValue(new Error('网络错误'));

      const result = await service.chat({ message: '测试' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).toContain('服务暂时不可用');
      expect(result.conversationId).toBe('conv-1');
    });

    it('应创建新会话并返回回答', async () => {
      prisma.assistantConversation.create.mockResolvedValue({
        ...mockConversation,
        messages: [],
      });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValueOnce({
        text: '根据当前系统数据，采购项目共有5个。',
      });

      const result = await service.chat({ message: '系统有多少个采购项目' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.conversationId).toBe('conv-1');
      expect(result.answer).toBeDefined();
      expect(model.chat).toHaveBeenCalledTimes(1);
    });

    it('非数据类问题直答放行——无工具调用、无卡片、不走数据兜底（2026-11-04 回答跟随提问）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      const direct = '流标是指采购活动中因有效投标不足三家等原因无法继续评标的情形，采购人应当依法重新组织采购。';
      model.chat.mockResolvedValueOnce({ text: direct });

      const result = await service.chat({ message: '什么是流标？' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).toContain('流标');
      expect(result.cards).toEqual([]);
      // 直答原样放行：不进第二轮、不触发 global_overview 兜底
      expect(model.chat).toHaveBeenCalledTimes(1);
    });

    it('直答含未查先答的数据断言（数字+计量单位）仍走数据兜底，不放行', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValueOnce({ text: '根据当前数据，系统共有 5 个采购项目、30 家供应商。' });

      const result = await service.chat({ message: '系统有多少个采购项目' }, { guestKey: 'guest-aaaaaaaa' });

      // 匿名访客兜底：global_overview 不在公开域 → 登录引导文案（证明直答被拦下）
      expect(result.answer).toContain('需要登录');
      expect(result.answer).not.toContain('5 个采购项目');
    });

    it('无属主拒建新会话（2026-12-16 审计）：不再落 userId/guestKey 双 null 孤儿行', async () => {
      await expect(service.chat({ message: '你好' })).rejects.toMatchObject({ response: { code: 'ASSISTANT_OWNER_REQUIRED' } });
      expect(prisma.assistantConversation.create).not.toHaveBeenCalled();
      expect(prisma.assistantMessage.create).not.toHaveBeenCalled();
    });

    it('无属主但带 conversationId：维持「会话不存在」同口径应答，不 400（防存在性探测语义不变）', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue(null);

      const result = await service.chat({ conversationId: 'conv-x', message: '你好' });

      expect(result.conversationId).toBe('');
      expect(result.answer).toContain('会话不存在');
    });
  });

  describe('无属主拒建（2026-12-16 审计）', () => {
    it('createConversation 无属主 → 400 拒绝，不建行', async () => {
      await expect(service.createConversation('标题')).rejects.toMatchObject({ response: { code: 'ASSISTANT_OWNER_REQUIRED' } });
      expect(prisma.assistantConversation.create).not.toHaveBeenCalled();
    });

    it('createConversation 带访客键正常建行', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, guestKey: 'guest-aaaaaaaa' });

      const result = await service.createConversation('标题', { guestKey: 'guest-aaaaaaaa' });

      expect(result.id).toBe('conv-1');
      expect(prisma.assistantConversation.create).toHaveBeenCalledWith({
        data: { title: '标题', guestKey: 'guest-aaaaaaaa' },
      });
    });
  });

  describe('stripEnglish 英文白名单（2026-11-04 审查 P0）', () => {
    it('保留项目编码/标准号/U盾/格式缩写，剥离其余英文', () => {
      const f = (service as unknown as { stripEnglish: (t: string) => string }).stripEnglish.bind(service);
      expect(f('项目 SWHI-TP-2026102003 已归档')).toBe('项目 SWHI-TP-2026102003 已归档');
      expect(f('依据 GB/T 43711 与 DB51/T 标准')).toBe('依据 GB/T 43711 与 DB51/T 标准');
      expect(f('请插入 U盾 后重试')).toBe('请插入 U盾 后重试');
      expect(f('文件为 PDF 格式')).toBe('文件为 PDF 格式');
      expect(f('hello 世界 abc')).toBe('世界');
    });
  });

  describe('listConversations', () => {
    it('应返回属主名下最近 20 条会话，含首条用户消息摘要', async () => {
      prisma.assistantConversation.findMany.mockResolvedValue([
        { id: 'c1', title: '对话1', createdAt: new Date(), updatedAt: new Date(), messages: [{ content: '你好，系统有多少采购项目' }] },
      ]);

      const result = await service.listConversations({ userId: 'user-1' });

      expect(prisma.assistantConversation.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        orderBy: { updatedAt: 'desc' },
        include: {
          messages: { where: { role: 'user' }, orderBy: { createdAt: 'asc' }, take: 1, select: { content: true } },
        },
        take: 20,
      });
      expect(result).toHaveLength(1);
      expect(result[0].firstMessage).toBe('你好，系统有多少采购项目');
    });

    it('匿名访客按 guestKey 过滤会话列表', async () => {
      prisma.assistantConversation.findMany.mockResolvedValue([]);

      await service.listConversations({ guestKey: 'guest-aaaaaaaa' });

      expect(prisma.assistantConversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { guestKey: 'guest-aaaaaaaa' } }),
      );
    });

    it('P0 会话隔离：无属主（未认证且无访客键）返回空列表，不触库', async () => {
      const result = await service.listConversations(null);

      expect(result).toEqual([]);
      expect(prisma.assistantConversation.findMany).not.toHaveBeenCalled();
    });

    it('会话无 messages 关联时不报错（firstMessage 为空）', async () => {
      prisma.assistantConversation.findMany.mockResolvedValue([
        { id: 'c2', title: '空对话', createdAt: new Date(), updatedAt: new Date() },
      ]);

      const result = await service.listConversations({ userId: 'user-1' });

      expect(result).toHaveLength(1);
      expect(result[0].firstMessage).toBe('');
    });
  });

  describe('getConversation', () => {
    it('应返回属主本人含消息的会话详情', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({
        ...mockConversation,
        userId: 'user-1',
        messages: [
          { id: 'm1', role: 'user', content: '你好' },
          { id: 'm2', role: 'assistant', content: '你好，董事长' },
        ],
      });

      const result = await service.getConversation('conv-1', { userId: 'user-1' });

      expect(result).not.toBeNull();
      expect(result!.messages).toHaveLength(2);
      expect(result!.id).toBe('conv-1');
    });

    it('P0 会话隔离：他人会话与不存在同口径返回 null', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({
        ...mockConversation,
        userId: 'user-other',
        messages: [],
      });

      expect(await service.getConversation('conv-1', { userId: 'user-1' })).toBeNull();
    });
  });

  describe('P0 工具门禁（匿名仅公开域工具）', () => {
    const DIRECT_MSG = '请调用 supplier 工具，参数 {"action":"detail","id":"s-1"}';

    const setupConv = (owner: { userId?: string; guestKey?: string }) => {
      prisma.assistantConversation.create.mockResolvedValue({
        ...mockConversation,
        ...owner,
        messages: [],
      });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      return owner;
    };

    it('匿名访客直呼 supplier 工具应被拒绝且工具不执行', async () => {
      const owner = setupConv({ guestKey: 'guest-aaaaaaaa' });

      const result = await service.chat({ message: DIRECT_MSG }, owner);

      expect(result.answer).toContain('登录');
      expect(prisma.assistantConversation.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ guestKey: 'guest-aaaaaaaa' }) }),
      );
    });

    it('认证用户直呼 supplier 工具正常执行', async () => {
      const owner = setupConv({ userId: 'user-1' });
      const supplierTool = (service as any)['supplierTool'];
      supplierTool.execute.mockResolvedValue({ success: true, cards: [{ type: 'metric', title: '供应商', value: 1 }] });

      const result = await service.chat({ message: DIRECT_MSG }, { ...owner, role: 'staff' });

      expect(supplierTool.execute).toHaveBeenCalled();
      expect(result.conversationId).toBe('conv-1');
    });

    it('匿名访客可用公开域工具（announcement）', async () => {
      const owner = setupConv({ guestKey: 'guest-aaaaaaaa' });
      const announcementTool = (service as any)['announcementTool'];
      announcementTool.execute.mockResolvedValue({ success: true, cards: [{ type: 'metric', title: '公告', value: 2 }] });

      const result = await service.chat(
        { message: '请调用 announcement 工具，参数 {"action":"search"}' },
        owner,
      );

      expect(announcementTool.execute).toHaveBeenCalled();
      expect(result.conversationId).toBe('conv-1');
    });

    it('认证≠授权：外部角色（supplier）登录后同样仅公开域工具（三审锁定）', async () => {
      const owner = setupConv({ userId: 'user-supplier' });
      const supplierTool = (service as any)['supplierTool'];
      supplierTool.execute.mockClear();

      const result = await service.chat(
        { message: DIRECT_MSG },
        { ...owner, role: 'supplier' },
      );

      expect(result.answer).toContain('登录');
      expect(supplierTool.execute).not.toHaveBeenCalled();
    });
  });

  describe('deleteConversation', () => {
    it('属主删除成功', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({ ...mockConversation, userId: 'user-1' });
      prisma.assistantConversation.delete.mockResolvedValue({});

      const result = await service.deleteConversation('conv-1', { userId: 'user-1' });

      expect(result.status).toBe('success');
      expect(prisma.assistantConversation.delete).toHaveBeenCalledWith({ where: { id: 'conv-1' } });
    });

    it('P0 会话隔离：非属主删除被拒且不触 delete', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({ ...mockConversation, userId: 'user-other' });

      const result = await service.deleteConversation('conv-1', { userId: 'user-1' });

      expect(result.status).toBe('failed');
      expect(prisma.assistantConversation.delete).not.toHaveBeenCalled();
    });
  });

  describe('getQuickStats 分层', () => {
    it('匿名访客只返回公开域数字（内部维度置 0）', async () => {
      prisma.announcement.findMany.mockResolvedValue([
        { status: 'PUBLISHED', dataClass: null, metadata: null },
        { status: 'PUBLISHED', dataClass: null, metadata: { visibility: 'RESTRICTED' } }, // 剔除
        { status: 'PUBLISHED', dataClass: null, metadata: null },
      ]);

      const result = await service.getQuickStats(null);

      expect(result.announcement.published).toBe(2); // 3 行中 RESTRICTED 1 行被内存过滤
      expect(result.supplier.risk).toBe(0);
      expect(result.focusAreas).toEqual([]);
      expect(prisma.supplier.count).not.toHaveBeenCalled();
    });

    it('认证 admin 返回全量统计（无公司过滤）', async () => {
      prisma.announcement.findMany.mockResolvedValue([
        { status: 'PUBLISHED', dataClass: null, metadata: null },
        { status: 'PUBLISHED', dataClass: null, metadata: { visibility: 'RESTRICTED' } }, // 剔除
        { status: 'PUBLISHED', dataClass: null, metadata: null },
      ]);
      prisma.user.findUnique.mockResolvedValue({ role: 'admin', companyId: null });
      prisma.projectManagementItem.count.mockResolvedValue(5);
      prisma.procurementProject.count.mockResolvedValue(0);
      prisma.bidProject.count.mockResolvedValue(3);
      prisma.supplier.count.mockResolvedValue(10);
      prisma.expertProfile.count.mockResolvedValue(7);
      prisma.notification.count.mockResolvedValue(2);

      const result = await service.getQuickStats('admin-1');

      expect(result.procurement.total).toBe(5);
      expect(result.notification.unread).toBe(2);
      // 「采购项目」总数=PMI（非邀请招标、不含回收站，2026-11-04 口径裁定）；admin 无公司过滤
      expect(prisma.projectManagementItem.count).toHaveBeenCalledWith({
        where: { status: { not: 'RECYCLED' }, procurementMethod: { notIn: ['邀请招标', '公开招标'] } },
      });
      // 旧台账立项表只数待审批（pending 语义收窄为台账）
      expect(prisma.procurementProject.count).toHaveBeenCalledWith({ where: { status: 'PENDING_REVIEW' } });
    });

    it('外部角色（supplier）认证后仍只返回公开域（认证≠授权，评审 F2）', async () => {
      prisma.announcement.findMany.mockResolvedValue([
        { status: 'PUBLISHED', dataClass: null, metadata: null },
        { status: 'PUBLISHED', dataClass: null, metadata: { visibility: 'RESTRICTED' } }, // 剔除
        { status: 'PUBLISHED', dataClass: null, metadata: null },
      ]);
      prisma.user.findUnique.mockResolvedValue({ role: 'supplier', companyId: 'co-9' });

      const result = await service.getQuickStats('sup-1');

      expect(result.procurement.total).toBe(0);
      expect(result.announcement.published).toBe(2); // 3 行中 RESTRICTED 1 行被内存过滤
      expect(prisma.supplier.count).not.toHaveBeenCalled();
    });

    it('认证 leader 公司隔离（2026-11-03 审计 F16）——计数注入本公司 + 未读数只数本人', async () => {
      prisma.announcement.findMany.mockResolvedValue([
        { status: 'PUBLISHED', dataClass: null, metadata: null },
        { status: 'PUBLISHED', dataClass: null, metadata: { visibility: 'RESTRICTED' } }, // 剔除
        { status: 'PUBLISHED', dataClass: null, metadata: null },
      ]);
      prisma.user.findUnique.mockResolvedValue({ role: 'leader', companyId: 'co-1' });
      prisma.projectManagementItem.count.mockResolvedValue(5);
      prisma.procurementProject.count.mockResolvedValue(0);
      prisma.bidProject.count.mockResolvedValue(3);
      prisma.supplier.count.mockResolvedValue(10);
      prisma.expertProfile.count.mockResolvedValue(7);
      prisma.notification.count.mockResolvedValue(1);

      await service.getQuickStats('leader-1');

      expect(prisma.projectManagementItem.count).toHaveBeenCalledWith({
        where: { companyId: 'co-1', status: { not: 'RECYCLED' }, procurementMethod: { notIn: ['邀请招标', '公开招标'] } },
      });
      expect(prisma.procurementProject.count).toHaveBeenCalledWith({ where: { companyId: 'co-1', status: 'PENDING_REVIEW' } });
      expect(prisma.bidProject.count).toHaveBeenCalledWith({ where: { companyId: 'co-1', isExtractionOnly: false } });
      expect(prisma.supplier.count).toHaveBeenCalledWith({ where: { companyId: 'co-1', status: 'APPROVED' } });
      expect(prisma.expertProfile.count).toHaveBeenCalledWith({ where: { user: { companyId: 'co-1' } } });
      // 未读通知从「全平台所有人」收口为本人
      expect(prisma.notification.count).toHaveBeenCalledWith({ where: { userId: 'leader-1', isRead: false } });
    });
  });

  describe('getQuickStats（E6：2026-11-19 第一波 quickStats 可用数改四态派生）', () => {
    it('expert.available=派生空闲（库内 ACTIVE+非停用分母−在途并集）——弃镜像列计数，与 expert.tool stats 卡/:3005 统计同口径', async () => {
      prisma.user.findUnique.mockResolvedValue({ role: 'leader', companyId: 'c1' });
      prisma.projectManagementItem.count.mockResolvedValue(0);
      prisma.procurementProject.count.mockResolvedValue(0);
      prisma.bidProject.count.mockResolvedValue(0);
      prisma.supplier.count.mockResolvedValue(0);
      prisma.notification.count.mockResolvedValue(0);
      prisma.expertProfile.count.mockResolvedValue(6); // expertTotal=全量档案（含停用组）
      prisma.expertProfile.groupBy = jest.fn().mockImplementation(({ by, where }: any) => {
        if (by[0] !== 'availability') return Promise.resolve([]);
        const all = [
          { availability: '可用', _count: 5 },
          { availability: '停用', _count: 1 }, // 临时需求方代表——不入分母（mock 模拟真实过滤）
        ];
        return Promise.resolve(where?.availability?.not === '停用' ? all.filter((g: any) => g.availability !== '停用') : all);
      });
      prisma.bidExpert = {
        findMany: jest.fn().mockImplementation((args: any) =>
          args?.select?.project
            ? Promise.resolve([{ userId: 'e1', expertRole: '正选', project: { stage: 'SUBMIT' } }])
            : Promise.resolve([])),
      };
      const res = await service.getQuickStats('u-1');
      expect(res.expert.total).toBe(6);
      expect(res.expert.available).toBe(4); // 分母5−在途1；镜像口径会答 5——「两个可用数」病根
    });
  });

  describe('L0/L2 分型与兜底收口（2026-12-29 五层约束）', () => {
    it('操作问直答含「系统…数字」措辞 → 严判式放行，不再触发概览兜底（12-29 误杀回归）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValueOnce({ text: '系统里谈判采购评标为商务30分技术70分。先到项目管理里操作。' });

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      // 数字 30/70 出自骨架（SYSTEM_KNOWLEDGE 商务30+技术70）→ 溯源通过、直答原样放行
      expect(result.answer).toContain('商务30');
      expect(result.answer).not.toContain('需要登录'); // 未走匿名兜底分支=未误杀
      expect(model.chat).toHaveBeenCalledTimes(1);
    });

    it('严判式命中（在库N类断言）且为定型非 data 问 → 清洗重写去断言，不灌概览', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: '到项目管理操作。目前在库供应商510个。' })
        .mockResolvedValueOnce({ text: '到项目管理操作即可。' });

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).not.toContain('510');
      expect(result.answer).toContain('项目管理');
      expect(model.chat).toHaveBeenCalledTimes(2); // 直答 + 清洗重写各一轮
    });

    it('终闸（Task 3 审查 M1）：跨换行的严判断言逐句不命中、整段命中 → 按大句剔除，不流出', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      // 「目前在库」与「供应商510个」被换行切成两个小句：逐句都不过严判式，整段却命中
      model.chat.mockResolvedValue({ text: '到项目管理操作。\n目前在库\n供应商510个。' }); // 重写不变

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).not.toContain('510');
      expect(result.answer).toContain('项目管理');
    });

    it('data 型维持宽判兜底（既有行为不回归）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValueOnce({ text: '根据当前数据，系统共有 5 个采购项目。' });

      const result = await service.chat({ message: '系统有多少个采购项目' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).toContain('需要登录'); // 匿名+data → 概览兜底被公开域拦（既有语义）
    });

    it('词典无法定型 → LLM 慢路径分类（单轮、输出枚举）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: 'OPERATION' })
        .mockResolvedValueOnce({ text: '到项目管理里操作即可。' });

      const result = await service.chat({ message: '介绍一下这个平台的用法' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).toContain('项目管理');
      // 第一轮 model.chat 是分类调用：消息里带着原问题与枚举指令
      const firstCallMsgs = model.chat.mock.calls[0][0];
      expect(JSON.stringify(firstCallMsgs)).toContain('介绍一下这个平台的用法');
      expect(JSON.stringify(firstCallMsgs)).toContain('OPERATION');
      expect(model.chat).toHaveBeenCalledTimes(2);
    });

    it('LLM 分类解析失败 → 落 general 照常作答', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: '这个我不太确定' })
        .mockResolvedValueOnce({ text: '这个平台是采购与招投标管理系统。' });

      const result = await service.chat({ message: '介绍一下这个平台的用法' }, { guestKey: 'guest-aaaaaaaa' });
      expect(result.answer).toContain('采购与招投标');
    });

    /* ── 终审修复波 ── */
    it('operation 策略段带 L4 结构句（终审 M6）：直答一句→操作路径一行→分步列表→至多一段必要提示', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });

      await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      const system = model.chat.mock.calls[0][0][0].content as string;
      expect(system).toContain('【本轮问题类型：系统操作】');
      expect(system).toContain('直答一句 → 操作路径一行 → 分步列表 → 至多一段必要提示');
      expect(system).toContain('无据不写');
    });

    it('分型调用预算 1024（终审 I2）：16 被思维链独占、正文恒截断白付 3 秒', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: 'OPERATION' })
        .mockResolvedValueOnce({ text: '到项目管理里操作即可。' });

      await service.chat({ message: '介绍一下这个平台的用法' }, { guestKey: 'guest-aaaaaaaa' });

      expect(model.chat.mock.calls[0][1]).toEqual({ maxTokens: 1024, temperature: 0, signal: expect.any(AbortSignal) });
    });

    it('慢路径枚举取回文首次出现者（终审 M7）：思维链兜底回「应归为 GENERAL，不是 DATA」不再被排首的 DATA 偏置', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: '应归为 GENERAL，不是 DATA 类问题。' }) // reasoning 兜底文本含多个枚举
        .mockResolvedValueOnce({ text: '系统里谈判采购评标为商务30分技术70分。先到项目管理里操作。' });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      const result = await service.chat({ message: '介绍一下这个平台的用法' }, { guestKey: 'guest-aaaaaaaa' });

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('问题分型: general'));
      /* 旧 find 按枚举序取到 DATA → 宽判把「系统…30分」当数据断言 → 匿名走兜底「需要登录」；
         现 general 严判不命中 → 直答放行 */
      expect(result.answer).toContain('商务30');
      expect(result.answer).not.toContain('需要登录');
      expect(model.chat).toHaveBeenCalledTimes(2);
    });

    it('慢路径 3 秒超时 → 取消底层请求、落 general 照常作答（终审 M7；假时钟不真等）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      const signalState = { aborted: false };
      model.chat
        .mockImplementationOnce((_m: unknown, opts: { signal?: AbortSignal }) => new Promise<never>((_, __) => {
          // 永不 resolve；只在调用方取消时留痕
          opts?.signal?.addEventListener('abort', () => { signalState.aborted = true; });
        }))
        .mockResolvedValueOnce({ text: '到项目管理里操作即可。' });
      const logSpy = jest.spyOn((service as any).logger, 'log');
      const flushMicrotasks = async (rounds = 50) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); };

      jest.useFakeTimers();
      try {
        const pending = service.chat({ message: '介绍一下这个平台的用法' }, { guestKey: 'guest-aaaaaaaa' });
        await flushMicrotasks(); // 走到分型调用：race 的 3 秒定时器已登记
        expect(jest.getTimerCount()).toBe(1);
        jest.advanceTimersByTime(2999);
        expect(signalState.aborted).toBe(false); // 未到点不取消
        jest.advanceTimersByTime(1);
        const result = await pending;

        expect(signalState.aborted).toBe(true); // 超时即取消底层请求
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('问题分型: general'));
        expect(result.answer).toContain('项目管理');
        expect(model.chat).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('L3 出口硬闸（2026-12-29 五层约束）', () => {
    it('操作问答文含无源数字 → 清洗重写一轮后干净', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: '第一步进入采购管理工作台。全系统已办结87个归档项目。' })
        .mockResolvedValueOnce({ text: '第一步进入采购管理工作台办理论证。' });

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).not.toContain('87');
      expect(result.answer).toContain('工作台');
    });

    it('清洗重写后仍违例 → 确定性剔句输出，绝不带无源数字流出', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValue({ text: '第一步进入工作台。全系统已办结87个归档项目。' }); // 两轮都带 87

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).toContain('第一步');
      expect(result.answer).not.toContain('87');
    });

    it('无源「」菜单词 → 重写失败时去引号+「以系统页面为准」提示', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValue({ text: '先点「一键智能归档中心」完成归档。' }); // 菜单词无源且重写不变

      const result = await service.chat({ message: '采购经办人怎么归档项目' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).not.toContain('「一键智能归档中心」');
      expect(result.answer).toContain('一键智能归档中心'); // 去引号保留文字
      expect(result.answer).toContain('以系统页面为准');
    });

    it('清洗重写回文再过安全网：Markdown/英文剥净、不留格式残留', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat
        .mockResolvedValueOnce({ text: '第一步进入工作台。全系统已办结87个归档项目。' })
        .mockResolvedValueOnce({ text: '**第一步**进入采购管理工作台的 Project 模块办理论证。' });

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).not.toContain('87');
      expect(result.answer).not.toContain('*');
      expect(result.answer).not.toContain('Project');
      expect(result.answer).toContain('工作台');
    });

    /* ── 溯源语料（grounding）累积：模型本轮看到的真实资料都要进语料，否则合法数字被误剔 ── */
    const staff = { userId: 'u-1', role: 'staff' };
    /** 4 行 2 键的概览表卡——过规则闸（>3 行保留）、标题不命中提问维度词组（相关性闸不剪） */
    const overviewCards = () => [{
      type: 'table', title: '全局概览',
      columns: [{ key: 'item', label: '指标' }, { key: 'value', label: '数量' }],
      rows: [
        { item: '采购项目', value: 1234 }, { item: '投标项目', value: 567 },
        { item: '供应商', value: 89 }, { item: '专家', value: 12 },
      ],
    }];
    const mockOverview = () => {
      (moduleRef.get(GlobalOverviewTool) as any).execute.mockResolvedValue({ success: true, cards: overviewCards() });
    };

    it('工具结果进溯源语料：data 问第二轮引用卡内数字不被误剔', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' })
        .mockResolvedValueOnce({ text: '目前采购项目1234个、投标项目567个。' }); // 数字只在工具结果里

      const result = await service.chat({ message: '系统有多少个采购项目' }, staff);

      expect(result.answer).toContain('1234');
      expect(result.answer).toContain('567');
      expect(model.chat).toHaveBeenCalledTimes(2); // 溯源通过，未触发清洗重写
    });

    it('历史消息进溯源语料：追问引用上轮卡内数字不被误剔（多轮卡片记忆不回归）', async () => {
      prisma.assistantConversation.findUnique.mockResolvedValue({
        ...mockConversation, userId: 'u-1',
        /* findUnique 按 createdAt desc 取再反转回时序——mock 照库的返回顺序给（最新在前） */
        messages: [
          { id: 'm2', role: 'assistant', content: '前三名如下。', cardsJson: [{ type: 'table', title: '供应商排行', rows: [{ 名称: '甲', 成交额: 9876 }] }] },
          { id: 'm1', role: 'user', content: '供应商排行', cardsJson: null },
        ],
      });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-3' });
      model.chat.mockResolvedValue({ text: '第三名成交额9876万元。' }); // 直答无 TOOL_CALL；9876 只出现在上轮卡摘要里

      const result = await service.chat({ conversationId: 'conv-1', message: '第三名成交额是多少' }, staff);

      expect(result.answer).toContain('9876');
      expect(model.chat).toHaveBeenCalledTimes(1); // 溯源通过，未触发清洗重写
    });

    /* ── 卡片闸 ── */
    it('非 data 型 → 卡片闸清空：工具路径已挂的卡也不留，日志留痕，答文不受影响', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' }) // 模型对操作问误取数
        .mockResolvedValueOnce({ text: '先进入信息发布中心发布采购公告，再推进到开标确认。' });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      const result = await service.chat({ message: '怎么发布公告' }, staff); // 「怎么」→ operation

      expect((moduleRef.get(GlobalOverviewTool) as any).execute).toHaveBeenCalledTimes(1); // 工具确实执行了
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('卡片闸'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('operation 型问题丢弃'));
      expect(result.cards).toEqual([]);
      expect(result.answer).toContain('信息发布中心');
    });

    it('general 型 → 卡片闸不作用（维持现行行为）：同一工具路径挂卡后保留，与 operation 型被清形成对照', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat
        .mockResolvedValueOnce({ text: 'GENERAL' }) // 词典未命中 → LLM 慢路径分型落 general
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' }) // 模型自判取数
        .mockResolvedValueOnce({ text: '目前采购项目1234个。' });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      // 「系统整体运行状况」不含任何词典词
      const result = await service.chat({ message: '系统整体运行状况' }, staff);

      expect((moduleRef.get(GlobalOverviewTool) as any).execute).toHaveBeenCalledTimes(1);
      expect(result.cards.length).toBeGreaterThan(0); // 与上一条 operation 型同路径、卡不被清
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('卡片闸'));
      expect(result.answer).toContain('1234');
    });

    it('data 型 → 卡片闸不作用，工具卡照挂', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' })
        .mockResolvedValueOnce({ text: '目前采购项目1234个。' });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      const result = await service.chat({ message: '系统有多少个采购项目' }, staff); // 「多少」→ data

      expect(result.cards.length).toBeGreaterThan(0);
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('卡片闸'));
    });

    it('非 data 型但用户显式要图表 → 卡片保留', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' })
        .mockResolvedValueOnce({ text: '已按图表口径整理。' });

      // 「怎么」→ operation（冲突规则压过「分布」的 data 命中）；「图表」命中显式要图豁免
      const result = await service.chat({ message: '怎么用图表看公告分布' }, staff);

      expect(result.cards.length).toBeGreaterThan(0);
    });

    it('直连快速卡路径按 data 对待：卡片闸不作用（显式数据请求）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat.mockResolvedValue({ text: '目前采购项目1234个。' });

      const result = await service.chat(
        { message: '请调用 global_overview 工具，参数 {}' },
        staff,
      );

      expect(result.cards.length).toBeGreaterThan(0);
      expect(result.answer).toContain('1234'); // 直连路径的答文同样过出口咽喉、数字有据
    });

    it('直连路径长结果：data 超窗、cards 落在整份 JSON 窗外 → 卡内数字仍入语料不误剔（round 2 审查 Important）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      /* 键序照 list 类工具：data 在前、cards 在后；200 条 fillable 记录让 JSON.stringify(result) 的前 8000 字
         全被 data 占满，cards 整段落窗外——只有 cards 另行入语料 + dataCtx 入语料才救得回来 */
      const bigData = Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, name: `${'占位'.repeat(40)}${i}` }));
      (moduleRef.get(GlobalOverviewTool) as any).execute.mockResolvedValue({
        success: true,
        data: bigData,
        cards: overviewCards(), // 1234/567/89/12 只在卡里
      });
      expect(JSON.stringify({ success: true, data: bigData }).length).toBeGreaterThan(8000); // 夹具自证
      model.chat.mockResolvedValue({ text: '目前采购项目1234个。' });

      const result = await service.chat({ message: '请调用 global_overview 工具，参数 {}' }, staff);

      expect(result.answer).toContain('1234');
      expect(model.chat).toHaveBeenCalledTimes(1); // 溯源通过，未触发清洗重写
    });

    /* ── 终审修复波 ── */
    it('normal 路径长结果（Task4 补钉）：data 超窗、cards 落在整份 JSON 窗外 → 二轮引用卡内数字不误剔——cards 单独推送单独钉住', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      /* 与直连夹具同构，但 normal 路径没有 dataCtx 入语料这一路——卡内数字只靠 addGrounding 的 cards 推送 */
      const bigData = Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, name: `${'占位'.repeat(40)}${i}` }));
      (moduleRef.get(GlobalOverviewTool) as any).execute.mockResolvedValue({
        success: true,
        data: bigData,
        cards: overviewCards(), // 1234/567/89/12 只在卡里
      });
      expect(JSON.stringify({ success: true, data: bigData }).length).toBeGreaterThan(8000); // 夹具自证
      model.chat
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' })
        .mockResolvedValueOnce({ text: '目前采购项目1234个。' });

      const result = await service.chat({ message: '系统有多少个采购项目' }, staff);

      expect(result.answer).toContain('1234');
      expect(model.chat).toHaveBeenCalledTimes(2); // 溯源通过，未触发清洗重写
    });

    it('重写轮以二轮消息为基底（终审 M5）：重写模型看得见工具数据序列化，不拿首轮空上下文改写', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      mockOverview();
      model.chat
        .mockResolvedValueOnce({ text: 'TOOL_CALL: {"tool": "global_overview", "args": {}}' })
        .mockResolvedValueOnce({ text: '目前采购项目1234个，另有87个未归档。' }) // 87 无源 → 出口校验触发重写
        .mockResolvedValueOnce({ text: '目前采购项目1234个。' });

      const result = await service.chat({ message: '系统有多少个采购项目' }, staff);

      expect(model.chat).toHaveBeenCalledTimes(3);
      const rewriteMsgs: ChatMessage[] = model.chat.mock.calls[2][0];
      const rewriteCtx = JSON.stringify(rewriteMsgs);
      expect(rewriteCtx).toContain('重写你的上一条回答');
      expect(rewriteCtx).toContain('用于支撑你展开分析'); // 二轮 toolSummary（工具数据序列化）在重写基底里
      expect(rewriteMsgs[0].role).toBe('system'); // 原系统提示词仍在最前
      expect(result.answer).toContain('1234');
      expect(result.answer).not.toContain('87');
    });

    it('出口校验确定性处置有 WARN 留痕（spec L3§4）', async () => {
      prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
      prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
      model.chat.mockResolvedValue({ text: '第一步进入工作台。全系统已办结87个归档项目。' }); // 重写仍带 87
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

      expect(result.answer).not.toContain('87');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('出口校验违例'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('确定性处置'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('剔除无源数字句 1 句'));
    });
  });

});

// 商城下线（2026-10-28）：知识库/兜底文案不得再向用户或 LLM 宣传已删除的商城线
import { SYSTEM_KNOWLEDGE } from './knowledge/system-knowledge';

describe('系统知识库·商城下线后口径', () => {
  it('知识库不得包含商城角色/门户端口/商城模块描述（final review I-1 回归锁）', () => {
    expect(SYSTEM_KNOWLEDGE).not.toContain('商城');
    expect(SYSTEM_KNOWLEDGE).not.toContain('3003');
    expect(SYSTEM_KNOWLEDGE).not.toContain('mall');
  });
});
