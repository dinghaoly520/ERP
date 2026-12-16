'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AbortDialog } from './bid-confirm/abort-dialog';
import { HostPickerModal } from './bid-confirm/host-picker-modal';
import { ReExtractModal } from './bid-confirm/re-extract-modal';
import {
  AlertTriangle,
  Ban,
  BellRing,
  ArrowLeftRight,
  UserRound,
  CalendarClock,
  CheckCircle2,
  Clock,
  Crown,
  FileText,
  Gavel,
  Loader2,
  RefreshCw,
  Shield,
  UserCheck,
  Users,
  Volume2,
  X,
  ScrollText,
} from 'lucide-react';
import { BID_DEADLINE_BEFORE_OPENING_MS, BID_OPENING_IMMINENT_WARNING_MS, formatDurationCn, BID_ABORT_WINDOW_BEFORE_OPENING_MS, bidDocumentLabel, ANNOUNCEMENT_TYPE_LABELS } from '@water-erp/shared';
// 间隔展示标签（formatDurationCn：<1 小时显示分钟）
const DEADLINE_GAP_LABEL = formatDurationCn(BID_DEADLINE_BEFORE_OPENING_MS);
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { fetchPmBidProjectRefs, type PmBidProjectRefItem } from '@/lib/api/project-management';
import { isPublicEnrollMethod, isOpeningPassed, filterPublicEnrollRows } from '@/lib/procurement-participation';
import {
  awardLetterDeliveryUiState,
  BID_STAGE_LABELS,
  deliverAwardLetter,
  ensureBidProject,
  getAwardLetterStatus,
  getBidProjectDetail,
  getBidWorkspace,
  getPublicityStatus,
  getSunshineAwardResult,
  nudgeSuppliers,
  notifyOpeningDecision,
  type OpeningDecisionNotifyPayload,
  pushSunshineAwardResult,
  startOpening,
  swapExpertRole,
  updateBidProjectSchedule,
  validateAwardLetterFile,
  type BidProjectDetail,
  type BidProjectRef,
  type BidWorkspace,
  type BidWorkspaceExpert,
  type AwardLetterStatus,
  type PublicityStatus,
  type SunshineAwardResultConfig,
  type SunshineAwardResultStatus,
} from '@/lib/api/bid';
import {
  SunshineAwardResultDialog,
  SunshineAwardResultStatusLine,
  SunshineAwardResultSyncRow,
} from './sunshine-award-result';
import { confirmDialog } from '@/components/catalog/confirm-dialog';
import { ApiError, userFacingMessage } from '@water-erp/client';
import { getRsvpList, downloadParticipationExport, type RsvpListItem, type RsvpListResult } from '@/lib/api/supplier';
import { uploadProjectStageAttachment } from '@/lib/api/project-management';
import { downloadExtractionExport } from '@/lib/api/expert';
import { registerArchiveTransfer, downloadRegulatoryExport } from '@/lib/api/bid';
import { fetchCurrentUser } from '@/lib/api/auth';
import { generateFieldContent } from '@/lib/api/tender-sample';
import { useBidWebSocket } from '@/hooks/use-bid-websocket';
import { ArchiveBlock } from './bid-confirm/archive-block';
import { OpeningProgressBlock } from './bid-confirm/opening-progress-block';
import { EvaluationHandoverBlock } from './bid-confirm/evaluation-handover-block';
import { NudgeUnsubmittedModal } from './bid-confirm/nudge-unsubmitted-modal';
import { OpeningDecisionModal, type OpeningDecisionMode } from './bid-confirm/opening-decision-modal';
import { SectionCard } from './section-card';
import { StatusBadge, Modal } from '@/components/workbench';
import { ArchiveTemplateCard } from './archive-template-card';
import { OpeningFieldConfigCard } from './opening-field-config-card';
import { DirectTalkReportDialog } from './direct-talk-report-dialog';
import { uploadFile } from '@/lib/api/announcement';

type Props = {
  isOpen: boolean;
  onClose: () => void;
  project: ProjectManagementItem | null;
  round?: number;
  /** 旧轮只读回看（2026-12-07，spec 2026-12-07-pmi-past-round-bid-confirm-readonly）：
   *  流标再采后历史轮次整体锁定——全区块展示（导出/下载保留），修改入口收起、
   *  不回写 PMI 基本信息、不走 ensure 懒建。后端 PAST_ROUND_READONLY 硬闸同口径兜底。 */
  viewOnly?: boolean;
  /** 同步确认参加/已投递的供应商+专家组到项目基本信息 */
  onSyncProjectInfo?: (info: { invitedSuppliers: string; expertInfo: string }) => void;
  /** 流标回调（开标完成后选择流标时触发，父面板打开流标公告制作） */
  onAbort?: () => void;
  /** AbortDialog 完成后发布流标公告入口（打开 failed_bid 向导，父级接线） */
  onPublishNotice?: () => void;
};

