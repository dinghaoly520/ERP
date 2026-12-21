"use client";

import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import dayjs from "dayjs";
import type { LucideIcon } from "lucide-react";
import {
  ArrowRight,
  CircleCheck,
  CloudUpload,
  FileText,
  Folder,
  Lock,
  Medal,
  MoreHorizontal,
  Paperclip,
  Plus,
  Stamp,
  Sun,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { supplierApi } from "@/lib/api/supplier";
import { useConfirm } from "@/components/use-confirm";
import { uploadFile, type FileAssetResponse } from "@/lib/api/upload";
import { cn } from "@/lib/utils";
import { SpButton } from "@/components/ui";
import "@/styles/pages/profile.css";

import { QUAL_TYPE_OPTIONS, qualTypeSelectOptions, CREDIT_REQUIRED_QUAL_TYPES, CREDIT_OPTIONAL_QUAL_TYPES, CREDIT_QUAL_TYPES } from "@/constants/supplier";
import { RegSearchSelect } from '@/components/registration/unit-search-select';

/* ═══ 资质类型（B3-1：收敛至 constants/supplier 单一来源，三处口径一致）═══ */
export const QUAL_TYPES = [...QUAL_TYPE_OPTIONS];

/** 入驻必传材料（B4-2）：后端删除保护同款——前端直接不渲染删除按钮。
 *  2026-12-10 企业信用步的信用中国截图/纳税证明/社保缴纳证明同款纳入（词表取 constants 单源） */
export const REQUIRED_QUAL_TYPES = new Set(["营业执照", "法定代表人身份证", ...CREDIT_REQUIRED_QUAL_TYPES]);

/** 企业信用材料判定（2026-12-18 拆分，与注册向导步骤划分同构）：五类信用行归「企业信用」
 *  分区，其余留「资质信息」——企业信息页分段、变更弹窗页签与 :3005 详情页同口径 */
export const isCreditQual = (q: { type: string }) => CREDIT_QUAL_TYPES.includes(q.type);

/** text＝类型名文字色（136v：value 与浅令牌同值的两类白底 2.55/3.15:1，文字另取深色）；
 *  缺省回落 value（达标类与 danger/中性兜底不 text 化——danger 族按 136s 裁定范围外、
 *  中性兜底 oklch(0.6 0.02 258)=3.94 属灰域另票）。dot 图标与进度条底色仍走 value。 */
export type QualTypeMeta = { token: string; value: string; text?: string; icon: LucideIcon };
const QUAL_TYPE_TOKENS: Record<string, QualTypeMeta> = {
  营业执照: { token: "var(--brand)", value: "oklch(0.5 0.16 258)", icon: Stamp },
  资质证书: { token: "var(--brand-deep)", value: "oklch(0.42 0.16 258)", icon: Medal },
  安全生产许可证: { token: "var(--warning)", value: "oklch(0.72 0.15 72)", text: "var(--warning-text)", icon: Lock },
  质量管理体系认证: { token: "var(--success)", value: "oklch(0.64 0.15 152)", text: "var(--success-text)", icon: CircleCheck },
  环境管理体系认证: { token: "var(--water)", value: "oklch(0.5 0.12 175)", icon: Sun },
  职业健康安全管理体系认证: { token: "var(--danger)", value: "oklch(0.62 0.21 27)", icon: UserRound },
  // 2026-12-10 词表扩容后新增类型走中性兜底；高新技术企业证书为最常用新类型，单列配色
  高新技术企业证书: { token: "var(--brand)", value: "oklch(0.5 0.16 258)", icon: Medal },
};
export function qualTypeMeta(t: string): QualTypeMeta {
  // 136y：兜底灰加深到 fg-2 本体（白底 6.82:1）——原 oklch(0.6 0.02 258) 3.94:1 且压过 CSS 自己的 var(--muted-foreground) 兜底；灰仍是灰（同 0.025 色度家族）
  return QUAL_TYPE_TOKENS[t] || { token: "var(--muted-foreground)", value: "oklch(0.47 0.025 258)", icon: MoreHorizontal };
}

/* ═══ 状态 / 有效期 / 文件名辅助 ═══ */
export function qualStatusInfo(q: any): { label: string; cls: string } {
  if (!q.validTo) return { label: "长期有效", cls: "approved" };
  const diff = (new Date(q.validTo).getTime() - Date.now()) / 86400000;
  if (diff < 0) return { label: "已过期", cls: "rejected" };
  if (diff < 30) return { label: "即将过期", cls: "pending" };
  return { label: "有效", cls: "approved" };
}

export function qualExpiryPct(q: any): number {
  if (!q.validFrom || !q.validTo) return 100;
  const total = new Date(q.validTo).getTime() - new Date(q.validFrom).getTime();
  const remaining = new Date(q.validTo).getTime() - Date.now();
  return Math.max(0, Math.min(100, Math.round((remaining / total) * 100)));
}

export function qualExtractFileName(url: string): string {
  if (!url) return "";
  const m = url.match(/\/([^/]+\.\w{2,5})$/i);
  if (m) return m[1];
  return "附件文件";
}

export function formatSize(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

/* ═══ 证照健康度（qHealth / qTone / qRingDash）═══ */
export function qualHealthSummary(quals: any[]) {
  let valid = 0, expiring = 0, expired = 0, longTerm = 0;
  const now = Date.now();
  quals.forEach((q) => {
    if (!q.validTo) { longTerm++; return; }
    const diff = (new Date(q.validTo).getTime() - now) / 86400000;
    if (diff < 0) expired++;
    else if (diff < 30) expiring++;
    else valid++;
  });
  const score = quals.length > 0 ? Math.round(((valid + longTerm) / quals.length) * 100) : 0;
  return { total: quals.length, valid, expiring, expired, longTerm, healthScore: score };
}

export function qualHealthTone(quals: any[]) {
  const s = qualHealthSummary(quals);
  // color 喂环弧 stroke 与 --c；text 喂 --ct（结论句文字，136v 深色令牌——浅令牌作 14px/800 文字 2.44–3.01:1）；
  // danger 族按 136s 裁定仍范围外（红色语义待统一另票）
  if (s.expired > 0) return { color: "var(--danger)", text: "var(--danger)", label: "有证照过期，请尽快更新" };
  if (s.expiring > 0) return { color: "var(--warning)", text: "var(--warning-text)", label: "有证照即将过期" };
  return { color: "var(--success)", text: "var(--success-text)", label: "所有证照状态良好" };
}

export function qualRingDash(quals: any[]): string {
  const r = 2 * Math.PI * 34;
  const d = (r * qualHealthSummary(quals).healthScore) / 100;
  return `${d} ${r - d}`;
}

/* ═══ 资质卡片（2026-12-18 拆分时从 QualsTab 内联抽出）：「资质信息」与「企业信用」
   两分区共用同一份卡片渲染，不另写一套 ═══ */
function QualCard({ q, onDelete }: { q: any; onDelete: (id: string) => void }) {
  const meta = qualTypeMeta(q.type);
  const TypeIcon = meta.icon;
  return (
    <article className="qual-card">
      <div className="qual-card-head">
        <div className="qual-card-head-left" style={{ "--c": meta.value, "--ct": meta.text } as React.CSSProperties}>
          <span className="qual-type-dot"><TypeIcon size={12} /></span>
          <span className="qual-type-label">{q.type}</span>
        </div>
        <div className="qual-card-head-right">
          <span className={cn("qual-status-badge", qualStatusInfo(q).cls)}>{qualStatusInfo(q).label}</span>
          {!REQUIRED_QUAL_TYPES.has(q.type) && (
            <button type="button" className="neu-btn-xs qual-delete-btn" onClick={() => onDelete(q.id)} title="删除">
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>
      <h3 className="qual-name">{q.name}</h3>
      {q.validFrom ? (
        <div className="qual-timeline">
          <div className="qual-timeline-bar">
            <div
              className="qual-timeline-fill"
              style={{
                width: q.validTo ? `${qualExpiryPct(q)}%` : "100%",
                "--c": meta.value,
                opacity: 0.35 + (qualExpiryPct(q) / 100) * 0.65,
              } as React.CSSProperties}
            />
          </div>
          <div className="qual-timeline-labels">
            <span className="qual-timeline-date">{dayjs(q.validFrom).format("YYYY-MM-DD")}</span>
            {q.validTo
              ? <span className="qual-timeline-date">{dayjs(q.validTo).format("YYYY-MM-DD")}</span>
              : <span className="qual-timeline-date qual-timeline-date--inf">长期</span>}
          </div>
        </div>
      ) : (
        <div className="qual-timeline qual-timeline--longterm"><span className="qual-timeline-label">长期有效</span></div>
      )}
      {q.fileUrl ? (
        <div className="qual-file-row" onClick={() => window.open(q.fileUrl, "_blank", "noopener")}>
          <span className="qual-file-icon"><FileText size={16} /></span>
          <span className="qual-file-name">{qualExtractFileName(q.fileUrl)}</span>
          <span className="qual-file-cta">查看</span>
        </div>
      ) : (
        <div className="qual-file-row qual-file-row--empty">
          <span className="qual-file-icon qual-file-icon--muted"><FileText size={14} /></span>
          <span className="qual-file-name qual-file-name--muted">暂未上传附件</span>
        </div>
      )}
      {/* 附加材料（注册 2.0：attachments [{name,url}]） */}
      {Array.isArray(q.attachments) && q.attachments.length > 0 && (
        <div className="qual-attach">
          <span className="qual-attach-label">附加材料</span>
          {q.attachments.map((a: { name?: string; url?: string }, i: number) => (
            a.url ? (
              <a
                key={`att-${i}`}
                className="qual-attach-link"
                href={a.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                <Paperclip size={13} />
                <span>{a.name || `附件${i + 1}`}</span>
              </a>
            ) : null
          ))}
        </div>
      )}
    </article>
  );
}

/* ═══ 资质与证照 Tab（CompanyInfo 内联版 — 健康面板 + 卡片 + 空态）═══ */
export function QualsTab({ qualifications, onDelete, onAdd }: {
  qualifications: any[];
  onDelete: (id: string) => void;
  /** 直接添加入口（不传则不渲染）：保存后立即生效，与变更弹窗里的添加同一条路 */
  onAdd?: () => void;
}) {
  const qHealth = qualHealthSummary(qualifications);
  const qTone = qualHealthTone(qualifications);

  return (
    <>
      {/* 直接添加入口（2026-12-10 全链路核验补）：此前只有「申请资料变更」弹窗里有，
          空态却写着「点击上方「添加资质」按钮」；联系人 tab 本就有直接入口，两者对齐 */}
      {onAdd && (
        <div className="mb-3">
          <SpButton variant="primary" water icon={Plus} className="!h-[38px] !px-5" onClick={onAdd}>添加资质</SpButton>
        </div>
      )}
      {qHealth.total > 0 && (
        /* 健康面板（2026-10-28 重构）：环 + 状态语引导块 ‖ 四枚 KPI 瓷片（:3005 page-hero
           同语言）——此前「小环 + 一排 21px chips + 一行小字」在大横条里信息密度失衡 */
        <div className="qual-health-dashboard">
          <div className="qual-health-lead">
            <div className="qual-health-ring">
              <svg width="80" height="80" viewBox="0 0 80 80">
                <circle cx="40" cy="40" r="34" fill="none" stroke="var(--hairline)" strokeWidth="6" />
                <circle
                  cx="40" cy="40" r="34" fill="none"
                  stroke={qTone.text ?? qTone.color} strokeWidth="6" strokeLinecap="round" /* 136y：环弧取深色档过非文字 3:1（warning 态原 2.55）——text 三态 danger 4.03/warning-text 7.27/success-text 7.04（白底） */
                  strokeDasharray={qualRingDash(qualifications)}
                  transform="rotate(-90 40 40)"
                  className="qual-health-ring-arc"
                />
              </svg>
              <span className="qual-health-score">{qHealth.healthScore}%</span>
            </div>
            <div className="qual-health-lead-text">
              <span className="qual-health-lead-label">证照健康</span>
              <span className="qual-health-message" style={{ "--c": qTone.color, "--ct": qTone.text } as React.CSSProperties}>
                {qTone.label}
              </span>
            </div>
          </div>
          <div className="qual-health-kpis">
            <div className="kpi-card qual-kpi">
              <span className="kpi-card__label"><i className="qual-kpi-dot qual-kpi-dot--success" />有效</span>
              <span className="kpi-card__value qual-kpi__value--success">{qHealth.valid}</span>
            </div>
            <div className="kpi-card qual-kpi">
              <span className="kpi-card__label"><i className="qual-kpi-dot qual-kpi-dot--brand" />长期</span>
              <span className="kpi-card__value qual-kpi__value--brand">{qHealth.longTerm}</span>
            </div>
            <div className="kpi-card qual-kpi">
              <span className="kpi-card__label"><i className="qual-kpi-dot qual-kpi-dot--warning" />即将过期</span>
              <span className="kpi-card__value qual-kpi__value--warning">{qHealth.expiring}</span>
            </div>
            <div className="kpi-card qual-kpi">
              <span className="kpi-card__label"><i className="qual-kpi-dot qual-kpi-dot--danger" />已过期</span>
              <span className="kpi-card__value qual-kpi__value--danger">{qHealth.expired}</span>
            </div>
          </div>
        </div>
      )}
      {qualifications.length > 0 ? (
        <div className="qual-grid">
          {qualifications.map((q) => <QualCard key={q.id} q={q} onDelete={onDelete} />)}
        </div>
      ) : (
        <div className="qual-empty">
          <div className="sp-empty-icon"><Folder size={22} strokeWidth={1.75} /></div>
          <p className="qual-empty-title">暂无资质材料</p>
          <p className="qual-empty-desc">点击上方「添加资质」按钮，上传企业资质证照</p>
        </div>
      )}
    </>
  );
}

/* ═══ 企业信用分区（2026-12-18 拆分，注册第 5 步同构）：社保参保人数随材料出在本节
   ——注册填报时它就在企业信用这一步（修改走「申请资料变更 → 基本资料」的变更审批）═══ */
export function CreditQualsTab({ qualifications, headcount, onDelete, onAdd }: {
  qualifications: any[];
  /** 社保参保人数（存量供应商未填为 null，显示 —） */
  headcount?: number | null;
  onDelete: (id: string) => void;
  onAdd?: () => void;
}) {
  return (
    <>
      {/* 概览条：与「资质信息」健康面板同视觉（渐变瓷面 + 内嵌高光），左参保人数｜右材料计数
          ——不用四列 KPI 网格（单卡会占一列留三列空） */}
      <div className="qual-health-dashboard">
        <div className="qual-health-lead">
          <div className="qual-health-lead-text">
            <span className="qual-health-lead-label">社保参保人数</span>
            <span className="qual-health-message" style={{ "--c": "var(--accent)", "--ct": "var(--accent)" } as React.CSSProperties}>
              {headcount != null ? `${headcount} 人` : "未填写"}
            </span>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center" }}>
          <div className="qual-health-lead-text">
            <span className="qual-health-lead-label">信用材料</span>
            <span className="qual-health-message" style={{ "--c": "var(--muted-foreground)", "--ct": "var(--muted-foreground)" } as React.CSSProperties}>
              {qualifications.length} 份
            </span>
          </div>
        </div>
      </div>
      {onAdd && (
        <div className="mb-3">
          <SpButton variant="primary" water icon={Plus} className="!h-[38px] !px-5" onClick={onAdd}>添加信用材料</SpButton>
        </div>
      )}
      {qualifications.length > 0 ? (
        <div className="qual-grid">
          {qualifications.map((q) => <QualCard key={q.id} q={q} onDelete={onDelete} />)}
        </div>
      ) : (
        <div className="qual-empty">
          <div className="sp-empty-icon"><Folder size={22} strokeWidth={1.75} /></div>
          <p className="qual-empty-title">暂无企业信用材料</p>
          <p className="qual-empty-desc">点击上方「添加信用材料」按钮，上传信用中国截图、纳税证明等材料</p>
        </div>
      )}
    </>
  );
}

/* ═══ 添加资质弹窗（add-panel — Teleport 等价）═══
   挂载即重置表单（对应 Vue 打开前 qualForm 置空）；dirty 时关闭需确认（createDialogLeaveGuard 等价）。
   credit 模式（2026-12-18 拆分）：从「企业信用」分区进入——类型候选收窄为五类信用材料
   （前三类注册必传），不再走 34 类资质词表。 */
export function QualAddPanel({ onAdded, onClose, industry, credit }: {
  onAdded: () => void;
  onClose: () => void;
  /** 本企业所属国民经济行业（2026-12-10 与注册同口径）：资质类型候选按行业把相关类型顶前分组 */
  industry?: string | null;
  /** 企业信用材料模式：类型候选=信用五类（后端 type 收自由串，与注册第 5 步同一落库轨） */
  credit?: boolean;
}) {
  const creditOptions = [
    ...CREDIT_REQUIRED_QUAL_TYPES.map((label) => ({ label, badge: "注册必传" })),
    ...CREDIT_OPTIONAL_QUAL_TYPES.map((label) => ({ label })),
  ];
  const [form, setForm] = useState({ type: "", name: "", fileUrl: "", validFrom: "", validTo: "" });
  const [uploadedMeta, setUploadedMeta] = useState<FileAssetResponse | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { confirm, dialog } = useConfirm();

  const markDirty = () => setDirty(true);

  const closePanel = async () => {
    if (dirty && !(await confirm({ message: "当前有未保存的修改，关闭后会丢失。确定关闭吗？" }))) return;
    onClose();
  };

  const qCustomUpload = async (file: File) => {
    // B3-3（2026-09-30）：与注册材料同口径（10MB + PDF/JPG/PNG）——此前维护端放行 50MB
    // Office/ZIP，同一"资质材料"在注册与维护两条通道规格不一致，审批端拿到的材料不可预期
    if (file.size > 10 * 1024 * 1024) {
      toast.error("文件不能超过10MB");
      return;
    }
    if (!/\.(pdf|jpe?g|png)$/i.test(file.name)) {
      toast.error("仅支持 PDF、JPG 或 PNG 文件");
      return;
    }
    setUploading(true);
    setProgress(0);
    try {
      const res = await uploadFile(file, "qualification", (p) => setProgress(p));
      setForm((f) => ({ ...f, fileUrl: res.url }));
      setUploadedMeta(res);
      toast.success("文件上传成功");
      markDirty();
    } catch {
      /* 失败提示已由 upload 层统一弹出 */
    } finally {
      setUploading(false);
      setProgress(null);
    }
  };

  const qHandleAdd = async () => {
    if (!form.type || !form.name) { toast.warning(credit ? "请填写材料类型和名称" : "请填写资质类型和名称"); return; }
    if (!uploadedMeta || !form.fileUrl) { toast.warning(credit ? "请先上传材料文件" : "请先上传资质文件"); return; }
    // 有效期选填：空串不出门（直传会被后端 IsDateString 误报「该项应为有效日期 string」）；
    // 填了起止则校验顺序（2026-10-22 报错语句优化）
    if (form.validFrom && form.validTo && form.validFrom > form.validTo) {
      toast.warning("有效期止不能早于有效期起，请检查填写日期");
      return;
    }
    setLoading(true);
    try {
      await supplierApi.addQualification({
        ...form,
        validFrom: form.validFrom || undefined,
        validTo: form.validTo || undefined,
      });
      toast.success(credit ? "信用材料添加成功" : "资质添加成功");
      onAdded();
    } catch {
      /* 错误提示已由 API 层统一弹出 */
    } finally {
      setLoading(false);
    }
  };

  return createPortal(
    <div className="add-overlay" onClick={(e) => { if (e.target === e.currentTarget) closePanel(); }}>
      <div className="add-panel">
        <div className="add-panel-head">
          <div className="add-panel-head-left">
            <div className="add-panel-head-icon"><Medal size={20} /></div>
            <div>
              <h2 className="add-panel-title">{credit ? "添加企业信用材料" : "添加资质材料"}</h2>
              <p className="add-panel-sub">{credit ? "上传信用材料文件（信用中国截图、纳税证明等）" : "上传证照文件并填写有效期信息"}</p>
            </div>
          </div>
          <button type="button" className="add-panel-close" onClick={closePanel}><X size={18} /></button>
        </div>
        <div className="add-panel-body">
          <div className="add-panel-sec">
            <div className="add-panel-sec-label"><span className="add-panel-sec-dot" />基本信息</div>
            <div className="add-panel-row">
              <div className="add-panel-field">
                <label className="add-panel-label">{credit ? "材料类型" : "资质类型"} <i>*</i></label>
                {/* 2026-12-10 与注册同口径：可搜索 + 按本企业行业把相关类型顶前并标「推荐」（34 类词表单源）；
                    credit 模式收窄为五类信用材料（2026-12-18 拆分）；非信用分支滤掉词表内的
                    信用类型（社保缴纳证明）——从这里添加的类型不能落进「企业信用」分区渲染 */}
                <RegSearchSelect
                  value={form.type}
                  onChange={(v) => { setForm((f) => ({ ...f, type: v })); markDirty(); }}
                  placeholder={credit ? "请选择材料类型" : "请选择资质类型"}
                  searchPlaceholder={credit ? "搜索材料类型…" : "搜索资质类型…"}
                  ariaLabel={credit ? "选择材料类型" : "选择资质类型"}
                  options={credit ? creditOptions : qualTypeSelectOptions(industry).filter((o) => !CREDIT_QUAL_TYPES.includes(o.label))}
                />
              </div>
              <div className="add-panel-field">
                <label className="add-panel-label">{credit ? "材料名称" : "资质名称"} <i>*</i></label>
                <div className="add-panel-input-wrap">
                  <input
                    className="add-panel-input"
                    value={form.name}
                    onChange={(e) => { setForm((f) => ({ ...f, name: e.target.value })); markDirty(); }}
                    placeholder={credit ? "如：2026 年度纳税证明" : "如：企业法人营业执照"}
                    maxLength={50}
                  />
                  {form.name && <span className="add-panel-count">{form.name.length}/50</span>}
                </div>
              </div>
            </div>
          </div>
          <div className="add-panel-sec">
            <div className="add-panel-sec-label"><span className="add-panel-sec-dot" />有效期</div>
            <div className="add-panel-row">
              <div className="add-panel-field">
                <label className="add-panel-label add-panel-label--opt">有效期起</label>
                <input
                  className="add-panel-input" type="date"
                  value={form.validFrom}
                  onChange={(e) => { setForm((f) => ({ ...f, validFrom: e.target.value })); markDirty(); }}
                />
              </div>
              <div className="add-panel-field">
                <label className="add-panel-label add-panel-label--opt">有效期止</label>
                <input
                  className="add-panel-input" type="date"
                  value={form.validTo}
                  onChange={(e) => { setForm((f) => ({ ...f, validTo: e.target.value })); markDirty(); }}
                  placeholder="不填为长期有效"
                />
              </div>
            </div>
          </div>
          <div className="add-panel-sec">
            <div className="add-panel-sec-label"><span className="add-panel-sec-dot" />资质文件 <i>*</i></div>
            <div className={cn("add-panel-upload", uploadedMeta && "is-done", uploading && "is-uploading")}>
              {!uploadedMeta ? (
                <div className="add-panel-upload-drop">
                  <span className="add-panel-upload-drop-icon"><CloudUpload size={28} /></span>
                  <p className="add-panel-upload-drop-text">拖拽文件到此处，或点击下方按钮</p>
                  <p className="add-panel-upload-drop-hint">支持 PDF、JPG、PNG 格式，不超过 10MB（与注册材料的要求一致）</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="sp-file-hidden"
                    accept=".pdf,.jpg,.jpeg,.png"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void qCustomUpload(f);
                    }}
                  />
                  <button type="button" className="add-panel-upload-btn" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
                    <CloudUpload size={14} />
                    <span>{uploading ? "上传中…" : "选择文件"}</span>
                  </button>
                </div>
              ) : (
                <div className="add-panel-upload-file">
                  <span className="add-panel-upload-file-icon"><FileText size={18} /></span>
                  <div className="add-panel-upload-file-info">
                    <span className="add-panel-upload-file-name">{uploadedMeta.originalName}</span>
                    <span className="add-panel-upload-file-meta">{formatSize(uploadedMeta.size)}</span>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="sp-file-hidden"
                    accept=".pdf,.jpg,.jpeg,.png"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void qCustomUpload(f);
                    }}
                  />
                  <button type="button" className="add-panel-upload-replace" onClick={() => fileInputRef.current?.click()}>替换文件</button>
                </div>
              )}
              {progress !== null && (
                <div className="add-panel-upload-progress">
                  <div className="add-panel-upload-progress-bar" style={{ width: `${progress}%` }} />
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="add-panel-foot">
          {!uploadedMeta ? <span className="add-panel-hint">{credit ? "请上传材料文件" : "请上传资质文件"}</span> : <span className="add-panel-hint ready">已准备好提交</span>}
          <div className="add-panel-foot-actions">
            <button type="button" className="add-panel-btn-cancel" onClick={closePanel}>取消</button>
            <button
              type="button"
              className={cn("add-panel-btn-submit", uploadedMeta && !loading && "ready")}
              disabled={!uploadedMeta || loading}
              onClick={() => void qHandleAdd()}
            >
              {loading ? <span>提交中…</span> : <><ArrowRight size={15} /><span>确认添加</span></>}
            </button>
          </div>
        </div>
      </div>
      {dialog}
    </div>,
    document.body,
  );
}

/* ═══ 变更申请弹窗内的资质小卡片（qc-* — CompanyInfo crp 弹窗「资质与证照」tab）═══ */
export function QualCompactCard({ q, onDelete, onQualAttach }: {
  q: any;
  onDelete: (id: string) => void;
  /** 「添加附件」file input 的 onChange（Vue onQualAttach — 提示后续版本支持） */
  onQualAttach?: (e: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  const meta = qualTypeMeta(q.type);
  const TypeIcon = meta.icon;
  return (
    <article className="qc">
      <div className="qc-h">
        <div className="qc-hl" style={{ "--c": meta.value, "--ct": meta.text } as React.CSSProperties}>
          <span className="qc-d"><TypeIcon size={12} /></span>
          <span className="qc-t">{q.type}</span>
        </div>
        <div className="qc-hr">
          <span className={cn("qc-st", qualStatusInfo(q).cls)}>{qualStatusInfo(q).label}</span>
          {!REQUIRED_QUAL_TYPES.has(q.type) && (
            <button type="button" className="neu-btn-xs qc-del" onClick={() => onDelete(q.id)} title="删除">
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>
      <h3 className="qc-nm">{q.name}</h3>
      {q.validFrom ? (
        <div className="qc-tl">
          <div className="qc-tb">
            <div
              className="qc-tf"
              style={{ width: q.validTo ? `${qualExpiryPct(q)}%` : "100%", "--c": meta.value } as React.CSSProperties}
            />
          </div>
          <div className="qc-td">
            <span>{dayjs(q.validFrom).format("YYYY-MM-DD")}</span>
            {q.validTo ? <span>{dayjs(q.validTo).format("YYYY-MM-DD")}</span> : <span>长期</span>}
          </div>
        </div>
      ) : (
        <div className="qc-tl qc-tl--lt">长期有效</div>
      )}
      {q.fileUrl && (
        <div className="qc-fr" onClick={() => window.open(q.fileUrl, "_blank", "noopener")}>
          <span className="qc-fi"><FileText size={16} /></span>
          <span className="qc-fn">{qualExtractFileName(q.fileUrl)}</span>
          <span className="qc-fa">查看</span>
        </div>
      )}
      {Array.isArray(q.attachments) && q.attachments.length > 0 && (
        <div className="qual-attach qc-attach">
          <span className="qual-attach-label">附加材料</span>
          {q.attachments.map((a: { name?: string; url?: string }, i: number) => (
            a.url ? (
              <a
                key={`qcatt-${i}`}
                className="qual-attach-link"
                href={a.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                <Paperclip size={12} />
                <span>{a.name || `附件${i + 1}`}</span>
              </a>
            ) : null
          ))}
        </div>
      )}
      {onQualAttach && (
        <label className="neu-btn-xs qc-atch">
          <input type="file" hidden onChange={onQualAttach} />添加附件
        </label>
      )}
    </article>
  );
}
