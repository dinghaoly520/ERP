/* =================================================================
   submitted-bid-summary — 投标提交页「已提交」只读摘要（禅道 #136）
   直接提交时报价、工期、质量承诺随标书由 U 盾加密封存，投递行上没有这三项文字；
   已提交状态不再渲染空表单，改为：回执信息 + 已加密文件 + 封存说明 + 撤回指引。
   纯展示、不调接口——数据来自读投递记录的接口（回执编号由接口并入，文件大小取自信封）。
   投递行上若有文字（提交前存过的草稿，或开标解密后的回写）也不回显：前者可能与实际
   封存内容不一致，后者只在开标后才有——都不当作「已提交的报价」给人看。
   只用于双信封轨的投递（信封版本非空，见 isSealedSubmission）。
   ================================================================= */
"use client";
import dayjs from "dayjs";
import { CircleCheck, FileLock2, Info, TriangleAlert } from "lucide-react";
import { bidDocumentLabel, isLegalTenderMethod } from '@water-erp/shared';
import { SpButton } from "@/components/ui";

export interface SubmittedFile { role: string; label: string; plainBytes: number | null }

/** 读投递记录接口返回里本摘要用到的字段（接口原样返回整行，其余字段不关心） */
export interface SubmittedBidRecord {
  status?: string;
  revision?: number;
  /** 信封版本：dual-v2 / dual-v3；旧轨存量行为空 */
  envelopeVersion?: string | null;
  submittedAt?: string | null;
  serverSubmittedAt?: string | null;
  receiptNo?: string | null;
  envelope?: unknown;
  /** 行上的文字：提交前存过的草稿，或开标解密后的回写——本摘要不回显 */
  bidPrice?: string | null;
  deliveryPeriod?: string | null;
  qualityCommitment?: string | null;
  customFields?: Record<string, string> | null;
}

/** 这条投递要不要用只读摘要：只看双信封轨的已提交投递（信封版本非空——与后端「无信封版本=旧轨」同口径）。
 *  旧轨存量行的报价/工期/质量承诺就存在投递行上，提交页沿用原表单回显——换成摘要会把人自己
 *  填的内容藏起来，还错说成「已随标书加密」。 */
export function isSealedSubmission(submission: SubmittedBidRecord | null | undefined): boolean {
  return submission?.status === "submitted" && !!submission.envelopeVersion;
}

/** 「确认参与意向」闸要不要拦（提交页与项目详情页共用）：未确认意向的不能投递；
 *  已提交者进提交页只是看只读摘要，不拦——意向闸 2026-11-12 才上线，此前递交的投递没有意向记录，
 *  截止后也补确认不了，拦了就是个进不去的按钮。 */
export function intentGateBlocks(
  project: { intentApplicable?: boolean; myIntentConfirmedAt?: string | null } | null | undefined,
  submission: SubmittedBidRecord | null | undefined,
): boolean {
  return !!project?.intentApplicable && !project.myIntentConfirmedAt && submission?.status !== "submitted";
}

/** 信封里的文件角色 → 提交表单上的叫法。
 *  信封只记角色、不记原文件名和上传栏目：拆分上传时没传投标函的话，「其他材料」也归到
 *  coverLetter 这一个角色，所以这一格两种叫法都写上，不说成人家没传过的「投标函」。 */
const ROLE_LABEL: Record<string, string> = {
  technical: "响应文件", business: "商务文件", coverLetter: "投标函/其他材料", bond: "保证金凭证",
};
const ROLE_ORDER: string[] = ["technical", "business", "coverLetter", "bond"];