/* ── 日期工具 ── */
function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function BidConfirmPanel({ isOpen, onClose, project, round, viewOnly = false, onAbort, onSyncProjectInfo, onPublishNotice }: Props) {
  const [bidProject, setBidProject] = useState<BidProjectRef | null>(null);
  const [workspace, setWorkspace] = useState<BidWorkspace | null>(null);
  /** Phase 2：项目全量详情（开标进度/归档区块共用数据源；评标管理/异议裁决/澄清答疑已迁 :3007，分工 v3） */
  const [detail, setDetail] = useState<BidProjectDetail | null>(null);
  /** 供应商回执情况：supplierId → ACCEPTED / DECLINED / PENDING */
  const [rsvpMap, setRsvpMap] = useState<Map<string, string>>(new Map());
  /** 邀请回执名单（谈判采购以此为供应商名单来源，含姓名+回执状态） */
  const [rsvpItems, setRsvpItems] = useState<RsvpListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [hostPickerOpen, setHostPickerOpen] = useState(false);

  // 开标决策（按时/延时）：点击按钮先弹「决策+通知配置」弹窗，确认后执行决策并发通知
  const [decisionModal, setDecisionModal] = useState<OpeningDecisionMode | null>(null);

  /** 开标准备清单未通过（OPENING_CHECKLIST_FAILED）：弹出缺失项明细（toast 之外的长反馈） */
  const [openingChecklist, setOpeningChecklist] = useState<{ error: string; items: string[] } | null>(null);

  // 催促未投递供应商弹窗
  const [nudgeOpen, setNudgeOpen] = useState(false);

  // 开标决策通知失败后的强制重试（P1-4：通知为强制步骤，无「不通知」路径）——保留弹窗配置的渠道与文案
  const [notifyConfirmOpen, setNotifyConfirmOpen] = useState(false);
  const [pendingNotify, setPendingNotify] = useState<OpeningDecisionNotifyPayload | null>(null);
  // B2: 流标串联对话框
  const [abortDialogOpen, setAbortDialogOpen] = useState(false);
  // 流标按钮（底部决策栏）：DOWNLOAD/SUBMIT 自开标前 24h 起可点击（无下界——开标过点
  // 滞留在前段的项目恰是流标高发场景，保持可用直至阶段推进）；OPENING 阶段恒可点（2026-10-23）
  const [failBidDialogOpen, setFailBidDialogOpen] = useState(false);
  const [failBidReason, setFailBidReason] = useState('');
  const [failBidAiLoading, setFailBidAiLoading] = useState(false);
  const [failBidConfirming, setFailBidConfirming] = useState(false);

  /* ── 直接采购商谈报告（2026-11-18 第三区块）：开标后 10 分钟解锁，弹窗编写
      （公告/备案表同款分节+预览+AI 优化），生成 Word/上传「开标评标」步骤附件 */
  const [talkOpen, setTalkOpen] = useState(false);

  // 开标临近（预警横幅用）：距开标不足 BID_OPENING_IMMINENT_WARNING_MS（2026-10-16 起默认=截标↔开标间隔）。
  // 剩余时长按实际时间实时计算，30s 心跳刷新横幅倒计时（到点后显示「已到开标时间」）
  const [imminentNow, setImminentNow] = useState(Date.now());
  const openTimeMs = bidProject?.openTime ? new Date(bidProject.openTime).getTime() : null;
  const msToOpening = openTimeMs !== null ? openTimeMs - imminentNow : null;
  const isOpeningImminent = msToOpening !== null && msToOpening <= BID_OPENING_IMMINENT_WARNING_MS;
  useEffect(() => {
    if (openTimeMs === null) return;
    const t = setInterval(() => setImminentNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [openTimeMs]);
  // 流标窗口（独立规则 BID_ABORT_WINDOW_BEFORE_OPENING_MS，与截标↔开标间隔无关）：仅约束
  // DOWNLOAD/SUBMIT 的流标按钮（开标前 24h 起、无下界）；OPENING 阶段不受窗口限制（后端
  // 棘轮本就允许 OPENING→ABORTED，前端灰死只会逼用户走流标公告隐藏路径——2026-10-23）
  const isWithinAbortWindow = (() => {
    if (openTimeMs === null) return false;
    const diff = openTimeMs - Date.now();
    return diff <= BID_ABORT_WINDOW_BEFORE_OPENING_MS;
  })();
  // D1: 专家在线状态
  const [expertOnlineCount, setExpertOnlineCount] = useState(0);

  // ★ 打开流标对话框时，AI 自动分析投递/专家状态并预填流标原因
  const handleOpenFailBidDialog = useCallback(async () => {
    setFailBidDialogOpen(true);
    setFailBidReason('');
    setFailBidAiLoading(true);
    try {
      // 收集供应商投递情况
      const suppliers = workspace?.suppliers ?? [];
      const submitted = suppliers.filter(s => s.submitted);
      const notSubmitted = suppliers.filter(s => !s.submitted && !s.withdrawn);
      const withdrawn = suppliers.filter(s => s.withdrawn);
      // 收集专家回复情况（后端 BidExpert.invitationStatus：confirmed/declined/pending）
      const experts = detail?.experts ?? [];
      const expertAccepted = experts.filter(e => e.invitationStatus === 'confirmed');
      const expertDeclined = experts.filter(e => e.invitationStatus === 'declined');

      const context: Record<string, string> = {
        '项目名称': project?.title ?? '',
        '采购方式': project?.procurementMethod ?? '',
        '受邀供应商数': String(suppliers.length),
        '已投递': String(submitted.length),
        '未投递': String(notSubmitted.length),
        '已撤回': String(withdrawn.length),
        '已投递供应商': submitted.map(s => s.supplierName).join('、') || '无',
        '专家总数': String(experts.length),
        '专家已确认': String(expertAccepted.length),
        '专家已拒绝': String(expertDeclined.length),
      };

      const result = await generateFieldContent({
        fieldKey: 'failBidReason' as any,
        fieldLabel: '流标原因',
        currentValue: '',
        aiPrompt: '根据项目供应商投递情况和专家回复情况，生成流标原因说明。分析投递数量是否达到法定要求（通常需3家以上有效投标），专家是否到位等。输出一段正式的公文风格说明（50-150字），不要使用#、*等符号。',
        context,
      });
      if (result?.content) {
        setFailBidReason(result.content.replace(/�/g, '').trim());
      }
    } catch { /* AI 不可用不阻塞 */ }
    setFailBidAiLoading(false);
  }, [workspace, detail, project]);
  // 正选专家替换弹窗
  const [replaceModalOpen, setReplaceModalOpen] = useState(false);
  // 存整行（2026-12-04 修复：此前只存 {id,name,isLead}，换出卡 expertMeta 读 expertName/major/
  // title/user 全取不到——卡片整排空白），name 保留为 toast/展示别名
  const [replaceModalExpert, setReplaceModalExpert] = useState<(BidWorkspaceExpert & { name: string }) | null>(null);
  // 补抽弹窗（2026-12-03）：开标后专家无法前往——按席位就地补抽一名（配额 1 人）+ 短信通知 + 轮次记录
  const [reExtractOpen, setReExtractOpen] = useState(false);
  const [reExtractTarget, setReExtractTarget] = useState<{ userId: string; name: string; alreadyDeclined: boolean } | null>(null);
  // 专家抽取情况导出（2026-11-10 起 PDF 直出证明材料）
  const [exportBusy, setExportBusy] = useState(false);
  /** 两段确认：先选候补，再确认替换（2026-09-23：此前点选即换、误触无挽回） */
  const [replaceModalAlt, setReplaceModalAlt] = useState<BidWorkspaceExpert | null>(null);
  /** FE-1（2026-09-24 全链审计）：弹窗内联错误——面板 toast(z-20) 被 Modal(z-600) 遮罩盖住，替换失败完全静默 */
  const [replaceModalError, setReplaceModalError] = useState<string | null>(null);
  const onSyncRef = useRef(onSyncProjectInfo);
  onSyncRef.current = onSyncProjectInfo;

  const showToast = useCallback((text: string, tone: 'ok' | 'err' = 'ok') => setToast({ text, tone }), []);

  // 轻量刷新 workspace（交换角色后只刷新专家数据，不 setLoading 导致页面跳顶）
  // FE-2（2026-09-24）：返回拉取到的 workspace，供调用方（替换成功路径）接续同步 PMI
  const refreshWorkspace = useCallback(async (): Promise<BidWorkspace | null> => {
    if (!bidProject?.id) return null;
    try {
      const ws = await getBidWorkspace(bidProject.id);
      setWorkspace(ws);
      return ws;
    } catch {
      return null;
    }
  }, [bidProject?.id]);

  /** FE-2（2026-09-24）：同步确认参加/已投递供应商+专家组到项目基本信息——自 load() 原样抽出为
   *  可复用回调，替换成功后即时同步（此前仅面板打开时 load() 跑一次，PMI 专家信息落库陈旧到下次全量加载）。
   *  同步回调经参数注入（onSyncRef 仅 load 内读取）——本函数不触 ref，事件处理器可直呼 */
  const syncProjectInfo = useCallback((
    ws: BidWorkspace,
    rsvpMapLocal: Map<string, string>,
    sync?: (info: { invitedSuppliers: string; expertInfo: string }) => void,
  ) => {
    if (!sync || !project) return;
    try {
      // 供应商（公告型口径 2026-11-26 用户裁定）：公开招标/询比/竞价=拟参与供应商（开标后
      // 收窄为已投递）——与供应商投标状态视图/基本信息实时口径一致；其余方式维持
      // 「回执确认参加 + 已投递」（匹配 BiddingUnitsField 格式，每行一个换行分隔）
      const openedForSync = isOpeningPassed({ stage: ws.project.stage, openTime: ws.project.openTime });
      const confirmedSuppliers = isPublicEnrollMethod(project.procurementMethod)
        ? filterPublicEnrollRows(ws.suppliers, openedForSync).map(s => s.supplierName)
        : ws.suppliers
        .filter(s => {
          const hasRsvp = rsvpMapLocal.size > 0;
          const rsvpOk = hasRsvp ? rsvpMapLocal.get(s.supplierId ?? '') === 'ACCEPTED' : true;
          return rsvpOk && s.submitted;
        })
        .map(s => s.supplierName);
      // 专家：正选 + 候补 → 每行 姓名|公司|专业|职称|角色（匹配 ExpertInfoField pipe 格式；
      // 2026-11-26 用户裁定：第二列=所属公司（User.company 优先，回退档案工作单位）；
      // 写入闸=专家组确认完毕（无待回复正选）才同步——组建中面板打开不得把未确认名单写进基本信息；
      // 成员=需求方代表 ∪ 非婉拒全部（候补是角色非回执状态，待回复候补照常入名单）；
      // 婉拒不入名册（除名口径）；顺序=组长第一、正选在前、候补在后；
      // 角色推导与后端写端同口径（isLead→「正选·组长」——此前恒写「正选」，面板一开
      // 就把基本信息里的组长标志抹掉，2026-11-26 实录）
      const hasPendingRegular = ws.experts.some(e => e.expertRole === '正选' && !e.isPurchaserRepresentative && e.invitationStatus === 'pending');
      if (!hasPendingRegular) {
      const rankOf = (e: (typeof ws.experts)[number]) => (e.isLead ? 0 : e.expertRole === '候补' ? 2 : 1);
      const confirmedExperts = ws.experts
        .filter(e => e.expertRole !== '候补' && (e.invitationStatus === 'confirmed' || e.isPurchaserRepresentative))
        .sort((a, b) => rankOf(a) - rankOf(b))
        .map(e => `${e.expertName}|${e.user?.company || e.user?.expertProfile?.employer || ''}|${e.major || ''}|${e.user?.expertProfile?.title || ''}|${e.isLead ? '正选·组长' : '正选'}`);
      const alternateExperts = ws.experts
        .filter(e => e.expertRole === '候补' && e.invitationStatus !== 'declined')
        .map(e => `${e.expertName}|${e.user?.company || e.user?.expertProfile?.employer || ''}|${e.major || ''}|${e.user?.expertProfile?.title || ''}|候补`);
      sync({
        invitedSuppliers: confirmedSuppliers.join('\n'),
        expertInfo: [...confirmedExperts, ...alternateExperts].join('\n'),
      });
      }
    } catch { /* sync 失败不阻断 */ }
  }, [project]);

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setError(null);
    try {
      // 只读优先（2026-10-21）：ensure 端点按写口径管理（PmiOwnershipGuard 将 /bid-project 划为
      // 懒建写路径，非创建人 403 PMI_READ_ONLY）。本轮已有项目时走只读 refs 解析——leader/admin
      // 监督视角可正常查看面板；仅本轮尚无项目（懒建场景）才回退 ensure（该分支本就仅创建人可达）。
      // 旧轮 viewOnly（2026-12-07）不走 ensure——历史轮次只读，不允许懒建扰动。
      const refs = await fetchPmBidProjectRefs(project.id).catch(() => [] as PmBidProjectRefItem[]);
      const ref = refs.find((r) => r.round === (round ?? 1));
let bp: BidProjectRef | undefined = ref ? { ...ref, publishTime: null } : undefined;
      if (!bp) {
        if (viewOnly) throw new Error('该轮次尚未建立投标项目');
        bp = await ensureBidProject(project.id, round);
      }
      setBidProject(bp);
      const [ws, dt] = await Promise.all([
        getBidWorkspace(bp.id),
        getBidProjectDetail(bp.id).catch(() => null),
      ]);
      setWorkspace(ws);
      setDetail(dt);
      // 加载供应商回执情况（谈判采购：即受邀供应商名单 + 回复情况）。
      // 邀请页可能把回执行写在 PM-item id 或 BidProject id 下（取决于其当时解析到的项目），
      // 故两个 id 空间都查、按 rsvpNo 去重合并，确保名单不丢。
      let rsvpLocal = new Map<string, string>();
      try {
        const fetches: Promise<RsvpListResult>[] = [getRsvpList({ projectId: project.id })];
        if (bp.id && bp.id !== project.id) fetches.push(getRsvpList({ projectId: bp.id }).catch(() => ({ total: 0, counts: { ACCEPTED: 0, DECLINED: 0, PENDING: 0 }, items: [] } as RsvpListResult)));
        const results = await Promise.all(fetches);
        const seen = new Set<string>();
        const merged: RsvpListItem[] = [];
        for (const r of results) for (const it of r.items) if (!seen.has(it.rsvpNo)) { seen.add(it.rsvpNo); merged.push(it); }
        rsvpLocal = new Map<string, string>();
        for (const it of merged) rsvpLocal.set(it.supplierId, it.status);
        setRsvpMap(rsvpLocal);
        setRsvpItems(merged);
      } catch { /* RSVP 加载失败不阻断 */ }
      // 同步确认参加/已投递的供应商+专家组到项目基本信息（FE-2：抽为 syncProjectInfo 复用）
      // 旧轮 viewOnly（2026-12-07）不同步——历史轮次不回写 PMI 当前轮基本信息
      if (!viewOnly) syncProjectInfo(ws, rsvpLocal, onSyncRef.current);
    } catch (e) {
      setError(userFacingMessage(e, '加载失败'));
    } finally {
      setLoading(false);
    }
  }, [project, round, viewOnly, syncProjectInfo]);

  /* ── Phase 2：详情增量刷新（socket 事件驱动，防抖合并高频事件）── */
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 当前指派的开标主持人（来自 detail）；null = 未指派 */
  const assignedHost = detail?.assignedHostUser ?? null;
  /** :3007 是否已组建开标会话（= 改派锁定 R3）*/
  const openingSessionExists = !!detail?.openingSession;

  const refreshDetail = useCallback(() => {
    if (!bidProject?.id) return;
    getBidProjectDetail(bidProject.id).then(setDetail).catch(() => {});
  }, [bidProject?.id]);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => refreshDetail(), 600);
  }, [refreshDetail]);
  /* ── Phase 2：实时事件 → 阶段流转整体重载，过程事件增量刷新详情 ── */
  const { connection: wsConnection } = useBidWebSocket(isOpen ? bidProject?.id : undefined, {
    onStageChange: () => { if (isOpen) void load(); },
    onEvaluationStarted: () => { if (isOpen) void load(); },
    onDecryptStatus: scheduleRefresh,
    onOpeningConfirmed: scheduleRefresh,
    onOpeningDisputed: scheduleRefresh,
    onOpeningDisputeResolved: scheduleRefresh,
    onOpeningCompleted: () => { if (isOpen) void load(); },
    // F6：唱标录入只 emit supervision:log（无开标记录类事件），订阅它使「唱标录入」计数实时回流
    onSupervisionLog: scheduleRefresh,
    onExpertPresence: useCallback((d: any) => {
      scheduleRefresh();
      // fix-later①（2026-09-24）：签到里程碑同步轻刷 workspace——替换按钮/签到列即时反映
      // （scheduleRefresh 只刷 detail；不刷 workspace 则已签到行仍显示替换按钮，只能靠后端 409 兜底）
      // role_changed：管理侧互换/自动递补（swap/autoPromote 广播）——候选列表/角色即时反映
      if (d?.milestone === 'signed_in' || d?.milestone === 'role_changed') void refreshWorkspace();
      if (d?.onlineCount !== undefined) setExpertOnlineCount(d.onlineCount);
    }, [scheduleRefresh, refreshWorkspace]),
    onExpertPresenceAggregate: useCallback((d: any) => {
      if (d?.onlineCount !== undefined) setExpertOnlineCount(d.onlineCount);
    }, []),
    // F13：断线重连后全量补偿刷新（断线窗口内错过的事件无法补推）
    onReconnected: () => { if (bidProject?.id) void load(); },
  });

  // G1: 30s 轮询兜底——仅 WS 断开/重连中才轮询（生产降载：WS 正常时零轮询；
  // 断线窗口由轮询续命，重连成功后 onReconnected 全量补偿并停轮询）
  useEffect(() => {
    if (!isOpen || !bidProject?.id) return;
    if (wsConnection === 'connected') return;
    const timer = setInterval(() => { refreshDetail(); }, 30_000);
    return () => clearInterval(timer);
  }, [isOpen, bidProject?.id, wsConnection, refreshDetail]);

  /* eslint-disable react-hooks/set-state-in-effect -- 弹窗打开加载 / 关闭重置，符合模态惯例 */
  useEffect(() => {
    if (isOpen) void load();
  }, [isOpen, load]);

  useEffect(() => {
    if (!isOpen) {
      // F14：清理挂起的防抖刷新，避免关闭后对旧项目发一次无效请求
      if (refreshTimer.current) { clearTimeout(refreshTimer.current); refreshTimer.current = null; }
      setBidProject(null);
      setWorkspace(null);
      setDetail(null);
      setRsvpItems([]);
      setRsvpMap(new Map());
      setNudgeOpen(false);
      setError(null);
      setToast(null);
      setDecisionModal(null);
      setNotifyConfirmOpen(false);
      setPendingNotify(null);
    }
  }, [isOpen]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!toast) return;
    // 错误提示停留更长（长文案清单类错误 2.6s 转瞬即逝，演示/实操易错过）
    const t = setTimeout(() => setToast(null), toast.tone === 'err' ? 6000 : 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // FE-4：评标启动/流标即锁——替换弹窗随阶段翻转强制关闭（后端 409 兜底，前端不再留死入口）
  /* eslint-disable react-hooks/set-state-in-effect -- 阶段翻转强制关弹窗，锁定语义优先 */
  useEffect(() => {
    const st = bidProject?.stage;
    if (st !== 'EVALUATING' && st !== 'ARCHIVED' && st !== 'ABORTED') return;
    setReplaceModalOpen(false);
    setReplaceModalExpert(null);
    setReplaceModalAlt(null);
    setReplaceModalError(null);
  }, [bidProject?.stage]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const bpId = bidProject?.id;
  // 清单拦截暂存：executeDecision 只存 ref 返回 'checklist'，决策弹窗收起后（onBlocked）
  // 才 setOpeningChecklist——两次 setState 落同一事件批次，避免「决策 Modal + 清单 Modal」
  // 短暂并存破坏「同一时刻至多一个 Modal」不变式（Esc 双层同关）
  const blockedChecklistRef = useRef<{ error: string; items: string[] } | null>(null);

  /** 开标决策执行（决策弹窗注入）：延时=更新开标时间；按时=startOpening。
   *  'checklist' = 清单拦截（数据存 blockedChecklistRef，弹窗收起后经 onBlocked 呈现）；
   *  'failed' = 其余失败（错误 toast 已另行呈现）。弹窗据此收起并不发通知。 */
  const executeDecision = useCallback(async (openTimeIso: string): Promise<'ok' | 'failed' | 'checklist'> => {
    if (!bpId) return 'failed';
    try {
      if (decisionModal === 'delay') {
        const updated = await updateBidProjectSchedule(bpId, { openTime: openTimeIso });
        setBidProject(updated);
      } else {
        await startOpening(bpId);
      }
      return 'ok';
    } catch (e) {
      // instanceof 兜底鸭子判定：Turbopack HMR 下 ApiError 可能出现双类实例使 instanceof 假阴性
      const code = e instanceof ApiError ? e.code : (e as { code?: string })?.code;
      if (code === 'OPENING_CHECKLIST_FAILED') {
        // 开标准备清单未通过：弹窗列出缺失项（toast 短提示易错过，清单明细须长反馈）
        const data = (e as { data?: { items?: unknown } })?.data;
        blockedChecklistRef.current = {
          error: userFacingMessage(e, '开标准备未完成'),
          items: Array.isArray(data?.items) ? data.items.filter((x): x is string => typeof x === 'string') : [],
        };
        return 'checklist';
      }
      showToast(userFacingMessage(e, '操作失败'), 'err');
      return 'failed';
    }
  }, [bpId, decisionModal, showToast]);

  /** 决策弹窗收起后的清单拦截呈现（与 onClose 同批，见 blockedChecklistRef 注释） */
  const handleDecisionBlocked = useCallback(() => {
    const blocked = blockedChecklistRef.current;
    blockedChecklistRef.current = null;
    if (blocked) setOpeningChecklist(blocked);
  }, []);

  /** 决策通知发送（决策弹窗注入）：失败不抛错——回落强制重试壳，沿用弹窗配置的渠道与文案。 */
  const sendDecisionNotify = useCallback(async (payload: OpeningDecisionNotifyPayload) => {
    if (!bpId) return;
    try {
      const r = await notifyOpeningDecision(bpId, payload);
      const skipped = (r.supplierNotFound ?? 0) + (r.expertNotFound ?? 0);
      showToast(`已通知 ${r.suppliers} 家供应商 · ${r.experts} 位专家${skipped > 0 ? `（${skipped} 个账户未关联，已跳过）` : ''}`);
    } catch {
      setPendingNotify(payload);
      setNotifyConfirmOpen(true);
    }
  }, [bpId, showToast]);

  /** 决策+通知链路完成：收起弹窗、按决策口径提示、全量重载 */
  const handleDecisionComplete = useCallback(() => {
    const mode = decisionModal;
    setDecisionModal(null);
    if (mode === 'ontime') showToast('已确定开标，请主持人在「开标进度」区块进入开标大厅组建会话');
    void load();
  }, [decisionModal, load, showToast]);

  if (!isOpen) return null;

  const stage = bidProject?.stage;
  // 开标已开始（OPENING/EVALUATING/ARCHIVED）→ 供应商和专家均锁定，不可修改
  const isOpened = stage === 'OPENING' || stage === 'EVALUATING' || stage === 'ARCHIVED';
  // 2026-09-23 口径修订（方案 A）：评标启动后才锁死专家组——OPENING 且正选未签到仍可递补（现场签到前换人窗口）
  // 复审 F3（2026-09-24）：ABORTED（流标）同锁——后端同口径
  const isEvalStarted = stage === 'EVALUATING' || stage === 'ARCHIVED' || stage === 'ABORTED';
  // 可用候补：排除已婉拒（后端 409 ALTERNATE_DECLINED 双保险）与替换换出者
  // （2026-12-04 用户口径：换出即无法到场，不再可被替换/递补）
  const swappedOutSet = new Set(workspace?.swappedOutUserIds ?? []);
  const availableAlts = (workspace?.experts ?? []).filter(
    x => x.expertRole === '候补' && x.invitationStatus !== 'declined' && !swappedOutSet.has(x.userId!),
  );

  /* ── 操作 ── */
  async function withBusy(fn: () => Promise<void>, errMsg = '操作失败', onErr?: (e: unknown) => void) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      showToast(userFacingMessage(e, errMsg), 'err');
      onErr?.(e);
    } finally {
      setBusy(false);
    }
  }

  async function handleNudgeSuppliers() {
    if (!bpId) return;
    await withBusy(async () => {
      const r = await nudgeSuppliers(bpId, true);
      showToast(`已催促 ${r.notified ?? 0} 位未投递供应商`);
    }, '催促失败');
  }

  /** 强制重试：通知失败后唯一的收尾路径（无「不通知」选项） */
  async function handleRetryNotify() {
    if (!bpId || !pendingNotify) return;
    setBusy(true);
    try {
      const r = await notifyOpeningDecision(bpId, pendingNotify);
      setNotifyConfirmOpen(false);
      setPendingNotify(null);
      const skipped = (r.supplierNotFound ?? 0) + (r.expertNotFound ?? 0);
      showToast(`已通知 ${r.suppliers} 家供应商 · ${r.experts} 位专家${skipped > 0 ? `（${skipped} 个账户未关联，已跳过）` : ''}`);
    } catch {
      showToast('重试通知失败，请稍后再试', 'err');
    } finally {
      setBusy(false);
    }
  }

  /* ── 渲染 ── */
  const stats = workspace?.stats;
  // 投递截止 = 开标前 BID_DEADLINE_BEFORE_OPENING_MS（业务规则；与公告发布口径一致，常量见 @water-erp/shared）
  const submitDeadline = bidProject
    ? new Date(new Date(bidProject.openTime).getTime() - BID_DEADLINE_BEFORE_OPENING_MS)
    : null;

  // 谈判采购没有"公告→供应商自行投递"链路，供应商以"受邀名单 + 回执"为准；
  // 其余方式（询比/邀请招标/竞价）以公告中供应商自行投递为准。
  const isNegotiation = project?.procurementMethod === '谈判采购';
  const showRsvpColumn = project?.procurementMethod === '谈判采购' || project?.procurementMethod === '直接采购';
  // 直接采购开标确认精简（2026-11-18 用户裁定）：隐藏唱标字段配置/档案清单对标/监督时间线
  // 三块——直采无唱标字段与公告档案对标诉求，监督链走线下
  const isDirectProc = project?.procurementMethod === '直接采购';

  /* 商谈报告解锁判定（2026-11-18 用户裁定纯时间口径）：过了开标时间 10 分钟即可填写 */
  const TALK_UNLOCK_MS = 10 * 60_000;
  const talkMsSinceOpen = openTimeMs !== null ? imminentNow - openTimeMs : null;
  const talkUnlocked = talkMsSinceOpen !== null && talkMsSinceOpen >= TALK_UNLOCK_MS;
  const talkMsRemaining = talkMsSinceOpen !== null ? Math.max(0, TALK_UNLOCK_MS - talkMsSinceOpen) : null;
  // 预填 props（弹窗 buildPrefill 消费）。商谈小组=正选（含需求方代表），不含候补——
  // 候补是备席不参与商谈（2026-11-26 用户裁定）；婉拒不入名册（除名口径）。
  // 组长标注并置第一（2026-11-26 用户裁定）：「姓名（职称，组长）」，其余「姓名（职称）」
  const talkExpertMembers = (workspace?.experts ?? [])
    .filter(e => e.expertRole !== '候补' && e.invitationStatus !== 'declined')
    .sort((a, b) => (a.isLead ? 0 : 1) - (b.isLead ? 0 : 1))
    .map(e => {
      const parts = [e.user?.expertProfile?.title, e.isLead ? '组长' : null].filter(Boolean).join('，');
      return parts ? `${e.expertName}（${parts}）` : e.expertName;
    })
    .join('、');
  const talkAcceptedSupplier =
    rsvpItems.find(it => it.status === 'ACCEPTED')?.supplierName
    ?? workspace?.suppliers.find(su => su.supplierId)?.supplierName
    ?? project?.awardedSupplier
    ?? '';
  // 邀请制列口径（2026-11-18 用户裁定）：邀请制（谈判/直接采购）=「回执情况」列、无「意向」列；
  // 公告类（竞价/询比/邀请招标等）=「意向」列、无「回执情况」列——两列互斥，与参标路径一致

  // 统一行模型：谈判采购以受邀名单为骨架（合并投递数据），其余以投递供应商为骨架。
  type SupplierRow = {
    key: string;
    supplierName: string;
    tags: string[];
    rsvpStatus?: string;
    /** 采购文件下载情况（BidSupplier.downloadStatus：已下载/待下载）；受邀未入库恒待下载 */
    downloadStatus: string;
    submitted: boolean;
    withdrawn: boolean;
    submittedAt: string | null;
    bidPrice: string | null;
    intentConfirmedAt: string | null;
  };
  const wsSuppliers = workspace?.suppliers ?? [];
  const submissionBySupplier = new Map<string, (typeof wsSuppliers)[number]>();
  for (const s of wsSuppliers) {
    if (s.supplierId) submissionBySupplier.set(s.supplierId, s);
  }
  const supplierRows: SupplierRow[] = isNegotiation
    ? rsvpItems.map((it) => {
        const sub = it.supplierId ? submissionBySupplier.get(it.supplierId) : undefined;
        return {
          key: `rsvp-${it.rsvpNo}`,
          supplierName: it.supplierName,
          tags: it.tags ?? sub?.tags ?? [],
          rsvpStatus: it.status,
          downloadStatus: sub?.downloadStatus ?? '待下载',
          submitted: !!sub?.submitted,
          withdrawn: !!sub?.withdrawn,
          submittedAt: sub?.submission?.submittedAt ?? null,
          bidPrice: sub?.submission?.bidPrice ?? null,
          intentConfirmedAt: sub?.intentConfirmedAt ?? null,
        };
      })
    : wsSuppliers.map((s) => ({
        key: s.id,
        supplierName: s.supplierName,
        tags: s.tags?.length ? s.tags : (String(s.id).startsWith('intent-') ? ['自主确认'] : []),
        rsvpStatus: s.supplierId ? rsvpMap.get(s.supplierId) : undefined,
        downloadStatus: s.downloadStatus,
        submitted: s.submitted,
        withdrawn: s.withdrawn,
        submittedAt: s.submission?.submittedAt ?? null,
        bidPrice: s.submission?.bidPrice ?? null,
        intentConfirmedAt: s.intentConfirmedAt ?? null,
      }));

  // 公告型口径（2026-11-26 用户裁定）：公开招标/询比/竞价只计入「拟参与」供应商——
  // 仅下载/登记未响应的行不显示；确认开标或到开标时间后收窄为「已投递标书」，与项目
  // 基本信息·供应商参与恒一致。读侧计算（名册/意向原始行不改写，可溯），stage 优先、
  // 开标时间兜底（imminentNow 30s 心跳 → 到点自动切换）
  const publicEnroll = isPublicEnrollMethod(project?.procurementMethod);
  const participationOpened = isOpeningPassed({ stage, openTime: bidProject?.openTime ?? null, now: imminentNow });
  const displayRows = publicEnroll ? filterPublicEnrollRows(supplierRows, participationOpened) : supplierRows;

  return (
    <div className="fixed inset-0 z-[500] flex flex-col">
      <div className="absolute inset-0 wb-overlay-backdrop" onClick={onClose} />
      <div className="relative z-10 mx-5 my-5 wb-overlay-panel">
        {/* ── 标题栏（2026-11-18）：标题居左、横幅居右（关闭钮左侧，自然宽不拉伸） ── */}
        <div className="shrink-0 px-6 py-4 wb-overlay-panel-header">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-3 min-w-0 shrink-0">
              <div
                className="wb-icon-well"
                style={{ '--well-bg': 'var(--stage-evaluation-soft)', '--well-fg': 'var(--stage-evaluation)' } as React.CSSProperties}
              >
                <Gavel size={17} />
              </div>
              <div className="min-w-0">
                <div className="text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)] truncate">
                  开标确认
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)] truncate">
                  {project?.title}
                  {bidProject ? ` · ${bidProject.procurementMethod} · ${BID_STAGE_LABELS[bidProject.stage]}` : ''}
                </div>
              </div>
            </div>
            {/* 旧轮只读横幅（2026-12-07）：流标再采后的历史轮次——全区块展示、修改入口收起。
                替代开标临近预警（终态轮次该预警无意义） */}
            {viewOnly && (
              <div className="wb-tone-banner wb-tone-banner--info ml-auto max-w-[560px] shrink">
                <Shield size={16} className="shrink-0" />
                <div className="text-[11px] leading-relaxed text-[color:var(--foreground)]">
                  <strong>第 {round ?? 1} 轮 · 历史轮次只读</strong>——该轮已流标收尾，本面板仅供查阅，不可修改。
                </div>
              </div>
            )}
            {/* 开标临近预警横幅：随行展开（剩余时长实时刷新）；整句单行不换行 */}
            {!viewOnly && !isOpened && isOpeningImminent && (
              <div className="wb-tone-banner wb-tone-banner--warning ml-auto shrink">
                <AlertTriangle size={16} className="shrink-0" />
                <div className="whitespace-nowrap text-[11px] text-[color:var(--foreground)]">
                  <strong>{msToOpening !== null && msToOpening > 0 ? `距开标不足 ${formatDurationCn(msToOpening)}` : '已到开标时间'}</strong>——请确认所有步骤（采购文件、公告、供应商邀请、专家抽取）已完成且内容正确。开标确认后，所有前置信息将锁定不可修改。
                </div>
              </div>
            )}
            {/* 开标后锁定提示（viewOnly 下不重复出——顶部已有历史轮次只读横幅，审查 Minor-5） */}
            {!viewOnly && isOpened && (
              <div className="wb-tone-banner wb-tone-banner--info ml-auto max-w-[560px] shrink">
                <Shield size={16} className="shrink-0" />
                <div className="text-[11px] leading-relaxed text-[color:var(--foreground)]">
                  <strong>已开标</strong>——供应商名单、采购文件、评分标准均已锁定；专家组仅在正选签到前可替换（启动评标后不可替换）。其余仅供查看。
                </div>
              </div>
            )}
            <div className="flex items-center gap-2 shrink-0">
              <button type="button" onClick={onClose} className="neu-btn-soft !p-2" title="关闭">
                <X size={16} />
              </button>
            </div>
          </div>
        </div>

        {/* ── 主体 ── */}
        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 bg-[oklch(0.975_0.012_258/0.32)]">
          {loading ? (
            <div className="flex min-h-[320px] items-center justify-center">
              <div className="flex flex-col items-center gap-3">
                <RefreshCw size={28} className="text-[var(--accent)] animate-spin" />
                <div className="text-sm text-[var(--muted-foreground)]">加载开标就绪情况…</div>
              </div>
            </div>
          ) : error ? (
            <div className="flex min-h-[320px] items-center justify-center">
              <div className="flex flex-col items-center gap-3 text-center">
                <AlertTriangle size={28} className="text-[var(--danger)]" />
                <div className="text-sm text-[var(--foreground)]">{error}</div>
                <button type="button" onClick={() => void load()} className="neu-btn-soft">刷新</button>
              </div>
            </div>
          ) : workspace && bidProject && stats ? (
            <div className="space-y-5">
              {/* ▸ 区块2：供应商投标状态 */}
              <SectionCard
                icon={<Users size={14} />}
                title="供应商投标状态"
                accent="var(--stage-supplier)"
                accentSoft="var(--stage-supplier-soft)"
                action={
                  <div className="flex items-center gap-2">
                    {/* 导出供应商参标情况（2026-11-18）：邀请制（谈判/直接采购）含选取条件/邀请批次/多轮补选；
                        公告类含意向/获取/投递参标表——与专家抽取情况 PDF 同版式 */}
                    <button
                      type="button"
                      disabled={!bpId || exportBusy}
                      onClick={() => {
                        void (async () => {
                          try {
                            setExportBusy(true);
                            await downloadParticipationExport(bpId!, bidProject?.name);
                            showToast('供应商参标情况已导出（PDF）');
                          } catch (e) {
                            showToast(userFacingMessage(e, '导出失败'), 'err');
                          } finally {
                            setExportBusy(false);
                          }
                        })();
                      }}
                      className="neu-btn-soft !h-[32px] !text-xs"
                      title={showRsvpColumn ? '导出 PDF：选取设置条件、邀请批次与多轮补选回执明细' : '导出 PDF：供应商拟参与与投递情况'}
                    >
                      {exportBusy ? <Loader2 size={13} className="animate-spin" /> : <FileText size={13} />}
                      导出供应商参标情况
                    </button>
                    {isOpened && (
                      <span className="rounded-full bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--accent)]">已开标·锁定</span>
                    )}
                  </div>
                }
              >
                {displayRows.length === 0 ? (
                  <EmptyHint
                    text={
                      publicEnroll
                        ? (participationOpened
                            ? `开标后仅保留已投递${bidDocumentLabel(project?.procurementMethod)}的供应商——暂无已投递记录。`
                            : '暂无已确认参与的供应商。供应商在供应商门户点击「拟参与」后显示于此；仅下载采购文件不计入。')
                        : isNegotiation
                        ? '暂无受邀供应商。请先在「供应商邀请」步骤完成邀请，受邀名单与回执将在此同步。'
                        : '暂无投标的供应商。邀请招标/竞价等项目，供应商在供应商门户响应后会出现。'
                    }
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="neu-table w-full min-w-[960px]">
                      <thead>
                        <tr>
                          <th style={{ width: 140 }}>供应商</th>
                          <th style={{ width: 160 }}>业务标签</th>
                          {/* 文件下载列在前（2026-11-24 用户裁定，与公告列表投标情况弹窗/PDF 导出同序） */}
                          <th style={{ width: 90 }}>文件下载</th>
                          {!showRsvpColumn && <th style={{ width: 110 }}>拟参与</th>}
                          {showRsvpColumn && <th style={{ width: 80 }}>回执情况</th>}
                          <th style={{ width: 70 }}>投递状态</th>
                          <th style={{ width: 130 }}>投递时间</th>
                        </tr>
                      </thead>
                      <tbody>
                        {displayRows.map((r) => {
                          const tone = r.submitted ? 'success' : r.withdrawn ? 'warning' : 'muted';
                          const label = r.submitted ? '已投递' : r.withdrawn ? '已撤回' : '未投递';
                          const rsvpLabel = r.rsvpStatus === 'ACCEPTED' ? '参加' : r.rsvpStatus === 'DECLINED' ? '拒绝' : '未回执';
                          const rsvpTone = r.rsvpStatus === 'ACCEPTED' ? 'success' : r.rsvpStatus === 'DECLINED' ? 'danger' : 'muted';
                          const downloaded = r.downloadStatus === '已下载';
                          return (
                            <tr key={r.key} className="row-clickable">
                              <td className="font-medium text-[var(--foreground)]">{r.supplierName}</td>
                              <td className="text-[var(--muted-foreground)]">{r.tags.length > 0 ? r.tags.join('、') : '—'}</td>
                              <td><StatusPill tone={downloaded ? 'success' : 'muted'}>{downloaded ? '已下载' : '未下载'}</StatusPill></td>
                              {!showRsvpColumn && (
                                <td>
                                  {r.intentConfirmedAt ? (
                                    <div className="flex flex-col">
                                      <StatusPill tone="success">已确认</StatusPill>
                                      <span className="mt-0.5 text-[10px] tabular-nums text-[var(--muted-foreground)]">
                                        {formatDateTime(r.intentConfirmedAt)}
                                      </span>
                                    </div>
                                  ) : (
                                    <span className="text-[11px] text-[var(--muted-foreground)]/60">未确认</span>
                                  )}
                                </td>
                              )}
                              {showRsvpColumn && <td><StatusPill tone={rsvpTone}>{rsvpLabel}</StatusPill></td>}
                              <td><StatusPill tone={tone}>{label}</StatusPill></td>
                              <td className="tabular-nums text-[var(--muted-foreground)]">{r.submittedAt ? formatDateTime(r.submittedAt) : '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </SectionCard>

              {/* ▸ 区块3：专家确认情况 */}
              <SectionCard
                icon={<Shield size={14} />}
                title="专家确认情况"
                accent="var(--stage-expert)"
                accentSoft="var(--stage-expert-soft)"
                action={
                  <div className="flex items-center gap-2">
                  {/* 导出专家抽取情况（2026-11-10 起 PDF 直出）：抽取方式细节 + 各轮人员状态 + 正选/候补详情表 */}
                  {workspace && (
                    <button
                      onClick={() => {
                        void (async () => {
                          try {
                            setExportBusy(true);
                            await downloadExtractionExport(workspace.project.id, workspace.project.name);
                            showToast('专家抽取情况已导出（PDF）');
                          } catch (e: any) { showToast(userFacingMessage(e, '导出失败'), 'err'); }
                          finally { setExportBusy(false); }
                        })();
                      }}
                      disabled={exportBusy}
                      title="生成 PDF 证明材料：本次专家抽取方式细节 + 各轮接受/拒绝记录 + 正选/候补专家详情表" /* copy-lint-allow: 按钮有可见文字「导出专家抽取情况」，这句只是悬浮补充说明（原行在基线，本次只改术语） */
                      className="neu-btn-soft !h-[32px] !text-xs"
                    >
                      {exportBusy ? <Loader2 size={13} className="animate-spin" /> : <FileText size={13} />}
                      导出专家抽取情况
                    </button>
                  )}
                  {isOpened && (
                    <span className="rounded-full bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2.5 py-1 text-[10px] font-bold text-[var(--accent)]">
                      {isEvalStarted ? '评标已启动·锁定' : '已开标·签到前可递补'}
                    </span>
                  )}
                  </div>
                }
              >
                {workspace.experts.length === 0 ? (
                  <EmptyHint text="尚未组建专家组。请先在「专家抽取」步骤完成抽取并通知。" />
                ) : (
                  (() => {
                    // 全名册展示（2026-12-04 用户口径重申：婉拒者也留在原本轮次原位，不消失）——
                    // 在册（未婉拒）+ 已婉拒并表：婉拒正选=无法到场（红）、婉拒候补=已婉拒（灰），
                    // 无签到无操作；排序=组长/正选/候补 + 行创建序（原位不动）。
                    // 候补 invitationStatus 默认 pending（不要求 RSVP），有记录即已选定。
                    const departedRows = workspace.departedExperts ?? [];
                    const allRows = [...workspace.experts, ...departedRows];
                    // 组长第一、正选在前、候补在后（2026-11-26 用户裁定）；同组内按行创建序=原位
                    const roleRank = (e: typeof allRows[0]) => (e.isLead ? 0 : e.expertRole === '候补' ? 2 : 1);
                    const orderedExperts = [...allRows].sort((a, b) =>
                      roleRank(a) - roleRank(b) || new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
                    const hasAlts = availableAlts.length > 0;
                    if (orderedExperts.length === 0) {
                      return <EmptyHint text="尚未组建专家组。" />;
                    }
                    // 补抽角色判定（2026-12-03）：只认显式落库标记 source='RE_EXTRACT'——
                    // 时间推断不可用（主名单重抽的行创建时刻同样晚于开标时间，会全体误标）
                    const isReExtracted = (e: typeof workspace.experts[0]) =>
                      e.expertRole === '正选' && (e as any).source === 'RE_EXTRACT';
                    const resolveTitle = (e: typeof workspace.experts[0]) =>
                      e.user?.expertProfile?.title || e.title || null;
                    const resolveEmployer = (e: typeof workspace.experts[0]) =>
                      e.user?.expertProfile?.employer || null;
                    // 部门清洗（2026-11-18）：Department 主数据存量含「部门+职务」混录
                    // （办公室主任/副部长/工作人员/XX岗——专家导入自由文本建档）——显示层
                    // 剥离尾缀职务词还原部门本体；剥空（纯职务如「副总经理」）显示 —
                    const cleanDepartment = (raw?: string | null): string => {
                      if (!raw?.trim()) return '—';
                      let s = raw.trim();
                      s = s.replace(/[^（）()]*岗$/, '').trim(); // 「绩效考核管理岗」类：部门+岗位短语
                      s = s.replace(/(副部长|部长|副主任|主任|工作人员|办事员|科员|副总经理|总经理|副经理|经理|负责人|主管)$/, '').trim();
                      return s || '—';
                    };
                    return (
                      <div className="overflow-x-auto">                        <table className="neu-table w-full min-w-[600px]">
                          <thead>
                            <tr>
                              <th style={{ width: 44 }}>#</th>
                              <th>专家</th>
                              <th>专业</th>
                              <th>公司</th>
                              <th>部门</th>
                              <th>职称</th>
                              <th>角色</th>
                              <th>签到</th>
                              <th style={{ width: 110 }}>操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {orderedExperts.map((e, i) => {
                              const isAlt = e.expertRole === '候补';
                              const reExtracted = isReExtracted(e);
                              const departed = e.invitationStatus === 'declined';
                              return (
                                <tr key={e.id} className="row-clickable" style={departed ? { opacity: 0.72 } : undefined}>
                                  <td className="text-center text-[var(--muted-foreground)] tabular-nums">{i + 1}</td>
                                  <td className="font-medium text-[var(--foreground)]">
                                    {e.expertName}
                                    {e.isLead && (
                                      <span
                                        className="ml-2 inline-flex items-center gap-0.5 rounded-full bg-[color-mix(in_oklch,var(--warning)_16%,transparent)] px-1.5 py-0.5 text-[10px] font-bold text-[color-mix(in_oklch,var(--warning)_70%,black)]"
                                        title="评标组长（专家抽取步骤第 5 步选定）" /* copy-lint-allow: 徽章有可见文字「组长」，这句只是悬浮补充说明（原行在基线，本次只改术语） */
                                      >
                                        <Crown size={11} /> 组长
                                      </span>
                                    )}
                                  </td>
                                  <td className="text-[var(--muted-foreground)]">{e.major || '—'}</td>
                                  <td className="text-[var(--muted-foreground)]">{resolveEmployer(e) || '—'}</td>
                                  <td className="text-[var(--muted-foreground)]">{cleanDepartment((e as any).user?.department?.name)}</td>
                                  <td className="text-[var(--muted-foreground)]">{resolveTitle(e) || '—'}</td>
                                  <td>
                                    {e.invitationStatus === 'declined'
                                      ? <StatusBadge tone={isAlt ? 'gray' : 'red'}>已拒绝</StatusBadge>
                                      : isAlt ? <StatusBadge tone="orange">候补</StatusBadge>
                                      : reExtracted ? <StatusBadge tone="purple">补抽</StatusBadge>
                                      : <StatusBadge tone="blue">正选</StatusBadge>}
                                  </td>
                                  <td>
                                    {e.invitationStatus === 'declined' || isAlt ? <span className="text-[11px] text-[var(--muted-foreground)]">—</span> : e.signedIn ? <StatusBadge tone="green">已签到</StatusBadge> : <StatusBadge tone="gray">未签到</StatusBadge>}
                                  </td>
                                  <td className="text-center">
                                    <div className="flex justify-center gap-1">
                                      {/* 替换=与候补互换（2026-10-23 口径）；补抽=按席位就地重抽（2026-12-03）；
                                          旧轮 viewOnly（2026-12-07）不渲染（终态本已隐藏，双保险） */}
                                      {!viewOnly && !departed && !isAlt && hasAlts && !isEvalStarted && !e.signedIn && (
                                        <button onClick={() => { setReplaceModalExpert({ ...e, name: e.expertName }); setReplaceModalAlt(null); setReplaceModalError(null); setReplaceModalOpen(true); }} className="neu-btn-xs">替换</button>
                                      )}
                                      {!viewOnly && !departed && !isAlt && !isEvalStarted && !e.signedIn && (
                                        <button onClick={() => { setReExtractTarget({ userId: e.userId!, name: e.expertName, alreadyDeclined: false }); setReExtractOpen(true); }} className="neu-btn-xs is-info">补抽</button>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    );
                  })()
                )}
              </SectionCard>

              {/* 补抽弹窗（2026-12-03）：常挂载——关闭仅隐藏，同一专家再点补抽恢复会话（轮次/历轮/待回复态），
                  换目标或完成后才重置（用户口径：回到关闭时的状态而不是复原） */}
              {workspace && reExtractTarget && (
                <ReExtractModal
                  open={reExtractOpen}
                  onClose={() => setReExtractOpen(false)}
                  onReset={() => { setReExtractOpen(false); setReExtractTarget(null); }}
                  project={{
                    id: workspace.project.id,
                    name: workspace.project.name,
                    openTime: workspace.project.openTime,
                    procurementMethod: workspace.project.procurementMethod,
                  }}
                  target={reExtractTarget}
                  excludedUserIds={[
                    ...workspace.experts.map(e => e.userId!).filter(Boolean),
                    ...(workspace.departedExperts ?? []).map(e => e.userId!).filter(Boolean),
                  ]}
                  onSuccess={() => {
                    void refreshWorkspace().then(ws => { if (ws) syncProjectInfo(ws, rsvpMap, onSyncProjectInfo); });
                  }}
                />
              )}

              {/* 正选专家替换弹窗 */}
              {replaceModalOpen && replaceModalExpert && workspace && (
                <Modal
                  open
                  onClose={() => { setReplaceModalOpen(false); setReplaceModalExpert(null); setReplaceModalAlt(null); setReplaceModalError(null); }}
                  size="md"
                  icon={<ArrowLeftRight size={14} strokeWidth={1.9} />}
                  title="专家替换"
                  description="选择一名候补专家替换当前正选（角色互换：原正选转为候补）"
                >
                  {(() => {
                    // 专家资料小件（2026-11-18 重设计）：姓名 + 职称 / 专业·公司·部门 两行结构
                    const expertMeta = (e: { expertName: string; major?: string | null; title?: string | null; user?: { expertProfile?: { title?: string | null; employer?: string | null } | null; department?: { name?: string | null } | null } | null }) => ({
                      name: e.expertName,
                      major: e.major || '',
                      title: e.title || e.user?.expertProfile?.title || '',
                      employer: e.user?.expertProfile?.employer || '',
                      dept: (e as any).user?.department?.name || '',
                    });
                    return (
                  <div className="space-y-3">
                    {availableAlts.length === 0 ? (
                      <div className="flex flex-col items-center gap-3 py-10">
                        <div className="neu-icon-well flex h-12 w-12 items-center justify-center rounded-2xl">
                          <UserRound size={20} className="text-[var(--muted-foreground)]" />
                        </div>
                        <p className="text-sm text-[var(--muted-foreground)]">无可用候补专家（已拒绝或已被递补）</p>
                      </div>
                    ) : replaceModalAlt ? (
                      (() => {
                        // FE-4：确认卡持有陈旧快照防护——所选候补已被并发递补/婉拒时回落列表步
                        const currentAlt = availableAlts.find(a => a.id === replaceModalAlt.id);
                        const altView = currentAlt ?? replaceModalAlt;
                        const out = expertMeta(replaceModalExpert as any);
                        const inc = expertMeta(altView as any);
                        return (
                        <div className="space-y-3">
                          {/* 替换方向卡（2026-11-18 重设计）：换出 ⇄ 换入 双瓷片 + 中缝换向图标井 */}
                          <div className="flex items-stretch gap-2.5">
                            <div className="bc-swap-card min-w-0 flex-1 rounded-[14px] px-3.5 py-3">
                              <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">换出（正选）</div>
                              <div className="mt-1 text-sm font-bold text-[var(--foreground)]">{out.name}{replaceModalExpert.isLead ? '（组长）' : ''}</div>
                              <div className="mt-0.5 text-[11px] leading-4 text-[var(--muted-foreground)]">
                                {[out.major, out.title].filter(Boolean).join(' · ') || '—'}
                                {out.employer && <span className="block truncate">{out.employer}{out.dept ? ` · ${out.dept}` : ''}</span>}
                              </div>
                            </div>
                            <div className="flex items-center">
                              <div className="neu-icon-well flex h-8 w-8 items-center justify-center rounded-[10px]">
                                <ArrowLeftRight size={14} className="text-[var(--accent)]" />
                              </div>
                            </div>
                            <div className="bc-swap-card bc-swap-card--in min-w-0 flex-1 rounded-[14px] px-3.5 py-3">
                              <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--accent-strong)]">换入（候补）</div>
                              <div className="mt-1 text-sm font-bold text-[var(--foreground)]">{inc.name}</div>
                              <div className="mt-0.5 text-[11px] leading-4 text-[var(--muted-foreground)]">
                                {[inc.major, inc.title].filter(Boolean).join(' · ') || '—'}
                                {inc.employer && <span className="block truncate">{inc.employer}{inc.dept ? ` · ${inc.dept}` : ''}</span>}
                              </div>
                            </div>
                          </div>
                          {replaceModalExpert.isLead && (
                            <div className="flex items-start gap-1.5 rounded-[10px] px-3 py-2 text-[11px] leading-4 text-[color-mix(in_oklch,var(--warning)_75%,black)]"
                              style={{ background: 'color-mix(in oklch, var(--warning) 8%, transparent)' }}>
                              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                              该正选为评标组长，替换后组长由【{inc.name}】接任。
                            </div>
                          )}
                          {!currentAlt && (
                            <div className="flex items-start gap-1.5 rounded-[10px] px-3 py-2 text-[11px] leading-4 text-[color-mix(in_oklch,var(--warning)_75%,black)]"
                              style={{ background: 'color-mix(in oklch, var(--warning) 8%, transparent)' }}>
                              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                              所选候补状态已变化，请重新选择。
                            </div>
                          )}
                          {/* FE-1：替换失败内联错误（toast 被 Modal 遮罩盖住时的弹窗内可见反馈） */}
                          {replaceModalError && (
                            <div role="alert" className="flex items-center gap-1.5 rounded-[10px] px-3 py-2 text-xs font-semibold text-[color-mix(in_oklch,var(--danger)_88%,black)] bg-[color-mix(in_oklch,var(--danger)_10%,transparent)]">
                              <AlertTriangle size={13} className="shrink-0" />
                              {replaceModalError}
                            </div>
                          )}
                          <div className="neu-btn-group pt-1">
                            <button className="neu-btn-soft" onClick={() => { setReplaceModalAlt(null); setReplaceModalError(null); }} disabled={busy}>返回重选</button>
                            <button
                              className="neu-btn-primary is-water"
                              disabled={busy || !currentAlt}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await swapExpertRole(bidProject?.id || '', replaceModalExpert.id, replaceModalAlt.id);
                                  showToast(`已将 ${replaceModalExpert.name} 与 ${replaceModalAlt.expertName} 角色互换`);
                                  setReplaceModalOpen(false);
                                  setReplaceModalExpert(null);
                                  setReplaceModalAlt(null);
                                  setReplaceModalError(null);
                                  // FE-2：替换成功后即时同步 PMI 专家信息（此前仅 load() 同步，落库陈旧至下次全量加载）
                                  void refreshWorkspace().then(ws => { if (ws) syncProjectInfo(ws, rsvpMap, onSyncProjectInfo); });
                                } catch (err: any) {
                                  showToast(userFacingMessage(err, '替换失败'), 'err');
                                  setReplaceModalError(userFacingMessage(err, '替换失败，请刷新后重试'));
                                }
                                setBusy(false);
                              }}
                            >
                              {busy ? <Loader2 size={14} className="animate-spin" /> : <ArrowLeftRight size={14} />}
                              确认替换
                            </button>
                          </div>
                        </div>
                        );
                      })()
                    ) : (
                      <>
                        {/* 被替换正选信息（carved 内凹盒） */}
                        <div className="bc-swap-current flex items-center gap-3 rounded-[12px] px-3.5 py-2.5">
                          <UserRound size={16} className="shrink-0 text-[var(--muted-foreground)]" />
                          <div className="min-w-0 flex-1">
                            <span className="text-sm font-bold text-[var(--foreground)]">{replaceModalExpert.name}{replaceModalExpert.isLead ? '（组长）' : ''}</span>
                            <span className="ml-2 text-[11px] text-[var(--muted-foreground)]">当前正选 · 将转为候补</span>
                          </div>
                        </div>
                        {/* 候补选择列表（2026-11-18 重设计）：结构化两行行卡——无外框、内高光、hover 品牌淡染 */}
                        <div className="space-y-1.5 max-h-[300px] overflow-y-auto">
                          {availableAlts.map(alt => {
                            const meta = expertMeta(alt as any);
                            // 复审 F2（2026-09-24）：换出组长时采购人代表候补不可接任组长（后端 ALTERNATE_CANNOT_LEAD 对齐）
                            const cannotLeadSwap = !!replaceModalExpert.isLead && !!alt.isPurchaserRepresentative;
                            return (
                              <button
                                key={alt.id}
                                onClick={() => setReplaceModalAlt(alt)}
                                disabled={busy || cannotLeadSwap}
                                className={`bc-swap-alt-row flex w-full items-center gap-3 rounded-[12px] px-3.5 py-2.5 text-left transition-colors ${cannotLeadSwap ? 'cursor-not-allowed opacity-55' : 'hover:bg-[color-mix(in_oklch,var(--accent)_7%,transparent)]'}`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2">
                                    <span className="text-sm font-bold text-[var(--foreground)]">{meta.name}</span>
                                    {meta.title && <span className="text-[11px] text-[var(--muted-foreground)]">{meta.title}</span>}
                                    {cannotLeadSwap && <span className="text-[10px] font-semibold text-[color-mix(in_oklch,var(--danger)_85%,black)]">需求方代表 · 不可接任组长</span>}
                                  </div>
                                  <div className="mt-0.5 truncate text-[11px] text-[var(--muted-foreground)]">
                                    {[meta.major, meta.employer, meta.dept].filter(Boolean).join(' · ') || '—'}
                                  </div>
                                </div>
                                <StatusBadge tone="orange" className="shrink-0">候补</StatusBadge>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    )}
                  </div>
                    );
                  })()}
                </Modal>
              )}

              {/* ▸ 区块3.5（直接采购专用，2026-11-18）：商谈报告——开标后 10 分钟解锁，
                  公告编写同款弹窗（编辑区进度条 + 平铺字段行 + 纸质预览 + AI 优化 + 导出/上传） */}
              {isDirectProc && bidProject && (
                <SectionCard
                  icon={<ScrollText size={14} />}
                  title="直接采购商谈报告"
                  accent="var(--stage-evaluation)"
                  accentSoft="var(--stage-evaluation-soft)"
                  action={
                    viewOnly ? (
                      /* 旧轮只读（2026-12-07）：历史轮次不提供填写入口 */
                      <span className="rounded-full bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)]">历史轮次 · 只读</span>
                    ) : talkUnlocked ? (
                      <button type="button" onClick={() => setTalkOpen(true)} className="neu-btn-soft !h-[32px] !text-xs">
                        <ScrollText size={13} /> 填写商谈报告
                      </button>
                    ) : (
                      <span className="rounded-full bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--warning)]">
                        {talkMsRemaining !== null && talkMsRemaining > 0
                          ? `开标后 10 分钟解锁（剩 ${formatDurationCn(talkMsRemaining)}）`
                          : '开标后 10 分钟解锁'}
                      </span>
                    )
                  }
                >
                  <p className="py-2 text-xs leading-5 text-[var(--muted-foreground)]">
                    商谈结束后据实记录商谈过程与最终报价，生成《直接采购商谈报告》并上传至「开标评标」步骤附件。
                  </p>
                </SectionCard>
              )}

              {/* ▸ 区块4：评分标准与评标办法——已迁至项目管理 03「采购文件」步骤
                  （2026-09-24 方案 v2：卡片=ScoreStandardCard，宿主 project-detail-panel 步骤轨道下方） */}

              {/* ▸ A-113/A-115：唱标字段配置 + 开标记录模板库（API-only 收口 UI，2026-09-08）。
                  bidProject 优先取 detail（含 openingFieldConfig 全量列；详情拉取失败回退 ref 只读兜底）；
                  直接采购不显示（2026-11-18） */}
              {bidProject && !isDirectProc && (
                <SectionCard
                  icon={<Volume2 size={14} />}
                  title="唱标字段配置"
                  accent="var(--stage-announce)"
                  accentSoft="var(--stage-announce-soft)"
                >
                  <OpeningFieldConfigCard
                    bidProject={detail ?? bidProject}
                    onChanged={() => void load()}
                    readOnly={viewOnly}
                  />
                </SectionCard>
              )}

              {/* ▸ D1（GB/T 43711 4.1.5.1）：档案清单对标 + 线下材料人工登记；直接采购不显示（2026-11-18） */}
              {bpId && !isDirectProc && <ArchiveTemplateCard bidProjectId={bpId} readOnly={viewOnly} />}

              {/* ▸ 区块5-8（Phase 2 指挥中心）：开标进度 / 归档
                  —— :3007 开标执行数据经同一 API 回流；评标管理/异议裁决/澄清答疑已迁 :3007（分工 v3，2026-08-13） */}
              {/* D1/G2: 专家在线 + 监督时间线；直接采购不显示（2026-11-18） */}
              {bpId && !isDirectProc && (
                <SectionCard
                  icon={<Shield size={14} />}
                  title="监督时间线"
                  accent="var(--stage-evaluation)"
                  accentSoft="var(--stage-evaluation-soft)"
                  action={
                    <div className="flex items-center gap-2">
                      {expertOnlineCount > 0 && (
                        <span className="flex items-center gap-1 text-xs font-semibold text-[var(--success)]">
                          <span className="inline-block h-2 w-2 rounded-full bg-[var(--success)]" />
                          专家在线 {expertOnlineCount} 人
                        </span>
                      )}
                      {/* D2/D3（GB/T 43711 4.1.5.2/8.2）：档案移交登记 + 监管数据包导出；
                          移交登记旧轮只读不渲染（2026-12-07），监管数据包导出保留 */}
                      {bidProject?.stage === 'ARCHIVED' && (
                        <>
                          {!viewOnly && (
                            <button type="button" className="neu-btn-xs !text-[10px]" onClick={async () => {
                              const receivedByName = prompt('档案移交接收方（档案管理部门/接收人）：');
                              if (!receivedByName) return;
                              try {
                                await registerArchiveTransfer(bpId, { receivedByName, confirm: true });
                                showToast('档案移交已登记（含清单快照与签收留痕）');
                                void load();
                              } catch (e: any) { showToast(userFacingMessage(e, '移交失败'), 'err'); }
                            }}>档案移交</button>
                          )}
                          <button type="button" className="neu-btn-xs !text-[10px]" onClick={async () => {
                            try {
                              const data = await downloadRegulatoryExport(bpId);
                              const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                              const url = URL.createObjectURL(blob);
                              const a = document.createElement('a');
                              a.href = url; a.download = `supervision-${bpId}.json`; a.click();
                              URL.revokeObjectURL(url);
                            } catch (e: any) { showToast(userFacingMessage(e, '导出失败'), 'err'); }
                          }}>监管数据包</button>
                        </>
                      )}
                    </div>
                  }
                >
                  {/* G2: 监督日志表（全量滚动 + 风险高亮） */}
                  {detail?.supervisionLogs && detail.supervisionLogs.length > 0 && (() => {
                    const logs = detail.supervisionLogs.slice().reverse();
                    const highRiskCount = logs.filter((l: any) => l.riskFlag === '高风险').length;
                    return (
                      <div>
                        <div className="mb-1 flex items-center gap-2 text-[10px] text-[var(--muted-foreground)]">
                          <span>{logs.length} 条记录</span>
                          {highRiskCount > 0 && <span className="font-semibold text-[var(--danger)]">{highRiskCount} 条高风险</span>}
                        </div>
                        <div className="max-h-48 overflow-y-auto rounded-lg">
                          <table className="neu-table !text-xs [&_td]:!text-left [&_td]:!py-1 [&_th]:!text-left [&_th]:!py-1">
                            <thead>
                              <tr>
                                <th className="w-14">时间</th>
                                <th className="w-14">角色</th>
                                <th>动作</th>
                                <th className="w-10">风险</th>
                              </tr>
                            </thead>
                            <tbody>
                              {logs.map((log: any, i: number) => (
                                <tr key={i} className={log.riskFlag === '高风险' ? 'bg-[color-mix(in_oklch,var(--danger)_6%,transparent)]' : ''}>
                                  <td className="tabular-nums text-[var(--muted-foreground)]">
                                    {new Date(log.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                                  </td>
                                  <td className="font-semibold">{log.role}</td>
                                  <td className="text-[var(--muted-foreground)]">{log.action}<br/><span className="text-[var(--foreground)]">{log.result}</span></td>
                                  <td>
                                    {log.riskFlag === '高风险' ? <span className="font-bold text-[var(--danger)]">高</span> : log.riskFlag === '中风险' ? <span className="text-[var(--warning)]">中</span> : <span className="text-[var(--muted-foreground)]">—</span>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })()}
                  {!detail?.supervisionLogs?.length && (
                    <p className="text-xs text-[var(--muted-foreground)]">暂无监督记录</p>
                  )}
                </SectionCard>
              )}
              {bpId && detail && (
                <>
                  <OpeningProgressBlock
                    detail={detail}
                    onAbort={viewOnly ? undefined : () => setAbortDialogOpen(true)}
                  />
                  <EvaluationHandoverBlock bidProjectId={bpId} detail={detail} />
                  <ArchiveBlock bidProjectId={bpId} detail={detail} onChanged={refreshDetail} readOnly={viewOnly} />
                  {/* A1: 公示期状态指示（归档后显示） */}
                  {detail?.stage === 'ARCHIVED' && <PublicityBanner bidProjectId={bpId} detail={detail} readOnly={viewOnly} pmProject={project ? { id: project.id, currentRound: project.currentRound ?? 1 } : null} />}
                  {/* B2: 流标串联——abort + 归档一步完成；公告经 onPublishNotice 完成后发布 */}
                  <AbortDialog
                    bidProjectId={bpId}
                    projectName={project?.title ?? ''}
                    projectCode={project?.projectCode ?? ''}
                    isOpen={abortDialogOpen}
                    onClose={() => setAbortDialogOpen(false)}
                    onChanged={() => { setAbortDialogOpen(false); refreshDetail(); }}
                    onPublishNotice={onPublishNotice}
                  />
                </>
              )}
            </div>
          ) : null}
        </div>

        {/* ▸ 区块9：开标决策（底部栏）── 仅在数据就绪且未归档时显示；旧轮只读不渲染（2026-12-07） */}
        {!viewOnly && workspace && bidProject && !loading && stage && stage !== 'ARCHIVED' && (
          <div className="shrink-0 px-6 py-3.5 wb-overlay-panel-footer">
            <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
                  <Clock size={14} />
                  <span>计划开标时间：<span className="font-semibold tabular-nums text-[var(--foreground)]">{formatDateTime(bidProject.openTime)}</span></span>
                  <span className="text-[var(--muted-foreground)]">·</span>
                  <span>{BID_STAGE_LABELS[stage]}</span>
                </div>
                <div className="ml-auto flex items-center gap-2">
                  {(stage === 'DOWNLOAD' || stage === 'SUBMIT') && (
                    <>
                      <button
                        type="button"
                        onClick={() => setHostPickerOpen(true)}
                        disabled={busy || openingSessionExists}
                        className="neu-btn-soft !h-[36px]"
                        title={
                          openingSessionExists
                            ? '已锁定（开标会话已组建）'
                            : assignedHost
                              ? `主持人：${assignedHost.displayName}`
                              : '未指派'
                        }
                      >
                        <UserCheck size={14} /> 开标主持人
                        <span className={assignedHost ? '' : 'text-[var(--warning)]'}>
                          ▾ {assignedHost ? assignedHost.displayName : '未指派'}
                        </span>
                      </button>
                      <button type="button" onClick={() => setDecisionModal('delay')} disabled={busy} className="neu-btn-soft !h-[36px]">
                        <CalendarClock size={14} /> 延时开标
                      </button>
                      <button
                        type="button"
                        onClick={() => setDecisionModal('ontime')}
                        disabled={busy || !assignedHost}
                        className="neu-btn-primary is-water !h-[36px]"
                        title={!assignedHost ? '请先指派开标主持人' : undefined}
                      >
                        <CheckCircle2 size={14} /> 按时开标
                      </button>
                    </>
                  )}
                  {stage === 'OPENING' && (
                    <div className="flex items-center gap-2 rounded-full bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-3 py-1.5 text-xs font-semibold text-[var(--success)]">
                      <CheckCircle2 size={14} /> 已确定开标 · 开标执行中
                    </div>
                  )}
                  {stage === 'EVALUATING' && (
                    <div className="flex items-center gap-2 rounded-full bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-3 py-1.5 text-xs font-semibold text-[var(--success)]">
                      <CheckCircle2 size={14} /> 评标进行中
                    </div>
                  )}
                  {/* 流标按钮：开标前 24h 起可点，过了开标时间也能点；已进入开标阶段（OPENING）不限时间。
                      评标中（EVALUATING）流标归 :3007
                      异议裁决（分工 v3：有效供应商不足→现场裁决流标），:3005 不再提供入口 */}
                  {onAbort && (stage === 'DOWNLOAD' || stage === 'SUBMIT' || stage === 'OPENING') && (
                    <button
                      type="button"
                      onClick={() => void handleOpenFailBidDialog()}
                      disabled={stage === 'OPENING' ? busy : (!isWithinAbortWindow || busy)}
                      className="neu-btn-soft is-danger !h-[36px]"
                      title={stage !== 'OPENING' && !isWithinAbortWindow ? `开标时间前 ${formatDurationCn(BID_ABORT_WINDOW_BEFORE_OPENING_MS)} 内可操作流标` : '确认流标并发布流标公告'}
                    >
                      <Ban size={14} /> 流标
                    </button>
                  )}
                </div>
              </div>
          </div>
        )}

        {/* ── 直接采购商谈报告编写弹窗（2026-11-18） ── */}
        {talkOpen && project && bidProject && (
          <DirectTalkReportDialog
            isOpen
            onClose={() => setTalkOpen(false)}
            project={project}
            bidProjectId={bidProject.id}
            openTimeIso={bidProject.openTime}
            round={bidProject.round}
            acceptedSupplier={talkAcceptedSupplier}
            expertMembers={talkExpertMembers}
            onUploaded={() => { void load(); }}
          />
        )}

        {/* ── 开标主持人选择 Modal ── */}
        {hostPickerOpen && bidProject && (
          <HostPickerModal
            projectId={bidProject.id}
            currentHostId={assignedHost?.id ?? null}
            currentHostName={assignedHost?.displayName ?? null}
            onClose={() => setHostPickerOpen(false)}
            onChanged={() => {
              setHostPickerOpen(false);
              refreshDetail();
            }}
          />
        )}

        {/* ── toast ── */}
        {toast && (
          <div className="pointer-events-none absolute bottom-4 left-1/2 z-20 -translate-x-1/2">
            <div
              className={`pointer-events-auto flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold tender-toast ${toast.tone === 'ok' ? 'tender-toast--ok' : 'tender-toast--err'}`}
            >
              {toast.tone === 'ok' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
              {toast.text}
            </div>
          </div>
        )}

        {/* ── 开标决策通知失败后的强制重试壳 ── 强制步骤，不 Modal 化
             （Modal 头自带 X 关闭钮 = 新增关闭途径，语义变更）→ 壳类化；
             重试沿用决策弹窗配置的渠道与文案（pendingNotify） */}
        {notifyConfirmOpen && (
          <div className="absolute inset-0 z-30 flex items-center justify-center px-6">
            <div className="absolute inset-0 wb-overlay-backdrop" />
            <div className="wb-modal-shell relative flex w-full max-w-[440px] flex-col overflow-hidden">
              {/* A 版紧凑确认（2026-11-16 全系统推广）——单动作正向重试，保持 is-water */}
              <div className="flex shrink-0 items-start gap-3 px-6 pb-4 pt-6">
                <span className="neu-icon-well mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-[var(--accent)]">
                  <BellRing size={14} />
                </span>
                <h2 className="text-lg font-bold tracking-[-0.02em] text-[var(--foreground)]">通知供应商与专家</h2>
              </div>
              <div className="mx-6 h-px shrink-0 bg-[oklch(0.6_0.04_258_/_0.16)]" />
              <div className="px-6 pt-4 pb-2">
                <p className="text-sm leading-relaxed text-[var(--foreground)]">
                  {pendingNotify?.decision === 'DELAY' ? (
                    <>开标时间已更新为<span className="mx-1 font-semibold tabular-nums text-[var(--foreground)]">{formatDateTime(pendingNotify.openTime)}</span>，</>
                  ) : '已确定开标，'}
                  但通知发送失败。通知为强制步骤——请重试通知全部投标人与评标专家（沿用弹窗内配置的渠道与文案）。
                </p>
              </div>
              <div className="shrink-0 px-6 pb-4 pt-2">
                <hr className="wb-section-rule mb-3" />
                <div className="flex justify-end gap-3">
                  <button type="button" onClick={() => void handleRetryNotify()} disabled={busy} className="neu-btn-primary is-water !h-[38px]">
                    <BellRing size={14} /> 重试通知
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 催促未投递供应商弹窗（逐家 AI 文案 + 3 渠道 + 一次性额度，人工/定时共用） */}
      <NudgeUnsubmittedModal
        isOpen={nudgeOpen}
        onClose={() => setNudgeOpen(false)}
        project={project}
        bidProjectId={bpId ?? ''}
        onChanged={() => void load()}
      />

      {/* 开标决策弹窗（按时/延时）：决策执行 + 供应商（门户站内/主联系人短信）与专家（档案电话短信）通知配置 */}
      {decisionModal && bidProject && (
        <OpeningDecisionModal
          isOpen
          mode={decisionModal}
          bidProject={bidProject}
          suppliers={workspace?.suppliers ?? []}
          experts={workspace?.experts ?? []}
          busy={busy}
          executeDecision={executeDecision}
          sendNotify={sendDecisionNotify}
          onComplete={handleDecisionComplete}
          onBlocked={handleDecisionBlocked}
          onClose={() => setDecisionModal(null)}
        />
      )}

      {/* 开标准备清单未通过弹窗（OPENING_CHECKLIST_FAILED）：toast 短提示之外的长反馈，
          逐项列出缺失项（法定硬性条件），提示流标或补齐后重试 */}
      <Modal
        open={!!openingChecklist}
        onClose={() => setOpeningChecklist(null)}
        size="sm"
        className="!max-w-[520px]"
        title="开标准备清单未通过"
        description="「按时开标」已被系统拦截，以下法定/规则前置条件尚未满足："
      >
        {openingChecklist && (
          <div className="space-y-3">
            <div className="rounded-xl border border-[var(--warning)]/40 bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] p-3 text-sm text-[var(--foreground)]">
              {openingChecklist.error}
            </div>
            {openingChecklist.items.length > 0 && (
              <ul className="space-y-1.5">
                {openingChecklist.items.map((item, i) => (
                  <li key={i} className="flex items-start gap-2 rounded-lg bg-[var(--muted)]/60 px-3 py-2 text-xs text-[var(--foreground)]">
                    <AlertTriangle size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="pt-1 text-xs text-[var(--muted-foreground)]">
              有效投标家数不足为法定硬性条件，不可强制开标——可等待供应商投递后重试，或流标后重新组织。
            </div>
          </div>
        )}
        <div className="neu-btn-group mt-4 justify-end">
          <button type="button" onClick={() => setOpeningChecklist(null)} className="neu-btn-primary is-water !h-[36px]">知道了</button>
        </div>
      </Modal>

      {/* ★ 流标确认对话框（底部"流标"按钮触发）——Modal 化，busy 防护保留
         （原版：背景点击/X 按钮以 failBidConfirming 设防，此处经 closeOnBackdrop/closeOnEsc
          与 onClose 守卫复刻；确认流标在关闭自身后才触发 onAbort） */}
      <Modal
        open={failBidDialogOpen}
        onClose={() => { if (!failBidConfirming) setFailBidDialogOpen(false); }}
        size="sm"
        className="!max-w-[480px]"
        closeOnBackdrop={!failBidConfirming}
        closeOnEsc={!failBidConfirming}
        footer={
          <div className="neu-btn-group">
            <button type="button" onClick={() => setFailBidDialogOpen(false)} disabled={failBidConfirming} className="neu-btn-soft">取消</button>
            <button
              type="button"
              onClick={() => {
                setFailBidConfirming(true);
                setFailBidDialogOpen(false);
                onAbort?.();
              }}
              disabled={failBidAiLoading || !failBidReason.trim()}
              className="neu-btn-soft is-danger"
            >
              <Ban size={14} /> 确认流标
            </button>
          </div>
        }
      >
        <div className="flex items-center gap-2.5">
          <div
            className="wb-icon-well wb-icon-well--md"
            style={{ '--well-bg': 'color-mix(in oklch, var(--danger) 14%, transparent)', '--well-fg': 'var(--danger)' } as React.CSSProperties}
          >
            <Ban size={17} />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">确认流标</div>
            <div className="text-[11px] text-[color:var(--muted-foreground)]">{project?.title}</div>
          </div>
        </div>

        {/* 投递/专家状态摘要 */}
        {workspace && (
          <div className="wb-note px-3.5 py-2.5 text-[11px]">
            <div className="flex items-center gap-4 text-[color:var(--muted-foreground)]">
              <span>供应商 <strong className="text-[color:var(--foreground)]">{workspace.suppliers.length}</strong> 家</span>
              <span>已确认参与 <strong className="text-[color:var(--accent)]">{workspace.stats.intentConfirmed}</strong></span>
              <span>已投递 <strong className="text-[color:var(--success)]">{workspace.suppliers.filter(s => s.submitted).length}</strong></span>
              <span>未投递 <strong className="text-[color:var(--warning)]">{workspace.suppliers.filter(s => !s.submitted && !s.withdrawn).length}</strong></span>
              <span>已撤回 <strong className="text-[color:var(--danger)]">{workspace.suppliers.filter(s => s.withdrawn).length}</strong></span>
            </div>
          </div>
        )}

        {/* 流标原因 */}
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[color:var(--muted-foreground)]">流标原因</span>
            {failBidAiLoading && (
              <span className="flex items-center gap-1 text-[10px] text-[color:var(--accent)]">
                <Loader2 size={10} className="animate-spin" /> 分析中…
              </span>
            )}
          </div>
          <textarea
            value={failBidReason}
            onChange={e => setFailBidReason(e.target.value)}
            placeholder="请填写流标原因…"
            rows={4}
            className="neu-input text-sm"
          />
        </div>

        <div className="wb-tone-banner wb-tone-banner--danger text-[11px] leading-relaxed">
          确认后将打开流标公告制作与发布流程。项目将被标记为流标状态。
        </div>
      </Modal>
    </div>
  );
}

/* ── 内部小组件 ── */

function StatusPill({ tone, children }: { tone: 'success' | 'warning' | 'danger' | 'muted'; children: React.ReactNode }) {
  const color =
    tone === 'success' ? 'var(--success)' :
    tone === 'warning' ? 'var(--warning)' :
    tone === 'danger' ? 'var(--danger)' : 'var(--muted-foreground)';
  return (
    <span className="wb-status-pill" style={{ '--tone': color } as React.CSSProperties}>
      <span className="wb-status-pill-dot" />
      {children}
    </span>
  );
}

function EmptyHint({ text }: { text: string }) {
  return (
    <div className="flex items-center justify-center gap-2 rounded-[14px] bg-[oklch(0.975_0.012_258/0.4)] px-4 py-6 text-xs text-[var(--muted-foreground)]">
      <AlertTriangle size={13} className="shrink-0 opacity-60" />
      <span>{text}</span>
    </div>
  );
}

/** 公示载体公告类型 → 中文名（publicity-status.announcement.type 展示用；系统实际只有中标公告一轨，2026-10-19） */
const PUBLICITY_CARRIER_LABEL: Record<string, string> = {
  WIN_BID_NOTICE: ANNOUNCEMENT_TYPE_LABELS.WIN_BID_NOTICE,
};

/** A1+A3: 公示期状态指示 + 中标通知书推送——归档后显示公示倒计时 / 期满可发通知书 */
function PublicityBanner({ bidProjectId, detail, readOnly = false, pmProject }: { bidProjectId: string; detail: BidProjectDetail | null; readOnly?: boolean; pmProject?: { id: string; currentRound: number } | null }) {
  // 回传失败提示（banner 无外层 showToast——自建轻量 toast）
  const [attachToast, setAttachToast] = useState<string | null>(null);
  const [status, setStatus] = useState<PublicityStatus | null>(null);
  const [letters, setLetters] = useState<AwardLetterStatus[]>([]);
  const [delivering, setDelivering] = useState(false);
  const [letterUpPct, setLetterUpPct] = useState(0); // 通知书上传字节进度（2026-11-06）
  const [letterFile, setLetterFile] = useState<File | null>(null);
  const [deliverError, setDeliverError] = useState<string | null>(null);
  // 阳光采购中标结果（SCM0005，2026-12-07）：发出前勾选随发，发出后可补推/重推——与公告发布向导
  // 「同步发布至阳光采购平台」同款（默认不勾）；标段/中标人等预填数据与最近一次推送留痕由状态接口返回
  const [sunshineStatus, setSunshineStatus] = useState<SunshineAwardResultStatus | null>(null);
  const [sunshineOn, setSunshineOn] = useState(false);
  const [sunshineConfig, setSunshineConfig] = useState<SunshineAwardResultConfig | null>(null);
  const [sunshineDialogMode, setSunshineDialogMode] = useState<'save' | 'push' | null>(null);
  const [sunshineBusy, setSunshineBusy] = useState(false);
  const [sunshineError, setSunshineError] = useState<string | null>(null);
  // 弹窗「发布人」预填当前登录人（取不到则留空可手填）
  const [operatorName, setOperatorName] = useState('');
  // 多家中标（2026-12-08）：逐家发出的文件与忙碌态（单家走既有 letterFile/handleDeliver 路径，零变化）
  const [multiLetterFiles, setMultiLetterFiles] = useState<Record<string, File | null>>({});
  const [multiBusyId, setMultiBusyId] = useState<string | null>(null);
  const [multiErrors, setMultiErrors] = useState<Record<string, string | null>>({});

  const refresh = useCallback(() => {
    getPublicityStatus(bidProjectId).then(setStatus).catch(() => {});
    getAwardLetterStatus(bidProjectId).then(setLetters).catch(() => {});
    getSunshineAwardResult(bidProjectId).then(setSunshineStatus).catch(() => {});
  }, [bidProjectId]);

  useEffect(() => {
    fetchCurrentUser()
      .then((u) => setOperatorName(u.displayName || u.username))
      .catch(() => { /* 会话异常不阻塞：发布人留空可手填 */ });
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const handleDeliver = async () => {
    // 单家路径（多家走 deliverOne 逐家）：定标事实 winner（回退旧 rank1 推导兼容）
    const winner = (detail?.evaluationResults ?? []).find(r => r.winner)
      ?? (detail?.evaluationResults ?? []).find(r => r.rank === 1 && r.recommended);
    if (!winner) return;
    const validationError = validateAwardLetterFile(letterFile);
    if (validationError || !letterFile) {
      setDeliverError(validationError);
      return;
    }
    // 阳光采购平台：勾选同步但未完成配置 → 拦截并拉起配置弹窗（与公告发布向导同口径）
    if (sunshineOn && !sunshineConfig) {
      setDeliverError('请先完成阳光采购平台中标结果配置，或取消勾选「同步中标结果至阳光采购平台」');
      setSunshineDialogMode('save');
      return;
    }
    setDelivering(true);
    setDeliverError(null);
    try {
      const asset = await uploadFile(letterFile, 'contract_document', {
        onProgress: (l, t) => setLetterUpPct(t > 0 ? Math.round((l / t) * 100) : 0),
      });
      await deliverAwardLetter(bidProjectId, {
        winnerName: winner.supplierName,
        winnerSupplierId: winner.supplierId,
        letterAssetId: asset.id,
        // 结构化内容随发（供应商门户成交通知卡展示中标单位/金额；bidPrice 为元）
        content: {
          winnerName: winner.supplierName,
          ...(winner.bidPrice != null ? { winnerPrice: `¥${Number(winner.bidPrice).toLocaleString('zh-CN')}` } : {}),
        },
        ...(sunshineOn && sunshineConfig ? { sunshineResult: sunshineConfig } : {}),
      });
      await attachToAwardStage(letterFile!, winner.supplierName);
      setLetterFile(null);
      refresh();
    } catch (error) {
      setDeliverError(userFacingMessage(error, '中标通知书发出失败，请重试'));
    }
    finally { setDelivering(false); }
  };

  /** 弹窗保存：save 模式只存配置（随通知书发出）；push 模式（通知书已发出）保存并立即推送 */
  const handleSunshineSave = async (cfg: SunshineAwardResultConfig) => {
    if (sunshineDialogMode !== 'push') {
      setSunshineConfig(cfg);
      setSunshineOn(true);
      setSunshineDialogMode(null);
      return;
    }
    setSunshineBusy(true);
    setSunshineError(null);
    try {
      await pushSunshineAwardResult(bidProjectId, cfg);
      setSunshineConfig(cfg);
      setSunshineDialogMode(null);
      refresh();
    } catch (error) {
      setSunshineError(userFacingMessage(error, '中标结果推送失败，请重试'));
    } finally {
      setSunshineBusy(false);
    }
  };

  if (!status) return null;

  // M12: 中标价格展示 + 多家中标（2026-12-08）：定标事实 winner 集合（回退旧 rank1 推导兼容）
  const winnerRows = (() => {
    const rows = (detail?.evaluationResults ?? []).filter(r => r.winner).sort((a, b) => a.rank - b.rank);
    if (rows.length > 0) return rows;
    const legacy = (detail?.evaluationResults ?? []).find(r => r.rank === 1 && r.recommended);
    return legacy ? [legacy] : [];
  })();
  const winner = winnerRows[0];
  /** 发出后回传「定标」步骤（2026-12-10 用户裁定：发布中标通知书即上传到该步骤）——
   *  与通知书制作弹窗（NotificationLetterDialog 3.5）同口径；非阻塞：失败仅提示 */
  const attachToAwardStage = async (file: File, supplierName: string) => {
    if (!pmProject) return;
    try {
      await uploadProjectStageAttachment(pmProject.id, 'AWARD_DECISION', file, pmProject.currentRound);
    } catch (e) {
      setAttachToast(`通知书（${supplierName}）已发出，但回传「定标」阶段附件失败：${userFacingMessage(e, '请手动补传')}`);
      setTimeout(() => setAttachToast(null), 6000);
    }
  };

  const deliverOne = async (w: { supplierId: string; supplierName: string; bidPrice?: string | null }, file: File | null) => {
    const validationError = validateAwardLetterFile(file);
    if (validationError || !file) {
      setMultiErrors((prev) => ({ ...prev, [w.supplierId]: validationError }));
      return;
    }
    if (sunshineOn && !sunshineConfig) {
      setMultiErrors((prev) => ({ ...prev, [w.supplierId]: '请先完成阳光采购平台中标结果配置，或取消勾选「同步中标结果至阳光采购平台」' }));
      setSunshineDialogMode('save');
      return;
    }
    setMultiBusyId(w.supplierId);
    setMultiErrors((prev) => ({ ...prev, [w.supplierId]: null }));
    try {
      const asset = await uploadFile(file, 'contract_document');
      await deliverAwardLetter(bidProjectId, {
        winnerName: w.supplierName,
        winnerSupplierId: w.supplierId,
        letterAssetId: asset.id,
        content: {
          winnerName: w.supplierName,
          ...(w.bidPrice != null ? { winnerPrice: `¥${Number(w.bidPrice).toLocaleString('zh-CN')}` } : {}),
        },
        ...(sunshineOn && sunshineConfig ? { sunshineResult: sunshineConfig } : {}),
      });
      await attachToAwardStage(file, w.supplierName);
      setMultiLetterFiles((prev) => ({ ...prev, [w.supplierId]: null }));
      refresh();
    } catch (error) {
      setMultiErrors((prev) => ({ ...prev, [w.supplierId]: userFacingMessage(error, '中标通知书发出失败，请重试') }));
    } finally {
      setMultiBusyId(null);
    }
  };
  const deliveryUiState = awardLetterDeliveryUiState(letters[0]);

  return (
    <div className="space-y-2">
      {attachToast && (
        <div className="wb-alert wb-alert--danger flex items-start gap-2 !p-3" role="alert">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          <span className="text-xs leading-5">{attachToast}</span>
        </div>
      )}
      {!status.hasPublicity ? (
        <div className="wb-alert wb-alert--info flex items-center gap-2 !p-3">
          <Clock size={14} strokeWidth={1.5} className="shrink-0" />
          <span className="text-xs">尚未发布中标公告</span>
          {winner?.bidPrice && (
            <span className="ml-2 text-xs font-mono tabular-nums text-[var(--muted-foreground)]">
              中标金额：¥{Number(winner.bidPrice).toLocaleString('zh-CN')}
            </span>
          )}
        </div>
      ) : status.canIssueAward ? (
        <div className="wb-alert wb-alert--success !p-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={14} strokeWidth={1.5} className="shrink-0" />
            <span className="text-xs font-semibold">公示期已满，可发出中标通知书</span>
            {status.announcement && (
              <span className="text-xs text-[var(--muted-foreground)]">
                公示载体：{PUBLICITY_CARRIER_LABEL[status.announcement.type] ?? status.announcement.type}《{status.announcement.title}》
              </span>
            )}
          </div>
          {/* 旧轮只读（2026-12-07）：通知书发出/重发与阳光采购推送入口收起，签收留痕照常展示。
              多家中标（2026-12-08）：定标 winner 集合逐家一份——各家独立文件与发出按钮 */}
          {winnerRows.length >= 2 && !readOnly && deliveryUiState !== 'locked' && (
            <div className="mt-3 space-y-2 rounded-lg bg-[var(--surface)] p-3">
              <div className="text-xs font-semibold text-[var(--foreground)]">
                多家并列中标（{winnerRows.length} 家）——每家一份中标通知书，逐家上传发出
              </div>
              {winnerRows.map((w) => {
                const deliveredRow = letters.find((l) => l.supplierName === w.supplierName);
                const busy = multiBusyId === w.supplierId;
                const file = multiLetterFiles[w.supplierId] ?? null;
                const err = multiErrors[w.supplierId] ?? null;
                return (
                  <div key={w.supplierId} className="rounded-lg border border-[color-mix(in_oklch,var(--foreground)_8%,transparent)] p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--foreground)]">{w.supplierName}</span>
                      {deliveredRow?.signedAt
                        ? <span className="text-[11px] font-semibold text-[var(--success)]">已签收（锁定）</span>
                        : deliveredRow?.deliveredAt
                          ? <span className="text-[11px] text-[var(--muted-foreground)]">已送达，可更换文件重发（签收前）</span>
                          : <span className="text-[11px] text-[var(--muted-foreground)]">未发出</span>}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <input
                        type="file"
                        accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                        disabled={busy}
                        onChange={(event) => {
                          const f = event.target.files?.[0] ?? null;
                          setMultiLetterFiles((prev) => ({ ...prev, [w.supplierId]: f }));
                          setMultiErrors((prev) => ({ ...prev, [w.supplierId]: validateAwardLetterFile(f) }));
                        }}
                        className="min-w-0 flex-1 text-xs file:mr-2 file:rounded-md file:border-0 file:bg-[var(--muted)] file:px-3 file:py-2 file:text-xs file:font-semibold"
                      />
                      <button type="button" onClick={() => void deliverOne(w, file)} disabled={busy || !file || Boolean(validateAwardLetterFile(file))} className="neu-btn-primary is-water !min-h-9 !px-3 !text-xs">
                        {busy ? '发出中…' : deliveredRow?.deliveredAt && !deliveredRow.signedAt ? '更换文件并重发' : '上传并发出'}
                      </button>
                    </div>
                    {err && <p role="alert" className="mt-1 text-[11px] font-medium text-[var(--danger)]">{err}</p>}
                  </div>
                );
              })}
              <SunshineAwardResultSyncRow
                id={`award-letter-multi-${bidProjectId}`}
                sunshineOn={sunshineOn}
                configured={Boolean(sunshineConfig)}
                disabled={multiBusyId != null}
                onToggle={async (on) => {
                  if (!on) { setSunshineOn(false); return; }
                  const ok = await confirmDialog({
                    title: '同步中标结果至阳光采购平台',
                    message: '本项目中标结果是否属于按规定须报送天府阳光采购平台的范围？确认后发出中标通知书时将同步推送（多家中标一条推全部中标人），请核对无误再确认。',
                  });
                  if (!ok) return;
                  setSunshineOn(true);
                  setSunshineDialogMode('save');
                }}
                onOpenConfig={() => setSunshineDialogMode('save')}
              />
            </div>
          )}
          {!readOnly && winnerRows.length === 1 && deliveryUiState !== 'locked' && (
            <div className="mt-3 rounded-lg bg-[var(--surface)] p-3">
              <label htmlFor={`award-letter-${bidProjectId}`} className="mb-1.5 block text-xs font-semibold text-[var(--foreground)]">
                {deliveryUiState === 'reissue' ? '更换中标通知书文件' : '中标通知书文件'} <span className="font-normal text-[var(--danger)]">*</span>
              </label>
              {deliveryUiState === 'reissue' && (
                <p className="mb-2 text-[11px] text-[var(--muted-foreground)]">
                  当前通知书尚未签收，可更换文件并重发；重发后供应商需重新查看文件。
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id={`award-letter-${bidProjectId}`}
                  type="file"
                  accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                  disabled={delivering}
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    setLetterFile(file);
                    setDeliverError(validateAwardLetterFile(file));
                  }}
                  aria-describedby={`award-letter-help-${bidProjectId}`}
                  className="min-w-0 flex-1 text-xs file:mr-2 file:rounded-md file:border-0 file:bg-[var(--muted)] file:px-3 file:py-2 file:text-xs file:font-semibold"
                />
                <button type="button" onClick={handleDeliver} disabled={delivering || !letterFile || Boolean(validateAwardLetterFile(letterFile))} className="neu-btn-primary is-water !min-h-9 !px-3 !text-xs">
                  {delivering
                    ? (deliveryUiState === 'reissue' ? `更换并重发中${letterUpPct > 0 ? ` ${letterUpPct}%` : '…'}` : `上传并发出中${letterUpPct > 0 ? ` ${letterUpPct}%` : '…'}`)
                    : (deliveryUiState === 'reissue' ? '更换文件并重发' : '上传并发出')}
                </button>
              </div>
              <p id={`award-letter-help-${bidProjectId}`} className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">
                支持 PDF、DOC、DOCX，最大 100 MB；供应商将在门户内查看、下载并签收该文件。
              </p>
              {deliverError && <p role="alert" className="mt-1.5 text-xs font-medium text-[var(--danger)]">{deliverError}</p>}
              <SunshineAwardResultSyncRow
                id={`award-letter-${bidProjectId}`}
                sunshineOn={sunshineOn}
                configured={Boolean(sunshineConfig)}
                disabled={delivering}
                onToggle={async (on) => {
                  if (!on) { setSunshineOn(false); return; }
                  // 启用先经确认（与公告发布向导同口径，2026-12-07 用户裁定）：是否属须报送范围由经办判断，
                  // 确认后发出中标通知书时即推送外部平台；取消则保持未勾选
                  const ok = await confirmDialog({
                    title: '同步中标结果至阳光采购平台',
                    message: '本项目中标结果是否属于按规定须报送天府阳光采购平台的范围？确认后发出中标通知书时将同步推送，请核对无误再确认。',
                  });
                  if (!ok) return;
                  setSunshineOn(true);
                  setSunshineDialogMode('save');
                }}
                onOpenConfig={() => setSunshineDialogMode('save')}
              />
            </div>
          )}
        </div>
      ) : (
        <div className="wb-alert wb-alert--warning flex items-center gap-2 !p-3">
          <Clock size={14} strokeWidth={1.5} className="shrink-0" />
          <span className="text-xs font-semibold">公示期未满，剩余约 {status.publicityEnd ? Math.ceil((new Date(status.publicityEnd).getTime() - Date.now()) / 86400000) : 0} 天，暂不可发出中标通知书</span>
          {status.announcement && (
            <span className="text-xs text-[var(--muted-foreground)]">
              公示载体：{PUBLICITY_CARRIER_LABEL[status.announcement.type] ?? status.announcement.type}《{status.announcement.title}》
            </span>
          )}
        </div>
      )}

      {/* A3: 签收状态展示 */}
      {letters.length > 0 && (
        <div className="rounded-[12px] border border-[color-mix(in_oklch,var(--foreground)_10%,transparent)] px-3 py-2">
          <div className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--muted-foreground)]">中标通知书签收</div>
          {letters.map(l => (
            <div key={l.id} className="border-t border-[color-mix(in_oklch,var(--foreground)_8%,transparent)] py-2 first:border-t-0">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium text-[var(--foreground)]">{l.supplierName}</span>
                {l.signedAt ? (
                  <span className="font-semibold text-[var(--success)]">✓ 已签收，通知书已锁定，不可更换或重发</span>
                ) : l.receivedAt ? (
                  <span className="font-semibold text-[var(--warning)]">已收阅，待签收</span>
                ) : l.deliveredAt ? (
                  <span className="text-[var(--muted-foreground)]">已送达，待收阅</span>
                ) : (
                  <span className="text-[var(--muted-foreground)]">未推送</span>
                )}
              </div>
              <div className="mt-2 grid gap-1 text-[11px] text-[var(--muted-foreground)] sm:grid-cols-3">
                <span><b className="text-[var(--foreground)]">送达</b> {l.deliveredAt ? new Date(l.deliveredAt).toLocaleString('zh-CN') : '—'}</span>
                <span><b className="text-[var(--foreground)]">收阅</b> {l.receivedAt ? new Date(l.receivedAt).toLocaleString('zh-CN') : '—'}</span>
                <span><b className="text-[var(--foreground)]">签收</b> {l.signedAt ? new Date(l.signedAt).toLocaleString('zh-CN') : '—'}</span>
              </div>
              {l.letterAsset && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-[var(--muted)]/45 px-2.5 py-2 text-[11px]">
                  <a
                    href={`/api/upload/files/${encodeURIComponent(l.letterAsset.id)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-semibold text-[var(--accent)] hover:underline"
                  >
                    <FileText size={12} aria-hidden="true" />{l.letterAsset.originalName}
                  </a>
                  <span>{(l.letterAsset.size / 1024).toFixed(l.letterAsset.size >= 1024 * 1024 ? 0 : 1)} KB</span>
                  {l.letterAsset.sha256 && <span className="font-mono" title={l.letterAsset.sha256}>SHA-256 {l.letterAsset.sha256.slice(0, 12)}…</span>}
                  <span>上传 {new Date(l.letterAsset.createdAt).toLocaleString('zh-CN')}</span>
                </div>
              )}
              {l.signedAt && (
                <div className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">
                  回执编号 <span className="font-mono font-semibold text-[var(--foreground)]">{l.receiptNo}</span>
                  {' · '}签收人 {l.signedByName || l.signedBy || '—'}
                </div>
              )}
            </div>
          ))}
          <SunshineAwardResultStatusLine
            record={sunshineStatus?.record ?? null}
            busy={sunshineBusy}
            onPush={readOnly ? undefined : () => { setSunshineError(null); setSunshineDialogMode('push'); }}
          />
        </div>
      )}

      {sunshineDialogMode && (
        <SunshineAwardResultDialog
          open
          mode={sunshineDialogMode}
          busy={sunshineBusy}
          error={sunshineError}
          status={sunshineStatus}
          operatorName={operatorName}
          initialConfig={sunshineConfig ?? sunshineStatus?.record?.config ?? null}
          onClose={() => { if (!sunshineBusy) { setSunshineDialogMode(null); setSunshineError(null); } }}
          onSave={handleSunshineSave}
        />
      )}
    </div>
  );
}
