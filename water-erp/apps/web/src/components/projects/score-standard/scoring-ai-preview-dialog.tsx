'use client';

import { Check, Sparkles } from 'lucide-react';
import { CATEGORY_LABEL, isPassFailCategory, type ScoringStandardSnapshot } from '@water-erp/shared';
import { Modal } from '@/components/workbench';

/** AI 生成结果预览确认（一体化 spec §5「预览确认后写入」）：静态只读表，确认后由调用方采纳
 *  （live 走 bid API、local 回写草稿）；弹窗内不做编辑——细节调整回编辑器改。 */
export function ScoringAiPreviewDialog({
  snapshot,
  applying,
  onConfirm,
  onClose,
}: {
  snapshot: ScoringStandardSnapshot;
  /** 写入中：确认按钮转「写入中…」，取消/关闭由调用方按同一状态拦下 */
  applying: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Sparkles size={14} />}
      title={
        <span className="flex items-center gap-1.5">
          AI 生成的评审标准预览 · <span className="font-mono">{snapshot.items.length}</span> 项
        </span>
      }
      description="确认后写入当前评分标准；与现有评分项同名的项将跳过，其余照单新增。写入后可在编辑器中继续调整细节。"
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <button onClick={onClose} disabled={applying} className="neu-btn-soft !text-xs">
            取消
          </button>
          <button onClick={onConfirm} disabled={applying || snapshot.items.length === 0} className="neu-btn-primary !h-[38px] !text-xs">
            {applying ? '写入中…' : '确认写入'}
          </button>
        </div>
      }
    >
      {snapshot.items.length === 0 ? (
        <div className="py-10 text-center text-xs text-[var(--muted-foreground)]">AI 未生成任何评分项，请补充项目信息后重试。</div>
      ) : (
        <div className="space-y-2">
          {snapshot.items.map((it, i) => (
            <div key={i} className="rounded-xl bg-[oklch(1_0_0_/_0.62)] px-3 py-2">
              <div className="flex items-center gap-2 text-sm">
                <span className="font-semibold text-[var(--foreground)]">{it.name}</span>
                <span className="rounded-full bg-[oklch(0.55_0.05_258_/_0.08)] px-2 py-0.5 text-[11px] text-[var(--muted-foreground)]">
                  {CATEGORY_LABEL[it.category] ?? it.category}
                </span>
                <span className="ml-auto font-mono text-sm font-bold text-[var(--accent-strong)]">
                  {isPassFailCategory(it.category) ? '通过性' : `${it.maxScore} 分`}
                </span>
              </div>
              {it.scoringCriteria && (
                <p className="mt-1 text-xs leading-relaxed text-[var(--muted-foreground)]">{it.scoringCriteria}</p>
              )}
              {it.points.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {it.points.map((p, j) => (
                    <span key={j} className="rounded-md bg-[oklch(0.55_0.05_258_/_0.06)] px-1.5 py-0.5 text-[11px] text-[var(--foreground)]">
                      <Check size={10} className="mr-0.5 inline" />
                      {p.name}·{p.fullScore} 分
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
