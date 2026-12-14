import { assembleStageSources, formatExpertSnapshotRoster, STAGE_REQUIRED_MATERIALS, StepPmiLike } from './pmi-step-analysis-sources';

/**
 * 步骤分析·过程数据装配层（2026-12-07 用户裁定「全做」）：
 * 钉住各阶段「读真实链路表、快照只兜底」的口径——专家名册实时化（含回执/签到）、
 * 流标事实必入、报价轮次全史、邀请确认率、公告操作轨迹、评分标准配齐度、
 * 需求承接差异、合同金额与预算一致性、附件上传时间线。
 */

const noop = <T>(v: T) => jest.fn().mockResolvedValue(v);

function mkPrisma(overrides: Record<string, Partial<Record<string, ReturnType<typeof noop>>>> = {}) {
  const base: Record<string, any> = {
    bidProject: { findFirst: noop(null) },
    bidExpert: { findMany: noop([]) },
    expertInvitationLog: { findMany: noop([]) },
    auditLog: { findMany: noop([]) },
    invitationRsvp: { findMany: noop([]) },
    announcement: { findMany: noop([]), findFirst: noop(null) },
    announcementHistory: { findMany: noop([]) },
    bidSupplier: { findMany: noop([]) },
    bidEvaluationResult: { findMany: noop([]) },
    bidRound: { findMany: noop([]) },
    bidInvalidBid: { findMany: noop([]) },
    bidOpeningSession: { findUnique: noop(null) },
    expertDispute: { findMany: noop([]) },
    bidClarification: { findMany: noop([]) },
    awardLetterDelivery: { findMany: noop([]) },
    contract: { findMany: noop([]) },
    bidScoreItem: { findMany: noop([]) },
    bidScorePoint: { findMany: noop([]) },
  };
  for (const [k, v] of Object.entries(overrides)) base[k] = { ...base[k], ...v };
  return base;
}

const PROJECT: StepPmiLike = {
  procurementMethod: '谈判采购',
  projectCode: 'SWHI-TP-2026112401',
  procurementOrganizationForm: '自行采购',
  projectOverview: '室内绿植服务商采购',
  projectReason: '办公绿植养护需要',
  supplierRequirements: '两年服务经验',
};

function ctx(over: Partial<Parameters<typeof assembleStageSources>[1]> = {}) {
  return {
    projectId: 'pm-01',
    stageKey: 'EXPERT_SELECTION',
    round: 1,
    project: { ...PROJECT },
    attachments: [],
    ...over,
  };
}

