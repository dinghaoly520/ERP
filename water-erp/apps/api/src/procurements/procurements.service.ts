import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TimelineService, type TimelineNode } from '../project-management/timeline.service';
import { ResultStatus, SourceType } from '@prisma/client';
import { DOC_SALE_MIN_DAYS } from '@water-erp/shared';
import { assertBidNoticeTiming } from '../bid/bid-timing-rules';
import { CreateProcurementRoundDto } from './dto/create-procurement-round.dto';
import { UpdateProcurementRoundDto } from './dto/update-procurement-round.dto';
import { QueryProcurementsDto } from './dto/query-procurements.dto';
import type { AuthenticatedUser } from '../auth/auth.types';
import { createHash } from 'node:crypto';
import type { CompanyWhere } from '../company/company-scope';
import { applyRowOverrides } from '../sasac/sasac-completeness.util';
import { isSealedFieldSm, openPii } from '../common/crypto/sm-field-crypto';

/** 台账「异常」四态（hero/汇总条/异常筛选三处共用口径；2026-11-03 提升为模块级导出） */
export const ABNORMAL_RESULT_STATES = [
  ResultStatus.FAILED_REVIEW,
  ResultStatus.FILE_REVISION_REQUIRED,
  ResultStatus.INVALID_RESPONSE,
  ResultStatus.CANCELLED,
] as const;

@Injectable()
export class ProcurementsService {
  private readonly logger = new Logger(ProcurementsService.name);

  /** ERP Supplier 模型需要 user/enterpriseType 等必填字段 */
  private async makeSupplier(name: string) {
    const nn = this.normalizeName(name);
    const uid = createHash('sha256').update(`supplier_${nn}`).digest('hex').slice(0, 24);
    const [row] = await this.prisma.$queryRaw<Array<{ supplier_no: string }>>`
      SELECT 'SUP-' || lpad(nextval('supplier_no_seq')::text, 6, '0') AS supplier_no
    `;
    return {
      name,
      normalizedName: nn,
      supplierNo: row.supplier_no,
      enterpriseType: '有限责任公司',
      legalPerson: name,
      registeredAddress: '（待补充）',
      businessScope: '（待补充）',
      user: {
        create: {
          username: `supplier_auto_${uid}`,
          displayName: name,
          role: 'supplier',
        },
      },
    };
  }

  private readonly timeline: TimelineService;

  constructor(private readonly prisma: PrismaService) {
    this.timeline = new TimelineService(prisma);
  }

  /** PMI 采购日期（时间轴口径，2026-11-03 起时间轴按轮分组）：公告发布节点优先，无公告流程取
   *  供应商邀请节点；多轮项目取当前轮节点，当前轮未登记回退最近有值轮；均无则 null。 */
  private async procurementDateOfPmi(pmiId: string): Promise<string | null> {
    const tl = await this.timeline.getTimeline(pmiId).catch(() => null);
    if (!tl) return null;
    const pick = (nodes: TimelineNode[]) => nodes.find((n) => n.key === 'bidNoticePublish' || n.key === 'supplierInvitation');
    const desc = [...tl.rounds].sort((a, b) => b.round - a.round);
    const node = pick(desc.find((r) => r.round === tl.currentRound)?.nodes ?? [])
      ?? desc.map((r) => pick(r.nodes)).find((n) => !!n?.time);
    return node?.time ? node.time.slice(0, 10) : null;
  }

  /**
   * 国资监管九大领域业务数据指标库（采购领域）提取，2026-09-16。
   * 指标口径：采购项目基础信息 17 项 + 采购项目过程信息 1 项；采购供应商 7 项。
   * 系统无对应字段的指标留空（前端可人工补录）；采购组织结构树 4 项待确认写入逻辑。
   */
  async sasacExtract(companyWhere?: CompanyWhere) {
    const roundWhere: Record<string, unknown> = {};
    if (companyWhere?.companyId !== undefined) roundWhere.companyId = companyWhere.companyId;

    const rounds = await this.prisma.procurementRound.findMany({
      where: roundWhere,
      include: { project: true, awardedSupplier: true, createdBy: { select: { username: true, displayName: true, company: true, phone: true } } },
      orderBy: [{ procurementDate: 'asc' }, { createdAt: 'asc' }],
    });
    const STAGE: Record<string, string> = {
      PENDING: '评审中',
      AWARDED: '已成交',
      FAILED_REVIEW: '未成交（审查未通过）',
      FILE_REVISION_REQUIRED: '未成交（文件需修正）',
      INVALID_RESPONSE: '未成交（无效响应）',
      CANCELLED: '已取消',
    };
    const d = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : '');
    const n = (x: unknown) => (x === null || x === undefined ? null : Number(x));

    // 采购单位代码：集团全级次企业名单（62 家，名称→18 位统一社会信用代码）——提取自企业层级结构梳理表
    // 组织结构树根节点（集团本部）名单内官方拼写
    const SASAC_GROUP_UNIT_NAME = '四川省水利发展集团有限公司';
    const UNIT_CODES: Record<string, string> = {
      "四川省水利发展集团有限公司": "91510000MA68PD9A66",
      "四川水发勘测设计研究有限公司": "91510000MA6A4U7C3T",
      "四川省电力设计院有限公司": "91510000MA6BM3JH6G",
      "四川省电力设计院工程有限公司": "91510000201820830T",
      "四川省兴科电力建设工程监理有限公司": "915100007118827248",
      "四川大桥水电咨询监理有限责任公司": "915100007446793279",
      "四川兴水岩土工程有限责任公司": "91510000711892404W",
      "四川水发建设有限公司": "915100002068004920",
      "四川川江检测技术有限公司": "91512002786677370L",
      "四川水土建设开发有限责任公司": "91510000064473130D",
      "会理市蜀水水资源开发有限责任公司": "91513425MAENCW8C5D",
      "四川水发投资有限公司": "915100007118844989",
      "四川省水网信息科技有限责任公司": "91510100MA7EPKNE44",
      "四川水发兴川置业管理有限公司": "91510100MAE326NC7R",
      "成都市中栋置业有限公司": "91510115672153843Y",
      "都江堰圣源水业有限责任公司": "91510181202771380L",
      "四川省人民渠水利发电有限公司": "91510182686327349U",
      "都江堰市新源旅游开发有限责任公司": "91510181564476995E",
      "井研县兴业供水有限责任公司": "91511124684197448F",
      "四川省紫坪铺开发有限责任公司": "91510100720365227F",
      "四川汉南供水有限公司": "91510681756646530T",
      "成都金堰水业有限责任公司": "915101216909049701",
      "成都青白江水业股份有限公司": "91510100621883002B",
      "成都兴蓉沱源自来水有限责任公司": "9151012145080652XU",
      "成都双流西南航空港供水工程有限公司": "91510122755951322H",
      "成都航都自来水有限公司": "915101220928343783",
      "广安都江堰协兴自来水有限责任公司": "91511600759722818D",
      "德阳华源水务投资有限公司": "91510600592781778Y",
      "都江堰市都江圣源旅游有限公司": "91510181734794479M",
      "四川水网大岷管业有限公司": "91510184MAC91G5K17",
      "四川蜀水矿业有限公司": "91510106MACKRUE3XL",
      "雅安市蜀水建材有限公司": "91511825MAD4FC21X5",
      "雅安貊貊水资源开发有限公司": "91511822MAE07W913J",
      "中铁高新智能装备有限公司": "91510132MACW5PHD83",
      "四川水发能源开发有限公司": "91510100MACDUTK786",
      "四川华青水电开发有限公司": "9151000020182185XX",
      "西昌同心电力有限责任公司": "91513401MA62H6615G",
      "九龙县叁鑫水电开发有限公司": "915133246757807114",
      "昭觉县竹核水电开发有限责任公司": "91513431660293363H",
      "四川水利电力产业集团有限责任公司": "91510000201887744K",
      "四川昭觉水电产业有限责任公司": "91513431744690227Q",
      "万源市新红能源有限责任公司": "91511781MA64HLF66Q",
      "天全县双河水电有限责任公司": "915118257729766954",
      "沐川飞亚水电开发有限责任公司": "91511129680425829R",
      "南江县团结电力有限责任公司": "915119222105506843",
      "四川能投电力道孚有限责任公司": "915133267699575307",
      "四川省水电投资经营集团永安电力股份有限公司": "915100002055156815",
      "九龙县森源水电产业开发有限责任公司": "915133246841851566",
      "石棉县汇源电力有限责任公司": "91511824740011530X",
      "四川省亭子口灌区建设开发有限公司": "91511300MA69EX2Y36",
      "四川省向家坝灌区建设开发有限责任公司": "915115000788923877",
      "四川省引大济岷水资源开发有限公司": "91510100MABXDL2H78",
      "四川省坝导水利科技有限公司": "915100002018656176",
      "四川省东风建设工程有限公司": "91510000202249285L",
      "四川省人民渠建设有限责任公司": "9151070020541846XM",
      "四川省都江堰勘测设计院有限责任公司": "91510181740313248X",
      "四川兴蜀水利电力教育投资经营有限责任公司": "91510181660494763D",
      "四川水职院建设工程设计有限责任公司": "915101817160451081",
      "四川都成泽源工程勘察设计有限责任公司": "91510100690931506R",
      "四川水职院水力发电有限责任公司": "91510181202763700R",
      "四川锦蜀苑教育服务管理有限责任公司": "91510181562018624C",
      "都江堰市兴蜀承禹金属结构制造有限公司": "91510181MA61UKRB93",
    };
    const unitCodeOf = (name?: string | null): string => (name ? UNIT_CODES[name.trim()] ?? '' : '');

