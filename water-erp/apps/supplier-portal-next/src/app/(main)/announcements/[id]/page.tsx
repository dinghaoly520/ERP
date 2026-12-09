"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import dayjs from "dayjs";
import { toast } from "sonner";
import { Download, FileText, Info, Link as LinkIcon, Lock, Paperclip, TriangleAlert } from "lucide-react";
import { announcementApi } from "@/lib/api/announcement";
import { authedFileAction, saveBlob } from "@/lib/authed-file";
import { SpPageHero } from "@/components/sp-page-hero";
import { LoadingBlock, SpButton, SpInput } from "@/components/ui";
import { normalizeAnnouncementContentHtml } from "@/lib/announcement-prose";
import "@/styles/pages/announcements.css";
import { userFacingMessage } from '@water-erp/client';

// B4-4（2026-09-30）：与列表页 typeTagMap 全量对齐——此前缺 PREQUAL_NOTICE（详情徽标渲染
// 英文枚举）且 ADDENDUM/CONTRACT_NOTICE/PERFORMANCE_NOTICE 无配色（降级 info，与列表不一致）
const typeLabel: Record<string, string> = {
  BID_NOTICE: "采购公告", ADDENDUM: "补遗公告", PREQUAL_NOTICE: "资格预审公告", PRE_WIN_NOTICE: "中标公告", WIN_NOTICE: "成交公告",
  CONTRACT_NOTICE: "合同公告", PERFORMANCE_NOTICE: "履行结果公告", POLICY: "政策法规", PLATFORM: "平台通知",
  FAILED_BID_NOTICE: "流标公告", WIN_BID_NOTICE: "中标公告",
};
const typeTagType: Record<string, string> = {
  BID_NOTICE: "primary", ADDENDUM: "warning", PREQUAL_NOTICE: "primary", PRE_WIN_NOTICE: "success", WIN_NOTICE: "success",
  CONTRACT_NOTICE: "primary", PERFORMANCE_NOTICE: "success", POLICY: "warning", PLATFORM: "info",
  FAILED_BID_NOTICE: "warning", WIN_BID_NOTICE: "success",
};

