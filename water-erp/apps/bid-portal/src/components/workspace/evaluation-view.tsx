'use client';

/**
 * 开评标门户的评标管理工作区：启动评标、查看专家状态与评分矩阵、
 * 预览供应商排名、生成评标结果和查看专家批注。
 * 归档由采购工作台处理；页面通过 socket 接收实时更新。
 */



import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, BellRing, CalendarClock, CheckCircle2, ChevronRight, ClipboardCheck, Copy, Crown,
  Clock, Eye, EyeOff, FileCheck, KeyRound, MessageSquare, MonitorSmartphone, Play, RotateCcw, ShieldCheck, Sparkles, Star, Trophy, UserCheck, X,
} from 'lucide-react';
import {
  extendEvaluation,
  generateEvaluationResults,
  setEvaluationWinner,
  nudgeExperts,
  reopenExpertScoring,
  getExpertMemoInkUrlForAdmin,
  getExpertVerification,
  getLiveOfficialScores,
  listEvaluationResults,
  listExpertMemosForAdmin,
  manualConfirmExpertVerification,
  confirmPairingPhotoExemption,
  unpairTabletPairing,
  rejectExpertVerification,
  retractExpertVerification,
  unverifyExpertIdentity,
  verifyExpertIdentity,
  startEvaluation,
  getRoomCode,
  rotateRoomCode,
  releaseLoginLock,
  type BidEvaluationResultInfo,
  type ExcludedSupplierInfo,
  type LiveOfficialScoresResponse,
  type ExpertMemoForAdmin,
  type ExpertVerificationMatrix,
  type ScoreCategory,
} from '@/lib/api/evaluation';
import { copyToClipboard } from '@/lib/copy-to-clipboard';
import type { BidProjectDetail } from '@/lib/types';
import { EXPERT_ROLE, formatBidPrice, summarizeEvaluationRules } from '@water-erp/shared';
import AiAnalysisCard from './ai-analysis-card';
import { ScoreDetailCard } from './score-detail-card';
import { Ring, FeedbackBanner, FEEDBACK_AUTOHIDE_MS } from './shared';
import { useBidUser } from '@/hooks/use-bid-user';
import { HelpTip } from '@/components/help-tip';
import { NeuSelect } from '@/components/neu-select';
import { userFacingMessage } from '@water-erp/client';

type Props = {
  projectId: string;
  project: BidProjectDetail | null;
  onChanged: () => void;
  /** 页级结果刷新信号（异议裁决联动废标等会删除评标结果——递增即重拉），同 ClarificationsBlock.refreshSignal 模式 */
  refreshSignal?: number;
};

const CATEGORY_ORDER: ScoreCategory[] = ['QUALIFICATION', 'RESPONSIVE', 'BUSINESS', 'TECHNICAL', 'PRICE'];
/** 通过性类别（满分 0，只记通过/不通过） */
const PASS_FAIL_CATEGORIES: ScoreCategory[] = ['QUALIFICATION', 'RESPONSIVE'];
const ANOMALY_THRESHOLD = 20; // 偏差 >20% 标异常
/** F19：评标时长相关共用常量（启动缺省/延期缺省/上下限与后端 extendEvaluationDeadline 硬校验对齐） */
const DEFAULT_EVALUATION_HOURS = 72;
const DEFAULT_EXTEND_HOURS = 24;
const EVAL_HOURS_MIN = 1;
const EVAL_HOURS_MAX = 720; // 与后端启动封顶 min(·,720)、延期 @Max(720) 同口径
const MS_PER_HOUR = 3600_000;

function memoDeviceLabel(sourceDevice: string): string {
  const [device, input] = sourceDevice.split('_');
  const dl = device === 'desktop' ? '桌面' : device === 'tablet' ? '平板' : device;
  const il = input === 'handwriting' ? '手写' : input === 'keyboard' ? '键盘' : input;
  return `${dl}·${il}`;
}

/* 聚合工具（移植自 bid-portal evaluate/page.tsx） */

interface ExpertSupplierCell {
  totalScore: number;
  /** 分母口径：全部 scoreItems 满分和（含未评项）——展示分母，同列可比 */
  maxScore: number;
  /** 已评项满分和——空格/纯通过性判定格的纳入判定用（通过性项 max=0，仅评通过性不构成可比百分制） */
  scoredMax: number;
  scoredCount: number;
  items: { scoreItemId: string; name: string; category: ScoreCategory; score: number; maxScore: number; passed?: boolean | null; reason?: string | null }[];
}
type ExpertSupplierMatrix = Map<string, Map<string, ExpertSupplierCell>>;

function buildExpertSupplierMatrix(project: BidProjectDetail): ExpertSupplierMatrix {
  const itemMap = new Map(project.scoreItems.map(si => [si.id, si]));
  // 分母口径：单元格满分对全部 scoreItems 累计（未评项 max 也计入）——部分评分与完整评分
  // 同列可比；评分进度由 scoredCount / scoreItems.length 表达，不随分母收缩。
  const fullMaxScore = project.scoreItems.reduce((sum, si) => sum + Number(si.maxScore), 0);
  const matrix: ExpertSupplierMatrix = new Map();
  for (const expert of project.experts) {
    const row: Map<string, ExpertSupplierCell> = new Map();
    for (const supplier of project.suppliers) {
      row.set(supplier.id, { totalScore: 0, maxScore: fullMaxScore, scoredMax: 0, scoredCount: 0, items: [] });
    }
    for (const record of expert.scoreRecords) {
      const item = itemMap.get(record.scoreItemId);
      if (!item) continue;
      const cell = row.get(record.supplierId);
      if (!cell) continue;
      const score = Number(record.score);
      cell.totalScore += score;
      cell.scoredMax += Number(item.maxScore);
      cell.scoredCount += 1;
      cell.items.push({
        scoreItemId: record.scoreItemId,
        name: item.name, category: item.category, score, maxScore: Number(item.maxScore),
        passed: record.passed, reason: record.reason,
      });
    }
    matrix.set(expert.id, row);
  }
  return matrix;
}

/** 各专家对同一供应商的百分制得分（用于偏差检测与实时均分） */
function supplierPercentScores(project: BidProjectDetail, matrix: ExpertSupplierMatrix, supplierId: string): number[] {
  const scores: number[] = [];
  // F4：均分只统计正选专家（候补无评分权限；与后端去极值口径一致）
  for (const expert of project.experts.filter(e => e.expertRole === EXPERT_ROLE.REGULAR)) {
    const cell = matrix.get(expert.id)?.get(supplierId);
    // 纳入判定用已评项满分和 scoredMax：未评格与「仅评通过性（max=0）」格都不构成百分制可比，
    // 不得以 0% 注入均分（分母 maxScore 已是全部项的稳定满分，不代表已评）
    if (cell && cell.scoredMax > 0) scores.push((cell.totalScore / cell.maxScore) * 100);
  }
  return scores;
}

/** F19：单元格偏差判定（清单与矩阵标色共用同一实现，防两处口径漂移）
 *  ——某专家对某供应商的百分制得分偏离全体均分 > ANOMALY_THRESHOLD */
function cellDeviationAnomaly(
  matrix: ExpertSupplierMatrix,
  avgBySupplier: Map<string, number>,
  expertId: string,
  supplierId: string,
): { pct: number; avg: number } | null {
  const cell = matrix.get(expertId)?.get(supplierId);
  // 纳入判定用 scoredMax（已评项满分和）——空格/仅通过性格不计入偏差检测（0% 不得参与比对）
  if (!cell || cell.scoredMax <= 0) return null;
  const pct = (cell.totalScore / cell.maxScore) * 100;
  const avg = avgBySupplier.get(supplierId) ?? 0;
  return avg > 0 && Math.abs(pct - avg) > ANOMALY_THRESHOLD ? { pct, avg } : null;
}

function StatTile({ label, value, sub, pct, color }: { label: string; value: string; sub: string; pct: number; color: string }) {
  return (
    <div className="bid-tile flex flex-1 items-center gap-2.5 rounded-[14px] px-3 py-2.5">
      <Ring pct={pct} color={color} />
      <div className="min-w-0">
        <div className="text-[10px] font-bold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">{label}</div>
        <div className="text-sm font-black tabular-nums tracking-[-0.02em] text-[var(--foreground)]">{value}</div>
        <div className="truncate text-[10px] text-[var(--muted-foreground)]">{sub}</div>
      </div>
    </div>
  );
}

/* 组件 */

