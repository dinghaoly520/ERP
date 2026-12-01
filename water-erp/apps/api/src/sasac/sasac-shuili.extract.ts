import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SHUILI_CATEGORY_CODE, SHUILI_METHOD_CODE, SHUILI_TABLES, monthEndDate, toShuiliCategory } from './sasac-profiles';
import { type ProfileRow, sanitizeProfileRow } from './sasac-profile-completeness.util';

/* =====================================================================
 * 水利厅口径提取（2026-12-01）：在国资委口径的提取结果（ProcurementsService.sasacExtract）之上，
 * 按水利厅三张表重组——采购项目基础信息 / 采购项目过程信息 / 采购供应商（按项目挂接）。
 * 行内值存中文，代码转换只在导出/发布时发生（sasac-profiles.toExportValue）。
 * ===================================================================== */

interface BaseStep { order: number; name: string; code: string | null; completed: boolean }
interface BaseProjectRow {
  id: string; name: string; purchaserName: string; purchaserCode: string; contact: string; category: string; method: string;
  publishForm: string; budgetAmount: number | null; awardAmount: number | null; procurementDate: string; awardDate: string;
  centralized: string; salePeriodOk: string; salePeriodNote: string; publicityPeriodOk: string; publicityPeriodNote: string;
  wonSupplierName: string; wonSupplierCode: string; stage: string; archived: boolean; steps?: BaseStep[];
}
interface BaseSupplierRow {
  id: string; name: string; creditCode: string | null; mainBusiness: string; foundingDate: string; industry: string; profile: string;
  registeredCapital: number | null; isTemporary: boolean;
}
export interface SasacBaseExtract { projects: BaseProjectRow[]; suppliers: BaseSupplierRow[] }

export interface ShuiliSettings { groupName: string; groupCode: string; yesNoMode: 'YN' | 'CN' }
export const DEFAULT_SHUILI_SETTINGS: ShuiliSettings = {
  groupName: '四川省水利发展集团有限公司',
  groupCode: '91510000MA68PD9A66', // 2026-08-31 全级次企业名单：集团统一社会信用代码
  yesNoMode: 'YN',
};

/** 台账存量采购方式 → 水利厅六种方式（续约 / 直接委托 均属非竞争性直接采购；其余认不出的原样带出、判格式不符待补录） */
const SHUILI_METHOD_ALIAS: Record<string, string> = { 续约: '直接采购', 直接委托: '直接采购' };
export function toShuiliMethod(raw: string | null | undefined): string {
  const v = (raw ?? '').trim();
  if (v in SHUILI_METHOD_CODE) return v;
  return SHUILI_METHOD_ALIAS[v] ?? v;
}

/** 采购类别兜底推断（台账存量把方式写进了类别列）：项目名含 工程/施工 → 工程；含 服务 → 服务；其余不猜（留待补录） */
export function inferCategoryFromName(name: string): string | null {
  if (/工程|施工/.test(name)) return '工程';
  if (/服务/.test(name)) return '服务';
  return null;
}

/** 项目管理阶段键 → 水利厅阶段编号（进行中项目：取第一个未完成步骤） */
const STAGE_KEY_PHASE: Record<string, string> = {
  PROCUREMENT_DEMAND: '已创建申请',
  INITIATION: '已生成方案',
  TENDER_DOCUMENT: '公告待发布',
  SUPPLIER_INVITATION: '公告待发布',
  PUBLIC_ANNOUNCEMENT: '公告已发布',
  EXPERT_SELECTION: '文件已发布',
  BID_EVALUATION: '已开标',
  AWARD_DECISION: '已定标',
  CONTRACT: '公示已发布',
};

