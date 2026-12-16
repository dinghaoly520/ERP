'use client';

import { Sparkles, AlertCircle } from 'lucide-react';
import type { AssistData } from '@water-erp/shared';
import { bidDocumentLabel, tenderDocumentLabel } from '@water-erp/shared';
import { assistFallbackCopy } from '@/lib/assist-fallback-copy';
import { StatusBar } from './status-bar';
import { GateLayer } from './gate-layer';
import { EvidenceLayer } from './evidence-layer';
import { ScoringLayer } from './scoring-layer';
import { CrossBidderLayer } from './cross-bidder-layer';

// ── 类型 ──

interface AssistPanelProps {
  assistData: AssistData | null;
  assistLoading: boolean;
  activeSupplier: string;
  supplierName: string;
  decryptStatus: string;
  projectId: string;
  /** 评标页实时维护的废标名单（供应商行 id）：「系统已标记废标」标签据此显示，与打分页置灰用的是同一份 */
  invalidSupplierIds: ReadonlySet<string>;
  /** 采购文件称谓（招标文件/采购文件，按方式）——评标页传入；缺省按未知方式取「采购文件」 */
  tenderDocLabel?: string;
  /** 投标方提交文件的称谓（标书/响应文件，按方式）——评标页传入；缺省按未知方式取「响应文件」 */
  bidDocLabel?: string;
  onRetry: () => void;
}

const DOT_DELAYS = ['[animation-delay:0s]', '[animation-delay:0.15s]', '[animation-delay:0.3s]'];

// ═══════════════════════════════════════════════════════════════
// 主组件
// ═══════════════════════════════════════════════════════════════

export function AssistPanel({
  assistData,
  assistLoading,
  activeSupplier,
  supplierName,
  decryptStatus,
  projectId,
  invalidSupplierIds,
  tenderDocLabel = tenderDocumentLabel(undefined),
  bidDocLabel = bidDocumentLabel(undefined),
  onRetry,
}: AssistPanelProps) {
  // ── 加载态 ──
  if (assistLoading) {
    return (
      <div className="p-6">
        <div className="py-16 text-center">
          <div className="mb-5">
            <Sparkles size={48} strokeWidth={1} className="mx-auto animate-pulse text-[var(--accent-strong)]" />
          </div>
          <p className="text-lg font-semibold text-[var(--foreground)]">AI 正在分析{bidDocLabel}…</p>
          <p className="mt-2 text-sm text-[var(--muted-foreground)]">
            正在生成合规性检查、风险分析与评分建议，请耐心等待
          </p>
          <div className="mt-5 flex justify-center gap-1.5">
            {DOT_DELAYS.map((delay, i) => (
              <div
                key={i}
                className={`h-2.5 w-2.5 animate-bounce rounded-full bg-[var(--accent-strong)]/50 ${delay}`}
              />
            ))}
          </div>
        </div>
      </div>
    );
  }

  // ── 空态（未选择供应商）──
  if (!assistData) {
    return (
      <div className="p-6">
        <div className="py-16 text-center">
          <div className="mb-4">
            <Sparkles size={48} strokeWidth={1} className="mx-auto opacity-50" />
          </div>
          <p className="text-[var(--muted-foreground)]">请先在上方选择一个投标人</p>
          <p className="mt-1 text-xs text-[var(--muted-foreground)]">
            AI 引擎将分析{bidDocLabel}并生成辅助评估报告
          </p>
        </div>
      </div>
    );
  }

  // ── 规则降级模式 ──
  if (assistData.source !== 'ai_bidder_result') {
    // 有失败原因时说明行换成「请独立评审」的口径并给出原因；没有原因时两行文案照旧
    const fallbackCopy = assistFallbackCopy(assistData.analysisFailureReason);
    return (
      <div className="p-5">
        <div className="neu-card-static p-8 text-center">
          <AlertCircle size={32} strokeWidth={1} className="mx-auto mb-3 text-[var(--warning)]" />
          <p className="text-sm text-[var(--muted-foreground)]">{fallbackCopy.summary}</p>
          <p className="mt-1 text-xs text-[var(--muted-foreground)]">
            {fallbackCopy.hint}
          </p>
          <button
            onClick={onRetry}
            className="mt-3 text-xs font-semibold text-[var(--accent-strong)] hover:underline"
          >
            刷新
          </button>
        </div>
        <div className="mt-4 pt-3 text-center text-xs text-[var(--muted-foreground)]">
          <hr className="wb-section-rule mb-3" />
          以上结果由 AI（大模型 + 文档识别）辅助生成，仅供参考，以专家独立评分为准。
        </div>
      </div>
    );
  }

  // ── 正常态：垂直分区滚动页 ──
  const ocrAttention = assistData.ocrAttention;
  return (
    <div className="space-y-6 p-5">
      {/* 快速状态条 */}
      <StatusBar assistData={assistData} supplierName={supplierName} decryptStatus={decryptStatus} />

      {/* 识别说明：仅在存在需要对照原件核对的页时显示，无标记时不占位 */}
      {ocrAttention && ocrAttention.documents.length > 0 && (
        <div className="rounded-xl bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-4 py-3 text-xs leading-relaxed">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-semibold text-[var(--warning)]">
            <AlertCircle size={14} strokeWidth={1.5} className="shrink-0" />
            <span>识别说明</span>
            <span className="font-normal text-[var(--muted-foreground)]">
              以下页面可能识别不完整，{ocrAttention.guide}
            </span>
          </div>
          <ul className="mt-2 space-y-1 text-[var(--foreground)]">
            {ocrAttention.documents.map((doc, idx) => (
              <li key={`${doc.supplierId ?? 'tender'}-${doc.label}-${idx}`}>
                <span className="font-semibold">
                  {doc.supplierName ? `${doc.supplierName} · ${doc.label}` : doc.label}：
                </span>
                <span className="text-[var(--muted-foreground)]">
                  {doc.pages.map((p) => `第 ${p.page} 页（${p.note}）`).join('；')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ① 合规门 */}
      <GateLayer
        assistData={assistData}
        systemMarkedInvalid={invalidSupplierIds.has(activeSupplier)}
        tenderDocLabel={tenderDocLabel}
      />

      {/* ② 证据 */}
      <EvidenceLayer assistData={assistData} supplierName={supplierName} />

      {/* ③ 打分层（客观价格/主观商务技术/综合） */}
      <ScoringLayer assistData={assistData} tenderDocLabel={tenderDocLabel} />

      {/* ── 单供应商区 / 跨供应商区分隔线 ── */}
      <div className="flex items-center gap-4 pt-2">
        <span className="wb-section-rule flex-1" />
        <span className="text-xs font-medium text-[var(--muted-foreground)]">跨供应商对比</span>
        <span className="wb-section-rule flex-1" />
      </div>

      {/* ④ 横向对比 */}
      <CrossBidderLayer
        projectId={projectId}
        activeSupplier={activeSupplier}
        invalidSupplierIds={invalidSupplierIds}
        bidDocLabel={bidDocLabel}
      />

      {/* 页脚声明 */}
      <div className="pt-2 text-center text-xs text-[var(--muted-foreground)]">
        <hr className="wb-section-rule mb-3" />
        以上结果由 AI（大模型 + 文档识别）辅助生成，仅供参考，以专家独立评分为准。
      </div>
    </div>
  );
}