export default function EvaluationView({ projectId, project, onChanged, refreshSignal }: Props) {
  const [results, setResults] = useState<BidEvaluationResultInfo[]>([]);
  /** 生成时排除的供应商（开标确认 EXCEPTION，未纳入排名）——仅生成响应携带 */
  const [excludedSuppliers, setExcludedSuppliers] = useState<ExcludedSupplierInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [expandedCell, setExpandedCell] = useState<string | null>(null); // `${expertId}:${supplierId}`
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<0 | 1 | 2>(0);
  // 重生成二次确认弹窗（替代 window.confirm）
  const [regenerateConfirmOpen, setRegenerateConfirmOpen] = useState(false);
  // 并列中标标记进行中的行（2026-12-08 多家中标）：supplierId → 按钮转圈
  const [winnerBusyId, setWinnerBusyId] = useState<string | null>(null);
  const [annotationCell, setAnnotationCell] = useState<string | null>(null); // `${expertId}:${supplierId}:${scoreItemId}`
  const [annotationMemos, setAnnotationMemos] = useState<ExpertMemoForAdmin[]>([]);
  const [annotationLoading, setAnnotationLoading] = useState(false);
  const [annotationCounts, setAnnotationCounts] = useState<Record<string, number>>({});
  const [inkUrls, setInkUrls] = useState<Record<string, string>>({}); // memoId → presigned URL
  // 身份核验矩阵（2026-09-18 身份核验设计 §4.5）：签到状态/留档照/遮挡检测结论/IP
  const [verification, setVerification] = useState<ExpertVerificationMatrix | null>(null);
  // R9（2026-09-20 §4.6）：主持人手动确认弹窗
  const [manualFor, setManualFor] = useState<{ id: string; expertName: string } | null>(null);
  const [manualReason, setManualReason] = useState('');
  const [manualDocType, setManualDocType] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  // 评标室口令（2026-09-20 spec §4）：主持人展示/轮换；明文仅 admin/被指派主持人（2026-10-15 起按指派，其余请求 403 静默）
  const [roomCodeInfo, setRoomCodeInfo] = useState<{ roomCode: string | null; roomCodeAt: string | null } | null>(null);
  const [roomCodeBusy, setRoomCodeBusy] = useState(false);
  const [roomCodeVisible, setRoomCodeVisible] = useState(false); // 口令掩码（2026-09-21 审查优化）
  // 闸4 阀门：解除专家登录锁定弹窗（换设备场景，理由必填留痕）
  const [releaseFor, setReleaseFor] = useState<{ id: string; expertName: string; onlineDevice?: { deviceClass: string; uaSummary: string; ip?: string | null; at?: string } | null } | null>(null);
  const [exemptFor, setExemptFor] = useState<{ id: string; expertName: string } | null>(null);
  // TAB-SYNC-02 P2-4：主持端远程解绑平板（配对中专家；确认弹窗）
  const [unpairFor, setUnpairFor] = useState<{ id: string; expertName: string; device?: string } | null>(null);
  const [unpairBusy, setUnpairBusy] = useState(false);
  const [exemptReason, setExemptReason] = useState('');
  const [exemptBusy, setExemptBusy] = useState(false);
  const [releaseReason, setReleaseReason] = useState('');
  const [releaseBusy, setReleaseBusy] = useState(false);
  // R5（2026-09-20 §4.4）：核验异常登记弹窗
  const [rejectFor, setRejectFor] = useState<{ id: string; expertName: string } | null>(null);
  const [rejectType, setRejectType] = useState<'人证不符' | '照片异常' | '到场异常'>('人证不符');
  const [rejectNote, setRejectNote] = useState('');
  const [rejectBusy, setRejectBusy] = useState(false);
  // R5 闭环修复：撤销异常登记弹窗
  const [unrejectFor, setUnrejectFor] = useState<{ id: string; expertName: string } | null>(null);
  const [unrejectReason, setUnrejectReason] = useState('');
  const [unrejectBusy, setUnrejectBusy] = useState(false);
  // host 态（2026-09-20 §4.2）：核验登记/撤销弹窗
  const [verifyFor, setVerifyFor] = useState<{ id: string; expertName: string } | null>(null);
  const [verifyDocType, setVerifyDocType] = useState<'身份证' | '护照' | '其他'>('身份证');
  const [verifyNote, setVerifyNote] = useState('');
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [unverifyFor, setUnverifyFor] = useState<{ id: string; expertName: string } | null>(null);
  const [unverifyReason, setUnverifyReason] = useState('');
  const [unverifyBusy, setUnverifyBusy] = useState(false);
  // E2: 「自定义评标时长」（启动评标弹窗）与「评标延期审批」（弹窗）
  const [startDialogOpen, setStartDialogOpen] = useState(false);
  const [durationHours, setDurationHours] = useState(DEFAULT_EVALUATION_HOURS);
  const [extendDialogOpen, setExtendDialogOpen] = useState(false);
  const [extendHours, setExtendHours] = useState(DEFAULT_EXTEND_HOURS);
  const [extendReason, setExtendReason] = useState('');
  const [extendBusy, setExtendBusy] = useState(false);
  // 催促专家（签到/评分）+ 重开评审确认（受控数据更正，admin/bid_host）
  const [nudgeBusy, setNudgeBusy] = useState<null | 'signin' | 'score'>(null);
  const [reopenDialogOpen, setReopenDialogOpen] = useState(false);
  const [reopenScope, setReopenScope] = useState<string>('all');
  const [reopenReason, setReopenReason] = useState('');
  const [reopenBusy, setReopenBusy] = useState(false);
  // 开弹窗时刻的时限过期快照（事件回调内计算，避免渲染期 Date.now 纯度告警）
  const [reopenDeadlineExpired, setReopenDeadlineExpired] = useState(false);
  const me = useBidUser();
  /** 现场执行权跟随指派（2026-10-15）：admin 或本项目被指派主持人本人（候选=项目公司内 bid_host/leader/staff），
   *  与后端 AssignedHostGuard 同口径——核验/口令/重开评审确认等主持操作按此显隐 */
  const canHost = me?.role === 'admin' || (!!me?.id && project?.assignedHostUser?.id === me.id);
  /** 评标延期审批 leader/admin/bid_host 可见（与后端 @Roles('leader','admin','bid_host') 对齐——按角色的审批权，不随指派） */
  const canApproveExtend = me?.role === 'leader' || me?.role === 'admin' || me?.role === 'bid_host';
  /** 重开评审确认（受控数据更正，admin/被指派主持人——同签字包重开治理级别） */
  const canReopenScoring = canHost;

  const showToast = (text: string, tone: 'ok' | 'err' = 'ok') => {
    setFeedback({ text, tone });
    setTimeout(() => setFeedback(null), FEEDBACK_AUTOHIDE_MS);
  };

  const loadAnnotations = async (expertId: string, supplierId: string, scoreItemId: string) => {
    const key = `${expertId}:${supplierId}:${scoreItemId}`;
    setAnnotationCell(key);
    setAnnotationLoading(true);
    setAnnotationMemos([]);
    setInkUrls({});
    try {
      const memos = await listExpertMemosForAdmin(projectId, { expertId, supplierId, scoreItemId });
      setAnnotationMemos(memos);
      // lazy-load ink URLs
      for (const m of memos) {
        if (m.inkFileId) {
          getExpertMemoInkUrlForAdmin(projectId, m.id)
            .then(({ url }) => setInkUrls(prev => ({ ...prev, [m.id]: url })))
            .catch(() => {});
        }
      }
    } catch { /* silent */ }
    finally { setAnnotationLoading(false); }
  };

  const loadAnnotationCounts = async (expertId: string, supplierId: string) => {
    setAnnotationLoading(true);
    try {
      const allMemos = await listExpertMemosForAdmin(projectId, { expertId, supplierId });
      const counts: Record<string, number> = {};
      for (const m of allMemos) {
        if (m.scoreItemId) counts[m.scoreItemId] = (counts[m.scoreItemId] ?? 0) + 1;
      }
      setAnnotationCounts(counts);
    } catch { /* silent */ }
    finally { setAnnotationLoading(false); }
  };

  const [resultsFailed, setResultsFailed] = useState(false);
  const loadResults = useCallback(() => {
    listEvaluationResults(projectId)
      .then(r => { setResults(r); setResultsFailed(false); })
      // 审查存疑-7（2026-09-29 裁定补告警）：已生成结果拉取失败不再静默置空——
      // 排名区无声回退均分序会误导向导（对照 liveFailed 同款可见化）
      .catch(() => { setResults([]); setResultsFailed(true); });
  }, [projectId]);

  // F12：官方口径实时排名预览（结果未生成时排名区主数据源）——与生成同源聚合
  // （去极值/公式价格分/废标置后），替代旧的「正选百分制原始均分」；端点失败回退旧均分。
  const [liveOfficial, setLiveOfficial] = useState<LiveOfficialScoresResponse | null>(null);
  /** 官方口径预览拉取失败标记——回退客户端均分估算时排名区显式告警，不再静默换量纲 */
  const [liveFailed, setLiveFailed] = useState(false);

  // F12：按项目挂载拉取（project 每次 socket 刷新都换引用，放入依赖会导致
  // 任何无关事件（解密等）都重拉评标结果）；本区块动作已各自刷新。
  // F6：新增页级 refreshSignal 依赖——异议裁决联动废标会删除评标结果，
  // 此前 results 仅挂载时拉取一次，删除后本区块仍显示旧排名（缓存失活）。信号变化即重拉。
  // 重拉后生成响应携带的 excludedSuppliers 告警不再可靠，一并清空。
  useEffect(() => { loadResults(); }, [loadResults]);
  const firstSignalRun = useRef(true);
  useEffect(() => {
    if (refreshSignal === undefined) return;
    if (firstSignalRun.current) { firstSignalRun.current = false; return; } // 挂载首跑跳过（上方挂载 effect 已拉）
    loadResults();
    setExcludedSuppliers([]);
  }, [refreshSignal, loadResults]);

  // 身份核验矩阵：挂载拉取 + 30s 轮询保持现场新鲜（仿任务板 30s 先例，GET 已被操作日志排除表覆盖）
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    const load = () => {
      getExpertVerification(projectId)
        .then(v => { if (alive) setVerification(v); })
        .catch(() => { /* 静默——矩阵为被动展示，失败保上次数据 */ });
    };
    load();
    const timer = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, [projectId, refreshSignal]);

  // 评标室口令（2026-09-20 spec §4）：EVALUATING 时拉取——明文仅 admin/被指派主持人
  //（未被指派者请求 403 静默不渲染卡片；口径见 getRoomCode 的 AssignedHostGuard）
  // P3（中断审查）：拉取失败与「确认未启用」区分——误显「未启用」会令主持人以为口令闸没开而漏传口令
  const [roomCodeError, setRoomCodeError] = useState(false);
  const loadRoomCode = useCallback(() => {
    if (!projectId) return;
    setRoomCodeError(false);
    getRoomCode(projectId)
      .then(r => setRoomCodeInfo({ roomCode: r.roomCode, roomCodeAt: r.roomCodeAt }))
      .catch(() => { setRoomCodeError(true); });
  }, [projectId]);
  useEffect(() => {
    if (!projectId || project?.stage !== 'EVALUATING') return;
    loadRoomCode();
  }, [projectId, project?.stage, loadRoomCode]);

  // host 态：主持人核验登记（人↔证件↔名单三对照）
  const handleVerifyIdentity = async () => {
    if (!verifyFor) return;
    setVerifyBusy(true);
    try {
      await verifyExpertIdentity(projectId, verifyFor.id, { docType: verifyDocType, ...(verifyNote.trim() ? { note: verifyNote.trim() } : {}) });
      showToast(`已登记 ${verifyFor.expertName} 核验（${verifyDocType}）`, 'ok');
      setVerifyFor(null);
      setVerifyNote('');
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '登记失败，请重试'), 'err');
    } finally {
      setVerifyBusy(false);
    }
  };

  // host 态：撤销误登记（已签到会被 409 拦——防证据回退）
  const handleUnverifyIdentity = async () => {
    if (!unverifyFor || !unverifyReason.trim()) return;
    setUnverifyBusy(true);
    try {
      await unverifyExpertIdentity(projectId, unverifyFor.id, { reason: unverifyReason.trim() });
      showToast(`已撤销 ${unverifyFor.expertName} 核验登记`, 'ok');
      setUnverifyFor(null);
      setUnverifyReason('');
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '撤销失败，请重试'), 'err');
    } finally {
      setUnverifyBusy(false);
    }
  };

  // R9：主持人手动确认（理由必填——防无脑放行）
  const handleManualConfirm = async () => {
    if (!manualFor || !manualReason.trim()) return;
    setManualBusy(true);
    try {
      await manualConfirmExpertVerification(projectId, manualFor.id, {
        reason: manualReason.trim(),
        ...(manualDocType ? { docType: manualDocType } : {}),
      });
      showToast(`已确认 ${manualFor.expertName} 签到，由主持人现场确认并记入监督日志`, 'ok');
      setManualFor(null);
      setManualReason('');
      setManualDocType('');
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '确认失败，请重试'), 'err');
    } finally {
      setManualBusy(false);
    }
  };

  // 严版（2026-09-23；TAB-SYNC-01 配对制沿用）：主持人确认配对留档照豁免——摄像头不可用等现场判定，理由必填留痕
  const handlePairingPhotoExempt = async () => {
    if (!exemptFor || !exemptReason.trim()) return;
    setExemptBusy(true);
    try {
      await confirmPairingPhotoExemption(projectId, exemptFor.id, { reason: exemptReason.trim() });
      showToast(`已豁免 ${exemptFor.expertName} 的配对留档照（已记入监督日志）`, 'ok');
      setExemptFor(null);
      setExemptReason('');
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '豁免失败，请重试'), 'err');
    } finally {
      setExemptBusy(false);
    }
  };

  // TAB-SYNC-02 P2-4：主持端远程解绑——平板即时收 pairing:revoked 断开/回配对页（P2-2）；
  // scoped socket 服务端直接踢除。幂等：配对已过期也返回 ok。
  const handleUnpairTablet = async () => {
    if (!unpairFor || unpairBusy) return;
    setUnpairBusy(true);
    try {
      await unpairTabletPairing(projectId, unpairFor.id);
      showToast(`已解除 ${unpairFor.expertName} 的平板配对（已记入监督日志）`, 'ok');
      setUnpairFor(null);
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '解绑失败，请重试'), 'err');
    } finally {
      setUnpairBusy(false);
    }
  };

  // 评标室口令（2026-09-20 spec §4）：生成/轮换——轮换后所有专家下次进工作区重验
  const handleRotateRoomCode = async () => {
    setRoomCodeBusy(true);
    try {
      const r = await rotateRoomCode(projectId);
      setRoomCodeInfo({ roomCode: r.roomCode, roomCodeAt: r.roomCodeAt });
      showToast('评标室口令已生成/轮换，专家需重新验证进入', 'ok');
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '口令轮换失败'), 'err');
    } finally {
      setRoomCodeBusy(false);
    }
  };

  // 闸4 阀门：解除专家登录锁定（评标期间换设备——现场核身后放行重新登录）
  const handleReleaseLock = async () => {
    if (!releaseFor || !releaseReason.trim()) return;
    setReleaseBusy(true);
    try {
      await releaseLoginLock(projectId, releaseFor.id, { reason: releaseReason.trim() });
      showToast(`已解除 ${releaseFor.expertName} 的登录锁定，请专家重新登录`, 'ok');
      setReleaseFor(null);
      setReleaseReason('');
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '解除失败，请重试'), 'err');
    } finally {
      setReleaseBusy(false);
    }
  };

  // R5：核验异常登记 → 监督日志异常事件（高风险；重复登记幂等）
  const handleRejectVerification = async () => {
    if (!rejectFor) return;
    setRejectBusy(true);
    try {
      await rejectExpertVerification(projectId, rejectFor.id, { type: rejectType, ...(rejectNote.trim() ? { note: rejectNote.trim() } : {}) });
      showToast(`已登记 ${rejectFor.expertName} 核验异常：${rejectType}，已记入高风险监督日志`, 'ok');
      setRejectFor(null);
      setRejectNote('');
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '登记失败，请重试'), 'err');
    } finally {
      setRejectBusy(false);
    }
  };

  // R5 闭环修复：撤销异常登记（误报更正——追加更正日志，不删原记录）
  const handleUnrejectVerification = async () => {
    if (!unrejectFor || !unrejectReason.trim()) return;
    setUnrejectBusy(true);
    try {
      await retractExpertVerification(projectId, unrejectFor.id, { reason: unrejectReason.trim() });
      showToast(`已撤销 ${unrejectFor.expertName} 异常登记（撤销原因已记入日志）`, 'ok');
      setUnrejectFor(null);
      setUnrejectReason('');
      getExpertVerification(projectId).then(setVerification).catch(() => {});
      onChanged?.();
    } catch (e: any) {
      showToast(userFacingMessage(e, '撤销失败，请重试'), 'err');
    } finally {
      setUnrejectBusy(false);
    }
  };

  /* 派生数据 */
  const matrix = useMemo(() => (project ? buildExpertSupplierMatrix(project) : new Map()), [project]);

  // 生成规则口径（2026-09-29）：随 :3005 配置走（scoreTrimEnabled/priceFormulaConfig/evaluationMethod/
  // ceilingPrice 随项目详情下发）——规则文案与排名区口径标签共用，与 generateEvaluationResults 同源
  const evalRules = useMemo(() => summarizeEvaluationRules({
    scoreTrimEnabled: project?.scoreTrimEnabled ?? null,
    priceFormulaConfig: project?.priceFormulaConfig ?? null,
    evaluationMethod: project?.evaluationMethod ?? null,
    procurementMethod: project?.procurementMethod ?? null,
    ceilingPrice: project?.ceilingPrice ?? null,
    hasPriceScoreItems: (project?.scoreItems ?? []).some(si => si.category === 'PRICE'),
  }), [project]);
  /** 聚合口径短标签（排名区/预览提示共用）：去极值 · 公式价格分 · 废标置后——按实际配置取舍 */
  const evalAggTokens = [
    evalRules.trimEnabled && '去极值',
    evalRules.formulaActive && '公式价格分',
    '废标置后',
  ].filter(Boolean).join(' · ');

  // F12：官方口径预览的拉取签名——project 引用随 socket 高频更换（loadResults 同款坑），不能直接
  // 进依赖；签名 = 各专家对全部供应商的 totalScore 合计拼接，仅在实际分数变化时改变（防抖拉取）。
  const liveScoresSignature = useMemo(() => {
    if (matrix.size === 0) return '';
    return [...matrix.entries()]
      .map(([eid, row]) => `${eid}:${[...row.values()].reduce((s, c) => s + (c?.totalScore ?? 0), 0)}`)
      .sort().join('|');
  }, [matrix]);

  // F12：结果未生成时拉官方口径预览；生成后不再拉（排名区切官方结果）
  useEffect(() => {
    if (!projectId || results.length > 0) return;
    let cancelled = false;
    getLiveOfficialScores(projectId)
      .then(r => { if (!cancelled) { setLiveOfficial(r); setLiveFailed(false); } })
      .catch(() => { if (!cancelled) { setLiveOfficial(null); setLiveFailed(true); } });
    return () => { cancelled = true; };
  }, [projectId, results.length, liveScoresSignature]);

  const supplierAvg = useMemo(() => {
    if (!project) return new Map<string, number>();
    const avgs = new Map<string, number>();
    for (const s of project.suppliers) {
      const scores = supplierPercentScores(project, matrix, s.id);
      avgs.set(s.id, scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0);
    }
    return avgs;
  }, [project, matrix]);

  /** 实时均分排名（未生成官方结果时，仅供参考） */
  const liveRanks = useMemo(() => {
    if (!project) return new Map<string, number>();
    const entries = [...project.suppliers].map(s => ({ id: s.id, name: s.supplierName, avg: supplierAvg.get(s.id) ?? 0 }));
    // 并列分 tie-break（zh-CN 供应商名 localeCompare，与 aggregate-supplier-scores.ts 服务端同款）——防刷新顺序抖动
    entries.sort((a, b) => b.avg - a.avg || a.name.localeCompare(b.name, 'zh-CN'));
    const ranks = new Map<string, number>();
    let rank = 1;
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && entries[i].avg < entries[i - 1].avg) rank = i + 1;
      ranks.set(entries[i].id, rank);
    }
    return ranks;
  }, [project, supplierAvg]);

  // 按业务逻辑序排列评分项（而非 API 字母序）。useMemo 必须在所有条件返回之前调用。
  const scoreItems = useMemo(() => {
    if (!project) return [];
    const orderMap = new Map(CATEGORY_ORDER.map((c, i) => [c, i]));
    return [...project.scoreItems].sort((a, b) => (orderMap.get(a.category) ?? 99) - (orderMap.get(b.category) ?? 99));
  }, [project]);
  if (!project) return null;
  const { stage, experts, suppliers } = project;
  // F5：ABORTED 不再空白死页——渲染终止态卡片（流标原因 + 去向指引），
  // 评标已随流标终止，本 tab 无操作可做；其余非评标阶段仍返回 null。
  if (stage === 'ABORTED') {
    return (
      <section className="neu-table-card px-4 py-4">
        <div className="mb-3 flex items-center gap-2.5">
          <div className="bid-icon-well bid-icon-well--danger flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]">
            <AlertTriangle size={15} />
          </div>
          <h3 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">评标管理</h3>
          <span className="bid-pill bid-pill--danger">流标</span>
        </div>
        <div className="rounded-[14px] bg-[oklch(0.975_0.012_258/0.5)] px-4 py-3.5 text-xs leading-relaxed shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">
          <p className="font-semibold text-[var(--foreground)]">本项目已流标，评标活动终止，无评标过程可执行。</p>
          <p className="mt-1.5 text-[var(--muted-foreground)]">
            流标原因：<span className="text-[var(--foreground)]">{project.riskNote || '未记录原因'}</span>
          </p>
          <p className="mt-1.5 text-[var(--muted-foreground)]">
            后续处理（重新招标 / 变更采购方式等）在采购管理工作台「开标确认」面板进行；开标现场记录可在「开标大厅」标签页回看。
          </p>
        </div>
      </section>
    );
  }
  if (stage !== 'OPENING' && stage !== 'EVALUATING' && stage !== 'ARCHIVED') return null;

  const archived = stage === 'ARCHIVED';
  // F4：生成门槛与统计仅计正选专家——候补不参与评分/报告确认/签字
  // （后端 assertRegularExpert 拦截，生成闸门也只查正选）。此前把候补计入分母，
  // 有候补的项目「可生成结果」恒为否、生成按钮永久禁用。
  // 已婉拒专家不进本视图任何列表/统计（2026-10-27 用户口径：拒绝的专家不属于本项目评标专家，
  // 与 :3005 开标确认面板、WS 房间门控、后端签到/评分/报告闸同口径）——两条派生线是
  // 本页 KPI 卡/评分矩阵/催促计数/候补名单的唯一总源，在此过滤即全页生效。
  const regularExperts = experts.filter(e => e.expertRole === EXPERT_ROLE.REGULAR && e.invitationStatus !== 'declined');
  const alternateExperts = experts.filter(e => e.expertRole !== EXPERT_ROLE.REGULAR && e.invitationStatus !== 'declined');
  const signedIn = regularExperts.filter(e => e.signedIn).length;
  const reportsDone = regularExperts.filter(e => e.reportConfirmed).length;
  const unconfirmed = regularExperts.filter(e => !e.reportConfirmed);
  const canGenerate = regularExperts.length > 0 && unconfirmed.length === 0;

  // H4: 开标完成度（与后端 startEvaluation 守卫同口径）——参标（已投递）供应商须全部到终局态；
  // 未投递/已撤回家不入完成度（后端 H4 isSubmittedRow 同口径，P1-4 前端镜像补齐）
  const activeSuppliers = suppliers.filter(s => s.submitStatus === '已提交');
  const notReadySuppliers = activeSuppliers.filter(s =>
    s.decryptStatus !== 'DANGER' &&
    (s.decryptStatus !== 'SUCCESS' || (s.confirmStatus !== 'CONFIRMED' && s.confirmStatus !== 'EXCEPTION'))
  );
  const openingDone = activeSuppliers.length > 0 && notReadySuppliers.length === 0;

  // F9：启动评标守卫前端镜像（后端 startEvaluation 同口径）——委员会 = 已确认正选
  // 5 人以上单数，小项目恰为 3 人单数放行（committee-composition.util 小项目例外，
  // 2026-10-16 实录：3 人委员会项目按钮被旧镜像 >=5 永久禁用而后端本会放行）；
  // 水利项目 7 人以上单数由后端按 PMI/项目名判定，前端按通用口径提示（3/5 人水利项目
  // 点按钮后被后端 409 教育——既有取舍）；
  // 可评供应商 = 解密成功且未撤回 ≥ 法定家数（minBidders 随详情下发）。旧实现仅拦「开标完成」，
  // 委员会不足/家数不足要点了按钮才被 409 教育。
  const confirmedRegular = regularExperts.filter(e => e.invitationStatus === 'confirmed').length;
  const committeeOk = confirmedRegular >= 3 && confirmedRegular % 2 === 1;
  // 可评供应商（解密成功且未撤回）——启动闸门家数与评分进度分母共用此集
  const evaluableSuppliers = suppliers.filter(s => s.decryptStatus === 'SUCCESS' && s.submitStatus !== '已撤回');
  const evaluableCount = evaluableSuppliers.length;
  const minBidders = project.minBidders ?? 3;
  const biddersOk = evaluableCount >= minBidders;
  const startBlockers: string[] = [];
  if (!openingDone) startBlockers.push(`开标未完成：${notReadySuppliers.map(s => s.supplierName).join('、')} 尚未完成解密或异常处置`);
  if (!committeeOk) startBlockers.push(`已确认正选专家 ${confirmedRegular} 人，须 5 人以上单数——小项目可为 3 人单数，水利项目 7 人以上单数`);
  if (!biddersOk) startBlockers.push(`有效投标（解密成功且未撤回）仅 ${evaluableCount} 家，不足法定 ${minBidders} 家`);
  // N9（2026-11-20b 复核轮）：G11 限价前置镜像——benchmark_deviation/ratio 公式无有效限价时
  // 后端 400 CEILING_PRICE_REQUIRED（startEvaluation :2450-2459），数据已在详情下发，提前亮 blocker。
  const formulaCfg = (project.priceFormulaConfig ?? null) as { formulaType?: string } | null;
  const ceilingRequired = formulaCfg?.formulaType === 'benchmark_deviation' || formulaCfg?.formulaType === 'ratio';
  const ceilingMissing = ceilingRequired && !(project.ceilingPrice != null && Number(project.ceilingPrice) > 0);
  if (ceilingMissing) startBlockers.push('价格分公式为基准价偏离法/比例法，须先在采购管理工作台设置最高限价');

  // F9：生成向导第 0 步清单补全——镜像 generateEvaluationResults 其余前置闸门（旧清单只有专家报告确认）
  const openDisputeCount = (project.expertDisputes ?? []).filter(d => d.status === 'open').length;
  const leaderSigned = !!project.leaderCoSigned;
  const roundsRequired = !!project.roundMode && project.roundMode !== 'sealed_auction';
  const allRounds = project.bidRounds ?? [];
  const roundsUnclosed = allRounds.filter(r => r.status !== 'closed').length;
  const roundsClosed = allRounds.length > 0 && roundsUnclosed === 0;
  const step0Ready = canGenerate && leaderSigned && openDisputeCount === 0 && (!roundsRequired || roundsClosed);

  const itemCount = scoreItems.length;
  // F4：评分格位分母同样只计正选（候补无评分权限，计入会压低进度百分比）；
  // 供应商侧只计可评集（解密成功且未撤回，与后端专家可评集同口径）——DANGER/未投递/已撤回
  // 家不可产生评分，计入分母会让进度永不到 100%（矩阵同时存在永久 '—' 死列，展示误导）
  const totalSlots = regularExperts.length * evaluableSuppliers.length * itemCount;
  let scoredSlots = 0;
  for (const expert of regularExperts) {
    const row = matrix.get(expert.id);
    if (row) for (const s of evaluableSuppliers) scoredSlots += Math.min(row.get(s.id)?.scoredCount ?? 0, itemCount);
  }
  const scorePct = totalSlots > 0 ? Math.round((scoredSlots / totalSlots) * 100) : 0;
  /** U8（2026-11-23）：分母真话——可评集（解密成功且未撤回）**含已废标家**（改票可恢复，
   *  不收缩），「结果已生成」与「进度<100%」并存即源于此。明示计数防误读为漏评。 */
  const invalidInDenominator = evaluableSuppliers.filter(s => s.bidValidity === 'invalid').length;

  /** D2（2026-11-23）：结果↔供应商 join 完整性守卫——results.supplierId 失配于项目供应商集时
   *  （陈旧/脏数据），排序退化插入序、名次回退客户端估算但标签仍「官方评标结果」、均分取客户端
   *  值，静默拼成混合显示（大数据平台项目实测排名 2/1/2 + 明细列翻倍）。显式告警替代静默降级。 */
  const orphanResultCount = results.filter(r => !suppliers.some(s => s.id === r.supplierId)).length;

  /** 官方排名（含废标置后）或实时排名 */
  const rankedSuppliers = [...suppliers].sort((a, b) => {
    if (results.length > 0) {
      const rankOf = new Map(results.map(r => [r.supplierId, r.rank]));
      return (rankOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(b.id) ?? Number.MAX_SAFE_INTEGER);
    }
    // F12：官方口径预览可用时按预览序（去极值+公式分），否则回退原始均分序
    if (liveOfficial && liveOfficial.results.length > 0) {
      const rankOf = new Map(liveOfficial.results.map(r => [r.supplierId, r.rank]));
      return (rankOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(b.id) ?? Number.MAX_SAFE_INTEGER);
    }
    return (supplierAvg.get(b.id) ?? 0) - (supplierAvg.get(a.id) ?? 0);
  });

  /** 偏差异常清单（某专家对某供应商的百分制得分偏离全体均分 >20%） */
  // F4：仅正选参与偏差检测（候补无评分记录，行内为空/仅通过性判定会被 scoredMax<=0 跳过，此处显式收口）
  const anomalies: { expert: BidProjectDetail['experts'][number]; supplier: BidProjectDetail['suppliers'][number]; pct: number; avg: number }[] = [];
  for (const expert of regularExperts) {
    for (const s of suppliers) {
      const hit = cellDeviationAnomaly(matrix, supplierAvg, expert.id, s.id);
      if (hit) anomalies.push({ expert, supplier: s, pct: hit.pct, avg: hit.avg });
    }
  }

  /* 操作 */
  async function handleStartEvaluation(hours: number) {
    setBusy(true);
    try {
      await startEvaluation(projectId, hours);
      setStartDialogOpen(false);
      showToast(`评标已启动，评标时限 ${hours} 小时，项目进入评标阶段`);
      onChanged();
    } catch (e) {
      showToast(userFacingMessage(e, '启动评标失败'), 'err');
    } finally {
      setBusy(false);
    }
  }

  async function handleExtendEvaluation() {
    if (!extendReason.trim()) {
      showToast('请填写延长理由', 'err');
      return;
    }
    setExtendBusy(true);
    try {
      const r = await extendEvaluation(projectId, { extendHours, reason: extendReason.trim() });
      setExtendDialogOpen(false);
      setExtendReason('');
      showToast(`评标时限延长 ${extendHours} 小时，新截止 ${new Date(r.evaluationDeadline).toLocaleString('zh-CN')}`);
      onChanged();
    } catch (e) {
      showToast(userFacingMessage(e, '延长评标时限失败'), 'err');
    } finally {
      setExtendBusy(false);
    }
  }

  async function handleNudgeExperts(reason: 'signin' | 'score') {
    setNudgeBusy(reason);
    try {
      const r = await nudgeExperts(projectId, reason);
      showToast(r.reached > 0 ? `已通知 ${r.reached} 位专家` : '当前没有待催办的专家');
      onChanged();
    } catch (e) {
      showToast(userFacingMessage(e, '催促发送失败'), 'err');
    } finally {
      setNudgeBusy(null);
    }
  }

  async function handleReopenScoring() {
    if (!reopenReason.trim()) {
      showToast('请填写书面重开理由', 'err');
      return;
    }
    setReopenBusy(true);
    try {
      const r = await reopenExpertScoring(projectId, { reason: reopenReason.trim(), expertId: reopenScope === 'all' ? undefined : reopenScope });
      setReopenDialogOpen(false);
      setReopenReason('');
      showToast(`已重开评标报告确认：${r.reopenedExpertNames}，评分保留，可改分后重新确认`);
      onChanged();
    } catch (e) {
      showToast(userFacingMessage(e, '重开评标报告确认失败'), 'err');
    } finally {
      setReopenBusy(false);
    }
  }

  async function handleGenerate() {
    setBusy(true);
    try {
      const r = await generateEvaluationResults(projectId);
      setResults(r.results);
      setExcludedSuppliers(r.excludedSuppliers ?? []);
      setWizardOpen(false);
      setWizardStep(0);
      showToast('评标结果已生成');
      onChanged();
    } catch (e) {
      showToast(userFacingMessage(e, '生成评标结果失败'), 'err');
    } finally {
      setBusy(false);
    }
  }

  /** 标记/取消并列中标（2026-12-08 多家中标）：定标事实=winner 集合——中标公告已发布/
   *  通知书已发出后端 409 锁定；至少保留一家。成功后重拉结果并通知父层（中标公告/通知书预填联动） */
  async function handleToggleWinner(supplierId: string, supplierName: string, next: boolean) {
    setWinnerBusyId(supplierId);
    try {
      await setEvaluationWinner(projectId, supplierId, next);
      showToast(next ? `已将 ${supplierName} 标记为并列中标` : `已取消 ${supplierName} 的中标标记`);
      loadResults();
      onChanged();
    } catch (e) {
      showToast(userFacingMessage(e, next ? '标记并列中标失败' : '取消中标标记失败'), 'err');
    } finally {
      setWinnerBusyId(null);
    }
  }

  /** F6：重生成入口——结果已存在时此前无入口（按钮仅在 results.length===0 显示），
   *  裁决废标/评分修正后只能刷新整页。二次确认改受控弹窗（未闭环签字包将随重生成作废，
   *  后端同事务删除+重置签字；确认后走 handleGenerate）。 */
  function handleRegenerate() {
    setRegenerateConfirmOpen(true);
  }

  const isCellAnomaly = (expertId: string, supplierId: string): boolean =>
    cellDeviationAnomaly(matrix, supplierAvg, expertId, supplierId) !== null;

  return (
    <section className="neu-table-card px-4 py-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="bid-icon-well bid-icon-well--accent flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]">
            <ClipboardCheck size={15} />
          </div>
          <h3 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">评标管理</h3>
          {results.length > 0 && (
            <span className="bid-pill bid-pill--success">
              <Trophy size={10} /> 结果已生成
            </span>
          )}
        </div>
        {stage === 'EVALUATING' && results.length === 0 && !archived && (
          <button type="button" onClick={() => { setWizardStep(0); setWizardOpen(true); }} disabled={!canGenerate || busy} className="neu-btn-primary is-water !h-[32px] !text-xs disabled:opacity-40">
            <Sparkles size={13} /> 生成评标结果
          </button>
        )}
        {stage === 'EVALUATING' && results.length > 0 && !archived && (
          <button
            type="button"
            onClick={() => void handleRegenerate()}
            disabled={!canGenerate || busy}
            className="neu-btn-soft !h-[32px] !text-xs disabled:opacity-40"
            title="重新生成将覆盖现有结果，已生成的签字包将作废"
          >
            <Sparkles size={13} /> 重新生成
          </button>
        )}
      </div>

      {/* E2: 评标截止时间展示 */}
      {stage === 'EVALUATING' && project?.evaluationDeadline && (() => {
        // C3（第四波）：剩余时间分级显示——小时向上取整在临截止时段误导（「剩余约 1 小时」实为 3 分钟）；
        // >1h 显小时，≤1h 显分钟
        const remainingMs = new Date(project.evaluationDeadline).getTime() - Date.now();
        const expired = remainingMs <= 0;
        const remainingText = remainingMs > 3_600_000
          ? `约 ${Math.ceil(remainingMs / 3_600_000)} 小时`
          : `约 ${Math.ceil(remainingMs / 60_000)} 分钟`;
        return (
          <div className="eval-deadline-bar mb-3 flex items-center justify-between gap-2 rounded-[12px] px-3.5 py-2 text-xs font-semibold"
            data-expired={expired ? 'true' : 'false'}>
            <div className="flex min-w-0 items-center gap-2">
              <Clock size={13} className={expired ? 'text-[var(--danger)]' : 'text-[var(--accent)]'} />
              <span className={expired ? 'text-[var(--danger)]' : 'text-[var(--muted-foreground)]'}>
                {expired ? `评标已超时（截止 ${new Date(project.evaluationDeadline).toLocaleString('zh-CN')}）` : `评标时限剩余${remainingText}（截止 ${new Date(project.evaluationDeadline).toLocaleString('zh-CN')}）`}
              </span>
            </div>
            {canApproveExtend && (
              <button type="button" onClick={() => setExtendDialogOpen(true)} className="neu-btn-soft !h-[30px] !text-[11px] shrink-0">
                <CalendarClock size={12} /> 延长评标时限
              </button>
            )}
          </div>
        );
      })()}

      <FeedbackBanner feedback={feedback} />

      {/* AI 辅助评标进度（沿用原只读视图的 AI 卡片：补救操作不改阶段） */}
      <div className="mb-3">
        <AiAnalysisCard projectId={projectId} stage={stage} procurementMethod={project.procurementMethod} />
      </div>

      {/* 启动评标横幅（OPENING 阶段；N9：仅被指派主持人/admin 可见——canHost 与后端 AssignedHostGuard 同口径） */}
      {stage === 'OPENING' && canHost && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-4 py-3">
          <div className="flex items-center gap-2.5 text-xs">
            <Play size={15} className="shrink-0 text-[var(--accent)]" />
            <span className="font-bold text-[var(--accent-strong)]">当前阶段：在线开标</span>
            <span className="text-[var(--muted-foreground)]">— 开标完成后可启动专家评标——须已抽取专家、存在可评供应商</span>
            {!openingDone && notReadySuppliers.length > 0 && (
              <span className="text-[var(--warning)]">开标未完成：{notReadySuppliers.map(s => s.supplierName).join('、')} 待解密/确认</span>
            )}
            {!committeeOk && (
              <span className="text-[var(--warning)]">已确认正选专家 {confirmedRegular} 人（须 5 人以上单数——小项目可为 3 人单数，水利项目 7 人以上单数）</span>
            )}
            {!biddersOk && (
              <span className="text-[var(--warning)]">有效投标 {evaluableCount} 家（法定最少 {minBidders} 家）</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => { setDurationHours(DEFAULT_EVALUATION_HOURS); setStartDialogOpen(true); }}
            disabled={busy || startBlockers.length > 0}
            title={startBlockers.length > 0 ? startBlockers.join('\n') : ''}
            className="neu-btn-primary is-water !h-[32px] !text-xs shrink-0 disabled:opacity-40"
          >
            <Play size={13} /> {busy ? '启动中…' : '启动评标'}
          </button>
        </div>
      )}

      {/* OPENING 预演标注——评标未启动，本 tab 评分/排名均为预演口径，与「启动评标」同屏矛盾需显式区分 */}
      {stage === 'OPENING' && (
        <div className="bid-alert bid-alert--warning mb-3 flex items-center gap-2 rounded-[12px]">
          <AlertTriangle size={14} className="shrink-0" />
          <span className="text-xs">
            评标尚未启动——当前展示的评分/排名为预演数据，不作为评标依据；请先在上方完成「启动评标」。
          </span>
        </div>
      )}

      {/* 进度四联 */}
      <div className="mb-3 flex flex-wrap gap-2.5">
        {/* 副行写使用者关心的事（2026-11-30 文案裁定）：不写「格位」「分母」这类内部说法；
            签到/确认直接报还差几位 */}
        <StatTile
          label="评分进度" value={`${scorePct}%`}
          sub={`已评 ${scoredSlots}/${totalSlots} 项评分${invalidInDenominator > 0 ? `（含 ${invalidInDenominator} 家已废标供应商）` : ''}`}
          pct={scorePct} color={scorePct >= 80 ? 'var(--success)' : scorePct >= 50 ? 'var(--accent)' : 'var(--warning)'}
        />
        <StatTile
          label="专家签到" value={`${signedIn}/${regularExperts.length}`} sub={`未签到 ${regularExperts.length - signedIn} 位 · 只算正选专家`}
          pct={regularExperts.length > 0 ? (signedIn / regularExperts.length) * 100 : 0}
          color={signedIn === regularExperts.length && regularExperts.length > 0 ? 'var(--success)' : 'var(--accent)'}
        />
        <StatTile
          label="报告确认" value={`${reportsDone}/${regularExperts.length}`} sub={`未确认 ${unconfirmed.length} 位 · 只算正选专家`}
          pct={regularExperts.length > 0 ? (reportsDone / regularExperts.length) * 100 : 0}
          color={reportsDone === regularExperts.length && regularExperts.length > 0 ? 'var(--success)' : reportsDone > 0 ? 'var(--accent)' : 'var(--muted-foreground)'}
        />
        <StatTile
          label="可生成结果" value={results.length > 0 ? '已生成' : canGenerate ? '是' : '否'}
          sub={results.length > 0
            ? (canGenerate ? '已生成，可重新生成' : '重新生成前须先完成专家确认')
            : canGenerate ? '正选报告均已确认' : `仍有 ${unconfirmed.length} 位正选未确认`}
          pct={results.length > 0 || canGenerate ? 100 : 0} color={results.length > 0 || canGenerate ? 'var(--success)' : 'var(--muted-foreground)'}
        />
      </div>

      {/* 身份核验矩阵（2026-09-18 身份核验设计 §4.5）——被动展示，异常处置见 */}
      {verification && verification.experts.length > 0 && (
        <div className="mb-3 rounded-[14px] border border-[oklch(0.6_0.04_258/0.14)]">
          {/* 评标室口令条（2026-09-20 spec §4）：主持人/管理员可见——大字可读 + 一键轮换 */}
          {stage === 'EVALUATING' && canHost && (
            <div className="flex items-center gap-3 border-b border-[oklch(0.6_0.04_258/0.1)] bg-[oklch(0.975_0.012_258/0.5)] px-3.5 py-2.5">
              <KeyRound size={14} strokeWidth={1.7} className="shrink-0 text-[var(--accent-strong)]" />
              <span className="text-[11px] font-bold text-[var(--foreground)]">评标室口令</span>
              {roomCodeInfo?.roomCode ? (
                <span className="flex items-center gap-1.5">
                  {/* 审查优化（2026-09-21）：口令默认掩码——旁观屏幕不得窥见；点击显隐 + 复制 */}
                  <span className="select-all font-mono text-base font-bold tracking-[0.22em] text-[var(--accent-strong)]">
                    {roomCodeVisible ? roomCodeInfo.roomCode : '••••'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setRoomCodeVisible(v => !v)}
                    title={roomCodeVisible ? '隐藏口令' : '显示口令'}
                    className="neu-btn-xs !h-[24px] !px-2 !text-[10px]"
                  >
                    {roomCodeVisible ? <EyeOff size={12} strokeWidth={1.7} /> : <Eye size={12} strokeWidth={1.7} />}
                  </button>
                  <button
                    type="button"
                    onClick={async () => { if (await copyToClipboard(roomCodeInfo.roomCode ?? '')) showToast('口令已复制到剪贴板', 'ok'); else showToast('复制失败，请手动选择复制', 'err'); }}
                    title="复制口令"
                    className="neu-btn-xs !h-[24px] !px-2 !text-[10px]"
                  >
                    <Copy size={12} strokeWidth={1.7} />
                  </button>
                </span>
              ) : roomCodeInfo === null ? (
                /* P3（中断审查）：拉取未返回/失败与「确认未启用」区分——主持人不得被误显「未启用」误导
                   （误以为口令闸没开而漏传口令，专家端却在 403） */
                roomCodeError ? (
                  <button type="button" onClick={() => loadRoomCode()} className="neu-btn-xs is-danger !h-[24px] !px-2 !text-[10px]">
                    加载失败 · 刷新
                  </button>
                ) : (
                  <span className="inline-flex items-center text-[11px] text-[var(--muted-foreground)]">加载中…</span>
                )
              ) : (
                <span className="inline-flex items-center text-[11px] text-[var(--muted-foreground)]">
                  未启用
                  <HelpTip text="生成口令后，专家进入工作区需验证口令。" className="ml-1" />
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleRotateRoomCode()}
                disabled={roomCodeBusy}
                className="neu-btn-xs ml-auto shrink-0"
                title="轮换后所有专家需重新验证口令"
              >
                {roomCodeBusy ? '处理中…' : roomCodeInfo?.roomCode ? '轮换' : '生成口令'}
              </button>
            </div>
          )}
          <div className="divide-y divide-[oklch(0.6_0.04_258/0.08)]">
            {/* 单行表头：标题占首列 + 六列名（与行同宽同对齐） */}
            <div className="flex items-center gap-4 border-b border-[oklch(0.6_0.04_258/0.1)] bg-[oklch(0.975_0.012_258/0.5)] px-3.5 py-2.5">
              <span className="flex-[0.7] text-[11px] font-bold text-[var(--foreground)]">身份核验</span>
              <span className="flex-1 text-center text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">签到</span>
              <span className="flex-1 text-center text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">签到时间</span>
              <span className="flex-1 text-center text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">核验方式</span>
              <span className="flex-1 text-center text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">留档照</span>
              <span className="flex-1 text-center text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">在线设备</span>
              <span className="flex-1 text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">签到IP/设备</span>
              <span className="flex-1 text-right text-[9px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">现场操作</span>
            </div>
            {verification.experts.map(row => (
              <div key={row.id} className="flex items-center gap-4 px-3.5 py-2">
                <div className="flex flex-[0.7] min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-[var(--foreground)]">{row.expertName}</span>
                  {/* FE-5（2026-09-24）组长徽章，2026-11-18 用户裁定迁至本卡专家实名后——
                      原挂专家状态卡，非特权视角该卡名字是匿名编号「专家 1」，出现「专家1 组长」错位；
                      本卡恒实名，管理端替换/递补接任组长后现场端可辨新任组长（匿名评分矩阵不变） */}
                  {row.isLead && (
                    <span
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[oklch(0.94_0.09_83/0.45)] px-1.5 py-0.5 align-middle text-[9px] font-bold text-[var(--warning)]"
                      title="评标组长"
                    >
                      <Crown size={10} strokeWidth={1.7} /> 组长
                    </span>
                  )}
                  {row.expertRole !== EXPERT_ROLE.REGULAR && (
                    <span className="bid-pill bid-pill--muted shrink-0 text-[9px]">候补</span>
                  )}
                  {row.isPurchaserRepresentative && (
                    <span className="bid-pill bid-pill--accent shrink-0 text-[9px]">需求方代表</span>
                  )}
                </div>
                <span className={`flex flex-1 items-center justify-center gap-1 text-[10px] font-semibold ${row.signedIn ? 'text-[var(--success)]' : 'text-[var(--muted-foreground)]'}`}>
                  <UserCheck size={11} /> {row.signedIn ? '已签到' : '未签到'}
                </span>
                <span className="flex-1 text-center font-mono text-[10px] text-[var(--muted-foreground)]">
                  {row.signedInAt ? new Date(row.signedInAt).toLocaleString('zh-CN', { hour12: false }) : '—'}
                </span>
                <span
                  className={`flex flex-1 items-center justify-center rounded-md px-1 py-0.5 text-[10px] font-semibold ${
                    row.method === 'manual_confirm'
                      ? 'bg-[oklch(0.94_0.09_83/0.45)] text-[var(--warning)]'
                      : row.occlusion === 'passed'
                        ? 'bg-[oklch(0.94_0.05_152/0.5)] text-[var(--success)]'
                        : row.occlusion === 'unchecked'
                          ? 'bg-[oklch(0.96_0.015_27/0.35)] text-[var(--warning)]'
                          : row.method === 'off_mode'
                            ? 'bg-[oklch(0.94_0.09_83/0.45)] text-[var(--warning)]'
                            : 'bg-[oklch(0.95_0.01_258)] text-[var(--muted-foreground)]'
                  }`}
                  title={row.method === 'manual_confirm' ? `主持人现场确认：${row.manualReason ?? '—'}（确认人：${row.confirmedByName ?? '—'}）` : undefined}
                >
                  {row.method === 'manual_confirm'
                    ? '主持人确认'
                    : row.occlusion === 'passed' ? '遮挡检测通过' : row.occlusion === 'unchecked' ? '未过检测' : row.method === 'off_mode' ? '应急放行' : '未记录'}
                </span>
                <span className="flex flex-1 flex-col items-center justify-center gap-0.5">
                  {row.photoAssetId ? (
                    <a href={`/api/upload/files/${row.photoAssetId}`} target="_blank" rel="noopener" title="查看签到留档照">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={`/api/upload/files/${row.photoAssetId}`}
                        alt={`${row.expertName} 签到留档照`}
                        className="h-10 w-10 rounded-lg border border-[oklch(0.6_0.04_258/0.2)] object-cover"
                      />
                    </a>
                  ) : row.pairingPhoto ? (
                    /* 2026-11-18：签到无照但配对有照（严版强制补拍场景）→ 回退显示配对照——
                       补拍证据此前被服务端丢弃，留档照列对这类专家永远显示"未记录" */
                    <a
                      href={`/api/upload/files/${row.pairingPhoto.assetId}`}
                      target="_blank"
                      rel="noopener"
                      title={`配对补拍留档照${row.pairingPhoto.at ? ` · ${new Date(row.pairingPhoto.at).toLocaleString('zh-CN', { hour12: false })}` : ''}${row.pairingPhoto.occlusion === 'passed' ? ' · 遮挡检测通过' : row.pairingPhoto.occlusion === 'unchecked' ? ' · 遮挡检测未运行' : ''}`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={`/api/upload/files/${row.pairingPhoto.assetId}`}
                        alt={`${row.expertName} 配对补拍留档照`}
                        className="h-10 w-10 rounded-lg border border-[oklch(0.6_0.04_258/0.2)] object-cover"
                      />
                      <span className="block text-center text-[9px] font-semibold leading-none text-[var(--accent-strong)]">配对补拍</span>
                    </a>
                  ) : (
                    <span className="text-center text-[10px] leading-tight text-[var(--muted-foreground)]">
                      {row.method === 'manual_confirm' ? '无照片（主持人确认）' : row.method === 'off_mode' ? '无照片（应急）' : row.signedIn ? '未记录' : '—'}
                    </span>
                  )}
                </span>
                <span className="flex flex-1 flex-col items-center justify-center gap-0.5">
                  {row.onlineDevice ? (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                        row.onlineDevice.deviceClass === 'tablet'
                          ? 'bg-[oklch(0.94_0.04_260/0.4)] text-[var(--accent-strong)]'
                          : row.onlineDevice.deviceClass === 'phone'
                            ? 'bg-[oklch(0.95_0.015_27/0.3)] text-[var(--warning)]'
                            : 'bg-[oklch(0.95_0.01_258)] text-[var(--muted-foreground)]'
                      }`}
                      title={`当前会话：${row.onlineDevice.uaSummary}${row.onlineDevice.ip ? ` · ${row.onlineDevice.ip}` : ''}${row.onlineDevice.at ? ` · ${new Date(row.onlineDevice.at).toLocaleString('zh-CN', { hour12: false })}` : ''}`}
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-current" />
                      {row.onlineDevice.deviceClass === 'tablet' ? '平板在线' : row.onlineDevice.deviceClass === 'phone' ? '手机在线' : row.onlineDevice.deviceClass === 'unknown' ? '在线' : '桌面在线'}
                    </span>
                  ) : (
                    <span className="text-[10px] text-[var(--muted-foreground)]" title={row.signedIn ? '已签到，无活动会话：已解锁或未登录' : '未登录'}>离线</span>
                  )}
                  {/* TAB-SYNC-01（spec §9.3）：监督可见第二行——活跃平板配对（设备摘要+配对时间）。
                      2026-11-18：配对留档照缩略图随行展示（照片证据落库后 :3007 可见）；
                      解绑/配对过期后 Redis 行消失，降级「最近配对照」弱化行保留——留档证据不随 TTL 蒸发 */}
                  {row.tabletPaired && (
                    <span
                      className="flex max-w-full items-center justify-center gap-1.5"
                      title={`平板配对：${row.tabletPaired.device?.uaSummary ?? '未记录'}${row.tabletPaired.device?.ip ? ` · ${row.tabletPaired.device.ip}` : ''}${row.tabletPaired.pairedAt ? ` · 配对于 ${new Date(row.tabletPaired.pairedAt).toLocaleString('zh-CN', { hour12: false })}` : ''}`}
                    >
                      {row.pairingPhoto && row.photoAssetId && (
                        /* 同照去重（2026-11-18 用户裁定③）：签到无照时留档照列已回退显示此 asset，
                           设备行不再重复；签到照与配对照并存（异照）时双显是正确语义 */
                        <a
                          href={`/api/upload/files/${row.pairingPhoto.assetId}`}
                          target="_blank"
                          rel="noopener"
                          title={`查看配对留档照${row.pairingPhoto.at ? ` · ${new Date(row.pairingPhoto.at).toLocaleString('zh-CN', { hour12: false })}` : ''}`}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={`/api/upload/files/${row.pairingPhoto.assetId}`}
                            alt={`${row.expertName} 配对留档照`}
                            className="h-10 w-10 rounded-lg border border-[oklch(0.6_0.04_258/0.2)] object-cover"
                          />
                        </a>
                      )}
                      <span className="text-center text-[9px] font-semibold leading-tight text-[var(--accent-strong)]">
                        平板（配对）· {row.tabletPaired.device?.uaSummary ?? '未记录'}
                        {row.tabletPaired.pairedAt ? ` · 配对于 ${new Date(row.tabletPaired.pairedAt).toLocaleString('zh-CN', { hour12: false })}` : ''}
                      </span>
                    </span>
                  )}
                  {!row.tabletPaired && row.pairingPhoto && (
                    <span
                      className="flex max-w-full items-center justify-center gap-1.5"
                      title={`平板已解绑或配对过期——最近一张配对留档照留档备查${row.pairingPhoto.at ? ` · ${new Date(row.pairingPhoto.at).toLocaleString('zh-CN', { hour12: false })}` : ''}`}
                    >
                      {row.photoAssetId && (
                        /* 同照去重（2026-11-18 用户裁定③）：同上——留档照列已回退显示此 asset 时省略 */
                        <a
                          href={`/api/upload/files/${row.pairingPhoto.assetId}`}
                          target="_blank"
                          rel="noopener"
                          title="查看配对留档照"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={`/api/upload/files/${row.pairingPhoto.assetId}`}
                            alt={`${row.expertName} 配对留档照`}
                            className="h-10 w-10 rounded-lg border border-[oklch(0.6_0.04_258/0.2)] object-cover"
                          />
                        </a>
                      )}
                      <span className="text-center text-[9px] leading-tight text-[var(--muted-foreground)]">
                        最近配对照
                        {row.pairingPhoto.at ? ` · ${new Date(row.pairingPhoto.at).toLocaleString('zh-CN', { hour12: false })}` : ''}
                      </span>
                    </span>
                  )}
                </span>
                <span
                  className="flex-1 min-w-0 truncate text-center font-mono text-[9px] text-[var(--muted-foreground)]"
                  title={`${row.signInIp ?? '—'}${row.signInDevice ? ` · 签到设备：${row.signInDevice.uaSummary}` : ''}`}
                >
                  {row.signInIp ?? '—'}
                </span>
                <div className="flex flex-1 items-center justify-end gap-2">
                  {row.anomaly && (
                    <span
                      className="rounded-md bg-[oklch(0.94_0.07_27/0.35)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--danger)]"
                      title={`${new Date(row.anomaly.at).toLocaleString('zh-CN', { hour12: false })} · ${row.anomaly.result}`}
                    >
                      已登记异常
                    </span>
                  )}
                  {!row.signedIn && row.expertRole === EXPERT_ROLE.REGULAR && canHost && (
                    <button
                      type="button"
                      onClick={() => setManualFor({ id: row.id, expertName: row.expertName })}
                      className="neu-btn-xs"
                      title="摄像头故障等情况下，主持人可现场确认签到（需登记理由备查）"
                    >
                      手动确认
                    </button>
                  )}
                  {row.signedIn && stage === 'EVALUATING' && canHost && (
                    <button
                      type="button"
                      onClick={() => { setReleaseFor({ id: row.id, expertName: row.expertName, onlineDevice: row.onlineDevice }); setReleaseReason(''); }}
                      className="neu-btn-xs"
                      title="账号已登录锁定；专家换设备时现场核身后解除"
                    >
                      解锁登录
                    </button>
                  )}
                  {row.tabletPaired && canHost && (
                    <button
                      type="button"
                      onClick={() => setUnpairFor({ id: row.id, expertName: row.expertName, device: row.tabletPaired?.device?.uaSummary })}
                      className="neu-btn-xs !text-[var(--warning)]"
                      title="远程解除该专家的平板配对：平板即时断开并回到配对页，继续使用需桌面端重新出码；操作记入监督日志"
                    >
                      解绑平板
                    </button>
                  )}
                  {row.transferPhotoPending && !row.transferPhotoExempted && stage === 'EVALUATING' && canHost && (
                    <button
                      type="button"
                      onClick={() => { setExemptFor({ id: row.id, expertName: row.expertName }); setExemptReason(''); }}
                      className="neu-btn-xs"
                      title="该专家配对平板时需补拍留档照；摄像头不可用等情形经现场确认可豁免，需登记理由"
                    >
                      豁免配对照
                    </button>
                  )}
                  {row.expertRole === EXPERT_ROLE.REGULAR && !row.anomaly && (
                    <button
                      type="button"
                      onClick={() => { setRejectFor({ id: row.id, expertName: row.expertName }); setRejectType('人证不符'); setRejectNote(''); }}
                      className="neu-btn-xs"
                      title="登记人证不符、照片异常或到场异常，将记入监督日志"
                    >
                      异常
                    </button>
                  )}
                  {row.anomaly && (
                    <button
                      type="button"
                      onClick={() => { setUnrejectFor({ id: row.id, expertName: row.expertName }); setUnrejectReason(''); }}
                      className="neu-btn-xs"
                      title="误报更正：追加更正日志，不删除原记录"
                    >
                      撤销异常
                    </button>
                  )}
                  {verification.mode === 'host' && !row.identityVerified && (
                    <button
                      type="button"
                      onClick={() => { setVerifyFor({ id: row.id, expertName: row.expertName }); setVerifyDocType('身份证'); setVerifyNote(''); }}
                      className="neu-btn-xs"
                      title="主持人核验登记：本人↔证件↔名单三对照，登记后专家方可签到"
                    >
                      核验
                    </button>
                  )}
                  {verification.mode === 'host' && row.identityVerified && (
                    <button
                      type="button"
                      onClick={() => { setUnverifyFor({ id: row.id, expertName: row.expertName }); setUnverifyReason(''); }}
                      className="neu-btn-xs"
                      title="撤销误登记，原因必填；已签到的专家不可撤销"
                    >
                      撤销核验
                    </button>
                  )}
                  {row.identityVerified ? (
                    <span className="text-[10px] font-semibold text-[var(--success)]">主持人核验 · {row.identityVerifiedByName ?? '—'}</span>
                  ) : verification.mode === 'host' && (
                    <span className="text-[10px] font-semibold text-[var(--warning)]">待主持人核验</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {/* 专家状态卡 */}
        <div className="rounded-[14px] border border-[oklch(0.6_0.04_258/0.14)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[oklch(0.6_0.04_258/0.1)] bg-[oklch(0.975_0.012_258/0.5)] px-3.5 py-2.5">
            <span className="flex items-center">
              <span className="text-[11px] font-bold text-[var(--foreground)]">专家状态</span>
              <HelpTip text="评标期间专家实名仅主持人/管理员可见，用于签到、签字与现场沟通；评分明细按下方的匿名编号矩阵呈现。" className="ml-1.5" />
            </span>
            {stage === 'EVALUATING' && (
              <span className="flex flex-wrap items-center gap-1.5">
                {/* 催促专家（后端 nudge-experts：站内信+Email，5 次/分钟节流）——跨天评标催签到/催交分 */}
                <button
                  type="button"
                  onClick={() => void handleNudgeExperts('signin')}
                  disabled={nudgeBusy !== null || regularExperts.length - signedIn <= 0}
                  title="向未签到正选专家发送签到催促（站内信+邮件）"
                  className="neu-btn-soft !h-[28px] !text-[11px] shrink-0 disabled:opacity-40"
                >
                  <BellRing size={12} /> {nudgeBusy === 'signin' ? '发送中…' : `催促签到${regularExperts.length - signedIn > 0 ? `（${regularExperts.length - signedIn}）` : ''}`}
                </button>
                <button
                  type="button"
                  onClick={() => void handleNudgeExperts('score')}
                  disabled={nudgeBusy !== null || regularExperts.length - reportsDone <= 0}
                  title="向评分未完成的专家发送评分催促（站内信+邮件）"
                  className="neu-btn-soft !h-[28px] !text-[11px] shrink-0 disabled:opacity-40"
                >
                  <BellRing size={12} /> {nudgeBusy === 'score' ? '发送中…' : `催促评分${regularExperts.length - reportsDone > 0 ? `（${regularExperts.length - reportsDone}）` : ''}`}
                </button>
                {canReopenScoring && (
                  <button
                    type="button"
                    onClick={() => {
                      setReopenScope('all');
                      setReopenReason('');
                      setReopenDeadlineExpired(project?.evaluationDeadline ? new Date(project.evaluationDeadline).getTime() < Date.now() : false);
                      setReopenDialogOpen(true);
                    }}
                    disabled={reportsDone <= 0}
                    title={reportsDone <= 0 ? '尚无已确认报告的专家，无需重开' : '解锁已确认报告的专家评分，须填写书面理由，原评分记录保留'}
                    className="neu-btn-soft !h-[28px] !text-[11px] shrink-0 disabled:opacity-40"
                  >
                    <RotateCcw size={12} /> 重开评标报告确认{reportsDone > 0 ? `（${reportsDone}）` : ''}
                  </button>
                )}
              </span>
            )}
          </div>
          {experts.length === 0 ? (
            <div className="px-3.5 py-6 text-center text-xs text-[var(--muted-foreground)]">
              尚未抽取专家{stage !== 'ARCHIVED' && '——请在采购管理工作台完成抽取'}
            </div>
          ) : (
            <div>
              {experts.map(expert => (
                <div
                  key={expert.id}
                  className="flex w-full items-center gap-2.5 border-t border-[oklch(0.6_0.04_258/0.08)] px-3.5 py-2.5 text-left"
                >
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--foreground)]">
                    {expert.expertName}
                    {/* 需求方代表（含手动录入临时账号）——与库内专家同权参与，现场点名/核验可辨 */}
                    {expert.isPurchaserRepresentative && (
                      <span className="ml-1.5 inline-flex shrink-0 items-center rounded-full bg-[oklch(0.94 0.05 258/0.5)] px-1.5 py-0.5 align-middle text-[9px] font-bold text-[var(--accent)]">
                        需求方代表
                      </span>
                    )}
                    {/* FE-5 组长徽章已迁至上方「身份核验」卡专家实名后（2026-11-18 用户裁定：
                        本卡对非特权角色显示匿名编号「专家 N」，挂组长徽章会出现「专家1 组长」错位） */}
                    <span className="ml-2 text-[10px] font-normal text-[var(--muted-foreground)]">{expert.major ?? '—'} · {expert.expertRole}</span>
                    {/* A-132：评委分工（分组·职责）——两维皆空则不渲染 */}
                    {(expert.reviewGroup || expert.dutyRole) && (
                      <span className="ml-2 text-[10px] font-normal text-[var(--accent)]" title="评标委员会分工 · 在采购管理工作台开标确认流程中配置">
                        {[expert.reviewGroup, expert.dutyRole].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </span>
                  {/* F10：邀请状态徽章（与 :3005 专家确认同词表）——declined 标红；
                      婉拒/未确认的正选不计入启动评标委员会（后端只认 confirmed 正选） */}
                  {expert.invitationStatus === 'confirmed' && (
                    <span className="bid-pill shrink-0" data-invite="confirmed">
                      已确认邀请
                    </span>
                  )}
                  {expert.invitationStatus === 'declined' && (
                    <span className="bid-pill shrink-0" data-invite="declined" title="已拒绝邀请；正选缺席时由候补递补" /* copy-lint-allow: 徽章有可见文字「已拒绝」，这句只是悬浮补充说明（原行在基线，本次只改术语） */>
                      已拒绝
                    </span>
                  )}
                  {(!expert.invitationStatus || expert.invitationStatus === 'invited') && (
                    <span className="bid-pill shrink-0" data-invite="invited" title="专家尚未确认邀请">
                      待确认邀请
                    </span>
                  )}
                  {expert.expertRole !== EXPERT_ROLE.REGULAR && (
                    <span
                      className="bid-pill bid-pill--muted shrink-0"
                      title="候补专家不参与评分、报告确认与签字；正选缺席时递补后参与"
                    >
                      候补·未递补
                    </span>
                  )}
                  <span className={`hidden items-center gap-1 text-[10px] font-semibold sm:inline-flex ${expert.signedIn ? 'text-[var(--success)]' : 'text-[var(--muted-foreground)]'}`}>
                    <UserCheck size={11} /> {expert.signedIn ? '已签到' : '未签到'}
                  </span>
                  <span className={`hidden items-center gap-1 text-[10px] font-semibold sm:inline-flex ${expert.avoidanceConfirmed ? 'text-[var(--success)]' : 'text-[var(--warning)]'}`}>
                    <ShieldCheck size={11} /> {expert.avoidanceConfirmed ? '已回避确认' : '待回避确认'}
                  </span>
                  <span className={`inline-flex items-center gap-1 text-[10px] font-semibold ${expert.reportConfirmed ? 'text-[var(--success)]' : 'text-[var(--muted-foreground)]'}`}>
                    <FileCheck size={11} /> {expert.reportConfirmed ? '报告已确认' : '报告未确认'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 专家×供应商评分矩阵 */}
        {project.evaluationMethod === 'none' && scoreItems.length === 0 ? (
          /* none-eval（spec §4.7）：0 评分项是设计态——信息态呈现，不显示「未编制评分标准」类缺口文案；
             评分进度 tile 对 totalSlots=0 已有 scorePct=0 兜底 */
          <div className="rounded-[14px] border border-[oklch(0.6_0.04_258/0.14)] px-3.5 py-6 text-center text-xs font-semibold text-[var(--muted-foreground)]">
            直接采购·不评分
          </div>
        ) : regularExperts.length > 0 && suppliers.length > 0 ? (
          <div>
            {/* P2-8：匿名/实名还原规则标注——防「同屏时隐时现」被质疑匿名化不一致 */}
            <p className="mb-1.5 flex items-center gap-1.5 text-[10px] text-[var(--muted-foreground)]">
              {/* U9（2026-11-23）：caption 限定语义——本端是主持人视图（专家实名可见），
                  匿名编号是专家端的呈现规则，原文案与同屏真名自相矛盾。 */}
              专家门户评分明细按匿名编号呈现；开评标管理端为主持人视图，显示真实名称
              <HelpTip text={`专家门户评分明细按「专家 1/2/…」稳定编号呈现（互不可见他人分数）；全部专家确认评标报告后恢复实名。开评标管理端为主持人/管理员特权视图，专家实名可见。${alternateExperts.length > 0 ? `另有 ${alternateExperts.length} 名候补专家不参与评分，未列入矩阵。` : ''}`} />
            </p>
            <div className="overflow-x-auto rounded-[14px] border border-[oklch(0.6_0.04_258/0.14)]">
            <table className="neu-table is-dense w-full min-w-[560px]">
              <thead>
                <tr>
                  <th>评分矩阵</th>
                  {suppliers.map(s => (
                    <th key={s.id} className="max-w-[130px] truncate" title={s.supplierName}>{s.supplierName}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {regularExperts.map(expert => (
                  <Fragment key={expert.id}>
                    <tr>
                      <td className="font-medium">{expert.anonLabel ?? expert.expertName}</td>
                      {suppliers.map(s => {
                        const cell = matrix.get(expert.id)?.get(s.id);
                        const scored = cell && cell.scoredCount > 0;
                        const anomaly = isCellAnomaly(expert.id, s.id);
                        const key = `${expert.id}:${s.id}`;
                        return (
                          <td key={s.id}>
                            {scored ? (
                              <button
                                type="button"
                                onClick={() => setExpandedCell(prev => {
                                  const next = prev === key ? null : key;
                                  if (next) loadAnnotationCounts(expert.id, s.id);
                                  return next;
                                })}
                                className="eval-score-cell inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums transition-colors hover:bg-[oklch(0.94_0.01_258_/_0.8)]"
                                title="点击查看评分项明细"
                                data-anomaly={anomaly ? 'true' : undefined}
                              >
                                <span className={cell.totalScore > cell.maxScore ? 'text-[var(--danger)] font-bold' : ''}>{cell.totalScore.toFixed(1)}<span className="text-[9px] font-normal text-[var(--muted-foreground)]">/{cell.maxScore}</span>{cell.totalScore > cell.maxScore ? '（超）' : ''}</span>
                                {anomaly && <AlertTriangle size={10} />}
                              </button>
                            ) : (
                              <span className="text-[10px] text-[var(--muted-foreground)]">—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                    {(() => {
                      const [exId, spId] = (expandedCell ?? '').split(':');
                      if (exId !== expert.id) return null;
                      const cell = matrix.get(expert.id)?.get(spId);
                      if (!cell || cell.scoredCount === 0) return null;
                      const supplier = suppliers.find(s => s.id === spId);
                      return (
                        <tr key={`${expert.id}-detail`} className="eval-detail-row bid-expand-row">
                          <td colSpan={suppliers.length + 1} className="px-6 py-2.5">
                            <div className="mb-1 flex items-center justify-between">
                              <span className="text-[10px] font-bold text-[var(--muted-foreground)]">
                                {expert.anonLabel ?? expert.expertName} → {supplier?.supplierName} · {cell.totalScore.toFixed(1)}/{cell.maxScore}（{cell.scoredCount}/{scoreItems.length} 项）
                              </span>
                              <button type="button" onClick={() => setExpandedCell(null)} className="text-[var(--muted-foreground)] hover:text-[var(--foreground)]"><X size={11} /></button>
                            </div>
                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                              {cell.items.map((it: ExpertSupplierCell['items'][number]) => {
                                const memoCount = annotationCounts[it.scoreItemId] ?? 0;
                                return (
                                  <span key={it.scoreItemId} className="text-[10px] text-[var(--muted-foreground)]" title={it.reason ?? undefined}>
                                    {it.name}{' '}
                                    <b className={it.passed === false ? 'text-[var(--danger)]' : 'text-[var(--foreground)]'}>
                                      {PASS_FAIL_CATEGORIES.includes(it.category) ? (it.passed === false ? '不通过' : '通过') : `${it.score}/${it.maxScore}`}
                                    </b>
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); loadAnnotations(expert.id, spId, it.scoreItemId); }}
                                      className={`ml-1 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-semibold transition-colors ${
                                        memoCount > 0
                                          ? 'bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[var(--accent-strong)]'
                                          : 'text-[var(--muted-foreground)] hover:bg-[oklch(0.94_0.01_258/0.7)]'
                                      }`}
                                      title={memoCount > 0 ? `${memoCount} 条批注` : '查看批注'}
                                    >
                                      <MessageSquare size={9} strokeWidth={1.5} />
                                      {memoCount > 0 && <span className="tabular-nums">{memoCount}</span>}
                                    </button>
                                  </span>
                                );
                              })}
                            </div>
                          </td>
                        </tr>
                      );
                    })()}
                  </Fragment>
                ))}
              </tbody>
            </table>
            {anomalies.length > 0 && (
              <div className="flex items-start gap-1.5 border-t border-[oklch(0.6_0.04_258/0.1)] bg-[color-mix(in_oklch,var(--danger)_5%,transparent)] px-3.5 py-2 text-[10px] text-[var(--danger)]">
                <AlertTriangle size={11} className="mt-0.5 shrink-0" />
                <span>{anomalies.length} 处评分偏差超过 {ANOMALY_THRESHOLD}%（与全体均分相比），生成结果前请重点复核。</span>
              </div>
            )}
            </div>
          </div>
        ) : null}

        {/* 供应商汇总与排名 */}
        <div className="rounded-[14px] border border-[oklch(0.6_0.04_258/0.14)]">
          <div className="flex items-center justify-between border-b border-[oklch(0.6_0.04_258/0.1)] bg-[oklch(0.975_0.012_258/0.5)] px-3.5 py-2.5">
            <span className="text-[11px] font-bold text-[var(--foreground)]">供应商排名</span>
            <span className="text-[10px] text-[var(--muted-foreground)]">
              {results.length > 0
                ? `官方评标结果（${evalAggTokens}）`
                : liveOfficial
                  ? `官方口径实时预览（${evalAggTokens}）`
                  : '实时平均分参考——评标结果尚未生成'}
            </span>
          </div>
          {/* 评标结果拉取失败可见化（存疑-7）——已生成结果的读取失败不再无声回退预览序 */}
          {resultsFailed && (
            <div className="mx-3.5 mt-2 flex items-center gap-1.5 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--warning)]">
              <AlertTriangle size={11} className="shrink-0" />
              <span>评标结果读取失败——当前展示为实时预览排名，请刷新重试；若持续失败请联系管理员。</span>
            </div>
          )}
          {/* D2（2026-11-23）：孤儿结果告警——失配时排名/均分/明细均为降级展示，勿当官方数据读 */}
          {orphanResultCount > 0 && (
            <div className="mx-3.5 mt-2 flex items-center gap-1.5 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--danger)]">
              <AlertTriangle size={11} className="shrink-0" />
              <span>检测到 {orphanResultCount} 条评标结果与当前供应商名单不匹配（数据可能过期）——名次与均分展示可能失真，请重新生成评标结果或联系管理员。</span>
            </div>
          )}
          {/* 官方口径预览拉取失败可见化——此前 catch→null 静默回退客户端均分序，两次刷新数据源/量纲切换无感知 */}
          {liveFailed && results.length === 0 && (
            <div className="mx-3.5 mt-2 flex items-center gap-1.5 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--warning)]">
              <AlertTriangle size={11} className="shrink-0" />
              <span>实时官方预览暂不可用——当前为客户端估算排名（按专家均分），仅供参考。</span>
            </div>
          )}
          {/* 预览口径提示——F12 后官方口径预览为主，原始均分仅为端点失败回退 */}
          {results.length === 0 && suppliers.length > 0 && (
            liveOfficial?.priceFormulaError ? (
              <div className="mx-3.5 mt-2 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--danger)]">
                <AlertTriangle size={11} className="mr-1 inline" />
                {liveOfficial.priceFormulaError}（生成评标结果时将被硬性拦截）
              </div>
            ) : liveOfficial ? (
              <div className="mx-3.5 mt-2 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--warning)]">
                官方口径实时预览——与「生成评标结果」同一聚合（{[
                  evalRules.trimEnabled && '≥5 位专家去 1 高 1 低',
                  evalRules.formulaActive && '公式价格分',
                  '废标置后',
                ].filter(Boolean).join('、')}）；评分仍在进行，最终以生成为准
              </div>
            ) : (
              <div className="mx-3.5 mt-2 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--warning)]">
                实时预览基于专家原始评分（含手填价格分，未去极值，非官方口径），最终排名以「生成评标结果」后公式计算为准
              </div>
            )
          )}
          {/* 生成时被排除的供应商（开标确认异常，未纳入排名）告警 */}
          {excludedSuppliers.length > 0 && (
            <div className="mx-3.5 mt-2 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/5 px-3 py-2 text-[11px] leading-relaxed text-[var(--danger)]">
              <AlertTriangle size={11} className="mr-1 inline" />
              以下供应商开标确认状态异常，未纳入排名：{excludedSuppliers.map(s => `${s.supplierName}（${s.reason}）`).join('；')}
            </div>
          )}
          {rankedSuppliers.length === 0 ? (
            <div className="px-3.5 py-6 text-center text-xs text-[var(--muted-foreground)]">暂无投标人</div>
          ) : (
            <div>
              {rankedSuppliers.map(s => {
                const official = results.find(r => r.supplierId === s.id);
                const live = results.length === 0 ? liveOfficial?.results.find(r => r.supplierId === s.id) : undefined;
                const rank = official ? official.rank : (live?.rank ?? (liveRanks.get(s.id) ?? 0));
                const avg = supplierAvg.get(s.id) ?? 0;
                const disqualified = official?.disqualified ?? live?.disqualified ?? false;
                const recommended = official?.recommended ?? false;
                const winner = official?.winner ?? false;
                return (
                  <div
                    key={s.id}
                    className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[oklch(0.6_0.04_258/0.08)] px-3.5 py-2.5 ${disqualified ? 'opacity-55' : ''}`}
                  >
                    <span
                      className="eval-rank-badge flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-black tabular-nums"
                      data-rank={rank === 1 && !disqualified ? 'first' : undefined}
                      // #151：废标家名次「—」不占名次——排序已保证合格家 1..N 连续（废标恒置尾），rank 列保留尾部定位值仅作序
                      title={disqualified ? '废标不占名次' : undefined}
                    >
                      {disqualified ? '—' : rank}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--foreground)]">
                      {s.supplierName}
                      {winner && (
                        <span className="bid-pill bid-pill--gold ml-1.5">
                          <Trophy size={10} className="inline" />
                          中标
                        </span>
                      )}
                      {recommended && (
                        <span className="bid-pill bid-pill--gold ml-1.5">
                          <Star size={10} className="inline fill-[oklch(0.65_0.15_70)] text-[oklch(0.65_0.15_70)]" />
                          中标候选人
                        </span>
                      )}
                      {disqualified && <span className="bid-pill bid-pill--danger ml-2" title={official?.disqualifiedReason || undefined}>废标</span>}
                    </span>
                    {official?.bidPrice && (
                      <span className="font-mono text-[11px] tabular-nums text-[var(--muted-foreground)]">
                        {formatBidPrice(official.bidPrice)}
                      </span>
                    )}
                    {/* 主显对齐排序口径——live 态官方预览真值并列「去极值均分」次指标（=排序键本身，
                        三家并列 96.0 时顺序由名称/编号定，观感矛盾消解为可见并列）；回退态只显示均分
                        （该态排序键），绝不显示均分×专家数的近似总分 */}
                    <span className="font-mono text-xs font-bold tabular-nums text-[var(--accent-strong)]">
                      {official ? Number(official.totalScore).toFixed(2) : live ? live.totalScore.toFixed(2) : avg.toFixed(1)}
                      <span className="ml-1 text-[9px] font-normal text-[var(--muted-foreground)]">{official ? '官方总分' : live ? '预览总分' : '专家平均分'}</span>
                    </span>
                    {!official && live && (
                      <span className="font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]">
                        去极值均分 {live.averageScore.toFixed(1)}（{live.trimmedCount}/{live.expertCount} 位）
                      </span>
                    )}
                    {/* 并列中标标记（2026-12-08 多家中标）：定标事实=winner 集合。官方结果已生成且
                        非废标行可标记/取消；中标公告已发布或通知书已发出后端 409 锁定（提示即达） */}
                    {official && !disqualified && (
                      <button
                        type="button"
                        disabled={winnerBusyId === s.id}
                        onClick={() => void handleToggleWinner(s.id, s.supplierName, !winner)}
                        className="shrink-0 rounded-full px-2.5 py-1 text-[10px] font-bold transition-all disabled:opacity-40"
                        style={winner
                          ? { background: 'color-mix(in oklch, var(--warning) 14%, transparent)', color: 'color-mix(in oklch, var(--warning) 75%, black)' }
                          : { background: 'color-mix(in oklch, var(--accent) 10%, transparent)', color: 'var(--accent)' }}
                        title={winner ? '取消本家中标标记（至少保留一家）' : '标记为并列中标（定标事实，中标公告发布后锁定）'}
                      >
                        {winnerBusyId === s.id ? '…' : winner ? '取消中标' : '标为中标'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* #151：废标决议块——原因随结果下发后集中展示（pill 悬停为简版；live 预览无原因时不渲染） */}
          {(() => { const dq = results.filter(r => r.disqualified); return dq.length > 0 ? (
            <div className="mt-1 space-y-1 border-t border-[oklch(0.6_0.04_258/0.08)] px-3.5 py-2">
              <div className="text-[10px] font-semibold text-[var(--muted-foreground)]">废标决议</div>
              {dq.map(r => (
                <div key={r.supplierId} className="flex items-start gap-2 text-[11px] leading-5">
                  <span className="shrink-0 font-semibold text-[var(--foreground)]">{r.supplierName}</span>
                  <span className="min-w-0 flex-1 text-[var(--muted-foreground)]">{r.disqualifiedReason || '（原因未记录）'}</span>
                </div>
              ))}
            </div>
          ) : null; })()}
        </div>

        {/* #147：评分明细与汇总卡——供应商×评分项聚合（通过性表决+数值合计），结果生成后附总分对照勾稽 */}
        <ScoreDetailCard project={project} />
      </div>

      {/* 3 步生成向导 */}
      {wizardOpen && stage === 'EVALUATING' && results.length === 0 && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[560px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <div className="flex items-center gap-3">
                <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">生成评标结果</h2>
                <div className="flex items-center gap-1.5">
                  {['专家确认', '异常审阅', '确认生成'].map((label, i) => (
                    <Fragment key={label}>
                      {i > 0 && <span className="h-px w-4 bg-[oklch(0.7_0.02_258)]" />}
                      <span
                        className="eval-step-badge rounded-full px-2 py-0.5 text-[10px] font-bold"
                        data-done={wizardStep >= i ? 'true' : 'false'}
                      >
                        {i + 1} {label}
                      </span>
                    </Fragment>
                  ))}
                </div>
              </div>
              <button type="button" onClick={() => setWizardOpen(false)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>

            <hr className="wb-section-rule mx-6" />

            <div className="px-6 py-5">
              {wizardStep === 0 && (
                <div className="space-y-2 text-xs">
                  <p className="leading-5 text-[var(--muted-foreground)]">生成评标结果前置条件（以下条件须全部满足）：</p>
                  {[
                    {
                      ok: unconfirmed.length === 0,
                      text: unconfirmed.length === 0
                        ? `${regularExperts.length} 位正选专家已全部确认评标报告（候补不参与）`
                        : `仍有 ${unconfirmed.length} 位正选专家未确认评标报告`,
                    },
                    {
                      ok: leaderSigned,
                      text: leaderSigned ? '评标报告已经组长末签' : '评标报告尚未经组长末签，生成前须完成末签',
                    },
                    {
                      ok: openDisputeCount === 0,
                      text: openDisputeCount === 0 ? '无待裁决的专家异议' : `有 ${openDisputeCount} 个专家异议待裁决，须先裁决`,
                    },
                    ...(roundsRequired ? [{
                      ok: roundsClosed,
                      text: roundsClosed
                        ? `报价轮次已全部结束（共 ${allRounds.length} 轮）`
                        : allRounds.length === 0
                          ? '尚未创建报价轮次——谈判项目须至少完成一轮报价（「报价轮次」标签页）'
                          : `还有 ${roundsUnclosed} 个报价轮次未结束，请先在「报价轮次」标签页关闭`,
                    }] : []),
                  ].map(p => (
                    <div
                      key={p.text}
                      className="eval-check-item flex items-center gap-2 rounded-[12px] px-3.5 py-2.5 font-semibold"
                      data-ok={p.ok ? 'true' : 'false'}
                    >
                      {p.ok ? <CheckCircle2 size={14} className="shrink-0" /> : <Clock size={13} className="shrink-0" />}
                      {p.text}
                    </div>
                  ))}
                  {unconfirmed.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {unconfirmed.map(e => (
                        <span key={e.id} className="rounded-full bg-[oklch(1_0_0/0.7)] px-2 py-0.5 text-[10px] font-semibold text-[var(--foreground)]">
                          {e.expertName}{!e.signedIn && '（未签到）'}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {wizardStep === 1 && (
                <div className="space-y-2 text-xs">
                  <p className="leading-5 text-[var(--muted-foreground)]">以下评分与全体均分偏差超过 {ANOMALY_THRESHOLD}%，生成前请确认无异常{evalRules.trimEnabled ? '，生成时按规则去极值' : ''}：</p>
                  {anomalies.length === 0 ? (
                    <div className="eval-check-item flex items-center gap-2 rounded-[12px] px-3.5 py-3 font-semibold" data-ok="true">
                      <CheckCircle2 size={14} /> 未发现异常偏差评分。
                    </div>
                  ) : (
                    <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                      {anomalies.map((a, i) => (
                        <div key={i} className="eval-anomaly-row flex items-center gap-2 rounded-[10px] px-3 py-2">
                          <AlertTriangle size={12} className="shrink-0 text-[var(--danger)]" />
                          <span className="flex-1 text-[11px]">
                            <b>{a.expert.anonLabel ?? a.expert.expertName}</b> 对 <b>{a.supplier.supplierName}</b> 打分
                            <b className="mx-1 tabular-nums text-[var(--danger)]">{a.pct.toFixed(1)}%</b>
                            （全体均分 <b className="tabular-nums">{a.avg.toFixed(1)}%</b>）
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {wizardStep === 2 && (
                <div className="space-y-2.5 text-xs leading-5 text-[var(--muted-foreground)]">
                  <p>确认生成评标结果？生成规则与采购管理工作台的评分标准/评标办法配置一致：</p>
                  <ul className="list-inside list-disc space-y-1 pl-1">
                    <li>仅纳入解密成功、已确认且未撤回的供应商</li>
                    <li>通过性审查（资格/响应性）不通过票<span className="font-semibold text-[var(--foreground)]">严格过半即废标</span>，废标置后</li>
                    {evalRules.ruleLines.map(line => <li key={line}>{line}</li>)}
                  </ul>
                  <p className="font-semibold text-[var(--foreground)]">结果生成后可再次生成覆盖，专家报告确认状态不变。</p>
                </div>
              )}
            </div>

            {/* 生成失败（如闭环签字包 409 SIGN_PACKET_CLOSED）内联反馈——顶层横幅在弹窗遮罩之外易被忽略 */}
            {wizardStep === 2 && feedback?.tone === 'err' && (
              <div className="px-6">
                <FeedbackBanner feedback={feedback} />
              </div>
            )}

            <hr className="wb-section-rule mx-6" />

            <div className="flex items-center justify-between px-6 py-4">
              <button type="button" onClick={() => (wizardStep === 0 ? setWizardOpen(false) : setWizardStep((wizardStep - 1) as 0 | 1))} className="neu-btn-soft !h-[36px] !text-xs">
                {wizardStep === 0 ? '取消' : '上一步'}
              </button>
              {wizardStep < 2 ? (
                <button
                  type="button"
                  onClick={() => setWizardStep((wizardStep + 1) as 1 | 2)}
                  disabled={wizardStep === 0 && !step0Ready}
                  className="neu-btn-primary is-water !h-[36px] !text-xs disabled:opacity-40"
                >
                  下一步 <ChevronRight size={13} />
                </button>
              ) : (
                <button type="button" onClick={() => void handleGenerate()} disabled={busy} className="neu-btn-primary is-water !h-[36px] !text-xs">
                  <Sparkles size={13} /> {busy ? '生成中…' : '确认生成'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 批注查看弹窗 */}
      {annotationCell && (() => {
        const [exId, spId] = annotationCell.split(':');
        const expert = experts.find(e => e.id === exId);
        const expertName = expert ? (expert.anonLabel ?? expert.expertName) : '';
        const supplierName = suppliers.find(s => s.id === spId)?.supplierName ?? '';
        return (
          <div className="bid-overlay">
            <div className="bid-overlay-backdrop" onClick={() => setAnnotationCell(null)} />
            <div className="bid-dialog relative mx-4 w-full max-w-[480px]" role="dialog" aria-modal="true">
              <div className="flex items-center justify-between px-6 pb-4 pt-5">
                <h3 className="text-sm font-bold text-[var(--foreground)]">
                  批注 · {expertName} → {supplierName}
                </h3>
                <button type="button" onClick={() => setAnnotationCell(null)}
                  className="neu-btn-xs" aria-label="关闭">
                  <X size={16} />
                </button>
              </div>
              <hr className="wb-section-rule mx-6" />
              <div className="px-6 py-5">
                {annotationLoading ? (
                  <p className="py-6 text-center text-xs text-[var(--muted-foreground)]">加载中…</p>
                ) : annotationMemos.length === 0 ? (
                  <p className="py-6 text-center text-xs text-[var(--muted-foreground)]">暂无批注</p>
                ) : (
                  <div className="max-h-80 space-y-2 overflow-y-auto">
                    {annotationMemos.map(m => (
                      <div key={m.id} className="rounded-[10px] border border-[oklch(0.6_0.04_258/0.1)] bg-[oklch(0.975_0.012_258/0.3)] px-3 py-2">
                        {m.contentText && (
                          <p className="break-words text-xs text-[var(--foreground)]">{m.contentText}</p>
                        )}
                        {m.inkFileId && inkUrls[m.id] && (
                          <img src={inkUrls[m.id]} alt="手写批注" className="mt-1 w-full rounded-lg" />
                        )}
                        {m.inkFileId && !inkUrls[m.id] && (
                          <p className="text-[10px] text-[var(--muted-foreground)]">墨迹加载中…</p>
                        )}
                        <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">
                          {new Date(m.createdAt).toLocaleString('zh-CN')}
                          {m.sourceDevice && ` · ${memoDeviceLabel(m.sourceDevice)}`}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* 自定义评标时长（启动评标弹窗，E2） */}
      {startDialogOpen && stage === 'OPENING' && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">启动评标 · 自定义评标时长</h2>
              <button type="button" onClick={() => setStartDialogOpen(false)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 text-xs leading-5 text-[var(--muted-foreground)]">
                评标时限 = 启动评标时刻 + 时长（小时）。截止后仍可在本页经「延长评标时限」延长。
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">评标时长（小时）</label>
              <input
                type="number"
                min={EVAL_HOURS_MIN}
                max={EVAL_HOURS_MAX}
                step={1}
                value={durationHours}
                onChange={(e) => setDurationHours(Math.max(EVAL_HOURS_MIN, Math.min(EVAL_HOURS_MAX, Math.floor(Number(e.target.value) || EVAL_HOURS_MIN))))}
                className="workbench-input w-full font-mono"
              />
              <p className="mt-2 text-[11px] tabular-nums text-[var(--muted-foreground)]">
                预计截止：{new Date(Date.now() + durationHours * MS_PER_HOUR).toLocaleString('zh-CN')}
              </p>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setStartDialogOpen(false)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleStartEvaluation(durationHours)} disabled={busy} className="neu-btn-primary is-water !h-[36px] !text-xs">
                <Play size={13} /> {busy ? '启动中…' : '启动评标'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* R9（2026-09-20 §4.6）：主持人手动确认签到（摄像头故障等现场降级） */}
      {manualFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">主持人手动确认签到</h2>
              <button type="button" onClick={() => setManualFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 flex items-start gap-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                <span>专家「{manualFor.expertName}」未能拍摄留档照，请<span className="font-semibold text-[var(--warning)]">现场核对其身份证件后</span>确认签到。</span>
                <HelpTip text="确认操作将记入监督日志，并在签字包中披露。" className="mt-px shrink-0" />
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">无法拍照的原因（必填）</label>
              <textarea
                value={manualReason}
                onChange={(e) => setManualReason(e.target.value)}
                maxLength={200}
                rows={2}
                placeholder="如：摄像头故障、驱动异常"
                className="workbench-input w-full resize-none"
              />
              <label className="mb-1.5 mt-4 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">核验证件类型（可选）</label>
              <NeuSelect value={manualDocType} onChange={(e) => setManualDocType(e.target.value)} className="w-full">
                <option value="">—</option>
                <option value="身份证">身份证</option>
                <option value="护照">护照</option>
                <option value="其他">其他</option>
              </NeuSelect>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setManualFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button
                type="button"
                onClick={() => void handleManualConfirm()}
                disabled={manualBusy || !manualReason.trim()}
                className="neu-btn-primary is-water !h-[36px] !text-xs"
              >
                {manualBusy ? '确认中…' : '确认签到'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 闸4 阀门（2026-09-20 spec）：解除专家登录锁定（评标期间换设备） */}
      {unpairFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">解绑打分平板</h2>
              <button type="button" onClick={() => setUnpairFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 flex items-start gap-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                <span>解除专家「{unpairFor.expertName}」的平板配对：平板<span className="font-semibold text-[var(--warning)]">即时断开</span>并回到配对页，继续打分需专家在桌面端重新出码配对。</span>
                <HelpTip text="操作将记入监督日志；已保存的评分草稿不受影响，桌面端可恢复。" className="mt-px shrink-0" />
              </p>
              <div className="flex items-center gap-2 rounded-[10px] bg-[oklch(0.975 0.012 258/0.7)] px-3 py-2 text-[11px] text-[var(--muted-foreground)]">
                <MonitorSmartphone size={13} strokeWidth={1.7} className="shrink-0 text-[var(--accent-strong)]" />
                <span>配对设备：{unpairFor.device || '未记录'}</span>
              </div>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setUnpairFor(null)} className="neu-btn-xs !h-8" disabled={unpairBusy}>取消</button>
              <button type="button" onClick={() => void handleUnpairTablet()} disabled={unpairBusy} className="neu-btn-xs is-warning !h-8">
                {unpairBusy ? '解绑中…' : '确认解绑'}
              </button>
            </div>
          </div>
        </div>
      )}
      {releaseFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">解除专家登录锁定</h2>
              <button type="button" onClick={() => setReleaseFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 flex items-start gap-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                <span>专家「{releaseFor.expertName}」更换设备需<span className="font-semibold text-[var(--warning)]">现场核对其身份证件后</span>解除锁定。</span>
                <HelpTip text="解除后原会话失效、专家可重新登录；操作将记入监督日志。" className="mt-px shrink-0" />
              </p>
              <div className="mb-4 flex items-center gap-2 rounded-[10px] bg-[oklch(0.975_0.012_258/0.7)] px-3 py-2 text-[11px] text-[var(--muted-foreground)]">
                <MonitorSmartphone size={13} strokeWidth={1.7} className="shrink-0 text-[var(--accent-strong)]" />
                {releaseFor.onlineDevice ? (
                  <span>
                    当前会话：<span className="font-semibold text-[var(--foreground)]">{releaseFor.onlineDevice.deviceClass === 'tablet' ? '平板' : releaseFor.onlineDevice.deviceClass === 'phone' ? '手机' : releaseFor.onlineDevice.deviceClass === 'unknown' ? '未记录' : '桌面'}</span>
                    {' · '}{releaseFor.onlineDevice.uaSummary}
                    {releaseFor.onlineDevice.at ? ` · ${new Date(releaseFor.onlineDevice.at).toLocaleString('zh-CN', { hour12: false })}登录` : ''}
                    ——核身时请与专家实际所在工位比对
                  </span>
                ) : (
                  <span>当前无活动会话，可能已解锁或专家已登出</span>
                )}
              </div>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">解除理由（必填）</label>
              <textarea
                value={releaseReason}
                onChange={(e) => setReleaseReason(e.target.value)}
                maxLength={200}
                rows={2}
                placeholder="如：原设备故障更换工位机……"
                className="workbench-input w-full resize-none"
              />
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setReleaseFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button
                type="button"
                onClick={() => void handleReleaseLock()}
                disabled={releaseBusy || !releaseReason.trim()}
                className="neu-btn-primary is-water !h-[36px] !text-xs"
              >
                {releaseBusy ? '解除中…' : '解除并记入日志'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 严版（2026-09-23）：配对留档照豁免（TAB-SYNC-01 配对制沿用） ── */}
      {exemptFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">豁免配对留档照</h2>
              <button type="button" onClick={() => setExemptFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 flex items-start gap-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                <span>专家「{exemptFor.expertName}」签到未留档照，配对平板后<strong className="text-[var(--foreground)]">本应强制补拍</strong>。仅在摄像头确实不可用时，请<span className="font-semibold text-[var(--warning)]">现场核实</span>后豁免。</span>
                <HelpTip text="豁免操作将记入监督日志（中等风险）并显示在监督时间线；专家平板随后解锁进入评标。" className="mt-px shrink-0" />
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">豁免理由（必填）</label>
              <textarea
                value={exemptReason}
                onChange={(e) => setExemptReason(e.target.value)}
                maxLength={200}
                rows={2}
                placeholder="如：平板无摄像头且无可更换设备……"
                className="workbench-input w-full resize-none"
              />
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setExemptFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button
                type="button"
                onClick={() => void handlePairingPhotoExempt()}
                disabled={exemptBusy || !exemptReason.trim()}
                className="neu-btn-primary is-water !h-[36px] !text-xs"
              >
                {exemptBusy ? '豁免中…' : '确认豁免'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* R5（2026-09-20 §4.4）：核验异常登记 */}
      {rejectFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">核验异常登记</h2>
              <button type="button" onClick={() => setRejectFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">异常类型</label>
              <NeuSelect value={rejectType} onChange={(e) => setRejectType(e.target.value as typeof rejectType)} className="w-full">
                <option value="人证不符">人证不符</option>
                <option value="照片异常">照片异常</option>
                <option value="到场异常">到场异常</option>
              </NeuSelect>
              <label className="mb-1.5 mt-4 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">说明（可选）</label>
              <textarea value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} maxLength={200} rows={2} placeholder="补充异常情况说明……" className="workbench-input w-full resize-none" />
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setRejectFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleRejectVerification()} disabled={rejectBusy} className="neu-btn-primary is-water !h-[36px] !text-xs">
                {rejectBusy ? '登记中…' : '登记异常'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* host 态（2026-09-20 §4.2）：主持人核验登记 */}
      {verifyFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">主持人核验登记</h2>
              <button type="button" onClick={() => setVerifyFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 flex items-start gap-1.5 text-xs leading-5 text-[var(--muted-foreground)]">
                <span>请现场核对专家「{verifyFor.expertName}」的<span className="font-semibold text-[var(--foreground)]">本人 ↔ 身份证件 ↔ 抽取名单</span>一致后登记。</span>
                <HelpTip text="登记后该专家方可签到。" className="mt-px shrink-0" />
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">证件类型（不存号码）</label>
              <NeuSelect value={verifyDocType} onChange={(e) => setVerifyDocType(e.target.value as typeof verifyDocType)} className="w-full">
                <option value="身份证">身份证</option>
                <option value="护照">护照</option>
                <option value="其他">其他</option>
              </NeuSelect>
              <label className="mb-1.5 mt-4 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">备注（可选）</label>
              <textarea value={verifyNote} onChange={(e) => setVerifyNote(e.target.value)} maxLength={200} rows={2} placeholder="现场核验情况备注……" className="workbench-input w-full resize-none" />
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setVerifyFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleVerifyIdentity()} disabled={verifyBusy} className="neu-btn-primary is-water !h-[36px] !text-xs">
                {verifyBusy ? '登记中…' : '登记核验'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* host 态（2026-09-20 §4.2）：撤销误登记 */}
      {unverifyFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">撤销核验登记</h2>
              <button type="button" onClick={() => setUnverifyFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-4 text-xs leading-5 text-[var(--muted-foreground)]">
                撤销专家「{unverifyFor.expertName}」的核验登记——撤销后其签到重新上锁，须重新核验。
                <span className="font-semibold text-[var(--warning)]">已签到的专家将拒绝撤销（防证据回退）。</span>
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">撤销原因（必填）</label>
              <textarea value={unverifyReason} onChange={(e) => setUnverifyReason(e.target.value)} maxLength={200} rows={2} placeholder="如：登记错人……" className="workbench-input w-full resize-none" />
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setUnverifyFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleUnverifyIdentity()} disabled={unverifyBusy || !unverifyReason.trim()} className="neu-btn-primary is-water !h-[36px] !text-xs">
                {unverifyBusy ? '撤销中…' : '确认撤销'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* R5 闭环修复：撤销异常登记（误报更正） */}
      {unrejectFor && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[440px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">撤销异常登记</h2>
              <button type="button" onClick={() => setUnrejectFor(null)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">撤销原因（必填）</label>
              <textarea value={unrejectReason} onChange={(e) => setUnrejectReason(e.target.value)} maxLength={200} rows={2} placeholder="如：复核为误会……" className="workbench-input w-full resize-none" />
              <p className="mt-3 text-[11px] leading-4 text-[var(--muted-foreground)]">
                撤销不删除原异常记录——仅追加一条更正日志，两条证据并载于监督时间线与签字包。
              </p>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setUnrejectFor(null)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleUnrejectVerification()} disabled={unrejectBusy || !unrejectReason.trim()} className="neu-btn-primary is-water !h-[36px] !text-xs">
                {unrejectBusy ? '撤销中…' : '确认撤销'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 延长评标时限（leader/admin，E2） */}
      {extendDialogOpen && stage === 'EVALUATING' && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[460px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">延长评标时限</h2>
              <button type="button" onClick={() => setExtendDialogOpen(false)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-3 text-xs leading-5 text-[var(--muted-foreground)]">
                当前截止：<span className="tabular-nums text-[var(--foreground)]">{project?.evaluationDeadline ? new Date(project.evaluationDeadline).toLocaleString('zh-CN') : '—'}</span>
                {project?.evaluationDeadline && new Date(project.evaluationDeadline).getTime() < Date.now() && <span className="ml-1 font-semibold text-[var(--danger)]">（已超时）</span>}
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">延长小时数<span className="ml-1.5 font-normal normal-case tracking-normal">单次最长 720 小时</span></label>
              <input
                type="number"
                min={EVAL_HOURS_MIN}
                max={EVAL_HOURS_MAX}
                step={1}
                value={extendHours}
                onChange={(e) => setExtendHours(Math.max(EVAL_HOURS_MIN, Math.min(EVAL_HOURS_MAX, Math.floor(Number(e.target.value) || EVAL_HOURS_MIN))))}
                className="workbench-input w-full font-mono"
              />
              <label className="mb-1.5 mt-4 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">延长理由</label>
              <textarea
                value={extendReason}
                onChange={(e) => setExtendReason(e.target.value)}
                rows={3}
                placeholder="请填写延长理由…"
                className="workbench-input w-full resize-none"
              />
              <p className="mt-3 flex items-center gap-1.5 text-[11px] leading-4 text-[var(--muted-foreground)]">
                审批后累加 {extendHours} 小时，并记入监督与审计日志
                <HelpTip text="在当前截止时间基础上累加；已超时则自当前时刻起算。" />
              </p>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setExtendDialogOpen(false)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleExtendEvaluation()} disabled={extendBusy || !extendReason.trim()} className="neu-btn-primary is-water !h-[36px] !text-xs disabled:opacity-40">
                <CalendarClock size={13} /> {extendBusy ? '审批中…' : '确认延长'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 重开评审确认（受控数据更正，admin/bid_host）：书面理由+范围选择，后端高风险监督日志+审计留痕 */}
      {reopenDialogOpen && stage === 'EVALUATING' && (
        <div className="bid-overlay">
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[480px]" role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-6 pb-4 pt-5">
              <h2 className="text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">重开评标报告确认（数据更正）</h2>
              <button type="button" onClick={() => setReopenDialogOpen(false)} className="neu-btn-xs" aria-label="关闭"><X size={16} /></button>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="px-6 py-5">
              <p className="mb-3 text-xs leading-5 text-[var(--muted-foreground)]">
                解锁已确认报告的专家评分：该专家可修改评分并重新确认；<span className="font-semibold text-[var(--foreground)]">全员正选重新确认后</span>方可重新生成评标结果。
                已提交评分<span className="font-semibold text-[var(--foreground)]">完整保留</span>（历史改分记录一并保留），本操作将记入高风险监督日志与审计日志。
              </p>
              <label className="mb-1.5 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">重开范围</label>
              <NeuSelect value={reopenScope} onChange={(e) => setReopenScope(e.target.value)} className="w-full">
                <option value="all">全部已确认正选（{reportsDone} 人）</option>
                {regularExperts.filter(e => e.reportConfirmed).map(e => (
                  <option key={e.id} value={e.id}>{e.expertName}</option>
                ))}
              </NeuSelect>
              {reopenDeadlineExpired && (
                <p className="mt-3 flex items-center gap-1.5 text-[11px] font-semibold leading-4 text-[var(--danger)]">
                  <AlertTriangle size={12} /> 评标已超时——重开后专家无法提交评分，请先延长评标时限
                </p>
              )}
              <label className="mb-1.5 mt-4 block text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">书面重开理由</label>
              <textarea
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                rows={3}
                placeholder="请填写数据更正理由，将记入监督日志…"
                className="workbench-input w-full resize-none"
              />
              <p className="mt-3 flex items-center gap-1.5 text-[11px] leading-4 text-[var(--muted-foreground)]">
                重开即时生效并通知受影响专家；签字包已闭环须先由系统管理员重开签字包
                <HelpTip text="签字包闭环后无法重开评标报告确认——请先重开签字包，签字登记将全部回到「待签」，然后再重开评标报告确认。" />
              </p>
            </div>
            <hr className="wb-section-rule mx-6" />
            <div className="flex justify-end gap-2 px-6 py-4">
              <button type="button" onClick={() => setReopenDialogOpen(false)} className="neu-btn-soft !h-[36px] !text-xs">取消</button>
              <button type="button" onClick={() => void handleReopenScoring()} disabled={reopenBusy || !reopenReason.trim()} className="neu-btn-primary is-water !h-[36px] !text-xs disabled:opacity-40">
                <RotateCcw size={13} /> {reopenBusy ? '重开中…' : '确认重开'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 重生成评标结果二次确认弹窗（替代 window.confirm） */}
      {regenerateConfirmOpen && (
        <div className="bid-overlay" onClick={() => setRegenerateConfirmOpen(false)}>
          <div className="bid-overlay-backdrop" />
          <div className="bid-dialog relative mx-4 w-full max-w-[min(480px,92vw)] px-6 py-5" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-black text-[color:var(--foreground)]">重新生成评标结果？</h3>
            {/* 头部/内容隔离线（2026-11-11 用户裁定）：壳自带 px-6 内边距，线不加 mx 即与内容区对齐 */}
            <div className="my-3 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
            <p className="mt-2 text-xs leading-relaxed text-[color:var(--muted-foreground)]">
              未闭环的评标签字包将随之作废（签字登记全部重置，须重新生成与登记）；已闭环签字包不可重新生成。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="neu-btn-soft !h-8 !text-xs" onClick={() => setRegenerateConfirmOpen(false)}>取消</button>
              <button type="button" className="neu-btn-primary is-water !h-8 !text-xs" onClick={() => { setRegenerateConfirmOpen(false); void handleGenerate(); }}>确认重新生成</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
