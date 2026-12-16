'use client';

import React, { useEffect, useState, useMemo } from 'react';
import { enterOpeningRecord, resolveOpeningDispute, getOpeningSessionTime, getOpeningDraft, completeOpening, startOpening, acceptSupplierDanger, overrideDispute, pauseOpening, resumeOpening, decryptOuter, decryptAdjudge, listBondLedger, upsertBondLedger, removeBondLedger, type BondLedgerRow, type DecryptAdjudgeAttribution, type DecryptOuterResult, type DecryptOuterDetail, type OpeningFieldDef } from '@/lib/api';
import type { BidProjectDetail } from '@/lib/types';
import { amountUnitOnOpen } from '@/lib/opening-amount-unit';
import StartOpeningDialog from '@/components/start-opening-dialog';
import AdjudicateDialog, { type AdjudgeMode } from '@/components/adjudicate-dialog';
import {
  Unlock, Clock, Shield, CheckCircle, AlertTriangle, ExternalLink,
  Volume2, Zap, Loader, LoaderCircle, FileText, RotateCcw, PencilLine, Lock, Gavel,
  Eye, ShieldCheck } from "lucide-react";
import { DECRYPT_LABEL, BOND_STATUS_OPTIONS, deriveOpeningSessionStatus, deriveOpeningStageStep, evaluateBondCompliance, tenderDocumentLabel, bidDocumentLabel } from '@water-erp/shared';
import { toast } from 'sonner';
import { ExchangeDrawer } from '@/components/bid/exchange-drawer';
import { portalURL } from '@water-erp/config';
import { useBidUser } from '@/hooks/use-bid-user';
import { useConfirm } from '@/components/use-confirm';
import { NeuSelect } from '@/components/neu-select';
import { userFacingMessage } from '@water-erp/client';
// 注：开标记录签字卡在「评标签字」tab（评标结束一次性办理的运营口径），本组件不再渲染

/** cgzxui 裸面板——无边框玻璃静态卡 */
function Card({ className = '', children }: { className?: string; children: React.ReactNode }) {
  return <section className={`neu-card-static overflow-hidden ${className}`}>{children}</section>;
}

// 解密状态徽标：类驱动配色（无内联 hex / style）
const decryptColors: Record<string, { cls: string }> = {
  PENDING: { cls: 'text-[var(--warning)] bg-[oklch(0.78_0.12_83_/_0.16)]' },
  RUNNING: { cls: 'text-[var(--accent-strong)] bg-[oklch(0.62_0.16_251_/_0.14)]' },
  SUCCESS: { cls: 'text-[var(--success)] bg-[oklch(0.71_0.11_164_/_0.16)]' },
  DANGER: { cls: 'text-[var(--danger)] bg-[oklch(0.66_0.175_27_/_0.16)]' },
};

// #79（2026-11-12 用户裁定 A 案）：步 0 改「待开标」——大厅可见时（OPENING 起）截标已完成，
// 「投递中」在现场语义失真；ABORTED 终局变体「流标」（danger 色，与共享包 STAGE_LABEL 同名）——
// 流标非完成，旧并到「已完成」是为避开「投递中脉动」的历史权宜（步 0 语义修正后该权宜不再必要）。
const STAGES = ['待开标', '解密中', '确认中', '已完成'] as const;
const STAGES_FAILED = ['待开标', '解密中', '确认中', '流标'] as const;

/** 双信封轨判据（阶段2.5 收口：dual-v2|dual-v3 同走新轨——旧轨主持端代解密 decryptSupplier 已于 2026-10-14 剪除） */
const isDualTrack = (v?: string | null): boolean => v === 'dual-v2' || v === 'dual-v3';
/** dual-v3 专属：唱标值来自加密承诺（fieldsCommit），主持人只读核对。dual-v2 仍人工录入+MISMATCH 闸门
 *  （2eff49ee 自述「legacy/dual-v2 轨完全不变」——2026-11-05 审计发现只读/徽标误扩到 isDualTrack，此处收窄） */
const isDualV3 = (v?: string | null): boolean => v === 'dual-v3';

/** decrypt-outer 批量聚合形状判别（批量：details 数组 + total/success/skipped/failed 计数） */
type DecryptOuterBatch = { total: number; success: number; skipped: number; failed: number; details: DecryptOuterDetail[] };
function isDecryptOuterBatch(r: DecryptOuterResult): r is DecryptOuterBatch {
  return 'details' in r && Array.isArray((r as DecryptOuterBatch).details);
}

// 保证金状态选项 BOND_STATUS_OPTIONS 从 @water-erp/shared 导入（单一来源，原前端镜像已删）

/* A-113：唱标字段动态渲染 */

/** 法定四键（与后端 opening-field-config.util.ts STATUTORY_OPENING_KEYS 镜像） */
const STATUTORY_KEYS = ['amount', 'period', 'qualityTarget', 'bondStatus'] as const;
type StatutoryKey = (typeof STATUTORY_KEYS)[number];
const isStatutoryKey = (key: string): key is StatutoryKey => (STATUTORY_KEYS as readonly string[]).includes(key);

/**
 * 默认四字段兜底——后端 DEFAULT_OPENING_FIELDS 的前端镜像（后端为权威源，两端同步改）。
 * draft.fieldConfig 缺失/为空（历史响应未带）时兜底渲染，保证默认态与既有渲染零漂移。
 */
const FALLBACK_FIELDS: readonly OpeningFieldDef[] = [
  { key: 'amount', label: '报价', type: 'text', required: true, prefillFrom: 'amount' },
  { key: 'period', label: '工期', type: 'text', required: true, prefillFrom: 'period' },
  { key: 'qualityTarget', label: '质量承诺', type: 'text', required: true, prefillFrom: 'qualityTarget' },
  { key: 'bondStatus', label: '保证金', type: 'select', options: [...BOND_STATUS_OPTIONS], required: true, prefillFrom: 'bondStatus' },
];

/** 项目配置解析（与后端 resolveOpeningFieldConfig 同语义）：fields 非空数组 → 用之，否则默认四字段。 */
function resolveOpeningFields(cfg?: { fields?: unknown } | null): OpeningFieldDef[] {
  const fields = Array.isArray(cfg?.fields) && cfg.fields.length > 0 ? (cfg.fields as OpeningFieldDef[]) : FALLBACK_FIELDS;
  return [...fields];
}

/** A-113：开标记录表单元格——法定四键沿用既有渲染（金额等宽加粗/保证金配色），动态列取 customFields。 */
function renderRecordCell(
  f: OpeningFieldDef,
  r: { amount: string; period: string; qualityTarget: string; bondStatus: string; customFields?: Record<string, string> | null; amountUnit?: string | null },
) {
  switch (f.key) {
    case 'amount':
      // dual-v2 报价以万元入库：带单位标记时直出「万元」，避免裸数字被读成「元」；空值兜底同其余列
      return <td key={f.key} className="px-5 py-3 font-mono font-bold tracking-tight text-[color:var(--foreground)]">{r.amountUnit === '万元' && r.amount ? `${r.amount} 万元` : r.amount || '—'}</td>;
    case 'period':
      return <td key={f.key} className="px-5 py-3 text-[color:var(--muted-foreground)]">{r.period || '—'}</td>;
    case 'qualityTarget':
      return <td key={f.key} className="px-5 py-3 text-[color:var(--muted-foreground)]">{r.qualityTarget || '—'}</td>;
    case 'bondStatus':
      return (
        <td key={f.key} className={`px-5 py-3 text-[13px] font-bold ${r.bondStatus === '已缴纳' || r.bondStatus === '保函有效' ? 'text-[var(--success)]' : r.bondStatus === '未缴纳' || r.bondStatus === '异常' ? 'text-[var(--danger)]' : 'text-[color:var(--muted-foreground)]'}`}>
          {r.bondStatus || '—'}
        </td>
      );
    default:
      return <td key={f.key} className="px-5 py-3 text-[color:var(--muted-foreground)]">{r.customFields?.[f.key] || '—'}</td>;
  }
}

/* Ring Countdown（浅色 cgzxui：data-urgent 驱动配色） */
function RingCountdown({ remaining, big }: { remaining: number; big?: boolean }) {
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  const pct = Math.min(1, remaining / (60 * 30)); // 30-min window baseline
  const radius = big ? 47 : 37;
  const cx = big ? 50 : 40;
  const circumference = 2 * Math.PI * radius;
  const dash = circumference * pct;
  const urgent = remaining <= 60 ? 'danger' : remaining <= 300 ? 'warn' : 'ok';
  const size = big ? 100 : 80;
  const fontSize = big ? 'text-2xl' : 'text-lg';
  const labelSize = big ? 'text-[10px]' : 'text-[9px]';
  return (
    <div className={`relative inline-flex items-center justify-center ${big ? 'h-[100px] w-[100px] scale-125' : 'h-[80px] w-[80px]'}`}>
      <svg width={size} height={size} className="absolute inset-0 -rotate-90 overflow-visible">
        <circle cx={cx} cy={cx} r={radius} fill="none" strokeWidth={6} className="bid-ring-track" />
        <circle cx={cx} cy={cx} r={radius} fill="none" strokeWidth={6}
          strokeDasharray={`${dash} ${circumference}`} strokeLinecap="round"
          data-urgent={urgent} className="bid-ring-fg transition-all duration-1000" />
      </svg>
      <div className="relative z-10 flex flex-col items-center">
        <div data-urgent={urgent} className={`bid-ring-num font-mono font-black tracking-tight ${fontSize} ${urgent === 'danger' ? 'animate-pulse' : ''}`}>
          {String(mins).padStart(2, '0')}:{String(secs).padStart(2, '0')}
        </div>
        <div className={`${labelSize} uppercase tracking-widest text-[color:var(--muted-foreground)]`}>剩余</div>
      </div>
    </div>
  );
}

