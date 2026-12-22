'use client';

import { useState, useEffect } from 'react';
import { useRouter, useParams, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { Ban, Download, FileText, Inbox, Loader2, Paperclip, PhoneCall, TriangleAlert } from 'lucide-react';
import { fetchPublicAnnouncement, downloadAnnouncementAttachment, type AnnouncementItem, ANNOUNCEMENT_TYPE_META, formatMetaValue, withAddendumTimeFallback, type MetaField } from '@/lib/announcements';
import { normalizeAnnouncementContentHtml } from '@/lib/announcement-prose';
import { UnifiedHeader } from '@/components/unified-header';
import { FlowBackdrop } from '@/components/flow-stage';
import { userFacingMessage } from '@water-erp/client';

export default function AnnouncementDetailPage() {
  const router = useRouter();
  const params = useParams();
  const id = params.id as string;
  const searchParams = useSearchParams();
  // 从首页打开时返回首页，否则返回信息公告列表
  const fromHome = searchParams.get('from') === 'home';
  const backHref = fromHome ? '/' : '/announcements';
  const backLabel = fromHome ? '返回首页' : '返回信息公告';
  const [item, setItem] = useState<AnnouncementItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPublicAnnouncement(id)
      .then(data => { if (!cancelled) setItem(data); })
      .catch((e) => {
        // 2026-11-05 修复：不再回落本地 mock 假公告（同列表页口径）；
        // 直接透出后端业务文案（如「该公告已下线」）
        if (!cancelled) {
          setItem(null);
          setErrMsg(userFacingMessage(e, '公告加载失败'));
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [id]);

  if (loading) return (
    <div className="flow-page flex flex-col items-center justify-center gap-4" style={{ fontFamily: '"Times New Roman","Microsoft YaHei","PingFang SC",Arial,sans-serif' }}>
      <Loader2 size={40} className="animate-spin text-[#5a6d8a]" />
      <p className="text-[#5a6d8a] font-semibold">正在加载公告…</p>
    </div>
  );

  if (!item) return (
    <div className="flow-page flex flex-col items-center justify-center gap-4" style={{ fontFamily: '"Times New Roman","Microsoft YaHei","PingFang SC",Arial,sans-serif' }}>
      <div className="text-[#5a6d8a]">{errMsg?.includes('已下线') ? <Inbox size={40} /> : <TriangleAlert size={40} />}</div>
      <p className="text-[#5a6d8a] font-semibold">{errMsg ?? '未找到该公告'}</p>
      <button onClick={() => router.push('/announcements')}
        className="neu-btn-primary">
        返回公告列表
      </button>
    </div>
  );

  return (
    <div className="flow-page" style={{ fontFamily: '"Times New Roman","Microsoft YaHei","PingFang SC",Arial,sans-serif' }}>
      <FlowBackdrop />
      <UnifiedHeader />

      <div className="relative z-10 px-[clamp(40px,4vw,72px)] pt-3 pb-10">
        <a href={backHref} className="flow-back mb-8"
          onClick={(e) => {
            // 从首页打开时优先 router.back()，让浏览器 bfcache 恢复滚动位置
            if (fromHome && window.history.length > 1) {
              e.preventDefault();
              router.back();
            }
          }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flow-back-arrow"><path d="M15 18l-6-6 6-6"/></svg>
          {backLabel}
        </a>
        <div className="glass rounded-2xl p-8">
          <div className="flex items-center gap-3 mb-4">
            <span className="text-xs px-3 py-1 rounded-full font-semibold" style={{ color: item.color, backgroundColor: item.color + '18' }}>{item.tag}</span>
            {item.urgent && <span className="text-xs bg-[#fff1f0] text-[#d43030] px-2 py-0.5 rounded-full font-bold">重要</span>}
          </div>

          <h1 className="text-2xl font-black text-[#18243a] mb-4 leading-snug" style={{ fontFamily: '"SimHei","黑体",sans-serif' }}>{item.title}</h1>

          {/* 元信息 —— 发布单位（2026-10-16）：公告必须标明公司（创建时写时快照）；
              项目编号与发布时间同行（2026-11-23 用户裁定：编号不与关键信息芯片混排） */}
          <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-[#8a96aa]">
            {(() => {
              const code = String((item.metadata as Record<string, unknown> | null)?.projectCode ?? '').trim();
              return code ? <span>项目编号 <span className="font-mono font-semibold tracking-tight text-[#064ea2]">{code}</span></span> : null;
            })()}
            <span>发布时间：{item.date}</span>
            <span>发布单位：{item.companyName || '/'}</span>
          </div>

          {/* 公示期满/已下线提示页（2026-10-20 用户裁定）：标题等元信息保留，正文不再显示 */}
          {item.titleOnly && item.offlinedReason === 'RECYCLED' ? (
            /* 回收站公告（2026-11-16 用户裁定）：红图标「该公告已失效」提示页 */
            <div className="announce-note-tint mb-6 rounded-2xl px-6 py-10 text-center">
              <Ban size={36} className="mb-4 text-[var(--color-danger)]" />
              <p className="text-lg font-bold text-[#18243a] mb-2">该公告已失效</p>
              <p className="text-sm text-[#8a96aa]">公告内容不再显示；如有疑问请联系采购人。</p>
            </div>
          ) : item.titleOnly && (
            <div className="announce-note-tint mb-6 rounded-2xl px-6 py-10 text-center">
              <Inbox size={36} className="mb-4 text-[#8a96aa]" />
              <p className="text-lg font-bold text-[#18243a] mb-2">
                {item.offlinedReason === 'PUBLICITY_ENDED' ? '该公告公示期已过，不再显示公示内容' : '该公告已下线'}
              </p>
              <p className="text-sm text-[#8a96aa]">
                公示期满不代表投标截止/开标时间已到，请登录供应商门户在「项目机会」查看完整公告与采购文件。
              </p>
            </div>
          )}

          {/* 结构化元数据（招标方式/预算金额/时间等）—— 与采购管理工作台一致；
              项目编号已上移标题下（2026-11-23 用户裁定），不进芯片区 */}
          {!item.titleOnly && (() => {
            // 存量补遗只带 newOpenTime/newDeadline：先归一到 openTime/deadline，两行才显示得出来
            const meta = withAddendumTimeFallback(item.type, item.metadata || {});
            // 公示列值标签（2026-12-08 用户裁定）：折扣比例/综合评分模式下「中标金额」随列名；
            // 多家中标（同日）：中标人/金额按中标行聚合（无标记回退第一家，存量单家零变化）
            const valueLabel = meta.bidderPriceMode === 'discount' ? '折扣比例' : meta.bidderPriceMode === 'score' ? '综合评分' : '中标金额';
            const winnerRows = [
              { name: meta.bidder1Name, price: meta.bidder1Price, win: meta.bidder1Winner },
              { name: meta.bidder2Name, price: meta.bidder2Price, win: meta.bidder2Winner },
              { name: meta.bidder3Name, price: meta.bidder3Price, win: meta.bidder3Winner },
            ].filter((r) => r.name);
            const markedWinners = winnerRows.filter((r) => r.win === '1');
            const effectiveWinners = markedWinners.length > 0 ? markedWinners : winnerRows.slice(0, 1);
            const multiWinner = effectiveWinners.length >= 2;
            const fields = (ANNOUNCEMENT_TYPE_META[item.type] || [])
              .filter(f => f.key !== 'projectCode' && meta[f.key])
              .map(f => (f.key === 'bidder1Price' ? { ...f, label: valueLabel } : f));
            // 无结构化字段：AI 摘要按兜底口径独立成块（正文上方，与移位前位置一致）
            if (fields.length === 0) {
              return item.aiSummary ? (
                <div className="mb-6 neu-card p-5">
                  <div className="mb-2 text-sm font-bold text-[#064ea2]">AI 摘要</div>
                  <p className="text-[15px] leading-8 text-[#26364e]">{item.aiSummary}</p>
                </div>
              ) : null;
            }
            const shortFields = fields.filter(f => !f.area);
            const areaFields = fields.filter(f => f.area);
            // 关键信息分组（2026-11-24 用户裁定，与 :3004 同款）：基本信息/时间节点两组同排一行
            const base = shortFields.filter(f => !f.date);
            const times = shortFields.filter(f => f.date);
            const chipOf = (f: (typeof shortFields)[number]) => {
              const isCode = f.key === 'projectCode' || f.key === 'docNo';
              const isMoney = f.key === 'budget' || f.key === 'amount';
              const isDate = f.date;
              const labelColor = isCode ? '#064ea2' : isMoney ? '#18a56c' : isDate ? '#f5a623' : '#8a96aa';
              const valueColor = isCode ? '#064ea2' : isMoney ? '#18a56c' : '#26364e';
              let value: string;
              if (f.key === 'downloadDeadline') {
                // 区间/止点为已格式化中文串——直出原文，不走日期解析（date 标记会判 NaN 成「待定」）
                const raw = meta.downloadPeriod ?? meta.downloadDeadline;
                value = raw == null ? '' : String(raw);
              } else if (f.key === 'publicityPeriod') {
                // 归时间节点组（2026-11-26）但值为向导格式化文本——直出防「待定」
                value = String(meta.publicityPeriod ?? '');
              } else if (f.key === 'downloadMode') {
                const v = String(meta.downloadMode ?? '');
                value = v === 'encrypted' ? '解密下载' : v === 'paid' ? '付费下载' : '免费下载';
              } else if (multiWinner && f.key === 'bidder1Name') {
                value = effectiveWinners.map((r) => r.name).join('、');
              } else if (multiWinner && f.key === 'bidder1Price') {
                value = effectiveWinners.map((r) => r.price).filter(Boolean).join('、');
              } else {
                value = formatMetaValue(f, meta[f.key]);
              }
              return (
                <span key={f.key} className="announce-meta-chip inline-flex items-center gap-2 rounded-lg px-3 py-1.5">
                  <span className="text-[11px] font-bold tracking-wide" style={{ color: labelColor }}>{f.label}</span>
                  <span className="text-[13px] font-semibold" style={{ color: valueColor }}>{value}</span>
                </span>
              );
            };
            return (
              <div className="mb-6 pb-6 border-b border-[#e5ecf4]">
                {/* 关键信息卡头（2026-11-24 用户裁定，与 :3004 同款） */}
                {shortFields.length > 0 && (
                  <div className="mb-3 flex items-center gap-3">
                    <span className="text-[12px] font-extrabold tracking-[0.1em] text-[#18243a]">关键信息</span>
                    <span className="h-px flex-1 bg-[#e5ecf4]" aria-hidden />
                  </div>
                )}
                {shortFields.length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
                    {base.length > 0 && (
                      <span className="flex flex-wrap items-center gap-2.5">
                        <span className="whitespace-nowrap text-[11px] font-bold tracking-[0.08em] text-[#8a96aa]">基本信息</span>
                        {base.map(chipOf)}
                      </span>
                    )}
                    {times.length > 0 && (
                      <span className="flex flex-wrap items-center gap-2.5">
                        <span className="whitespace-nowrap text-[11px] font-bold tracking-[0.08em] text-[#8a96aa]">时间节点</span>
                        {times.map(chipOf)}
                      </span>
                    )}
                  </div>
                )}
                {/* AI 摘要（2026-12-21 用户裁定）：置于关键信息芯片下方、段落型字段（功能变化/操作指引等）上方 */}
                {item.aiSummary && (
                  <div className="mt-3 neu-card p-5">
                    <div className="mb-2 text-sm font-bold text-[#064ea2]">AI 摘要</div>
                    <p className="text-[15px] leading-8 text-[#26364e]">{item.aiSummary}</p>
                  </div>
                )}
                {areaFields.map(f => (
                  <div key={f.key} className="announce-note-tint mt-3 rounded-lg px-4 py-3">
                    <span className="text-[11px] font-bold tracking-wide" style={{ color: '#064ea2' }}>{f.label}</span>
                    <p className="mt-1.5 text-[14px] leading-relaxed whitespace-pre-wrap" style={{ color: '#26364e' }}>{meta[f.key]}</p>
                  </div>
                ))}
              </div>
            );
          })()}

          {/* AI 摘要兜底（2026-12-21 移位）：标题壳时独立成块居正文上方；
              非标题壳的主体位置在关键信息区（芯片下方、段落字段上方），无结构化字段时由关键信息区就地出兜底块 */}
          {item.aiSummary && item.titleOnly && (
            <div className="mb-6 neu-card p-5">
              <div className="mb-2 text-sm font-bold text-[#064ea2]">AI 摘要</div>
              <p className="text-[15px] leading-8 text-[#26364e]">{item.aiSummary}</p>
            </div>
          )}

          {/* 正文（标题壳不渲染——空 content 由上方提示页替代） */}
          {!item.titleOnly && (
            <div
              className="announcement-detail-content text-[15px] text-[#18243a] leading-relaxed"
              dangerouslySetInnerHTML={{ __html: normalizeAnnouncementContentHtml(item.content, item.title) }}
            />
          )}

          {/* 公告附件（2026-10-28 用户裁定）：公告组成部分，信息门户/公告中心/项目机会三端可下载；
              公开下载端点按公告可见性闸门（定向/保密公告匿名读不到详情，附件天然不渲染） */}
          {!item.titleOnly && (item.attachments?.length ?? 0) > 0 && (
            <div className="neu-card mt-8 p-5">
              <div className="mb-3 flex items-center gap-2">
                <Paperclip size={14} style={{ color: '#064ea2' }} />
                <span className="text-sm font-bold" style={{ color: '#064ea2' }}>公告附件</span>
                <span className="ml-1 rounded-full px-2 py-0.5 text-[11px] font-bold text-[#8a96aa]"
                  style={{ background: 'oklch(0.5 0.16 258 / 0.08)' }}>
                  {item.attachments!.length} 个
                </span>
              </div>
              <div className="flex flex-col gap-2">
                {item.attachments!.map(att => (
                  <button
                    key={att.id}
                    type="button"
                    onClick={() => {
                      downloadAnnouncementAttachment(att)
                        .catch(e => toast.error(userFacingMessage(e, '附件下载失败')));
                    }}
                    className="flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-[oklch(0.5_0.16_258/0.06)] active:bg-[oklch(0.5_0.16_258/0.1)]"
                  >
                    <FileText size={14} className="shrink-0" style={{ color: '#064ea2' }} />
                    <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" style={{ color: '#064ea2' }}>
                      {att.title || att.fileAsset?.originalName || '附件'}
                    </span>
                    <Download size={14} className="shrink-0 text-[#8a96aa]" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 异议联系方式：发布时自澄清说明快照写入，公告阅读后单独展示（标题壳不渲染） */}
          {!item.titleOnly && (() => {
            const oc = String(item.metadata?.objectionContact ?? '').trim();
            if (!oc) return null;
            const isHtml = /<[a-z][\s\S]*>/i.test(oc);
            return (
              <div className="announce-note-contact mt-8 rounded-2xl px-5 py-4">
                <div className="flex items-center gap-2 mb-2">
                  <PhoneCall size={14} style={{ color: '#064ea2' }} />
                  <span className="text-sm font-bold" style={{ color: '#064ea2' }}>异议联系方式</span>
                </div>
                {isHtml ? (
                  <div className="text-[14px] leading-relaxed text-[#26364e] announcement-detail-content" dangerouslySetInnerHTML={{ __html: oc }} />
                ) : (
                  <p className="text-[14px] leading-relaxed whitespace-pre-wrap text-[#26364e]">{oc}</p>
                )}
              </div>
            );
          })()}
        </div>
      </div>
    </div>
  );
}