// ── 结构化元数据字段定义（与采购管理工作台 :3005 保持一致）──
interface MetaField { key: string; label: string; area?: boolean; date?: boolean }
const ANNO_TYPE_META: Record<string, MetaField[]> = {
  BID_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "method", label: "采购方式" }, { key: "budget", label: "预算金额" },
    { key: "downloadDeadline", label: "采购文件下载截止", date: true },
    { key: "deadline", label: "报名/投标截止", date: true }, { key: "openTime", label: "开标时间", date: true }, { key: "contact", label: "联系方式" },
    { key: "downloadMode", label: "采购文件下载方式" },
    // 采购内容/范围、投标人资格要求不在顶部平铺（正文已载同文，2026-11-23 用户裁定；与采购管理工作台一致）
  ],
  ADDENDUM: [
    { key: "projectCode", label: "项目编号" }, { key: "relatedAnnouncementTitle", label: "关联采购公告" },
    { key: "changes", label: "澄清/修改内容", area: true },
    // 开标时间恒展示（2026-12-08 用户裁定：补遗公告无论是否调整都带开标时间——未调整=当前值，调整=新值）
    { key: "openTime", label: "开标时间", date: true },
    { key: "deadline", label: "递交截止", date: true },
  ],
  // 资格预审公告：申请供应商是主要受众（2026-11-06 与 :3005 发布字段表对齐补齐——此前整块缺失）
  PREQUAL_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "relatedAnnouncementTitle", label: "关联采购公告" },
    { key: "requirements", label: "申请人资格条件" },
    { key: "method", label: "预审方式" }, { key: "applyDeadline", label: "申请截止时间", date: true },
    { key: "documents", label: "需提交的申请材料", area: true },
    { key: "validUntil", label: "预审结果有效期", date: true }, { key: "contact", label: "联系方式" },
    { key: "title", label: "预审名称" },
  ],
  PRE_WIN_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "winner", label: "预成交供应商" }, { key: "amount", label: "预成交价格" },
    { key: "period", label: "工期/交货期/服务期限" }, { key: "publicityPeriod", label: "公示期" }, { key: "objection", label: "异议渠道", area: true },
  ],
  // 2026-11-06：公示期限起止选择落地——中标/流标公告公示期芯片（期限内显示内容，期满转标题壳）
  WIN_BID_NOTICE: [
    { key: "projectCode", label: "项目编号" },
    // 2026-11-26 用户裁定：三门户关键信息对齐——补 采购方式/最高限价/开标时间/备注
    { key: "method", label: "采购方式" }, { key: "budget", label: "最高限价" },
    { key: "openTime", label: "开标时间", date: true },
    { key: "bidder1Name", label: "中标供应商" }, { key: "bidder1Price", label: "中标价格" },
    { key: "remark", label: "备注" },
    { key: "publicityPeriod", label: "公示期限", date: true }, // 值为格式化文本，渲染直出（见 publicityPeriod 特判）
  ],
  // 2026-11-26 用户裁定：三门户关键信息对齐——合同/履约/变更/澄清四类补齐（与 :3005 同表）
  CONTRACT_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "contractCode", label: "合同编号" }, { key: "supplierName", label: "成交供应商" },
    { key: "amount", label: "合同价款" }, { key: "signedAt", label: "签约时间", date: true },
  ],
  PERFORMANCE_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "supplierName", label: "成交供应商" }, { key: "result", label: "履行结果" },
  ],
  CHANGE_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "changeRound", label: "变更轮次" },
    { key: "sourceAnnouncement", label: "原采购公告" },
    { key: "changeReason", label: "变更理由", area: true },
  ],
  CLARIFY_NOTICE: [
    { key: "projectCode", label: "项目编号" },
  ],
  FAILED_BID_NOTICE: [
    { key: "projectCode", label: "项目编号" },
    // 2026-11-26 用户裁定：流标公告关键信息展示 采购方式/最高限价/开标时间/公示期限
    { key: "method", label: "采购方式" }, { key: "budget", label: "最高限价" },
    { key: "openTime", label: "开标时间", date: true },
    { key: "publicityPeriod", label: "公示期限", date: true }, // 归时间节点组；值为格式化文本直出（见下渲染特判）
  ],
  WIN_NOTICE: [
    { key: "projectCode", label: "项目编号" }, { key: "winner", label: "中标供应商" }, { key: "amount", label: "中标金额" },
    { key: "period", label: "工期/交货期" }, { key: "quality", label: "质量标准" }, { key: "experts", label: "评审专家" },
    { key: "publicityPeriod", label: "公示期" }, { key: "objection", label: "异议渠道", area: true },
  ],
  POLICY: [
    { key: "docNo", label: "文号" }, { key: "issuer", label: "发布机关" }, { key: "effectiveDate", label: "生效日期" },
    { key: "status", label: "时效状态" },
    { key: "scope", label: "适用范围", area: true },
  ],
  PLATFORM: [
    { key: "impactScope", label: "影响范围" }, { key: "changes", label: "功能变化", area: true }, { key: "schedule", label: "时间安排" },
    { key: "guide", label: "操作指引", area: true }, { key: "support", label: "支持渠道" },
  ],
};
/* ── 金额（元）精确显示（与 :3005 formatYuanExact 同款，2026-11-23 用户裁定：公告顶部预算金额
      保持原始数字、不做四舍五入）：千分位分组 + 小数位原样 + 「元」，按字符串处理不丢精度；
      仅纯数字串/数值走分组，含单位或文字的自由文本原样返回 ── */
