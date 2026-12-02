'use client';

import { Check } from 'lucide-react';
import { CATEGORY_COLOR, CATEGORY_LABEL, isPassFailCategory } from '@water-erp/shared';
import type { BidScoreItem } from '@/lib/api/bid';

/** 构成总览条（2026-12-02 UI 重设计 spec §1）：分段比例条（三个打分类按满分占比着色）
 *  + 通过性两类条外标记 + 打分合计（自工具行移入，闸语义与 title 文案原样）。 */
const SCORED_ORDER = ['BUSINESS', 'TECHNICAL', 'PRICE'] as const;
const PASS_ORDER = ['QUALIFICATION', 'RESPONSIVE'] as const;

type Props = {
  items: Pick<BidScoreItem, 'category' | 'maxScore'>[];
  scoredTotal: number;
  sumOk: boolean;
  gateWarnText: string | null;
  pointsIncompleteCount: number;
};

export function ScoringOverviewBar({ items, scoredTotal, sumOk, gateWarnText, pointsIncompleteCount }: Props) {
  const subtotalOf = (cat: string) =>
    items.filter((i) => i.category === cat).reduce((acc, i) => acc + Number(i.maxScore), 0);
  const segments = SCORED_ORDER.map((cat) => ({ cat, subtotal: subtotalOf(cat) })).filter((s) => s.subtotal > 0);
  const segTotal = segments.reduce((acc, s) => acc + s.subtotal, 0);
  const passMarks = PASS_ORDER.filter((cat) => items.some((i) => i.category === cat));
  const passFailCount = items.filter((i) => isPassFailCategory(i.category)).length;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[12px] border border-[oklch(0.6_0.04_258_/_0.16)] bg-[oklch(1_0_0_/_0.35)] px-3.5 py-2.5">
      {/* 通过性两类：条外标记（不计分、不参与比例） */}
      {passMarks.map((cat) => (
        <span key={cat} className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-semibold text-[var(--muted-foreground)]">
          <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: CATEGORY_COLOR[cat] }} />
          {CATEGORY_LABEL[cat]}·通过性
        </span>
      ))}
      {/* 分段比例条：段内标「类名+分数」，窄段裁剪（权威数字在节头小计） */}
      <div className="flex h-[18px] min-w-[180px] flex-1 overflow-hidden rounded-[6px] bg-[oklch(0.94_0.006_258)]">
        {segments.map(({ cat, subtotal }) => (
          <div
            key={cat}
            className="flex items-center justify-center overflow-hidden whitespace-nowrap text-[10px] font-bold text-[oklch(0.28_0.03_258)]"
            style={{ width: `${(subtotal / segTotal) * 100}%`, backgroundColor: CATEGORY_COLOR[cat] }}
            title={`${CATEGORY_LABEL[cat]} ${subtotal} 分`}
          >
            {CATEGORY_LABEL[cat]} {subtotal}
          </div>
        ))}
      </div>
      {/* 打分合计（原工具行活合计移入；闸语义与 title 原样） */}
      <span
        className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--muted-foreground)]"
        title={`打分项满分合计须为 100，且每个打分项的得分点满分之和等于该项满分（未达标项见名称列「合计 x/y」）。共 ${items.length} 项，其中 ${passFailCount} 项为通过性审查不计分`}
      >
        打分合计
        <span className={`font-mono text-sm font-bold ${sumOk && !pointsIncompleteCount ? 'text-[var(--success)]' : 'text-[var(--danger)]'}`}>
          {scoredTotal}
        </span>
        /100
        {gateWarnText ? (
          <span className="font-semibold text-[var(--danger)]">· {gateWarnText}</span>
        ) : (
          <Check size={12} strokeWidth={2.2} className="text-[var(--success)]" />
        )}
        {pointsIncompleteCount > 0 && (
          <span className="font-semibold text-[var(--danger)]">· {pointsIncompleteCount} 项得分点未配满</span>
        )}
      </span>
    </div>
  );
}