    // 已成交轮次的过程步骤：经 PMI 归档链（archivedProcurementRoundId）取阶段模板，全步骤带编号
    const stageSel = { stageName: true, stageOrder: true, completedAt: true, stageCode: true } as const;
    const stepsOf = (stages: Array<{ stageName: string; stageOrder: number; completedAt: Date | null; stageCode: string | null }>) =>
      stages.length > 0
        ? stages
            .map((s) => `${s.stageOrder}.${s.stageName}${s.stageCode ? `[${s.stageCode}]` : ''}${s.completedAt ? '' : '…'}`)
            .join(' ')
        : '';
    const stepsRaw = (stages: Array<{ stageName: string; stageOrder: number; completedAt: Date | null; stageCode: string | null }>) =>
      stages.map((s) => ({ order: s.stageOrder, name: s.stageName, code: s.stageCode ?? null, completed: s.completedAt !== null }));
    const pmiByRound = new Map(
      (
        await this.prisma.projectManagementItem.findMany({
          where: { archivedProcurementRoundId: { in: rounds.map((r) => r.id) } },
          include: { stages: { orderBy: { stageOrder: 'asc' }, select: stageSel } },
        })
      ).map((m) => [m.archivedProcurementRoundId as string, m]),
    );

    // 中标供应商代码解析索引：名称精确匹配优先，回退双向包含（库里全称 vs 记录简称）
    const supplierDir = await this.prisma.supplier.findMany({ select: { name: true, creditCode: true } });
    const exactCode = new Map(supplierDir.map((s) => [s.name.trim(), s.creditCode]));
    const codeByName = (nameRaw?: string | null): string => {
      const name = (nameRaw ?? '').trim();
      if (!name) return '';
      if (exactCode.has(name)) return exactCode.get(name)!;
      const hit = supplierDir.find((s) => s.name.includes(name) || name.includes(s.name));
      return hit?.creditCode ?? '';
    };

    const pmiStage: Record<string, string> = {
      PROCUREMENT_DEMAND: '采购需求',
      INITIATION: '采购立项',
      TENDER_DOCUMENT: '采购文件',
      SUPPLIER_INVITATION: '供应商邀请',
      PUBLIC_ANNOUNCEMENT: '采购公告公示',
      EXPERT_SELECTION: '专家抽取',
      BID_EVALUATION: '开标评标',
      AWARD_DECISION: '定标',
      CONTRACT: '合同',
    };
    const pmiWhere: Record<string, unknown> = { status: 'ACTIVE', archivedAt: null };
    if (companyWhere?.companyId !== undefined) pmiWhere.companyId = companyWhere.companyId;
    const pmiItems = await this.prisma.projectManagementItem.findMany({
      where: pmiWhere,
      include: {
        createdBy: { select: { username: true, displayName: true, company: true, phone: true } },
        stages: { orderBy: { stageOrder: 'asc' }, select: stageSel },
      },
      orderBy: { createdAt: 'asc' },
    });

    // 采购人联系电话（2026-12-04 用户裁定 B 口径）：跟随「采购联系人」同一人——联系人=创建人时取其账号手机号；
    // 无创建人（联系人=关联 PMI 需求提出人姓名）按姓名回查账号手机号（重名取先有号码的）。
    // User.phone 为国密密文：存量明文直通、解封失败留空告警不阻断提取（autoPublish 每日 02:00 无人值守）。
    const openUserPhone = (stored: string | null | undefined): string => {
      if (!stored) return '';
      if (!isSealedFieldSm(stored)) return stored;
      try {
        return openPii(stored) ?? '';
      } catch (e) {
        this.logger.warn(`采购联系人手机号解封失败（检查 FIELD_ENC_SECRET / FIELD_ENC_SECRET_OLD）: ${(e as Error).message}`);
        return '';
      }
    };
    const requesterNames = [...new Set([
      ...rounds.filter((r) => !r.createdBy).map((r) => (pmiByRound.get(r.id)?.requesterName ?? '').trim()),
      ...pmiItems.filter((m) => !m.createdBy).map((m) => (m.requesterName ?? '').trim()),
    ].filter(Boolean))];
    const requesterPhones = new Map<string, string>();
    if (requesterNames.length) {
      const us = await this.prisma.user.findMany({
        where: { displayName: { in: requesterNames } },
        select: { displayName: true, phone: true },
      });
      for (const u of us) {
        const key = u.displayName.trim();
        if (!requesterPhones.has(key) || !requesterPhones.get(key)) requesterPhones.set(key, openUserPhone(u.phone));
      }
    }
    const contactPhoneOf = (createdBy: { phone: string | null } | null, requesterName?: string | null): string =>
      createdBy ? openUserPhone(createdBy.phone) : requesterPhones.get((requesterName ?? '').trim()) ?? '';
    // 合规检查四项自动推算（2026-12-04）：发售期/公示期按系统公告事实 + 法定时限真算——
    // 发售期 ≥5 日（招标投标法实施条例第16条，复用公告发布闸同款 B-009 规则引擎）；
    // 公示期 ≥3 日（实施条例第54条；两段式公示载体=成交公告，2026-11-20 裁定）。
    // 弹窗手改过的格子仍由 applyRowOverrides 覆盖推算值。
    const complianceByCode = await this.deriveComplianceChecks(
      [...pmiByRound.values(), ...pmiItems].map((m) => ({ id: m.id, projectCode: m.projectCode })),
    );
    const complianceOfRound = (roundId: string) => {
      const code = pmiByRound.get(roundId)?.projectCode;
      return code ? complianceByCode.get(code) : undefined;
    };

