import { Injectable } from '@nestjs/common';
import {
  Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import { CATEGORY_LABEL } from '@water-erp/shared';
import { formatBeijingDateTime } from '../common/local-date-format.util';

export interface OperationTrace {
  identityVerified: { ip: string | null; meta: unknown; at: string | null;
    /** 2026-11-18 §五.1：配对留档照——签到无照时留痕行回退显示（遮挡取配对侧，同照片同源）；可选=旧快照零改动 */
    pairingPhoto?: { assetId: string; at: string | null; occlusion: string | null } | null };
  confidentialityAgreedAt: string | null;
  disciplineAgreedAt: string | null;
  /** 2026-09-18 完整性扩展：AI 辅助评标声明确认时间（BidExpert.aiConsentAt） */
  aiConsentAt: string | null;
  scoreSubmittedAt: string | null; // BidScoreRecordHistory 最早 createdAt
  scoreVerifiedAt: string | null;  // BidScoreReview.verifiedAt
  reportConfirmedAt: string | null;
  leaderCoSignedAt: string | null; // 仅组长行非空
}

export interface SignPacketSnapshot {
  packageType: string;
  packageVersion: number;
  generatedAt: string;
  /** 2026-10-19 none 直接采购：主报告六/八节按不评分口径渲染（spec §4.6）——buildSnapshot 置位 */
  noneEvaluation?: boolean;
  project: { name: string; projectCode: string; procurementMethod: string; openTime: string | null; deadline: string | null; scope: string | null; qualification: string | null; budget: number | null };
  committee: Array<{ expertId: string; name: string; major: string; role: string; reviewGroup?: string | null; dutyRole?: string | null; isLead: boolean; isPurchaserRepresentative: boolean; signInIp: string | null; signInMeta: unknown; confidentialityAgreedAt: string | null; disciplineAgreedAt: string | null; reportConfirmedAt: string | null; signedIn: boolean; aiConsentConfirmed: boolean; aiConsentAt: string | null; avoidanceConfirmed: boolean;
    /** 2026-11-18 §五.1：配对留档照三件套（核验记录表回退口径与 :3007 矩阵同源；可选=旧调用面零改动） */
    transferPhotoAssetId?: string | null; transferPhotoAt?: string | null; transferPhotoOcclusion?: string | null }>;
  leaderCoSignedAt: string | null;
  /** A-151：评标报告章节附注（一~九节末「附注：」段；十节正文续写）——未设置时字段缺省 */
  reportNotes?: Array<{ section: string; content: string }>;
  openingRecords: Array<{ supplierName: string; amount: string; amountUnit?: string | null; period: string; qualityTarget: string; bondStatus: string; confirmStatus: string; objectionReason?: string | null; handleResult?: string | null }>;
  bids: Array<{ supplierName: string; amount: string; period: string; submittedAt: string | null }>;
  /** 五、否决投标的情况说明：每家一行（buildSnapshot 已按供应商归并，多条原因以「；」拼接），原因取结果行落列文案、无结果行的取否决记录 */
  invalidBids: Array<{ supplierName: string; reason: string | null }>;
  scoreStandard: Array<{ category: string; name: string; maxScore: number; points: string[] }>;
  /** disqualifiedReason：结果行落列的否决原因（与监督日志「废标决议」同源同文）——第五节兜底合并时取用 */
  results: Array<{ supplierName: string; totalScore: number; averageScore: number; rank: number; recommended: boolean; disqualified: boolean; disqualifiedReason?: string | null; bidPrice: number | null }>;
  expertSheets: Array<{
    expertId: string; name: string; major: string; role: string;
    /** 2026-10-19 none 直接采购：评分确认表渲染「直接采购·不评分」占位页，不渲染空评分表（spec §4.6） */
    noneEvaluation?: boolean;
    rows: Array<{ supplierName: string; scoreItemName: string; category: string; score: number; passed: boolean | null; reason: string | null }>;
    pointDecisions: Array<{ pointName: string; supplierName: string; checked: boolean; awardedScore: number }>;
    trace: OperationTrace;
  }>;
  disputes: Array<{ expertName: string; type: string; title: string; content: string; status: string; response: string | null; createdAt: string; resolvedBy?: string | null; resolvedAt?: string | null }>;
  clarifications: Array<{ supplierName: string; question: string; reply: string | null; createdAt: string }>;
  motions: Array<{ type?: string | null; title: string; description: string | null; status: string; result: string | null; votes: Array<{ expertName: string; vote: string; reason?: string | null }> }>;
  /** R5（2026-09-20 §4.4）：核验事件（身份核验降级/核验异常/专家替换）——核验记录表附注，证据自含 */
  verifyEvents?: Array<{ time: string; action: string; target: string; result: string }>;
}

const DECLARATION_LINES = [
  '本人作为本项目评标委员会成员声明：',
  '1. 本人在系统中的身份核验、签到、回避申报、保密承诺、评标纪律承诺均为本人操作，无他人代行；',
  '2. 本人对投标人的独立评分、得分点裁定、核对与报告确认均系本人亲为，未受任何单位或个人干预；',
  '3. 本人已如实申报与投标人的利害关系，无应回避而未回避情形；',
  '4. 本人已履行评标保密义务，未向无关人员泄露评标信息；',
  '5. 本人对本人评分及评审意见承担相应责任；',
  '6. 对评标结果的不同意见和理由以本人签字栏备注或另附书面材料为准。',
];

const TRACE_LABELS: Array<[keyof OperationTrace, string]> = [
  ['identityVerified', '身份核验/签到'],
  ['confidentialityAgreedAt', '保密承诺签署'],
  ['disciplineAgreedAt', '评标纪律确认'],
  ['aiConsentAt', 'AI 辅助声明确认'],
  ['scoreSubmittedAt', '评分提交'],
  ['scoreVerifiedAt', '评分核对'],
  ['reportConfirmedAt', '报告确认'],
  ['leaderCoSignedAt', '评标委员会负责人末签'],
];

/** 纸质文书展示用枚举映射（仅用于渲染进签字包正文，不改变库内枚举键与读侧比对键） */
const CONFIRM_STATUS_LABELS: Record<string, string> = {
  CONFIRMED: '已确认',
  PENDING: '待确认',
  DISPUTED: '有异议',
  EXCEPTION: '异常',
};
const DISPUTE_STATUS_LABELS: Record<string, string> = {
  open: '待答复',
  resolved: '已采纳',
  rejected: '已驳回',
};
const MOTION_TYPE_LABELS: Record<string, string> = {
  invalid_bid: '否决投标表决',
  dispute_resolution: '异议处理表决',
  other: '其他事项表决',
};
const MOTION_STATUS_LABELS: Record<string, string> = {
  open: '发起中',
  voting: '表决中',
  closed: '已结束',
};
const MOTION_RESULT_LABELS: Record<string, string> = {
  approved: '通过',
  rejected: '未通过',
  tie_broken: '平票（由负责人决定）',
  tie_deadlock: '平票未决',
};
const VOTE_LABELS: Record<string, string> = {
  approve: '赞成',
  reject: '反对',
  abstain: '弃权',
};

const confirmStatusLabel = (status: string): string => CONFIRM_STATUS_LABELS[status] ?? status;
const disputeStatusLabel = (status: string): string => DISPUTE_STATUS_LABELS[status] ?? status;
const motionTypeLabel = (type: string): string => MOTION_TYPE_LABELS[type] ?? type;
const motionStatusLabel = (status: string): string => MOTION_STATUS_LABELS[status] ?? status;
const motionResultLabel = (result: string | null): string =>
  result ? (MOTION_RESULT_LABELS[result] ?? result) : '未决';
const voteLabel = (vote: string): string => VOTE_LABELS[vote] ?? vote;

/** 第五节出字：平台内部词换法定词（基线 §4——对外文书用「否决投标」，异议的处理不写「裁决」）。
 *  系统自产的固定说法逐条对应（结果行 disqualifiedReason 的「予以废标」、异议否决记录的
 *  「异议裁决废标：」前缀）；其余来源（主持人手填原因）里出现的「废标」同样换词，事实内容不改写。 */
const REJECTION_WORDING: Array<[RegExp, string]> = [
  [/异议裁决废标/g, '经异议处理否决投标'],
  [/予以废标/g, '予以否决投标'],
  [/按废标处理/g, '作否决投标处理'],
];
const toRejectionWording = (reason: string): string =>
  REJECTION_WORDING.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), reason)
    .replace(/废标/g, '否决投标');

