'use client';

import { useEffect, useMemo, useState } from 'react';
import { getSupplierTimeline } from '@/lib/api/supplier';
import type { SupplierTimeline, TimelineEvent } from '@/lib/api/supplier';
import {
  Loader2, UserPlus, CheckCircle2, XCircle, RotateCcw, Ban, ShieldOff,
  RefreshCw, Send, Activity, FileEdit, Award, Briefcase, Package, FileText,
  ArrowRightLeft, Undo2, Building2, LogOut, Mail, Clock, Download, Upload,
  Coins, MessageSquare, Reply, Flag, Medal, Trophy, CheckCheck, AlertTriangle, User,
} from 'lucide-react';
import { ROLE_LABELS } from '@/lib/role-labels';

type TypeConfig = { color: string; bg: string; icon: React.ComponentType<{ size?: number; className?: string; strokeWidth?: number }>; actorLabel?: string };

const typeConfig: Record<string, TypeConfig> = {
  // 注册
  register:      { color: 'var(--accent)',       bg: 'var(--accent)',       icon: UserPlus },
  // 审核（分级通过 2026-11-25 补录：初审/复审里程碑此前被后端标签表跳过）
  SUPPLIER_APPROVED:          { color: 'var(--success)', bg: 'var(--success)', icon: CheckCircle2, actorLabel: '审批人' },
  SUPPLIER_REVIEW_PASSED_STAFF:  { color: 'var(--accent)',  bg: 'var(--accent)',  icon: CheckCircle2, actorLabel: '审批人' },
  SUPPLIER_REVIEW_PASSED_LEADER: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: CheckCircle2, actorLabel: '审批人' },
  SUPPLIER_REJECTED:          { color: 'var(--danger)',  bg: 'var(--danger)',  icon: XCircle, actorLabel: '审批人' },
  SUPPLIER_RETURNED:          { color: 'var(--warning)', bg: 'var(--warning)', icon: RotateCcw, actorLabel: '审批人' },
  SUPPLIER_WITHDRAWN:         { color: 'var(--muted-foreground)', bg: 'var(--muted-foreground)', icon: Undo2 },
  // 状态变更
  SUPPLIER_DISABLED:          { color: 'oklch(0.55 0.05 70)',  bg: 'oklch(0.55 0.05 70)',  icon: Ban, actorLabel: '经办人' },
  SUPPLIER_BLACKLIST:         { color: 'var(--danger)',        bg: 'var(--danger)',        icon: ShieldOff, actorLabel: '经办人' },
  SUPPLIER_UNBLACKLIST:       { color: 'var(--success)',       bg: 'var(--success)',       icon: RefreshCw, actorLabel: '经办人' },
  SUPPLIER_RESTORED:          { color: 'var(--success)',       bg: 'var(--success)',       icon: RefreshCw, actorLabel: '经办人' },
  SUPPLIER_RESUBMITTED:       { color: 'var(--accent)',        bg: 'var(--accent)',        icon: Send },
  SUPPLIER_REACTIVATED:       { color: 'var(--success)',       bg: 'var(--success)',       icon: Activity, actorLabel: '经办人' },
  // 变更
  SUPPLIER_CHANGE_APPROVED:   { color: 'var(--success)', bg: 'var(--success)', icon: FileEdit, actorLabel: '审批人' },
  SUPPLIER_CHANGE_REJECTED:   { color: 'var(--danger)',  bg: 'var(--danger)',  icon: FileEdit, actorLabel: '审批人' },
  SUPPLIER_CONVERTED_REGULAR: { color: 'var(--success)', bg: 'var(--success)', icon: ArrowRightLeft, actorLabel: '审批人' },
  SUPPLIER_TAGS_UPDATED:     { color: 'var(--accent)',  bg: 'var(--accent)',  icon: FileEdit, actorLabel: '经办人' },
  SUPPLIER_TAGS_BACKFILL:    { color: 'var(--accent)',  bg: 'var(--accent)',  icon: FileEdit, actorLabel: '经办人' },
  // 业务
  evaluation:      { color: 'var(--accent)', bg: 'var(--accent)', icon: Award, actorLabel: '评价人' },
  SUPPLIER_EVALUATION_CREATED: { color: 'var(--accent)', bg: 'var(--accent)', icon: Award, actorLabel: '评价人' },
  SUPPLIER_EVALUATION_UPDATED: { color: 'var(--accent)', bg: 'var(--accent)', icon: Award, actorLabel: '评价人' },
  bid:             { color: 'oklch(0.5 0.12 220)', bg: 'oklch(0.5 0.12 220)', icon: Briefcase },
  // ── 2026-12-10 全量行为时间轴（spec 2026-12-10-supplier-timeline-actor-design.md）──
  // 变更/转正提交（供应商自提交，无 actor）
  change_submitted: { color: 'var(--accent)', bg: 'var(--accent)', icon: FileEdit },
  // 归属公司链审批
  SUPPLIER_LINK_PASSED_STAFF:      { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_PASSED_LEADER:     { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_APPROVED:          { color: 'var(--success)', bg: 'var(--success)', icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_REJECTED:          { color: 'var(--danger)',  bg: 'var(--danger)',  icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_PASSED_STAFF:  { color: 'var(--accent)',  bg: 'var(--accent)',  icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_PASSED_LEADER: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_APPROVED:      { color: 'var(--success)', bg: 'var(--success)', icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_REJECTED:      { color: 'var(--danger)',  bg: 'var(--danger)',  icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_DISABLED:          { color: 'oklch(0.55 0.05 70)', bg: 'oklch(0.55 0.05 70)', icon: Ban, actorLabel: '经办人' },
  SUPPLIER_LINK_ENABLED:           { color: 'var(--success)', bg: 'var(--success)', icon: RefreshCw, actorLabel: '经办人' },
  // 邀请与意向
  rsvp_notified:      { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Mail },
  rsvp_responded:     { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Send },
  rsvp_staff_marked:  { color: 'var(--warning)', bg: 'var(--warning)', icon: User, actorLabel: '经办人' },
  rsvp_auto_declined: { color: 'var(--muted-foreground)', bg: 'var(--muted-foreground)', icon: Clock },
  bid_intent:         { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Send },
  bid_noshow:         { color: 'var(--danger)',  bg: 'var(--danger)',  icon: AlertTriangle },
  // 投标域
  doc_download:           { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Download },
  bid_submitted:          { color: 'oklch(0.5 0.12 220)', bg: 'oklch(0.5 0.12 220)', icon: Upload },
  bid_quote:              { color: 'oklch(0.5 0.12 220)', bg: 'oklch(0.5 0.12 220)', icon: Coins },
  clarification_received: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: MessageSquare },
  clarification_replied:  { color: 'var(--success)', bg: 'var(--success)', icon: Reply },
  objection_filed:        { color: 'var(--warning)', bg: 'var(--warning)', icon: Flag },
  objection_answered:     { color: 'var(--success)', bg: 'var(--success)', icon: CheckCircle2, actorLabel: '经办人' },
  bid_result_win:         { color: 'var(--success)', bg: 'var(--success)', icon: Trophy },
  bid_result_rank:        { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Medal },
  bid_result_invalid:     { color: 'var(--danger)',  bg: 'var(--danger)',  icon: XCircle },
  award_letter_delivered: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Send },
  award_letter_signed:    { color: 'var(--success)', bg: 'var(--success)', icon: CheckCheck },
};

const fallback: TypeConfig = { color: 'var(--muted-foreground)', bg: 'var(--muted-foreground)', icon: FileText };

/** 绩效评价等级徽章：A 优秀 / B 良好 / C 中等 / D·E 预警（与画像-评价域口径一致） */
const GRADE_TONES: Record<string, string> = {
  A: 'var(--success)',
  B: 'var(--accent)',
  C: 'var(--warning)',
  D: 'var(--danger)',
  E: 'var(--danger)',
};

function monthKey(d: Date) {
  return `${d.getFullYear()}年${d.getMonth() + 1}月`;
}

/** 事件流按月分组（事件流已升序，Map 插入序即时间序） */
function groupByMonth(events: TimelineEvent[]): Array<[string, TimelineEvent[]]> {
  const map = new Map<string, TimelineEvent[]>();
  for (const ev of events) {
    const key = monthKey(new Date(ev.at));
    const bucket = map.get(key);
    if (bucket) bucket.push(ev);
    else map.set(key, [ev]);
  }
  return Array.from(map.entries());
}

export function SupplierTimeline({ supplierId }: { supplierId: string }) {
  const [data, setData] = useState<SupplierTimeline | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getSupplierTimeline(supplierId).then(setData).catch(() => {}).finally(() => setLoading(false));
  }, [supplierId]);

  const groups = useMemo(() => (data ? groupByMonth(data.events) : []), [data]);

  if (loading) return <div className="py-8 text-center text-sm text-[var(--muted-foreground)]"><Loader2 size={14} className="animate-spin mx-auto mb-2" />加载生命周期...</div>;
  if (!data || data.events.length === 0) return <p className="text-sm text-[var(--muted-foreground)] py-8 text-center">暂无事件记录</p>;

  return (
    <div className="relative pl-7">
      {/* 贯穿全列的时间轴竖线 */}
      <div className="absolute left-[9px] top-2 bottom-2 w-px bg-[var(--muted)]/25" />
      <div className="space-y-5">
        {groups.map(([month, events]) => (
          <div key={month}>
            {/* 月份分隔头（年份上下文由这里承载，行内时间保持 MM/DD HH:mm 短格式） */}
            <div className="flex items-center gap-2.5">
              <span className="text-[10px] font-bold tracking-[0.08em] text-[var(--muted-foreground)]/70 font-mono">{month}</span>
              <span className="h-px flex-1" style={{ background: 'oklch(0.6 0.04 258 / 0.16)' }} />
            </div>
            <div className="mt-2.5 space-y-3.5">
              {events.map((event, i) => {
                const cfg = typeConfig[event.type] || fallback;
                const Icon = cfg.icon;
                const gradeTone = event.grade ? GRADE_TONES[event.grade] : undefined;
                return (
                  <div key={i} className="group relative">
                    {/* 图标节点 */}
                    <div
                      className="absolute left-[-19px] top-0.5 flex h-[17px] w-[17px] items-center justify-center rounded-full border-2 border-[var(--background)] transition-transform duration-150 group-hover:scale-110"
                      style={{ backgroundColor: cfg.bg }}
                    >
                      <Icon size={9} className="text-white" strokeWidth={2.5} />
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-[12px] font-bold" style={{ color: cfg.color }}>{event.label}</span>
                      {event.grade && (
                        <span
                          className="inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-black leading-4"
                          style={{ color: gradeTone, background: `color-mix(in oklch, ${gradeTone} 10%, transparent)` }}
                        >
                          {event.grade} 级
                        </span>
                      )}
                      <span className="ml-auto text-[10px] text-[var(--muted-foreground)]/50 tabular-nums font-mono">
                        {new Date(event.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                    {/* 结构化审批人栏（2026-12-10 用户裁定：审批类动态不得只记节点与时间）——
                        供应商自提交事件后端不带 actor，此处自然不渲染 */}
                    {event.actor && (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <span className="text-[11px] font-semibold text-[var(--foreground)]/85">
                          {cfg.actorLabel ?? '经办人'} {event.actor.name}
                        </span>
                        {event.actor.role && (ROLE_LABELS as Record<string, string>)[event.actor.role] && (
                          <span className="rounded-full px-1.5 py-px text-[10px] font-bold"
                            style={{ color: 'var(--accent)', background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>
                            {(ROLE_LABELS as Record<string, string>)[event.actor.role]}
                          </span>
                        )}
                      </div>
                    )}
                    <p className="mt-0.5 text-xs text-[var(--muted-foreground)] leading-relaxed">{event.detail}</p>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