const p2 = (x: number) => String(x).padStart(2, '0');
function beijingDate(d: Date): string {
  const bj = new Date(d.getTime() + 8 * 3600_000);
  return `${bj.getUTCFullYear()}-${p2(bj.getUTCMonth() + 1)}-${p2(bj.getUTCDate())}`;
}
/** 加 n 个工作日（跳过周六日；法定节假日不扣——判定口径为「超过 N 个工作日」，节假日只会让判据更保守） */
export function addWorkdays(d: Date, n: number): Date {
  const out = new Date(d.getTime());
  let left = n;
  while (left > 0) {
    out.setDate(out.getDate() + 1);
    const wd = out.getDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return out;
}
/** 解析系统里的墙钟字符串（yyyy-MM-dd / yyyy-MM-dd HH:mm / ISO）→ Date；解析不了 → null */
function parseWallclock(v: string | null | undefined): Date | null {
  if (!v) return null;
  const m = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (m) return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0) - 8, Number(m[5] ?? 0)));
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
/** 金额（文本）→ 万元：有单位戳按戳；dual-v2/v3 裸数字=万元；旧轨=元 */
function toWan(amount: string | null | undefined, unit: string | null | undefined, dual: boolean): number | null {
  if (amount === null || amount === undefined || amount === '') return null;
  const n = Number(String(amount).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n)) return null;
  if (unit === '万元' || dual) return n;
  if (unit === '元') return n / 10000;
  return n / 10000; // 旧轨无戳：元
}

