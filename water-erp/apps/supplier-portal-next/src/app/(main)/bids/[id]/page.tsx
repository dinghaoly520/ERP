"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import dayjs from "dayjs";
import {
  FileText, TriangleAlert, Lock, Upload, Download, ArrowLeft,
  CircleX, CircleCheck, Info, KeyRound, Copy, Check, Coins, Trophy, Paperclip, FileCheck,
} from "lucide-react";
import { bidApi, type BidIntentState } from "@/lib/api/bid";
import { TenderClarificationCard } from "@/components/tender-clarification-card";
import { CaReceiptSignButton } from "@/components/ca-receipt-sign-button";
import { normalizeAnnouncementContentHtml } from '@/lib/announcement-prose';
import { CountdownTimer } from "@/components/countdown-timer";
import { supplierApi } from "@/lib/api/supplier";
import { announcementApi } from "@/lib/api/announcement";
import { authedFileAction, saveBlob } from "@/lib/authed-file";
import { downloadNegotiationFilesGated, NegoPasswordDialog, type NegoFilesMeta } from "@/components/nego-download";
import { copyToClipboard } from "@/lib/copy-to-clipboard";
import { InvitationDocxPreview } from "@/components/invitation-docx-preview";
import { BidIntentCancelDialog, BidIntentDialog } from "@/components/bid-intent-dialog";
import { intentButtonState } from "@/lib/bid-intent-button";
import { intentGateBlocks } from "@/components/submitted-bid-summary";
import { ProjectNotFound, PROJECT_LIST_HREF } from "@/components/project-not-found";
import { SpButton, SpInput, SpDialog, LoadingBlock } from "@/components/ui";
import { HelpTip } from "@/components/help-tip";
import { ServerClock } from "@/components/server-clock";
import { STAGE_LABEL, bidDocumentLabel, serverNowMs, tenderDocumentLabel, isLegalTenderMethod } from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';
import "@/styles/pages/bids.css";

/** el-alert 的原生等价（EP 四色调 + show-icon） */
function BAlert({ type, title, children, style }: {
  type: "info" | "warning" | "success" | "error";
  title?: React.ReactNode;
  children?: React.ReactNode;
  style?: React.CSSProperties;
}) {
  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;
  return (
    <div className={`b-alert b-alert--${type} b-alert--readable`} style={style}>
      <span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>
      <div className="b-alert-body">
        {title !== undefined && <span className="b-alert-title">{title}</span>}
        {children}
      </div>
    </div>
  );
}

const STAGES = ["DOWNLOAD", "SUBMIT", "OPENING", "EVALUATING", "ARCHIVED"] as const;
// X-P2-03：label 收敛 @water-erp/shared STAGE_LABEL（消除「已归档/资料归档」漂移），补 ABORTED（流标徽标不再空白）
const stageMap: Record<string, { label: string; color: string; guide: (tenderDoc: string, bidDoc: string, isTender: boolean) => string }> = {
  DOWNLOAD: { label: STAGE_LABEL.DOWNLOAD, color: "var(--bid-stage-download)", guide: (t) => `可下载${t}、查看项目范围与资格要求，提前准备投标材料。` },
  SUBMIT: { label: STAGE_LABEL.SUBMIT, color: "var(--bid-stage-submit)", guide: (_t, b, isTender) => `${b}已开放投递，请在投标截止时间前完成${isTender ? "标书文件" : b}加密上传与投递。` },
  OPENING: { label: STAGE_LABEL.OPENING, color: "var(--bid-stage-opening)", guide: () => "项目已进入开标流程，届时可在线参与开标确认，核实开标信息。" },
  EVALUATING: { label: STAGE_LABEL.EVALUATING, color: "var(--bid-stage-evaluating)", guide: (_t, b) => `评标委员会正在对${b}进行综合评审，请耐心等候评标结果。` },
  ABORTED: { label: STAGE_LABEL.ABORTED, color: "var(--danger)", guide: () => "本项目已流标，请留意平台后续公告或联系采购中心。" },
  ARCHIVED: { label: STAGE_LABEL.ARCHIVED, color: "var(--bid-stage-archived)", guide: () => "采购流程已完成并归档，可查看最终评标结果与中标公告。" },
};

function fmtBudget(raw: any): string {
  if (raw == null || raw === "") return "";
  const n = Number(raw);
  if (isNaN(n)) return String(raw);
  // 精确显示（2026-11-24 用户裁定，与公告顶部金额芯片同口径）：原始数字千分位 + 元，不折万
  return `${n.toLocaleString('zh-CN')} 元`;
}
function fmtAttSize(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
  return n + " B";
}
function fmtMetaDate(raw: any): string {
  if (!raw) return "";
  const d = dayjs(raw);
  return d.isValid() ? d.format("YYYY/MM/DD HH:mm") : String(raw);
}

