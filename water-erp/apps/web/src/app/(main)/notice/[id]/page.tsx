'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  getAnnouncement, updateAnnouncement, hideAnnouncement,
  listAttachments, addAttachment, removeAttachment, uploadFile,
  getBidDocument, uploadBidDocument, updateBidDocumentConfig, confirmBidDocPayment, removeBidDocument,
  generateSummary, confirmWinnerNotice, getParticipants, aiGenerateAnnouncementField, aiGenerateAnnouncementBody,
} from '@/lib/api/announcement';
import type { AnnouncementListItem, AnnouncementPublishResult, AnnouncementType, AnnouncementStatus, AnnouncementAttachment, BidDocumentManage, ParticipantsResult } from '@/lib/api/announcement';
import { localDateInputValue } from '@/lib/local-date';
import { handleListFormatPaste } from '@/lib/paste-list-format';
import { ATTACHMENT_ACCEPT, ATTACHMENT_HINT, validateAttachmentFile } from '@/lib/upload-rules';
import { collectSharedIps } from '@/lib/participant-shared-ip';
import { UploadProgressRow } from '@/components/upload/upload-progress-row';
import { getSupplierList } from '@/lib/api/supplier';
import { fetchCurrentUser } from '@/lib/api/auth';
import type { Supplier } from '@/lib/types';
import { StatusBadge } from '@/components/workbench';
import { useConfirm } from '@/components/workbench/use-confirm';
import { ArrowLeft, Pencil, X, EyeOff, Eye, Lock, Megaphone, Upload, Sparkles, Wand2, Clock, Info, Loader2 } from 'lucide-react';
import { RichTextEditor } from '@/components/rich-text-editor';
import { fetchProjectManagementList, fetchPmBidProjectRefs } from '@/lib/api/project-management';
import { NoticePublishPreviewModal } from '@/components/notice/notice-publish-preview-modal';
import { PublishConfigSection, configFromMetadata, configToMetadata, type PublishConfig } from '@/components/notice/publish-config-section';
import { BidDocEditSection, AddendumRefDocSection } from '@/components/notice/bid-doc-edit-section';
import { DATA_CLASS_LABELS, ANNOUNCEMENT_TYPE_ORDER } from '@water-erp/shared';
import { ANN_TYPE_LABEL, ANN_STATUS_LABEL, ANN_STATUS_TONE } from '@/lib/announcement-meta';
import { isOverdueScheduledDraft, scheduledPublishErrorOf, scheduledDuplicatePendingErrorOf } from '@/lib/notice/schedule';
import { formatYuanExact } from '@/lib/format';
import { normalizeAnnouncementContentHtml } from '@/lib/announcement-prose';
import { NOTICE_DOC_CONTENT_CSS } from '@/lib/notice-doc-content-css';
import { userFacingMessage } from '@water-erp/client';

/* 正文公文排版（2026-11-23 用户裁定）：规则已抽共享 lib/notice-doc-content-css
   （2026-12-10 新建页编辑器同款接入时抽离，两页单一源） */


/* 类型/状态标签 */
const typeTone: Record<AnnouncementType, 'blue' | 'green' | 'orange' | 'gray'> = {
  BID_NOTICE: 'blue', ADDENDUM: 'orange', PREQUAL_NOTICE: 'blue', PRE_WIN_NOTICE: 'green', WIN_NOTICE: 'green', CONTRACT_NOTICE: 'blue', PERFORMANCE_NOTICE: 'green', POLICY: 'orange', PLATFORM: 'gray', FAILED_BID_NOTICE: 'orange', WIN_BID_NOTICE: 'green', CLARIFY_NOTICE: 'orange', CHANGE_NOTICE: 'orange',
};
// 映射统一 lib/announcement-meta（2026-09-29 R5：4 份拷贝合并）；本地名保留为别名零改动引用
const typeLabel = ANN_TYPE_LABEL;
const statusTone = ANN_STATUS_TONE;
const statusLabel = ANN_STATUS_LABEL;

/** noHeader：仅编辑表单维护、不在顶部元数据区块展示（正文已载同文的长文本块） */
interface MetaField { key: string; label: string; area?: boolean; date?: boolean; ph?: string; required?: boolean; noHeader?: boolean }