@Injectable()
export class BidSignPacketDocxService {
  private h1(text: string): Paragraph {
    return new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text, bold: true, size: 32 })] });
  }
  private h2(text: string): Paragraph {
    return new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun({ text, bold: true, size: 26 })] });
  }
  private para(text: string, opts?: { italics?: boolean }): Paragraph {
    return new Paragraph({ children: [new TextRun({ text, size: 21, italics: opts?.italics })] });
  }
  /** A-151：章节附注段——一~九节内容后以「附注：」斜体段插入（十节为正文续写，不走此方法） */
  private noteParas(s: SignPacketSnapshot, section: string): Paragraph[] {
    const note = (s.reportNotes ?? []).find(n => n.section === section);
    return note?.content ? [this.para('附注：' + note.content, { italics: true })] : [];
  }
  private kvTable(rows: Array<[string, string]>): Table {
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: rows.map(([k, v]) => new TableRow({
        children: [
          new TableCell({ width: { size: 30, type: WidthType.PERCENTAGE }, children: [this.para(k)] }),
          new TableCell({ width: { size: 70, type: WidthType.PERCENTAGE }, children: [this.para(v)] }),
        ],
      })),
    });
  }
  private headerRow(cells: string[]): TableRow {
    return new TableRow({ children: cells.map(c => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: c, bold: true, size: 21 })] })] })) });
  }
  private traceTable(trace: OperationTrace): Table {
    const rows = TRACE_LABELS.map(([key, label]) => {
      let value = '—';
      if (key === 'identityVerified') {
        const iv = trace.identityVerified;
        if (iv?.at) {
          // 2026-09-18 身份核验 §4.5：留档照 + 遮挡检测结论随留痕表披露（纸面证据自含）
          const meta = (iv.meta ?? {}) as { occlusion?: string; photoAssetId?: string; method?: string };
          // §五.1（2026-11-18）：签到无照时回退配对补拍留档照（含拍摄时间）；遮挡取该照片同源结论
          const pairing = iv.pairingPhoto ?? null;
          const pairingAtText = pairing?.at ? formatBeijingDateTime(pairing.at, 'monthDayMinute') : null;
          const photo = meta.photoAssetId
            ? '留档照 ✓'
            : pairing
              ? `配对补拍留档照 ✓${pairingAtText ? `（${pairingAtText}）` : ''}`
              : meta.method === 'manual_confirm' ? '无留档照（主持人现场确认）' : '无留档照（应急）';
          // 配对照真被展示时才改取配对侧；双无照（off 态应急签到 signInMeta 自带检测结论）回退签到 meta——
          // 评审追修（2026-11-18）：旧版恒取 meta.occlusion，此处不得吞掉应急签到的「遮挡检测未运行」披露
          const ocSource = meta.photoAssetId ? meta.occlusion : pairing ? pairing.occlusion : meta.occlusion;
          const oc = ocSource === 'passed' ? '遮挡检测通过' : ocSource === 'unchecked' ? '遮挡检测未运行' : '';
          const atText = formatBeijingDateTime(iv.at) ?? iv.at;
          value = `${label}：${atText} · ${photo}${oc ? ` · ${oc}` : ''}（IP ${iv.ip ?? '未知'}）`;
        } else {
          value = '—';
        }
        return new TableRow({ children: [new TableCell({ children: [this.para(value)] })] });
      }
      const v = trace[key] as string | null;
      return new TableRow({ children: [new TableCell({ children: [this.para(`${label}：${formatBeijingDateTime(v) ?? '—'}`)] })] });
    });
    return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [this.headerRow(['在线操作留痕（系统记录）']), ...rows] });
  }

  /** 五、否决投标的情况说明——每家一行，被否决必有说明。来源一：快照 invalidBids（buildSnapshot 已并入
   *  只有结果行否决标记的家，如超限价判废）；来源二：渲染层按 results.disqualified 再兜底补一次，
   *  不依赖上游口径；原因出字换法定词。
   *  终审修复（2026-12-16）：按投标人归并——快照里同一家的多条否决记录去重后以「；」拼接成一行
   *  （家序按首次出现）；结果行落在已列出的家里时，只在记录原因全空时才用结果行落列原因补上，
   *  快照里已有该家原因的不叠加重复；结果行自己没有原因时沿用记录里的原因（存量无原因的结果行
   *  不再显示「—」）。 */
  private rejectedBidRows(s: SignPacketSnapshot): Array<[string, string]> {
    const reasonsOf = new Map<string, string[]>();
    const add = (name: string, reason: string | null | undefined): void => {
      const list = reasonsOf.get(name) ?? [];
      if (reason && !list.includes(reason)) list.push(reason);
      reasonsOf.set(name, list);
    };
    for (const b of s.invalidBids) add(b.supplierName, b.reason);
    for (const r of s.results) {
      if (!r.disqualified) continue;
      if (!reasonsOf.has(r.supplierName)) add(r.supplierName, r.disqualifiedReason);
      else if (reasonsOf.get(r.supplierName)!.length === 0) add(r.supplierName, r.disqualifiedReason);
    }
    return Array.from(reasonsOf, ([name, reasons]) => [name, toRejectionWording(reasons.join('；') || '—')]);
  }

  /** 主报告：《暂行规定》第四十二条十项内容 */
  private buildMainReport(s: SignPacketSnapshot): (Paragraph | Table)[] {
    const p = s.project;
    // QP-07（2026-12-14）：四、符合要求的投标一览表只列未被否决的投标人（与 buildSnapshot 双重兜底）
    const rejectedBidRows = this.rejectedBidRows(s);
    const rejectedSuppliers = new Set(rejectedBidRows.map(([name]) => name));
    const qualifiedBids = s.bids.filter(b => !rejectedSuppliers.has(b.supplierName));
    const recommendedResults = s.results.filter(r => r.recommended && !r.disqualified);
    const out: (Paragraph | Table)[] = [
      this.h1('评标报告'),
      this.h2('一、基本情况和数据表'),
      this.kvTable([
        ['项目名称', p.name], ['项目编号', p.projectCode], ['采购方式', p.procurementMethod],
        ['开标时间', formatBeijingDateTime(p.openTime) ?? '—'], ['投标截止时间', formatBeijingDateTime(p.deadline) ?? '—'],
        ['项目范围', p.scope ?? '—'], ['资格要求', p.qualification ?? '—'], ['预算金额', p.budget != null ? `¥${p.budget}` : '—'],
      ]),
      ...this.noteParas(s, '一'),
      this.h2('二、评标委员会成员名单'),
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          this.headerRow(['姓名', '专业', '角色', '分组', '职责', '评标委员会负责人', '招标人代表']),
          ...s.committee.map(e => new TableRow({
            children: [
              new TableCell({ children: [this.para(e.name)] }),
              new TableCell({ children: [this.para(e.major)] }),
              new TableCell({ children: [this.para(e.role)] }),
              new TableCell({ children: [this.para(e.reviewGroup ?? '—')] }),
              new TableCell({ children: [this.para(e.dutyRole ?? '—')] }),
              new TableCell({ children: [this.para(e.isLead ? '是' : '—')] }),
              new TableCell({ children: [this.para(e.isPurchaserRepresentative ? '是' : '—')] }),
            ],
          })),
        ],
      }),
      ...this.noteParas(s, '二'),
      this.h2('三、开标记录'),
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          this.headerRow(['投标人', '投标报价', '工期', '质量目标', '保证金', '开标确认', '开标异议']),
          ...s.openingRecords.map(r => new TableRow({
            // N17（2026-11-20b 复核轮）：增「开标异议」列——异议终态入纸质法定件。
            // F5（递延收口）：三态全覆盖——处置中显事由；答复后（异议已处理-确认/退回）仍显
            // 事由+异议答复说明（handleResult），不再回落 '—'（事由从纸面消失=证据不自含）。
            // 注意：下方分支判定仍比对库内原始 confirmStatus 键，仅开标确认列显示文案做英文枚举映射。
            children: [r.supplierName, r.amount, r.period, r.qualityTarget, r.bondStatus, confirmStatusLabel(r.confirmStatus),
              r.confirmStatus === '供应商提出异议'
                ? (r.objectionReason ? `异议处置中：${r.objectionReason}` : '异议处置中')
                : (r.confirmStatus === '异议已处理-确认' || r.confirmStatus === '异议已处理-退回')
                  ? `曾有异议（${r.confirmStatus}）：${r.objectionReason ?? '—'}${r.handleResult ? ` · 异议答复：${r.handleResult}` : ''}`
                  : '—']
              .map(v => new TableCell({ children: [this.para(v)] })),
          })),
        ],
      }),
      ...this.noteParas(s, '三'),
      this.h2('四、符合要求的投标一览表'),
      ...(qualifiedBids.length
        ? [new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              this.headerRow(['投标人', '投标报价', '工期', '提交时间']),
              ...qualifiedBids.map(b => new TableRow({
                children: [b.supplierName, b.amount, b.period, formatBeijingDateTime(b.submittedAt) ?? '—'].map(v => new TableCell({ children: [this.para(v)] })),
              })),
            ],
          })]
        : [this.para('无。')]),
      ...this.noteParas(s, '四'),
      this.h2('五、否决投标的情况说明'),
      ...(rejectedBidRows.length
        ? [new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [this.headerRow(['投标人', '否决原因']), ...rejectedBidRows.map(([name, reason]) => new TableRow({ children: [name, reason].map(v => new TableCell({ children: [this.para(v)] })) }))],
          })]
        : [this.para('无。')]),
      ...this.noteParas(s, '五'),
      this.h2('六、评标标准、评标方法一览表'),
      // none（直接采购）：0 评分项——「直接采购·不评分」占位段替代零行裸表（spec 2026-10-19 §4.6）
      ...(s.noneEvaluation
        ? [this.para('直接采购·不评分——本项目采用直接采购方式，不设评分项，无评分标准一览。')]
        : [new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              this.headerRow(['类别', '评分项', '满分', '得分点']),
              ...s.scoreStandard.map(it => new TableRow({
                children: [CATEGORY_LABEL[it.category] ?? it.category, it.name, String(it.maxScore), it.points.join('；')].map(v => new TableCell({ children: [this.para(v)] })),
              })),
            ],
          })]),
      ...this.noteParas(s, '六'),
      this.h2('七、经评审的价格或评分比较一览表'),
      // 被否决的家照常列出（排序全貌），末列带否决标注——否则在表里与合格家无异
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          this.headerRow(['排名', '投标人', '总分', '平均分', '投标报价', '推荐', '否决投标']),
          ...s.results.map(r => new TableRow({
            children: [String(r.rank), r.supplierName, String(r.totalScore), String(r.averageScore), r.bidPrice != null ? `¥${r.bidPrice}` : '—', r.recommended ? '推荐中标候选人' : '—', r.disqualified || rejectedSuppliers.has(r.supplierName) ? '是' : '—'].map(v => new TableCell({ children: [this.para(v)] })),
          })),
        ],
      }),
      ...this.noteParas(s, '七'),
      this.h2('八、经评审的投标人排序与推荐的中标候选人名单（含签订合同前要处理的事宜）'),
      // none：结果行 totalScore=0（0 记录聚合的设计态）——推荐行不以「总分 0」回显，按不评分口径
      ...recommendedResults.map(r => this.para(
        s.noneEvaluation
          ? `第 ${r.rank} 名：${r.supplierName}（直接采购·不评分）`
          : `第 ${r.rank} 名：${r.supplierName}（总分 ${r.totalScore}）`,
      )),
      ...(recommendedResults.length === 0 ? [this.para('无。')] : []),
      // 标题载明「签订合同前要处理的事宜」而系统没有对应字段：本节附注留空时写明「无」，
      // 主持人可在报告附注（八）里记入事宜，届时以「附注：」段呈现在此、不再另写「无」
      ...((s.reportNotes ?? []).some(n => n.section === '八' && n.content)
        ? []
        : [this.para('签订合同前要处理的事宜：无。')]),
      ...this.noteParas(s, '八'),
      this.h2('九、澄清、说明、补正事项纪要'),
      ...(s.clarifications.length
        ? s.clarifications.map(c => this.para(`${c.supplierName} 问：${c.question}\n答：${c.reply ?? '（待回复）'}`))
        : [this.para('无。')]),
      ...this.noteParas(s, '九'),
      this.h2('十、评标过程其他说明'),
      // A-151：十节附注正文续写——默认首句保留，用户句接续，签字生效句+评标委员会负责人末签不动；无附注时即原硬编码全句
      this.para(
        '本报告由系统根据评标过程数据自动生成；'
        + ((s.reportNotes ?? []).find(n => n.section === '十')?.content ?? '')
        + '全体评标委员会成员在本报告签字页签字后生效。评标委员会负责人末签：' + (formatBeijingDateTime(s.leaderCoSignedAt) ?? '—')),
    ];
    return out;
  }

  /** 签字页：评标委员会成员声明 + 全员签字栏（每成员栏含在线操作留痕小表） */
  private buildSignaturePage(s: SignPacketSnapshot): (Paragraph | Table)[] {
    const out: (Paragraph | Table)[] = [
      new Paragraph({ pageBreakBefore: true, children: [new TextRun({ text: '签字页', bold: true, size: 32 })] }),
      this.h2('评标委员会成员声明'),
      ...DECLARATION_LINES.map(l => this.para(l)),
      this.h2('评标委员会成员签字栏'),
    ];
    for (const e of s.committee) {
      const sheet = s.expertSheets.find(x => x.expertId === e.expertId);
      out.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          this.headerRow(['姓名', '职称/专业', '工作单位', '签字', '日期']),
          new TableRow({ children: [e.name, e.major, '（见专家库）', '　　　　　　', '　　年　月　日'].map(v => new TableCell({ children: [this.para(v)] })) }),
          new TableRow({ children: [new TableCell({ columnSpan: 5, children: [this.traceTable(sheet?.trace ?? ({} as OperationTrace))] })] }),
        ],
      }));
      out.push(this.para(''));
    }
    return out;
  }

  /** 个人评分确认表（每正选专家一张）：逐供应商逐项分数 + 得分点 + 留痕 + 签字栏 */
  private buildExpertSheets(s: SignPacketSnapshot): (Paragraph | Table)[] {
    const out: (Paragraph | Table)[] = [];
    for (const sheet of s.expertSheets) {
      out.push(new Paragraph({ pageBreakBefore: true, children: [new TextRun({ text: `个人评分确认表 — ${sheet.name}（${sheet.role}）`, bold: true, size: 28 })] }));
      // none（直接采购）：不设评分项——「直接采购·不评分」占位替代空评分表/得分点裁定表；
      // 核对留痕（traceTable 含评分核对 verifiedAt）与签章照常（spec 2026-10-19 §4.6）
      if (sheet.noneEvaluation) {
        out.push(this.para('直接采购·不评分——本项目采用直接采购方式，不设评分项，无个人评分记录。'));
        out.push(this.traceTable(sheet.trace));
        out.push(this.para('本人确认：本项目为直接采购、不评分；以上在线操作留痕与核对记录均为本人亲为，与系统记录一致。'));
      } else {
        out.push(new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [
            this.headerRow(['投标人', '评分项', '类别', '得分', '通过', '备注']),
            ...sheet.rows.map(r => new TableRow({
              children: [r.supplierName, r.scoreItemName, CATEGORY_LABEL[r.category] ?? r.category, String(r.score), r.passed == null ? '—' : r.passed ? '通过' : '不通过', r.reason ?? ''].map(v => new TableCell({ children: [this.para(v)] })),
            })),
          ],
        }));
        out.push(this.h2('得分点裁定'));
        out.push(new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [
            this.headerRow(['得分点', '投标人', '裁定', '得分']),
            ...sheet.pointDecisions.map(d => new TableRow({
              children: [d.pointName, d.supplierName, d.checked ? '符合' : '不符合', String(d.awardedScore)].map(v => new TableCell({ children: [this.para(v)] })),
            })),
          ],
        }));
        out.push(this.traceTable(sheet.trace));
        out.push(this.para('本人确认：以上分数、得分点裁定及在线操作留痕均为本人亲为，与系统记录一致。'));
      }
      out.push(this.kvTable([['签字', ''], ['日期', '　　年　月　日']]));
    }
    return out;
  }

  private buildDisputesAndMotions(s: SignPacketSnapshot): (Paragraph | Table)[] {
    const out: (Paragraph | Table)[] = [
      new Paragraph({ pageBreakBefore: true, children: [new TextRun({ text: '附：异议答复记录、澄清纪要、评标委员会表决结论', bold: true, size: 28 })] }),
      this.h2('异议答复记录'),
      ...(s.disputes.length
        // N17：异议答复段补答复人/时间（原仅回流包有——纸质法定件证据自含）
        ? s.disputes.map(d => this.para(`[${disputeStatusLabel(d.status)}] ${d.expertName}：${d.title} — ${d.content}${d.response ? `\n异议答复：${d.response}${d.resolvedBy ? `（${d.resolvedBy} · ${formatBeijingDateTime(d.resolvedAt) ?? '—'}）` : ''}` : ''}`))
        : [this.para('无。')]),
      this.h2('澄清纪要'),
      ...(s.clarifications.length
        ? s.clarifications.map(c => this.para(`${formatBeijingDateTime(c.createdAt) ?? c.createdAt} ${c.supplierName} 问：${c.question}${c.reply ? `\n答：${c.reply}` : '（待回复）'}`))
        : [this.para('无。')]),
      this.h2('评标委员会表决结论'),
      ...(s.motions.length
        // N15：表决类型前缀 + 逐票表决理由（记名理由入法定件；枚举转法定中文）
        ? s.motions.map(m => this.para(`[${m.type ? `${motionTypeLabel(m.type)}/` : ''}${motionStatusLabel(m.status)}/${motionResultLabel(m.result)}] ${m.title}${m.description ? ` — ${m.description}` : ''}；表决：${m.votes.map(v => `${v.expertName}：${voteLabel(v.vote)}${v.reason ? `（${v.reason}）` : ''}`).join('，') || '无'}`))
        : [this.para('无。')]),
    ];
    return out;
  }

  /** 《不同意见书》模板页（条例第五十三条第二款：拒绝签字须书面说明不同意见和理由，否则视为同意）——随签字包打印，拒签成员当场手写签名，扫描经「回传签字扫描件」归档 */
  private buildDissentTemplate(s: SignPacketSnapshot): (Paragraph | Table)[] {
    const handwritingArea = new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [new TableRow({
        children: [new TableCell({
          width: { size: 100, type: WidthType.PERCENTAGE },
          children: Array.from({ length: 14 }, () => new Paragraph({ children: [new TextRun({ text: '' })], spacing: { line: 400, lineRule: 'exact' } })),
        })],
      })],
    });
    return [
      new Paragraph({ pageBreakBefore: true, children: [new TextRun({ text: '不同意见书（模板）', bold: true, size: 30 })] }),
      this.kvTable([
        ['项目名称', s.project.name], ['项目编号', s.project.projectCode],
        ['成员姓名', '　　　　'], ['专业／角色', '　　　　'],
      ]),
      this.para('依据《中华人民共和国招标投标法实施条例》第五十三条第二款：对评标结果有不同意见的评标委员会成员应当以书面形式说明其不同意见和理由，评标报告应当注明该不同意见。评标委员会成员拒绝在评标报告上签字又不书面说明其不同意见和理由的，视为同意评标结果。'),
      this.h2('不同意见和理由（由评标委员会成员本人书写）'),
      handwritingArea,
      this.kvTable([['成员签名', '　　　　　　'], ['日期', '　　　　年　　月　　日']]),
      this.para('注：本页随签字包打印。如有评标委员会成员拒绝签字，请其当场手写不同意见和理由并签名；扫描件经「回传签字扫描件」上传归档（文件名含成员姓名）。'),
    ];
  }

  /** 核验记录表（2026-09-18 身份核验 §4.5 签字包监督附件）：全专家 × 登录方式 × 留档照 × 检测结论 × 时间/IP */
  private buildVerificationRecords(s: SignPacketSnapshot): (Paragraph | Table)[] {
    const methodLabel = (m: string | null | undefined, reason?: string) =>
      m === 'off_mode' ? '应急（无照片）'
        : m === 'manual_confirm' ? `主持人现场确认${reason ? `（${reason}）` : ''}`
          : m ? '身份证号登录 + 留档照' : '未记录';
    const header = ['专家姓名', '角色', '签到状态', '签到时间', '登录/核验方式', '遮挡检测', '留档照', '签到 IP'];
    const rows = s.committee.map(e => {
      const meta = (e.signInMeta ?? {}) as { timestamp?: string; method?: string; occlusion?: string; photoAssetId?: string; reason?: string };
      const oc = meta.occlusion === 'passed' ? '通过' : meta.occlusion === 'unchecked' ? '未运行' : '—';
      // §五.1（2026-11-18）配对留档照：签到照 > 配对照 > 无照（槽位制，与 :3007 矩阵同口径，无 assetId 比较）；
      // 配对侧检测结论内嵌留档照格（纸面无 hover——矩阵缩略图 title 的纸面等价物），遮挡检测列恒签到侧
      const pairing = e.transferPhotoAssetId ? { at: e.transferPhotoAt ?? null, occlusion: e.transferPhotoOcclusion ?? null } : null;
      const pairingTime = pairing?.at ? formatBeijingDateTime(pairing.at, 'monthDayMinute') ?? '' : '';
      const pairingOc = pairing?.occlusion === 'passed' ? ' · 检测通过' : pairing?.occlusion === 'unchecked' ? ' · 检测未运行' : '';
      const photoCell = meta.photoAssetId
        ? pairing ? '有（签到+配对补拍）' : '有（存档）'
        : pairing
          ? `有（配对补拍${pairingTime ? ` ${pairingTime}` : ''}${pairingOc}）`
          : meta.method === 'manual_confirm' ? '无（主持人确认）' : e.signedIn && meta.timestamp ? '无（应急）' : '—';
      return new TableRow({
        children: header.map((_, i) => {
          let text = '—';
          switch (i) {
            case 0: text = e.name; break;
            case 1: text = e.role; break;
            case 2: text = e.signedIn ? '已签到' : '未签到'; break;
            case 3: text = formatBeijingDateTime(meta.timestamp) ?? '—'; break;
            case 4: text = methodLabel(meta.method, meta.reason); break;
            case 5: text = oc; break;
            case 6: text = photoCell; break;
            case 7: text = e.signInIp ?? '—'; break;
          }
          return new TableCell({ children: [this.para(text)] });
        }),
      });
    });
    return [
      new Paragraph({ pageBreakBefore: true, children: [new TextRun({ text: '评标专家身份核验记录表', bold: true, size: 30 })] }),
      this.para('本表为签到证据汇总：留档照原图由系统存档并随评标档案归档；「遮挡检测」为拍摄时的画面完整性判定（检测非识别，不进行人脸比对）。'),
      // §五.1（2026-11-18）：配对补拍脚注条件渲染——无配对数据的旧快照渲染与现状一致
      ...(s.committee.some(e => e.transferPhotoAssetId)
        ? [this.para('「配对补拍」留档照为专家平板配对时拍摄，与签到留档照按同一规则存档。')]
        : []),
      new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [this.headerRow(header), ...rows] }),
      ...(s.verifyEvents && s.verifyEvents.length > 0
        ? [
          this.h2('核验事件（异常/转人工核验/替换留痕）'),
          ...s.verifyEvents.map(ev =>
            this.para(`${formatBeijingDateTime(ev.time) ?? ev.time} · ${ev.action} · ${ev.target} · ${ev.result}`)),
        ]
        : []),
    ];
  }

  /** 组装全部子块（公开以便测试直接断言内容；generateDocument 内部消费） */
  buildChildren(s: SignPacketSnapshot): (Paragraph | Table)[] {
    return [
      ...this.buildMainReport(s),
      ...this.buildSignaturePage(s),
      ...this.buildExpertSheets(s),
      ...this.buildDisputesAndMotions(s),
      ...this.buildDissentTemplate(s),
      ...this.buildVerificationRecords(s),
    ];
  }

  /** 快照 → docx Buffer */
  async generateDocument(s: SignPacketSnapshot): Promise<Buffer> {
    const doc = new Document({
      sections: [{ properties: {}, children: this.buildChildren(s) }],
      styles: { default: { document: { run: { font: 'SimSun', size: 21 } } } },
    });
    return Packer.toBuffer(doc);
  }
}