/** 已加密上传的文件：信封 files 以角色为键，plainBytes 是原文件大小。没有信封的存量投递返回空 */
export function summarizeSubmittedFiles(envelope: unknown, procurementMethod?: string | null): SubmittedFile[] {
  const files = (envelope as { files?: unknown } | null | undefined)?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return [];
  const byRole = files as Record<string, { plainBytes?: unknown } | null | undefined>;
  const techLabel = isLegalTenderMethod(procurementMethod) ? "标书文件" : "响应文件";
  const order = (role: string) => {
    const i = ROLE_ORDER.indexOf(role);
    return i < 0 ? ROLE_ORDER.length : i;
  };
  return Object.keys(byRole)
    .sort((a, b) => order(a) - order(b))
    .map((role) => {
      const plainBytes = byRole[role]?.plainBytes;
      const label = role === "technical" ? techLabel : (ROLE_LABEL[role] ?? role);
      return { role, label, plainBytes: typeof plainBytes === "number" ? plainBytes : null };
    });
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fmtTime(t?: string | null): string {
  return t ? dayjs(t).format("YYYY-MM-DD HH:mm") : "—";
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="ov-time-label">{label}</p>
      <p className="font-mono font-semibold">{children}</p>
    </div>
  );
}

/** 与提交页 BAlert 同款样式的提示条（BAlert 定义在页面文件里，页面文件不能导出别的名字）。
 *  多带一个「正文可读」修饰类：四色调的正文色是给图标和短标题用的，整句正文用它对比度
 *  不到 WCAG AA；修饰类把正文换成常规文字色，图标仍是色调色（规则在 styles/pages/bids.css）。 */
function Notice({ type, icon: Icon, children }: {
  type: "info" | "warning";
  icon: typeof Info;
  children: React.ReactNode;
}) {
  return (
    <div className={`b-alert b-alert--${type} b-alert--readable mt-4`}>
      <span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>
      <div className="b-alert-body">{children}</div>
    </div>
  );
}

export function SubmittedBidSummary({ submission, deadline, nowMs, procurementMethod, onBackToDetail, onGoMyBids }: {
  /** 读投递记录接口的返回（只用到 SubmittedBidRecord 里的字段） */
  submission: SubmittedBidRecord | null | undefined;
  /** 项目投标截止时间；拿不到时不就「是否已截止」下结论 */
  deadline?: string | null;
  nowMs: number;
  /** 项目采购方式：标书／响应文件按它取词；拿不到按「响应文件」 */
  procurementMethod?: string | null;
  onBackToDetail: () => void;
  onGoMyBids: () => void;
}) {
  const files = summarizeSubmittedFiles(submission?.envelope, procurementMethod);
  const version = typeof submission?.revision === "number" ? submission.revision : 0;
  const deadlineMs = deadline ? new Date(deadline).getTime() : NaN;
  const beforeDeadline = Number.isFinite(deadlineMs) ? deadlineMs > nowMs : null;
  const docLabel = bidDocumentLabel(procurementMethod);

  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="回执编号">{submission?.receiptNo || "待生成"}</Fact>
        <Fact label="投递时间">{fmtTime(submission?.submittedAt)}</Fact>
        <Fact label="平台确认时间">{fmtTime(submission?.serverSubmittedAt)}</Fact>
        {version >= 1 && <Fact label="版本号">第 {version} 版</Fact>}
      </div>

      {files.length > 0 && (
        <>
          <p className="ov-time-label mt-5">已加密上传的文件</p>
          <div className="preflight-list mb-4">
            {files.map((f) => (
              <div key={f.role} className="preflight-item">
                <span className="preflight-icon green"><CircleCheck size={14} strokeWidth={2} /></span>
                <div className="preflight-text">
                  <span className="preflight-label">{f.label}</span>
                  <span className="preflight-detail">
                    {f.plainBytes != null ? `原文件大小 ${formatSize(f.plainBytes)}` : "已加密上传"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <Notice type="info" icon={FileLock2}>
        投标报价、交货/工期、质量承诺已随{docLabel}一起由贵司 U盾 加密投递，开标解密前不在页面显示。
      </Notice>
      {beforeDeadline === true && (
        <Notice type="warning" icon={TriangleAlert}>
          如需修改，请在投标截止（{fmtTime(deadline)}）前到「我的投标」撤回后重新投递。
        </Notice>
      )}
      {beforeDeadline === false && (
        <Notice type="info" icon={Info}>投标截止时间已过，{docLabel}不能再修改或撤回。</Notice>
      )}

      <div className="submit-actions">
        {beforeDeadline !== false && <SpButton onClick={onGoMyBids}>前往我的投标</SpButton>}
        <SpButton onClick={onBackToDetail}>返回项目详情</SpButton>
      </div>
    </div>
  );
}