/* Stage Stepper（浅色新拟态分段；failed=流标终局——末位换「已流标」danger 态） */
function StageStepper({ step, failed }: { step: number; failed?: boolean }) {
  const stages = failed ? STAGES_FAILED : STAGES;
  const lastIdx = stages.length - 1;
  return (
    <div className="flex items-center gap-1">
      {stages.map((label, i) => (
        <div key={label} className="flex items-center gap-1">
          <div className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-bold transition-all duration-500 ${
            i === step ? (failed && i === lastIdx
              ? 'bg-[oklch(0.94_0.05_27)] text-[color:var(--danger)] shadow-[inset_2px_2px_5px_oklch(0.5_0.05_27_/_0.18),inset_-2px_-2px_5px_oklch(1_0_0_/_0.6)]'
              : 'bg-[oklch(0.92_0.012_258)] text-[color:var(--foreground)] shadow-[inset_2px_2px_5px_oklch(0.55_0.03_258_/_0.18),inset_-2px_-2px_5px_oklch(1_0_0_/_0.6)]') :
            i < step ? 'text-[color:var(--accent-strong)]' : 'text-[color:var(--muted-foreground)] opacity-50'
          }`}>
            {i < step ? <CheckCircle size={11} /> : i === step ? <span className={`h-2 w-2 animate-pulse rounded-full ${failed && i === lastIdx ? 'bg-[var(--danger)]' : 'bg-[var(--accent-strong)]'}`} /> : <span className="h-2 w-2 rounded-full bg-[oklch(0.8_0.02_258)]" />}
            {label}
          </div>
          {i < lastIdx && <span className="h-px w-4 bg-[oklch(0.8_0.02_258)]" />}
        </div>
      ))}
    </div>
  );
}

export function OpeningHall({ project, onRefresh }: { project: BidProjectDetail; onRefresh: () => void }) {
  // 受控展示组件：project 数据与实时事件由工作区页（page.tsx）持有并经 props 下传；
  // 本组件只保留开标执行交互态，写操作成功后调 onRefresh() 触发页级 refetch。
  const projectId = project.id;
  // 「前往采购管理工作台」跳转仅对能实际操作 :3005 的角色有意义——bid_host 登 :3005
  // 按 PORTAL_ROLE_PRIORITY.web 解析为 bid_host、采购功能 403，按钮对现场主持人是死链（分工告知文本保留）
  // L2：解密/一键解密(decrypt-all)/解外层/归因裁决/重新封标/暂停恢复等后端收口 AssignedHostGuard——
  // 2026-10-15 起主持人候选=项目公司内员工（bid_host/leader/staff），现场执行权跟随「指派」而非角色：
  // canHost = admin 或本项目被指派主持人本人；未被指派者对应按钮不渲染（可见即点、点了 403）
  const me = useBidUser();
  const canGoWeb = me?.role !== 'bid_host';
  const canHost = me?.role === 'admin' || (!!me?.id && project.assignedHostUser?.id === me.id);
  const [startOpen, setStartOpen] = useState(false);
  const [decrypting, setDecrypting] = useState<Set<string>>(new Set());
  const [inlineDispute, setInlineDispute] = useState<string | null>(null);
  const [disputeHandleResult, setDisputeHandleResult] = useState('');
  const [disputeHandleConfirm, setDisputeHandleConfirm] = useState<'confirmed' | 'rejected' | null>(null);
  const [disputeSubmitting, setDisputeSubmitting] = useState(false); // M9：防双击 + 失败态按钮锁
  const [handingOver, setHandingOver] = useState(false); // T9：完成开标·移交按钮防双击
  const [recordEntry, setRecordEntry] = useState<{ bidSupplierId: string; supplierName: string; reentry?: boolean; readOnly?: boolean } | null>(null);
  const [recordDraft, setRecordDraft] = useState<{
    amount: string; period: string; qualityTarget: string; bondStatus: string;
    /** dual-v2 预填报价单位（万元）——录入表单 label/占位符随轨道口径，杜绝「表单标元、预填万元」错位 */
    amountUnit: string | null;
    /** A-104：到账台账比对结论（null=项目不要求保证金/早期守卫，不渲染提示） */
    bondCompliance: { issues: { field: string; message: string }[] } | null;
    /** A-113：本项目唱标字段配置（draft 拉取前为空 → 消费处 FALLBACK_FIELDS 兜底） */
    fieldConfig: OpeningFieldDef[];
    /** A-113：动态字段值（非法定键；重录时预填既有记录回读值） */
    customFields: Record<string, string>;
    /** 附加唱标项是否来自供应商加密承诺（true = 只读公布，false = 存量旧信封回退手填） */
    customFieldsReadOnly: boolean;
  }>({ amount: '', period: '', qualityTarget: '', bondStatus: '', amountUnit: null, bondCompliance: null, fieldConfig: [], customFields: {}, customFieldsReadOnly: false });
  const [bidBondAssetId, setBidBondAssetId] = useState<string | null>(null);
  const [recordEntryLoading, setRecordEntryLoading] = useState(false);
  const [recordDraftLoadFailed, setRecordDraftLoadFailed] = useState(false);
  const [serverTimeOffset, setServerTimeOffset] = useState(0);
  const [resuming, setResuming] = useState(false);
  // DANGER 兜底：重新封标（从系统内原始明文恢复）
  // 双信封 v2（T17）：解外层 / 归因裁决
  const [outerDecrypting, setOuterDecrypting] = useState<Set<string>>(new Set());
  const [bulkOuterDecrypting, setBulkOuterDecrypting] = useState(false);
  // 解外层进度反馈（2026-11-05 手测回修）：服务端解 100-250MB 外层约 1-2 分钟/家，
  // 原先只有按钮文字翻转、无任何耗时提示——批量改为客户端逐家串行调单家端点，进度可见
  const [bulkProgress, setBulkProgress] = useState<{ idx: number; total: number } | null>(null); // 批量进度（第 idx+1 家 / 共 total 家）
  const [bulkCurrent, setBulkCurrent] = useState<string | null>(null); // 批量当前正在处理的供应商名（提示行展示）
  const [decryptElapsed, setDecryptElapsed] = useState(0); // 解外层已耗时（秒）——行级按钮「解外层中 45s」计时源
  const [adjudgeTarget, setAdjudgeTarget] = useState<{ id: string; name: string; mode: AdjudgeMode } | null>(null);
  const [adjudgeSubmitting, setAdjudgeSubmitting] = useState(false);
  // A-102/104：保证金到账台账（主持人面板；bondRequired 项目 OPENING 阶段）
  const [bondLedger, setBondLedger] = useState<BondLedgerRow[]>([]);
  const [bondLedgerLoading, setBondLedgerLoading] = useState(false);
  const [bondLedgerError, setBondLedgerError] = useState<string | null>(null);
  const [bondLedgerForm, setBondLedgerForm] = useState({ supplierName: '', amount: '', arrivedAt: '', account: '', payMethod: '', note: '' });
  const [bondLedgerSubmitting, setBondLedgerSubmitting] = useState(false);
  const [bondLedgerDeleting, setBondLedgerDeleting] = useState<Set<string>>(new Set());

  /** 收尾：统一原因弹窗（定性异常/暂停开标/接受解密失败三处共用，替代裸 prompt） */
  const [reasonDialog, setReasonDialog] = useState<{ title: string; placeholder: string; minLen?: number; submitLabel: string; description?: string; onSubmit: (reason: string) => Promise<void> } | null>(null);
  const [reasonText, setReasonText] = useState('');
  const [reasonBusy, setReasonBusy] = useState(false);
  // confirm 普查专批：不可逆/高后果操作统一受控确认弹窗（与 reasonDialog 并存，互不干扰）
  const { confirm, dialog } = useConfirm();

  // Esc 关闭原因弹窗（提交中不响应，防误关丢稿）
  useEffect(() => {
    if (!reasonDialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !reasonBusy) { setReasonDialog(null); setReasonText(''); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [reasonDialog, reasonBusy]);

  // 解外层耗时秒表：以「当前解密中的第一家」为键——批量串行逐家推进时换家自动清零重计，
  // 全部结束（集合空）归零。批量端点保持服务端原样（本次仅客户端改走逐家串行单家调用）
  const outerDecryptingFirst = outerDecrypting.size > 0 ? [...outerDecrypting][0] : null;
  useEffect(() => {
    if (!outerDecryptingFirst) { setDecryptElapsed(0); return; }
    setDecryptElapsed(0);
    const timer = setInterval(() => setDecryptElapsed(s => s + 1), 1000);
    return () => clearInterval(timer);
  }, [outerDecryptingFirst]);

  // 双信封 v2（T17）：解外层（单家/批量，§5.2）
  const handleDecryptOuter = async (sid: string) => {
    setOuterDecrypting(prev => new Set(prev).add(sid));
    try {
      const res = await decryptOuter(project.id, sid);
      if (isDecryptOuterBatch(res)) {
        // 单家路径正常不返回批量形状；防御性处理（后端契约变更时仍可读）
        toast.info(`解外层完成：成功 ${res.success} · 跳过 ${res.skipped} · 失败 ${res.failed}`);
      } else if ('skipped' in res) {
        toast.info('外层此前已解密，无需重复');
      } else if (res.success) {
        toast.success(`外层解密成功（${res.roles.length} 个密封件）`);
      } else {
        toast.error(`${res.error ?? '解外层失败'}`);
      }
      onRefresh();
    } catch (e: any) {
      toast.error(userFacingMessage(e, '解外层失败'));
      onRefresh();
    } finally {
      setOuterDecrypting(prev => { const n = new Set(prev); n.delete(sid); return n; });
    }
  };

  /** 批量解外层（2026-11-05 改逐家串行单家调用，服务端批量端点不动）：单次批量请求期间
   *  无任何进度可见——改客户端循环后按钮显「第 x/n 家」、提示行显当前供应商名、行级秒表照跑；
   *  单家失败不中断后续（与原批量端点逐家串行+明细聚合同语义），末尾汇总成功/跳过/失败计数 */
  const handleBulkDecryptOuter = async () => {
    if (bulkOuterDecrypting) return;
    // 剔除已在单家解密在途的行（评审 Minor）：否则批量迭代的 finally 会删掉别家 handler
    // 持有的在途标记（Set 去重后 add 是 no-op、delete 却 unconditional）——单家请求仍在跑时
    // 行级 spinner 提前消失、按钮解禁，再点即重复解密；在途家由其原 handler 自行收尾
    const targets = [...dualOuterPending].filter(s => !outerDecrypting.has(s.id));
    if (targets.length === 0) return;
    setBulkOuterDecrypting(true);
    const counts = { success: 0, skipped: 0, failed: 0 };
    try {
      for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        setBulkProgress({ idx: i, total: targets.length });
        setBulkCurrent(s.supplierName);
        setOuterDecrypting(prev => new Set(prev).add(s.id));
        try {
          const res = await decryptOuter(project.id, s.id);
          if (isDecryptOuterBatch(res)) {
            // 单家路径正常不返回批量形状；防御性按聚合计数（后端契约变更时仍可读）
            counts.success += res.success; counts.skipped += res.skipped; counts.failed += res.failed;
          } else if ('skipped' in res) {
            counts.skipped += 1;
          } else if (res.success) {
            counts.success += 1;
          } else {
            counts.failed += 1;
            toast.error(`${s.supplierName}：${res.error ?? res.code ?? '解外层失败'}`);
          }
        } catch (e: any) {
          counts.failed += 1;
          toast.error(`${s.supplierName}：${userFacingMessage(e, '解外层失败')}`);
        } finally {
          setOuterDecrypting(prev => { const n = new Set(prev); n.delete(s.id); return n; });
        }
        onRefresh();
      }
      toast.success(`解外层完成：成功 ${counts.success} · 跳过 ${counts.skipped} · 失败 ${counts.failed}`);
    } finally {
      setBulkOuterDecrypting(false);
      setBulkProgress(null);
      setBulkCurrent(null);
      onRefresh();
    }
  };

  // 双信封 v2（T17）：归因裁决（§5.5）
  const openAdjudge = (s: { id: string; supplierName: string }, mode: AdjudgeMode) => {
    // C2（第四波）：行级禁用后防切换竞态——提交中不开新对话框（完成回调会 setAdjudgeTarget(null)
    // 清掉新开的框）；提交期间其余按钮已可点（仅目标行禁用）
    if (adjudgeSubmitting) return;
    setAdjudgeTarget({ id: s.id, name: s.supplierName, mode });
  };

  const handleAdjudge = async (attribution: DecryptAdjudgeAttribution, reason: string) => {
    if (!adjudgeTarget || adjudgeSubmitting) return;
    setAdjudgeSubmitting(true);
    try {
      await decryptAdjudge(project.id, { supplierId: adjudgeTarget.id, attribution, reason });
      if (attribution === 'RESET_PENDING') {
        toast.success('已重置解密机会，供应商可在窗口内重新解密');
      } else if (attribution === 'BIDDER') {
        toast.success('已裁决：投标人责任（视为撤销）');
      } else {
        toast.success('已裁决：平台责任（视为撤回）');
      }
      setAdjudgeTarget(null);
      onRefresh();
    } catch (e: any) {
      // RESET_PENDING 且窗口已关：后端 409 DECRYPT_WINDOW_CLOSED——提示先延长窗口
      if (e?.code === 'DECRYPT_WINDOW_CLOSED') {
        toast.error('解密窗口已关闭，请先延长解密窗口再重置解密机会');
      } else if (e?.code === 'NOT_UNKNOWN') {
        // 惰性归因已在请求内先行执行（如矩阵行 3 自动落 BIDDER）——刷新呈现终局
        toast.error(userFacingMessage(e, '该供应商无需裁决'));
        setAdjudgeTarget(null);
        onRefresh();
      } else {
        toast.error(userFacingMessage(e, '裁决失败'));
      }
    } finally {
      setAdjudgeSubmitting(false);
    }
  };

  // 每秒驱动重渲染，让倒计时圆环/MM:SS 实时跳动（remaining 依赖 now 重新计算）
  const [now, setNow] = useState(() => Date.now());

  // Sync server time for authoritative countdown
  // O7：授时重拉改键控（窗口止点|暂停态）——原依赖 openingSession 对象引用，
  // 任何无关刷新（评分事件等）都会重拉；仅窗口经「延长 +15分钟」或暂停/恢复变化时才需重新对时
  const sessionTimeKey = project?.openingSession
    ? `${project.openingSession.decryptWindowEnd}|${project.openingSession.pausedAt ?? ''}`
    : '';
  useEffect(() => {
    if (!projectId || !sessionTimeKey) return;
    getOpeningSessionTime(projectId)
      .then(data => { setServerTimeOffset(data.serverTime - Date.now()); })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, sessionTimeKey]);

  const openingStatusMeta = (status?: string | null) => {
    switch (status) {
      case '供应商已确认': return { label: '供应商已确认', cls: 'text-[var(--success)] bg-[oklch(0.71_0.11_164_/_0.16)]' };
      case '供应商提出异议': return { label: '供应商提出异议', cls: 'text-[var(--danger)] bg-[oklch(0.66_0.175_27_/_0.16)]' };
      case '异议已处理-确认': return { label: '异议已处理', cls: 'text-[var(--success)] bg-[oklch(0.71_0.11_164_/_0.16)]' };
      case '异议已处理-退回': return { label: '异议已退回', cls: 'text-[color:var(--muted-foreground)] bg-[oklch(0.6_0.04_258_/_0.12)]' };
      case '待供应商确认': return { label: '待供应商确认', cls: 'text-[var(--warning)] bg-[oklch(0.78_0.12_83_/_0.16)]' };
      default: return { label: status || '待确认', cls: 'text-[color:var(--muted-foreground)] bg-[oklch(0.6_0.04_258_/_0.12)]' };
    }
  };

  // Derived data
  const decryptProgress = useMemo(() => {
    if (!project) return { total: 0, success: 0, running: 0, pending: 0, danger: 0, pct: 0 };
    // A1（第四波）：进度环只计参标家（已投递）——与 dualOuterPending/legacyPending 同口径；
    // 旧全名册口径在受邀未投满时把从未投标的家计成「待处理」，恒显虚高进度
    const suppliers = project.suppliers.filter(s => s.submitStatus === '已提交');
    const statuses = suppliers.map(s => s.decryptStatus);
    const total = suppliers.length;
    const success = statuses.filter(s => s === 'SUCCESS').length;
    const danger = statuses.filter(s => s === 'DANGER').length;
    const running = statuses.filter(s => s === 'RUNNING').length;
    const pending = statuses.filter(s => s !== 'SUCCESS' && s !== 'DANGER' && s !== 'RUNNING').length;
    return { total, success, danger, running, pending, pct: total > 0 ? (success + danger) / total : 0 };
  }, [project]);

  // 双信封 v2（T17）：分轨操作集——批量候选只含参标家（已投递；P1-4 防「全部解密」计数污染）
  // dualOuterPending：外层待解（§5.2 批量候选）
  const dualOuterPending = useMemo(() => (project?.suppliers ?? []).filter(s =>
    isDualTrack(s.envelopeVersion) && !s.outerDecryptedAt && s.submitStatus === '已提交'), [project]);
  const sortedRecords = useMemo(() => {
    if (!project) return [];
    // objection rows first, then by confirm status
    return [...project.openingRecords].sort((a, b) => {
      const aObj = a.confirmStatus === '供应商提出异议' ? 0 : 1;
      const bObj = b.confirmStatus === '供应商提出异议' ? 0 : 1;
      if (aObj !== bObj) return aObj - bObj;
      return 0;
    });
  }, [project]);

  // A-113：开标记录表动态列（项目配置驱动；null 配置/历史数据未带 → 默认四列，与后端 resolve 同语义）
  const tableFields = useMemo(() => resolveOpeningFields(project?.openingFieldConfig), [project?.openingFieldConfig]);
  const recordTableColSpan = tableFields.length + 3; // 供应商 + 字段列 + 确认状态 + 操作
  // A-113：录入弹窗字段序——draft 拉取后为 draft.fieldConfig（T2 随草稿下发），此前兜底项目配置/默认四字段
  const entryFields = recordDraft.fieldConfig.length ? recordDraft.fieldConfig : tableFields;
  const dynamicEntryFields = entryFields.filter(f => !isStatutoryKey(f.key));
  const sealedCustomReadOnly = Boolean(recordEntry?.readOnly && recordDraft.customFieldsReadOnly);

  /** 开标完成判定（口径对齐后端可评供应商过滤集 bid.service.ts）：
   *  - 参标家 = 已投递（submitStatus='已提交'）——未投递（待提交）与已撤回均排除出全集，
   *    与后端 H4 isSubmittedRow 同口径（P1-4：旧镜像只排撤回，受邀未投满时完成开标横幅永不出现）；
   *  - 解密"已处理" = SUCCESS 或 DANGER（DANGER 为解密异常但已处理，不参与评标）；
   *  - 唱标覆盖全部解密成功供应商；
   *  - 确认闭环仅对 SUCCESS 供应商要求 CONFIRMED（已确认）或 EXCEPTION（异议已退回处理）；
   *  - 无 DISPUTED 悬置异议。 */
  const openingDone = useMemo(() => {
    if (!project) return false;
    const active = project.suppliers.filter(s => s.submitStatus === '已提交');
    if (active.length === 0) return false;
    const successSuppliers = active.filter(s => s.decryptStatus === 'SUCCESS');
    const allDecryptResolved = active.every(s => s.decryptStatus === 'SUCCESS' || s.decryptStatus === 'DANGER');
    const allRecorded = project.openingRecords.length >= successSuppliers.length;
    const allConfirmResolved = successSuppliers.every(s => s.confirmStatus === 'CONFIRMED' || s.confirmStatus === 'EXCEPTION');
    const noPendingDispute = active.every(s => s.confirmStatus !== 'DISPUTED');
    return allDecryptResolved && allRecorded && allConfirmResolved && noPendingDispute;
  }, [project]);

  // #79（2026-11-12）：步进条步序改与状态胶囊同源——shared deriveOpeningStageStep
  // （窗口时刻判定），替换旧「stage+会话存在性」判定（会话组建但窗口未开即高亮「确认中」、
  // 跳过「解密中」的两套口径病灶）。now 与胶囊同用 serverTimeOffset 校正。
  const stageStep = useMemo(
    () => deriveOpeningStageStep(project?.stage, project?.openingSession ?? null, now + serverTimeOffset),
    [project, now, serverTimeOffset],
  );

  const session = project?.openingSession;
  // 暂停期间倒计时冻结在暂停时刻的剩余值（后端在「恢复开标」时才把暂停时长补偿进 decryptWindowEnd）——
  // 与横幅「窗口计时已冻结」语义一致；恢复后剩余从冻结值继续走
  const remaining = session
    ? session.pausedAt
      ? Math.max(0, Math.floor((new Date(session.decryptWindowEnd).getTime() - new Date(session.pausedAt).getTime() - serverTimeOffset) / 1000))
      : Math.max(0, Math.floor((new Date(session.decryptWindowEnd).getTime() - now - serverTimeOffset) / 1000))
    : 0;
  const timeWarning = remaining <= 0 ? 'none' : remaining <= 60 ? '1min' : remaining <= 300 ? '5min' : 'none';
  // 解密窗口是否已过期（含无会话兜底：未组建会话视为不可解密，不构成裁决候选）
  const windowExpired = !!session && remaining <= 0;
  // L6：状态胶囊改 shared 派生（status 列建档后无流转，开标中/暂停/结束恒显「待开标」误导）；
  // now 用 serverTimeOffset 校正（与上方 remaining 同口径）
  const sessionStatus = session
    ? deriveOpeningSessionStatus({
        stage: project.stage,
        pausedAt: session.pausedAt,
        handoverAt: session.handoverAt,
        decryptWindowStart: session.decryptWindowStart,
        decryptWindowEnd: session.decryptWindowEnd,
        now: now + serverTimeOffset,
      })
    : null;
  // 会话已结束（handoverAt 已置或阶段离开开标态；与 deriveOpeningSessionStatus 终局分支同源）——
  // 终局后解密窗口不再有意义：倒计时环/窗口警告横幅/暂停按钮一律停显，勿再呈现「窗口在跑」
  const sessionEnded = sessionStatus === '已结束';

  // 待裁决清单（§5.5）：UNKNOWN 家 + 窗口关闭后的未归因候选（惰性归因将标记 UNKNOWN）
  const adjudgeRows = useMemo(() => {
    if (!project) return [];
    return project.suppliers.filter(s => {
      if (s.submitStatus === '已撤回' || !isDualTrack(s.envelopeVersion) || s.decryptStatus === 'SUCCESS') return false;
      if (s.dangerAttribution === 'UNKNOWN') return true;
      if (s.dangerAttribution) return false; // BIDDER/PLATFORM 已终局
      // 未归因候选：仅窗口关闭后（窗口内供应商仍可自行解密，不可裁决）
      return windowExpired;
    });
  }, [project, windowExpired]);

  /** 本项目是否含双信封 v2 供应商（混轨项目文案分派用） */
  const hasDual = useMemo(() => (project?.suppliers ?? []).some(s => isDualTrack(s.envelopeVersion)), [project]);

  // API
  const handleResolveDispute = async (recordId: string, result: string, confirm: boolean) => {
    if (!projectId || disputeSubmitting) return;
    setDisputeSubmitting(true);
    try {
      await resolveOpeningDispute(projectId, recordId, { result, confirm });
      setInlineDispute(null);
      setDisputeHandleResult('');
      setDisputeHandleConfirm(null);
      onRefresh();
    } catch (err: any) {
      // M9：失败时面板不收起、按钮解锁；非异议态记录后端返回 400 code=DISPUTE_NOT_PENDING
      if (err?.code === 'DISPUTE_NOT_PENDING') toast.error('该异议已被处理');
      else toast.error(userFacingMessage(err, '处理异议失败'));
    } finally {
      setDisputeSubmitting(false);
    }
  };

  /** T9：完成开标 · 生成开标文件包并移交回 :3005（POST /bid/projects/:id/complete-opening） */
  const handleHandover = async () => {
    if (!projectId || handingOver) return;
    setHandingOver(true);
    try {
      await completeOpening(projectId);
      toast.success('开标资料已移交采购管理工作台');
      onRefresh();
    } catch (e: any) {
      toast.error(userFacingMessage(e, '移交失败'));
    } finally {
      setHandingOver(false);
    }
  };


  const openRecordEntry = async (s: { id: string; supplierName: string; envelopeVersion?: string | null }, reentry = false) => {
    if (!projectId) return;
    if (recordEntryLoading) return; // C2（第四波补）：行级禁用后防弹窗目标切换竞态（同 openAdjudge 款）
    const envelopeVersion = s.envelopeVersion ?? project.suppliers.find(x => x.id === s.id)?.envelopeVersion;
    const dualReadOnly = isDualV3(envelopeVersion);
    setRecordEntry({ bidSupplierId: s.id, supplierName: s.supplierName, reentry, readOnly: dualReadOnly });
    // dual-v3 查看态打开即按只读初始化 customFieldsReadOnly，避免草稿加载期短暂闪烁可编辑动态输入框；
    // 拉取完成后再按后端权威 customFieldsReadOnly 切换（存量旧信封自动回退可编辑）
    // 金额单位同理：双信封报价以万元入库，打开那一刻就按投递方式带出，不等草稿回来才换
    // （否则标签先「元」后「万元」闪一下）；草稿回来后仍以接口下发的为准
    setRecordDraft({ amount: '', period: '', qualityTarget: '', bondStatus: '', amountUnit: amountUnitOnOpen(envelopeVersion), bondCompliance: null, fieldConfig: [], customFields: {}, customFieldsReadOnly: dualReadOnly });
    setBidBondAssetId(null);
    setRecordDraftLoadFailed(false);
    setRecordEntryLoading(true);
    try {
      const draft = await getOpeningDraft(projectId, s.id);
      // A-113：字段配置随草稿下发（canView=false 的空壳响应也带）；预填失败回退项目配置/默认四字段
      const fieldConfig = draft.fieldConfig?.fields?.length ? draft.fieldConfig.fields : resolveOpeningFields(project.openingFieldConfig);
      if (draft.canView) {
        setRecordDraft({
          amount: draft.amount ?? '',
          period: draft.period ?? '',
          qualityTarget: draft.qualityTarget ?? '',
          bondStatus: draft.bondStatus ?? (draft.bondNotApplicable ? '不适用' : ''),
          amountUnit: draft.amountUnit ?? null,
          bondCompliance: draft.bondCompliance ?? null,
          fieldConfig,
          customFields: draft.customFields ?? {},
          customFieldsReadOnly: Boolean(draft.customFieldsReadOnly),
        });
        setBidBondAssetId(draft.bidBondAssetId ?? null);
      } else {
        setRecordDraft(d => ({ ...d, fieldConfig, customFieldsReadOnly: Boolean(draft.customFieldsReadOnly) }));
      }
    } catch {
      setRecordDraftLoadFailed(true);
      if (dualReadOnly) toast.error('加载唱标信息失败，请点击「刷新」');
      /* 非 dual-v3 预填失败不阻断手填 */
    }
    finally { setRecordEntryLoading(false); }
  };

  const handleEnterRecord = async (confirmSealedPrice = false, confirmSealedPeriod = false) => {
    if (!projectId || !recordEntry || recordEntryLoading) return;
    if (recordEntry.readOnly && recordDraftLoadFailed) {
      toast.error('唱标信息尚未加载完成，请先点击「刷新」');
      return;
    }
    const { amount, period, qualityTarget, bondStatus } = recordDraft;
    if (recordEntry.readOnly) {
      // 裁定②（2026-11-12，bug#60）：查看态（dual-v3）只校验可编辑字段——法定唱标值来自
      // 加密承诺自动生成、非主持人填写，不得因历史值为空阻断保证金判定保存
      if (!bondStatus.trim()) { toast.error('请选择保证金判定'); return; }
    } else if (!amount.trim() || !period.trim() || !qualityTarget.trim() || !bondStatus.trim()) {
      toast.error('请完整填写唱标信息'); return;
    }
    // A-113：动态字段校验（法定四字段校验在上方，保持既有文案零漂移）——
    // 供应商已随加密承诺提交附加唱标项（sealedCustomReadOnly）时跳过动态项校验且不传 customFields，
    // 由后端沿用加密承诺权威值；存量旧信封（customFieldsReadOnly=false）保持原有主持人人工补录校验。
    const dynamicFields = dynamicEntryFields;
    if (!sealedCustomReadOnly) {
      const missingLabels = dynamicFields
        .filter(f => f.required && !(recordDraft.customFields[f.key] ?? '').trim())
        .map(f => f.label);
      if (missingLabels.length > 0) {
        toast.error(`请填写「${missingLabels.join('」「')}」`); return;
      }
      const badNumber = dynamicFields.find(f => f.type === 'number'
        && (recordDraft.customFields[f.key] ?? '').trim() !== ''
        && !/^-?\d+(\.\d+)?$/.test((recordDraft.customFields[f.key] ?? '').trim()));
      if (badNumber) {
        toast.error(`「${badNumber.label}」须为数值`); return;
      }
    }
    const customFields: Record<string, string> = {};
    if (!sealedCustomReadOnly) {
      for (const f of dynamicFields) customFields[f.key] = (recordDraft.customFields[f.key] ?? '').trim();
    }
    try {
      await enterOpeningRecord(projectId, {
        bidSupplierId: recordEntry.bidSupplierId, amount, period, qualityTarget, bondStatus,
        customFields: !sealedCustomReadOnly && dynamicFields.length > 0 ? customFields : undefined,
        confirmSealedPrice: confirmSealedPrice || undefined, confirmSealedPeriod: confirmSealedPeriod || undefined,
      });
      toast.success('唱标信息已录入，待供应商确认');
      setRecordEntry(null);
      onRefresh();
    } catch (e: any) {
      // M9：唱标重录对锁定态记录后端返回 409 code=RECORD_LOCKED
      if (e?.code === 'RECORD_LOCKED') { toast.error('该开标记录已锁定，无法重录'); return; }
      // 录入价与投标文件密封报价不一致——主持人显式确认后带 flag 重试（保留工期 flag 状态）
      if (e?.code === 'PRICE_MISMATCH' && !confirmSealedPrice) {
        if (await confirm({ message: `${e?.message ?? '录入报价与密封报价不一致'}\n\n是否确认按录入值唱标？（差异将记入监督日志）`, danger: true })) {
          void handleEnterRecord(true, confirmSealedPeriod);
        }
        return;
      }
      // 工期一致性校验（同构）：录入工期与投递工期不一致——确认后带 flag 重试（保留报价 flag 状态）
      if (e?.code === 'PERIOD_MISMATCH' && !confirmSealedPeriod) {
        if (await confirm({ message: `${e?.message ?? '录入工期与投递工期不一致'}\n\n是否确认按录入值唱标？（差异将记入监督日志）`, danger: true })) {
          void handleEnterRecord(confirmSealedPrice, true);
        }
        return;
      }
      toast.error(userFacingMessage(e, '录入失败'));
    }
  };

  // A-102/104：保证金到账台账
  const bondLedgerVisible = canHost && !!project.bondRequired && project.stage === 'OPENING';

  const loadBondLedger = async () => {
    if (!projectId) return;
    setBondLedgerLoading(true);
    setBondLedgerError(null);
    try {
      setBondLedger(await listBondLedger(projectId));
    } catch (e: any) {
      setBondLedgerError(userFacingMessage(e, '加载失败'));
    } finally {
      setBondLedgerLoading(false);
    }
  };

  useEffect(() => {
    if (!bondLedgerVisible) return;
    void loadBondLedger();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, bondLedgerVisible]);

  const handleUpsertBondLedger = async () => {
    if (!projectId || bondLedgerSubmitting) return;
    const { supplierName, amount, arrivedAt, account, payMethod, note } = bondLedgerForm;
    // 前端守卫：金额必填且 > 0、≤999999999999.99（与后端 DTO @IsPositive/@Max(999999999999.99) 对齐）
    if (!supplierName || !arrivedAt || !account.trim() || !payMethod || amount === '' || Number.isNaN(Number(amount)) || Number(amount) <= 0 || Number(amount) > 999999999999.99) {
      toast.error('请完整填写到账信息——金额须为大于 0 的数字，上限 999999999999.99');
      return;
    }
    setBondLedgerSubmitting(true);
    try {
      await upsertBondLedger(projectId, {
        supplierName, amount: Number(amount), arrivedAt: new Date(arrivedAt).toISOString(),
        account: account.trim(), payMethod, note: note.trim(), // 空串显式清除旧备注（后端 dto.note ?? null 落库空串，展示 || '—' 不变）
      });
      toast.success(`已登记 ${supplierName} 保证金到账`);
      // 同账户/支付形式连续登记多家时少敲一遍；缴纳人/金额/到账时间逐家清空
      setBondLedgerForm(f => ({ ...f, supplierName: '', amount: '', arrivedAt: '', note: '' }));
      await loadBondLedger();
      onRefresh();
    } catch (e: any) {
      toast.error(userFacingMessage(e, '登记失败'));
    } finally {
      setBondLedgerSubmitting(false);
    }
  };

  const handleRemoveBondLedger = async (row: BondLedgerRow) => {
    if (!projectId || bondLedgerDeleting.has(row.id)) return;
    if (!(await confirm({ message: `确认删除「${row.supplierName}」的到账记录？\n仅限错登纠正；删除将记入监督日志。`, danger: true }))) return;
    setBondLedgerDeleting(prev => new Set(prev).add(row.id));
    try {
      await removeBondLedger(projectId, row.id);
      toast.success('已删除到账记录');
      await loadBondLedger();
      onRefresh();
    } catch (e: any) {
      toast.error(userFacingMessage(e, '删除失败'));
    } finally {
      setBondLedgerDeleting(prev => { const n = new Set(prev); n.delete(row.id); return n; });
    }
  };

  // Countdown + time warnings
  // 解密窗口倒计时音效（tick/warning）已随 sfx 上提至工作区页；本处仅保留每秒 setNow 驱动圆环 / MM:SS 视觉跳动。
  useEffect(() => {
    if (!session) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [session]);

  return (
    <div className="space-y-5">
      {/* Time warning banners — 无边框色调提示 */}
      {timeWarning === '5min' && !sessionEnded && (
        <div className="flex animate-pulse items-center gap-2 rounded-xl bg-[oklch(0.78_0.12_83_/_0.16)] px-4 py-2.5 text-sm font-bold text-[oklch(0.46_0.11_65)]">
          <AlertTriangle size={16} /> 解密窗口将在 5 分钟内关闭，请尽快完成解密操作
        </div>
      )}
      {timeWarning === '1min' && !sessionEnded && (
        <div className="flex items-center gap-2 rounded-xl bg-[oklch(0.66_0.175_27_/_0.14)] px-4 py-2.5 text-sm font-bold text-[var(--danger)]">
          <AlertTriangle size={16} className="animate-pulse" /> 解密窗口仅剩 1 分钟
        </div>
      )}
      {/* 窗口已过期且仍有未到终局态的供应商——给出两条出路指引（P1-4：仅参标家——
          未投递名册行 decrypt 恒 PENDING，旧口径令横幅永真且与完成开标横幅同屏矛盾，
          指引还指向已被收口隐藏的按钮=死路；终审 Important#2） */}
      {session && remaining <= 0 && project.stage === 'OPENING'
        && project.suppliers.some(s => s.submitStatus === '已提交' && s.decryptStatus !== 'SUCCESS' && s.decryptStatus !== 'DANGER') && (
        <div className="space-y-1 rounded-xl bg-[oklch(0.66_0.175_27_/_0.12)] px-4 py-3 text-sm font-bold text-[var(--danger)]">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} /> 解密窗口已过期，仍有供应商未完成解密。
          </div>
          <div className="pl-6 text-xs font-medium text-[var(--foreground)]">
            {hasDual
              ? '可重新「组建开标会话」延长窗口继续解密；或对待裁决供应商执行「归因裁决」，定性为投标人责任或平台责任，记入监督日志。'
              : '可重新「组建开标会话」延长窗口继续解密；或对未解密供应商执行「接受未解密」，定性为解密异常并记入监督日志。'}
          </div>
        </div>
      )}

      {/* 前阶段引导（F7）：流转权在 :3005，大厅只做开标执行 */}
      {(project.stage === 'DOWNLOAD' || project.stage === 'SUBMIT') && (
        <div className="flex items-center gap-4 rounded-2xl bg-[oklch(0.62_0.16_251_/_0.1)] p-5">
          <Clock size={20} strokeWidth={1.5} className="flex-shrink-0 text-[var(--accent-strong)]" />
          <div className="flex-1">
            <h2 className="mb-0.5 text-sm font-bold text-[oklch(0.4_0.13_251)]">该项目尚未确定开标</h2>
            <p className="text-xs text-[color:var(--muted-foreground)]">确定开标与阶段流转由采购管理工作台统一管理，请等待工作台完成「按时开标」确认后进入开标执行。</p>
          </div>
          {canGoWeb && (
            <a href={portalURL('web', '/projects')} target="_blank" rel="noopener"
              className="neu-btn-primary is-water !h-[38px] flex-shrink-0 text-xs">
              前往采购管理工作台 <ExternalLink size={13} />
            </a>
          )}
        </div>
      )}
      {(project.stage === 'EVALUATING' || project.stage === 'ARCHIVED' || project.stage === 'ABORTED') && (
        <div className="flex items-center gap-4 rounded-2xl bg-[oklch(0.71_0.11_164_/_0.12)] p-5">
          <CheckCircle size={20} strokeWidth={1.5} className="flex-shrink-0 text-[var(--success)]" />
          <div className="flex-1">
            <h2 className="mb-0.5 text-sm font-bold text-[oklch(0.4_0.1_155)]">开标已结束</h2>
            <p className="text-xs text-[color:var(--muted-foreground)]">
              {project.stage === 'ABORTED'
                ? '本项目已流标，后续处理（流标公告）请在采购管理工作台操作；本页仅供查看开标过程记录。'
                : `本项目已进入${project.stage === 'EVALUATING' ? '评标阶段' : '归档状态'}，评标管理与评标签字请在本工作区对应标签页操作；完整归档与公示请在采购管理工作台操作。`}
            </p>
          </div>
          {canGoWeb && (
            <a href={portalURL('web', '/projects')} target="_blank" rel="noopener"
              className="neu-btn-primary is-water is-success !h-[38px] flex-shrink-0 text-xs">
              前往采购管理工作台 <ExternalLink size={13} />
            </a>
          )}
        </div>
      )}

      {/* 待组建会话横幅（:3005 已确定开标，主持人在此组建会话） */}
      {!session && project.stage === 'OPENING' && (
        <div className="flex items-center gap-4 rounded-2xl bg-[oklch(0.78_0.12_83_/_0.14)] p-5">
          <AlertTriangle size={20} strokeWidth={1.5} className="flex-shrink-0 text-[var(--warning)]" />
          <div className="flex-1">
            <h2 className="mb-0.5 text-sm font-bold text-[oklch(0.46_0.11_65)]">已确定开标，等待组建开标会话</h2>
            <p className="text-xs text-[oklch(0.5_0.1_70)]">请主持人与监督人填写主持人、监督人与解密窗口，随后即可开始解密 / 唱标 / 异议处理。阶段推进由采购管理工作台统一管理，开标会话仅在此组建。</p>
          </div>
          {/* BID-P3-01：组建会话=现场执行动作，按 canHost 收口（与同屏暂停/恢复同口径） */}
          {canHost && (
            <button type="button" onClick={() => setStartOpen(true)}
              className="neu-btn-primary is-water !h-[38px] flex-shrink-0 text-xs">
              <Shield size={13} /> 组建开标会话
            </button>
          )}
        </div>
      )}

      {/* 开标完成 · 交回 :3005（三态：待移交 / 已移交 / ——未完成时不显示） */}
      {project.stage === 'OPENING' && !!session?.handoverAt && (
        <div className="flex items-center gap-4 rounded-2xl bg-[oklch(0.71_0.11_164_/_0.12)] p-5">
          <CheckCircle size={20} strokeWidth={1.5} className="flex-shrink-0 text-[var(--success)]" />
          <div className="flex-1">
            <h2 className="mb-0.5 text-sm font-bold text-[oklch(0.4_0.1_155)]">开标资料已移交</h2>
            <p className="text-xs text-[color:var(--muted-foreground)]">移交时间 {new Date(session.handoverAt).toLocaleString('zh-CN')}。开标文件包已回传采购管理工作台；启动评标请在本工作区「评标管理」标签页操作，完整归档与公示由采购管理工作台办理。</p>
          </div>
          {canGoWeb && (
            <a href={portalURL('web', `/projects`)} target="_blank" rel="noopener"
              className="neu-btn-primary is-water is-success !h-[38px] flex-shrink-0 text-xs">
              前往采购管理工作台 <ExternalLink size={13} />
            </a>
          )}
        </div>
      )}
      {canHost && openingDone && project.stage === 'OPENING' && !session?.handoverAt && (
        <div className="flex items-center gap-4 rounded-2xl bg-[oklch(0.71_0.11_164_/_0.12)] p-5">
          <CheckCircle size={20} strokeWidth={1.5} className="flex-shrink-0 text-[var(--success)]" />
          <div className="flex-1">
            <h2 className="mb-0.5 text-sm font-bold text-[oklch(0.4_0.1_155)]">开标完成</h2>
            <p className="text-xs text-[color:var(--muted-foreground)]">全部解密、唱标与供应商确认已完成，无待处理异议。点击下方按钮生成开标文件包并移交采购管理工作台。</p>
          </div>
          <button type="button" onClick={handleHandover} disabled={handingOver}
            className="neu-btn-primary is-water is-success !h-[38px] flex-shrink-0 text-xs disabled:opacity-50">
            {handingOver ? '移交中…' : '完成开标 · 移交'}
          </button>
        </div>
      )}

      {/* Session header：浅色玻璃面板 + 圆环倒计时 + 阶段步进 */}
      {session && (
        <div className="neu-card-static space-y-4 p-6">
          <div className="flex flex-wrap items-center gap-8">
            <div className="min-w-0 flex-1">
              <h2 className="mb-2 text-lg font-black tracking-tight text-[color:var(--foreground)]">
                {project.name}
              </h2>
              <div className="flex flex-wrap items-center gap-6 text-sm text-[color:var(--muted-foreground)]">
                <span className="flex items-center gap-1.5"><Clock size={13} strokeWidth={1.5} /> {new Date(project.openTime).toLocaleString('zh-CN')}</span>
                <span>主持人：{session.host}</span>
                <span>监督人：{session.supervisor ?? '未指定'}</span>
                {project.roundMode && (
                  <span className="rounded-full bg-[var(--accent-strong)]/10 px-2.5 py-0.5 text-xs font-bold text-[var(--accent-strong)]">
                    第 {project.currentRoundNo ?? 1} 轮 · {project.roundMode === 'negotiation' ? '谈判' : '竞价'}
                  </span>
                )}
              </div>
            </div>
            <div className="rounded-xl bg-[oklch(0.985_0.005_258)] px-6 py-3 text-center shadow-[inset_2px_2px_5px_oklch(0.55_0.03_258_/_0.12),inset_-2px_-2px_5px_oklch(1_0_0_/_0.7)]">
              <div className="mb-1 text-xs uppercase tracking-widest text-[color:var(--muted-foreground)]">状态</div>
              <div className="text-lg font-black tracking-tight text-[color:var(--foreground)]">{sessionStatus ?? session.status}</div>
            </div>
            {/* 会话已结束后窗口止点不再有意义——提前移交（解密/唱标/确认提前闭环）时窗口
                可能远未到期，无闸会在「已结束」旁持续跳动倒计时环 */}
            {remaining > 0 && !sessionEnded && <RingCountdown remaining={remaining} />}
            {/* P1-3：恢复入口不得随窗口过期消失——后端 startOpeningInternal 明确允许重组/延长已过期窗口
                （「已过期窗口的重组=延长恢复通道，放行」），纯前端 remaining>0 门曾把延长/暂停/恢复整体藏死。
                暂停/恢复仍限窗口期内（暂停对已过期窗口无意义）；延长在 OPENING 全程可用 */}
            {session && project.stage === 'OPENING' && (
              <div className="mt-2 flex flex-wrap gap-2">
                {/* BID-P3-01：延长窗口=改写解密窗口，现场执行动作按 canHost 收口 */}
                {canHost && (
                <button
                  type="button"
                  className="neu-btn-soft text-xs"
                  onClick={async () => {
                    // 在当前窗口截止时间上顺延 15 分钟；窗口已过期时从 now 起算
                    // （纯 end+15min 在过期≥15min 时恒撞后端 DECRYPT_WINDOW_IN_PAST 硬闸 400，
                    //  P1-3 恢复链在第一步就断——终审 Important#1。开窗期内 max(end,now)=end，
                    //  不会把剩余时间重置为 15 分钟）
                    const base = Math.max(new Date(session.decryptWindowEnd).getTime(), Date.now());
                    const newEnd = new Date(base + 15 * 60 * 1000).toISOString();
                    try {
                      await startOpening(projectId, {
                        host: session.host,
                        decryptWindowStart: session.decryptWindowStart,
                        decryptWindowEnd: newEnd,
                        supervisor: session.supervisor ?? undefined,
                      });
                      toast.success('解密窗口已延长 15 分钟');
                      onRefresh();
                    } catch (e: any) { toast.error(userFacingMessage(e, '延长失败')); }
                  }}
                ><Clock size={13} className="mr-1 inline" />延长 +15分钟</button>
                )}
                {canHost && remaining > 0 && !sessionEnded && (!session.pausedAt ? (
                  <button
                    type="button"
                    className="neu-btn-soft is-warning text-xs"
                    onClick={() => setReasonDialog({
                      title: '暂停开标',
                      placeholder: '暂停原因（可选，留空即暂停）',
                      minLen: 0,
                      submitLabel: '确认暂停',
                      onSubmit: async (reason) => { await pauseOpening(projectId, reason || undefined); toast.success('开标已暂停'); onRefresh(); },
                    })}
                  ><AlertTriangle size={13} className="mr-1 inline" />暂停开标</button>
                ) : (
                  <button
                    type="button" disabled={resuming}
                    className="neu-btn-soft is-success text-xs"
                    onClick={async () => {
                      setResuming(true);
                      try { await resumeOpening(projectId); toast.success('开标已恢复，窗口已补偿'); onRefresh(); }
                      catch (e: any) { toast.error(userFacingMessage(e, '恢复失败')); }
                      finally { setResuming(false); }
                    }}
                  ><CheckCircle size={13} className="mr-1 inline" />恢复开标</button>
                ))}
              </div>
            )}
            {session?.pausedAt && (
              <div className="mt-2 flex items-center gap-2 rounded-xl bg-[oklch(0.78_0.12_83_/_0.16)] px-3 py-1.5 text-xs font-bold text-[oklch(0.46_0.11_65)]">
                <AlertTriangle size={14} className="animate-pulse" />
                开标已暂停 — 暂停期间不可解密，窗口计时已同步暂停
              </div>
            )}
          </div>
          {/* #79 延伸：failed 判据含 abortedAt——流标后归档（ABORTED→ARCHIVED 合法收尾）仍显「已流标」 */}
          <StageStepper step={stageStep} failed={project?.stage === 'ABORTED' || !!project?.abortedAt} />
        </div>
      )}

      {/* Decrypt status table */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[oklch(0.6_0.04_258_/_0.14)] px-6 py-4">
          <h2 className="text-sm font-bold text-[color:var(--foreground)]">
            投标人在线解密状态
          </h2>
          <div className="flex items-center gap-2">
            {/* 阶段流转（开放投递/确定开标）已归 :3005 采购管理工作台，本页仅执行开标 */}
            {/* T17：双信封 v2——管理方解外层（§5.2；批量改客户端逐家串行单家调用，进度可见） */}
            {/* C1（第四波补）：批量解密同受窗口闸——过期后隐藏（后端恒 403），处置走延长窗口/定性通道 */}
            {!!session && canHost && project.stage === 'OPENING' && remaining > 0 && dualOuterPending.length > 0 && (
              <button type="button" onClick={handleBulkDecryptOuter} disabled={bulkOuterDecrypting || !!session.pausedAt}
                className="neu-btn-soft is-warning disabled:opacity-50">
                <Unlock size={13} /> {bulkOuterDecrypting && bulkProgress
                  ? `全部解外层 ${bulkProgress.idx + 1}/${bulkProgress.total}`
                  : session.pausedAt ? '开标已暂停' : `全部解外层 (${dualOuterPending.length})`}
              </button>
            )}
            {/* 解外层进行中提示行：单家/批量通用耗时提醒 + 批量当前处理家（大文件服务端解密 1-2 分钟/家） */}
            {(outerDecrypting.size > 0 || bulkOuterDecrypting) && (
              <span className="text-[11px] font-medium text-[color:var(--muted-foreground)]">
                {bulkOuterDecrypting && bulkCurrent ? `正在处理：${bulkCurrent} · ` : ''}大文件解外层约需 1-2 分钟/家，请勿关闭页面
              </span>
            )}
            {/* Wave 5-6：阶段已离 OPENING 后才开抽屉时，initialStageClosed 让输入框初始即禁用（免首次发送撞 403）；
                sessionActive：未组建会话时交流输入禁用（后端 SESSION_NOT_CREATED 闸的前端映射）；
                sessionEnded：完成开标·移交后 stage 停留 OPENING，会话终局须独立传递（2026-11-05） */}
            {projectId && <ExchangeDrawer projectId={projectId} initialStageClosed={project.stage !== 'OPENING'} sessionActive={!!session} sessionEnded={sessionEnded} documentLabel={bidDocumentLabel(project.procurementMethod)} />}
          </div>
        </div>

        {/* 待裁决面板（§5.5）：UNKNOWN 非终局态继续阻塞开标——主持人在此逐家落归因 */}
        {adjudgeRows.length > 0 && (
          <div className="border-b border-[oklch(0.78_0.12_83_/_0.3)] bg-[oklch(0.78_0.12_83_/_0.08)] px-6 py-3">
            <div className="mb-2 flex items-center gap-1.5">
              <Gavel size={13} strokeWidth={1.5} className="text-[oklch(0.46_0.11_65)]" />
              <span className="text-[11px] font-bold uppercase tracking-wider text-[oklch(0.46_0.11_65)]">
                解密失败归因 · 待裁决（{adjudgeRows.length}）
              </span>
              <span className="text-[11px] text-[color:var(--muted-foreground)]">
                归因未决将阻塞「完成开标·移交」，请依据外层解密/取包事实逐家裁决
              </span>
            </div>
            <div className="space-y-1.5">
              {adjudgeRows.map(s => (
                <div key={s.id} className="flex flex-wrap items-center gap-3 rounded-xl bg-[oklch(0.99_0.004_258_/_0.8)] px-3 py-2">
                  <span className="min-w-[140px] flex-1 text-[12px] font-bold text-[color:var(--foreground)]">{s.supplierName}</span>
                  <span className={`text-[11px] font-semibold ${s.outerDecryptedAt ? 'text-[var(--success)]' : 'text-[var(--warning)]'}`}>
                    外层解密：{s.outerDecryptedAt ? '已解' : '未解'}
                  </span>
                  <span className={`text-[11px] font-semibold ${s.packageFetchedAt ? 'text-[var(--success)]' : 'text-[var(--warning)]'}`}>
                    解密包领取：{s.packageFetchedAt ? '已取' : '未取'}
                  </span>
                  <span className="rounded-full bg-[oklch(0.78_0.12_83_/_0.16)] px-2 py-0.5 text-[11px] font-semibold text-[oklch(0.46_0.11_65)]">
                    {DECRYPT_LABEL[s.decryptStatus] || DECRYPT_LABEL.PENDING}
                  </span>
                  {canHost && (
                  <button
                    type="button"
                    disabled={adjudgeSubmitting && adjudgeTarget?.id === s.id}
                    onClick={() => openAdjudge(s, 'unknown')}
                    className="neu-btn-soft is-warning !h-[28px] text-[11px] disabled:opacity-50"
                  >
                    <Gavel size={11} /> 裁决
                  </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Decrypt progress bar */}
        {decryptProgress.total > 0 && (
          <div className="border-b border-[oklch(0.6_0.04_258_/_0.12)] bg-[oklch(0.985_0.006_258_/_0.6)] px-6 py-3">
            <div className="flex items-center gap-3">
              <span className="whitespace-nowrap text-[11px] font-semibold uppercase tracking-wider text-[color:var(--muted-foreground)]">解密进度</span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-[oklch(0.92_0.012_258)]">
                <div className="flex h-full transition-all duration-700" style={{ width: `${decryptProgress.pct * 100}%` }}>
                  <div className="h-full bg-[var(--success)] transition-all" style={{ width: `${decryptProgress.total ? (decryptProgress.success / decryptProgress.total) * 100 : 0}%` }} />
                  <div className="h-full bg-[var(--danger)]" style={{ width: `${decryptProgress.total ? (decryptProgress.danger / decryptProgress.total) * 100 : 0}%` }} />
                </div>
              </div>
              <span className="whitespace-nowrap text-[11px] font-mono font-bold tabular-nums text-[color:var(--foreground)]">
                <span className="text-[var(--success)]">{decryptProgress.success}</span>
                <span className="text-[color:var(--muted-foreground)]">/{decryptProgress.total} 成功</span>
                {decryptProgress.danger > 0 && <span className="text-[var(--danger)]"> · {decryptProgress.danger} 异常</span>}
                <span className="ml-1 text-[color:var(--muted-foreground)]">（{Math.round(decryptProgress.pct * 100)}% 已处理）</span>
              </span>
            </div>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="neu-table is-dense w-full">
            <thead>
              <tr className="text-[color:var(--muted-foreground)]">
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">投标人</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">回执编号</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">密文状态</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">解密状态</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">解密时间</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">确认</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">操作</th>
              </tr>
            </thead>
            <tbody>
              {project.suppliers.map(s => {
                const c = decryptColors[s.decryptStatus] || decryptColors.PENDING;
                const label = DECRYPT_LABEL[s.decryptStatus] || DECRYPT_LABEL.PENDING;
                const isRunning = s.decryptStatus === 'RUNNING';
                const isSuccess = s.decryptStatus === 'SUCCESS';
                const isDanger = s.decryptStatus === 'DANGER';
                const isDecrypting = decrypting.has(s.id);
                // 双信封轨（T17 + 阶段2.5）：新轨分派（dual-v2|dual-v3；envelopeVersion 由项目详情派生下发）
                const isDual = isDualTrack(s.envelopeVersion);
                const isV3 = isDualV3(s.envelopeVersion);
                const outerDone = !!s.outerDecryptedAt;
                // P1-4：参标=已投递——未投递/已撤回名册行的行级操作收口（见操作列）
                const isSubmitted = s.submitStatus === '已提交';
                const attribution = s.dangerAttribution ?? null;
                const isOuterDecrypting = outerDecrypting.has(s.id);
                const canAct = !!session && project.stage === 'OPENING' && !session.pausedAt;
                // 归因徽标（§5.5）：BIDDER=撤销·投标人责任 / PLATFORM=撤回·平台责任 / UNKNOWN=待裁决
                const attributionMeta = attribution === 'BIDDER'
                  ? { label: '撤销 · 投标人责任', cls: 'text-[var(--danger)] bg-[oklch(0.66_0.175_27_/_0.14)]' }
                  : attribution === 'PLATFORM'
                    ? { label: '撤回 · 平台责任', cls: 'text-[var(--warning)] bg-[oklch(0.78_0.12_83_/_0.16)]' }
                    : attribution === 'UNKNOWN'
                      ? { label: '待裁决', cls: 'text-[oklch(0.46_0.11_65)] bg-[oklch(0.78_0.12_83_/_0.2)] animate-pulse' }
                      : null;
                // 唱标状态由该供应商的开标记录决定：无记录→唱标；待供应商确认→可重录（后端 upsert）；
                // 已确认/异议态记录后端 409（RECORD_LOCKED/RECORD_ALREADY_CONFIRMED）→ 只读「已唱标」
                const record = project.openingRecords.find(r => r.bidSupplierId === s.id);
                return (
                  <tr key={s.id} className={`transition-all ${
                    isSuccess ? 'animate-[flash_500ms_ease-out]' : isDanger ? 'animate-[shake_300ms_ease-out]' : ''
                  }`}>
                    <td className="relative px-5 py-3 font-medium text-[color:var(--foreground)]">
                      {s.supplierName}
                      {/* Scanning line overlay for RUNNING */}
                      {isRunning && (
                        <div className="absolute inset-0 animate-[scan_1.5s_linear_infinite] bg-gradient-to-b from-transparent via-[oklch(0.5_0.16_258_/_0.08)] to-transparent" />
                      )}
                    </td>
                    <td className="px-5 py-3 font-mono tracking-tight text-[color:var(--accent-strong)]">{s.receiptNo || '—'}</td>
                    <td className="px-5 py-3 text-[color:var(--muted-foreground)]">
                      <div>{s.encryptStatus}</div>
                      {/* T17：双信封 v2 外层状态（管理方解外层进度的事实锚） */}
                      {isDual && (
                        <div className="mt-1">
                          {outerDone ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[oklch(0.71_0.11_164_/_0.16)] px-2 py-0.5 text-[10px] font-semibold text-[var(--success)]">
                              <Shield size={10} strokeWidth={1.7} /> 外层已解
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[oklch(0.78_0.12_83_/_0.16)] px-2 py-0.5 text-[10px] font-semibold text-[oklch(0.46_0.11_65)]">
                              <Lock size={10} strokeWidth={1.7} /> 外层未解
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-3">
                      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-wide ${isRunning ? 'animate-pulse' : ''} ${c.cls}`}>
                        {isRunning && <Loader size={10} className="animate-spin" />}
                        {label}
                      </span>
                      {isDual && attributionMeta && (
                        <span className={`ml-1.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold tracking-wide ${attributionMeta.cls}`}>
                          {attributionMeta.label}
                        </span>
                      )}
                      {/* A-112：异常行直显失败原因（truncate+title 悬停全文，审计要求的主持端可见性） */}
                      {s.decryptError && (
                        <div title={s.decryptError} className="mt-1 max-w-[240px] truncate text-[10.5px] leading-4 text-[var(--danger)]">
                          {s.decryptError}
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-3 font-mono text-[11px] tracking-tight text-[color:var(--muted-foreground)]">
                      {s.decryptedAt
                        ? new Date(s.decryptedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
                        : '—'}
                    </td>
                    <td className="px-5 py-3">
                      {s.confirmStatus === 'CONFIRMED' ? (
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="flex items-center gap-1 text-[12px] text-[var(--success)]"><CheckCircle size={12} strokeWidth={1.5} /> 已确认</span>
                          {/* A-114：确认签名徽标（数据源=剥壳摘要；完整签名仅在本人视图与开标文件包） */}
                          {record?.confirmSignature ? (
                            <span className="inline-flex items-center rounded-full bg-[oklch(0.71_0.11_164_/_0.16)] px-2 py-0.5 text-[10px] font-semibold text-[var(--success)]">已电子签名</span>
                          ) : (
                            <span className="inline-flex items-center rounded-full bg-[oklch(0.6_0.04_258_/_0.12)] px-2 py-0.5 text-[10px] font-semibold text-[color:var(--muted-foreground)]">未签名</span>
                          )}
                        </span>
                      ) : s.confirmStatus === 'EXCEPTION' ? (
                        <span className="flex items-center gap-1 text-[12px] text-[var(--danger)]"><AlertTriangle size={12} strokeWidth={1.5} /> 异常</span>
                      ) : (
                        <span className="text-[12px] text-[color:var(--muted-foreground)]">待确认</span>
                      )}
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-3">
                        {/* P1-4：未投递/已撤回家不是参标家（后端 H4 已按 isSubmittedRow 排除出开标完成度）——
                            行级操作（解密/唱标/定性/裁决等）一律收口，防把从未投标的家定性为解密异常 */}
                        {!isSubmitted ? (
                          <span className="text-[11px] font-semibold text-[color:var(--muted-foreground)]">
                            {s.submitStatus === '已撤回' ? '已撤回 · 不参与开标' : '未投递 · 不参与开标'}
                          </span>
                        ) : (
                        <>
                        {/* T17：双信封 v2——管理方解外层（§5.2；幂等，重复调用返回 skipped） */}
                        {isDual && !outerDone && canAct && canHost && remaining > 0 && (
                          <button type="button" onClick={() => handleDecryptOuter(s.id)} disabled={isOuterDecrypting || bulkOuterDecrypting}
                            className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--accent-strong)] transition-colors hover:text-[var(--accent)] disabled:opacity-50">
                            {isOuterDecrypting ? <LoaderCircle size={12} className="animate-spin" /> : <Unlock size={12} strokeWidth={1.5} />}
                            {isOuterDecrypting ? `解外层中 ${decryptElapsed}s` : '解外层'}
                          </button>
                        )}
                        {/* T17：外层已解、等待供应商自行解密上传（主持端无代解密通道） */}
                        {isDual && outerDone && !isSuccess && !isDanger && (
                          <span className="flex items-center gap-1 text-[11px] font-semibold text-[color:var(--muted-foreground)]">
                            <Loader size={12} strokeWidth={1.5} /> 待供应商解密
                          </span>
                        )}
                        {canHost && isSuccess && project.stage === 'OPENING' && (
                          !record ? (
                            <button type="button" onClick={() => openRecordEntry(s)} disabled={recordEntryLoading && recordEntry?.bidSupplierId === s.id}
                              className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--accent-strong)] transition-colors hover:text-[var(--accent)] disabled:opacity-50">
                              <Volume2 size={12} strokeWidth={1.5} /> 唱标
                            </button>
                          ) : record.confirmStatus === '待供应商确认' ? (
                            <>
                              {/* dual-v3：值来自加密承诺（fieldsCommit），主持人只读核对——不可重录修改；
                                  dual-v2 仍走人工录入轨（可重录+MISMATCH 确认重试） */}
                              {isV3 ? (
                                <button type="button" onClick={() => openRecordEntry(s, true)} disabled={recordEntryLoading && recordEntry?.bidSupplierId === s.id}
                                  className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[color:var(--muted-foreground)] transition-colors hover:text-[var(--foreground)] disabled:opacity-50">
                                  <Eye size={12} strokeWidth={1.5} /> 查看唱标
                                </button>
                              ) : (
                                <button type="button" onClick={() => openRecordEntry(s, true)} disabled={recordEntryLoading && recordEntry?.bidSupplierId === s.id}
                                  className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[color:var(--muted-foreground)] transition-colors hover:text-[var(--foreground)] disabled:opacity-50">
                                  <PencilLine size={12} strokeWidth={1.5} /> 重录唱标
                                </button>
                              )}
                              {/* P1-1（第三波）：缺席视为无异议——供应商解密成功后失联/拒不确认的现场出口
                                  （后端 @Roles admin/leader；缺席只能视为无异议，不得反向定性异常） */}
                              {(me?.role === 'admin' || me?.role === 'leader') && (
                                <button type="button"
                                  onClick={() => setReasonDialog({
                                    title: `缺席视为确认 — ${s.supplierName}`,
                                    placeholder: '如：电话多次未接、现场离席，经核实视为无异议',
                                    minLen: 5,
                                    submitLabel: '视为无异议确认',
                                    description: '该供应商已解密成功但未确认唱标。缺席视为确认将置为「已确认」、开标记录记「缺席视为确认」，并写入高风险监督日志——请填写事实性理由。',
                                    onSubmit: async (reason) => { await overrideDispute(project.id, s.id, reason, 'confirmed'); toast.success('已视为无异议确认'); onRefresh(); },
                                  })}
                                  className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--warning)] transition-colors hover:text-[var(--accent-strong)]">
                                  <CheckCircle size={12} strokeWidth={1.5} /> 视为确认
                                </button>
                              )}
                            </>
                          ) : (
                            <span className="flex items-center gap-1 text-[11px] font-semibold text-[color:var(--muted-foreground)]">
                              <CheckCircle size={12} strokeWidth={1.5} /> 已唱标
                            </span>
                          )
                        )}
                        {/* 窗口过期后的未解密定性通道（后端已放宽 PENDING/RUNNING）；dual-v2 行改用归因裁决 */}
                        {!!session && remaining <= 0 && project.stage === 'OPENING' && !isSuccess && !isDanger && !isDual && (
                          <button type="button"
                            onClick={() => setReasonDialog({
                              title: `解密异常定性 — ${s.supplierName}`,
                              placeholder: '如：供应商未在解密窗口内完成解密 / 文件完整性校验不通过',
                              minLen: 5,
                              submitLabel: '确认定性',
                              description: '定性后该供应商解密状态将记为「解密异常」，计入开标记录与监督日志，请填写事实性原因。',
                              onSubmit: async (reason) => { await acceptSupplierDanger(project.id, s.id, reason); toast.success('已定性为解密异常'); onRefresh(); },
                            })}
                            className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--danger)] transition-colors hover:opacity-80 disabled:opacity-50">
                            定性异常
                          </button>
                        )}
                        {/* T17：归因裁决入口（UNKNOWN 家 / 窗口关闭后的未归因候选；裁决即落终局） */}
                        {canHost && isDual && !isSuccess && (attribution === 'UNKNOWN' || (!attribution && windowExpired)) && (
                          <button type="button" disabled={adjudgeSubmitting && adjudgeTarget?.id === s.id}
                            onClick={() => openAdjudge(s, 'unknown')}
                            className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[oklch(0.46_0.11_65)] transition-colors hover:text-[var(--accent-strong)] disabled:opacity-50">
                            <Gavel size={12} strokeWidth={1.5} /> 裁决
                          </button>
                        )}
                        {/* T15 纠错通道：BIDDER→PLATFORM 改判（撤销判定更正为撤回） */}
                        {canHost && isDual && isDanger && attribution === 'BIDDER' && (
                          <button type="button" disabled={adjudgeSubmitting && adjudgeTarget?.id === s.id}
                            onClick={() => openAdjudge(s, 'rejudge')}
                            className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--warning)] transition-colors hover:text-[var(--accent-strong)] disabled:opacity-50">
                            <Gavel size={12} strokeWidth={1.5} /> 改判平台责任
                          </button>
                        )}
                        {/* T13 硬前置：平台责任家重置解密机会（窗口须开，关闭时隐藏——需先延长窗口） */}
                        {canHost && isDual && isDanger && attribution === 'PLATFORM' && canAct && !windowExpired && (
                          <button type="button" disabled={adjudgeSubmitting && adjudgeTarget?.id === s.id}
                            onClick={() => openAdjudge(s, 'reset')}
                            className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--success)] transition-colors hover:text-[var(--accent-strong)] disabled:opacity-50">
                            <RotateCcw size={12} strokeWidth={1.5} /> 重置解密机会
                          </button>
                        )}
                        {/* 接受解密失败（裁定2 A 档：后端 accept-danger 已挂 AssignedHostGuard，前端按 canHost 收口同口径；legacy 代解密剪除后仅新轨 DANGER 处置） */}
                        {canHost && isDanger && project.stage === 'OPENING' && !isDual && (
                          <>
                            <button type="button"
                              onClick={() => setReasonDialog({
                                title: '确认接受解密失败',
                                placeholder: '请填写确认接受解密失败的原因：',
                                minLen: 1,
                                submitLabel: '确认接受',
                                onSubmit: async (reason) => { await acceptSupplierDanger(project.id, s.id, reason); toast.success('已确认接受解密失败'); onRefresh(); },
                              })}
                              className="flex items-center gap-1 text-[11px] font-semibold tracking-tight text-[var(--muted-foreground)] transition-colors hover:text-[var(--foreground)]">
                              <AlertTriangle size={12} strokeWidth={1.5} /> 接受
                            </button>
                          </>
                        )}
                        </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {/* A-102/104：保证金到账台账（主持人；bondRequired 项目 OPENING 阶段） */}
      {bondLedgerVisible && (
      <Card>
        <div className="flex items-center justify-between border-b border-[oklch(0.6_0.04_258_/_0.14)] px-6 py-4">
          <h2 className="text-sm font-bold text-[color:var(--foreground)]">保证金到账台账</h2>
          <span className="text-[11px] text-[color:var(--muted-foreground)]">
            {project.bondAmount != null ? `要求缴纳 ${Number(project.bondAmount).toLocaleString('zh-CN')} 元 · ` : '未设金额要求 · '}
            投标截止时间 {project.deadline ? new Date(project.deadline).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—'} 前到账
          </span>
        </div>
        {/* 登记表单（一家一条，重复登记按缴纳人覆盖更正） */}
        <div className="border-b border-[oklch(0.6_0.04_258_/_0.12)] bg-[oklch(0.985_0.006_258_/_0.6)] px-6 py-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
            <label className="text-xs font-semibold text-[color:var(--muted-foreground)]">
              缴纳人
              <NeuSelect value={bondLedgerForm.supplierName}
                onChange={e => setBondLedgerForm(f => ({ ...f, supplierName: e.target.value }))}
                className="mt-1 w-full">
                <option value="">— 选择已提交供应商 —</option>
                {project.suppliers.filter(s => s.submitStatus === '已提交').map(s =>
                  <option key={s.id} value={s.supplierName}>{s.supplierName}</option>)}
              </NeuSelect>
            </label>
            <label className="text-xs font-semibold text-[color:var(--muted-foreground)]">
              金额（元）
              <input type="number" min="0.01" max="999999999999.99" step="0.01" value={bondLedgerForm.amount}
                onChange={e => setBondLedgerForm(f => ({ ...f, amount: e.target.value }))}
                className="neu-input mt-1 w-full font-mono" placeholder="如 500000" />
            </label>
            <label className="text-xs font-semibold text-[color:var(--muted-foreground)]">
              到账时间
              <input type="datetime-local" value={bondLedgerForm.arrivedAt}
                onChange={e => setBondLedgerForm(f => ({ ...f, arrivedAt: e.target.value }))}
                className="neu-input mt-1 w-full" />
            </label>
            <label className="text-xs font-semibold text-[color:var(--muted-foreground)]">
              收款账户
              <input value={bondLedgerForm.account}
                onChange={e => setBondLedgerForm(f => ({ ...f, account: e.target.value }))}
                className="neu-input mt-1 w-full" placeholder="户名/尾号" />
            </label>
            <label className="text-xs font-semibold text-[color:var(--muted-foreground)]">
              支付形式
              <NeuSelect value={bondLedgerForm.payMethod}
                onChange={e => setBondLedgerForm(f => ({ ...f, payMethod: e.target.value }))}
                className="mt-1 w-full">
                <option value="">— 选择 —</option>
                {['转账', '保函', '支票', '其他'].map(m => <option key={m} value={m}>{m}</option>)}
              </NeuSelect>
            </label>
            <label className="text-xs font-semibold text-[color:var(--muted-foreground)]">
              备注
              <input value={bondLedgerForm.note}
                onChange={e => setBondLedgerForm(f => ({ ...f, note: e.target.value }))}
                className="neu-input mt-1 w-full" placeholder="选填" />
            </label>
          </div>
          <div className="mt-3 flex justify-end">
            <button type="button" onClick={() => void handleUpsertBondLedger()} disabled={bondLedgerSubmitting}
              className="neu-btn-primary is-water !h-[34px] text-xs disabled:opacity-50">
              {bondLedgerSubmitting ? '登记中…' : '登记到账'}
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="neu-table is-dense w-full">
            <thead>
              <tr className="text-[color:var(--muted-foreground)]">
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">缴纳人</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">金额（元）</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">到账时间</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">收款账户</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">支付形式</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">备注</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">台账比对</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">操作</th>
              </tr>
            </thead>
            <tbody>
              {bondLedgerLoading ? (
                <tr><td colSpan={8} className="px-5 py-12 text-center text-[13px] text-[color:var(--muted-foreground)]">台账加载中…</td></tr>
              ) : bondLedgerError ? (
                <tr><td colSpan={8} className="px-5 py-12 text-center text-[13px] text-[var(--danger)]">台账加载失败：{bondLedgerError}</td></tr>
              ) : bondLedger.length === 0 ? (
                <tr><td colSpan={8} className="px-5 py-12 text-center text-[13px] text-[color:var(--muted-foreground)]">暂无到账登记——请在上方按银行到账回单登记</td></tr>
              ) : bondLedger.map(row => {
                // A-104 比对徽标（客户端同口径计算；hasVoucher 维不在台账上下文，跳过）
                const bondIssues = evaluateBondCompliance({
                  hasLedger: true,
                  amount: Number(row.amount),
                  arrivedAt: row.arrivedAt,
                  payMethod: row.payMethod,
                  requiredAmount: project.bondAmount != null ? Number(project.bondAmount) : null,
                  deadline: project.deadline,
                  bondStatus: project.openingRecords.find(r => r.supplierName === row.supplierName)?.bondStatus ?? null,
                });
                return (
                  <tr key={row.id}>
                    <td className="px-5 py-3 font-medium text-[color:var(--foreground)]">{row.supplierName}</td>
                    <td className="px-5 py-3 font-mono font-bold tracking-tight text-[color:var(--foreground)]">{Number(row.amount).toLocaleString('zh-CN')}</td>
                    <td className="px-5 py-3 font-mono text-[11px] tracking-tight text-[color:var(--muted-foreground)]">
                      {new Date(row.arrivedAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}
                    </td>
                    <td className="px-5 py-3 text-[color:var(--muted-foreground)]">{row.account}</td>
                    <td className="px-5 py-3 text-[color:var(--muted-foreground)]">{row.payMethod}</td>
                    <td className="px-5 py-3 text-[color:var(--muted-foreground)]">{row.note || '—'}</td>
                    <td className="px-5 py-3">
                      {bondIssues.length === 0 ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[oklch(0.71_0.11_164_/_0.16)] px-2 py-0.5 text-[10px] font-semibold text-[var(--success)]">
                          <Shield size={10} strokeWidth={1.7} /> 台账相符
                        </span>
                      ) : (
                        <span title={bondIssues.map(i => i.message).join('；')}
                          className="inline-flex cursor-help items-center gap-1 rounded-full bg-[oklch(0.66_0.175_27_/_0.16)] px-2 py-0.5 text-[10px] font-semibold text-[var(--danger)]">
                          <AlertTriangle size={10} strokeWidth={1.7} /> 不符
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-3">
                      <button type="button" onClick={() => void handleRemoveBondLedger(row)} disabled={bondLedgerDeleting.has(row.id)}
                        className="neu-btn-soft is-danger !h-[26px] !px-2.5 !text-[11px] disabled:opacity-50">
                        {bondLedgerDeleting.has(row.id) ? '删除中…' : '删除'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      )}

      {/* Opening records */}
      <Card>
        <div className="flex items-center justify-between border-b border-[oklch(0.6_0.04_258_/_0.14)] px-6 py-4">
          <h2 className="text-sm font-bold text-[color:var(--foreground)]">
            开标记录
          </h2>
          <span className="text-[11px] text-[color:var(--muted-foreground)]">
            {sortedRecords.length} 条 · 异议先行
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="neu-table is-dense w-full">
            <thead>
              <tr className="text-[color:var(--muted-foreground)]">
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">供应商</th>
                {tableFields.map(f => (
                  <th key={f.key} className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">{f.label}</th>
                ))}
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">确认状态</th>
                <th className="px-5 py-3 text-[11px] font-medium uppercase tracking-wider">操作</th>
              </tr>
            </thead>
            <tbody>
              {sortedRecords.length === 0 ? (
                <tr><td colSpan={recordTableColSpan} className="px-5 py-12 text-center text-[13px] text-[color:var(--muted-foreground)]">暂无开标记录</td></tr>
              ) : sortedRecords.map((r) => {
                const sm = openingStatusMeta(r.confirmStatus);
                const isDisputed = r.confirmStatus === '供应商提出异议';
                const disputeOpen = inlineDispute === r.id;
                return (
                  <React.Fragment key={r.id}>
                    <tr className={`align-top transition-colors ${
                      isDisputed ? 'border-l-4 border-l-[var(--danger)] bg-[oklch(0.66_0.175_27_/_0.08)]' : ''
                    }`}>
                      <td className="px-5 py-3 font-medium text-[color:var(--foreground)]">
                        {r.supplierName}
                        {/* dual-v3 来源标识：值来自加密承诺（dual-v2 唱标值来自解密上传/人工录入，不标） */}
                        {isDualV3((project.suppliers.find(s => s.supplierName === r.supplierName)?.envelopeVersion)) && (
                          <span className="ml-1 inline-flex items-center" title="唱标值来自加密承诺，自动公布">
                            <ShieldCheck size={12} strokeWidth={1.75} className="text-[var(--success)]" />
                          </span>
                        )}
                        {r.objectionReason && <div className="mt-1 text-[11px] font-normal text-[var(--danger)]">异议：{r.objectionReason}</div>}
                        {r.handleResult && <div className="mt-1 text-[11px] font-normal text-[color:var(--muted-foreground)]">处理：{r.handleResult}</div>}
                      </td>
                      {/* A-113：字段列按项目配置渲染（法定列沿用既有单元格样式，动态列取 customFields） */}
                      {tableFields.map(f => renderRecordCell(f, r))}
                      <td className="px-5 py-3">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-wide ${sm.cls}`}>{sm.label}</span>
                      </td>
                      <td className="px-5 py-3">
                        {canHost && isDisputed && project.stage === 'OPENING' && (
                          <button type="button" onClick={() => { setInlineDispute(disputeOpen ? null : r.id); setDisputeHandleResult(''); setDisputeHandleConfirm(null); }}
                            className={`flex items-center gap-1 text-[11px] font-semibold tracking-tight transition-colors ${
                              disputeOpen ? 'text-[color:var(--muted-foreground)]' : 'text-[var(--accent-strong)] hover:text-[var(--accent)]'
                            }`}>
                            <Shield size={12} strokeWidth={1.5} /> {disputeOpen ? '收起处理' : '处理异议'}
                          </button>
                        )}
                      </td>
                    </tr>
                    {/* Inline dispute handling panel */}
                    {disputeOpen && (
                      <tr key={`${r.id}-dispute`}>
                        <td colSpan={recordTableColSpan} className="border-b border-[oklch(0.78_0.12_83_/_0.3)] bg-[oklch(0.985_0.006_258_/_0.7)]">
                          <div className="space-y-3 px-5 py-4">
                            <div className="flex items-start gap-2">
                              <Shield size={14} className="mt-0.5 flex-shrink-0 text-[oklch(0.46_0.11_65)]" />
                              <div className="flex-1">
                                <p className="mb-0.5 text-sm font-bold text-[color:var(--foreground)]">处理 {r.supplierName} 的异议</p>
                                {r.objectionReason && (
                                  <p className="mb-2 text-xs text-[color:var(--muted-foreground)]">异议原因：{r.objectionReason}</p>
                                )}
                                <textarea
                                  value={disputeHandleResult}
                                  onChange={e => setDisputeHandleResult(e.target.value)}
                                  placeholder="输入处理结果说明…"
                                  className="h-20 w-full resize-y rounded-xl bg-[oklch(0.99_0.004_258)] px-3 py-2 text-xs text-[color:var(--foreground)] shadow-[inset_2px_2px_4px_oklch(0.55_0.03_258_/_0.08),inset_-2px_-2px_4px_oklch(1_0_0_/_0.6)] focus:outline-none"
                                />
                              </div>
                            </div>
                            <div className="flex items-center justify-end gap-2">
                              <button type="button" onClick={() => setInlineDispute(null)}
                                className="neu-btn-soft h-[34px] text-xs">取消</button>
                              <button type="button" onClick={() => handleResolveDispute(r.id, disputeHandleResult, false)}
                                className="neu-btn-soft is-danger h-[34px] text-xs disabled:opacity-50"
                                disabled={!disputeHandleResult.trim() || disputeSubmitting}>{disputeSubmitting ? '处理中…' : '退回异议'}</button>
                              <button type="button" onClick={() => handleResolveDispute(r.id, disputeHandleResult, true)}
                                className="neu-btn-primary is-water is-success !h-[34px] text-xs disabled:opacity-50"
                                disabled={!disputeHandleResult.trim() || disputeSubmitting}>{disputeSubmitting ? '处理中…' : '确认受理'}</button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <StartOpeningDialog
        open={startOpen}
        projectId={projectId}
        onClose={() => setStartOpen(false)}
        onStarted={() => {
          setStartOpen(false);
          onRefresh();
        }}
      />

      {/* T17：解密失败归因裁决弹窗（unknown/rejudge/reset 三模式共用） */}
      <AdjudicateDialog
        open={adjudgeTarget !== null}
        supplierName={adjudgeTarget?.name ?? ''}
        mode={adjudgeTarget?.mode ?? 'unknown'}
        procurementMethod={project.procurementMethod}
        windowOpen={!windowExpired}
        submitting={adjudgeSubmitting}
        onConfirm={handleAdjudge}
        onClose={() => setAdjudgeTarget(null)}
      />

      {/* 唱标信息录入（修复开标闭环：解密后主持人补录报价/工期/质量/保证金） */}
      {recordEntry && (
        /* O10：遮罩点击不再关弹窗——已填报价/工期草稿易误触丢失，关闭走「取消」按钮 */
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--background)]/60 backdrop-blur-sm">
          <div className="bid-dialog flex max-h-[85vh] w-[480px] flex-col p-6" onClick={e => e.stopPropagation()}>
            <div className="shrink-0">
              <h3 className="text-base font-black text-[color:var(--foreground)]">
                {recordEntry.readOnly ? '查看唱标信息' : recordEntry.reentry ? '重录唱标信息' : '录入唱标信息'} — {recordEntry.supplierName}
              </h3>
              <p className="mt-1 text-xs text-[color:var(--muted-foreground)]">
                {recordEntry.readOnly
                  ? (sealedCustomReadOnly || dynamicEntryFields.length === 0
                    ? '唱标值由加密承诺验证生成，不可修改；主持人仅补充保证金判定。'
                    : '唱标值由加密承诺验证生成，不可修改；主持人仅补充保证金判定与自定义字段。')
                  : `据解密后的投标内容填写，提交后${recordEntry.reentry ? '覆盖原开标记录，供应商尚未确认' : '生成开标记录，待供应商确认'}。`}
              </p>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
            {recordEntry.readOnly && recordDraftLoadFailed && (
              <div className="mt-3 flex items-center justify-between gap-2 rounded-lg bg-[oklch(0.66_0.175_27_/_0.10)] px-3 py-2 text-xs text-[var(--danger)]">
                <span>唱标信息加载失败，暂不可保存</span>
                <button
                  type="button"
                  onClick={() => void openRecordEntry({ id: recordEntry.bidSupplierId, supplierName: recordEntry.supplierName, envelopeVersion: 'dual-v3' }, Boolean(recordEntry.reentry))}
                  className="neu-btn-xs is-danger shrink-0"
                >
                  刷新
                </button>
              </div>
            )}
            {recordEntry.readOnly && recordEntryLoading && (
              <div className="mt-3 flex items-center gap-2 text-xs text-[color:var(--muted-foreground)]">
                <LoaderCircle size={14} className="animate-spin" />
                <span>正在加载唱标信息…</span>
              </div>
            )}
            {recordEntry.readOnly && (
              <>
                {/* 裁定③（2026-11-12，bug#60）：顶部只读摘要区——法定唱标值及（新提交）加密承诺附加唱标项以只读值块呈现
                    （裁定①：查看态不再复用录入表单控件渲染已密封字段），主持人下方仅补充可编辑项 */}
                <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-[oklch(0.71_0.11_164_/_0.10)] px-3 py-2 text-[11px] font-semibold text-[var(--success)]">
                  <ShieldCheck size={13} strokeWidth={1.75} />
                  来自加密承诺 · 自动公布
                </div>
                <div className="bid-tile mt-2 grid grid-cols-2 gap-x-4 gap-y-3 rounded-[14px] p-3.5">
                  {entryFields.filter(f => isStatutoryKey(f.key) && f.key !== 'bondStatus').map(f => {
                    const v = f.key === 'amount' ? recordDraft.amount : f.key === 'period' ? recordDraft.period : recordDraft.qualityTarget;
                    return (
                      <div key={f.key} className={f.key === 'qualityTarget' ? 'col-span-2 min-w-0' : 'min-w-0'}>
                        <div className="text-[10px] font-bold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
                          {f.key === 'amount' ? `${f.label}（${recordDraft.amountUnit ?? '元'}）` : f.label}
                        </div>
                        <div
                          title={v.trim() ? v : undefined}
                          className={`mt-1 truncate text-sm font-bold text-[color:var(--foreground)] ${f.key === 'amount' ? 'font-mono tabular-nums' : ''}`}>
                          {v.trim() || '—'}
                        </div>
                      </div>
                    );
                  })}
                  {sealedCustomReadOnly && dynamicEntryFields.map(f => {
                    const v = recordDraft.customFields[f.key] ?? '';
                    return (
                      <div key={f.key} className="min-w-0">
                        <div className="text-[10px] font-bold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
                          {f.label}
                        </div>
                        <div
                          title={v.trim() ? v : undefined}
                          className={`mt-1 truncate text-sm font-bold text-[color:var(--foreground)] ${f.type === 'number' ? 'font-mono tabular-nums' : ''}`}>
                          {v.trim() || '—'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
            {/* 头部/内容隔离线（2026-11-11 用户裁定）：壳自带 p-6 内边距，线不加 mx 即与内容区对齐；下方表单区自带 mt-4（readOnly 态 mt-2）故只留上间距 */}
            <div className="mt-3 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            {/* A-113：字段按项目配置序渲染——法定四键沿用既有控件（含 A-104 台账提示/凭证链接/密封 409 双确认流在提交侧），
                动态键按 type 渲染 input/select；label 用配置 label（默认配置下与既有文案一致即零漂移） */}
            {recordEntry.readOnly && (
              <div className="mt-3 text-[11px] font-bold uppercase tracking-[.06em] text-[var(--muted-foreground)]">主持人补充</div>
            )}
            <div className={recordEntry.readOnly ? 'mt-2 grid grid-cols-2 gap-3' : 'mt-4 grid grid-cols-2 gap-3'}>
              {entryFields.map(f => {
                if (recordEntry.readOnly && isStatutoryKey(f.key) && f.key !== 'bondStatus') return null; // 裁定①：法定字段已上移只读摘要区
                if (sealedCustomReadOnly && !isStatutoryKey(f.key)) return null; // 加密承诺附加唱标项已上移只读摘要区，不可由主持人改写
                if (isStatutoryKey(f.key)) {
                  // 法定四键：label 用配置（amount 恒为金额，单位后缀随轨道口径——dual-v2 预填为万元，
                  // 旧轨为元；表单标错单位是主持人录入歧义的源头，2026-09-14）
                  const labelText = f.key === 'amount' ? `${f.label}（${recordDraft.amountUnit ?? '元'}）` : f.label;
                  if (f.key === 'bondStatus') {
                    return (
                      <label key={f.key} className="text-xs font-semibold text-[color:var(--muted-foreground)]">
                        {labelText}
                        <NeuSelect value={recordDraft.bondStatus}
                          onChange={e => setRecordDraft(d => ({ ...d, bondStatus: e.target.value }))}
                          className="mt-1 w-full">
                          <option value="">— 请核对凭证后选择 —</option>
                          {BOND_STATUS_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
                        </NeuSelect>
                        {/* A-104：到账台账自动比对提示（null=项目不要求保证金/早期守卫，不渲染）——span 块级化，label 内容模型不含块级元素 */}
                        {recordDraft.bondCompliance && (
                          recordDraft.bondCompliance.issues.length > 0 ? (
                            <span className="mt-1 block rounded-[8px] bg-[oklch(0.66_0.175_27_/_0.08)] px-3 py-2 text-[11px] leading-relaxed text-[var(--danger)]">
                              保证金台账比对不符：{recordDraft.bondCompliance.issues.map(i => i.message).join('；')}
                            </span>
                          ) : (
                            <span className="mt-1 block rounded-[8px] bg-[oklch(0.71_0.11_164_/_0.08)] px-3 py-2 text-[11px] text-[var(--success)]">保证金台账比对相符</span>
                          )
                        )}
                        {bidBondAssetId && (
                          <a href={`/api/upload/files/${bidBondAssetId}`} target="_blank" rel="noopener"
                             className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-[var(--accent-strong)] hover:underline">
                            <FileText size={12} strokeWidth={1.5} /> 查看保证金凭证
                          </a>
                        )}
                      </label>
                    );
                  }
                  const statutoryValue = f.key === 'amount' ? recordDraft.amount
                    : f.key === 'period' ? recordDraft.period : recordDraft.qualityTarget;
                  const statutoryPlaceholder = f.key === 'amount' ? (recordDraft.amountUnit === '万元' ? '如 153.95（万元）' : '如 980000')
                    : f.key === 'period' ? '如 180天' : `如 满足${tenderDocumentLabel(project.procurementMethod)}要求（按投标承诺）`;
                  return (
                    <label key={f.key} className="text-xs font-semibold text-[color:var(--muted-foreground)]">
                      {labelText}
                      {/* readOnly 态法定字段已在顶部摘要区渲染（裁定①），此控件仅非 readOnly 可达——
                          2026-11-16 bug#60 评审 P2：旧 disabled/灰态分支为不可达死代码，已清 */}
                      <input value={statutoryValue}
                        onChange={e => setRecordDraft(d => f.key === 'amount'
                          ? { ...d, amount: e.target.value }
                          : f.key === 'period' ? { ...d, period: e.target.value } : { ...d, qualityTarget: e.target.value })}
                        className={`neu-input mt-1 w-full ${f.key === 'amount' ? 'font-mono' : ''}`}
                        placeholder={statutoryPlaceholder} />
                    </label>
                  );
                }
                // 动态键：text/number→input（number 带 decimal 软键盘）、select→下拉；required 标星
                const value = recordDraft.customFields[f.key] ?? '';
                const onCustomChange = (v: string) => setRecordDraft(d => ({ ...d, customFields: { ...d.customFields, [f.key]: v } }));
                return (
                  <label key={f.key} className="text-xs font-semibold text-[color:var(--muted-foreground)]">
                    {f.label}{f.required ? ' *' : ''}
                    {f.type === 'select' ? (
                      <NeuSelect value={value} onChange={e => onCustomChange(e.target.value)}
                        className="mt-1 w-full">
                        <option value="">— 请选择 —</option>
                        {(f.options ?? []).map(o => <option key={o} value={o}>{o}</option>)}
                      </NeuSelect>
                    ) : (
                      <input value={value} onChange={e => onCustomChange(e.target.value)}
                        inputMode={f.type === 'number' ? 'decimal' : undefined}
                        className={`neu-input mt-1 w-full ${f.type === 'number' ? 'font-mono' : ''}`}
                        placeholder={f.type === 'number' ? '如 120' : `按${tenderDocumentLabel(project.procurementMethod)}约定填写`} />
                    )}
                  </label>
                );
              })}
            </div>
            </div>
            <div className="mt-5 flex shrink-0 justify-end gap-3">
              <button type="button" onClick={() => setRecordEntry(null)}
                className="neu-btn-soft h-[38px] text-xs">取消</button>
              <button type="button" onClick={() => void handleEnterRecord()} disabled={recordEntryLoading || (recordEntry.readOnly && recordDraftLoadFailed)}
                className="neu-btn-primary is-water !h-[38px] text-xs">{recordEntry.readOnly ? '保存补充信息' : '提交唱标'}</button>
            </div>
          </div>
        </div>
      )}

      {/* 收尾：统一原因弹窗（定性异常/暂停开标/接受解密失败三处共用，替代裸 prompt） */}
      {reasonDialog && (
        <div className="bid-overlay" onClick={() => { if (!reasonBusy) { setReasonDialog(null); setReasonText(''); } }}>
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[min(480px,92vw)] px-6 py-5" role="dialog" aria-modal="true" aria-label={reasonDialog.title} onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-black text-[color:var(--foreground)]">{reasonDialog.title}</h3>
            {reasonDialog.description && <p className="mb-2 text-xs text-[color:var(--muted-foreground)]">{reasonDialog.description}</p>}
            {/* 头部/内容隔离线（2026-11-11 用户裁定）：壳自带 px-6 内边距，线不加 mx 即与内容区对齐 */}
            <div className="my-3 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <textarea
              className="neu-input w-full text-sm"
              rows={3}
              maxLength={200}
              placeholder={reasonDialog.placeholder}
              value={reasonText}
              onChange={(e) => setReasonText(e.target.value)}
              disabled={reasonBusy}
            />
            {(reasonDialog.minLen ?? 0) > 0 && reasonText.trim().length < (reasonDialog.minLen ?? 0) && (
              <p className="mt-1 text-[10px] text-[color:var(--muted-foreground)]">
                至少 {(reasonDialog.minLen ?? 0)} 字，当前 {reasonText.trim().length} 字
              </p>
            )}
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" className="neu-btn-soft !h-8 !text-xs" disabled={reasonBusy} onClick={() => { setReasonDialog(null); setReasonText(''); }}>取消</button>
              <button
                type="button"
                className="neu-btn-primary is-water !h-8 !text-xs"
                disabled={reasonBusy || reasonText.trim().length < (reasonDialog.minLen ?? 0)}
                onClick={async () => {
                  setReasonBusy(true);
                  try {
                    await reasonDialog.onSubmit(reasonText.trim());
                    setReasonDialog(null);
                    setReasonText('');
                  } catch (e) {
                    toast.error(userFacingMessage(e, '操作失败'));
                  } finally {
                    setReasonBusy(false);
                  }
                }}
              >
                {reasonBusy ? '处理中…' : reasonDialog.submitLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* confirm 普查专批：受控确认弹窗（danger 态，!z-[60] 盖过 bid-overlay z-50） */}
      {dialog}
    </div>
  );
}