function fmtYuanExact(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const s = String(raw).trim();
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return s;
  const sign = m[1] === "-" ? "-" : "";
  const intPart = m[2].replace(/^0+(?=\d)/, ""); // 去无意义前导零，分组按规范整数位算
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${grouped}${m[3] !== undefined ? `.${m[3]}` : ""} 元`;
}
function fmtMeta(field: MetaField, raw: unknown): string {
  if (raw == null || raw === "") return "";
  if (field.date) {
    const d = new Date(raw as string);
    if (isNaN(d.getTime())) return "待定";
    return d.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }
  if ((field.key === "budget" || field.key === "amount") && raw) {
    return fmtYuanExact(raw);
  }
  return String(raw);
}
function metaLabelColor(f: MetaField): string {
  if (f.key === "projectCode" || f.key === "docNo") return "var(--brand)";
  if (f.key === "budget" || f.key === "amount") return "var(--success)";
  if (f.date) return "var(--warning)";
  return "var(--muted-foreground)";
}
function fmtAttSize(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
  return n + " B";
}

export default function AnnouncementDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id;
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<any>(null);
  // 补遗公告引用的采购文件（2026-11-06）：undefined=未查询/无文件，null=查询失败
  const [refDoc, setRefDoc] = useState<any>(undefined);
  const [refDocPwd, setRefDocPwd] = useState("");
  const [refDlBusy, setRefDlBusy] = useState(false);

  const isBidNotice = announcement?.type === "BID_NOTICE";
  // 已下线壳（2026-10-20）：公示期满/手动下线 → 提示页形态（标题等元信息保留，正文与采购文件不展示）
  // 2026-11-16 用户裁定：回收站公告（RECYCLED）→ 「该公告已失效」+ 红色警示
  const offlined = announcement?.titleOnly === true;
  const recycled = announcement?.offlinedReason === "RECYCLED";
  const offlineText = announcement?.offlinedReason === "PUBLICITY_ENDED"
    ? "该公告公示期已过，不再显示公示内容"
    : recycled
      ? "该公告已失效"
      : "该公告已下线";

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(false);
    setErrMsg(null);
    try {
      const a = await announcementApi.getPublic(id);
      setAnnouncement(a);
      // 补遗公告引用的采购文件（2026-11-06）：公告维度元信息（免费/解密下载）
      if (["ADDENDUM", "CHANGE_NOTICE"].includes(a?.type ?? "") && a?.titleOnly !== true) {
        try { setRefDoc(await announcementApi.getAnnouncementBidDocument(id)); } catch { setRefDoc(undefined); }
      }
    } catch (e: any) {
      setError(true);
      // v2（2026-09-26）：透出后端业务文案（如「该公告已下线」）
      setErrMsg(typeof e?.message === 'string' && e.message ? e.message : null);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // 公告附件下载（2026-10-28）：公开下载端点按公告可见性闸门（定向公告命中本司白名单才可下），
  // 走 authedFileAction 携带本 tab 凭据——单设备登录下他 tab 覆盖 cookie 时不误伤
  function downloadAttachment(att: any) {
    const name = att?.fileAsset?.originalName || att?.title || "附件";
    authedFileAction(`/api/announcements/attachments/${att.id}/download`, "download", name);
  }

  // 补遗公告引用的采购文件下载（2026-11-06）：免费直接下；解密须密码（错误 toast 后端文案）
  async function downloadRefDoc() {
    if (!id || !refDoc || refDlBusy) return;
    if (refDoc.needPassword && !refDocPwd.trim()) {
      toast.error("请输入下载密码");
      return;
    }
    setRefDlBusy(true);
    try {
      const { blob, fileName } = await announcementApi.downloadBidDocument(id, refDocPwd.trim() || undefined);
      await saveBlob(blob, fileName);
      const fresh = await announcementApi.getAnnouncementBidDocument(id).catch(() => null);
      if (fresh) setRefDoc(fresh);
    } catch (e: any) {
      toast.error(userFacingMessage(e, "下载失败"));
    }
    setRefDlBusy(false);
  }

  const metaFields = useMemo(() => {
    const meta = (announcement?.metadata || {}) as Record<string, unknown>;
    // 补遗公告开标时间恒展示（2026-12-08）：存量补遗只带 newOpenTime/newDeadline
    //（信息发布中心「调整开标时间」轨）——归一到 openTime/deadline 后新版行恒可渲染
    if (announcement?.type === "ADDENDUM") {
      if (!meta.openTime && meta.newOpenTime) meta.openTime = meta.newOpenTime;
      if (!meta.deadline && meta.newDeadline) meta.deadline = meta.newDeadline;
    }
    // 项目编号上移至发布时间行（2026-11-23 用户裁定）：不与关键信息芯片混排
    // 公示列值标签（2026-12-08 用户裁定）：折扣比例/综合评分模式下「中标价格」随列名；
  // 多家中标（同日）：中标供应商/价格按中标行聚合（无标记回退第一家，存量单家零变化）——
  // 聚合值写回 meta 副本，chip 渲染（fmtMeta(metaFields.meta[f.key])）原路径零改动
  const valueLabel = meta.bidderPriceMode === "discount" ? "折扣比例" : meta.bidderPriceMode === "score" ? "综合评分" : "中标价格";
  const winnerRows = [
    { name: meta.bidder1Name, price: meta.bidder1Price, win: meta.bidder1Winner },
    { name: meta.bidder2Name, price: meta.bidder2Price, win: meta.bidder2Winner },
    { name: meta.bidder3Name, price: meta.bidder3Price, win: meta.bidder3Winner },
  ].filter((r) => r.name);
  const markedWinners = winnerRows.filter((r) => r.win === "1");
  const effectiveWinners = markedWinners.length > 0 ? markedWinners : winnerRows.slice(0, 1);
  const metaAgg = { ...meta };
  if (effectiveWinners.length >= 2) {
    metaAgg.bidder1Name = effectiveWinners.map((r) => r.name).join("、");
    metaAgg.bidder1Price = effectiveWinners.map((r) => r.price).filter(Boolean).join("、");
  }
  const fields = (ANNO_TYPE_META[announcement?.type] || [])
    .filter((f) => f.key !== "projectCode" && metaAgg[f.key])
    .map((f) => (f.key === "bidder1Price" ? { ...f, label: valueLabel } : f));
    return { short: fields.filter((f) => !f.area), area: fields.filter((f) => f.area), meta: metaAgg };
  }, [announcement]);

  return (
    <>
      <SpPageHero srTitle="公告详情" headingLevel={2} />

      <button type="button" className="flow-back ann-back" onClick={() => router.push("/announcements")}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flow-back-arrow"><path d="M15 18l-6-6 6-6" /></svg>
        返回公告列表
      </button>

      {error ? (
        <div className="sp-error-block">
          <div className="sp-error-icon"><TriangleAlert size={22} strokeWidth={1.75} /></div>
          <div className="sp-error-text">{errMsg ?? "数据加载失败"}</div>
          <div className="sp-error-desc">{errMsg ? "该公告当前无法查看" : "网络或服务异常，请稍后重试"}</div>
          <SpButton variant="primary" onClick={load}>刷新</SpButton>
        </div>
      ) : loading && !announcement ? (
        <LoadingBlock />
      ) : announcement ? (
        <div className="ann-detail-card">
          <div className="detail-header">
            <span className={`ann-tag ann-tag--lg ann-tag--${typeTagType[announcement.type] || "info"}`}>
              {typeLabel[announcement.type] || announcement.type}
            </span>
            <div className="detail-meta">
              {announcement.isTop ? <span className="top-badge">置顶</span> : null}
              {(() => {
                const code = String(metaFields.meta.projectCode ?? "").trim();
                return code ? (
                  <span>项目编号 <span style={{ fontFamily: "var(--font-mono, monospace)", fontWeight: 600, color: "var(--brand)" }}>{code}</span></span>
                ) : null;
              })()}
              <span>发布时间：{dayjs(announcement.publishDate || announcement.createdAt).format("YYYY年MM月DD日 HH:mm")}</span>
              <span>阅读：{announcement.viewCount}次</span>
            </div>
          </div>
          <h1 className="detail-title">{announcement.title}</h1>
          <hr className="ann-divider" />

          {/* 结构化元数据（项目编号/招标方式/预算金额/时间等）—— 与采购管理工作台一致；
              2026-11-24 用户裁定：应用项目机会详情同款「关键信息」设计——
              基本信息/时间节点两组同排一行（组标签 + chips 横向连排，窄屏自动换行） */}
          {!offlined && (metaFields.short.length > 0 || metaFields.area.length > 0) && (
            <div className="meta-block">
              <div className="meta-block-hd">关键信息</div>
              {metaFields.short.length > 0 && (() => {
                const Chip = ({ f }: { f: MetaField }) => (
                  <span className="meta-chip">
                    <span className="meta-chip-label" style={{ color: metaLabelColor(f) }}>{f.label}</span>
                    {/* 采购文件下载时间：新公告存区间（downloadPeriod），旧公告止点（downloadDeadline）——区间优先 */}
                    <span className="meta-chip-value">{(() => {
                      if (f.key === 'downloadDeadline') {
                        // 二次裁定（2026-11-24）：改回时间区间。值是已格式化中文串（区间/止点），
                        // 直出原文——不走 fmtMeta 日期解析（date 标记会把它判 NaN 成「待定」）
                        const raw = metaFields.meta.downloadPeriod ?? metaFields.meta.downloadDeadline;
                        return raw == null ? "" : String(raw);
                      }
                      if (f.key === 'publicityPeriod') {
                        // 归时间节点组（2026-11-26）但值为向导格式化文本——直出防「待定」
                        return String(metaFields.meta.publicityPeriod ?? "");
                      }
                      if (f.key === 'downloadMode') {
                        const v = String(metaFields.meta.downloadMode ?? "");
                        return v === "encrypted" ? "解密下载" : v === "paid" ? "付费下载" : "免费下载";
                      }
                      return fmtMeta(f, metaFields.meta[f.key]);
                    })()}</span>
                  </span>
                );
                const base = metaFields.short.filter((f) => !f.date);
                const times = metaFields.short.filter((f) => f.date);
                return (
                  <div className="meta-groups-row">
                    {base.length > 0 && (
                      <div className="meta-group">
                        <span className="meta-group-hd">基本信息</span>
                        <div className="meta-chips">{base.map((f) => <Chip key={f.key} f={f} />)}</div>
                      </div>
                    )}
                    {times.length > 0 && (
                      <div className="meta-group">
                        <span className="meta-group-hd">时间节点</span>
                        <div className="meta-chips">{times.map((f) => <Chip key={f.key} f={f} />)}</div>
                      </div>
                    )}
                  </div>
                );
              })()}
              {metaFields.area.map((f) => (
                <div key={f.key} className="meta-area">
                  <span className="meta-area-label">{f.label}</span>
                  <p className="meta-area-text">{String(metaFields.meta[f.key])}</p>
                </div>
              ))}
            </div>
          )}

          {offlined ? (
            <div className="bid-doc-section">
              <div className={`ann-alert ${recycled ? "ann-alert--danger" : "ann-alert--info"}`}>
                <span className="ann-alert__icon">
                  {recycled ? <TriangleAlert size={16} strokeWidth={2} /> : <Info size={16} strokeWidth={2} />}
                </span>
                {offlineText}
              </div>
              {isBidNotice && !recycled && (
                <p className="bid-doc-hint">
                  公示期满不代表截标/开标时间已到——如需公告原文与采购文件，请前往「项目机会」查看完整信息。
                </p>
              )}
            </div>
          ) : (
            <div className="detail-content" dangerouslySetInnerHTML={{ __html: normalizeAnnouncementContentHtml(announcement.content || "", announcement.title) }} />
          )}

          {/* 异议联系方式（2026-09-21）：发布向导快照于 metadata.objectionContact，正文后单独展示。
              含固定异议声明（致电/书面来函）——与 :3005 澄清说明配置同源。 */}
          {!offlined && ((announcement.metadata || {}).objectionContact as string) && (
            <>
              <hr className="ann-divider" />
              <div className="detail-objection">
                <span className="detail-objection__icon" aria-hidden="true"><TriangleAlert size={15} strokeWidth={1.9} /></span>
                <div className="detail-objection__body" dangerouslySetInnerHTML={{ __html: (announcement.metadata || {}).objectionContact as string }} />
              </div>
            </>
          )}

          {announcement.relatedProjectCode ? (
            <>
              <hr className="ann-divider" />
              <div className="detail-related">
                <LinkIcon size={16} className="detail-related-icon" strokeWidth={1.75} />
                <span>关联项目：{announcement.relatedProjectCode}</span>
                <button type="button" className="detail-link-btn" onClick={() => router.push("/bids")}>查看项目</button>
              </div>
            </>
          ) : null}

          {/* 公告附件（2026-10-28 用户裁定）：公告附件=公告组成部分，公告中心/信息门户/项目机会
              三端可下载；下载走公开端点，后端按公告可见性闸门（标题壳不渲染——服务端已剥除） */}
          {!offlined && (announcement.attachments?.length ?? 0) > 0 && (
            <>
              <hr className="ann-divider" />
              <div className="bid-doc-section">
                <div className="bid-doc-head">
                  <Paperclip size={16} className="bid-doc-lock" strokeWidth={1.75} />
                  <strong>公告附件</strong>
                  <span className="ann-tag ann-tag--sm ann-tag--info">{announcement.attachments.length} 个</span>
                </div>
                <div className="ann-att-list">
                  {announcement.attachments.map((att: any) => (
                    <button
                      key={att.id}
                      type="button"
                      className="ann-att-item"
                      onClick={() => downloadAttachment(att)}
                      title={`下载 ${att.title || att.fileAsset?.originalName || ""}`}
                    >
                      <FileText size={14} strokeWidth={1.75} className="ann-att-ico" />
                      <span className="ann-att-name">{att.title || att.fileAsset?.originalName}</span>
                      {fmtAttSize(att.fileAsset?.size) && <span className="ann-att-size">{fmtAttSize(att.fileAsset?.size)}</span>}
                      <Download size={14} strokeWidth={1.75} className="ann-att-dl" />
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* 补遗公告引用的采购文件（2026-11-06 用户裁定）：补遗自带下载通道（免费/解密/付费暂不支持），
              与其他引用采购文件处同链——元信息/下载走公告维度端点，资格校验同口径 */}
          {["ADDENDUM", "CHANGE_NOTICE"].includes(announcement.type ?? "") && !offlined && refDoc && (
            <>
              <hr className="ann-divider" />
              <div className="bid-doc-section">
                <div className="bid-doc-head">
                  <Lock size={16} className="bid-doc-lock" strokeWidth={1.75} />
                  <strong>引用采购文件</strong>
                  {refDoc.needPassword && <span className="ann-tag ann-tag--sm ann-tag--info">解密下载</span>}
                </div>
                <div className="ann-att-list">
                  <div className="ann-att-item" style={{ cursor: "default" }}>
                    <FileText size={14} strokeWidth={1.75} className="ann-att-ico" />
                    <span className="ann-att-name">{refDoc.title}</span>
                    {fmtAttSize(refDoc.fileSize) && <span className="ann-att-size">{fmtAttSize(refDoc.fileSize)}</span>}
                  </div>
                </div>
                {!refDoc.eligible ? (
                  <p className="bid-doc-hint">{refDoc.reason || "暂无下载权限"}</p>
                ) : refDoc.needPayment ? (
                  <p className="bid-doc-hint">付费下载暂不支持，请线下联系采购单位获取</p>
                ) : refDoc.needPassword ? (
                  <div className="bid-doc-actions" style={{ gap: 8 }}>
                    <SpInput
                      value={refDocPwd}
                      onChange={(e) => setRefDocPwd(e.target.value)}
                      placeholder="请输入6位下载密码"
                      maxLength={10}
                    />
                    <SpButton variant="primary" onClick={downloadRefDoc} disabled={refDlBusy}>
                      {refDlBusy ? "下载中…" : "解密下载"}
                    </SpButton>
                  </div>
                ) : (
                  <div className="bid-doc-actions">
                    <SpButton variant="primary" onClick={downloadRefDoc} disabled={refDlBusy}>
                      <Download size={14} strokeWidth={1.75} /> {refDlBusy ? "下载中…" : "下载"}
                    </SpButton>
                    {typeof refDoc.downloadCount === "number" && refDoc.downloadCount > 0 && (
                      <span className="bid-doc-hint">已下载 {refDoc.downloadCount} 次</span>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {/* 采购文件获取指引（2026-10-28 用户裁定）：采购文件仅在「项目机会」提供下载——
              获取窗口/资格/付费/补遗等状态机都在项目详情侧，公告中心不再直接发放 */}
          {isBidNotice && !offlined && (
            <>
              <hr className="ann-divider" />
              <div className="bid-doc-section">
                <div className="bid-doc-head">
                  <Lock size={16} className="bid-doc-lock" strokeWidth={1.75} />
                  <strong>采购文件</strong>
                </div>
                <p className="bid-doc-hint">
                  采购文件获取请前往「项目机会」对应项目详情页——获取窗口、资格校验与付费状态以该处为准。
                </p>
                <div className="bid-doc-actions">
                  <SpButton variant="soft" onClick={() => router.push("/bids")}>前往项目机会</SpButton>
                </div>
              </div>
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