    const roundProjects = rounds.map((r) => ({
      id: r.id,
      name: r.project.name, // 采购项目名称
      purchaserName: r.createdBy?.company ?? r.companyName ?? '', // 采购单位名称 = 创建人所属单位
      purchaserCode: unitCodeOf(r.createdBy?.company ?? r.companyName), // 统一身份代码（企业名单）
      // 采购联系人 = 项目创建人；存量轮次无创建人关联 → 回退关联 PMI 的需求提出人（与进行中口径一致，2026-12-04）
      contact: r.createdBy?.displayName ?? r.createdBy?.username ?? pmiByRound.get(r.id)?.requesterName ?? '',
      // 采购人联系电话 = 联系人同一人的账号手机号（B 口径，见上 openUserPhone 注）
      contactPhone: contactPhoneOf(r.createdBy, pmiByRound.get(r.id)?.requesterName),
      category: r.project.businessCategory ?? '', // 采购类别
      method: r.procurementMethod ?? '', // 采购方式
      publishForm: ['邀请招标', '直接采购'].includes(r.procurementMethod) ? '供应商邀请' : '公告公示', // 发布形式：谈判采购=邀请，其余=公告
      budgetAmount: n(r.budgetAmount), // 采购预算金额（元）
      awardAmount: n(r.awardAmount), // 采购中标（成交）金额（元）
      procurementDate: d(r.procurementDate), // 采购日期（采购公告日期）
      // R6-6③：中标日期优先 PMI 真实归档时点——updatedAt 会被事后编辑/回收站翻转 bump，
      // 上报的"中标日期"漂移成操作日（审计 A2）；无 PMI 关联回退 updatedAt（无更优来源）
      awardDate: r.resultStatus === 'AWARDED'
        ? (d(pmiByRound.get(r.id)?.archivedAt) || d(r.updatedAt)) : '',
      // 是否集中采购：PMI 组织形式真实推导；无 PMI 关联的存量轮次默认「否」（2026-12-04 用户裁定）
      centralized: (pmiByRound.get(r.id)?.procurementOrganizationForm ?? '').includes('集中') ? '是' : '否',
      // 合规检查四项（2026-12-04 起发售期/公示期按公告事实推算，见 deriveComplianceChecks；无事实时按
      // 用户默认口径落 满足/满足/无/无——2026-12-04 裁定，取代此前「留空待补录」空态）
      ...(complianceOfRound(r.id) ?? { salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无' }),
      wonSupplierName: r.awardedSupplierName ?? r.awardedSupplier?.name ?? '', // 中标供应商名称
      // 中标供应商代码：ID 关联优先，名称回查供应商库——历史数据关联行信用代码可为空串，
      // `??` 会被空串短路不再回查（2026-12-04 核查修复：空串视为无值继续按名称找）
      wonSupplierCode: r.awardedSupplier?.creditCode || codeByName(r.awardedSupplierName),
      archived: r.resultStatus === 'AWARDED', // 分组依据（已归档/进行中）
      steps: stepsRaw(pmiByRound.get(r.id)?.stages ?? []), // 结构化步骤（前端逐个着色）
      stage: stepsOf(pmiByRound.get(r.id)?.stages ?? []) || STAGE[r.resultStatus] || '已成交', // 过程信息：全步骤带编号
    }));

    // 进行中项目：项目管理（PMI）未归档项——台账只落已完成轮次，进行中的在 PMI
    const ongoingProjects = await Promise.all(pmiItems.map(async (m) => ({
      id: `pmi-${m.id}`,
      name: m.title, // 采购项目名称
      purchaserName: m.createdBy?.company ?? m.companyName ?? '', // 采购单位名称 = 创建人所属单位
      purchaserCode: unitCodeOf(m.createdBy?.company ?? m.companyName), // 统一身份代码（企业名单）
      contact: m.createdBy?.displayName ?? m.createdBy?.username ?? m.requesterName ?? '', // 采购联系人 = 创建人
      contactPhone: contactPhoneOf(m.createdBy, m.requesterName), // 采购人联系电话 = 联系人同一人的账号手机号（B 口径）
      category: m.procurementCategory ?? '', // 采购类别
      method: m.procurementMethod ?? '', // 采购方式
      publishForm: ['邀请招标', '直接采购'].includes(m.procurementMethod) ? '供应商邀请' : '公告公示', // 发布形式：谈判采购=邀请，其余=公告
      budgetAmount: m.budgetAmount === null ? null : Number(m.budgetAmount),
      awardAmount: m.contractAmount === null || m.contractAmount === undefined ? null : Number(m.contractAmount),
      // 采购日期 = 时间轴第三节点：有公告流程→「采购公告发布」；谈判/直接采购→「供应商邀请」
      procurementDate: (await this.procurementDateOfPmi(m.id)) ?? d(m.initiationDate),
      awardDate: '', // 进行中：无中标日期
      centralized: (m.procurementOrganizationForm ?? '').includes('集中') ? '是' : '否', // 组织形式→是否集中采购
      ...(m.projectCode && complianceByCode.get(m.projectCode)
        ? complianceByCode.get(m.projectCode)!
        : { salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无' }),
      wonSupplierName: m.awardedSupplier ?? '',
      wonSupplierCode: codeByName(m.awardedSupplier), // 中标供应商代码：名称回查供应商库
      archived: false,
      steps: stepsRaw(m.stages), // 结构化步骤（前端逐个着色）
      // 过程信息：全步骤带编号 + 阶段编码；未完成步骤加「…」标记
      stage: stepsOf(m.stages) || pmiStage[m.currentStage] || m.currentStage || '进行中',
    })));
    const projects = [...roundProjects, ...ongoingProjects];

    // 补录值合并（2026-12-01 用户裁定「改写的值必须保存」）：提取弹窗里手改过的格子按行覆盖系统值，
    // 手动发布与归档/定时自动发布同源——见 sasac/sasac-completeness.util.ts applyRowOverrides
    const overrides = await this.prisma.sasacRowOverride.findMany({ select: { table: true, rowKey: true, values: true } });
    applyRowOverrides('projects', projects, overrides.filter((o) => o.table === 'projects'));

    const suppliers = await this.prisma.supplier.findMany({
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, name: true, creditCode: true, businessScope: true,
        registeredCapital: true, industry: true, isTemporary: true, status: true,
        establishedDate: true, companyProfile: true,
      },
    });
    const supplierRows = suppliers.map((s) => ({
      id: s.id,
      name: s.name, // 供应商名
      creditCode: s.creditCode, // 供应商统一信用代码
      mainBusiness: s.businessScope ?? '', // 主营业务
      // 成立日期 = 供应商档案「企业注册成立日期」（注册向导必填、'YYYY-MM-DD' 按 UTC 零点入库，
      // 与审批快照同款切片；2026-12-04 用户裁定关联到监管对接表格）。存量无值的仍留空待补录。
      foundingDate: d(s.establishedDate),
      industry: s.industry ?? '', // 所属行业
      // 企业简介 = 供应商档案 companyProfile（2026-12-04 与成立日期同批：注册必填后新数据自动带上；存量空值仍待补录）
      profile: (s.companyProfile ?? '').slice(0, 255), // 指标库上限 255 字符，超长截断（注册上限 1000 字）
      // 注册资金（万元，数值型 N16,4）：库存为杂文本（如「5,000万元人民币」），解析出纯数字
      registeredCapital: (() => {
        const m = (s.registeredCapital ?? '').replace(/,/g, '').match(/\d+(\.\d+)?/);
        return m ? Number(m[0]) : null;
      })(),
      isTemporary: s.isTemporary,
    }));
    applyRowOverrides('suppliers', supplierRows, overrides.filter((o) => o.table === 'suppliers'));

    return {
      projects,
      suppliers: supplierRows,
      // 采购组织结构树（4 项指标）：集团全级次名单内置两级平铺（2026-12-17 用户裁定「内置以便
      // 任何公司都能准确填入其信息」）——根=集团本部，全部单位直挂集团；单位ID/上级ID/集团ID
      // 均用 18 位统一社会信用代码。name 仅供门户展示，发布侧 sanitizeRow 白名单会剥掉。
      orgTree: {
        fields: ['单位统一社会信用代码', '采购单位ID', '上级单位ID', '所属集团ID'],
        items: Object.entries(UNIT_CODES).map(([name, code]) => ({
          name,
          creditCode: code,
          purchaserId: code,
          parentId: name === SASAC_GROUP_UNIT_NAME ? '' : UNIT_CODES[SASAC_GROUP_UNIT_NAME]!,
          groupId: UNIT_CODES[SASAC_GROUP_UNIT_NAME]!,
        })),
      },
    };
  }

  /** 合规检查四项推算（2026-12-04）：按 PMI 项目编号取已发布公告与投标项目事实，发售期/公示期对照法定时限判定。
   *  - 发售期：招标公告发布（售标开始）→ 发售截止 ≥5 日（招标投标法实施条例第16条）。截止取值与公告
   *    发布闸 assertBidNoticeTimingGuard 同链：BidProject.downloadDeadline → 公告 metadata.downloadDeadline
   *    → BidProject.deadline → metadata.deadline；多标段取最短档（任一标段不足即判「否」，不取最长粉饰）。
   *  - 公示期：成交公告公示起（metadata.announcementStart，缺省发布时间）→ publicityEnd ≥3 日
   *    （实施条例第54条；两段式公示载体=成交公告，2026-11-20 裁定）。
   *  事实不全 → 按用户默认口径落值：满足/满足/无/无（2026-12-04 用户裁定，推翻此前「留空待补录」）；
   *  判「否」的详情注明天数与起止日期。 */
  private async deriveComplianceChecks(pmis: Array<{ id: string; projectCode: string | null }>): Promise<Map<string, {
    salePeriodOk: string; salePeriodNote: string; publicityPeriodOk: string; publicityPeriodNote: string;
  }>> {
    // 默认值口径（2026-12-04 用户裁定）：无事实时不空着——是否满足默认「是」、详情默认「无」
    const blank = { salePeriodOk: '是', salePeriodNote: '无', publicityPeriodOk: '是', publicityPeriodNote: '无' };
    const out = new Map<string, typeof blank>();
    const withCode = pmis.filter((m): m is { id: string; projectCode: string } => !!m.projectCode);
    if (withCode.length === 0) return out;
    const codes = [...new Set(withCode.map((m) => m.projectCode))];

    const anns = await this.prisma.announcement.findMany({
      where: { relatedProjectCode: { in: codes }, status: 'PUBLISHED', type: { in: ['BID_NOTICE', 'WIN_NOTICE'] } },
      select: { relatedProjectCode: true, type: true, publishDate: true, publicityEnd: true, metadata: true },
    });
    const bidProjects = await this.prisma.bidProject.findMany({
      where: { projectManagementItemId: { in: withCode.map((m) => m.id) } },
      select: { projectManagementItemId: true, downloadDeadline: true, deadline: true },
    });
    const bpByPmi = new Map<string, typeof bidProjects>();
    for (const bp of bidProjects) {
      const k = bp.projectManagementItemId ?? '';
      if (k) bpByPmi.set(k, [...(bpByPmi.get(k) ?? []), bp]);
    }

    const DAY_MS = 24 * 3_600_000;
    const daysBetween = (a: Date, b: Date) => Math.floor((b.getTime() - a.getTime()) / DAY_MS);
    const iso = (x: Date) => x.toISOString().slice(0, 10);
    const parseDay = (v: unknown): Date | null => {
      if (!v) return null;
      const m = String(v).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return null;
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return Number.isNaN(d.getTime()) ? null : d;
    };

    for (const { id: pmiId, projectCode: code } of withCode) {
      const list = anns.filter((a) => a.relatedProjectCode === code);
      // 发售期：售标开始取最早发布的招标公告；截止按发布闸同链取值，多标段取最短档
      const notices = list.filter((a) => a.type === 'BID_NOTICE' && a.publishDate).sort((x, y) => x.publishDate!.getTime() - y.publishDate!.getTime());
      const saleStart = notices[0]?.publishDate ?? null;
      const metaOf = (k: string) => notices.flatMap((n) => {
        const meta = n.metadata as Record<string, unknown> | null;
        return meta?.[k] != null ? [String(meta[k])] : [];
      });
      // 截止早于售标开始 = 跨轮旧截止/脏数据（真库实录曾算出「发售期 -191 日」）——剔除，不判负天数
      const saleEndCandidates = [
        ...(bpByPmi.get(pmiId) ?? []).map((bp) => bp.downloadDeadline ?? bp.deadline),
        ...metaOf('downloadDeadline').map(parseDay),
        ...metaOf('deadline').map(parseDay),
      ].filter((d): d is Date => !!d && !!saleStart && d.getTime() > saleStart.getTime());
      let salePeriodOk = '', salePeriodNote = '';
      if (saleStart && saleEndCandidates.length > 0) {
        // 最短档：任一标段/任一截止口径不足即「否」
        const worst = saleEndCandidates.reduce((a, b) => (b.getTime() < a.getTime() ? b : a));
        const r = assertBidNoticeTiming({ saleStart, saleEnd: worst, openTime: undefined, legalMandatory: false });
        const violated = r.rule === 'B-009' && (r.violated || r.deviated);
        salePeriodOk = violated ? '否' : '是';
        salePeriodNote = violated
          ? `发售期 ${daysBetween(saleStart, worst)} 日（自 ${iso(saleStart)} 至 ${iso(worst)}），少于 ${DOC_SALE_MIN_DAYS} 日` : '无';
      }

      // 公示期：取最新发布的成交公告；起 = metadata.announcementStart（缺省发布时间），止 = publicityEnd
      const wins = list.filter((a) => a.type === 'WIN_NOTICE' && a.publishDate).sort((x, y) => y.publishDate!.getTime() - x.publishDate!.getTime());
      const win = wins[0];
      let publicityPeriodOk = '', publicityPeriodNote = '';
      if (win?.publicityEnd) {
        const start = parseDay((win.metadata as Record<string, unknown> | null)?.announcementStart) ?? win.publishDate!;
        const days = daysBetween(start, win.publicityEnd);
        publicityPeriodOk = days >= 3 ? '是' : '否';
        publicityPeriodNote = days >= 3 ? '无' : `公示期 ${days} 日（自 ${iso(start)} 至 ${iso(win.publicityEnd)}），少于 3 日`;
      }
      // 默认口径收口：任一项无事实（推算未触达）→ 满足/满足/无/无（2026-12-04 用户裁定）；
      // 有事实时推算值优先——判「否」的详情保留实际天数与起止，不为「无」
      if (!out.has(code)) out.set(code, {
        salePeriodOk: salePeriodOk || blank.salePeriodOk,
        salePeriodNote: salePeriodNote || blank.salePeriodNote,
        publicityPeriodOk: publicityPeriodOk || blank.publicityPeriodOk,
        publicityPeriodNote: publicityPeriodNote || blank.publicityPeriodNote,
      });
    }
    return out;
  }

  /** 按公司名查找供应商，不存在则创建（normalizedName 已非唯一，不能用 upsert where normalizedName） */
  private async findOrCreateSupplierByName(name: string) {
    const normalizedName = this.normalizeName(name);
    const existing = await this.prisma.supplier.findFirst({ where: { normalizedName }, select: { id: true } });
    if (existing) return existing;
    return this.prisma.supplier.create({ data: await this.makeSupplier(name) });
  }

  private checkOwnership(
    round: { companyId?: string | null },
    user: AuthenticatedUser,
    companyFilter: CompanyWhere,
  ) {
    // 公司隔离：admin 视野（filter 为空对象）放行；其余仅限本公司数据
    if (companyFilter.companyId && round.companyId !== companyFilter.companyId) {
      throw new ForbiddenException({ error: '该采购记录不属于本公司，无权访问', code: 'COMPANY_SCOPE_FORBIDDEN' });
    }
  }

  /** 台账列表 where 构建（findAll 与 company-counts 共用，保证 chip 计数与列表同口径） */
  private buildListWhere(
    query: Partial<QueryProcurementsDto>,
    companyFilter: CompanyWhere = {},
  ) {
    const { startDate, endDate, procurementMethod, departmentId, resultStatus, searchKeyword, recycleStatus } = query;
    const where: any = {};

    if (recycleStatus === 'RECYCLED') {
      where.isRecycled = true;
    } else if (recycleStatus !== 'ALL') {
      where.isRecycled = false;
    }

    if (startDate || endDate) {
      where.procurementDate = {};
      if (startDate) where.procurementDate.gte = new Date(startDate);
      if (endDate) where.procurementDate.lte = new Date(endDate);
    }

    // 多选并行（2026-11-19 用户裁定）：方式/部门/经办人收逗号列表，单值等价旧行为
    const csv = (v?: string) =>
      v
        ? v.split(',').map((x) => x.trim()).filter(Boolean)
        : [];
    const methods = csv(procurementMethod);
    if (methods.length === 1) where.procurementMethod = methods[0];
    else if (methods.length > 1) where.procurementMethod = { in: methods };

    const departments = csv(departmentId);
    if (departments.length === 1) where.departmentId = departments[0];
    else if (departments.length > 1) where.departmentId = { in: departments };

    const handlers = csv(query.createdById);
    if (handlers.length === 1) where.createdById = handlers[0];
    else if (handlers.length > 1) where.createdById = { in: handlers };

    if (resultStatus) {
      where.resultStatus = resultStatus;
    }

    // 台账类型快捷筛选
    if (query.category === 'archived') {
      where.sourceType = SourceType.PROJECT_MANAGEMENT;
      where.resultStatus = ResultStatus.AWARDED;
    } else if (query.category === 'terminated') {
      where.resultStatus = ResultStatus.CANCELLED;
      where.terminationReason = { not: null };
    }

    // 异常筛选（:3011 两步铁律，2026-11-03）：头条数字「异常 N」一键收敛到异常四态明细；
    // 置于 resultStatus/category 之后——显式异常筛选优先于单一状态与快捷筛选
    if (query.abnormalOnly) {
      where.resultStatus = { in: [...ABNORMAL_RESULT_STATES] };
    }

    // 公司隔离：按公司划归取代原个人/全局分野——非 admin 只见本公司
    Object.assign(where, companyFilter);

    // 多类型搜索（2026-11-19 用户裁定）：项目名称/编号/采购单位/部门名/供应商/经办人
    if (searchKeyword) {
      where.OR = [
        { project: { name: { contains: searchKeyword, mode: 'insensitive' } } },
        { project: { projectCode: { contains: searchKeyword, mode: 'insensitive' } } },
        { createdBy: { company: { contains: searchKeyword, mode: 'insensitive' } } },
        { createdBy: { displayName: { contains: searchKeyword, mode: 'insensitive' } } },
        { department: { name: { contains: searchKeyword, mode: 'insensitive' } } },
        {
          awardedSupplier: {
            name: { contains: searchKeyword, mode: 'insensitive' },
          },
        },
        { supplierText: { contains: searchKeyword, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  /**
   * 按采购单位（创建人所属公司）的全量分组计数：
   * 与 findAll 同一 where（免分页），供台账「按采购单位规整」chip 显示全量口径——
   * 分页视图下前端从当前页数据统计会失真，此处一次扫描补齐。
   */
  async companyCounts(query: Partial<QueryProcurementsDto>, companyFilter: CompanyWhere = {}) {
    const rounds = await this.prisma.procurementRound.findMany({
      where: this.buildListWhere(query, companyFilter),
      select: { companyName: true, createdBy: { select: { company: true } } },
    });
    const map = new Map<string, number>();
    for (const r of rounds) {
      const name = (r.createdBy?.company ?? r.companyName ?? '').trim() || '未归属';
      map.set(name, (map.get(name) ?? 0) + 1);
    }
    const NO_COMPANY = '未归属';
    return [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) =>
        a.name === NO_COMPANY ? 1 : b.name === NO_COMPANY ? -1 : b.count - a.count || a.name.localeCompare(b.name, 'zh'),
      );
  }

  async findAll(
    query: QueryProcurementsDto,
    user: AuthenticatedUser,
    companyFilter: CompanyWhere = {},
  ) {
    const {
      page,
      pageSize,
      startDate,
      endDate,
      procurementMethod,
      departmentId,
      resultStatus,
      searchKeyword,
      sortBy,
      sortOrder,
      recycleStatus,
    } = query;

    const where = this.buildListWhere(query, companyFilter);

    // 排序白名单（2026-09-28 审计 P1）：sortBy 原样透传进 orderBy，非法列名（如前端
    // 「金额」选项的 'amount'——ProcurementRound 无该字段）会让 Prisma 抛校验错误 500，
    // 整个列表加载失败。白名单收敛到真实列；'amount' 为「金额」别名 → 成交额。
    const SORT_FIELD_ALIASES: Record<string, string> = {
      procurementDate: 'procurementDate',
      budgetAmount: 'budgetAmount',
      controlAmount: 'controlAmount',
      awardAmount: 'awardAmount',
      createdAt: 'createdAt',
      updatedAt: 'updatedAt',
      roundNo: 'roundNo',
      amount: 'awardAmount',
    };
    const orderBy: any = {};
    orderBy[SORT_FIELD_ALIASES[sortBy ?? ''] ?? 'procurementDate'] = sortOrder === 'asc' ? 'asc' : 'desc';

    // 异常全量计数（2026-09-28 审计 P2）：hero「异常 N」此前只数当前页 12 条，与旁边
    // "共 total 条"（全量）并列口径打架。四态与前端 hero 定义一致，同一 where（含回收站视图）。
    // 状态筛选交集语义（2026-09-29 三审修订）：用户显式筛某状态时，异常数 = 该筛选 ∩ 异常四态
    // ——筛 AWARDED 则异常为 0（不可能既成交又异常），筛 FAILED_REVIEW 则只数该状态。
    const ABNORMAL_STATES = [...ABNORMAL_RESULT_STATES] as string[];
    const userStatus = typeof where.resultStatus === 'string' ? where.resultStatus : undefined;
    const abnormalStates = userStatus
      ? ABNORMAL_STATES.filter((s) => s === userStatus)
      : ABNORMAL_STATES;
    const abnormalWhere = {
      ...where,
      resultStatus: { in: abnormalStates },
    };

    const [total, abnormalTotal, data] = await Promise.all([
      this.prisma.procurementRound.count({ where }),
      this.prisma.procurementRound.count({ where: abnormalWhere }),
      this.prisma.procurementRound.findMany({
        where,
        orderBy,
        skip: (page! - 1) * pageSize!,
        take: pageSize!,
        include: {
          project: true,
          department: true,
          awardedSupplier: true,
          createdBy: true,
          participants: {
            include: { supplier: true },
            orderBy: { sequenceNo: 'asc' },
          },
        },
      }),
    ]);

    // For PROJECT_MANAGEMENT source type, find the original project management item
    const projectManagementRounds = data.filter(
      (round) => round.sourceType === SourceType.PROJECT_MANAGEMENT,
    );

    const pmInfoMap: Record<string, any> = {};
    if (projectManagementRounds.length > 0) {
      const roundIds = projectManagementRounds.map((r) => r.id);
      const pmItems = await this.prisma.projectManagementItem.findMany({
        where: {
          // 归档轮次走 archivedProcurementRoundId；终止轮次走 terminatedProcurementRoundId（2026-09-21：
          // 终止卡片此前无 projectManagementId → 无任何跳转入口，展开区恒「暂无项目简报」）
          OR: [
            { archivedProcurementRoundId: { in: roundIds } },
            { terminatedProcurementRoundId: { in: roundIds } },
          ],
        },
        select: {
          id: true,
          archivedProcurementRoundId: true,
          terminatedProcurementRoundId: true,
          initiationDate: true,
          requesterName: true, // 采购人（:3011 台账窗口卡字段，2026-11-19）
          evaluationMethod: true,
          biddingUnits: true,
          awardedSupplier: true,
          contractAmount: true,
          contractNumber: true,
          demandContractNumber: true,
          archivedAt: true,
          // 归档卷（DA/T 103-2024）：/archive 独立页并入台账卡片后由台账 DTO 带出
          retentionPeriod: true,
          archiveExportedAt: true,
          archiveRegistrationKey: true,
          createdById: true, // PMI 属主（archive assertItemScope 同口径），供前端门控「归档卷」入口
          procurementOrganizationForm: true,
        },
      });
      for (const item of pmItems) {
        if (item.archivedProcurementRoundId) {
          pmInfoMap[item.archivedProcurementRoundId] = item;
        }
        if (item.terminatedProcurementRoundId) {
          pmInfoMap[item.terminatedProcurementRoundId] ??= item;
        }
      }
    }

    return {
      data: data.map((round) =>
        this.formatRound(round, pmInfoMap[round.id]),
      ),
      abnormalTotal,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize!),
      },
    };
  }

  async findOne(id: string, user: AuthenticatedUser, companyFilter: CompanyWhere = {}) {
    const round = await this.prisma.procurementRound.findUnique({
      where: { id },
      include: {
        project: true,
        department: true,
        awardedSupplier: true,
        participants: {
          include: { supplier: true },
          orderBy: { sequenceNo: 'asc' },
        },
      },
    });

    if (!round) {
      throw new NotFoundException(`采购轮次不存在或已被删除`);
    }

    this.checkOwnership(round, user, companyFilter);

    return this.formatRound(round);
  }

  async create(
    dto: CreateProcurementRoundDto,
    userId?: string,
    companyStamp: { companyId?: string; companyName?: string } = {},
  ) {
    // Handle department
    let departmentId: string | null = null;
    if (dto.departmentId) {
      departmentId = dto.departmentId;
    } else if (dto.departmentName) {
      // name 唯一性改公司内（2026-11-02）——upsert by name 改 findFirst+create
      const found = await this.prisma.department.findFirst({ where: { name: dto.departmentName }, select: { id: true } });
      if (found) {
        departmentId = found.id;
      } else {
        const created = await this.prisma.department.create({ data: { name: dto.departmentName } });
        departmentId = created.id;
      }
    }

    // Handle project
    const projectCode =
      dto.projectCode || this.generateProjectCode(dto.projectName);
    const project = await this.prisma.project.upsert({
      where: { projectCode },
      update: {
        name: dto.projectName,
        requestingDepartmentId: departmentId,
      },
      create: {
        projectCode,
        name: dto.projectName,
        requestingDepartmentId: departmentId,
      },
    });

    // Handle awarded supplier
    let awardedSupplierId: string | null = null;
    if (dto.awardedSupplierId) {
      awardedSupplierId = dto.awardedSupplierId;
    } else if (dto.awardedSupplierName) {
      const supplier = await this.findOrCreateSupplierByName(dto.awardedSupplierName);
      awardedSupplierId = supplier.id;
    }

    // Get next round number for this project, with retry on concurrent race
    let round: any;
    for (let attempt = 0; attempt < 3; attempt++) {
      const roundNo = await this.getNextRoundNo(project.id);
      try {
        round = await this.prisma.procurementRound.create({
          data: {
            projectId: project.id,
            roundNo,
            procurementDate: dto.procurementDate
              ? new Date(dto.procurementDate)
              : null,
            procurementMethod: dto.procurementMethod,
            departmentId,
            budgetAmount: dto.budgetAmount,
            controlAmount: dto.controlAmount,
            awardedSupplierId,
            awardAmount: dto.awardAmount,
            resultStatus: dto.resultStatus || ResultStatus.PENDING,
            resultText: dto.resultText,
            sourceType: SourceType.MANUAL,
            createdById: userId,
            // 公司归属（写时快照）：隔离与统计的依据
            companyId: companyStamp.companyId ?? null,
            companyName: companyStamp.companyName ?? null,
          },
        });
        break;
      } catch (err: any) {
        if (err?.code === 'P2002' && attempt < 2) {
          this.logger.warn(
            `RoundNo race for project ${project.id}, retrying (attempt ${attempt + 1})`,
          );
          continue;
        }
        throw err;
      }
    }
    if (!round) {
      throw new ConflictException('创建采购轮次失败，请重试。');
    }

    // Handle participants
    const supplierIds = dto.supplierIds || [];
    const supplierNames = dto.supplierNames || [];

    for (let i = 0; i < supplierIds.length; i++) {
      await this.prisma.roundParticipant.create({
        data: {
          procurementRoundId: round.id,
          supplierId: supplierIds[i],
          sequenceNo: i + 1,
        },
      });
    }

    for (const [i, name] of supplierNames.entries()) {
      if (!supplierIds[i]) {
        const supplier = await this.findOrCreateSupplierByName(name);
        await this.prisma.roundParticipant.create({
          data: {
            procurementRoundId: round.id,
            supplierId: supplier.id,
            sequenceNo: supplierIds.length + i + 1,
          },
        });
      }
    }

    return this.findOne(round.id, { sub: userId!, username: '', role: 'admin' } as AuthenticatedUser);
  }

  async update(id: string, dto: UpdateProcurementRoundDto, user: AuthenticatedUser, companyFilter: CompanyWhere = {}) {
    const existing = await this.prisma.procurementRound.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`采购轮次不存在或已被删除`);
    }

    this.checkOwnership(existing, user, companyFilter);

    // Handle department update
    let departmentId: string | null = existing.departmentId;
    if (dto.departmentId) {
      departmentId = dto.departmentId;
    } else if (dto.departmentName) {
      const found = await this.prisma.department.findFirst({ where: { name: dto.departmentName }, select: { id: true } });
      departmentId = found
        ? found.id
        : (await this.prisma.department.create({ data: { name: dto.departmentName } })).id;
    }

    // Handle awarded supplier update
    let awardedSupplierId: string | null = existing.awardedSupplierId;
    if (dto.awardedSupplierId) {
      awardedSupplierId = dto.awardedSupplierId;
    } else if (dto.awardedSupplierName) {
      const supplier = await this.findOrCreateSupplierByName(dto.awardedSupplierName);
      awardedSupplierId = supplier.id;
    }

    const result = await this.prisma.procurementRound.updateMany({
      where: {
        id,
        updatedAt: existing.updatedAt,
      },
      data: {
        procurementDate: dto.procurementDate
          ? new Date(dto.procurementDate)
          : existing.procurementDate,
        procurementMethod: dto.procurementMethod || existing.procurementMethod,
        departmentId,
        budgetAmount: dto.budgetAmount ?? existing.budgetAmount,
        controlAmount: dto.controlAmount ?? existing.controlAmount,
        awardedSupplierId,
        awardAmount: dto.awardAmount ?? existing.awardAmount,
        resultStatus: dto.resultStatus || existing.resultStatus,
        resultText: dto.resultText || existing.resultText,
        updatedById: user.sub,
      },
    });

    if (result.count === 0) {
      throw new ConflictException('数据已被他人修改，请刷新后重试。');
    }

    return this.findOne(id, user);
  }

  async moveToRecycleBin(id: string, user: AuthenticatedUser, companyFilter: CompanyWhere = {}) {
    const existing = await this.prisma.procurementRound.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`采购轮次不存在或已被删除`);
    }

    this.checkOwnership(existing, user, companyFilter);

    return this.prisma.procurementRound.update({
      where: { id },
      data: { isRecycled: true },
    });
  }