function BidDetailInner() {
  const router = useRouter();
  const params = useParams();
  const projectId = params.id as string;
  const sp = useSearchParams();
  const isListMode = sp.get("from") === "list";
  const backTo = isListMode ? "/bids" : "/my-bids";
  const backLabel = isListMode ? "返回可投标项目" : "返回投标进展";

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [project, setProject] = useState<any>(null);
  const [profile, setProfile] = useState<any>(null);
  const [notice, setNotice] = useState("");
  // 异议联系方式（2026-09-11 互通）：与澄清说明同源，采购端在澄清说明页维护
  const [objectionContact, setObjectionContact] = useState("");

  // ── 招标文件 ──
  const [bidDoc, setBidDoc] = useState<any>(null);
  const [bidDocLoading, setBidDocLoading] = useState(false);
  const [paying, setPaying] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [payDialog, setPayDialog] = useState(false);
  const [paymentRef, setPaymentRef] = useState("");
  const [pwdDialog, setPwdDialog] = useState(false);
  const [decryptPwd, setDecryptPwd] = useState("");
  // 谈判采购文件解密下载（2026-11-05）：弹窗收集密码后统一下载
  const [negoPwdOpen, setNegoPwdOpen] = useState(false);
  const [negoPending, setNegoPending] = useState<NegoFilesMeta | null>(null);

  // ── 招标文件要点（A-87）板块已按 2026-09-11 拍板移除（解析不可用造成长期空态）──

  // ── 谈判采购文件（2026-10-19 适应性）：详情页与列表行同源——后端 getBidProject 已富化
  //    negotiation 摘要（窗口/下载模式/文件数），谈判项目不再恒「暂无采购文件」
  const [negoLoading, setNegoLoading] = useState(false);
  const nego = (project as any)?.negotiation as {
    acquireStartTime: string | null; acquireEndTime: string | null;
    downloadMode: string; fileCount: number;
  } | null | undefined;
  /** 获取窗口状态（与列表页 negoWindowState 同口径，走服务器标准时钟） */
  const negoWinState = (() => {
    if (!nego) return null;
    const now = serverNowMs();
    // 'YYYY-MM-DD HH:mm' 空格形态在 Safari 是 Invalid Date → 统一 'T' 归一（与列表页同修，2026-11-05）
    const s = nego.acquireStartTime ? new Date(String(nego.acquireStartTime).replace(" ", "T")).getTime() : NaN;
    const e = nego.acquireEndTime ? new Date(String(nego.acquireEndTime).replace(" ", "T")).getTime() : NaN;
    if (!isNaN(s) && now < s) return "before" as const;
    if (!isNaN(e) && now > e) return "after" as const;
    return "open" as const;
  })();

  async function doDownloadNegotiationWithPwd(pwd: string) {
    if (!negoPending) return;
    setNegoPwdOpen(false);
    setNegoLoading(true);
    try {
      await downloadNegotiationFilesGated(negoPending, pwd);
    } finally {
      setNegoLoading(false);
      setNegoPending(null);
    }
  }

  async function doDownloadNegotiation() {
    setNegoLoading(true);
    try {
      const res: any = await bidApi.getNegotiationFiles(projectId);
      // 解密下载（2026-11-05 治理）：后端不再下发密码，必须弹窗输入、下载 URL 携密码校验
      if (res.downloadMode === "encrypted") {
        setNegoPending(res);
        setNegoPwdOpen(true);
        return;
      }
      await downloadNegotiationFilesGated(res);
    } catch {
      /* API 层已全局错误 toast（窗口未开始/已截止/未受邀等后端文案） */
    } finally {
      setNegoLoading(false);
    }
  }

  // ── 投标回执（A-101）：已递交后查看 + U盾补签 ──
  const [submission, setSubmission] = useState<any>(null);
  const [receiptPayload, setReceiptPayload] = useState<Record<string, unknown> | null>(null);
  const [payloadLoading, setPayloadLoading] = useState(false);
  // P1-6：失败分类——unbound=未绑定 U盾证书（确定性失败，不可重试，面板给去绑定入口）；retry=网络/服务端瞬时故障
  const [payloadFailed, setPayloadFailed] = useState<"unbound" | "retry" | null>(null);
  // 核验面板：已签署时服务端重验签结论（A-101）+ 复制原文反馈
  const [receiptVerify, setReceiptVerify] = useState<{ signed: boolean; verified?: boolean; reason?: string } | null>(null);
  const [receiptVerifyFailed, setReceiptVerifyFailed] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [receiptCopied, setReceiptCopied] = useState(false);

  const isApproved = profile?.status === "APPROVED";
  // C12（第四波）：截止跨过后 canSubmit/阶段文案 30s 自动重算（旧实现不定时重算，页面停显「可投标」误导）
  const [, forceDeadlineTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => forceDeadlineTick((v) => v + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  // 截止预检走服务器标准时钟（本地时钟可篡改；未同步时 serverNowMs 退化本地时间，后端仍有截止闸门兜底）
  const canSubmit = !!project && isApproved
    && ["DOWNLOAD", "SUBMIT"].includes(project.stage)
    && new Date(project.deadline).getTime() > serverNowMs();
  // 已提交且项目仍在投标期内（下载/递交阶段）：按钮改为「查看已提交标书」（禅道 #136——
  // 此前已提交后按钮照旧叫「提交标书」，点进去是一张空的禁用表单）。开标后提交页不开放，
  // 维持原样；那时的回执信息在页面底部的投标回执卡。
  const submitted = submission?.status === "submitted"
    && ["DOWNLOAD", "SUBMIT"].includes(project?.stage ?? "");
  // ── 拟参与意向（2026-11-12 履约闭环）：未确认前不可投递；开标前 24 小时前可取消（2026-12-11）──
  const [intentOpen, setIntentOpen] = useState(false);
  const [intentCancelOpen, setIntentCancelOpen] = useState(false);
  // 意向即时态：确认/取消成功后用接口返回的状态盖住 project 上的同名字段（不整页重读；重读后自然对齐）
  const [intentLive, setIntentLive] = useState<(BidIntentState & { confirmedAt: string | null }) | null>(null);
  const intentThenSubmitRef = useRef(false);
  const intentNow = intentLive
    ? intentLive
    : {
        confirmedAt: project?.myIntentConfirmedAt ?? null,
        intentConfirmable: !!project?.intentConfirmable,
        intentCancellable: !!project?.intentCancellable,
        intentCancelDeadline: project?.intentCancelDeadline ?? null,
      };
  const myIntentConfirmedAt = intentNow.confirmedAt;
  // 按钮：拟参与 / 取消参与（开标前 24 小时前、未开标、未投递）/ 已确认参与；过了取消截止时刻由 30 秒重算翻回
  const intentButton = intentButtonState({
    intentApplicable: project?.intentApplicable,
    confirmed: !!myIntentConfirmedAt,
    intentConfirmable: !!intentNow.intentConfirmable,
    intentCancellable: !!intentNow.intentCancellable,
    intentCancelDeadline: intentNow.intentCancelDeadline,
  }, serverNowMs());
  const tenderDoc = tenderDocumentLabel(project?.procurementMethod);
  const bidDocName = bidDocumentLabel(project?.procurementMethod);
  // B4-1（2026-09-30）：去掉 Math.max 兜底——ABORTED（-1）曾被吞成 0，进度条把「下载中」
  // 点亮为当前阶段，与同卡下方 stage-msg 的「本项目已流标」自相矛盾；流标时各步全灰更准确
  const stageIdx = STAGES.indexOf((project?.stage || "DOWNLOAD") as (typeof STAGES)[number]);
  const showSupplierCount = ["OPENING", "EVALUATING", "ARCHIVED"].includes(project?.stage || "");
  const supplierCount = project?._count?.suppliers || 0;


  // ── 开标时间延期检测（2026-11-10）：BidProject 现值 vs 公告发布时快照，不一致即延期/调整过 ──
  const openSnapIso = (project?.announcement?.metadata as { openTime?: string } | null | undefined)?.openTime ?? null;
  const openDelayed = !!(project?.openTime && openSnapIso
    && new Date(project.openTime).getTime() !== new Date(openSnapIso).getTime());
  const openDelayedLabel = openDelayed
    && new Date(project!.openTime!).getTime() > new Date(openSnapIso!).getTime() ? '已延期' : '已调整';

  // ── 公告结构化信息（来自 announcement.metadata，仅展示有值字段）──
  const metaFields = (() => {
    const m = project?.announcement?.metadata || null;
    if (!m) return [] as { label: string; value: string; kind: 'code' | 'money' | 'date' | 'plain'; note?: string }[];
    const fields: { label: string; value: string; kind: 'code' | 'money' | 'date' | 'plain'; note?: string }[] = [];
    // 项目编号已上移标题元信息行（2026-11-24 用户裁定，公告中心同款）——chips 不再重复
    if (m.method) fields.push({ label: "采购方式", value: m.method, kind: 'plain' });
    if (m.budget != null && m.budget !== "") fields.push({ label: "预算金额", value: fmtBudget(m.budget), kind: 'money' });
    // 区间直出（2026-11-26 同步公告中心 2026-11-24 二次裁定）：新公告存区间（downloadPeriod）
    // 优先、旧公告止点兜底；值是已格式化中文串，不走日期解析（防「待定」）
    if (m.downloadDeadline || m.downloadPeriod) {
      fields.push({ label: `${tenderDoc}下载截止`, value: String(m.downloadPeriod ?? m.downloadDeadline), kind: 'date' });
    }
    // 口径修正（2026-09-14）：投标截止以项目截标时间（BidProject.deadline）为准；
    // 公告 metadata.deadline 实为公示期止，仅项目无截标时间时兜底展示
    // 排序（2026-11-13 用户裁定）：投标截止紧挨开标时间之前；下载方式置末位
    const bidDeadline = project?.deadline || m.deadline;
    if (bidDeadline) fields.push({ label: "投标截止", value: fmtMetaDate(bidDeadline), kind: 'date' });
    // 开标时间同截止口径（2026-11-10）：以 BidProject 现值为准——延时开标后自动为新时间；
    // 与公告快照不一致时带延期标注（原时间+方向），不做无痕静默替换
    const openTimeShown = project?.openTime || m.openTime;
    if (openTimeShown) {
      fields.push({
        label: "开标时间", value: fmtMetaDate(openTimeShown), kind: 'date',
        ...(openDelayed && openSnapIso ? { note: `${openDelayedLabel}：原 ${fmtMetaDate(openSnapIso)}` } : {}),
      });
    }
    if (m.contact) fields.push({ label: "联系方式", value: m.contact, kind: 'plain' });
    if (m.downloadMode) fields.push({ label: `${tenderDoc}下载方式`, value: m.downloadMode === "encrypted" ? "解密下载" : m.downloadMode === "paid" ? "付费下载" : "免费下载", kind: 'plain' });
    return fields;
  })();

  // SUP-P3-08：加载失败保留原因——此前一切失败折叠成「暂无采购文件」空态，
  // 截止已过/临时过期等 400 与「确实没有」不可区分
  const [bidDocError, setBidDocError] = useState<string | null>(null);

  // 项目结果（2026-10-23）：已完结项目的结果卡数据——outcome 仅归档/流标后非空
  const [outcome, setOutcome] = useState<any>(null);
  const loadOutcome = useCallback(async () => {
    try {
      setOutcome(await bidApi.getMyOutcome(projectId));
    } catch {
      setOutcome(null); // 结果卡静默降级——详情主体不受影响（API 层已全局提示）
    }
  }, [projectId]);
  const fmtAmount = (n: any) =>
    typeof n === "number" ? (n >= 10000 ? `${(n / 10000).toFixed(2)} 万元` : `${n} 元`) : "—";
  const OUTCOME_META: Record<string, { label: string; cls: string }> = {
    AWARDED: { label: "已中标", cls: "var(--success)" },
    PARTICIPATED: { label: "已投递 · 未中标", cls: "var(--warning)" },
    INVITED: { label: "受邀 · 未投递", cls: "var(--fg-3, gray)" },
    ABORTED: { label: "项目流标", cls: "var(--danger)" },
  };
  /** 读采购文件元信息。进页面那一次传静默：读不到的常见原因是下载已截止，原因显示在采购文件卡片里，
   *  不叠全局提示；付款、下载之后的刷新不传，读不到时照旧由接口层提示（2026-12-01） */
  const loadBidDoc = useCallback(async (opts?: { silent?: boolean }) => {
    setBidDocLoading(true);
    setBidDocError(null);
    try {
      setBidDoc(await bidApi.getProjectBidDocument(projectId, opts));
    } catch (e: any) {
      setBidDoc(null);
      setBidDocError(userFacingMessage(e, "采购文件暂时无法获取，请稍后重试"));
    }
    setBidDocLoading(false);
  }, [projectId]);

  /** 本人递交记录（A-101 回执卡数据；未递交返回 null） */
  const reloadSubmission = useCallback(async () => {
    try {
      setSubmission(await supplierApi.getBidSubmission(projectId));
    } catch {
      setSubmission(null); // API 层已全局错误 toast
    }
  }, [projectId]);

  async function loadNotice() {
    try {
      const r = await bidApi.getClarificationNotice();
      setNotice(r?.value || "");
    } catch {
      setNotice("");
    }
    try {
      const oc = await bidApi.getObjectionContact();
      setObjectionContact(oc?.value || "");
    } catch {
      setObjectionContact("");
    }
  }


  const loadAll = useCallback(async () => {
    setError(false);
    setLoading(true);
    try {
      const [p, prof] = await Promise.all([
        bidApi.getProject(projectId),
        supplierApi.getProfile(),
        loadNotice(),
      ]);
      setProject(p);
      setProfile(prof);
      // 读不到项目、接口没报错（项目编号不存在）：出空态。此前接着读 p.stage 抛错，页面说成「网络或服务异常」
      if (!p) return;
      // 已完结项目（2026-10-23）：不再请求采购文件——下载截止闸对归档/流标项目必然 400，
      // 每次进详情弹「采购文件下载时间已截止」报错不合适；卡内改为终态说明。
      // SUP-P3-08 的失败保留语义继续服务进行中项目（截止/临时过期仍即时反馈）。
      if (p.stage === "ARCHIVED" || p.stage === "ABORTED") {
        setBidDoc(null);
        setBidDocError("项目已完结归档，采购文件获取窗口已结束");
      } else {
        loadBidDoc({ silent: true });
      }
      void loadOutcome();
      // A-101 回执卡：仅已入库（APPROVED）供应商拉本人递交记录——临时/待审供应商
      // 虽有 Supplier 行但尚未入库，无递交记录可展示（2026-09-28 修正注释：此前误写「临时供应商无 Supplier 行」）
      if (prof?.status === "APPROVED") void reloadSubmission();
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [projectId, loadBidDoc, reloadSubmission]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function doPay() {
    if (!bidDoc?.announcementId) return;
    setPaying(true);
    try {
      await announcementApi.payBidDocument(bidDoc.announcementId, paymentRef || undefined);
      toast.success("付款凭证已提交");
      setPayDialog(false);
      setPaymentRef("");
      await loadBidDoc();
    } catch {
      /* API 层已全局错误 toast */
    }
    setPaying(false);
  }

  async function doDownload() {
    if (!bidDoc?.announcementId) return;
    setDownloading(true);
    try {
      const { blob, fileName } = await announcementApi.downloadBidDocument(bidDoc.announcementId, decryptPwd || undefined);
      // 2026-10-19：落盘收口 saveBlob（旧内联「立即 revokeObjectURL」竞态致真实浏览器下载静默失败）
      await saveBlob(blob, fileName);
      setDecryptPwd("");
      setPwdDialog(false);
      await loadBidDoc();
    } catch (e: any) {
      toast.error(userFacingMessage(e, "下载失败"));
    }
    setDownloading(false);
  }

  function goToSubmit() {
    if (!profile || profile?.status !== "APPROVED") {
      toast.warning(`只有已入库供应商可以投递${bidDocName}`);
      return;
    }
    // 履约闸引导（2026-11-12）：未确认意向先弹确认，确认后直跳投递页（后端 INTENT_REQUIRED 兜底）
    // 已提交者点进来是看已递交的标书，不再过意向闸（与提交页共用同一判定）
    if (intentGateBlocks({ intentApplicable: project?.intentApplicable, myIntentConfirmedAt }, submission)) {
      intentThenSubmitRef.current = true;
      setIntentOpen(true);
      return;
    }
    // 投递页 = 旧版表单 UI + SCCA dual-v3 内核（2026-10-14 用户裁定：恢复旧前端设计、后端走 SCCA）
    router.push(`/bids/${projectId}/submit`);
  }

  // ══ A-101 回执展示与核验（回执签署已由 dual-v3 盾签承载，mock U盾轨已下线；服务端重验签为只读）══

  /** 未签署时展开「核验负载」→ 向服务端取回执负载（以 DB 为准重建；已签署直接看存档 payload）
   *  P1-6：silent 取回——未绑定证书（确定性失败）不再弹「无法签署回执」全局 toast，改面板内解释+去绑定入口 */
  async function loadReceiptPayload() {
    if (!submission || receiptPayload || payloadLoading) return;
    setPayloadLoading(true);
    setPayloadFailed(null);
    try {
      const r = await supplierApi.getReceiptPayload(submission.id, { silent: true });
      setReceiptPayload(r.payload);
    } catch (e: any) {
      const code = e?.code ?? (e?.data as Record<string, unknown> | undefined)?.code;
      const unbound = code === "SM2_PUBLIC_KEY_MISSING" || String(e?.message ?? "").includes("未绑定");
      if (unbound) {
        setPayloadFailed("unbound"); // 确定性失败：面板解释 + 去绑定，不弹 toast、不误导为可重试
      } else {
        setPayloadFailed("retry");
        toast.error(userFacingMessage(e, "回执获取失败，请重新展开重试")); // 瞬时故障保留 toast 反馈（原全局 toast 同等语义）
      }
    }
    finally { setPayloadLoading(false); }
  }

  /** 已签署时展开「投递回执核验」→ 服务端对存档签名只读复验（A-101），面板内显示结论徽标；
   *  复验失败不弹 toast、不阻塞原文展示——徽标缺省为「暂不可用」 */
  async function loadReceiptVerify() {
    if (!submission || receiptVerify || verifying) return;
    setVerifying(true);
    try {
      const r = await supplierApi.verifyReceiptSignature(submission.id, { silent: true });
      setReceiptVerify(r);
    } catch {
      setReceiptVerifyFailed(true);
    } finally {
      setVerifying(false);
    }
  }

  async function copyReceiptText() {
    const payload = submission?.receiptSignature?.payload ?? receiptPayload;
    if (!payload) return;
    if (await copyToClipboard(JSON.stringify(payload, null, 2))) { setReceiptCopied(true); window.setTimeout(() => setReceiptCopied(false), 2000); }
    else toast.error("复制失败，请手动选择文本复制");
  }

  function fmtTime(t: string) {
    return t ? dayjs(t).format("YYYY-MM-DD HH:mm") : "—";
  }

  // 核验面板展示的负载（已签署=签名存档原文；未签署=服务端按 DB 重建）+ UTC 原文的本地时区对照
  const displayedReceiptPayload: Record<string, unknown> | null =
    submission?.receiptSignature?.payload ?? receiptPayload;
  const receivedAtLocal = displayedReceiptPayload?.receivedAt
    ? dayjs(String(displayedReceiptPayload.receivedAt)).format("YYYY-MM-DD HH:mm:ss")
    : "";
  // 时区显式标注（2026-09-14）：查看设备时区不同则对照时刻不同，标注偏移消除歧义
  const tzOffsetLabel = (() => {
    const minutes = -new Date().getTimezoneOffset();
    const sign = minutes >= 0 ? "+" : "-";
    const abs = Math.abs(minutes);
    return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  })();

  return (
    <div className="page-container">
      {loading ? (
        <LoadingBlock />
      ) : (
        <>
          <button type="button" className="neu-link back-link" onClick={() => router.push(backTo)}>
            <ArrowLeft size={14} strokeWidth={1.85} />{backLabel}
          </button>

          {error ? (
            <div className="sp-error-block">
              <div className="sp-error-icon"><TriangleAlert size={22} strokeWidth={1.75} /></div>
              <div className="sp-error-text">数据加载失败</div>
              <div className="sp-error-desc">网络或服务异常，请稍后重试</div>
              <SpButton variant="primary" onClick={loadAll}>刷新</SpButton>
            </div>
          ) : project ? (
            <>
              {/* ═══ 详情头（2026-10-19 重设计：弃 cgzxui page-hero 标题卡——实体详情页不套标题栏，
                  直接开篇：eyebrow 入口语境 + 项目名大标题 + 阶段徽标，坐在页面底色上）═══ */}
              <header className="bd-head">
                <div className="bd-eyebrow">{isListMode ? "项目机会" : "投标进展"} · 项目详情</div>
                <div className="bd-title-row">
                  <h1 className="bd-title">{project.name}</h1>
                  <span className="bd-stage" style={{ "--sc": stageMap[project.stage]?.color } as React.CSSProperties}>
                    <span className="bd-stage-dot" />
                    {stageMap[project.stage]?.label ?? project.stage}
                  </span>
                </div>
              </header>

              {/* ═══ 标题元信息行（2026-11-24 用户裁定）：项目编号 + 发布时间 + 发布单位
                  ——公告中心同款；编号自关键信息 chips 上移至此（chips 不再重复）═══ */}
              {project.announcement && (
                <div className="bd-meta">
                  {(() => {
                    const code = String(((project.announcement.metadata ?? {}) as Record<string, any>).projectCode ?? "").trim();
                    return (
                      <>
                        {code && <span>项目编号 <span className="bd-meta-code">{code}</span></span>}
                        {project.announcement.publishDate && <span>发布时间 {dayjs(project.announcement.publishDate).format("YYYY-MM-DD")}</span>}
                        {(project.announcement as any).companyName && <span>发布单位：{(project.announcement as any).companyName}</span>}
                      </>
                    );
                  })()}
                </div>
              )}

              {/* ═══ 投标操作条（2026-10-19 重设计：内容区首卡）═══
                  cgzxui：并排主/次按钮 .neu-btn-group 统一等高；状态说明常驻卡内（原藏原生 title，触屏不可见）。
                  CountdownTimer 挂载即同步服务器时钟——canSubmit 预检同源（列表路径 info-bar 隐藏时不退化本地时钟） */}
              <div className="bid-act-card">
                <span className="bid-act-note">
                  {canSubmit ? (
                    <>
                      投标截止 <strong>{dayjs(project.deadline).format("YYYY-MM-DD HH:mm")}</strong>
                      <CountdownTimer deadline={project.deadline} />
                    </>
                  ) : (
                    <>
                      <Lock size={13} strokeWidth={1.75} />
                      {!isApproved ? "供应商资料未审核通过，暂不可投标"
                        : !["DOWNLOAD", "SUBMIT"].includes(project?.stage || "") ? "项目不在投标期内（文件下载与投递阶段）"
                        : `投标截止时间已过（${dayjs(project.deadline).format("MM-DD HH:mm")} 截止）`}
                    </>
                  )}
                </span>
                <div className="neu-btn-group">
                  {project.intentApplicable && intentButton !== "hidden" && (
                    intentButton === "cancel" ? (
                      /* 开标前 24 小时前可取消（2026-12-11）；常规样式——不及「拟参与」那样强调 */
                      <button type="button" className="neu-btn-soft" onClick={() => setIntentCancelOpen(true)}>
                        取消参与
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`neu-btn-soft${intentButton === "confirm" ? " intent-cta" : ""}`}
                        disabled={intentButton === "confirmed"}
                        onClick={() => { intentThenSubmitRef.current = false; setIntentOpen(true); }}
                      >
                        {intentButton === "confirm" ? "拟参与" : "已确认参与"}
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    className="neu-btn-primary is-water"
                    disabled={!canSubmit && !submitted}
                    onClick={goToSubmit}
                  >
                    {submitted
                      ? <FileCheck size={14} strokeWidth={1.75} />
                      : canSubmit
                        ? <Upload size={14} strokeWidth={1.75} />
                        : <Lock size={14} strokeWidth={1.75} />}
                    {submitted ? `查看已投递${bidDocName}` : canSubmit ? `投递${bidDocName}` : "不可投标"}
                  </button>
                  {/* 2c: 多轮报价入口——仅谈判采购（roundMode=negotiation）；竞价采购 sealed_auction 为单轮唱标模式。
                      B4-1（2026-09-30）：加成员/参与门槛——非参与供应商点了只会看到 403 空态 */}
                  {project.roundMode === "negotiation" && (canSubmit || submission?.status === "submitted") && (
                    <button type="button" className="neu-btn-soft" onClick={() => router.push(`/bids/${projectId}/round-quote`)}>
                      <Coins size={14} strokeWidth={1.75} />多轮报价
                    </button>
                  )}
                </div>
              </div>

              {/* ═══ 阶段进度 + 指引（非列表模式）═══ */}
              {!isListMode && (
                <div className="stage-card">
                  <div className="stage-bar">
                    {STAGES.map((key, i) => (
                      <div key={key} className={`sb ${i < stageIdx ? "done" : ""} ${i === stageIdx ? "cur" : ""}`} style={{ "--sc": stageMap[key].color } as React.CSSProperties}>
                        <span className="sb-dot" /><span className="sb-lbl">{stageMap[key].label}</span>
                      </div>
                    ))}
                  </div>
                  <div className="stage-msg" style={{ "--sc": stageMap[project.stage]?.color || "var(--brand)" } as React.CSSProperties}>
                    <span className="sm-badge"><span className="sm-dot" />{stageMap[project.stage]?.label}</span>
                    <span className="sm-text">{stageMap[project.stage]?.guide(tenderDoc, bidDocName, isLegalTenderMethod(project.procurementMethod)) || ""}</span>
                  </div>
                </div>
              )}

              {/* ═══ 关键信息（非列表模式）═══ */}
              {!isListMode && (
                <div className="info-bar">
                  <span>截止<strong className={project.stage === "SUBMIT" ? "danger" : undefined}>{dayjs(project.deadline).format("MM-DD HH:mm")}</strong></span>
                  <span>
                    开标<strong>{dayjs(project.openTime).format("MM-DD HH:mm")}</strong>
                    {openDelayed && <em className="open-delayed-tag" title={`原 ${dayjs(openSnapIso).format("YYYY-MM-DD HH:mm")}`}>{openDelayedLabel}</em>}
                  </span>
                  <span>保证金<strong>{project.bondRequired && project.bondAmount ? "¥" + Number(project.bondAmount).toLocaleString() : "无"}</strong></span>
                  {showSupplierCount && <span>投标人<strong>{supplierCount} 家</strong></span>}
                  {/* A-98：服务器标准时间常显（截止预检/倒计时同源 /api/time） */}
                  <span className="ml-auto"><ServerClock /></span>
                </div>
              )}

              {/* ═══ 关键信息（2026-11-24 UI 重构：自正文卡拆出独立卡，chips 分「基本信息/时间节点」两组）═══ */}
              {metaFields.length > 0 && (
                <div className="content-card neu-card">
                  <div className="cc-card-hd">关键信息</div>
                  {(() => {
                    const base = metaFields.filter((f) => f.kind !== 'date');
                    const times = metaFields.filter((f) => f.kind === 'date');
                    const Group = ({ title, items }: { title: string; items: typeof metaFields }) => (
                      <div className="cc-meta-group">
                        <span className="cc-meta-group-hd">{title}</span>
                        <div className="cc-meta">
                          {items.map((f) => (
                            <span key={f.label} className={`cc-meta-chip ${f.kind === 'code' ? 'cc-meta-chip--code' : f.kind === 'money' ? 'cc-meta-chip--money' : f.kind === 'date' ? 'cc-meta-chip--date' : ''}`}>
                              <span className="cc-meta-label">{f.label}</span>
                              <span className="cc-meta-value">{f.value}</span>
                              {f.note && <span className="cc-meta-note">{f.note}</span>}
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                    // 两组同一行（2026-11-24 用户裁定）：组标签 + chips 横向连排，窄屏自动换行
                    return (
                      <div className="cc-meta-row">
                        {base.length > 0 && <Group title="基本信息" items={base} />}
                        {times.length > 0 && <Group title="时间节点" items={times} />}
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* ═══ 质量要求：采购端建项时填写的项目质量目标（唱标带出），项目填写了才出卡 ═══
                  「资质要求」卡已删（2026-12-07 用户裁定）：那段文字取自公告编写时的资格条件，与公告正文
                  重复——资格要求以公告正文、采购文件为准，不再单独出卡 ═══ */}
              {project.qualityRequirement && (
                <div className="content-card neu-card">
                  <div className="cc-card-hd">质量要求</div>
                  <div className="cc-conds">
                    <div className="cc-cond">
                      <p className="cc-cond-bd">{project.qualityRequirement}</p>
                    </div>
                  </div>
                </div>
              )}

              {/* ═══ 公告正文 ═══ */}
              <div className="content-card neu-card">
                <div className="cc-card-hd">公告正文</div>
                {project.announcement?.content ? (
                  <div className="cc-body" dangerouslySetInnerHTML={{ __html: normalizeAnnouncementContentHtml(project.announcement.content, project.announcement.title) }} />
                ) : (project as any).invitationLetter?.kind === "file" ? (
                  /* 无公告（谈判/邀请采购以邀请书代替）：在线预览采购邀请书 DOCX 原文 */
                  <InvitationDocxPreview
                    url={(project as any).invitationLetter.url}
                    fileName={(project as any).invitationLetter.fileName}
                  />
                ) : (project as any).invitationLetter ? (
                  /* 无邀请书文件时次级回退：RSVP 回执摘要卡 */
                  <div className="cc-invitation">
                    <div className="cc-inv-head">
                      <span className="cc-inv-badge">采购邀请书</span>
                      <span className="cc-inv-title">{(project as any).invitationLetter.title}</span>
                      {(project as any).invitationLetter.expiresAt && (
                        <span className="cc-inv-exp">
                          回执有效期至 {dayjs((project as any).invitationLetter.expiresAt).format("YYYY-MM-DD HH:mm")}
                        </span>
                      )}
                    </div>
                    {(project as any).invitationLetter.summaryFields && (
                      <div className="cc-meta">
                        {Object.entries((project as any).invitationLetter.summaryFields as Record<string, string>).map(([k, v]) => (
                          <div key={k} className="cc-meta-item">
                            <span className="cc-meta-label">{k}</span>
                            <span className="cc-meta-value">{v}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    <p className="cc-inv-note">
                      请按采购邀请书要求参与本项目；报价与文件投递以本页时间为准。
                      <HelpTip text="如需再次确认或修改回执，可从消息通知中的邀请链接进入。" className="ml-1" />
                    </p>
                  </div>
                ) : (
                  <div className="cc-empty">
                    <FileText size={20} strokeWidth={1.75} />
                    {/* 谈判采购以邀请书代替公告——空态口径区分（2026-10-19 用户裁定） */}
                    <p>{project.roundMode === "negotiation" || project.procurementMethod === "谈判采购" ? "暂无邀请书" : "暂无公告正文"}</p>
                  </div>
                )}

                {/* 公告附件（2026-10-28 用户裁定）：项目机会侧公告附件下载入口——与公告中心/
                    信息门户三端同源；后端 getBidProject 富化（url 由服务端拼公开下载端点，
                    下载闸门按公告可见性；本项目机会侧不受公示期满影响的裁定同样适用附件） */}
                {project.announcement?.attachments?.length > 0 && (
                  <div className="cc-att">
                    <div className="cc-att-hd">
                      <Paperclip size={14} strokeWidth={1.85} className="cc-att-ico" />
                      公告附件
                      <span className="cc-att-count">{project.announcement.attachments.length} 个</span>
                    </div>
                    <div className="cc-att-list">
                      {project.announcement.attachments.map((att: any) => (
                        <button
                          key={att.id}
                          type="button"
                          className="cc-att-item"
                          onClick={() => authedFileAction(att.url, "download", att.name || att.title || "附件")}
                          title={`下载 ${att.title || att.name || ""}`}
                        >
                          <FileText size={14} strokeWidth={1.75} className="cc-att-file" />
                          <span className="cc-att-name">{att.title || att.name}</span>
                          {fmtAttSize(att.size) && <span className="cc-att-size">{fmtAttSize(att.size)}</span>}
                          <Download size={14} strokeWidth={1.75} className="cc-att-dl" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* ═══ 项目结果（2026-10-23）：已完结项目的结果卡——已完成列表此前只有行级结果，
                  详情页无结果区块且进页必弹下载截止报错；现终态说明 + 结果（中标/未中标/流标） */}
              {outcome?.outcome && (
                <div className="neu-card bottom-card" style={{ gridColumn: "1 / -1" }}>
                  <div className="bc-hd flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5">
                      <Trophy size={15} strokeWidth={1.85} style={{ color: OUTCOME_META[outcome.outcome]?.cls }} />
                      项目结果
                    </span>
                    <span
                      className="rounded-full px-2.5 py-1 text-xs font-semibold"
                      style={{
                        // 文字用常规文字色（本地票 136q）：对照表里「受邀 · 未投递」是弱化色；外面那层标题行自己设了次级文字色，
                        // 去掉这一行会落到它上面，所以明写。底色照旧按结果取；标题里那个图标的色调色不动
                        color: "var(--foreground)",
                        background: `color-mix(in oklch, ${OUTCOME_META[outcome.outcome]?.cls} 12%, transparent)`,
                      }}
                    >
                      {OUTCOME_META[outcome.outcome]?.label}
                    </span>
                  </div>
                  {outcome.outcome === "ABORTED" ? (
                    <p className="cc-inv-note">该项目已流标归档，无中标结果。可前往「信息门户 → 公告」查看相关流标公告。</p>
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                      <div>
                        <p className="ov-time-label">中标金额</p>
                        <p className="font-mono font-semibold">{fmtAmount(outcome.awardAmount)}</p>
                      </div>
                      <div>
                        <p className="ov-time-label">我的名次</p>
                        <p className="font-mono font-semibold">
                          {outcome.disqualified ? `${outcome.myRank ?? "—"}（废标）` : (outcome.myRank ?? "—")}
                        </p>
                      </div>
                      <div>
                        <p className="ov-time-label">我的得分</p>
                        <p className="font-mono font-semibold">{outcome.myScore ?? "—"}</p>
                      </div>
                      <div>
                        <p className="ov-time-label">我的报价</p>
                        <p className="font-mono font-semibold">{fmtAmount(outcome.myBidPrice)}</p>
                      </div>
                      <div>
                        <p className="ov-time-label">投递 / 完结</p>
                        <p className="font-mono font-semibold">
                          {outcome.submittedAt ? dayjs(outcome.submittedAt).format("YYYY-MM-DD") : "—"}
                          {outcome.completedAt ? ` / ${dayjs(outcome.completedAt).format("YYYY-MM-DD")}` : ""}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ═══ 招标文件 + 书面交流 ═══
                  B2-1（2026-09-30）：不再按 isListMode 隐藏——「项目机会」列表与工作台均
                  带 ?from=list 进入，首次投标的供应商正是在这条主路径上需要下载采购文件、
                  发起澄清提问（后端提问闸恰要求「已获取招标文件」）；此前整块隐藏 = 主路径
                  断头。紧凑模式下仅保留阶段条/关键信息的隐藏。 */}
              {
                <div className="bottom-grid">
                  {/* 招标文件（谈判采购：走谈判配置变体——窗口/下载模式/文件数；其余走公告 BidDocument） */}
                  <div className="neu-card bottom-card">
                    <div className="bc-hd">{tenderDoc}</div>
                    {nego ? (
                      <>
                        <div className="bdoc">
                          <Lock size={14} strokeWidth={1.75} className="bdoc-icon" />
                          <span className="bdoc-name">谈判采购文件（共 {nego.fileCount} 个）</span>
                        </div>
                        <div className="bdoc-acts">
                          {nego.acquireStartTime && nego.acquireEndTime && (
                            <p className="cq-desc !mb-0">
                              获取窗口：{dayjs(nego.acquireStartTime).format("YYYY-MM-DD HH:mm")} ~ {dayjs(nego.acquireEndTime).format("YYYY-MM-DD HH:mm")}
                            </p>
                          )}
                          {negoWinState === "before" && <BAlert type="info" title="采购文件获取尚未开始，请于窗口开启后下载" />}
                          {negoWinState === "after" && <BAlert type="warning" title="采购文件获取已截止" />}
                          <SpButton
                            variant="primary"
                            icon={Download}
                            disabled={negoWinState !== "open" || negoLoading}
                            onClick={doDownloadNegotiation}
                          >
                            {negoLoading ? "下载中…" : negoWinState === "open" ? `下载采购文件（${nego.fileCount}）` : "暂不可下载"}
                          </SpButton>
                        </div>
                      </>
                    ) : bidDoc ? (
                      <>
                        <div className="bdoc">
                          <Lock size={14} strokeWidth={1.75} className="bdoc-icon" />
                          <span className="bdoc-name">{bidDoc.title}</span>
                        </div>
                        <div className="bdoc-acts">
                          {!bidDoc.eligible ? (
                            <BAlert type="error" title={"无法下载：" + bidDoc.reason} />
                          ) : (
                            <>
                              {bidDoc.needPayment && <BAlert type="warning" title="需付费下载" />}
                              {!bidDoc.needPayment && bidDoc.requirePayment && !bidDoc.paid && <BAlert type="info" title="付款凭证已提交，等待确认" />}
                              {bidDoc.needPayment && <SpButton variant="soft" onClick={() => setPayDialog(true)}>提交付款凭证</SpButton>}
                              {bidDoc.needPassword && <BAlert type="warning" title="需输入下载密码" />}
                              {bidDoc.needPassword && <SpButton variant="soft" onClick={() => setPwdDialog(true)}>输入下载密码</SpButton>}
                              {bidDoc.canDownload && (
                                <SpButton variant="primary" disabled={downloading} icon={Download} onClick={doDownload}>下载{tenderDoc}</SpButton>
                              )}
                            </>
                          )}
                        </div>
                      </>
                    ) : bidDocLoading ? (
                      <LoadingBlock />
                    ) : (
                      <div className="bc-empty">{bidDocError ? `采购文件不可获取：${bidDocError}` : "暂无采购文件"}</div>
                    )}
                  </div>

                  {/* 澄清说明（投标阶段只读；评标中寻址本司的澄清经「评标澄清答复」在线签名答复，A-143） */}
                  <div className="neu-card bottom-card">
                    <div className="bc-hd flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5">澄清说明</span>
                      {["EVALUATING", "ARCHIVED"].includes(project.stage) && (
                        <Link href={`/bids/${projectId}/clarifications`} className="b-tag b-tag--warning">
                          评标澄清答复
                        </Link>
                      )}
                    </div>
                    {notice ? (
                      <div className="cq-notice" dangerouslySetInnerHTML={{ __html: notice }} />
                    ) : (
                      <p className="cq-desc">如需获取信息，请按{tenderDoc}载明的方式联系项目联系人（电话或书面来函）。</p>
                    )}
                    {objectionContact && (
                      <div className="cq-notice mt-2 rounded-[12px] px-3 py-2.5" style={{ background: 'color-mix(in oklch, var(--accent, #064ea2) 6%, transparent)' }}>
                        <span className="mr-1.5 text-[12px] font-bold" style={{ color: 'var(--accent, #064ea2)' }}>异议联系方式</span>
                        <div className="mt-1 text-[13px] leading-relaxed text-[var(--foreground)]" dangerouslySetInnerHTML={{ __html: objectionContact }} />
                      </div>
                    )}
                    {project.clarifications?.length ? (
                      <div className="cq-list">
                        {project.clarifications.map((c: any) => (
                          <div key={c.id} className="cq-item">
                            <div className="cq-head">
                              <span className={`b-tag ${c.type === "question" ? "b-tag--info" : "b-tag--warning"}`}>{c.type === "question" ? "提问" : "澄清"}</span>
                              <span className="cq-issuer">{c.issuer}</span>
                              <span className="cq-time">{dayjs(c.createdAt).format("MM-DD HH:mm")}</span>
                            </div>
                            <div className="cq-text">{c.question}</div>
                            {c.reply && (
                              <div className="cq-reply"><span className="b-tag b-tag--success">回复</span><span>{c.reply}</span></div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="bc-empty">暂无澄清记录</div>
                    )}
                  </div>

                  {/* W1（A-80~86）：澄清与修改——提问 + 澄清文件下载（区别于上方评标澄清只读区）；
                      未投递时右侧投标回执不渲染，本卡横跨整行（提问框与问答列表放开宽度） */}
                  <TenderClarificationCard
                    projectId={projectId}
                    stage={project?.stage}
                    deadline={project?.deadline}
                    procurementMethod={project?.procurementMethod}
                    className={submission?.status === "submitted" ? undefined : "col-span-full"}
                  />

                  {/* ═══ 投标回执（A-101）：已递交后查看编号/递交时间/签名状态；未签署时经 dual-v3 盾签补签（CaReceiptSignButton）═══ */}
                  {submission?.status === "submitted" && (
                    <div className="neu-card bottom-card">
                      <div className="bc-hd flex items-center justify-between">
                        <span className="inline-flex items-center gap-1.5">投标回执</span>
                        {submission.receiptSignature ? (
                          <span className="b-tag b-tag--success">已电子签名</span>
                        ) : (
                          <>
                            <span className="b-tag b-tag--warning">未签署</span>
                            <CaReceiptSignButton
                              projectId={projectId}
                              submissionId={submission.id}
                              onSigned={() => reloadSubmission()}
                            />
                          </>
                        )}
                      </div>
                      <div className="cc-meta mb-3">
                        <div className="cc-meta-item">
                          <span className="cc-meta-label">回执编号</span>
                          <span className="cc-meta-value mono">{submission.receiptNo || "待生成"}</span>
                        </div>
                        <div className="cc-meta-item">
                          <span className="cc-meta-label">投递时间</span>
                          <span className="cc-meta-value strong">{fmtTime(submission.submittedAt)}</span>
                        </div>
                        {/* 服务端权威提交时间（审计信任锚点）：与递交时间同源同刻，显性化防争议——争议时以本列为准 */}
                        <div className="cc-meta-item">
                          <span className="cc-meta-label">平台确认时间</span>
                          <span className="cc-meta-value mono">
                            {submission.serverSubmittedAt ? fmtTime(submission.serverSubmittedAt) : "—"}
                          </span>
                        </div>
                      </div>
                      {submission.receiptSignature && (
                        <div className="cq-sig">
                          <Lock size={12} strokeWidth={1.75} />
                          签名算法 {submission.receiptSignature.algorithm ?? "SM2/SM3"}
                          {submission.receiptSignature.verifiedAt
                            ? ` · 存档时已验签 ${dayjs(submission.receiptSignature.verifiedAt).format("YYYY-MM-DD HH:mm")}`
                            : ""}
                        </div>
                      )}
                      {/* 回执负载核验：已签署看签署存档 payload + 服务端重验签徽标；未签署展开时向服务端取（以 DB 为准重建） */}
                      <details
                        className="ov-notif"
                        onToggle={(e) => {
                          if (!e.currentTarget.open) return;
                          if (submission.receiptSignature) void loadReceiptVerify();
                          else void loadReceiptPayload();
                        }}
                      >
                        <summary>投递回执核验</summary>
                        <div className="ov-notif-body font-mono !text-xs !whitespace-pre-wrap">
                          {displayedReceiptPayload && (
                            <>
                              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 !whitespace-normal">
                                <span className="opacity-[0.72]">
                                  {submission.receiptSignature
                                    ? "以下为投递回执的存档原文（已由贵司 U盾签名）："
                                    : "以下为按平台记录重建的回执内容（尚未签署）："}
                                </span>
                              </div>
                              <div className="mb-1.5 flex flex-wrap items-center gap-2 !whitespace-normal">
                                {submission.receiptSignature && (
                                  verifying ? (
                                    <span className="b-tag b-tag--info">重验签中…</span>
                                  ) : receiptVerify ? (
                                    receiptVerify.verified ? (
                                      <span className="b-tag b-tag--success">重验签通过</span>
                                    ) : receiptVerify.reason === "SM2_PUBLIC_KEY_MISSING" ? (
                                      <span className="b-tag b-tag--warning">当前证书与签署时不一致，无法复验</span>
                                    ) : (
                                      <span className="b-tag b-tag--danger">重验签未通过（存档与签名不符）</span>
                                    )
                                  ) : receiptVerifyFailed ? (
                                    <span className="b-tag b-tag--info">重验签暂不可用（原文展示不受影响）</span>
                                  ) : null
                                )}
                                {receivedAtLocal && (
                                  <span className="opacity-[0.72]">receivedAt（本地时区 {tzOffsetLabel}）：{receivedAtLocal}</span>
                                )}
                              </div>
                            </>
                          )}
                          {displayedReceiptPayload
                            ? JSON.stringify(displayedReceiptPayload, null, 2)
                              : payloadLoading ? "正在获取回执信息…"
                            : payloadFailed === "unbound" ? (
                              <div className="!whitespace-normal">
                                <div>回执获取失败：尚未绑定 U盾 数字证书。</div>
                                <div className="mt-2">
                                  <SpButton variant="primary" icon={KeyRound} onClick={() => router.push("/profile/ukey")}>
                                    去绑定 U盾
                                  </SpButton>
                                </div>
                              </div>
                            )
                            : payloadFailed === "retry" ? "回执获取失败，请重新展开重试"
                            : "展开后获取投递回执的存档信息"}
                          {displayedReceiptPayload && (
                            <>
                              <div className="mt-1.5 flex justify-end !whitespace-normal">
                                <SpButton variant="xs" icon={receiptCopied ? Check : Copy} onClick={copyReceiptText}>
                                  {receiptCopied ? "已复制" : "复制原文"}
                                </SpButton>
                              </div>
                              <div className="mt-1 !whitespace-normal opacity-[0.62]">
                                字段对照：projectId 是本项目编号，supplierId 是贵司的平台标识，filesCommit 是所投递{bidDocName}的校验值（SHA-256），submissionId 对应回执编号 {submission.receiptNo || "—"}
                              </div>
                            </>
                          )}
                        </div>
                      </details>
                    </div>
                  )}
                </div>
              }
            </>
          ) : <ProjectNotFound onGoToList={() => router.push(PROJECT_LIST_HREF)} />}
        </>
      )}

      {/* 付款凭证弹窗 */}
      <SpDialog open={payDialog} onClose={() => setPayDialog(false)} title="提交付款凭证" width={420}
        footer={
          <>
            <SpButton variant="soft" onClick={() => setPayDialog(false)}>取消</SpButton>
            <SpButton variant="primary" loading={paying} onClick={doPay}>提交</SpButton>
          </>
        }
      >
        <div className="b-dialog-field">
          <span>付款凭证/流水号</span>
          <SpInput value={paymentRef} onChange={(e) => setPaymentRef(e.target.value)} placeholder="如：银行流水号" />
        </div>
      </SpDialog>

      {/* 谈判采购文件解密下载密码弹窗（2026-11-05） */}
      <NegoPasswordDialog open={negoPwdOpen} busy={negoLoading}
        onClose={() => { setNegoPwdOpen(false); setNegoPending(null); }}
        onConfirm={doDownloadNegotiationWithPwd} />

      {/* 下载密码弹窗 */}
      <SpDialog open={pwdDialog} onClose={() => setPwdDialog(false)} title="输入下载密码" width={380}
        footer={
          <>
            <SpButton variant="soft" onClick={() => setPwdDialog(false)}>取消</SpButton>
            <SpButton
              variant="primary"
              onClick={() => {
                setPwdDialog(false);
                doDownload();
              }}
            >
              确认下载
            </SpButton>
          </>
        }
      >
        <div className="b-dialog-field">
          <span>下载密码</span>
          <SpInput value={decryptPwd} maxLength={10} onChange={(e) => setDecryptPwd(e.target.value)} placeholder="请输入6位下载密码" />
        </div>
      </SpDialog>

      {/* 拟参与确认弹窗（2026-11-12）：goToSubmit 拦截与操作条按钮共用 */}
      <BidIntentDialog
        open={intentOpen}
        projectId={projectId}
        projectName={project?.name}
        procurementMethod={project?.procurementMethod}
        onClose={() => { setIntentOpen(false); intentThenSubmitRef.current = false; }}
        onConfirmed={({ confirmedAt, ...intent }) => {
          setIntentLive({ ...intent, confirmedAt });
          if (intentThenSubmitRef.current) {
            intentThenSubmitRef.current = false;
            router.push(`/bids/${projectId}/submit`);
          }
        }}
      />
      {/* 取消参与弹窗（2026-12-11）：开标前 24 小时前可取消 */}
      <BidIntentCancelDialog
        open={intentCancelOpen}
        projectId={projectId}
        projectName={project?.name}
        procurementMethod={project?.procurementMethod}
        deadlinePassed={!!project?.deadline && new Date(project.deadline).getTime() <= serverNowMs()}
        onClose={() => setIntentCancelOpen(false)}
        // 取消后回到未确认：能否重新确认看接口返回（截标前可以）
        onCancelled={(state) =>
          setIntentLive({ intentConfirmable: state.intentConfirmable, intentCancellable: false, intentCancelDeadline: null, confirmedAt: null })}
      />
    </div>
  );
}

/** 项目详情 + 采购文件下载（useSearchParams 需 Suspense 包裹） */
export default function BidDetailPage() {
  return (
    <Suspense fallback={<LoadingBlock />}>
      <BidDetailInner />
    </Suspense>
  );
}
