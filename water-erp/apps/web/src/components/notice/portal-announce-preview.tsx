'use client';

import { PhoneCall } from 'lucide-react';
import { formatYuanExact } from '@/lib/format';
import { normalizeAnnouncementContentHtml } from '@/lib/announcement-prose';
import { ANNOUNCEMENT_TYPE_LABELS } from '@water-erp/shared';

/* ── 门户公告发布效果预览（共享组件，2026-12-09 抽取自 components/projects/announcement-publish-wizard.tsx
      Step3 预览件——公告正文 AI+发布预览确认 spec §C：发布向导与新建/编辑公告页的发布预览弹窗共用）：
      复刻信息门户公告详情页（public-portal lib/announcements + announcements/[id]/page）的展示映射与
      版式——口径照抄勿自创；门户侧改字段两处同步（类名/结构/CSS 自向导逐字迁出，勿顺手改版式）。── */
export const PORTAL_TYPE_TAG: Record<string, { tag: string; color: string }> = {
  BID_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.BID_NOTICE, color: '#064ea2' },
  WIN_BID_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.WIN_BID_NOTICE, color: '#18a56c' },
  PRE_WIN_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.PRE_WIN_NOTICE, color: '#18a56c' },
  FAILED_BID_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.FAILED_BID_NOTICE, color: '#e08a00' },
  CHANGE_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.CHANGE_NOTICE, color: '#b45309' },
  ADDENDUM: { tag: ANNOUNCEMENT_TYPE_LABELS.ADDENDUM, color: '#0e7490' },
  // 2026-12-09 补三类型（新建/编辑公告页发布预览所需，标签文案取两页 typeLabel，色系与现有标签协调）
  POLICY: { tag: ANNOUNCEMENT_TYPE_LABELS.POLICY, color: '#7c3aed' },
  PLATFORM: { tag: ANNOUNCEMENT_TYPE_LABELS.PLATFORM, color: '#0e7490' },
  PREQUAL_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.PREQUAL_NOTICE, color: '#064ea2' },
  // 2026-12-09 补四类型（编辑公告页发布预览所需——标签/色值照抄 :3002 TYPE_META，勿自创；
  // 缺条目时兜底会把英文类型码裸露到预览标签上）
  WIN_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.WIN_NOTICE, color: '#18a56c' },
  CONTRACT_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.CONTRACT_NOTICE, color: '#064ea2' },
  PERFORMANCE_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.PERFORMANCE_NOTICE, color: '#4c9a7a' },
  CLARIFY_NOTICE: { tag: ANNOUNCEMENT_TYPE_LABELS.CLARIFY_NOTICE, color: '#e08a00' },
};
export type PortalMetaField = { key: string; label: string; area?: boolean; date?: boolean };
export const PORTAL_META_FIELDS: Record<string, PortalMetaField[]> = {
  BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'method', label: '采购方式' }, { key: 'budget', label: '预算金额' },
    { key: 'downloadDeadline', label: '采购文件下载时间' },
    { key: 'deadline', label: '投标截止时间', date: true }, { key: 'openTime', label: '开标时间', date: true }, { key: 'contact', label: '联系方式' },
    // 采购内容/范围、投标人资格要求不在顶部平铺（正文「项目概况」「供应商资格条件及采购文件获取」已载同文，2026-11-23 用户裁定；
    // meta 仍照常落 budget/scope/qualification 键——仅预览与各门户顶部不展示）
  ],
  WIN_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'winner', label: '中标人' }, { key: 'amount', label: '中标金额' },
    { key: 'period', label: '工期/交货期' }, { key: 'quality', label: '质量标准' }, { key: 'experts', label: '评标专家' },
    { key: 'publicityPeriod', label: '公示期' },
    // 「异议渠道」行已删（2026-12-04）：与三门户 WIN_BID_NOTICE 关键信息表对齐——该表无此行
  ],
  // 2026-11-06：流标公告公示期限起止选择落地，门户预览同步公示期芯片
  FAILED_BID_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'publicityPeriod', label: '公示期' },
  ],
  CHANGE_NOTICE: [
    { key: 'projectCode', label: '项目编号' }, { key: 'changeRound', label: '变更轮次' },
    { key: 'sourceAnnouncement', label: '原采购公告' },
    { key: 'changeReason', label: '变更理由', area: true },
  ],
  ADDENDUM: [
    { key: 'projectCode', label: '项目编号' }, { key: 'changeRound', label: '补遗轮次' },
    { key: 'sourceAnnouncement', label: '原采购公告' },
    // 开标时间（2026-12-08 用户裁定：补遗公告无论是否调整都必须展示开标时间——
    // 未调整=当前生效值（向导自 PMI 预填），调整=补丁新值；投标截止时间同源推导）
    { key: 'openTime', label: '开标时间', date: true },
    { key: 'deadline', label: '投标截止时间', date: true },
    { key: 'changeReason', label: '补遗事由', area: true },
  ],
  // 2026-12-09 补三类型关键信息字段表：键名/label/area/date 与两公告页 TYPE_META 一致
  // （app/(main)/notice/new/page.tsx——展示端字段表与本表同步的约定同上）
  POLICY: [
    { key: 'docNo', label: '文号' }, { key: 'issuer', label: '发布机关' },
    { key: 'effectiveDate', label: '生效日期', date: true }, { key: 'status', label: '时效状态' },
    { key: 'scope', label: '适用范围', area: true },
  ],
  PLATFORM: [
    { key: 'impactScope', label: '影响范围' }, { key: 'changes', label: '功能变化', area: true },
    { key: 'schedule', label: '时间安排' }, { key: 'guide', label: '操作指引', area: true },
    { key: 'support', label: '支持渠道' },
  ],
  PREQUAL_NOTICE: [
    { key: 'requirements', label: '申请人资格条件', area: true }, { key: 'method', label: '预审方式' },
    { key: 'applyDeadline', label: '申请截止时间', date: true }, { key: 'documents', label: '需提交的申请材料', area: true },
    { key: 'validUntil', label: '预审结果有效期', date: true }, { key: 'contact', label: '联系方式' },
  ],
  // 2026-12-09 补四类型关键信息字段表：键名/label/area/date 与 :3002 TYPE_META 及
  // 编辑公告页 TYPE_META 一致（同 POLICY 等三类型的补齐口径）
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
  CLARIFY_NOTICE: [
    { key: 'projectCode', label: '项目编号' },
  ],
};
/** 元数据值格式化（门户同款：日期 locale 化、预算/金额原始数字精确显示——不四舍五入，2026-11-23 用户裁定） */
export function portalFormatMetaValue(field: PortalMetaField, raw: unknown): string {
  if (raw == null || raw === '') return '';
  if (field.date) {
    const d = new Date(String(raw));
    if (Number.isNaN(d.getTime())) return '待定';
    return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  if ((field.key === 'budget' || field.key === 'amount') && raw) {
    return formatYuanExact(raw);
  }
  return String(raw);
}
/** 正文排版（门户 .announcement-detail-content 摘录；以 .portal-announce-preview 作用域注入） */
export const PORTAL_PREVIEW_CONTENT_CSS = `
/* 2026-11-23 用户裁定：预览全域数字 Times New Roman（Times 置前——中文回落，与两门户详情页同款） */
.portal-announce-preview { font-family: "Times New Roman", "Microsoft YaHei", "PingFang SC", Arial, sans-serif; }
.portal-announce-preview h2 { margin: 0 0 18px; font-size: 24px; font-weight: 900; color: #18243a; line-height: 1.45; }
.portal-announce-preview h3 { margin: 28px 0 12px; padding-left: 12px; border-left: 4px solid #064ea2; font-size: 17px; font-weight: 800; color: #123a6e; line-height: 1.5; }
.portal-announce-preview h4 { margin: 18px 0 8px; font-size: 15px; font-weight: 800; color: #26364e; }
.portal-announce-preview p { margin: 0 0 14px; font-size: 15px; line-height: 2; color: #26364e; text-align: left; }
/* 公文排版（2026-11-23 用户裁定，与 :3002/:3004 详情页同款）：标题居中、「一、」节标题加粗
   +缩进 2 字符、正文首行缩进 2 字符、数字/西文 Times New Roman（Times 置前——CJK 回落中文字体） */
.portal-announce-preview .announcement-detail-content { font-family: "Times New Roman", "Microsoft YaHei", "PingFang SC", Arial, sans-serif; }
.portal-announce-preview .announcement-detail-content p { text-indent: 2em; }
.portal-announce-preview .announcement-detail-content .ann-prose-title { text-indent: 0; text-align: center; font-weight: 700; font-size: 17px; line-height: 1.6; color: #18243a; }
.portal-announce-preview .announcement-detail-content .ann-prose-h { font-weight: 700; }
.portal-announce-preview ul, .portal-announce-preview ol { margin: 0 0 16px 1.2em; line-height: 2; color: #26364e; }
.portal-announce-preview table { width: 100%; border-collapse: collapse; margin: 4px 0 18px; }
.portal-announce-preview td, .portal-announce-preview th { border: 1px solid #dbe4ef; padding: 8px 12px; font-size: 14px; line-height: 1.7; color: #26364e; }
.portal-announce-preview th { background: rgba(240, 245, 255, 0.55); font-weight: 700; text-align: center; }
.portal-announce-preview td p { margin: 0; line-height: 1.7; text-align: inherit; }
`;

/** Step3 左栏：门户发布效果预览——复刻信息门户公告详情页版式（标签/标题/发布时间/结构化
 *  芯片/AI 摘要占位/正文/异议联系方式），让经办在发布前看到门户实际呈现的内容与样式。 */
export function PortalAnnouncementPreview({
  title,
  announcementType,
  meta,
  contentHtml,
  publishTimeLabel,
  objectionContact,
  objectionIsHtml,
}: {
  title: string;
  announcementType: string;
  meta: Record<string, unknown>;
  contentHtml: string;
  publishTimeLabel: string;
  objectionContact: string;
  objectionIsHtml: boolean;
}) {
  const typeMeta = PORTAL_TYPE_TAG[announcementType] ?? { tag: announcementType, color: '#5a6d8a' };
  // 项目编号上移标题下（2026-11-23 用户裁定）：不进关键信息芯片区——与两门户详情页同款
  const projectCode = String(meta.projectCode ?? '').trim();
  const fields = (PORTAL_META_FIELDS[announcementType] ?? []).filter((f) => {
    if (f.key === 'projectCode') return false;
    const v = meta[f.key];
    return v !== undefined && v !== null && v !== '';
  });
  const shortFields = fields.filter((f) => !f.area);
  const areaFields = fields.filter((f) => f.area);
  return (
    <div
      className="portal-announce-preview min-h-0 flex-1 overflow-y-auto"
      style={{ background: 'oklch(0.975 0.012 258)' }}
    >
      {/* 正文排版规则以 .portal-announce-preview 作用域注入（门户 .announcement-detail-content 同款） */}
      <style>{PORTAL_PREVIEW_CONTENT_CSS}</style>
      <div className="mx-auto max-w-[780px] px-6 py-8">
        {/* 玻璃内容卡（门户 .glass rounded-2xl p-8 同款） */}
        <div
          className="rounded-2xl p-8"
          style={{
            background: 'oklch(0.995 0.004 258 / 0.5)',
            backdropFilter: 'blur(20px) saturate(150%)',
            border: '1px solid oklch(0.65 0.05 258 / 0.35)',
            boxShadow: '0 8px 30px oklch(0.45 0.1 258 / 0.08), inset 0 1px 0 oklch(1 0 0 / 0.75)',
          }}
        >
          {/* 类型标签 */}
          <div className="mb-4 flex items-center gap-3">
            <span
              className="rounded-full px-3 py-1 text-xs font-semibold"
              style={{ color: typeMeta.color, backgroundColor: typeMeta.color + '18' }}
            >
              {typeMeta.tag}
            </span>
          </div>

          {/* 标题（门户黑体大标题同款） */}
          <h1
            className="mb-4 text-2xl font-black leading-snug text-[#18243a]"
            style={{ fontFamily: '"SimHei","黑体",sans-serif' }}
          >
            {title}
          </h1>

          {/* 元信息（项目编号与发布时间同行——2026-11-23 用户裁定：编号不与关键信息芯片混排） */}
          <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-[#8a96aa]">
            {projectCode && (
              <span>项目编号 <span className="font-mono font-semibold tracking-tight text-[#064ea2]">{projectCode}</span></span>
            )}
            <span>发布时间：{publishTimeLabel}</span>
          </div>

          {/* 结构化元数据芯片 + 区块字段（标签色/格式化与门户一致） */}
          {(shortFields.length > 0 || areaFields.length > 0) && (
            <div className="mb-6 border-b border-[#e5ecf4] pb-6">
              {shortFields.length > 0 && (
                <div className="flex flex-wrap gap-x-5 gap-y-2.5">
                  {shortFields.map((f) => {
                    const isCode = f.key === 'projectCode' || f.key === 'docNo';
                    const isMoney = f.key === 'budget' || f.key === 'amount';
                    const labelColor = isCode ? '#064ea2' : isMoney ? '#18a56c' : f.date ? '#f5a623' : '#8a96aa';
                    const valueColor = isCode ? '#064ea2' : isMoney ? '#18a56c' : '#26364e';
                    return (
                      <span
                        key={f.key}
                        className="inline-flex items-center gap-2 rounded-lg px-3 py-1.5"
                        style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 1px 1px 2px oklch(0.55 0.03 258 / 0.08)' }}
                      >
                        <span className="text-[11px] font-bold tracking-wide" style={{ color: labelColor }}>{f.label}</span>
                        {/* 采购文件下载时间：区间（downloadPeriod）优先，止点（downloadDeadline）兜底——与四门户芯片同口径 */}
                        <span className="text-[13px] font-semibold" style={{ color: valueColor }}>{portalFormatMetaValue(f, f.key === 'downloadDeadline' ? (meta.downloadPeriod ?? meta.downloadDeadline) : meta[f.key])}</span>
                      </span>
                    );
                  })}
                </div>
              )}
              {/* AI 摘要占位（2026-12-21 用户裁定随门户详情移位：芯片下方、段落字段上方；发布后由后端生成） */}
              <div className="neu-card mt-3 p-5 opacity-70">
                <div className="mb-2 text-sm font-bold text-[#064ea2]">AI 摘要</div>
                <p className="text-[15px] leading-8 text-[#8a96aa]">发布后由 AI 自动生成，此处为占位预览。</p>
              </div>
              {areaFields.map((f) => (
                <div
                  key={f.key}
                  className="mt-3 rounded-lg px-4 py-3"
                  style={{ background: 'oklch(0.5 0.16 258 / 0.06)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}
                >
                  <span className="text-[11px] font-bold tracking-wide" style={{ color: '#064ea2' }}>{f.label}</span>
                  <p className="mt-1.5 whitespace-pre-wrap text-[14px] leading-relaxed" style={{ color: '#26364e' }}>
                    {String(meta[f.key])}
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* AI 摘要占位兜底：关键信息区缺席（无结构化字段）时独立成块——与门户详情同口径 */}
          {shortFields.length === 0 && areaFields.length === 0 && (
            <div className="neu-card mb-6 p-5 opacity-70">
              <div className="mb-2 text-sm font-bold text-[#064ea2]">AI 摘要</div>
              <p className="text-[15px] leading-8 text-[#8a96aa]">发布后由 AI 自动生成，此处为占位预览。</p>
            </div>
          )}

          {/* 正文（渲染前归一——2026-10-30 纵深：兜生成端旧码/异常形态） */}
          <div
            className="announcement-detail-content text-[15px] leading-relaxed text-[#18243a]"
            dangerouslySetInnerHTML={{ __html: normalizeAnnouncementContentHtml(contentHtml, title) }}
          />

          {/* 异议联系方式（发布时自澄清说明快照，门户详情页同款展示） */}
          {objectionContact.trim() && (
            <div
              className="mt-8 rounded-2xl px-5 py-4"
              style={{ background: 'oklch(0.5 0.16 258 / 0.06)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), inset -1px -1px 3px oklch(0.55 0.03 258 / 0.05)' }}
            >
              <div className="mb-2 flex items-center gap-2">
                <PhoneCall size={14} style={{ color: '#064ea2' }} />
                <span className="text-sm font-bold" style={{ color: '#064ea2' }}>异议联系方式</span>
              </div>
              {objectionIsHtml ? (
                <div className="text-[14px] leading-relaxed text-[#26364e]" dangerouslySetInnerHTML={{ __html: objectionContact }} />
              ) : (
                <p className="whitespace-pre-wrap text-[14px] leading-relaxed text-[#26364e]">{objectionContact}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