/** datetime-local 值归一：存量纯日期（2026-07-01）补 T00:00，否则控件显示空；已合规/空原样 */
function toDateInputValue(raw: string): string {
  if (!raw) return '';
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00` : raw;
}
const TYPE_META: Record<AnnouncementType, MetaField[]> = {
  // 四个手工类型字段与 :3005 新建页 TYPE_META 同源（2026-11-06 逐项优化）——
  // 此前 PREQUAL 表缺 method/applyDeadline/documents，编辑保存会静默丢这三项数据（本提交修复）
  PREQUAL_NOTICE: [
    { key: 'requirements', label: '申请人资格条件', area: true, ph: '资质等级、类似业绩、财务状况、人员配置等要求' },
    { key: 'method', label: '预审方式', ph: '合格制 / 有限数量制' },
    { key: 'applyDeadline', label: '申请截止时间', date: true },
    { key: 'documents', label: '需提交的申请材料', area: true, ph: '营业执照、资质证书、业绩证明、财务报表等' },
    { key: 'validUntil', label: '预审结果有效期', date: true },
    { key: 'contact', label: '联系方式', ph: '联系人及电话' },
    { key: 'projectCode', label: '项目编号' }, { key: 'relatedAnnouncementTitle', label: '关联采购公告' },
    { key: 'title', label: '预审名称（存量）' },
  ],
  ADDENDUM: [
    { key: 'changes', label: '澄清/修改内容', area: true, required: true, ph: '逐条列出对采购文件的澄清或修改事项' },
    { key: 'projectCode', label: '项目编号' }, { key: 'relatedAnnouncementTitle', label: '关联采购公告（可选）' },
    // 开标时间调整（openTimeChanged/newOpenTime）为专用行渲染；newDeadline 为存量键随保存显式带走不展示
  ],
  BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '采购方式' }, { key: 'budget', label: '预算金额' },
    // 采购内容/范围、投标人资格要求：正文「项目概况」「报名方式及条件」已载同文，顶部不再重复平铺
    // （2026-11-23 用户裁定）——仅从顶部剔除，编辑表单与保存照常维护这两项
    { key: 'scope', label: '采购内容/范围', area: true, noHeader: true }, { key: 'qualification', label: '投标人资格要求', area: true, noHeader: true },
    { key: 'downloadDeadline', label: '采购文件下载截止', date: true }, // 区间数据（downloadPeriod 优先，值直出不走日期解析）
    { key: 'deadline', label: '投标截止时间', date: true }, { key: 'openTime', label: '开标时间', date: true }, { key: 'contact', label: '联系方式' },
    { key: 'downloadMode', label: '采购文件下载方式' },
  ],
  PRE_WIN_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'winner', label: '中标人' }, { key: 'amount', label: '中标金额' },
    { key: 'period', label: '工期/交货期/服务期限' }, { key: 'publicityPeriod', label: '公示期' }, { key: 'objection', label: '异议渠道', area: true },
  ],
  WIN_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'winner', label: '成交供应商' }, { key: 'amount', label: '成交金额' },
    { key: 'period', label: '工期/交货期' }, { key: 'quality', label: '质量标准' }, { key: 'experts', label: '评标专家' },
    { key: 'publicityPeriod', label: '公示期' }, { key: 'objection', label: '异议渠道', area: true },
  ],
  CONTRACT_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'contractCode', label: '合同编号' }, { key: 'supplierName', label: '成交供应商' },
    { key: 'amount', label: '合同价款' }, { key: 'signedAt', label: '签约时间', date: true },
  ],
  PERFORMANCE_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'supplierName', label: '成交供应商' }, { key: 'result', label: '履行结果' },
  ],
  POLICY: [
    { key: 'docNo', label: '文号', ph: '如 川水发〔2026〕12 号' }, { key: 'issuer', label: '发布机关', ph: '如：国资委' }, { key: 'effectiveDate', label: '生效日期', date: true },
    { key: 'status', label: '时效状态', ph: '现行有效 / 已修订 / 已废止' },
    { key: 'scope', label: '适用范围', area: true, ph: '适用的业务、单位或人员范围' },
  ],
  PLATFORM: [
    { key: 'impactScope', label: '影响范围', ph: '受影响的门户与用户，如 全部用户 / 供应商门户' }, { key: 'changes', label: '功能变化', area: true, ph: '本次更新新增、调整或下线的功能' }, { key: 'schedule', label: '时间安排', ph: '上线/维护时间窗，如 2026-11-08 22:00–24:00' },
    { key: 'guide', label: '操作指引', area: true, ph: '受影响用户的应对步骤' }, { key: 'support', label: '支持渠道', ph: '咨询电话或平台客服入口' },
  ],
  // 系统生成类：字段与发布向导写入的 canonical meta / 公告草稿键对齐
  FAILED_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '采购方式' }, { key: 'budget', label: '最高限价' },
    { key: 'openTime', label: '开标时间', date: true },
    { key: 'publicityPeriod', label: '公示期', date: true }, // 归时间节点组（2026-11-26 二次裁定）；值为向导格式化文本，渲染直出不走日期解析
    { key: 'resultInfo', label: '流标原因', area: true },
  ],
  WIN_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '采购方式' }, { key: 'budget', label: '最高限价' },
    { key: 'openTime', label: '开标时间', date: true }, { key: 'bidder1Name', label: '中标人' }, { key: 'bidder1Price', label: '中标金额' },
    // 「备注」「公示期」两行已删（2026-12-22 用户裁定）——公示期由定标发布向导定值、详情页
    // 芯片照常读取；两键在 buildMeta 隐式携带、保存原样回写（newDeadline 先例），不因删行丢数据
  ],
  CHANGE_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'changeRound', label: '变更轮次' },
    { key: 'sourceAnnouncement', label: '原采购公告' },
    { key: 'changeReason', label: '变更理由', area: true },
  ],
  CLARIFY_NOTICE: [
    { key: 'projectCode', label: '项目编号' },
  ],
};

export default function NoticeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [ann, setAnn] = useState<AnnouncementListItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  // 当前用户（2026-12-08 编辑闸）：仅发布人本人可编辑；authorId 空的存量公告仅 admin
  const [me, setMe] = useState<{ id: string; role: string } | null>(null);
  const { confirm, dialog } = useConfirm();

  useEffect(() => {
    fetchCurrentUser().then(u => setMe({ id: u.id, role: u.role })).catch(() => setMe(null));
  }, []);

  useEffect(() => {
    getAnnouncement(id).then(setAnn).catch(() => setAnn(null)).finally(() => setLoading(false));
  }, [id]);

  if (loading) return (
    <div className="flex flex-col gap-4">
      <div className="h-4 w-24 animate-pulse rounded bg-[var(--muted)]" />
      <div className="page-hero h-28 animate-pulse" />
      <div className="h-64 w-full animate-pulse rounded-[20px] bg-[var(--muted)]" />
    </div>
  );
  const handleHide = async () => {
    if (!ann || !(await confirm({ message: `确认隐藏「${ann.title}」？隐藏后进入回收站，可在公告发布中心右上角回收站中恢复。`, danger: true }))) return;
    hideAnnouncement(ann.id)
      .then(() => { toast.success("已隐藏，可在回收站中恢复"); router.push("/notice"); })
      .catch((e: any) => toast.error(userFacingMessage(e, "隐藏失败")));
  };

  if (!ann) return (
    <div className="flex flex-col items-center gap-3 py-24">
      <div className="neu-icon-well flex h-16 w-16 items-center justify-center rounded-2xl">
        <Megaphone size={24} className="text-[var(--muted-foreground)]" />
      </div>
      <p className="text-sm font-semibold text-[var(--foreground)]">信息不存在</p>
      <button onClick={() => router.push('/notice')} className="neu-btn-soft">返回列表</button>
    </div>
  );

  // 项目编号入标题区（2026-11-24 用户裁定，与 :3002/:3004 同款）：写进标题下元信息行，
  // 关键信息芯片区不再重复平铺（renderMeta 同步过滤）
  const projectCode = String(((ann.metadata || {}) as Record<string, any>).projectCode ?? '').trim();

  // 定时待处理（2026-11-24 浏览器验收）：只读视图一进来就要看得到完整的处理办法——
  // 列表里的原因只显示一行，只放在编辑表单里的话经办人不点「编辑」就看不到
  const viewDupPendingErr = !editing && ann.status === 'DRAFT' ? scheduledDuplicatePendingErrorOf(ann) : null;

  return (
    <div className="flex flex-col gap-5">
      <button onClick={() => router.push('/notice')} className="flow-back shrink-0 self-start">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flow-back-arrow">
          <path d="M15 18l-6-6 6-6" />
        </svg>
        返回信息列表
      </button>

      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <Megaphone size={17} />
            </div>
            <div className="min-w-0">
              <div className="page-hero__title truncate">{ann.title}</div>
              <div className="page-hero__sub">
                {ann.type === 'BID_NOTICE' && typeof ann.metadata?.method === 'string' && ann.metadata.method.trim() ? ann.metadata.method.trim() : typeLabel[ann.type]}
                {projectCode && <span> · 项目编号 <span className="font-mono font-semibold tracking-tight text-[var(--accent-strong)]">{projectCode}</span></span>}
                {ann.publishDate && <span> · {new Date(ann.publishDate).toLocaleDateString('zh-CN')} 发布</span>}
                {/* 发布单位（2026-10-16）：发布的公告必须标明公司——写时快照；
                    平台级「/」公告（2026-12-08）显示「/」 */}
                <span> · 发布单位：{ann.companyName || '/'}</span>
              </div>
            </div>
          </div>
          <div className="page-hero__right">
            {/* 标题行右侧信息（2026-11-24 用户裁定填充空白）：公示期限状态 + 浏览量
                （浏览自副标题行上移，避免同页重复） */}
            <div className="mr-2 flex items-center gap-3">
              {ann.status === 'PUBLISHED' && ann.publicityEnd && (() => {
                const leftMs = new Date(ann.publicityEnd).getTime() - Date.now();
                const tone: 'blue' | 'orange' | 'gray' = leftMs < 0 ? 'gray' : leftMs <= 3 * 86400000 ? 'orange' : 'blue';
                return (
                  <StatusBadge tone={tone}>
                    公示{leftMs >= 0 ? '中' : '期满'} · 至 {new Date(ann.publicityEnd).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                  </StatusBadge>
                );
              })()}
              <span className="flex items-center gap-1.5 text-[var(--muted-foreground)]" title="累计浏览">
                <Eye size={14} />
                <span className="font-mono text-sm font-bold tabular-nums text-[var(--foreground)]">{ann.viewCount}</span>
                <span className="text-[10px] font-semibold">次浏览</span>
              </span>
            </div>
            {/* 描述性徽章组（采购方式 → 状态类[发布状态/置顶/公开范围]）
                「已发布」「应公开」同属状态/级别，不再被采购方式隔开 */}
            <div className="flex items-center gap-1.5">
              <StatusBadge tone={typeTone[ann.type]}>{ann.type === 'BID_NOTICE' && typeof ann.metadata?.method === 'string' && ann.metadata.method.trim() ? ann.metadata.method.trim() : typeLabel[ann.type]}</StatusBadge>
              <StatusBadge tone={statusTone[ann.status]}>{statusLabel[ann.status]}</StatusBadge>
              {ann.isTop && <StatusBadge tone="red">置顶</StatusBadge>}
              {/* 数据公开范围徽章：「应公开」不展示（2026-11-24 用户裁定——公告默认即应公开，
                  无信息量）；宜公开/可公开/应保密保留提示 */}
              {ann.dataClass && ann.dataClass !== 'public_mandatory' && (
                <StatusBadge tone={ann.dataClass === 'confidential' ? 'red' : 'gray'}>
                  {DATA_CLASS_LABELS[ann.dataClass as keyof typeof DATA_CLASS_LABELS] ?? ann.dataClass}
                </StatusBadge>
              )}
            </div>

            {/* 垂直分隔：描述性元数据与操作区之间 */}
            <div className="mx-1 h-6 w-px shrink-0" style={{ background: 'oklch(0.6 0.04 258 / 0.16)' }} />

            {/* 操作组 */}
            <div className="flex items-center gap-1.5">
              {ann.type === 'PRE_WIN_NOTICE' && ann.status === 'PUBLISHED' && <ConfirmWinnerButton ann={ann} />}
              {!editing ? (
                <>
                  {/* 回收态（HIDDEN/OFFLINE）只读：编辑隐藏、禁用隐藏按钮——恢复只走回收站，避免编辑态状态下拉绕过体系。
                      发布人编辑闸（2026-12-08）：仅发布人本人可编辑（authorId 空的存量公告仅 admin）——
                      其他人操作区只剩「隐藏」；后端 8 个编辑面端点同口径硬闸 */}
                  {ann.status !== 'HIDDEN' && ann.status !== 'OFFLINE'
                    && (ann.authorId == null ? me?.role === 'admin' : ann.authorId === me?.id) && (
                    <button onClick={() => setEditing(true)} className="neu-btn-soft"><Pencil size={14} /> 编辑</button>
                  )}
                  <button
                    onClick={handleHide}
                    className="neu-btn-soft is-danger"
                    disabled={ann.status === 'HIDDEN' || ann.status === 'OFFLINE'}
                  ><EyeOff size={14} /> 隐藏</button>
                </>
              ) : (
                <button onClick={() => setEditing(false)} className="neu-btn-soft"><X size={14} /> 取消编辑</button>
              )}
            </div>
          </div>
        </div>

        {/* 结构化元数据（仅阅读模式且有数据时） */}
        {!editing && renderMeta(ann)}
      </div>

      {viewDupPendingErr && (
        /* 定时任务检出同项目同类型多条待发草稿，不替经办人选择、一条都不发——经办人保留正确的一条、
           隐藏其余后，保留的那条自动发出 */
        <div className="wb-alert wb-alert--warning flex items-start gap-2" role="status">
          <Clock size={14} className="mt-0.5 shrink-0" />
          <span>定时发布已暂停，需要你处理：<strong>{viewDupPendingErr.message}</strong></span>
        </div>
      )}

      {editing ? (
        <EditView ann={ann} onCancel={() => setEditing(false)} onSaved={(updated) => { setAnn(updated); setEditing(false); }} />
      ) : (
        <ReadOnlyView ann={ann} />
      )}
      {dialog}
    </div>
  );
}

/* renderMeta  — 结构化元数据芯片（从 IIFE 提取为独立函数） */
function renderMeta(ann: AnnouncementListItem) {
  const meta = (ann.metadata || {}) as Record<string, any>;
  // amount 无顶层值时从 winner.price 兜底（WIN_NOTICE 中标公示草稿）
  const hasVal = (f: { key: string }) => !!meta[f.key] || (f.key === 'amount' && meta.winner?.price != null);
  // 补遗开标时间调整（2026-11-06）：展示专用键与存量 newDeadline（不在编辑网格 TYPE_META 内）
  const baseFields = TYPE_META[ann.type].slice();
  // 公示列值标签（2026-12-08 用户裁定）：折扣比例/综合评分模式下「中标金额」随列名
  if (ann.type === 'WIN_BID_NOTICE') {
    const vl = meta.bidderPriceMode === 'discount' ? '折扣比例' : meta.bidderPriceMode === 'score' ? '综合评分' : '中标金额';
    const i = baseFields.findIndex((f) => f.key === 'bidder1Price');
    if (i >= 0) baseFields[i] = { ...baseFields[i], label: vl };
    // 多家中标（2026-12-08）：中标人/金额按中标行聚合（无标记回退第一家，存量单家零变化）
    const winnerRows = [
      { name: meta.bidder1Name, price: meta.bidder1Price, win: meta.bidder1Winner },
      { name: meta.bidder2Name, price: meta.bidder2Price, win: meta.bidder2Winner },
      { name: meta.bidder3Name, price: meta.bidder3Price, win: meta.bidder3Winner },
    ].filter((r) => r.name);
    const marked = winnerRows.filter((r) => r.win === '1');
    const winners = marked.length > 0 ? marked : winnerRows.slice(0, 1);
    if (winners.length >= 2) {
      meta.bidder1Name = winners.map((r) => r.name).join('、');
      meta.bidder1Price = winners.map((r) => r.price).filter(Boolean).join('、');
    }
  }
  if (ann.type === 'ADDENDUM') {
    baseFields.push(
      { key: 'newOpenTime', label: '调整后开标时间', date: true },
      { key: 'newDeadline', label: '调整后投标截止时间（存量）', date: true },
    );
  }
  // projectCode 已上移标题元信息行（2026-11-24），芯片区不再重复平铺；编辑表单照常维护
  const allFields = baseFields.filter(f => !f.noHeader).filter(f => f.key !== 'projectCode').filter(hasVal);
  if (allFields.length === 0) return null;
  const shortFields = allFields.filter(f => !f.area);
  const areaFields = allFields.filter(f => f.area);
  return (
    <div style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)", paddingTop: "0.75rem" }}>
      {/* 关键信息卡头（2026-11-24 用户裁定，与 :3004 同款） */}
      <div className="mb-2.5 flex items-center gap-3">
        <span className="text-[12px] font-extrabold tracking-[0.1em] text-[var(--foreground)]">关键信息</span>
        <span className="h-px flex-1" style={{ background: "oklch(0.6 0.04 258 / 0.16)" }} aria-hidden />
      </div>
      <div className="flex flex-col gap-2.5">
        {shortFields.length > 0 && (() => {
          // 两组同排一行（2026-11-24 用户裁定）：基本信息/时间节点——组标签 + chips 横向连排
          const base = shortFields.filter(f => !f.date);
          const times = shortFields.filter(f => f.date);
          const Group = ({ title, items }: { title: string; items: typeof shortFields }) => (
            <span className="flex flex-wrap items-center gap-2">
              <span className="whitespace-nowrap text-[11px] font-bold tracking-[0.08em] text-[var(--muted-foreground)]">{title}</span>
              {items.map(f => {
              // 对象/数组展平：WIN_NOTICE 的 metadata.winner 是对象（供应商名+报价等），
              // 直接渲染对象会抛 "Objects are not valid as a React child" 崩溃页面。
              // 采购文件下载时间：新公告存区间（downloadPeriod），旧公告止点（downloadDeadline）——区间优先
              let raw = f.key === 'downloadDeadline' ? (meta.downloadPeriod ?? meta.downloadDeadline) : meta[f.key];
              if (f.key === 'amount' && !raw && meta.winner?.price != null) raw = meta.winner.price;
              // 下载方式枚举映射（2026-11-24，与 :3004 同款）
              if (f.key === 'downloadMode') raw = String(raw) === 'encrypted' ? '解密下载' : String(raw) === 'paid' ? '付费下载' : '免费下载';
              if (raw && typeof raw === 'object') {
                raw = Array.isArray(raw)
                  ? raw.map((x: any) => x?.supplierName ?? x?.name ?? '').filter(Boolean).join('、')
                  : (raw.supplierName ?? raw.name ?? JSON.stringify(raw));
              }
              let display = raw;
              if (f.date && raw && f.key !== 'downloadDeadline' && f.key !== 'publicityPeriod') {
                // downloadDeadline/publicityPeriod 的值是已格式化中文串——直出不走日期解析（防「待定」）
                const parsed = new Date(raw);
                display = Number.isNaN(parsed.getTime())
                  ? "待定"
                  : parsed.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
              }
              // 预算/成交金额：原始数字精确显示（千分位 + 元，不四舍五入——2026-11-23 用户裁定）
              if ((f.key === "budget" || f.key === "amount") && raw) {
                display = formatYuanExact(raw);
              }
              const isCode = f.key === "projectCode" || f.key === "docNo";
              const isMoney = f.key === "budget" || f.key === "amount";
              const isDate = f.date;
              const labelColor = isCode ? "text-[var(--accent)]" : isMoney ? "text-[var(--success)]" : isDate ? "text-[var(--warning)]" : "text-[var(--muted-foreground)]";
              const valueClass = isCode ? "text-[var(--accent-strong)] font-mono tracking-[-0.02em]" : isMoney ? "text-[var(--success)] font-black text-[0.85rem] tabular-nums" : "text-[var(--foreground)]";
            return (
              <span key={f.key} className="inline-flex items-center gap-2 rounded-[8px] bg-[var(--surface)] px-3 py-1.5 shadow-[inset_0_1px_0_oklch(1_0_0/0.55),1px_1px_2px_oklch(0.55_0.03_258/0.06),-1px_-1px_1px_oklch(1_0_0/0.7)]">
                <span className={"text-[0.65rem] font-bold uppercase tracking-[0.08em] " + labelColor}>{f.label}</span>
                <span className={"text-[0.75rem] font-semibold " + valueClass}>{display}</span>
              </span>
            );
          })}
        </span>
          );
          return (
            // 两组同排一行（2026-11-24 二次裁定：能一行显示必须一行）——横向容器，窄屏才换行
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {base.length > 0 && <Group title="基本信息" items={base} />}
              {times.length > 0 && <Group title="时间节点" items={times} />}
            </div>
          );
        })()}
        {areaFields.map(f => (
          <div key={f.key} className="rounded-[10px] bg-[var(--accent-soft)]/20 px-4 py-3 shadow-[inset_0_1px_0_oklch(1_0_0/0.4),inset_1px_1px_3px_oklch(0.55_0.03_258/0.06),inset_-1px_-1px_3px_oklch(1_0_0/0.6)]">
            <span className="text-[0.6rem] font-bold uppercase tracking-[0.1em] text-[var(--accent-strong)]/70">{f.label}</span>
            <p className="mt-1.5 text-[0.78rem] leading-relaxed text-[var(--foreground)] whitespace-pre-wrap">{meta[f.key]}</p>
          </div>
        ))}
      </div>
      </div>
  );
}

/* C1：预成交公示期满 → 发布成交公告（GB/T 43711 7.5.2.5 两段式第二段） */
function ConfirmWinnerButton({ ann }: { ann: AnnouncementListItem }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();
  const publicityEnded = !!ann.publicityEnd && new Date(ann.publicityEnd).getTime() <= Date.now();

  const handleConfirm = async () => {
    if (!(await confirm({ message: '公示期已满且无异议，确认发布成交公告？确认后将生成成交公告并通知供应商。' }))) return;
    setBusy(true);
    try {
      const { winnerNotice } = await confirmWinnerNotice(ann.id);
      toast.success('成交公告已发布');
      router.push(`/notice/${winnerNotice.id}`);
    } catch (e: any) {
      toast.error(userFacingMessage(e, '发布成交公告失败'));
    } finally {
      setBusy(false);
    }
  };

  if (!publicityEnded) {
    return <StatusBadge tone="gray">公示期至 {ann.publicityEnd ? new Date(ann.publicityEnd).toLocaleDateString('zh-CN') : '—'}</StatusBadge>;
  }
  return (
    <>
      <button onClick={handleConfirm} disabled={busy} className="neu-btn-primary !h-[30px] !px-3 !text-xs disabled:opacity-50">
        {busy ? '发布中…' : '发布成交公告'}
      </button>
      {dialog}
    </>
  );
}

/* 只读展示 */
function ReadOnlyView({ ann }: { ann: AnnouncementListItem }) {
  const [attachments, setAttachments] = useState<AnnouncementAttachment[]>([]);
  const [bidDoc, setBidDoc] = useState<BidDocumentManage | null>(null);
  const [participants, setParticipants] = useState<ParticipantsResult | null>(null);
  const [localAiSummary, setLocalAiSummary] = useState<string | undefined>(ann.aiSummary);
  useEffect(() => {
    listAttachments(ann.id).then(setAttachments).catch(() => {});
    if (ann.type === 'BID_NOTICE' || ann.type === 'ADDENDUM') getBidDocument(ann.id).then(setBidDoc).catch(() => setBidDoc(null));
    // 投标情况：与公告列表「投标情况」同源同步（下载采购文件 ∪ 登记投标的供应商）
    // 30s 轮询 + 回前台即时刷新（2026-11-13，同列表弹窗口径）：供应商侧确认意向/下载/投递自动跟进
    if (ann.type === 'BID_NOTICE') {
      const loadParticipants = () => getParticipants(ann.id).then(setParticipants).catch(() => {});
      loadParticipants();
      const timer = setInterval(loadParticipants, 30_000);
      const onVisible = () => { if (document.visibilityState === 'visible') loadParticipants(); };
      document.addEventListener('visibilitychange', onVisible);
      return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
    }
  }, [ann.id, ann.type]);

  const aiSummary = localAiSummary ?? ann.aiSummary;

  const handleGenerateSummary = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      const result = await generateSummary(ann.id);
      if (result.aiSummary) { setLocalAiSummary(result.aiSummary); toast.success("摘要已生成"); }
      else { toast.error("AI 返回空摘要"); }
    } catch (err: any) { toast.error(userFacingMessage(err, "生成失败")); }
    finally { btn.disabled = false; }
  };

  // 同 IP 多家供应商标红（2026-12-08 用户裁定，与列表弹窗同口径）
  const sharedIps = useMemo(
    () => (participants ? collectSharedIps(participants.suppliers) : new Set<string>()),
    [participants],
  );
  const ipTag = (ip: string | null | undefined) =>
    ip ? <span className={sharedIps.has(ip) ? 'font-semibold text-[var(--danger)]' : undefined}>（IP {ip}）</span> : null;

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
      {/* 左列：正文 —— 凸起卡片 */}
      <div className="neu-table-card min-w-0">
        <div className="p-5 sm:p-6">
          <style>{NOTICE_DOC_CONTENT_CSS}</style>
          {ann.content ? (
            <div
              className="notice-doc-content prose prose-sm text-[var(--foreground)] leading-relaxed break-words [&_table]:w-full [&_table]:border-collapse [&_table_td]:border [&_table_td]:border-[var(--border)] [&_table_td]:px-3 [&_table_td]:py-2 [&_table_td]:break-all [&_table_th]:border [&_table_th]:border-[var(--border)] [&_table_th]:px-3 [&_table_th]:py-2 [&_table_th]:bg-[var(--muted)]/60 [&_h2]:text-lg [&_h2]:font-bold [&_h2]:mt-5 [&_h2]:mb-2 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-4 [&_p]:mb-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5"
              dangerouslySetInnerHTML={{ __html: normalizeAnnouncementContentHtml(ann.content, ann.title) }}
            />
          ) : (
            <p className="py-12 text-center text-sm text-[var(--muted-foreground)]">暂无正文内容</p>
          )}
        </div>
      </div>

      {/* 右列：附件 + 招标文件 + 摘要 —— 全部凸起卡片，无可见框线 */}
      <div className="flex flex-col gap-4 min-w-0">
        {attachments.length > 0 && (
          <div className="neu-table-card p-4">
            <div className="flex items-center gap-2 mb-3">
              <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">附件</span>
              <span className="neu-tab-count ml-auto">{attachments.length}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {attachments.map(a => (
                <a key={a.id} href={"/api/upload/files/" + a.fileAsset.id} target="_blank" rel="noreferrer"
                  className="flex items-center justify-between rounded-[8px] bg-[var(--surface)] px-3 py-2 text-sm font-medium text-[var(--accent)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5),1px_1px_2px_oklch(0.55_0.03_258/0.05),-1px_-1px_1px_oklch(1_0_0/0.6)] transition-shadow hover:shadow-[inset_0_1px_0_oklch(1_0_0/0.6),2px_2px_4px_oklch(0.55_0.03_258/0.1),-1px_-1px_2px_oklch(1_0_0/0.7)]">
                  <span className="min-w-0 break-words leading-snug">{a.title}</span>
                  <span className="ml-2 shrink-0 text-[11px] text-[var(--muted-foreground)] tabular-nums">{(a.fileAsset.size / 1024).toFixed(0)} KB</span>
                </a>
              ))}
            </div>
          </div>
        )}
        {bidDoc && (
          <div className="neu-table-card p-4">
            <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">采购文件</span>
            <div className="mt-3 rounded-[10px] bg-[var(--surface)] p-3 shadow-[inset_0_1px_0_oklch(1_0_0/0.5),1px_1px_3px_oklch(0.55_0.03_258/0.06),-1px_-1px_2px_oklch(1_0_0/0.6)]">
              <p className="text-sm font-bold text-[var(--foreground)] break-words leading-snug"><Lock size={13} className="inline shrink-0" /> {bidDoc.title || bidDoc.fileName}</p>
              <p className="mt-1 text-[11px] text-[var(--muted-foreground)] break-words leading-snug">{bidDoc.fileName && bidDoc.fileName !== (bidDoc.title || bidDoc.fileName) && <>{bidDoc.fileName} · </>}{(bidDoc.fileSize / 1024).toFixed(0)} KB · {bidDoc.downloadCount} 次下载</p>
              {bidDoc.requirePayment && <span className="mt-1 inline-flex text-[11px] font-semibold text-[var(--warning)]">需付费下载</span>}
            </div>
          </div>
        )}
        <div className="neu-table-card p-4">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">摘要</span>
            <button
              onClick={handleGenerateSummary}
              className="neu-btn-xs ml-auto shrink-0"
            ><Sparkles size={11} /> AI 摘要</button>
          </div>
          <p className="text-[0.8rem] leading-relaxed text-[var(--foreground)] whitespace-pre-wrap break-words">{aiSummary || '点击「AI 摘要」按钮生成'}</p>
        </div>

        {/* 投标情况：与公告列表「投标情况」同源（下载采购文件 ∪ 登记投标的供应商），实时同步 */}
        {ann.type === 'BID_NOTICE' && (
          <div className="neu-table-card p-4">
            <div className="flex items-center gap-2 mb-3">
              <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">投标情况</span>
              {participants && (
                <span className="neu-tab-count ml-auto">{participants.stats.total} 家参与 · {participants.stats.intentConfirmed} 家已确认参与 · {participants.stats.submitted} 家已投递</span>
              )}
            </div>
            {participants === null ? (
              <p className="text-[0.8rem] text-[var(--muted-foreground)]">加载中…</p>
            ) : participants.suppliers.length === 0 ? (
              <p className="text-[0.8rem] leading-relaxed text-[var(--muted-foreground)]">暂无供应商参与——供应商下载采购文件或投递后显示于此。</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {participants.suppliers.map((s) => (
                  <div
                    key={s.supplierName}
                    className="flex items-center justify-between gap-2 rounded-[8px] bg-[var(--surface)] px-3 py-2 shadow-[inset_0_1px_0_oklch(1_0_0/0.5),1px_1px_2px_oklch(0.55_0.03_258/0.05),-1px_-1px_1px_oklch(1_0_0/0.6)]"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-[var(--foreground)]" title={s.supplierName}>{s.supplierName}</p>
                      <p className="text-[11px] leading-snug text-[var(--muted-foreground)]">
                        {s.lastDownloadAt
                          ? <>最近下载 {new Date(s.lastDownloadAt).toLocaleString('zh-CN')}{ipTag(s.lastDownloadIp)}</>
                          : '未下载过采购文件'}
                        {s.intentConfirmedAt && <> · 确认参与于 {new Date(s.intentConfirmedAt).toLocaleString('zh-CN')}{ipTag(s.confirmedIp)}</>}
                        {s.downloadCount > 0 && ` · ${s.downloadCount} 次`}
                        {s.submittedAt && <> · 投递于 {new Date(s.submittedAt).toLocaleString('zh-CN')}{ipTag(s.submittedIp)}</>}
                      </p>
                    </div>
                    {s.withdrawn ? (
                      <span className="shrink-0 rounded-[6px] bg-[var(--muted)]/60 px-2 py-0.5 text-[11px] font-semibold text-[var(--muted-foreground)]">已撤回</span>
                    ) : s.submitted ? (
                      <span className="shrink-0 rounded-[6px] bg-[rgba(92,181,150,0.12)] px-2 py-0.5 text-[11px] font-semibold text-[rgba(78,150,124,1)]">已投递</span>
                    ) : (
                      <span className="shrink-0 rounded-[6px] bg-[var(--muted)]/60 px-2 py-0.5 text-[11px] font-semibold text-[var(--muted-foreground)]">未投递</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* 编辑视图 */
function EditView({ ann, onCancel, onSaved }: { ann: AnnouncementListItem; onCancel: () => void; onSaved: (updated: AnnouncementListItem) => void }) {
  const [type, setType] = useState<AnnouncementType>(ann.type);
  const [title, setTitle] = useState(ann.title);
  // 正文载入即过公文归一（2026-12-07 用户裁定「编辑时的正文内容输入框」格式优化）：
  // 粘连标题拆为居中标题段、「一、」节标题加粗、编号项拆段——与只读视图同一归一函数，
  // 编辑器内所见即所得；保存落库的是结构化 HTML（各读端归一幂等，消毒保留 p 的 class）
  const [content, setContent] = useState(() => normalizeAnnouncementContentHtml(ann.content, ann.title));
  const [summary, setSummary] = useState(ann.summary || '');
  // 摘要多行完整显示（2026-12-07 用户裁定）：textarea 随内容自动增高（最低两行），
  // 高度与竖向内边距走内联——.neu-input 是未分层手写类，工具类压不过它的 44px/零竖 padding
  const summaryRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = summaryRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 56)}px`;
  }, [summary]);
  const [status, setStatus] = useState<AnnouncementStatus>(ann.status);
  const [isTop, setIsTop] = useState(ann.isTop);
  const [publishDate, setPublishDate] = useState(ann.publishDate ? ann.publishDate.slice(0, 10) : localDateInputValue());
  const buildMeta = (t: AnnouncementType) => {
    const out: Record<string, string> = {};
    const m = (ann.metadata || {}) as Record<string, any>;
    for (const f of TYPE_META[t]) {
      const v = m[f.key];
      // 对象值（WIN_NOTICE 的 winner）在输入框里只展示供应商名，保存时再还原对象（见 save）
      out[f.key] = v == null ? '' : (typeof v === 'object' ? (v.supplierName ?? v.name ?? '') : String(v));
    }
    // 中标公告（2026-12-22 删行防丢）：备注/公示期两键不展示、随保存原样回写
    if (t === 'WIN_BID_NOTICE') {
      out.remark = m.remark == null ? '' : String(m.remark);
      out.publicityPeriod = m.publicityPeriod == null ? '' : String(m.publicityPeriod);
    }
    // 补遗公告「引用采购文件」开关与「开标时间调整」（不在 TYPE_META 通用网格，2026-11-06）；
    // newDeadline 为存量键隐性带走（保存时原样回写，不展示）
    if (t === 'ADDENDUM') {
      out.refBidDoc = m.refBidDoc === '1' ? '1' : '';
      out.openTimeChanged = m.openTimeChanged === '1' ? '1' : '';
      out.newOpenTime = m.newOpenTime ? String(m.newOpenTime).slice(0, 16) : '';
      out.newDeadline = m.newDeadline ? String(m.newDeadline) : '';
    }
    return out;
  };
  const [metadata, setMetadata] = useState<Record<string, string>>(() => buildMeta(ann.type));
  // 可见范围固定全部可见（2026-11-06 用户裁定）：编辑存量 RESTRICTED 公告时立即归一为 PUBLIC
  // （保存即转换，配置区带提示行）；restrictedSupplierIds 由 configToMetadata 对 PUBLIC 恒清空。
  const [wasRestricted] = useState(() => configFromMetadata(ann.metadata).visibility === 'RESTRICTED');
  const [publishConfig, setPublishConfig] = useState<PublishConfig>(() => {
    const init = configFromMetadata(ann.metadata);
    const normalized = init.visibility === 'RESTRICTED' ? { ...init, visibility: 'PUBLIC' as const, restrictedSupplierIds: [] } : init;
    // 已发布公告编辑恒为立即语义（2026-12-22 用户裁定）：残留 scheduledPublishDate（定时发出后
    // 键未清）是「编辑后仍显示设定时发布」的根——强制 immediate，保存即剥键；定时草稿（DRAFT）
    // 不强制，隐藏保留（保存草稿不拆弹，2026-10-29 裁定）
    return ann.status === 'PUBLISHED' ? { ...normalized, scheduleMode: 'immediate' as const, scheduledPublishDate: '' } : normalized;
  });
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();
  const [attachments, setAttachments] = useState<AnnouncementAttachment[]>([]);
  const [bidDoc, setBidDoc] = useState<BidDocumentManage | null>(null);

  const loadExtras = useCallback(async () => {
    try { setAttachments(await listAttachments(ann.id)); } catch {}
    // 补遗公告可引用采购文件（2026-11-06）：与采购公告同链管理/回显
    if (type === 'BID_NOTICE' || type === 'ADDENDUM') { try { setBidDoc(await getBidDocument(ann.id)); } catch { setBidDoc(null); } }
  }, [ann.id, type]);
  useEffect(() => { loadExtras(); }, [loadExtras]);

  const onTypeChange = (t: AnnouncementType) => { setType(t); setMetadata(buildMeta(t)); };

  // 结构化长文本字段「AI 生成/优化」（2026-12-09，与新建页同款）：值为空=结合上下文生成、
  // 非空=优化润色；上下文=标题/类型/正文/已填兄弟字段；单飞，结果回填表单不落库
  const [aiFieldBusy, setAiFieldBusy] = useState<string | null>(null);
  const aiGenerateField = async (f: { key: string; label: string }) => {
    if (aiFieldBusy) return;
    setAiFieldBusy(f.key);
    try {
      const r = await aiGenerateAnnouncementField({
        fieldKey: f.key,
        fieldLabel: f.label,
        currentValue: metadata[f.key] || '',
        context: {
          title,
          typeLabel: typeLabel[type],
          content,
          siblings: Object.fromEntries(
            TYPE_META[type].filter(x => x.key !== f.key).map(x => [x.label, metadata[x.key] || '']),
          ),
        },
      });
      if (r.content) setMetadata(m => ({ ...m, [f.key]: r.content }));
      else toast.error('AI 未返回内容，请稍后重试');
    } catch (e) {
      toast.error(userFacingMessage(e, 'AI 生成失败，请稍后重试'));
    } finally {
      setAiFieldBusy(null);
    }
  };

  // 摘要 AI 生成/优化（2026-12-10 用户裁定）：走字段端点 summary 专项（服务端按
  // fieldKey=summary 切归纳型摘要口径：160-240 汉字/不重复标题/按类型提炼重点）；
  // 上下文含正文；编辑表单摘要为草稿态，回填 textarea 不落库——与详情区那枚按已存
  // 公告 id 直改库的「AI 摘要」按钮是两条链，互不影响
  const runSummaryAi = async () => {
    if (aiFieldBusy) return;
    setAiFieldBusy('summary');
    try {
      const r = await aiGenerateAnnouncementField({
        fieldKey: 'summary',
        fieldLabel: '摘要',
        currentValue: summary,
        context: {
          title,
          typeLabel: typeLabel[type],
          content,
          siblings: Object.fromEntries(TYPE_META[type].map(x => [x.label, metadata[x.key] || ''])),
        },
      });
      if (r.content) setSummary(r.content);
      else toast.error('AI 未返回内容，请稍后重试');
    } catch (e) {
      toast.error(userFacingMessage(e, 'AI 生成失败，请稍后重试'));
    } finally {
      setAiFieldBusy(null);
    }
  };

  // 正文双按钮（2026-12-09 用户裁定，与新建页同款）：「AI 生成/优化」按正文空否自动选模式
  // （空=结合字段上下文生成、非空=润色改写），「自动调整格式」固定 format——服务端要求
  // optimize/format 正文须有文字，格式按钮对空正文先拦；两按钮共享单飞 busy。
  // 上下文=标题/类型/TYPE_META 全字段；结果过公文归一后回填编辑器（幂等）。
  const [aiBodyBusy, setAiBodyBusy] = useState<'ai' | 'format' | null>(null);
  const bodyHasText = () => content.replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, '').trim().length > 0;
  const runBodyAi = async (which: 'ai' | 'format') => {
    if (aiBodyBusy) return;
    const hasText = bodyHasText();
    if (which === 'format' && !hasText) { toast.error('正文为空，请先生成或填写内容'); return; }
    setAiBodyBusy(which);
    try {
      const r = await aiGenerateAnnouncementBody({
        mode: which === 'format' ? 'format' : hasText ? 'optimize' : 'generate',
        title,
        typeLabel: typeLabel[type],
        currentValue: content,
        siblings: Object.fromEntries(TYPE_META[type].map(x => [x.label, metadata[x.key] || ''])),
        // 结尾落款（2026-12-10 用户裁定）：发布单位=公告归属快照（编辑不改归属），日期=发布日期字段
        publisherName: ann.companyName || '',
        publishDate,
      });
      if (r.content) setContent(normalizeAnnouncementContentHtml(r.content, title));
      else toast.error(which === 'format' ? '未产生格式调整，正文已是规范结构' : 'AI 未返回内容，请稍后重试');
    } catch (e) {
      toast.error(userFacingMessage(e, which === 'format' ? '格式调整失败，请稍后重试' : 'AI 生成失败，请稍后重试'));
    } finally {
      setAiBodyBusy(null);
    }
  };

  /** 补遗「改变开标时间」：按项目编号解析 PMI 后预填当前轮开标时间（只读 refs 不建项目，
   *  已有值不覆盖；解析失败留空由用户填写）——查全视野（公告可能关联他人创建的项目） */
  const enableOpenTimeChange = async () => {
    setMetadata(prev => ({ ...prev, openTimeChanged: '1' }));
    if (metadata.newOpenTime) return;
    const code = metadata.projectCode?.trim();
    if (!code) return;
    try {
      const items = await fetchProjectManagementList('ACTIVE');
      const pm = items.find(i => i.projectCode === code);
      if (!pm) return;
      const refs = await fetchPmBidProjectRefs(pm.id);
      const ref = [...(refs || [])].sort((a, b) => (b.round ?? 0) - (a.round ?? 0))[0];
      const raw = ref?.openTime || ref?.roundOpeningTime;
      if (!raw) return;
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return;
      const pad = (n: number) => String(n).padStart(2, '0');
      const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      setMetadata(prev => (prev.newOpenTime ? prev : { ...prev, newOpenTime: local }));
    } catch { /* 预填失败不阻塞 */ }
  };

  /** 编辑保存的 metadata 组装（2026-12-09 抽取）：保存与发布预览共用——预览所见即落库 meta。
   *  基底=原 metadata 的未识别键整体沿用（2026-12-08 编辑面匹配修复）：编辑表单按字段表
   *  重建 metadata，此前白名单外的系统键会被整体丢弃——中标公告的 bidder2/3（第二三名）、
   *  折扣比例模式（bidderPriceMode）、中标行标记（bidderNWinner）、发布联动写入的候选名单
   *  （winCandidates）、阳光同步快照（sunshinePublish）与推送留痕（sunshinePushResult）等
   *  编辑一次即丢。现改为「表单键以表单为准（可清空=删键），表单外的键原样保留」；
   *  后端 update 仍整体覆盖（changeRound/scheduledPublishError 沿用语义不变），由载荷带全。 */
  const buildSaveMeta = () => {
    const meta: Record<string, any> = { ...(((ann.metadata || {}) as Record<string, any>)) };
    for (const f of TYPE_META[type]) {
      if (metadata[f.key]?.trim()) meta[f.key] = metadata[f.key].trim();
      else delete meta[f.key];
    }
    // 补遗「引用采购文件」开关与「开标时间调整」随 meta 落库（2026-11-06；关=不写键）；存量 newDeadline 原样保留
    if (type === 'ADDENDUM') {
      if (metadata.refBidDoc === '1') meta.refBidDoc = '1';
      if (metadata.openTimeChanged === '1') {
        meta.openTimeChanged = '1';
        if (metadata.newOpenTime) meta.newOpenTime = metadata.newOpenTime;
      }
      if (metadata.newDeadline) meta.newDeadline = metadata.newDeadline;
    }
    // WIN_NOTICE：winner 是结构化对象（供应商名+报价+得分）。编辑表单只改供应商名，
    // 保存时保留原对象（仅覆盖 supplierName），避免 String(object)="[object Object]" 破坏 metadata
    if (type === 'WIN_NOTICE') {
      const orig = (ann.metadata || {}) as Record<string, any>;
      const origWinner = orig.winner;
      if (origWinner && typeof origWinner === 'object') {
        meta.winner = { ...origWinner, supplierName: (meta.winner || origWinner.supplierName)?.trim() };
      }
    }
    return meta;
  };

  const save = async (targetStatus: AnnouncementStatus, opts?: { immediate?: boolean }): Promise<AnnouncementPublishResult | null> => {
    if (!title.trim()) { toast.error('请填写标题'); return null; }
    // 定时发布：实际保存为 DRAFT，由 scheduler 到点自动发布；
    // immediate（2026-12-07「立即更新」）：忽略残留定时配置原位落库，已发布不回退草稿
    const actualStatus: AnnouncementStatus =
      !opts?.immediate && targetStatus === 'PUBLISHED' && publishConfig.scheduleMode === 'scheduled' && publishConfig.scheduledPublishDate
        ? 'DRAFT'
        : targetStatus;
    setBusy(true);
    const meta = buildSaveMeta();
    // draft 闸（2026-10-23 修正，与 notice/new 同款）：按用户动作（targetStatus）判定——
    // 定时发布落库态也是 DRAFT，此前误用 actualStatus 把 scheduledPublishDate 剥掉致定时失效。
    const finalMeta = configToMetadata(publishConfig, meta, { draft: targetStatus === 'DRAFT' });
    const payload = { title, content, type, summary, status: actualStatus, isTop, publishDate, metadata: finalMeta, ...(type === 'BID_NOTICE' || type === 'ADDENDUM' || type === 'PREQUAL_NOTICE' ? { relatedProjectCode: meta.projectCode || null } : {}) };
    try { return await updateAnnouncement(ann.id, payload as any); }
    catch (e: any) { toast.error(userFacingMessage(e, '保存失败')); return null; }
    finally { setBusy(false); }
  };

  // 定时保留提示（2026-10-29 裁定，审计 D）：保存草稿不再静默剥定时——配置区仍是定时态时
  // 明确告知定时照常生效，取消定时须切回「立即发布」再存。
  const saveDraft = async () => {
    const s = await save('DRAFT');
    if (s) {
      if (publishConfig.scheduleMode === 'scheduled' && publishConfig.scheduledPublishDate) {
        toast.info(`草稿已保存，定时发布仍生效（${publishConfig.scheduledPublishDate.replace('T', ' ')}）`);
      } else {
        toast.success('草稿已保存');
      }
      onSaved(s);
    }
  };
  // 发布拆两段（2026-12-09 用户裁定，与新建页同款）：发布按钮只做校验段（不通过原地 toast、
  // 不弹窗），通过后弹发布预览——「确认发布」才执行落库段（行为零变化，按钮文案不变）。
  const [previewOpen, setPreviewOpen] = useState(false);
  const startPublish = async () => {
    if (publishConfig.scheduleMode === 'scheduled' && !publishConfig.scheduledPublishDate) { toast.error('请设置定时发布时间'); return; }
    // 补遗/资格预审必须关联项目（2026-11-06 用户裁定）——编辑页以项目编号为准
    if ((type === 'ADDENDUM' || type === 'PREQUAL_NOTICE') && !metadata.projectCode?.trim()) {
      toast.error(type === 'ADDENDUM' ? '补遗公告须填写关联项目编号' : '资格预审公告须填写关联项目编号');
      return;
    }
    // 补遗澄清/修改内容必填（2026-11-06 用户裁定）
    if (type === 'ADDENDUM' && !metadata.changes?.trim()) {
      toast.error('请填写澄清/修改内容');
      return;
    }
    if (type === 'ADDENDUM' && metadata.openTimeChanged === '1' && !metadata.newOpenTime) {
      toast.error('已选择改变开标时间，请填写调整后开标时间');
      return;
    }
    if (type === 'BID_NOTICE' && !bidDoc && publishConfig.scheduleMode === 'immediate' && !(await confirm({ message: '该采购公告尚未上传采购文件，确认直接发布？' }))) return;
    // 补遗声明引用采购文件但尚未上传：发布前确认（同采购公告口径，2026-11-06）
    if (type === 'ADDENDUM' && metadata.refBidDoc === '1' && !bidDoc && publishConfig.scheduleMode === 'immediate' && !(await confirm({ message: '该补遗公告声明引用采购文件但尚未上传，确认直接发布？' }))) return;
    setPreviewOpen(true);
  };
  const confirmPublish = async () => {
    if (busy) return;
    const s = await save('PUBLISHED');
    if (s) {
      setPreviewOpen(false);
      toast.success(publishConfig.scheduleMode === 'scheduled' ? `已设定定时发布（${publishConfig.scheduledPublishDate.replace('T', ' ')}）` : '已发布');
      // 联动失败不静默（2026-10-30）：流标/采购公告发布但联动未完成时亮出服务端警示
      if (s.projectSyncWarning) toast.error(s.projectSyncWarning);
      if ((s as any).openTimeSyncWarning) toast.error((s as any).openTimeSyncWarning);
      onSaved(s);
    }
  };

  /** 立即更新（2026-12-07 用户裁定，采购公告）：正文等内容按本次编辑原位落库——
   *  已发布保持发布（忽略残留定时配置、不回退草稿，configToMetadata 同步剥定时键），
   *  草稿保持草稿（定时约定保留）。发布动作收口到发布向导，编辑页不再提供发布/定时语义 */
  const updateNow = async () => {
    const s = await save(ann.status === 'PUBLISHED' ? 'PUBLISHED' : 'DRAFT', { immediate: true });
    if (s) {
      toast.success('内容已更新');
      if (s.projectSyncWarning) toast.error(s.projectSyncWarning);
      if ((s as any).openTimeSyncWarning) toast.error((s as any).openTimeSyncWarning);
      onSaved(s);
    }
  };

  // 定时待处理（2026-11-24）：同项目同类型有多条待发定时草稿，到点一条都不发——未到点就提前亮出
  const dupPendingErr = ann.status === 'DRAFT' ? scheduledDuplicatePendingErrorOf(ann) : null;

  return (
    <div className="flex flex-col gap-5">
      {/* 中标公告结构化边界（2026-12-08 编辑面匹配）：候选行、中标标记（多家中标）、公示列
          （报价/折扣比例）等结构化内容与第六点句式由定标发布向导生成——此处直接改正文不会
          重算句式，需要调整候选与中标结构请从项目「定标」步骤重新发布 */}
      {type === 'WIN_BID_NOTICE' && (
        <div className="wb-alert wb-alert--info flex items-start gap-2 !p-3">
          <Info size={13} className="mt-0.5 shrink-0" />
          <span className="text-xs leading-5">
            本页维护标题、正文、项目编号与公示期等信息；中标候选行、中标标记（多家并列中标）与公示列（投标人报价／折扣比例）由项目「定标」步骤的发布向导生成——如需调整这些结构化内容，请从项目管理重新发布。
          </span>
        </div>
      )}
      <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
      <div className="neu-table-card p-5 space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-semibold text-[var(--muted-foreground)] mb-1.5">类型</label>
            <select value={type} onChange={e => onTypeChange(e.target.value as AnnouncementType)} className="neu-input" disabled>
              {/* 2026-10-23 用户裁定：合同/履行结果公告由合同与履约流程自动生成（contract.service/
                  project-management.service），不提供手工发布/转入入口——类型选项剔除；已是该类的
                  存量公告保留自身选项（仅展示，防下拉值悬空），但不可被其它公告切换进去 */}
              {((Object.keys(typeLabel) as AnnouncementType[]).filter(t => !['CONTRACT_NOTICE', 'PERFORMANCE_NOTICE'].includes(t) || t === type).sort((a, b) => ANNOUNCEMENT_TYPE_ORDER.indexOf(a) - ANNOUNCEMENT_TYPE_ORDER.indexOf(b))).map(t => <option key={t} value={t}>{typeLabel[t]}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--muted-foreground)] mb-1.5">状态</label>
            {/* R7-3③：状态下拉是死控件（save 用保存/发布按钮决定的状态，此处从不被读取）——
                改只读展示，状态变更请用下方「保存草稿/发布」按钮（下架入口 2026-11-16 已移除） */}
            <span className="neu-input inline-flex items-center px-3 text-sm !text-[var(--muted-foreground)]">{ANN_STATUS_LABEL[status] ?? status}</span>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--muted-foreground)] mb-1.5">发布时间</label>
            <input type="date" value={publishDate} onChange={e => setPublishDate(e.target.value)} className="neu-input" />
          </div>
        </div>
        <div>
          <label className="block text-xs font-semibold text-[var(--muted-foreground)] mb-1.5">标题</label>
          <input value={title} onChange={e => setTitle(e.target.value)} className="neu-input" placeholder="信息标题…" />
        </div>
        <label className="flex items-center gap-2 text-sm text-[var(--muted-foreground)]">
          <input type="checkbox" checked={isTop} onChange={e => setIsTop(e.target.checked)} className="accent-[var(--accent)]" />置顶
        </label>

        {/* 结构化元数据 —— 内凹底色区，无可见框线。
            采购公告不渲染本区（2026-12-07 用户裁定删除）：要素字段维护收口到发布向导与
            项目「变更」弹窗（改已发布公告要素须发变更公告）；metadata 状态与保存链不动，
            删区不删数据 */}
        {type !== 'BID_NOTICE' && (
        <div className="rounded-xl bg-[var(--accent-soft)]/15 p-5 shadow-[inset_0_1px_0_oklch(1_0_0/0.3),inset_1px_1px_4px_oklch(0.55_0.03_258/0.06),inset_-1px_-1px_4px_oklch(1_0_0/0.5)]">
          <div className="text-xs font-bold text-[var(--accent-strong)] mb-4">{typeLabel[type]} — 关键信息</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {(type === 'WIN_BID_NOTICE'
              ? TYPE_META[type].map((f) => f.key === 'bidder1Price'
                ? { ...f, label: (metadata.bidderPriceMode === 'discount' ? '折扣比例' : metadata.bidderPriceMode === 'score' ? '综合评分' : '中标金额') }
                : f)
              : TYPE_META[type]).map(f => (
              <div key={f.key} className={f.area ? 'sm:col-span-2' : ''}>
                {/* AI 生成/优化（2026-12-09，与新建页同款）：仅长文本字段（area）——
                    短文本多为事实性字段（文号/日期/联系方式），AI 易编造不加 */}
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="block text-xs font-semibold text-[var(--muted-foreground)]">{f.label}{f.required && <span className="text-[var(--danger)]"> *</span>}</label>
                  {/* AI 钮图标化（2026-12-10 用户裁定「过于散乱」，与新建页同款） */}
                  {f.area && (
                    <button type="button" onClick={() => aiGenerateField(f)} disabled={aiFieldBusy !== null}
                      title={aiFieldBusy === f.key ? 'AI 生成中…' : (metadata[f.key] || '').trim() ? 'AI 优化：在现有内容上润色' : 'AI 生成：结合标题与正文生成'}
                      aria-label={aiFieldBusy === f.key ? 'AI 生成中' : (metadata[f.key] || '').trim() ? 'AI 优化' : 'AI 生成'}
                      className="neu-btn-xs is-info shrink-0">
                      {aiFieldBusy === f.key ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                    </button>
                  )}
                </div>
                {f.area
                  ? <textarea value={metadata[f.key] || ''} placeholder={f.ph} onChange={e => setMetadata({ ...metadata, [f.key]: e.target.value })} onPaste={e => handleListFormatPaste(e, next => setMetadata({ ...metadata, [f.key]: next }))} className="neu-input h-20 resize-none" />
                  : f.date
                    ? <input type="datetime-local" value={toDateInputValue(metadata[f.key] || '')} onChange={e => setMetadata({ ...metadata, [f.key]: e.target.value })} className="neu-input" />
                    : <input value={metadata[f.key] || ''} placeholder={f.ph} onChange={e => setMetadata({ ...metadata, [f.key]: e.target.value })} className="neu-input" />
                }
              </div>
            ))}
          </div>
          {/* 补遗：开标时间调整（2026-11-06 用户裁定）——不改变沿用所关联公告/项目的开标时间；改变则发布时联动项目全部开标时间 */}
          {type === 'ADDENDUM' && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">开标时间</span>
              <div className="neu-segment" role="group" aria-label="开标时间" data-index={metadata.openTimeChanged === '1' ? '1' : '0'}>
                <span aria-hidden className="neu-segment-thumb" />
                <button type="button" aria-pressed={metadata.openTimeChanged !== '1'} onClick={() => setMetadata({ ...metadata, openTimeChanged: '' })} className="neu-segment-btn">不改变</button>
                <button type="button" aria-pressed={metadata.openTimeChanged === '1'} onClick={enableOpenTimeChange} className="neu-segment-btn">改变</button>
              </div>
              {metadata.openTimeChanged === '1' ? (
                <input type="datetime-local" value={toDateInputValue(metadata.newOpenTime || '')} onChange={e => setMetadata({ ...metadata, newOpenTime: e.target.value })} className="neu-input !w-[13.5rem]" />
              ) : (
                <span className="text-[11px] text-[var(--muted-foreground)]">沿用所关联公告/项目的开标时间</span>
              )}
              {metadata.openTimeChanged === '1' && metadata.newOpenTime && new Date(metadata.newOpenTime).getTime() - Date.now() < 3 * 86400000 && (
                <p className="w-full text-[11px] font-medium text-[var(--warning)]">新开标时间距现在不足 3 日——请保证供应商有足够时间编制投递文件（GB/T 43711 7.2.6.2）</p>
              )}
            </div>
          )}
        </div>
        )}

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label className="block text-xs font-semibold text-[var(--muted-foreground)]">正文内容</label>
            {/* 正文 AI 双按钮（2026-12-09 用户裁定，与新建页同款）：AI 生成/优化（按正文空否自动选模式）+ 自动调整格式 */}
            <span className="flex items-center gap-2">
              <button type="button" onClick={() => runBodyAi('ai')} disabled={aiBodyBusy !== null} className="neu-btn-xs is-info gap-1">
                <Sparkles size={11} />{aiBodyBusy === 'ai' ? 'AI 生成中…' : bodyHasText() ? 'AI 优化' : 'AI 生成'}
              </button>
              <button type="button" onClick={() => runBodyAi('format')} disabled={aiBodyBusy !== null} className="neu-btn-xs gap-1">
                <Wand2 size={12} />{aiBodyBusy === 'format' ? '调整中…' : '自动调整格式'}
              </button>
            </span>
          </div>
          <RichTextEditor value={content} onChange={setContent} placeholder="开始输入正文内容…" contentClassName="notice-doc-content" />
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label className="block text-xs font-semibold text-[var(--muted-foreground)]">摘要</label>
            {/* 摘要 AI 生成/优化（2026-12-10 用户裁定）：走字段端点 summary 专项——见 runSummaryAi；
                图标化与字段钮同款（用户裁定「过于散乱」当日二段） */}
            <button type="button" onClick={runSummaryAi} disabled={aiFieldBusy !== null}
              title={aiFieldBusy === 'summary' ? 'AI 生成中…' : summary.trim() ? 'AI 优化：在现有摘要上润色（收敛到 160-240 字）' : 'AI 生成：按归纳型摘要口径提炼正文'}
              aria-label={aiFieldBusy === 'summary' ? 'AI 生成中' : summary.trim() ? 'AI 优化' : 'AI 生成'}
              className="neu-btn-xs is-info shrink-0">
              {aiFieldBusy === 'summary' ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
            </button>
          </div>
          <textarea ref={summaryRef} value={summary} onChange={e => setSummary(e.target.value)} placeholder="简要概述…"
            className="neu-input resize-none overflow-hidden leading-relaxed" style={{ padding: '10px 14px' }} />
        </div>


      </div>

      <div className="flex flex-col gap-4 min-w-0">
        <AttachmentEditSection annId={ann.id} attachments={attachments} onChanged={loadExtras} />
        {type === 'BID_NOTICE' && <BidDocEditSection annId={ann.id} bidDoc={bidDoc} onChanged={loadExtras} />}
        {/* 补遗公告引用采购文件（2026-11-06）：开关 + 紧凑文件段（免费/解密），单卡收纳 */}
        {type === 'ADDENDUM' && (metadata.refBidDoc === '1' || bidDoc) && (
          <div className="neu-table-card p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">引用采购文件</span>
              <div className="neu-segment" role="group" aria-label="引用采购文件" data-index={metadata.refBidDoc === '1' ? '1' : '0'}>
                <span aria-hidden className="neu-segment-thumb" />
                <button type="button" aria-pressed={metadata.refBidDoc !== '1'} onClick={() => setMetadata({ ...metadata, refBidDoc: '' })} className="neu-segment-btn">不引用</button>
                <button type="button" aria-pressed={metadata.refBidDoc === '1'} onClick={() => setMetadata({ ...metadata, refBidDoc: '1' })} className="neu-segment-btn">引用</button>
              </div>
            </div>
            {metadata.refBidDoc === '1'
              ? <div className="mt-3"><AddendumRefDocSection annId={ann.id} bidDoc={bidDoc} onChanged={loadExtras} /></div>
              : <p className="mt-2 text-[11px] text-[var(--muted-foreground)]">已关闭引用——补遗仅文字澄清</p>}
          </div>
        )}
        <div className="flex flex-col gap-2 pt-1">
          {/* 采购公告（2026-12-07 用户裁定）/ 中标公告（2026-12-22 用户裁定「应当和采购公告一样
              设置为更新并发布」）：删「保存草稿」与发布/定时，改「立即更新」——按本次编辑原位
              更新内容；发布与定时收口到发布向导。其他类型维持发布工作流（2026-12-22 同日裁定：
              编辑页删除「设定时发布」选项——按钮恒为「发布」） */}
          {type === 'BID_NOTICE' || type === 'WIN_BID_NOTICE' ? (
            <button onClick={updateNow} disabled={busy} className="neu-btn-soft is-success w-full justify-center disabled:opacity-50">{busy ? "更新中…" : "立即更新"}</button>
          ) : (
            <>
              <button onClick={saveDraft} disabled={busy} className="neu-btn-soft w-full justify-center disabled:opacity-50">{busy ? "保存中…" : "保存草稿"}</button>
              <button onClick={startPublish} disabled={busy} className="neu-btn-soft is-success w-full justify-center disabled:opacity-50">{busy ? "处理中…" : "发布"}</button>
            </>
          )}
        </div>
      </div>
      </div>

      {/* 发布配置 — 全宽，在双列网格下方。
          采购公告不渲染本卡（2026-12-07 用户裁定删除，与「结构化信息」同口径）：发布/定时配置
          收口到发布向导；publishConfig 状态与保存链不动——存量定时/可见范围随保存原样带回，
          发布按钮仍按存量配置显「设定时发布」。定时警示在只读视图照常展示（viewDupPendingErr）。
          其他类型（补遗/资格预审/政策等）编辑仍是主配置入口，照常渲染 */}
      {type !== 'BID_NOTICE' && type !== 'WIN_BID_NOTICE' && (
      <div className="neu-table-card p-5">
        <div className="text-xs font-bold text-[var(--accent-strong)] mb-4">发布配置</div>
        {/* 定时未生效警示（2026-10-29 审计 F）：定时时刻已过仍是草稿——发布被闸拒绝或服务异常滞留。
            2026-11-23：scheduler 持久化的实际拒绝原因（metadata.scheduledPublishError）直接透出 */}
        {dupPendingErr ? (
          /* 定时待处理（2026-11-24 用户裁定）：定时任务检出同项目同类型多条待发草稿，不替经办人选择、
             一条都不发——经办人保留正确的一条、隐藏其余后，保留的那条自动发出 */
          <div className="mb-4 flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-3 py-2.5 text-xs leading-5 text-[var(--foreground)]">
            <Clock size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
            <span>
              定时发布已暂停，需要你处理：<strong className="text-[var(--danger)]">{dupPendingErr.message}</strong>
              {dupPendingErr.at ? <>标记于 {new Date(dupPendingErr.at).toLocaleString('zh-CN', { hour12: false })}。</> : null}
            </span>
          </div>
        ) : isOverdueScheduledDraft(ann) && (
          <div className="mb-4 flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-3 py-2.5 text-xs leading-5 text-[var(--foreground)]">
            <Clock size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
            <span>
              定时发布时刻已过，但公告仍是草稿——定时发布被发布校验拒绝或服务异常滞留。
              {(() => {
                const err = scheduledPublishErrorOf(ann);
                return err
                  ? <>被拒原因：<strong className="text-[var(--danger)]">{err.message}</strong>{err.at ? <>（首次失败 {new Date(err.at).toLocaleString('zh-CN', { hour12: false })}，每分钟自动重试）</> : null}。</>
                  : null;
              })()}
              请检查公告要素（项目编码/时间等）后重新点「发布」，或切回「立即发布」。
            </span>
          </div>
        )}
        <PublishConfigSection config={publishConfig} onChange={setPublishConfig} legacyRestricted={wasRestricted} hideSchedule />
      </div>
      )}
      {/* 编辑器内容区同款公文排版（.notice-doc-content 规则随编辑视图一并注入） */}
      <style>{NOTICE_DOC_CONTENT_CSS}</style>
      {dialog}
      {/* 发布预览确认弹窗（2026-12-09）：meta 按保存同款组装（configToMetadata 叠发布配置）——
          预览即落库内容；异议联系方式取原 metadata 快照键（编辑表单不维护该键） */}
      <NoticePublishPreviewModal
        open={previewOpen}
        busy={busy}
        onClose={() => setPreviewOpen(false)}
        onConfirm={confirmPublish}
        announcementType={type}
        typeLabel={typeLabel[type]}
        title={title}
        meta={configToMetadata(publishConfig, buildSaveMeta())}
        contentHtml={content}
        scheduleMode={publishConfig.scheduleMode}
        scheduledPublishDate={publishConfig.scheduledPublishDate}
        publishDate={publishDate}
        objectionContact={String(((ann.metadata || {}) as Record<string, any>).objectionContact ?? '')}
      />
    </div>
  );
}

