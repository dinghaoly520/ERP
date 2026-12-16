"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import dayjs from "dayjs";
import { TriangleAlert, Check, X, Upload, Plus, Trash2, FolderPlus, CircleCheck,
  ArrowLeft, CircleX, Info, KeyRound,
} from "lucide-react";
import { api } from "@/lib/api";
import { bidApi } from "@/lib/api/bid";
import { supplierApi } from "@/lib/api/supplier";
import { submissionStatusLabel, showSaveDraft, withdrawnBidHint } from "@/lib/bid-submission-status";
import { BID_DOC_ACCEPT, BOND_DOC_ACCEPT, validateBidUploadFile } from "@/lib/bid-file-validation";
import { preflightFailTitle } from "@/lib/submit-preflight-copy";
import { ignoreStepKeys } from "@/lib/ignore-step-keys";
import {
  buildSealedCustomFields,
  getDynamicOpeningFields,
  normalizeFormCustomFields,
  validateDynamicField,
} from "@/lib/submit-custom-fields";
import { DynamicOpeningFieldsForm } from "@/components/dynamic-opening-fields";
import {
  judgeSubmitReadiness, submitBlockFor, cannotSubmitTitle, SUBMIT_BLOCK_COPY,
  type SccaSubmitContext, type SubmitBlock,
} from "@/lib/submit-readiness";
import { useAutoSave, useDismissRecoveryWhenDataChanges } from "@/hooks/use-auto-save";
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import { SpPageHero } from "@/components/sp-page-hero";
import { SubmittedBidSummary, intentGateBlocks, isSealedSubmission } from "@/components/submitted-bid-summary";
import type { SubmittedBidRecord } from "@/components/submitted-bid-summary";
import { ProjectNotFound, PROJECT_LIST_HREF } from "@/components/project-not-found";
import { SpButton, SpInput, SpDialog, SpProgress, LoadingBlock } from "@/components/ui";
import { serverNowMs, syncServerClock, formatBidPrice, bidDocumentLabel, tenderDocumentLabel, isLegalTenderMethod } from '@water-erp/shared';
import * as scca from "@/utils/scca-ukey";
import { NO_CERT_MESSAGE, ukeyErrorText } from "@/utils/ukey-error-message";
import { encryptAndUploadV3, nextRevisionContext } from "@/utils/dual-v3-client";
import { withCryptoOverlay } from "@/utils/crypto-overlay";
import { getDefaultCryptoEngine } from "@/utils/crypto-engine";
import type { V3Fields, V3Role } from "@water-erp/ukey";
import "@/styles/pages/bids.css";
import "@/styles/pages/shared.css"; // 跨页面共用的卡片与骨架屏样式。

/** 读投递记录接口的返回在本页用到的字段（接口原样返回整行，带更新时间） */
type LoadedSubmission = SubmittedBidRecord & { updatedAt: string };

/** ③ 加密/上传段遮罩取消文案（cancel 置旗 + terminate 引擎后 catch 兜底展示） */
const CRYPTO_CANCEL_MSG = "已取消加密，文件未提交";

/** el-alert 的原生等价（EP 四色调 + show-icon） */
function BAlert({ type, title, children, className }: {
  type: "info" | "warning" | "success" | "error";
  title?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;
  return (
    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>
      <span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>
      <div className="b-alert-body">
        {title !== undefined && <span className="b-alert-title">{title}</span>}
        {children}
      </div>
    </div>
  );
}

/** 招标文件上传拖放区（el-upload → 隐藏 file input + neu-drop-zone 触发器） */
function UploadZone({ accept, disabled, onFile, label }: {
  accept: string;
  disabled?: boolean;
  onFile: (file: File) => void | Promise<void>;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <div
        className={disabled ? "neu-drop-zone pointer-events-none opacity-50" : "neu-drop-zone"}
        onClick={() => !disabled && ref.current?.click()}
      >
        <Upload size={14} strokeWidth={1.75} />
        <span>{label}</span>
      </div>
      <input
        ref={ref}
        type="file"
        accept={accept}
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onFile(f);
        }}
      />
    </>
  );
}

/** 拆分分类「添加文件」按钮（el-upload 触发器形态为按钮） */
function AddFileButton({ accept, disabled, onFile }: {
  accept: string;
  disabled?: boolean;
  onFile: (file: File) => void | Promise<void>;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="neu-btn-xs" disabled={disabled} onClick={() => !disabled && ref.current?.click()}>
        <Plus size={12} strokeWidth={2} />添加文件
      </button>
      <input
        ref={ref}
        type="file"
        accept={accept}
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onFile(f);
        }}
      />
    </>
  );
}

// ── dual-v3（SCCA）：文件本地暂存（选择不上传——加密与暂存上传在提交时由信封管线统一完成） ──

type SplitKey = "tech" | "biz" | "other";
const SPLIT_KEYS: SplitKey[] = ["tech", "biz", "other"];

interface SplitCat { label: string; description: string; file: File | null }
const EMPTY_SPLIT_CATS: Record<SplitKey, SplitCat> = {
  tech: { label: "技术方案", description: "技术方案、实施方案、质量控制等", file: null },
  biz: { label: "商务文件", description: "报价明细、资质证明、业绩案例等", file: null },
  other: { label: "其他材料", description: "补充说明、认证证书、授权函等", file: null },
};

interface BidForm {
  bidPrice: string;
  deliveryPeriod: string;
  qualityCommitment: string;
  customFields: Record<string, string>;
}
const EMPTY_FORM: BidForm = { bidPrice: "", deliveryPeriod: "", qualityCommitment: "", customFields: {} };

const DRAFT_PREFIX = "supplier_draft:";