describe('assembleStageSources（步骤分析过程数据装配）', () => {
  it('专家抽取：实时评委名册（角色/回执/签到）+ 邀请轨迹 + 历次抽取确认人名', async () => {
    const prisma = mkPrisma({
      bidProject: { findFirst: noop({ id: 'bp-1' }) },
      bidExpert: {
        findMany: noop([
          { expertName: '李四', major: '园林', expertRole: '正选', isLead: false, isPurchaserRepresentative: false, invitationStatus: 'declined', signedIn: false, source: null, user: { company: '四川水发建设', department: null, expertProfile: { title: '工程师' } } },
          { expertName: '张三', major: '岩土工程', expertRole: '正选', isLead: true, isPurchaserRepresentative: false, invitationStatus: 'confirmed', signedIn: true, source: null, user: { company: null, department: { name: '地质部' }, expertProfile: { title: '高级工程师' } } },
          { expertName: '王五', major: '造价', expertRole: '候补', isLead: false, isPurchaserRepresentative: false, invitationStatus: 'pending', signedIn: false, source: 'RE_EXTRACT', user: { company: '设计院', department: null, expertProfile: null } },
        ]),
      },
      expertInvitationLog: {
        findMany: noop([
          { action: 'PROMOTED', actorType: 'SYSTEM', actorName: null, fromStatus: null, toStatus: 'confirmed', fromRole: '候补', toRole: '正选', reason: null, createdAt: new Date('2026-11-23T02:00:00Z'), bidExpert: { expertName: '赵六' } },
          { action: 'STAFF_MARKED', actorType: 'STAFF', actorName: '经办甲', fromStatus: 'confirmed', toStatus: 'declined', fromRole: null, toRole: null, reason: '专家临时有事', createdAt: new Date('2026-11-23T03:00:00Z'), bidExpert: { expertName: '钱七' } },
        ]),
      },
      auditLog: {
        findMany: noop([
          { createdAt: new Date('2026-11-22T09:00:00Z'), details: { extractMode: 'random', poolUserIds: [1, 2, 3, 4], drawnUserIds: [1, 2], experts: [{ name: '张三' }, { name: '李四' }], outOfCompanyWhitelist: ['u-9'] } },
        ]),
      },
    });
    const data = await assembleStageSources(prisma as never, ctx());

    // 名册：组长第一、正选在前、候补在后；含公司/专业/职称/角色/回执/签到/补抽
    expect(data.roster ?? data.facts.join('\n')).toContain('张三（地质部/岩土工程/高级工程师/正选·组长/已确认/已签到）');
    expect(data.facts.join('\n')).toContain('李四（四川水发建设/园林/工程师/正选/已婉拒）');
    expect(data.facts.join('\n')).toContain('王五（设计院/造价/候补/待回复/补抽）');
    // 结论素材：组成 + 回执 + 签到
    expect(data.conclusions.join('\n')).toContain('最终评标委员会 3 人：组长 1 人、正选 2 人、候补 1 人、需求方代表 0 人');
    expect(data.conclusions.join('\n')).toContain('确认 1 人、婉拒 1 人、待回复 1 人（尚有待回复成员，组建未完毕）');
    expect(data.conclusions.join('\n')).toContain('评标签到 1/3');
    // 时间线：抽取确认带人名与方式 + 递补/代变更轨迹
    expect(data.timeline.join('\n')).toContain('2026-11-22 09:00 抽取确认：张三、李四 等 2 人（随机抽取，候选池 4 人）');
    expect(data.timeline.join('\n')).toContain('赵六 递补转正（候补→正选）');
    expect(data.timeline.join('\n')).toContain('钱七 经办代变更：已确认→已婉拒（经办：经办甲），理由：专家临时有事');
    // 跨公司白名单外留痕入事实
    expect(data.facts.join('\n')).toContain('跨公司白名单外抽中 1 人（告警留痕放行）');
  });

  it('专家抽取：无链路数据时回落基本信息快照，并显式标注非实时', async () => {
    const prisma = mkPrisma();
    const data = await assembleStageSources(prisma as never, ctx({ project: { ...PROJECT, expertInfo: '张三|地质部|岩土|高工|组长' } }));
    expect(data.facts[0]).toContain('评标专家名册（基本信息快照，非实时）：张三（地质部/岩土/高工/组长）');
    expect(data.conclusions[0]).toContain('名册取自基本信息快照');
  });

  it('开标评标：流标事实/原因/去向 + 报价轮次全史 + 废标 + 开标会话轨迹', async () => {
    const prisma = mkPrisma({
      bidProject: {
        findFirst: noop({
          id: 'bp-1', stage: 'ABORTED', openTime: new Date('2026-11-23T22:30:00Z'), deadline: new Date('2026-11-23T22:20:00Z'),
          evaluationMethod: 'lowest_price', riskNote: '已流标（重新采购）', abortedAt: new Date('2026-11-23T23:40:00Z'), budget: null, ceilingPrice: 410000,
        }),
      },
      bidSupplier: { findMany: noop([{ supplierName: '成都泓憬园林', submitStatus: '已提交' }, { supplierName: '成都千立禾园林', submitStatus: '已提交' }]) },
      bidRound: {
        findMany: noop([
          { roundNo: 1, roundType: 'negotiation', status: 'closed', quotes: [{ status: 'opened', quotePrice: 420000, bidSupplier: { supplierName: '成都泓憬园林' } }] },
          { roundNo: 2, roundType: 'final_quote', status: 'pending', quotes: [] },
        ]),
      },
      bidInvalidBid: { findMany: noop([{ reason: '资格性审查不通过', source: 'passfail', supplier: { supplierName: '成都龙慧园林' } }]) },
      bidOpeningSession: { findUnique: noop({ host: '陈源远', supervisor: '监督甲', decryptWindowStart: new Date('2026-11-23T22:30:00Z'), decryptWindowEnd: new Date('2026-11-23T22:50:00Z'), handoverAt: new Date('2026-11-23T23:00:00Z') }) },
      bidExpert: { findMany: noop([{ signedIn: true }, { signedIn: true }, { signedIn: false }]) },
    });
    const data = await assembleStageSources(prisma as never, ctx({ stageKey: 'BID_EVALUATION' }));

    expect(data.facts.join('\n')).toContain('投标项目状态：流标'); // ABORTED 不再裸枚举
    expect(data.facts.join('\n')).toContain('评标办法：最低价法'); // 评标办法枚举映射法定名，不裸枚举
    expect(data.facts.join('\n')).toContain('流标记录：已流标（重新采购）（流标时间 2026-11-23 23:40）');
    expect(data.facts.join('\n')).toContain('最高限价：410,000 元');
    expect(data.facts.join('\n')).toContain('报价轮次第1轮（谈判/已关闭）：成都泓憬园林 420,000元');
    expect(data.facts.join('\n')).toContain('报价轮次第2轮（最终报价/未开始）：（无已开封报价）');
    expect(data.facts.join('\n')).toContain('废标标记：成都龙慧园林（资格性审查不通过）');
    expect(data.conclusions.join('\n')).toContain('本轮流标（已流标（重新采购）），评标未产生成交结果');
    expect(data.conclusions.join('\n')).toContain('报价共进行 2 轮');
    expect(data.conclusions.join('\n')).toContain('评标专家 3 人、签到 2 人');
    expect(data.timeline.join('\n')).toContain('开标会话：主持人 陈源远、监督 监督甲');
    expect(data.timeline.join('\n')).toContain('完成开标·资料移交');
    expect(data.timeline.join('\n')).toContain('2026-11-23 23:40 投标侧流标');
  });

  it('开标评标：评审结果事实按 winner 列标注中标人/中标候选人，结论按中标人集合出（多家并列）', async () => {
    const prisma = mkPrisma({
      bidProject: {
        findFirst: noop({ id: 'bp-1', stage: 'EVALUATING', openTime: new Date('2026-11-23T22:30:00Z'), deadline: new Date('2026-11-23T22:20:00Z'), evaluationMethod: 'comprehensive', riskNote: null, abortedAt: null, budget: null, ceilingPrice: null }),
      },
      bidEvaluationResult: {
        // 评标结果行（按总分降序返回）——默认办法前三名都是候选人（recommended），中标人＝winner 列
        findMany: noop([
          { supplierName: '甲公司', totalScore: 92, averageScore: 91, bidPrice: 3980000, rank: 1, recommended: true, winner: true, disqualified: false },
          { supplierName: '乙公司', totalScore: 90, averageScore: 89, bidPrice: 4020000, rank: 2, recommended: true, winner: true, disqualified: false },
          { supplierName: '丙公司', totalScore: 88, averageScore: 87, bidPrice: 4050000, rank: 3, recommended: true, winner: false, disqualified: false },
          { supplierName: '丁公司', totalScore: 0, averageScore: 0, bidPrice: null, rank: 4, recommended: false, winner: false, disqualified: true },
        ]),
      },
    });
    const data = await assembleStageSources(prisma as never, ctx({ stageKey: 'BID_EVALUATION' }));

    const facts = data.facts.join('\n');
    expect(facts).toContain('甲公司 92分/报价3,980,000元（中标人）');
    expect(facts).toContain('乙公司 90分/报价4,020,000元（中标人）');
    expect(facts).toContain('丙公司 88分/报价4,050,000元（中标候选人）'); // 候选人不当中标人
    expect(facts).toContain('丁公司 0分（不合格）');
    // 结论按 winner 集合出中标人（多家并列按名次序），不再把「评审推荐」当定标
    expect(data.conclusions.join('\n')).toContain('中标人：甲公司、乙公司（并列中标）');
  });

  it('开标评标：单一中标人 → 结论「中标人：X（报价 N 元）」；无 winner 行 → 未产生中标人', async () => {
    const single = mkPrisma({
      bidProject: { findFirst: noop({ id: 'bp-1', stage: 'EVALUATING', openTime: null, deadline: null, evaluationMethod: 'comprehensive', riskNote: null, abortedAt: null, budget: null, ceilingPrice: null }) },
      bidEvaluationResult: { findMany: noop([
        { supplierName: '甲公司', totalScore: 92, averageScore: 91, bidPrice: 3980000, rank: 1, recommended: true, winner: true, disqualified: false },
        { supplierName: '乙公司', totalScore: 90, averageScore: 89, bidPrice: 4020000, rank: 2, recommended: true, winner: false, disqualified: false },
      ]) },
    });
    const data = await assembleStageSources(single as never, ctx({ stageKey: 'BID_EVALUATION' }));
    expect(data.conclusions.join('\n')).toContain('中标人：甲公司（报价 3,980,000 元）');

    // 没有任何 winner 行（流标/异常）→ 如实说未产生，不再回退「评审推荐」
    const none = mkPrisma({
      bidProject: { findFirst: noop({ id: 'bp-1', stage: 'EVALUATING', openTime: null, deadline: null, evaluationMethod: 'comprehensive', riskNote: null, abortedAt: null, budget: null, ceilingPrice: null }) },
      bidEvaluationResult: { findMany: noop([
        { supplierName: '甲公司', totalScore: 92, averageScore: 91, bidPrice: 3980000, rank: 1, recommended: true, winner: false, disqualified: false },
      ]) },
    });
    const data2 = await assembleStageSources(none as never, ctx({ stageKey: 'BID_EVALUATION' }));
    expect(data2.conclusions.join('\n')).toContain('评标结果未产生中标人（流标或未定标）');
  });

  it('定标：中标通知书 + 成交公告构成定标链条结论', async () => {
    const prisma = mkPrisma({
      bidProject: { findFirst: noop({ id: 'bp-1', stage: 'ARCHIVED', openTime: null, deadline: null, evaluationMethod: null, riskNote: null, abortedAt: null, budget: null, ceilingPrice: null }) },
      awardLetterDelivery: { findMany: noop([{ supplierName: '成都泓憬园林', deliveredAt: new Date('2026-11-25T02:00:00Z'), signedAt: new Date('2026-11-25T06:00:00Z') }]) },
      announcement: { findFirst: noop({ title: '成交公告', publishDate: new Date('2026-11-26T02:00:00Z') }) },
    });
    const data = await assembleStageSources(prisma as never, ctx({ stageKey: 'AWARD_DECISION' }));
    expect(data.facts.join('\n')).toContain('中标通知书：成都泓憬园林 已发出（2026-11-25 02:00）、已签收（2026-11-25 06:00）');
    expect(data.facts.join('\n')).toContain('成交公告：《成交公告》（2026-11-26 02:00发布）');
    expect(data.conclusions.join('\n')).toContain('定标链条：评标结果→中标通知书（已签收）→成交公告');
  });

  it('供应商邀请：确认率结论（邀请招标不足三家点名）+ 通知/回执时间线 + 第2轮只认该轮 BP', async () => {
    const bp = { id: 'bp-2' };
    const prisma = mkPrisma({
      bidProject: { findFirst: noop(bp) },
      invitationRsvp: {
        findMany: noop([
          { supplierName: '甲园林', status: 'ACCEPTED', note: null, notifiedAt: new Date('2026-11-20T02:00:00Z'), respondedAt: new Date('2026-11-20T03:00:00Z'), respondentType: 'SUPPLIER', respondedByName: null, staffReason: null },
          { supplierName: '乙园林', status: 'DECLINED', note: '档期冲突', notifiedAt: new Date('2026-11-20T02:00:00Z'), respondedAt: new Date('2026-11-20T04:00:00Z'), respondentType: 'STAFF', respondedByName: '经办甲', staffReason: '电话确认放弃' },
          { supplierName: '丙园林', status: 'PENDING', note: null, notifiedAt: new Date('2026-11-20T02:00:00Z'), respondedAt: null, respondentType: null, respondedByName: null, staffReason: null },
        ]),
      },
    });
    const data = await assembleStageSources(prisma as never, ctx({ stageKey: 'SUPPLIER_INVITATION', round: 2, project: { ...PROJECT, procurementMethod: '邀请招标' } }));

    // 第 ≥2 轮只认该轮 BP（回执 where 锚定 bp id，不并集 PMI 空间）
    expect(prisma.invitationRsvp.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId: 'bp-2' } }));
    expect(data.conclusions.join('\n')).toContain('邀请 3 家：确认参加 1 家、放弃 1 家、待确认 1 家');
    expect(data.conclusions.join('\n')).toContain('确认参加 1 家（不足三家，不符合邀请招标家数要求）');
    expect(data.timeline.join('\n')).toContain('2026-11-20 02:00 向甲园林发送邀请通知');
    expect(data.timeline.join('\n')).toContain('2026-11-20 03:00 甲园林回执：已确认参加');
    expect(data.timeline.join('\n')).toContain('乙园林回执：已放弃（经办代回应）');
    expect(data.facts.join('\n')).toContain('乙园林（已放弃·经办代回应（经办甲）；备注：档期冲突）');
  });

  it('公告公示：公告清单 + 操作历史轨迹 + 类型链结论；谈判采购无公告按口径说明', async () => {
    const anns = [
      { id: 'ann-1', title: '采购公告', type: 'BID_NOTICE', status: 'PUBLISHED', publishDate: new Date('2026-11-18T02:00:00Z'), publicityEnd: null },
      { id: 'ann-2', title: '流标公告', type: 'FAILED_BID_NOTICE', status: 'PUBLISHED', publishDate: new Date('2026-11-25T02:00:00Z'), publicityEnd: new Date('2026-11-28T02:00:00Z') },
    ];
    const prisma = mkPrisma({
      announcement: { findMany: noop(anns), findFirst: noop(null) },
      announcementHistory: { findMany: noop([{ title: '采购公告', action: 'PUBLISH', operatorName: '经办甲', createdAt: new Date('2026-11-18T02:00:00Z') }, { title: '流标公告', action: 'PUBLISH', operatorName: '经办甲', createdAt: new Date('2026-11-25T02:00:00Z') }]) },
    });
    const data = await assembleStageSources(prisma as never, ctx({ stageKey: 'PUBLIC_ANNOUNCEMENT' }));
    expect(data.facts.join('\n')).toContain('《流标公告》（流标公告/PUBLISHED');
    expect(data.timeline.join('\n')).toContain('2026-11-18 02:00 公告《采购公告》发布（经办甲）');
    expect(data.conclusions.join('\n')).toContain('本阶段已形成公告 2 条（类型：采购公告、流标公告）');

    // 谈判采购无公告 → 口径事实而非缺失结论
    const noAnn = mkPrisma();
    const data2 = await assembleStageSources(noAnn as never, ctx({ stageKey: 'PUBLIC_ANNOUNCEMENT' }));
    expect(data2.facts.join('\n')).toContain('按谈判采购方式口径，不经公告公示环节发布采购公告（采购邀请书替代公告位）');
  });

  it('采购文件：评分标准配齐度（未配齐点名）与不评分免配', async () => {
    const prisma = mkPrisma({
      bidProject: { findFirst: noop({ id: 'bp-1', evaluationMethod: 'comprehensive' }) },
      bidScoreItem: {
        findMany: noop([
          { id: 'it-1', name: '技术方案', category: 'TECHNICAL', maxScore: 60, _count: { points: 2 } },
          { id: 'it-2', name: '商务', category: 'BUSINESS', maxScore: 30, _count: { points: 0 } },
          { id: 'it-3', name: '资格性审查', category: 'QUALIFICATION', maxScore: 0, _count: { points: 0 } },
        ]),
      },
      bidScorePoint: { findMany: noop([{ scoreItemId: 'it-1', fullScore: 55 }]) },
    });
    const data = await assembleStageSources(prisma as never, ctx({ stageKey: 'TENDER_DOCUMENT' }));
    expect(data.facts.join('\n')).toContain('评分标准：评分项 2 项（另有通过性审查 1 项），打分类满分合计 90');
    expect(data.facts.join('\n')).toContain('「商务」未设置得分点');
    expect(data.facts.join('\n')).toContain('「技术方案」得分点未配满');
    expect(data.conclusions.join('\n')).toContain('评分标准未配齐');

    const nonePrisma = mkPrisma({ bidProject: { findFirst: noop({ id: 'bp-1', evaluationMethod: 'none' }) } });
    const data2 = await assembleStageSources(nonePrisma as never, ctx({ stageKey: 'TENDER_DOCUMENT' }));
    expect(data2.facts.join('\n')).toContain('评标办法为不评分（通过性审查），免配评分标准');
  });

  it('立项：需求→立项预算差异点名；无需求记录并入立项说明', async () => {
    const withDemand = await assembleStageSources(mkPrisma() as never, ctx({
      stageKey: 'INITIATION',
      project: { ...PROJECT, hasProcurementDemand: true, demandBudgetAmount: 400000, budgetAmount: 410000, projectReason: '绿植采购' },
    }));
    expect(withDemand.facts.join('\n')).toContain('预算 400,000 → 410,000 元');
    expect(withDemand.conclusions.join('\n')).toContain('需求与立项存在 1 处差异');

    const noDemand = await assembleStageSources(mkPrisma() as never, ctx({ stageKey: 'INITIATION', project: { ...PROJECT, hasProcurementDemand: false, projectReason: '绿植采购' } }));
    expect(noDemand.conclusions.join('\n')).toContain('本阶段无独立采购需求记录，需求要素并入立项登记');
  });

  it('合同：结构化合同状态 + 金额与预算比例', async () => {
    const prisma = mkPrisma({
      contract: { findMany: noop([{ contractCode: 'HT-2026-001', status: 'signed', amount: 398000, signedAt: new Date('2026-12-01T08:00:00Z'), supplierName: '成都泓憬园林' }]) },
    });
    const data = await assembleStageSources(prisma as never, ctx({
      stageKey: 'CONTRACT',
      project: { ...PROJECT, budgetAmount: 410000, contractNumber: 'HT-2026-001' },
    }));
    expect(data.facts.join('\n')).toContain('结构化合同 HT-2026-001（成都泓憬园林）：已签署，签署于 2026-12-01 08:00，金额 398,000 元');
    expect(data.conclusions.join('\n')).toContain('最新状态：已签署');
    expect(data.conclusions.join('\n')).toContain('合同金额为立项预算的 97.1%（398,000/410,000 元）');
  });

  it('公共时间线：阶段附件上传轨迹（时间正序 + 操作人）', async () => {
    const data = await assembleStageSources(mkPrisma() as never, ctx({
      stageKey: 'PROCUREMENT_DEMAND',
      project: { ...PROJECT, demandProcurementTitle: '绿植采购', hasProcurementDemand: true },
      attachments: [
        { fileName: 'b.pdf', createdAt: new Date('2026-11-20T05:00:00Z'), uploadedBy: { displayName: '经办乙' } },
        { fileName: 'a.pdf', createdAt: new Date('2026-11-19T05:00:00Z'), uploadedBy: null },
      ],
    }));
    const tl = data.timeline.join('\n');
    expect(tl.indexOf('a.pdf')).toBeLessThan(tl.indexOf('b.pdf')); // 时间正序
    expect(tl).toContain('上传材料「a.pdf」');
    expect(tl).toContain('上传材料「b.pdf」（经办乙）');
  });

  it('formatExpertSnapshotRoster：pipe 快照行转可读名册（空段过滤）', () => {
    expect(formatExpertSnapshotRoster('张三|地质部|岩土|高工|组长\n\n李四|设计院|结构|工程师|正选')).toBe(
      '张三（地质部/岩土/高工/组长）、李四（设计院/结构/工程师/正选）',
    );
  });

  it('STAGE_REQUIRED_MATERIALS 与前端镜像：十个阶段键全覆盖', () => {
    expect(Object.keys(STAGE_REQUIRED_MATERIALS).sort()).toEqual([
      'AWARD_DECISION', 'BID_EVALUATION', 'CONTRACT', 'DIRECT_PURCHASE_FILING', 'EXPERT_SELECTION',
      'INITIATION', 'PROCUREMENT_DEMAND', 'PUBLIC_ANNOUNCEMENT', 'SUPPLIER_INVITATION', 'TENDER_DOCUMENT',
    ]);
    for (const v of Object.values(STAGE_REQUIRED_MATERIALS)) expect(v.length).toBeGreaterThan(0);
  });
});