  async restoreFromRecycleBin(id: string, user: AuthenticatedUser, companyFilter: CompanyWhere = {}) {
    const existing = await this.prisma.procurementRound.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`采购轮次不存在或已被删除`);
    }

    this.checkOwnership(existing, user, companyFilter);

    return this.prisma.procurementRound.update({
      where: { id },
      data: { isRecycled: false },
    });
  }

  async remove(id: string, user: AuthenticatedUser, companyFilter: CompanyWhere = {}) {
    const existing = await this.prisma.procurementRound.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`采购轮次不存在或已被删除`);
    }

    this.checkOwnership(existing, user, companyFilter);

    await this.prisma.$transaction(async (tx) => {
      await tx.roundParticipant.deleteMany({
        where: { procurementRoundId: id },
      });
      await tx.procurementRound.delete({
        where: { id },
      });
    });

    return { deleted: true, id };
  }

  async getStats(
    startDate?: string,
    endDate?: string,
    user?: AuthenticatedUser,
    companyFilter: CompanyWhere = {},
    /** 与列表同参的筛选（2026-11-03 P1-2；2026-11-19 多选并行裁定补部门/经办人）——
     *  搜索词/方式/状态/异常四态/部门/经办人（逗号多选，buildListWhere 同构解析） */
    filters: {
      searchKeyword?: string;
      procurementMethod?: string;
      resultStatus?: ResultStatus;
      abnormalOnly?: boolean;
      departmentId?: string;
      createdById?: string;
    } = {},
  ) {
    // 与台账列表同一 where 构造器（回收站排除/日期/搜索/状态/异常四态/公司隔离全同构）——
    // 汇总条数字必须与同筛选列表可互相复现（2026-10-28 回收站口径 + 2026-11-03 筛选同参收口）
    const where = this.buildListWhere(
      {
        startDate,
        endDate,
        searchKeyword: filters.searchKeyword,
        procurementMethod: filters.procurementMethod,
        resultStatus: filters.resultStatus,
        abnormalOnly: filters.abnormalOnly,
        departmentId: filters.departmentId,
        createdById: filters.createdById,
      },
      companyFilter,
    );

    const [
      totalCount,
      awardedCount,
      pendingCount,
      abnormalCount,
      budgetSum,
      awardSum,
      awardedRounds,
    ] = await Promise.all([
      this.prisma.procurementRound.count({ where }),
      this.prisma.procurementRound.count({
        where: { ...where, resultStatus: ResultStatus.AWARDED },
      }),
      this.prisma.procurementRound.count({
        where: { ...where, resultStatus: ResultStatus.PENDING },
      }),
      this.prisma.procurementRound.count({
        where: {
          ...where,
          resultStatus: {
            in: [
              ResultStatus.FAILED_REVIEW,
              ResultStatus.FILE_REVISION_REQUIRED,
              ResultStatus.INVALID_RESPONSE,
              ResultStatus.CANCELLED,
            ],
          },
        },
      }),
      this.prisma.procurementRound.aggregate({
        where: { ...where, budgetAmount: { not: null } },
        _sum: { budgetAmount: true },
      }),
      this.prisma.procurementRound.aggregate({
        where: { ...where, awardAmount: { not: null } },
        _sum: { awardAmount: true },
      }),
      // 节资口径（2026-10-28 收口）：与 dashboard getDashboard/环比同源（dashboard.service
      // 「节资口径同主 summary」注释）——仅 AWARDED 且 budget>0、award>0、budget>=award 参与。
      this.prisma.procurementRound.findMany({
        where: { ...where, resultStatus: ResultStatus.AWARDED },
        select: { budgetAmount: true, awardAmount: true },
      }),
    ]);

    const totalBudget = Number(budgetSum._sum.budgetAmount || 0);
    const totalAward = Number(awardSum._sum.awardAmount || 0);
    // 原「总预算−总中标」把 PENDING/CANCELLED 轮的预算虚增为「节资」（移动端台账与
    // 驾驶舱同 App 同标签「累计节资」两数矛盾）；超预算中标（负节资）与缺金额轮不计。
    const totalSavings = awardedRounds.reduce((sum, r) => {
      const budget = Number(r.budgetAmount ?? 0);
      const award = Number(r.awardAmount ?? 0);
      return budget > 0 && award > 0 && budget >= award ? sum + (budget - award) : sum;
    }, 0);

    // 成交预算（2026-11-19 台账总览八项）：AWARDED 轮次预算合计（与 dashboard awardedBudget 同源）
    const awardedBudget = awardedRounds.reduce((sum, r) => sum + Number(r.budgetAmount ?? 0), 0);

    return {
      totalCount,
      awardedCount,
      pendingCount,
      abnormalCount,
      awardedBudget,
      awardedBudgetLabel: this.formatWan(awardedBudget),
      totalBudget,
      totalBudgetLabel: this.formatWan(totalBudget),
      totalAward,
      totalAwardLabel: this.formatWan(totalAward),
      totalSavings: totalSavings > 0 ? totalSavings : 0,
      totalSavingsLabel: totalSavings > 0 ? this.formatWan(totalSavings) : '0',
    };
  }

  async getProcurementMethods() {
    const methods = await this.prisma.procurementRound.findMany({
      select: { procurementMethod: true },
      distinct: ['procurementMethod'],
    });
    return methods.map((m) => m.procurementMethod).filter(Boolean);
  }

  /** 台账筛选项枚举（:3011，2026-11-19）：部门（轮次关联部门去重）与
   *  经办人（轮次创建人去重）——公司口径由调用方 companyFilter 收口 */
  async getFilterDimensions(companyFilter: CompanyWhere = {}) {
    const [departments, handlers] = await Promise.all([
      this.prisma.procurementRound.findMany({
        where: { ...companyFilter, departmentId: { not: null } },
        select: { departmentId: true, department: { select: { id: true, name: true } } },
        distinct: ['departmentId'],
      }),
      this.prisma.procurementRound.findMany({
        where: { ...companyFilter, createdById: { not: null } },
        select: { createdById: true, createdBy: { select: { id: true, displayName: true, username: true } } },
        distinct: ['createdById'],
      }),
    ]);
    return {
      departments: departments
        .map((d) => d.department)
        .filter((d): d is { id: string; name: string } => Boolean(d?.id && d?.name))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh')),
      handlers: handlers
        .map((h) => h.createdBy)
        .filter((h): h is { id: string; displayName: string; username: string } => Boolean(h?.id))
        .map((h) => ({ id: h.id, name: h.displayName || h.username }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh')),
    };
  }

  private formatRound(round: any, pmInfo?: any) {
    return {
      id: round.id,
      projectId: round.projectId,
      projectName: round.project?.name || '',
      projectCode: round.project?.projectCode || '',
      roundNo: round.roundNo,
      procurementDate:
        round.procurementDate?.toISOString().split('T')[0] || null,
      procurementMethod: round.procurementMethod,
      departmentId: round.departmentId,
      departmentName: round.department?.name || '',
      supplierNames:
        round.participants?.map((p: any) => p.supplier?.name).filter(Boolean) ||
        [],
      budgetAmount: round.budgetAmount,
      controlAmount: round.controlAmount,
      awardedSupplierId: round.awardedSupplierId,
      awardedSupplierName: round.awardedSupplier?.name || null,
      awardAmount: round.awardAmount,
      resultStatus: round.resultStatus,
      resultStatusLabel: this.getResultStatusLabel(round.resultStatus),
      resultText: round.resultText,
      terminationReason: round.terminationReason ?? null,
      sourceType: round.sourceType || 'MANUAL',
      projectManagementId: pmInfo?.id || null,
      createdById: round.createdById || null,
      createdByName: round.createdBy?.displayName || null,
      // 采购单位名称 = 创建人所属公司（admin 全部公司视图的规整/打标签依据，与 sasacExtract 同口径）。
      // 口径拍板（2026-09-17 保持现状）：台账优先「创建人现名」（现势监管口径）；
      // 项目管理侧用 companyName 写时快照（历史留痕口径）——两处差异系设计决策，勿"统一"。
      purchaserName: round.createdBy?.company ?? round.companyName ?? '',
      createdAt: round.createdAt.toISOString(),
      updatedAt: round.updatedAt.toISOString(),
      isRecycled: Boolean(round.isRecycled),
      // Project management extracted info
      // 采购人=PMI 需求提出人（:3011 台账窗口卡字段）；经办人=createdByName（轮次创建人）
      requesterName: pmInfo?.requesterName ?? null,
      initiationDate: pmInfo?.initiationDate?.toISOString().split('T')[0] || null,
      evaluationMethod: pmInfo?.evaluationMethod || null,
      biddingUnits: pmInfo?.biddingUnits || null,
      pmAwardedSupplier: pmInfo?.awardedSupplier || null,
      contractAmount: pmInfo?.contractAmount || null,
      contractNumber: pmInfo?.contractNumber || pmInfo?.demandContractNumber || null,
      archivedAt: pmInfo?.archivedAt?.toISOString().split('T')[0] || null,
      // 归档卷（DA/T 103-2024）：/archive 独立页并入台账卡片后由台账 DTO 带出（findOne 不传 pmInfo → null，无害）
      retentionPeriod: pmInfo?.retentionPeriod ?? null,
      archiveExportedAt: pmInfo?.archiveExportedAt?.toISOString() ?? null,
      archiveRegistrationKey: pmInfo?.archiveRegistrationKey ?? null,
      pmCreatedById: pmInfo?.createdById ?? null,
      procurementOrganizationForm: pmInfo?.procurementOrganizationForm || null,
    };
  }

  private getResultStatusLabel(status: ResultStatus): string {
    const labels: Record<ResultStatus, string> = {
      AWARDED: '已成交',
      FAILED_REVIEW: '资格审查未通过',
      FILE_REVISION_REQUIRED: '采购文件需修改',
      INVALID_RESPONSE: '未按要求响应',
      // 2026-11-19 用户裁定：待处理→进行中（与总览「进行中项目」轮次口径对齐）、
      // 已取消→已终止（与「异常项目=终止的项目」裁定同语言）
      PENDING: '进行中',
      CANCELLED: '已终止',
    };
    return labels[status] || status;
  }

  private formatWan(value: number): string {
    if (value >= 10000) {
      return `${(value / 10000).toFixed(2)}万`;
    }
    return `${value.toFixed(2)}元`;
  }

  private generateProjectCode(name: string): string {
    return `MANUAL-${createHash('sha1').update(name).digest('hex').slice(0, 12)}`;
  }

  /**
   * Get the next round number for a project.
   * Uses findFirst + orderBy (instead of count) so deleted rounds don't cause collisions.
   * The caller MUST retry on P2002 to handle concurrent inserts on the same project.
   */
  private async getNextRoundNo(projectId: string): Promise<number> {
    const max = await this.prisma.procurementRound.findFirst({
      where: { projectId },
      orderBy: { roundNo: 'desc' },
      select: { roundNo: true },
    });
    return (max?.roundNo ?? 0) + 1;
  }

  private normalizeName(name: string): string {
    return name.replace(/\s+/g, '').trim();
  }
}