/** 读取本地草稿的存储时间戳（与 useAutoSave 的落盘格式一致；挂载期同步可读） */
function readDraftTs(key: string): number | null {
  try {
    const raw = localStorage.getItem(DRAFT_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.ts === "number" ? parsed.ts : null;
  } catch {
    return null;
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// X-P2-04（2026-09-29）：本地「≥10000 视为元」启发式裸 ÷10000 已删——表单口径为万元
// （placeholder「如：1260」），≥1 亿元（≥10000 万元）报价会被折成「1.20 万元」差一万倍，
// 违反「万元↔元桥接只准经 shared format-bid.ts」铁律。改用 shared formatBidPrice(unitHint='万元')。

function BidSubmitInner() {
  const router = useRouter();
  const params = useParams();
  const projectId = params.id as string;
  const sp = useSearchParams();
  // 保留来源上下文（from=list 表示从可投标项目进入），返回时正确还原
  const fromList = sp.get("from") === "list";

  // 单文件上限与 API 统一 500MB（2026-11-05 用户裁定；双信封同步加密实际建议 ≤100MB，见 spec 备忘）
  const maxUploadSizeMB = Number(process.env.NEXT_PUBLIC_MAX_UPLOAD_SIZE_MB) || 500;
  const maxUploadSize = maxUploadSizeMB * 1024 * 1024;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [project, setProject] = useState<any>(null);
  const [profile, setProfile] = useState<any>(null);
  const [nowMs, setNowMs] = useState(() => serverNowMs());

  // 提交模式：full=完整标书，split=拆分文件
  const [submissionMode, setSubmissionMode] = useState<"full" | "split">("full");

  const [form, setForm] = useState<BidForm>(EMPTY_FORM);
  const updateForm = (patch: Partial<BidForm>) => setForm((prev) => ({ ...prev, ...patch }));
  const updateCustomField = (key: string, value: string) =>
    setForm((prev) => ({ ...prev, customFields: { ...prev.customFields, [key]: value } }));

  // dual-v3：文件本地暂存（选择不上传——提交时统一双层加密，明文文件不落任何存储）
  const [fullBidFile, setFullBidFile] = useState<File | null>(null);
  const [splitCats, setSplitCats] = useState<Record<SplitKey, SplitCat>>({
    tech: { ...EMPTY_SPLIT_CATS.tech },
    biz: { ...EMPTY_SPLIT_CATS.biz },
    other: { ...EMPTY_SPLIT_CATS.other },
  });
  const [coverLetterFile, setCoverLetterFile] = useState<File | null>(null);
  const [bondFile, setBondFile] = useState<File | null>(null);

  // U盾 PIN（提交时用；绝不缓存/落盘）
  const [pin, setPin] = useState("");

  // 已有投递记录（已递交禁改；revision 作 CAS 基线）
  const [existingSubmission, setExistingSubmission] = useState<any>(null);

  // 投递要用的证书环境：就绪时是四样东西（身份、绑定、指纹、平台加密证书），否则是一条「为什么不能投、接下来做什么」的提示
  const [sccaCtx, setSccaCtx] = useState<SccaSubmitContext | null>(null);
  const [sccaReason, setSccaReason] = useState<SubmitBlock | null>(null);

  // 提交阶段进度（旧版「选择即上传」进度条在 dual-v3 下的等价物——加密上传统一发生在提交时）
  const [submitNote, setSubmitNote] = useState("");
  const [submitProgress, setSubmitProgress] = useState<number | null>(null);

  const [autoSaveReady, setAutoSaveReady] = useState(false);
  const [showRecovery, setShowRecovery] = useState(false);
  const [recoveryTs, setRecoveryTs] = useState<number | null>(null);
  const [submitDialogVisible, setSubmitDialogVisible] = useState(false);
  const [checkingConfigFresh, setCheckingConfigFresh] = useState(false);
  // 两步提交流（2026-11-05 手测回修）：第一步提交前检查（无 PIN）→ 第二步 U盾 PIN 验证弹窗
  const [pinDialogVisible, setPinDialogVisible] = useState(false);
  const [deleteDialogVisible, setDeleteDialogVisible] = useState(false);

  // 文字字段本地草稿（dual-v3 文件不落草稿——刷新即丢，离开守卫兜底）
  const draftKey = `bidsubmit:${projectId}:${profile?.userId || ''}`;
  // 恢复提示还开着（用户还没选「恢复草稿」或「丢弃」）时先不自动保存：不然用户直接开始填，旧草稿 0.8 秒后就被新内容盖掉。
  // 表单内容一变（用户直接开始填）就把提示收起——等于替用户选了不恢复，之后照常自动保存
  const draft = useAutoSave(draftKey, form, { enabled: autoSaveReady, paused: showRecovery });
  useDismissRecoveryWhenDataChanges(showRecovery, form, () => setShowRecovery(false));
  // SUP-P1-04（2026-09-29）：draftKey 首渲染时 profile 尚为 null（userId 段为空）——
  // 挂载 effect 闭包若直读 draftKey / draft 实例，会与 useAutoSave 内部（key 变化后
  // 重跑）写入的带 userId 键永不相交，恢复横幅成不可达死 UI。经 ref 取最新键与最新实例。
  const draftKeyRef = useRef(draftKey); draftKeyRef.current = draftKey;
  const draftApiRef = useRef(draft); draftApiRef.current = draft;

  // 离开守卫：文字草稿脏 + 任何已暂存文件（v3 无文件草稿——离开即丢失，须确认）
  const dirty = !!(draft.dirty || pin
    || fullBidFile || splitCats.tech.file || splitCats.biz.file || splitCats.other.file
    || coverLetterFile || bondFile);
  // 2026-11-06 起守卫改样式化弹窗确认，须渲染返回的弹窗节点；release 用在提交成功后的那一跳
  const { leaveGuardDialog, release: releaseLeaveGuard } = useLeaveGuard(dirty, "当前有未提交的投标内容，离开后会丢失。确定离开吗？");

  function backToDetail() {
    router.push(fromList ? `/bids/${projectId}?from=list` : `/bids/${projectId}`);
  }

  function acceptRecovery() {
    const d = draft.restoreDraft() as Partial<BidForm> | null;
    if (d) {
      setForm((prev) => ({
        ...prev,
        ...d,
        customFields: normalizeFormCustomFields(d.customFields),
      }));
    }
    setShowRecovery(false);
  }
  // 「丢弃」只丢读到的那份旧草稿：表单、用户这次已经填的内容（含已自动保存的）都不动。
  // 不能用 clearDraft——那是给「随后清空表单」准备的，会吞掉紧接着的一次变化，还会删掉刚存进去的草稿
  function discardRecovery() {
    draft.discardDraft();
    setShowRecovery(false);
  }

  // ── 本地暂存（选择文件即暂存，不上传；按扩展名 + 文件头魔数拒收压缩包与非支持格式） ──
  async function handleFullBidStage(file: File) {
    const err = await validateBidUploadFile("bid", file, maxUploadSize, maxUploadSizeMB);
    if (err) { toast.error(err); return; }
    setFullBidFile(file);
  }
  async function handleSplitStage(cat: SplitKey, file: File) {
    const err = await validateBidUploadFile("bid", file, maxUploadSize, maxUploadSizeMB);
    if (err) { toast.error(err); return; }
    setSplitCats((prev) => ({ ...prev, [cat]: { ...prev[cat], file } }));
  }
  async function handleCoverLetterStage(file: File) {
    const err = await validateBidUploadFile("bid", file, maxUploadSize, maxUploadSizeMB);
    if (err) { toast.error(err); return; }
    setCoverLetterFile(file);
  }
  async function handleBondStage(file: File) {
    const err = await validateBidUploadFile("bond", file, maxUploadSize, maxUploadSizeMB);
    if (err) { toast.error(err); return; }
    setBondFile(file);
  }

  /** 投递要用的证书环境：有没有绑定 CA 证书、证书有没有过期、能不能取到供应商身份和平台加密证书（判定见 lib/submit-readiness）。
   *  三样并行读；平台加密证书那一次读取静默——取不到时原因由页面自己的提示说，不另外弹接口原话。
   *  证书过没过期按服务器时间判（本机时钟不可信，与截止时间同一口径） */
  async function loadSccaContext() {
    setSccaCtx(null);
    setSccaReason(null);
    try {
      const [caps, status, adminCert] = await Promise.all([
        supplierApi.caCapabilities(),
        // 身份这一次读取单独接住（2026-12-03 用户裁定「提交页在身份读取失败时说的统一」）：读取失败也交给判定按「取不到身份」说
        // ——「供应商身份信息加载失败，请刷新重试」，与开标大厅同一种故障同一句话。不接住会落进下面的 catch，说的是兜底那句。
        // 能力接口那一次不接：读不到它等于不知道绑没绑，照旧落进兜底分支
        supplierApi.getStatus().catch((e: unknown) => e),
        supplierApi.getAdminCert({ silent: true }).catch((e: unknown) => e),
      ]);
      const readiness = judgeSubmitReadiness({ caps, status, adminCert, nowMs: serverNowMs() });
      setSccaCtx(readiness.kind === "ready" ? readiness.ctx : null);
      setSccaReason(submitBlockFor(readiness));
    } catch {
      setSccaCtx(null);
      setSccaReason(SUBMIT_BLOCK_COPY["load-failed"]);
    }
  }

  /** 读到项目之后的全部加载步骤——初始加载与「刷新」共用这一段。
   *  此前「刷新」另写了一份，漏了两道闸：第一次读取失败后点它，已开标或没确认意向的项目照样进得来；
   *  也没有本地草稿恢复提示。
   *  顺序：阶段闸 → 读投递记录 → 意向闸 →「无法读取」提示 →（未提交）本地草稿恢复提示 → U 盾环境。
   *  中途已提示并弹回详情页（或页面已取消）时直接返回，调用方到此为止。 */
  const loadSubmissionWithGates = async (
    p: Awaited<ReturnType<typeof bidApi.getProject>>,
    isStale: () => boolean,
  ): Promise<void> => {
    if (p && !["DOWNLOAD", "SUBMIT"].includes(p.stage)) {
      toast.warning("该项目当前不在投标阶段");
      router.push(`/bids/${projectId}`); // 草稿保存后的跳转保留原逻辑
      return;
    }

    let subLocal: LoadedSubmission | null = null;
    let submissionReadFailed = false;
    try {
      const sub: LoadedSubmission = await supplierApi.getBidSubmission(projectId);
      if (isStale()) return;
      if (sub) {
        subLocal = sub;
        setExistingSubmission(sub);
        // 文本字段回填（dual-v3 文件不落草稿——文件需重新选择）。
        // 已提交的双信封行不回填：这时本页是只读摘要，用不到表单文字。不回填就没有内容变化，
        // 也就不会被自动保存存成本地草稿（不依赖下面「刷新」停用自动保存这一层）
        if (!isSealedSubmission(sub)) {
          setForm({
            bidPrice: sub.bidPrice || "",
            deliveryPeriod: sub.deliveryPeriod || "",
            qualityCommitment: sub.qualityCommitment || "",
            customFields: normalizeFormCustomFields(sub.customFields),
          });
        }
      }
    } catch {
      // 先记下、过了意向闸再提示：没确认意向的人接着就被弹回详情页，这里当场弹一条「无法读取」，
      // 会和接口报错、意向提示叠成三条
      submissionReadFailed = true;
    }
    // 拟参与意向闸（2026-11-12）：未确认先回详情页确认（省得白输 PIN；后端投递闸 INTENT_REQUIRED 兜底）。
    // 先读投递记录再判（禅道 #136）：已提交者进本页只是看已递交的标书，不拦——与详情页同一判定。
    // 读不到投递记录时照拦（后端到提交那一步才校验意向，放进来的话输完 PIN、传完文件才被拒）
    if (intentGateBlocks(p, subLocal)) {
      toast.warning(`请先确认参与，再投递${bidDocumentLabel(p?.procurementMethod)}`);
      router.push(`/bids/${projectId}`);
      return;
    }
    // 草稿/已提交记录读取失败须提示，否则用户以为没填过、重填后被 ALREADY_SUBMITTED 拦截。
    if (submissionReadFailed) {
      toast.warning("无法读取已保存的草稿/已提交记录；若您已提交过，请勿重复提交");
    }
    // 未提交的才继续：已提交者进本页只是看已递交的标书（双信封轨是只读摘要，早期轨存量行是禁用表单）——
    // 不弹本地草稿恢复，也不查 U 盾环境（免得在已提交的页面上出现「请先绑定证书」这类与当前状态无关的提示）
    if (subLocal?.status !== "submitted") {
      const ts = readDraftTs(draftKeyRef.current);
      if (draftApiRef.current.restoreDraft() && ts && (!subLocal || ts > new Date(subLocal.updatedAt).getTime())) {
        setRecoveryTs(ts);
        setShowRecovery(true);
      }
      await loadSccaContext();
    }
  };

  // 初始加载：项目 + 供应商档案，其余步骤在共用段里。自动保存读完了才启用——回填的表单文字是读来的内容，
  // 启用时记作基线，不会被存成本地草稿
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [p, prof] = await Promise.all([bidApi.getProject(projectId), supplierApi.getProfile()]);
        if (cancelled) return;
        setProject(p);
        setProfile(prof);
        // 读不到项目、接口没报错（项目编号不存在）：出空态，后面的读取与各道闸都不用走
        if (!p) return;
        await loadSubmissionWithGates(p, () => cancelled);
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) {
          setLoading(false);
          setAutoSaveReady(true);
          draft.markClean();
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    void syncServerClock().then(() => setNowMs(serverNowMs()));
    const timer = window.setInterval(() => setNowMs(serverNowMs()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  // 「刷新」的失效标记：加载途中离开本页（或又点了一次）后，迟到的结果不再提示、不再跳转
  const retrySeq = useRef(0);
  useEffect(() => () => { retrySeq.current += 1; }, []);

  /** 第一次读取失败后的「刷新」：走与初始加载同一段（阶段闸、意向闸、本地草稿恢复提示都在，见共用段）。
   *  加载期间自动保存先停用、结束后恢复——此时自动保存早已启用，不停用的话回填的表单文字会被当成
   *  新改动存成本地草稿（初始加载是读完了才启用，没有这个问题）；恢复时以回填后的内容为基线 */
  async function retryLoad() {
    const seq = ++retrySeq.current;
    const stale = () => retrySeq.current !== seq;
    setError(false);
    setLoading(true);
    setAutoSaveReady(false);
    try {
      const [p, prof] = await Promise.all([bidApi.getProject(projectId), supplierApi.getProfile()]);
      if (stale()) return;
      setProject(p);
      setProfile(prof);
      if (!p) return;
      await loadSubmissionWithGates(p, stale);
    } catch {
      if (!stale()) setError(true);
    } finally {
      if (!stale()) {
        setLoading(false);
        setAutoSaveReady(true);
      }
    }
  }

  const isApproved = profile?.status === "APPROVED";
  const bidDocName = bidDocumentLabel(project?.procurementMethod);
  const isTender = isLegalTenderMethod(project?.procurementMethod);
  const bidFileLabel = isTender ? "标书文件" : "响应文件";
  const tenderDocName = tenderDocumentLabel(project?.procurementMethod);
  const canSubmit = !!project && isApproved
    && ["DOWNLOAD", "SUBMIT"].includes(project.stage)
    && new Date(project.deadline).getTime() > nowMs;
  const formDisabled = !canSubmit || existingSubmission?.status === "submitted" || submitting;
  // 已提交：不再渲染（空的、禁用的）表单，改为只读摘要（禅道 #136）
  const isSubmitted = existingSubmission?.status === "submitted";
  // 摘要只给双信封轨的投递；旧轨存量行的报价等就存在投递行上，照旧用表单回显
  const sealedSubmitted = isSealedSubmission(existingSubmission);
  const dynamicOpeningFields = getDynamicOpeningFields(project?.openingFieldConfig);

  async function saveDraft() {
    setSaving(true);
    try {
      // dual-v3：服务端草稿仅存文字字段（文件在提交时才加密上传，无 assetId 可引用）
      const draftPayload: {
        bidPrice: string;
        deliveryPeriod: string;
        qualityCommitment: string;
        customFields?: Record<string, string>;
      } = {
        bidPrice: form.bidPrice,
        deliveryPeriod: form.deliveryPeriod,
        qualityCommitment: form.qualityCommitment,
      };
      if (dynamicOpeningFields.length > 0) {
        draftPayload.customFields = buildSealedCustomFields(dynamicOpeningFields, form.customFields) ?? {};
      }
      await supplierApi.saveBidDraft(projectId, draftPayload);
      toast.success("草稿已保存");
      // 首次保存后进入草稿状态，使删除草稿按钮立即可用。
      if (existingSubmission?.status !== "submitted") {
        setExistingSubmission({ ...(existingSubmission ?? {}), status: "draft" });
      }
    } catch { /* API 层已全局错误 toast */ }
    finally { setSaving(false); }
  }

  // A-88：删除未递交的投标草稿（服务端草稿行 + 表单/本地缓存一并清；已提交须走撤回）
  async function confirmDeleteDraft() {
    setDeleteDialogVisible(false);
    setDeleting(true);
    try {
      await api.delete(`/supplier-portal/bid-submissions/${projectId}/draft`);
      setExistingSubmission(null); // 回读 submission 置空（「草稿」徽标消失）
      setForm(EMPTY_FORM); // 清空表单各字段
      setFullBidFile(null);
      setCoverLetterFile(null);
      setBondFile(null);
      setSplitCats({
        tech: { ...EMPTY_SPLIT_CATS.tech },
        biz: { ...EMPTY_SPLIT_CATS.biz },
        other: { ...EMPTY_SPLIT_CATS.other },
      });
      draft.clearDraft(); // 本地自动草稿缓存（localStorage）
      draft.markClean(); // 离开守卫复位
      setShowRecovery(false); // 草稿已经删了，「检测到本地草稿，是否恢复？」一并收起——留着的话点「恢复草稿」也只是把它收起
      toast.success("草稿已删除");
    } catch { /* API 层已全局错误 toast（服务端 error 文案，如 DRAFT_NOT_FOUND/DRAFT_NOT_DELETABLE） */ }
    finally { setDeleting(false); }
  }

  const preflightItems = (() => {
    const d = project?.deadline ? new Date(project.deadline) : null;
    const deadlineOk = !!(d && d.getTime() > nowMs);
    let fileOk = false;
    let fileDetail = "";
    if (submissionMode === "full") {
      fileOk = !!fullBidFile;
      fileDetail = fileOk ? `${fullBidFile!.name}（${formatSize(fullBidFile!.size)}）` : "未选择";
    } else {
      const total = (splitCats.tech.file ? 1 : 0) + (splitCats.biz.file ? 1 : 0) + (splitCats.other.file ? 1 : 0);
      fileOk = total > 0;
      // SUP-P1-01：明示参检口径——信封/评分管道只取每类第 1 个文件
      fileDetail = fileOk ? `已选择 ${total} 类文件（每类仅第 1 个参检）` : "未选择任何文件";
    }
    const items: Array<{ id: string; label: string; detail: string; ok: boolean; required: boolean; fixable: boolean }> = [
      { id: "statutory:supplier", label: "供应商资质", detail: isApproved ? "已入库，可投标" : "未通过审核，无法投标", ok: isApproved, required: true, fixable: false },
      { id: "statutory:bidPrice", label: "投标报价", detail: form.bidPrice ? formatBidPrice(form.bidPrice, { prefix: "", unitHint: "万元" }) : "未填写", ok: !!form.bidPrice, required: true, fixable: true },
      { id: "statutory:deliveryPeriod", label: "交货工期", detail: form.deliveryPeriod || "未填写", ok: !!form.deliveryPeriod, required: true, fixable: true },
      { id: "statutory:qualityCommitment", label: "质量承诺", detail: form.qualityCommitment || "未填写", ok: !!form.qualityCommitment, required: false, fixable: true },
    ];
    for (const f of dynamicOpeningFields) {
      const v = validateDynamicField(f, form.customFields[f.key]);
      items.push({ id: `custom:${f.key}`, label: f.label, detail: v.detail, ok: v.ok, required: v.blocking, fixable: true });
    }
    items.push({ id: "statutory:bidFile", label: submissionMode === "full" ? (isTender ? "完整标书文件" : "完整响应文件") : (isTender ? "拆分标书文件" : "拆分响应文件"), detail: fileDetail, ok: fileOk, required: true, fixable: true });
    if (project?.bondRequired) {
      items.push({ id: "statutory:bondFile", label: "投标保证金凭证", detail: bondFile ? "已选择" : "未选择", ok: !!bondFile, required: true, fixable: true });
    }
    items.push({ id: "statutory:deadline", label: "投标截止", detail: d ? dayjs(d).format("YYYY-MM-DD HH:mm") : "未知", ok: deadlineOk, required: true, fixable: false });
    return items;
  })();

  const canConfirm = preflightItems.every((i) => i.ok || !i.required);
  // bug#134（2026-11-12 裁定）+ 2026-12-14 附加唱标项扩展：每项自带 fixable 标记，
  // 动态附加项可由表单补填修复且不与法定不可修复项（投标截止/供应商资质）产生同名误判
  const failedRequiredItems = preflightItems
    .filter((i) => i.required && !i.ok)
    .map(({ label, fixable }) => ({ label, fixable }));

  const preflightSeqRef = useRef(0);

  /** 关闭提交前检查弹窗并使在途配置校验失效，防止取消后延迟弹出 PIN 窗或残留校验中状态 */
  function closeSubmitDialog() {
    preflightSeqRef.current += 1;
    setCheckingConfigFresh(false);
    setSubmitDialogVisible(false);
  }

  /** 提交前配置指纹轻校验：打开检查弹窗与进入 PIN 前各核一次，避免陈旧表单白输 PIN 及上传百兆密文 */
  async function checkOpeningFieldConfigFresh(seq: number): Promise<boolean> {
    if (!project?.openingFieldConfigHash) return true;
    setCheckingConfigFresh(true);
    try {
      const fresh = await bidApi.getProject(projectId);
      if (preflightSeqRef.current !== seq) return false;
      if (fresh?.openingFieldConfigHash && fresh.openingFieldConfigHash !== project.openingFieldConfigHash) {
        closeSubmitDialog();
        setProject(fresh);
        toast.warning("项目唱标字段配置已更新，请核对并补充填写后再提交");
        return false;
      }
      return true;
    } catch {
      // 瞬时网络失败不阻断合法提交，后端 submitBidV3 仍持有同源指纹闸门兜底
      return preflightSeqRef.current === seq;
    } finally {
      if (preflightSeqRef.current === seq) setCheckingConfigFresh(false);
    }
  }

  useEffect(() => {
    if (!submitDialogVisible || !project?.openingFieldConfigHash) return;
    const seq = ++preflightSeqRef.current;
    let cancelled = false;
    (async () => {
      setCheckingConfigFresh(true);
      try {
        const fresh = await bidApi.getProject(projectId);
        if (cancelled || preflightSeqRef.current !== seq) return;
        if (fresh?.openingFieldConfigHash && fresh.openingFieldConfigHash !== project.openingFieldConfigHash) {
          closeSubmitDialog();
          setProject(fresh);
          toast.warning("项目唱标字段配置已更新，请核对并补充填写后再提交");
        }
      } catch {
        // 瞬时网络失败不阻断合法提交，后端 submitBidV3 仍持有同源指纹闸门兜底
      } finally {
        if (!cancelled && preflightSeqRef.current === seq) setCheckingConfigFresh(false);
      }
    })();
    return () => {
      cancelled = true;
      preflightSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submitDialogVisible]);

  /** 第一步（提交前检查）「确认提交」→ 复核配置未变且检查通过后收起检查表、弹出第二步 U盾 PIN 验证。
   *  PIN 不再出现在检查弹窗内——两步流与旧版一致：检查（无 PIN）→ PIN → 加密提交。 */
  async function requestPinDialog() {
    if (!canConfirm || checkingConfigFresh) return; // 确认按钮已按 canConfirm 禁用，防御直达调用
    const seq = preflightSeqRef.current;
    const freshOk = await checkOpeningFieldConfigFresh(seq);
    if (!freshOk || preflightSeqRef.current !== seq) return;
    closeSubmitDialog();
    setPinDialogVisible(true);
  }

  /** 第二步（U盾 PIN）「确认加密并提交」→ 关弹窗进入加密+盾签名投递管线；
   *  PIN 在 doSubmit 的 finally 用后即焚，绝不缓存 */
  async function confirmSubmit() {
    setPinDialogVisible(false);
    await doSubmit();
  }

  /** PIN 弹窗取消：回表单可重开，PIN 同样清空（用后即焚语义，取消不留残值） */
  function cancelPinDialog() {
    setPinDialogVisible(false);
    setPin("");
  }

  /** dual-v3 投递管线：本地暂存 → 双层加密+暂存上传（逐文件进度）→ prepare → 盾 P7 签名 → submit v3 */
  async function doSubmit() {
    if (!sccaCtx) return;
    setSubmitting(true);
    // ③ 加密/上传段遮罩取消旗：cancel 回调置旗 + abort 信号 + terminate 引擎
    //   （均幂等，双击安全；F5 修复波：local 降级引擎靠 AbortSignal 中断流式管线）
    let cryptoCancelled = false;
    const cancelController = new AbortController();
    try {
      // ① 盾枚举（容器 + 加密证 PEM）
      setSubmitNote("正在读取 U盾…");
      const certs = await scca.listSccaCerts();
      const first = certs[0];
      if (!first) throw new Error(NO_CERT_MESSAGE);
      const encCertPem = first.enc?.pem;
      if (!encCertPem) throw new Error("U盾里的证书不完整（没有加密证书）——请确认插入的是办理投标用的那个 U盾");
      await scca.loginScca(first.container, pin);

      // ② 角色装配（镜像后端 normalizeBidFileAssets 口径：完整→technical；拆分 tech/biz/other
      //    →technical/business/coverLetter；投标函文件优先占 coverLetter；bond 仅保证金项目）
      const roleFiles: Array<{ role: V3Role; file: File }> = [];
      if (submissionMode === "full") {
        if (fullBidFile) roleFiles.push({ role: "technical", file: fullBidFile });
      } else {
        if (splitCats.tech.file) roleFiles.push({ role: "technical", file: splitCats.tech.file });
        if (splitCats.biz.file) roleFiles.push({ role: "business", file: splitCats.biz.file });
        if (!coverLetterFile && splitCats.other.file) roleFiles.push({ role: "coverLetter", file: splitCats.other.file });
      }
      if (coverLetterFile) roleFiles.push({ role: "coverLetter", file: coverLetterFile });
      if (project?.bondRequired && bondFile) roleFiles.push({ role: "bond", file: bondFile });

      // ③ 双层加密 + 暂存上传 + 信封组装（信封 revision=当前+1——服务端按 ===newRev 硬校验）。
      //    加密+上传段挂全屏遮罩（B6 翻新，Task 9 接线）：加密相位=engine 分块进度（byte 口径），
      //    上传相位=XHR 百分比内嵌 phase 文案（pct/100 走 byte 口径会渲染成 MB——不附 byte 字段）；
      //    取消=置旗 + terminate 引擎（reject pending 加密）+ 文件边界哨兵（上传相位无 pending 可拒），
      //    遮罩待 promise 落定才撤。④ 签名/⑤ 提交仍在遮罩外。
      const sealedCustomFields = buildSealedCustomFields(dynamicOpeningFields, form.customFields);
      const fields: V3Fields = {
        price: form.bidPrice, amountUnit: "万元", currency: "CNY",
        deliveryPeriod: form.deliveryPeriod, qualityCommitment: form.qualityCommitment,
        ...(sealedCustomFields !== undefined ? { customFields: sealedCustomFields } : {}),
      };
      const baseRevision = (existingSubmission as any)?.revision ?? 0;
      let fileIdx = 0; // 已完成上传的文件数——file i 的加密先于其上传，加密相位标签=fileIdx+1
      const { envelope } = await withCryptoOverlay(
        async (report) => {
          const ensureNotCancelled = () => {
            if (cryptoCancelled) throw new Error(CRYPTO_CANCEL_MSG);
          };
          const built = await encryptAndUploadV3(
            projectId, roleFiles, fields, encCertPem, {
              wrapKeyToEncCert: (pem, json) => scca.wrapSccaKey(pem, json),
            }, sccaCtx.adminCert, {
              // 加密相位：deps.onProgress → engine 第 4 参 →「加密中 i/n xx%（a/b MB）」
              onProgress: (done, total) => report({
                phase: `加密中 ${fileIdx + 1}/${roleFiles.length}`,
                doneBytes: done, totalBytes: total,
              }),
              // 取消信号（F5）：透传 engine 第 5 参——local 引擎块边界中断、worker abort 即 terminate
              signal: cancelController.signal,
              uploadOuter: (role, blob, filename) => {
                ensureNotCancelled(); // 上传相位点取消——止步于下一文件边界
                const idx = ++fileIdx;
                setSubmitNote(`正在双层加密并上传${bidFileLabel} ${idx}/${roleFiles.length}…`);
                setSubmitProgress(0);
                return supplierApi.caUploadEncryptedOuter(projectId, blob, filename, (pct) => {
                  setSubmitProgress(pct);
                  report({ phase: `上传中 ${idx}/${roleFiles.length} ${pct}%` });
                });
              },
            },
            nextRevisionContext({
              supplierId: sccaCtx.supplierId,
              submissionId: existingSubmission?.id ?? "",
              revision: baseRevision,
              signingBindingId: sccaCtx.signingBindingId,
              signingCertFingerprint: sccaCtx.signingCertFingerprint,
            }),
          );
          ensureNotCancelled(); // 单文件场景在上传中点取消——上传完成即止步，不进④签名
          return built;
        },
        { cancel: () => { cryptoCancelled = true; cancelController.abort(); getDefaultCryptoEngine().terminate(); } },
      );

      // ④ 冻结签名原文 → 盾 P7 签名
      setSubmitProgress(null);
      setSubmitNote("盾签名信封原文（P7）…");
      const prep = await supplierApi.caPrepare(projectId, "submit");
      const frozen = await supplierApi.caSigningPayload(projectId, prep.operationId, envelope);
      const signP7 = await scca.signSccaP7(first.container, frozen.canonical);

      // ⑤ 提交（v3 轨）
      setSubmitNote("提交投递…");
      await supplierApi.submitBid(projectId, {
        operationId: prep.operationId,
        signatureFormat: "scca-pkcs7-base64",
        signP7,
        baseRevision,
        ...(project?.openingFieldConfigHash ? { openingFieldConfigHash: project.openingFieldConfigHash } : {}),
      });
      draft.clearDraft();
      // 标书已落库，这一跳不再拦：已暂存的文件与 PIN 要到 finally 才清，不先放行会被自己弹的离开确认挡住
      releaseLeaveGuard();
      toast.success(`${bidDocName}投递成功`);
      router.push("/my-bids");
    } catch (err: any) {
      // 意向未确认（2026-11-12）：后端 INTENT_REQUIRED → 回详情页先确认（详情页 goToSubmit 会弹确认弹窗）
      const errCode = (err as any)?.code ?? ((err as any)?.data as Record<string, unknown> | undefined)?.code;
      if (errCode === "INTENT_REQUIRED") {
        toast.warning(`请先确认参与，再投递${bidDocumentLabel(project?.procurementMethod)}`);
        router.push(`/bids/${projectId}`);
        return;
      }
      if (errCode === "OPENING_FIELD_CONFIG_CHANGED") {
        toast.warning("项目唱标字段配置已更新，已为您刷新最新填写项，请补充填写后再提交");
        void bidApi.getProject(projectId).then((fresh) => {
          if (fresh) setProject(fresh);
        }).catch(() => {});
        return;
      }
      // 信封组装/盾操作等本地错误（无 status）给 message；API 错误由全局 toast
      if (cryptoCancelled) {
        toast.info(CRYPTO_CANCEL_MSG); // 留在表单页可重投（finally 已复位 submitting/PIN）
      } else if (!(err?.status)) {
        // 信封组装、U 盾操作的本地报错：能给使用者看的才提示（浏览器原生的英文报错不提示，与此前一致）
        const localMessage = ukeyErrorText(err);
        if (localMessage) toast.error(localMessage);
      }
    } finally {
      setSubmitting(false);
      setSubmitNote("");
      setSubmitProgress(null);
      setPin(""); // PIN 用后即焚，绝不缓存
    }
  }

  return (
    <div className="page-container">
      {loading ? (
        <LoadingBlock />
      ) : (
        <>
          <button type="button" className="neu-link back-link" onClick={backToDetail}>
            <ArrowLeft size={14} strokeWidth={1.85} />返回项目详情
          </button>
          {error ? (
            <div className="sp-error-block">
              <div className="sp-error-icon"><TriangleAlert size={22} strokeWidth={1.75} /></div>
              <div className="sp-error-text">数据加载失败</div>
              <div className="sp-error-desc">网络或服务异常，请稍后重试</div>
              <SpButton variant="primary" onClick={retryLoad}>刷新</SpButton>
            </div>
          ) : project ? (
            <>
              {!canSubmit && !isSubmitted && (
                <BAlert type="error" className="mb-5" title={!isApproved ? "供应商账号尚未通过审核，无法投标" : cannotSubmitTitle(project, nowMs)} />
              )}
              {canSubmit && !isSubmitted && (
                <BAlert type="warning" className="mb-5" title={`投标截止：${project.deadline ? dayjs(project.deadline).format("YYYY年MM月DD日 HH:mm") : "--"}`} />
              )}
              {showRecovery && (
                <BAlert
                  type="success"
                  className="mb-5"
                  title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？`}
                >
                  <div className="flex flex-wrap items-center gap-3">
                    <SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>
                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>
                    {/* 小字不带弱化的辅助色（本地票 136i）：绿色底上只有 3.66:1，继承提示条的常规文字色 */}
                    <span className="text-xs">草稿仅含报价等文字信息，{bidFileLabel}需重新选择</span>
                  </div>
                </BAlert>
              )}
              {sccaReason && canSubmit && !isSubmitted && (
                <BAlert type="error" className="mb-5" title={sccaReason.title}>
                  {sccaReason.body && (
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <span>{sccaReason.body}</span>
                      {sccaReason.goToUkey && <SpButton variant="xs" onClick={() => router.push("/profile/ukey")}>{sccaReason.goToUkey}</SpButton>}
                    </div>
                  )}
                </BAlert>
              )}

              <SpPageHero title={project.name} />

              {/* 已撤回的投递不能另存草稿（2026-12-02 用户裁定）：进页面就说明下一步。
                  已截止、不可投时不出——那时「直接重新投递」做不到，上方另有不可投标的提示 */}
              {canSubmit && existingSubmission?.status === "withdrawn" && (
                <BAlert type="info" className="mt-5" title={withdrawnBidHint(project.procurementMethod)} />
              )}

              <div className="neu-card detail-card">
                <div className="card-header">
                  <span className="card-title">{bidDocName}信息</span>
                  {existingSubmission && (
                    <span className={`b-tag ${existingSubmission.status === "submitted" ? "b-tag--success" : "b-tag--info"}`}>
                      {submissionStatusLabel(existingSubmission.status)}
                    </span>
                  )}
                </div>

                {sealedSubmitted ? (
                  <SubmittedBidSummary
                    submission={existingSubmission}
                    deadline={project.deadline}
                    nowMs={nowMs}
                    procurementMethod={project.procurementMethod}
                    onBackToDetail={backToDetail}
                    onGoMyBids={() => router.push("/my-bids")}
                  />
                ) : (
                  <div className={`b-form${formDisabled ? " is-disabled" : ""}`}>
                    <div className="b-form-item">
                      <label className="b-required">投标报价</label>
                      <div className="b-form-content">
                        <div className="b-inp-group">
                          {/* 步长＝保存草稿的接口接受的最小单位（万元保留 4 位小数，精确到元；用例 number-input-step 认这个数）。
                              不写的话浏览器按步长 1 校验，带小数的报价在原生校验里是「无效」，无障碍树里带着这个标记。
                              步长只用来对齐小数位，不拿来步进（2026-12-04 用户裁定去掉箭头微调）：步进按钮靠 b-inp-no-spin 藏掉，上下键由 ignoreStepKeys 拦下 */}
                          <input
                            type="number"
                            min={0}
                            step="0.0001"
                            className="b-inp-no-spin"
                            value={form.bidPrice}
                            disabled={formDisabled}
                            onChange={(e) => updateForm({ bidPrice: e.target.value })}
                            onKeyDown={ignoreStepKeys}
                            placeholder="报价金额（万元），如：1260"
                          />
                          <span className="b-inp-addon">万元</span>
                        </div>
                      </div>
                    </div>
                    <div className="b-form-item">
                      <label className="b-required">交货/工期</label>
                      <div className="b-form-content">
                        <SpInput value={form.deliveryPeriod} disabled={formDisabled} onChange={(e) => updateForm({ deliveryPeriod: e.target.value })} placeholder="例如：120日历天" />
                      </div>
                    </div>
                    <div className="b-form-item">
                      <label>质量承诺</label>
                      <div className="b-form-content">
                        <SpInput value={form.qualityCommitment} disabled={formDisabled} onChange={(e) => updateForm({ qualityCommitment: e.target.value })} placeholder={`选填，如：满足${tenderDocName}要求，一次验收合格`} />
                      </div>
                    </div>

                    {/* 2026-12-14：项目配置的动态附加唱标项（随 V3Fields 加密提交，开标解密后自动唱标） */}
                    <DynamicOpeningFieldsForm
                      fields={dynamicOpeningFields}
                      values={form.customFields}
                      disabled={formDisabled}
                      showWithdrawnReminder={canSubmit && existingSubmission?.status === "withdrawn"}
                      onChange={updateCustomField}
                    />

                    {/* 提交模式选择 */}
                    <div className="b-form-item">
                      <label className="b-required">提交方式</label>
                      <div className="b-form-content">
                        <div className="mode-selector">
                          {/* SUP-P3-01：切换时清另一模式残留——完整/拆分互斥，避免残留文件被信封漏带 */}
                          <button type="button" className={`neu-tab mode-tab ${submissionMode === "full" ? "active is-active" : ""}`} onClick={() => { if (submissionMode !== "full") { setSubmissionMode("full"); setSplitCats({ tech: { ...EMPTY_SPLIT_CATS.tech }, biz: { ...EMPTY_SPLIT_CATS.biz }, other: { ...EMPTY_SPLIT_CATS.other } }); } }}>完整{bidDocName}</button>
                          <button type="button" className={`neu-tab mode-tab ${submissionMode === "split" ? "active is-active" : ""}`} onClick={() => { if (submissionMode !== "split") { setSubmissionMode("split"); setFullBidFile(null); } }}>拆分文件</button>
                        </div>
                      </div>
                    </div>

                    {/* 完整文件：单个文件（本地暂存——提交时统一双层加密） */}
                    {submissionMode === "full" && (
                      <div className="b-form-item">
                        <label className="b-required">{bidFileLabel}</label>
                        <div className="b-form-content">
                          <div className="file-area">
                            <UploadZone accept={BID_DOC_ACCEPT} disabled={formDisabled} onFile={handleFullBidStage} label={`上传完整${bidDocName}`} />
                            <span className="file-hint">PDF（Office 请先转 PDF），≤{maxUploadSizeMB}MB · 提交时由 U盾双层加密</span>
                            {fullBidFile && (
                              <span className="file-chip">
                                {fullBidFile.name}（{formatSize(fullBidFile.size)}）
                                <button type="button" className="file-chip-remove" disabled={formDisabled} onClick={() => setFullBidFile(null)}>×</button>
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* 拆分文件：三个分类——每类仅第一个文件参检（collectDeclaredAssetIds/normalizeBidFileAssets
                        同口径取每类首个），达 1 个即停加并明示，消除多文件静默丢弃（SUP-P1-01） */}
                    {submissionMode === "split" && SPLIT_KEYS.map((cat) => (
                      <div className="b-form-item" key={cat}>
                        <label className={cat === "tech" ? "b-required" : undefined}>{splitCats[cat].label}</label>
                        <div className="b-form-content">
                          <div className="split-cat">
                            <div className="split-cat-head">
                              <AddFileButton
                                accept={BID_DOC_ACCEPT}
                                disabled={formDisabled || !!splitCats[cat].file}
                                onFile={(f) => handleSplitStage(cat, f)}
                              />
                              <span className="file-hint">
                                {splitCats[cat].description} · PDF（Office 请先转 PDF） · ≤{maxUploadSizeMB}MB
                                {splitCats[cat].file ? " · 每类仅取第一个文件，多份请合并" : " · 每类仅取第一个文件"}
                              </span>
                            </div>
                            {splitCats[cat].file && (
                              <div className="split-files">
                                <div className="split-file-row">
                                  <span className="split-file-name">{splitCats[cat].file!.name}</span>
                                  <span className="split-file-size">{formatSize(splitCats[cat].file!.size)}</span>
                                  <button type="button" className="neu-btn-xs is-danger" disabled={formDisabled} onClick={() => setSplitCats((prev) => ({ ...prev, [cat]: { ...prev[cat], file: null } }))}>
                                    <Trash2 size={11} strokeWidth={1.75} />
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}

                    {/* 保证金 */}
                    {project?.bondRequired && (
                      <div className="b-form-item">
                        <label className="b-required">保证金凭证</label>
                        <div className="b-form-content">
                          <div className="file-area">
                            <UploadZone accept={BOND_DOC_ACCEPT} disabled={formDisabled} onFile={handleBondStage} label="上传保证金缴纳凭证" />
                            <span className="file-hint">银行回单/保函，PDF/JPG/PNG ≤{maxUploadSizeMB}MB · 提交时随信封加密</span>
                            {bondFile && (
                              <span className="file-chip">
                                {bondFile.name}（{formatSize(bondFile.size)}）
                                <button type="button" className="file-chip-remove" disabled={formDisabled} onClick={() => setBondFile(null)}>×</button>
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* 投标函（文件模式——dual-v3 信封仅承载文件角色，文字投标函已随旧轨移除） */}
                    <div className="b-form-item">
                      <label>投标函</label>
                      <div className="b-form-content">
                        <div className="file-area">
                          <UploadZone accept={BID_DOC_ACCEPT} disabled={formDisabled} onFile={handleCoverLetterStage} label="上传投标函文件" />
                          <span className="file-hint">PDF（Office 请先转 PDF），≤{maxUploadSizeMB}MB · 选填</span>
                          {coverLetterFile && (
                            <span className="file-chip">
                              {coverLetterFile.name}（{formatSize(coverLetterFile.size)}）
                              <button type="button" className="file-chip-remove" disabled={formDisabled} onClick={() => setCoverLetterFile(null)}>×</button>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {canSubmit && existingSubmission?.status !== "submitted" && (
                  <div className="submit-actions">
                    {submitting && (
                      <div className="flex items-center gap-3">
                        {submitProgress !== null && <div className="w-[160px]"><SpProgress value={submitProgress} /></div>}
                        <span className="auto-save-hint">{submitNote}</span>
                      </div>
                    )}
                    {draft.lastSavedAt && dayjs(draft.lastSavedAt).isValid() && (
                      <span className="auto-save-hint">已自动保存 {dayjs(draft.lastSavedAt).format("HH:mm")}</span>
                    )}
                    {/* 已撤回的标书不能另存草稿（2026-12-02 用户裁定）：按钮不放出来，说明见标题卡下方的提示条 */}
                    {showSaveDraft(existingSubmission?.status) && (
                      <SpButton loading={saving} icon={FolderPlus} onClick={saveDraft}>保存草稿</SpButton>
                    )}
                    {existingSubmission?.status === "draft" && (
                      <SpButton danger loading={deleting} icon={Trash2} onClick={() => setDeleteDialogVisible(true)}>删除草稿</SpButton>
                    )}
                    <SpButton
                      variant="primary"
                      loading={submitting}
                      icon={CircleCheck}
                      disabled={!sccaCtx}
                      onClick={() => setSubmitDialogVisible(true)}
                      title="提交时需输入 U盾 PIN"
                    >
                      {submitting ? "投递中…" : `正式投递${bidDocName}`}
                    </SpButton>
                  </div>
                )}
              </div>
            </>
          ) : <ProjectNotFound onGoToList={() => router.push(PROJECT_LIST_HREF)} />}
        </>
      )}

      {/* 第一步：提交前检查弹窗（无 PIN——两步流，PIN 在第二步弹窗录入） */}
      <SpDialog open={submitDialogVisible} onClose={closeSubmitDialog} title="提交前检查" width={500}
        footer={
          <>
            <SpButton variant="soft" onClick={closeSubmitDialog}>取消</SpButton>
            <SpButton variant="primary" loading={checkingConfigFresh} disabled={!canConfirm || checkingConfigFresh} onClick={() => void requestPinDialog()}>确认提交</SpButton>
          </>
        }
      >
        <div className="preflight-list">
          {preflightItems.map((item) => (
            <div key={item.id} className="preflight-item">
              <span className={`preflight-icon ${item.ok ? "green" : item.required ? "red" : "orange"}`}>
                {item.ok ? <Check size={14} strokeWidth={2} /> : item.required ? <X size={14} strokeWidth={2} /> : <TriangleAlert size={13} strokeWidth={1.75} />}
              </span>
              <div className="preflight-text">
                <span className="preflight-label">{item.label}</span>
                <span className="preflight-detail">{item.detail}</span>
              </div>
            </div>
          ))}
        </div>
        {!canConfirm
          ? <BAlert type="error" className="mt-4" title={preflightFailTitle({ failedItems: failedRequiredItems, hasOptionalFailed: preflightItems.some((i) => !i.ok && !i.required) })} />
          : <BAlert type="success" className="mt-4" title="检查通过。确认后需输入 U盾 PIN，期间请勿关闭页面" /> /* copy-lint-allow: BAlert 的 title 是提示条正文、页面上直接看得见，不是悬浮提示 */}
      </SpDialog>

      {/* 第二步：U盾 PIN 验证弹窗（检查通过后弹出——PIN 只在真正提交时出现，用后即焚） */}
      <SpDialog open={pinDialogVisible} onClose={cancelPinDialog} title="U盾 PIN 验证" width={420}
        icon={KeyRound}
        footer={
          <>
            <SpButton variant="soft" onClick={cancelPinDialog}>取消</SpButton>
            <SpButton variant="primary" disabled={!pin.trim()} onClick={confirmSubmit}>确认加密并提交</SpButton>
          </>
        }
      >
        <div className="b-inp-group">
          <input
            type="password"
            value={pin}
            autoComplete="off"
            autoFocus
            onChange={(e) => setPin(e.target.value)}
            placeholder="请输入 U盾 PIN"
            className="w-full bg-transparent px-2 py-1.5 text-sm outline-none"
          />
        </div>
      </SpDialog>

      {/* A-88：删除草稿确认 */}
      <SpDialog open={deleteDialogVisible} onClose={() => setDeleteDialogVisible(false)} title="删除草稿" width={420}
        icon={Trash2}
        footer={
          <>
            <SpButton variant="soft" onClick={() => setDeleteDialogVisible(false)}>取消</SpButton>
            <SpButton variant="primary" danger onClick={confirmDeleteDraft}>确认删除</SpButton>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-[var(--fg-2)]">
          将删除服务器端保存的草稿并清空当前表单，操作不可恢复。已正式投递的{bidDocName}不可删除（撤回请在「我的投标」中操作）。
        </p>
      </SpDialog>
      {leaveGuardDialog}
    </div>
  );
}

/** 提交标书（旧版表单 UI + SCCA dual-v3 内核：本地暂存 → 提交时双层加密+盾 P7 签名；
 *  文字字段本地草稿自动保存 + 离开守卫；useSearchParams 需 Suspense 包裹） */
export default function BidSubmitPage() {
  return (
    <Suspense fallback={<LoadingBlock />}>
      <BidSubmitInner />
    </Suspense>
  );
}
