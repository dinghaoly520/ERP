'use client';

import { Eye } from 'lucide-react';
import { Modal } from '@/components/workbench';
import { PortalAnnouncementPreview } from '@/components/notice/portal-announce-preview';
import type { ScheduleMode } from '@/components/notice/publish-config-section';

/** 预览「发布时间」标签：定时=明示「定时发布 <时刻>」（到点前不定，看得到才安心）；
 *  立即=表单发布日期（date-only 直出不带时刻），缺省回退当前时刻——门户详情页
 *  「发布时间」行同位展示。datetime-local 值按本地时区解析（禁 UTC 切片，2026-10-28 口径）。 */
export function previewPublishTimeLabel(
  scheduleMode: ScheduleMode,
  scheduledPublishDate: string,
  publishDate: string,
): string {
  const fmtDateTime = (v: string) => {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  };
  if (scheduleMode === 'scheduled' && scheduledPublishDate) {
    const t = fmtDateTime(scheduledPublishDate);
    return t ? `定时发布 ${t}` : `定时发布 ${scheduledPublishDate.replace('T', ' ')}`;
  }
  if (publishDate) {
    // 表单发布日期为 date-only（YYYY-MM-DD）：直出，不硬凑零点时刻
    return /^\d{4}-\d{2}-\d{2}$/.test(publishDate) ? publishDate : fmtDateTime(publishDate) || publishDate;
  }
  return fmtDateTime(new Date().toISOString());
}

/** 发布预览确认弹窗（2026-12-09 用户裁定，公告正文 AI+发布预览确认 spec §C）：
 *  新建/编辑公告页「发布/设定时发布」按钮先过原校验段，通过后弹本窗——经办发布前核对
 *  门户发布效果（内嵌共享预览件=信息门户公告详情页版式）；「确认发布」才执行落库段，
 *  发布按钮文案与落库行为零变化。meta 由页面按保存同款组装传入（预览=所见即将落库的）。
 *  根组件自带 flex-1 overflow-y-auto——外壳给固定高度约束（h-[62vh] flex 容器）。 */
export function NoticePublishPreviewModal({
  open,
  busy,
  onClose,
  onConfirm,
  announcementType,
  typeLabel,
  title,
  meta,
  contentHtml,
  scheduleMode,
  scheduledPublishDate,
  publishDate,
  objectionContact,
}: {
  open: boolean;
  /** 落库中：确认按钮转「处理中…」、返回与弹窗外关闭（X/遮罩/ESC）一并锁住 */
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
  announcementType: string;
  typeLabel: string;
  title: string;
  meta: Record<string, unknown>;
  contentHtml: string;
  scheduleMode: ScheduleMode;
  scheduledPublishDate: string;
  publishDate: string;
  objectionContact: string;
}) {
  const contact = objectionContact.trim();
  // 异议联系方式可能是富文本（澄清说明快照）：含标签按 HTML 渲染（notice-view 同款判定）
  const contactIsHtml = /<[a-z][\s\S]*>/i.test(contact);
  return (
    <Modal
      open={open}
      onClose={() => { if (!busy) onClose(); }}
      size="2xl"
      icon={<Eye size={14} />}
      title="发布预览"
      description={`发布前请核对门户展示效果：${typeLabel}${title.trim() ? ` · ${title.trim()}` : ''}`}
      footer={
        <div className="neu-btn-group">
          <button type="button" className="neu-btn-soft" disabled={busy} onClick={onClose}>返回修改</button>
          <button type="button" className="neu-btn-primary" disabled={busy} onClick={onConfirm}>
            {busy ? '处理中…' : scheduleMode === 'scheduled' ? '确认定时发布' : '确认发布'}
          </button>
        </div>
      }
    >
      <div className="flex h-[62vh] min-h-[360px] flex-col overflow-hidden rounded-[16px] border border-[var(--border)]">
        <PortalAnnouncementPreview
          title={title.trim() || '（未填写标题）'}
          announcementType={announcementType}
          meta={meta}
          contentHtml={contentHtml}
          publishTimeLabel={previewPublishTimeLabel(scheduleMode, scheduledPublishDate, publishDate)}
          objectionContact={contact}
          objectionIsHtml={contactIsHtml}
        />
      </div>
    </Modal>
  );
}