@Injectable()
export class SasacShuiliExtractService {
  private readonly logger = new Logger(SasacShuiliExtractService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 读取水利厅设置（单行 default；缺行回退常量，不自动建行） */
  async settings(): Promise<ShuiliSettings> {
    const row = await this.prisma.sasacProfileSetting.findUnique({ where: { id: 'default' } }).catch(() => null);
    if (!row) return { ...DEFAULT_SHUILI_SETTINGS };
    return {
      groupName: row.groupName || DEFAULT_SHUILI_SETTINGS.groupName,
      groupCode: row.groupCode || DEFAULT_SHUILI_SETTINGS.groupCode,
      yesNoMode: row.yesNoMode === 'CN' ? 'CN' : 'YN',
    };
  }

  async saveSettings(input: { groupName?: string; groupCode?: string; yesNoMode?: 'YN' | 'CN' }): Promise<ShuiliSettings> {
    const cur = await this.settings();
    const data = {
      groupName: input.groupName?.trim() || cur.groupName,
      groupCode: (input.groupCode ?? cur.groupCode).trim(),
      yesNoMode: input.yesNoMode ?? cur.yesNoMode,
    };
    if (data.groupCode.length < 10) {
      // 27 位编号要取集团编码后 10 位——不足 10 位无法生成
      throw new Error('所属集团编码至少 10 位');
    }
    await this.prisma.sasacProfileSetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', ...data },
      update: data,
    });
    return data;
  }

  /** 提取水利厅三张表（已合并补录值 overrides：table ∈ shuiliProjects / shuiliProcess / shuiliSuppliers） */
  async extract(base: SasacBaseExtract): Promise<Record<'shuiliProjects' | 'shuiliProcess' | 'shuiliSuppliers', ProfileRow[]>> {
    const settings = await this.settings();
    const dataDate = monthEndDate();
    const projects = base.projects;
    const roundIds = projects.filter((p) => !p.id.startsWith('pmi-')).map((p) => p.id);
    const pmiIds = projects.filter((p) => p.id.startsWith('pmi-')).map((p) => p.id.slice(4));

    // 项目管理项：进行中按 id；台账轮次按归档轮 / 终止轮反查
    const pmis = await this.prisma.projectManagementItem.findMany({
      where: { OR: [{ id: { in: pmiIds } }, { archivedProcurementRoundId: { in: roundIds } }, { terminatedProcurementRoundId: { in: roundIds } }] },
      select: {
        id: true, status: true, currentStage: true, createdAt: true, archivedAt: true, terminatedAt: true,
        contractNumber: true, awardedSupplier: true, bidOpeningTime: true, procurementCategory: true,
        archivedProcurementRoundId: true, terminatedProcurementRoundId: true,
        stages: { orderBy: { stageOrder: 'asc' }, select: { stageKey: true, stageOrder: true, completedAt: true } },
      },
    });
    const pmiByRound = new Map<string, typeof pmis[number]>();
    const pmiById = new Map(pmis.map((m) => [m.id, m] as const));
    for (const m of pmis) {
      if (m.archivedProcurementRoundId) pmiByRound.set(m.archivedProcurementRoundId, m);
      if (m.terminatedProcurementRoundId && !pmiByRound.has(m.terminatedProcurementRoundId)) pmiByRound.set(m.terminatedProcurementRoundId, m);
    }

    const pmiIdOfRow = (row: BaseProjectRow): string | null => (row.id.startsWith('pmi-') ? row.id.slice(4) : pmiByRound.get(row.id)?.id ?? null);

    // 投标侧：每个 PMI 的投标项目（取最新轮）+ 唱标记录 + 投递记录
    const bidProjects = pmiById.size
      ? await this.prisma.bidProject.findMany({
          where: { projectManagementItemId: { in: [...pmiById.keys()] } },
          select: {
            id: true, projectManagementItemId: true, stage: true, round: true, abortedAt: true, openTime: true,
            openingRecords: { select: { bidSupplierId: true, supplierName: true, amount: true, amountUnit: true } },
            supplierSubmissions: { select: { supplierId: true, decryptedPrice: true, bidPrice: true, envelopeVersion: true, status: true } },
          },
        })
      : [];
    const bpByPmi = new Map<string, typeof bidProjects>();
    for (const bp of bidProjects) {
      const k = bp.projectManagementItemId ?? '';
      if (!k) continue;
      bpByPmi.set(k, [...(bpByPmi.get(k) ?? []), bp]);
    }
    // 台账轮次参与供应商（邀请制流程无投标记录时的参与名单）
    const participants = roundIds.length
      ? await this.prisma.roundParticipant.findMany({ where: { procurementRoundId: { in: roundIds } }, select: { procurementRoundId: true, supplierId: true } })
      : [];
    const participantsByRound = new Map<string, string[]>();
    for (const p of participants) participantsByRound.set(p.procurementRoundId, [...(participantsByRound.get(p.procurementRoundId) ?? []), p.supplierId]);

    // 采购人联系电话：按采购单位名称取公司信息管理维护值
    const purchaserNames = [...new Set(projects.map((p) => p.purchaserName).filter(Boolean))];
    const companies = purchaserNames.length
      ? await this.prisma.company.findMany({ where: { name: { in: purchaserNames } }, select: { name: true, purchaserPhone: true } })
      : [];
    const phoneByName = new Map(companies.map((c) => [c.name, c.purchaserPhone ?? '']));

    // 供应商代码索引：名称 → 信用代码（中标供应商）、id → 信用代码（投标供应商）
    const supplierDir = await this.prisma.supplier.findMany({ select: { id: true, name: true, creditCode: true } });
    const codeByName = new Map(supplierDir.map((s) => [s.name.trim(), s.creditCode]));
    const codeById = new Map(supplierDir.map((s) => [s.id, s.creditCode] as const));
    /** 中标供应商名 → 供应商库记录：精确匹配优先，回退双向包含（与国资委提取 codeByName 同口径——库存全称 vs 记录简称） */
    const dirByName = (nameRaw: string | null | undefined) => {
      const name = (nameRaw ?? '').trim();
      if (!name) return undefined;
      return supplierDir.find((s) => s.name.trim() === name)
        ?? supplierDir.find((s) => s.name.includes(name) || name.includes(s.name));
    };

    // ── 采购项目基础信息 ──
    const projectRows: ProfileRow[] = [];
    const codeByRow = new Map<string, string>();
    for (const row of projects) {
      const pmi = pmiIdOfRow(row) ? pmiById.get(pmiIdOfRow(row) as string) : undefined;
      const rawCat = toShuiliCategory(row.category || pmi?.procurementCategory);
      const category = rawCat in SHUILI_CATEGORY_CODE ? rawCat : inferCategoryFromName(row.name) ?? rawCat;
      const code = await this.ensureProjectCode(row.id, row.purchaserCode, category, settings.groupCode);
      codeByRow.set(row.id, code);
      projectRows.push(sanitizeProfileRow(SHUILI_TABLES[0], {
        groupName: settings.groupName,
        groupCode: settings.groupCode,
        name: row.name,
        projectCode: code,
        purchaserName: row.purchaserName,
        purchaserCode: row.purchaserCode,
        contact: row.contact,
        purchaserPhone: phoneByName.get(row.purchaserName) ?? '',
        budgetAmount: row.budgetAmount,
        category,
        method: toShuiliMethod(row.method),
        publishForm: row.publishForm === '供应商邀请' ? '邀请' : '公开',
        isExternal: row.publishForm === '供应商邀请' ? '否' : '是',
        centralized: row.centralized,
        dataDate,
      }, row.id));
    }

    // ── 采购项目过程信息 ──
    const now = new Date();
    const processRows: ProfileRow[] = [];
    const wonCodeOf = (row: BaseProjectRow, pmi: typeof pmis[number] | undefined): string => {
      if (row.wonSupplierCode) return row.wonSupplierCode;
      const name = row.wonSupplierName || pmi?.awardedSupplier || '';
      return name ? dirByName(name)?.creditCode ?? '' : '';
    };
    for (const row of projects) {
      const pmi = pmiIdOfRow(row) ? pmiById.get(pmiIdOfRow(row) as string) : undefined;
      const bps = pmi ? bpByPmi.get(pmi.id) ?? [] : [];
      const { phase, phaseTime } = this.derivePhase(row, pmi, bps);
      const bidSuppliers = this.collectBidSuppliers(row.id, bps, participantsByRound.get(row.id) ?? []);
      processRows.push(sanitizeProfileRow(SHUILI_TABLES[1], {
        projectCode: codeByRow.get(row.id),
        phase,
        phaseTime,
        unclosed: this.deriveUnclosed(phase, pmi, bps, now),
        procurementDate: row.procurementDate,
        salePeriodOk: row.salePeriodOk,
        salePeriodNote: row.salePeriodNote,
        publicityPeriodOk: row.publicityPeriodOk,
        publicityPeriodNote: row.publicityPeriodNote,
        awardAmount: row.awardAmount,
        awardDate: row.awardDate,
        wonSupplierCodes: wonCodeOf(row, pmi),
        bidSupplierCodes: [...bidSuppliers.keys()].map((id) => codeById.get(id) ?? '').filter(Boolean).join(';'),
        contractCode: pmi?.contractNumber ?? '',
        dataDate,
      }, row.id));
    }

    // ── 采购供应商（按项目挂接） ──
    const supplierRows: ProfileRow[] = [];
    const unmatchedWinners = new Set<string>();
    const supplierById = new Map(base.suppliers.map((s) => [s.id, s] as const));
    for (const row of projects) {
      const pmi = pmiIdOfRow(row) ? pmiById.get(pmiIdOfRow(row) as string) : undefined;
      const bps = pmi ? bpByPmi.get(pmi.id) ?? [] : [];
      const found = this.collectBidSuppliers(row.id, bps, participantsByRound.get(row.id) ?? []);
      // 中标供应商不在投标记录里（直接采购 / 邀请制无投标 / 台账存量）：按名称挂上——库内有记录带出档案，
      // 库内没有的也挂一行（只有名字，其余列留空 → 发布前判未完备待补录），不让「库外」供应商从表里消失
      const winnerName = (row.wonSupplierName || pmi?.awardedSupplier || '').trim();
      if (winnerName && ![...found.keys()].some((id) => supplierById.get(id)?.name.trim() === winnerName)) {
        const dir = dirByName(winnerName);
        if (dir) {
          if (!found.has(dir.id)) found.set(dir.id, { bidAmount: null });
        } else {
          unmatchedWinners.add(`${row.id}\u0000${winnerName}`);
        }
      }
      for (const [supplierId, info] of found) {
        const s = supplierById.get(supplierId);
        if (!s) continue;
        supplierRows.push(sanitizeProfileRow(SHUILI_TABLES[2], {
          projectCode: codeByRow.get(row.id),
          name: s.name,
          creditCode: s.creditCode || codeById.get(supplierId) || '',
          mainBusiness: s.mainBusiness,
          foundingDate: s.foundingDate,
          industry: s.industry,
          profile: s.profile,
          registeredCapital: s.registeredCapital,
          bidAmount: info.bidAmount,
          dataDate,
        }, `${row.id}:${supplierId}`));
      }
    }
    // 库外中标供应商：占位行（行 id 以 winner: 标识，补录按行保存）
    for (const key of unmatchedWinners) {
      const [rowId, name] = key.split('\u0000');
      supplierRows.push(sanitizeProfileRow(SHUILI_TABLES[2], {
        projectCode: codeByRow.get(rowId), name, creditCode: '', mainBusiness: '', foundingDate: '', industry: '', profile: '',
        registeredCapital: null, bidAmount: null, dataDate,
      }, `${rowId}:winner:${name}`));
    }

    // ── 合并补录值 ──
    const overrides = await this.prisma.sasacRowOverride.findMany({ select: { table: true, rowKey: true, values: true } });
    for (const table of SHUILI_TABLES) {
      const rows = table.key === 'shuiliProjects' ? projectRows : table.key === 'shuiliProcess' ? processRows : supplierRows;
      const keys = new Set(table.fields.map((f) => f.key));
      const byKey = new Map(overrides.filter((o) => o.table === table.key).map((o) => [o.rowKey, o.values] as const));
      for (const r of rows) {
        const v = byKey.get(r.id);
        if (!v || typeof v !== 'object') continue;
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (keys.has(k) && (typeof val === 'string' || typeof val === 'number')) r[k] = val;
        }
      }
    }

    return { shuiliProjects: projectRows, shuiliProcess: processRows, shuiliSuppliers: supplierRows };
  }

  /** 27 位采购项目编号：集团编码后10位 + 采购单位代码后10位 + 类别代码 + 4 位流水（按登记顺序递增，稳定不复用） */
  async ensureProjectCode(projectKey: string, purchaserCode: string, category: string, groupCode: string): Promise<string> {
    const existing = await this.prisma.sasacShuiliProjectCode.findUnique({ where: { projectKey } }).catch(() => null);
    if (existing) return existing.code;
    const cat = SHUILI_CATEGORY_CODE[category] ?? 'M03';
    const prefix = `${groupCode.slice(-10)}${(purchaserCode || '').slice(-10)}${cat}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      const count = await this.prisma.sasacShuiliProjectCode.count({ where: { code: { startsWith: prefix } } });
      const code = `${prefix}${String(count + 1 + attempt).padStart(4, '0')}`;
      try {
        await this.prisma.sasacShuiliProjectCode.create({ data: { projectKey, code } });
        return code;
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') continue; // 流水撞号 → 下一个
        throw e;
      }
    }
    this.logger.warn(`水利厅项目编号分配失败（流水反复撞号）：${projectKey}`);
    return '';
  }

  /** 阶段推导：终止 → 终止招标；流标 → 流标；全部完成/已归档 → 招标完成；否则第一个未完成步骤 */
  private derivePhase(
    row: BaseProjectRow,
    pmi: { status: string; stages: Array<{ stageKey: string; completedAt: Date | null }>; createdAt: Date; archivedAt: Date | null; terminatedAt: Date | null } | undefined,
    bps: Array<{ stage: string; abortedAt: Date | null; openTime: Date }>,
  ): { phase: string; phaseTime: string } {
    if (pmi?.status === 'TERMINATED') return { phase: '终止招标', phaseTime: beijingDate(pmi.terminatedAt ?? pmi.createdAt) };
    const aborted = bps.find((b) => b.stage === 'ABORTED' || b.abortedAt);
    if (aborted || (!row.archived && /取消|未成交|流标/.test(row.stage))) {
      return { phase: '流标', phaseTime: aborted?.abortedAt ? beijingDate(aborted.abortedAt) : row.procurementDate || '' };
    }
    const steps = row.steps ?? [];
    const next = steps.find((s) => !s.completed);
    const completedTimes = pmi?.stages.filter((s) => s.completedAt).map((s) => s.completedAt as Date) ?? [];
    const lastDone = completedTimes.length ? new Date(Math.max(...completedTimes.map((d) => d.getTime()))) : null;
    if (!next || row.archived || pmi?.status === 'ARCHIVED') {
      return { phase: '招标完成', phaseTime: pmi?.archivedAt ? beijingDate(pmi.archivedAt) : row.awardDate || '' };
    }
    let phase = STAGE_KEY_PHASE[next.code ?? ''] ?? null;
    if (!phase) phase = '已生成方案';
    if (next.code === 'BID_EVALUATION') {
      const bp = bps[0];
      if (bp?.stage === 'EVALUATING') phase = '已评标';
    }
    const phaseTime = lastDone ? beijingDate(lastDone) : pmi ? beijingDate(pmi.createdAt) : row.procurementDate || '';
    return { phase, phaseTime };
  }

  /** 是否未闭环（采集说明「仅挂网 / 半截子采购」判定；按工作日） */
  private deriveUnclosed(
    phase: string,
    pmi: { bidOpeningTime: string | null; stages: Array<{ stageKey: string; completedAt: Date | null }> } | undefined,
    bps: Array<{ stage: string; openTime: Date }>,
    now: Date,
  ): '是' | '否' {
    const overdue = (d: Date | null, wd: number) => !!d && now.getTime() > addWorkdays(d, wd).getTime();
    if (phase === '公告已发布' || phase === '文件已发布') {
      const scheduled = parseWallclock(pmi?.bidOpeningTime) ?? bps[0]?.openTime ?? null;
      if (overdue(scheduled, 2)) return '是';
    }
    if (phase === '已开标') {
      const openedAt = pmi?.stages.find((s) => s.stageKey === 'BID_EVALUATION')?.completedAt ?? bps[0]?.openTime ?? null;
      if (overdue(openedAt, 3)) return '是';
    }
    if (phase === '已定标' || phase === '公示已发布') {
      const awardedAt = pmi?.stages.find((s) => s.stageKey === 'AWARD_DECISION')?.completedAt ?? null;
      if (overdue(awardedAt, 3)) return '是';
    }
    return '否';
  }

  /** 每个项目的投标供应商：唱标记录 / 投递记录 / 轮次参与名单 → supplierId → { creditCode, bidAmount(万元) } */
  private collectBidSuppliers(
    roundId: string,
    bps: Array<{
      round: number;
      openingRecords: Array<{ bidSupplierId: string | null; supplierName: string; amount: string; amountUnit: string | null }>;
      supplierSubmissions: Array<{ supplierId: string; decryptedPrice: string | null; bidPrice: string | null; envelopeVersion: string | null; status: string }>;
    }>,
    participantIds: string[],
  ): Map<string, { bidAmount: number | null }> {
    const out = new Map<string, { bidAmount: number | null }>();
    const latestRound = bps.length ? Math.max(...bps.map((b) => b.round)) : 0;
    const use = bps.filter((b) => b.round === latestRound);
    for (const bp of use) {
      const dualOf = new Map(bp.supplierSubmissions.map((s) => [s.supplierId, s.envelopeVersion === 'dual-v2' || s.envelopeVersion === 'dual-v3'] as const));
      // 唱标记录最权威（主持人确认过的报价）
      for (const r of bp.openingRecords) {
        if (!r.bidSupplierId) continue;
        out.set(r.bidSupplierId, { bidAmount: toWan(r.amount, r.amountUnit, dualOf.get(r.bidSupplierId) ?? false) });
      }
      // 无唱标记录的已投递供应商：取解密报价 / 投标价
      for (const s of bp.supplierSubmissions) {
        if (s.status !== 'submitted' || out.has(s.supplierId)) continue;
        out.set(s.supplierId, { bidAmount: toWan(s.decryptedPrice || s.bidPrice, null, dualOf.get(s.supplierId) ?? false) });
      }
    }
    for (const id of participantIds) if (!out.has(id)) out.set(id, { bidAmount: null });
    return out;
  }
}