/* 附件编辑 */
function AttachmentEditSection({ annId, attachments, onChanged }: { annId: string; attachments: AnnouncementAttachment[]; onChanged: () => void }) {
  const [title, setTitle] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [upRows, setUpRows] = useState<Array<{ name: string; pct: number }>>([]); // 2026-11-06 上传进度条
  const { confirm, dialog } = useConfirm();
  const file = files[0] ?? null;

  const handlePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    if (picked.length === 0) return;
    // 附件统一限制（2026-10-19）：100MB + 9 扩展白名单，坏文件当场提示并剔除
    const invalid = picked.map((f) => validateAttachmentFile(f)).filter(Boolean) as string[];
    const okFiles = picked.filter((f) => !validateAttachmentFile(f));
    if (invalid.length > 0) toast.error(invalid[0] + (invalid.length > 1 ? ` 等 ${invalid.length} 个文件被跳过` : ""));
    setFiles(okFiles);
    e.target.value = "";
  };

  const handleAdd = async () => {
    if (files.length === 0) return;
    setUploading(true);
    setUpRows(files.map(f => ({ name: f.name, pct: 0 })));
    try {
      let done = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        try {
          const asset = await uploadFile(f, "announcement", {
            onProgress: (l, t) => setUpRows(rows => rows.map((r, j) => (j === i ? { ...r, pct: t > 0 ? Math.round((l / t) * 100) : 0 } : r))),
          });
          await addAttachment(annId, asset.id, title || f.name);
          done++;
        } catch (err: any) { toast.error(`${f.name}：${userFacingMessage(err, "上传失败")}`); }
      }
      setTitle("");
      setFiles([]);
      setUpRows([]);
      onChanged();
      if (done > 0) toast.success(`已添加 ${done} 个附件`);
    } finally { setUploading(false); setUpRows([]); }
  };

  return (
    <div className="neu-table-card p-4 text-sm">
      <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">附件</span>

      <label className="neu-drop-zone mt-3">
        <Upload size={14} className="text-[var(--muted-foreground)] mb-1" />
        <span className="text-[0.75rem] font-medium text-[var(--muted-foreground)]">
          {files.length > 0 ? files.map((f) => f.name).join("、") : "选择文件"}
        </span>
        <span className="mt-0.5 text-[0.65rem] text-[var(--muted-foreground)]/60">
          {files.length > 0 ? `${files.length} 个文件 · ${(files.reduce((s, f) => s + f.size, 0) / 1024).toFixed(0)} KB` : "点击浏览或拖拽上传"}
        </span>
        <input type="file" multiple accept={ATTACHMENT_ACCEPT} className="hidden" onChange={handlePick} />
      </label>

      {upRows.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {upRows.map((r, i) => (
            <UploadProgressRow key={i} label={r.name} pct={r.pct} />
          ))}
        </div>
      )}
      <p className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">{ATTACHMENT_HINT}，可选择多个文件</p>

      {/* 标题 + 添加按钮 */}
      <div className="mt-2.5 flex gap-2">
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="标题（可选）" className="neu-input flex-1 text-sm" />
        <button onClick={handleAdd} disabled={files.length === 0 || uploading} className="neu-btn-soft shrink-0 disabled:opacity-40">
          <Upload size={14} />{uploading ? "..." : "添加"}
        </button>
      </div>

      {/* 已上传列表 */}
      {attachments.length > 0 && (
        <div className="mt-3 flex flex-col gap-1.5">
          {attachments.map(a => (
            <div key={a.id} className="flex items-center justify-between rounded-[8px] bg-[var(--surface)] px-3 py-2 shadow-[inset_0_1px_0_oklch(1_0_0/0.5),1px_1px_2px_oklch(0.55_0.03_258/0.05),-1px_-1px_1px_oklch(1_0_0/0.6)]">
              <div className="min-w-0">
                <div className="break-words text-[0.85rem] font-semibold text-[var(--foreground)] leading-snug">{a.title}</div>
                <div className="text-[11px] text-[var(--muted-foreground)]">{a.fileAsset.originalName} · {(a.fileAsset.size / 1024).toFixed(0)} KB</div>
              </div>
              <button onClick={async () => { if (!(await confirm({ message: "删除？", danger: true }))) return; await removeAttachment(a.id); onChanged(); }} className="neu-btn-xs is-danger ml-2 shrink-0">删除</button>
            </div>
          ))}
        </div>
      )}
      {dialog}
    </div>
  );
}


