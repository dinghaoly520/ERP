'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, BarChart3, Download } from 'lucide-react';
import { bidDocumentLabel, sortAssistRanking } from '@water-erp/shared';
import type { AssistCompareResponse } from '@water-erp/shared';
import { api } from '@/lib/api';
import { showSystemInvalidMark } from '@/lib/assist-gate';
import { otherSuppliersAttention } from '@/lib/assist-attention';
import { RankBadge } from './shared/rank-badge';
import { RadarChart } from './charts/radar-chart';
import type { RadarAxis } from './charts/radar-chart';
import { CATEGORY_LABEL } from './charts/score-breakdown-bars';
import { QuoteHistoryPanel } from '../quote-history-panel';
import { ScoreBarChart } from './charts/score-bar-chart';
import type { ScoreBarChartData } from './charts/score-bar-chart';
import { PriceComparisonChart } from './charts/price-comparison-chart';
import { FraudReviewCard } from './fraud-review-card';
import { userFacingMessage } from '@water-erp/client';

const SCORE_CATEGORIES = ['BUSINESS', 'TECHNICAL', 'PRICE'];

export function CrossBidderLayer({
  projectId,
  activeSupplier,
  invalidSupplierIds,
  bidDocLabel = bidDocumentLabel(undefined),
}: {
  projectId: string;
  activeSupplier: string;
  /** 系统已标记废标的供应商（评标页实时维护的废标名单，存的是供应商行 id）；标签显示与否还要看 AI 自己的结论 */
  invalidSupplierIds: ReadonlySet<string>;
  /** 投标方提交文件的称谓（标书/响应文件，按方式）——assist-panel 传入；缺省按未知方式取「响应文件」 */
  bidDocLabel?: string;
}) {
  const [data, setData] = useState<AssistCompareResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chartType, setChartType] = useState<'radar' | 'bar'>('radar');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .get<AssistCompareResponse>(`/expert/projects/${projectId}/assist/compare`)
      .then((d) => {
        if (!cancelled) {
          setData(d);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setLoading(false);
          setError(userFacingMessage(e, '加载失败'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (loading) {
    return (
      <div className="py-8 text-center text-xs text-[var(--muted-foreground)]">加载排名数据…</div>
    );
  }

  if (error) {
    return (
      <div className="py-8 text-center">
        <p className="mb-3 text-sm text-[var(--danger)]">{error}</p>
        <button
          onClick={() => {
            setError(null);
            setLoading(true);
            api
              .get<AssistCompareResponse>(`/expert/projects/${projectId}/assist/compare`)
              .then((d) => {
                setData(d);
                setLoading(false);
              })
              .catch((e) => {
                setLoading(false);
                setError(userFacingMessage(e, '加载失败'));
              });
          }}
          className="neu-btn-xs is-info"
        >
          刷新
        </button>
      </div>
    );
  }

  const bidders = data?.bidders ?? [];
  if (bidders.length === 0) {
    return (
      <div className="py-6 text-center text-sm text-[var(--muted-foreground)]">
        排名数据在所有供应商分析完成后生成
      </div>
    );
  }

  // 名次：资格审查不通过的排在最后，其余按总分从高到低（与报告排名同一份规则，在 shared 里）
  const sorted = sortAssistRanking(bidders);

  // 雷达图数据
  const radarAxes: RadarAxis[] = (() => {
    const maxByKey: Record<string, number> = {};
    for (const b of sorted) {
      for (const [k, v] of Object.entries(b.categoryTotals ?? {})) {
        if (SCORE_CATEGORIES.includes(k)) {
          maxByKey[k] = Math.max(maxByKey[k] ?? 0, v.max);
        }
      }
    }
    return SCORE_CATEGORIES.filter((k) => maxByKey[k] != null && maxByKey[k] > 0).map((k) => ({
      key: k,
      label: CATEGORY_LABEL[k] ?? k,
      max: maxByKey[k],
    }));
  })();

  const radarBidders = sorted.slice(0, 5).map((b) => ({
    name: b.supplierName,
    scores: Object.fromEntries(radarAxes.map((a) => [a.key, b.categoryTotals?.[a.key]?.score ?? 0])),
  }));

  // 柱状图数据
  const barChartData: ScoreBarChartData[] = sorted.map((b) => ({
    name: b.supplierName,
    categoryScores: Object.fromEntries(
      SCORE_CATEGORIES.map((cat) => [cat, b.categoryTotals?.[cat]?.score ?? 0]),
    ),
    totalScore: b.totalScore,
  }));

  const barCategoryMaxes: Record<string, number> = {};
  for (const b of sorted) {
    for (const [cat, val] of Object.entries(b.categoryTotals ?? {})) {
      if (SCORE_CATEGORIES.includes(cat)) {
        barCategoryMaxes[cat] = Math.max(barCategoryMaxes[cat] ?? 0, val.max);
      }
    }
  }

  // 开标唱标价（万元，升序）——合规性审查报价分布图；无开标记录/不可解析的家不进图
  const openingPriceData = sorted
    .filter((b) => b.openingAmountWan != null)
    .map((b) => ({ name: b.supplierName, price: b.openingAmountWan as number }))
    .sort((a, b) => a.price - b.price);

  // 识别说明：采购文件与当前投标单位的那几份在单供应商区已经列过，这里只列别家的；别家没有要核对的页就不占位
  const otherDocs = otherSuppliersAttention(data?.ocrAttention, activeSupplier);

  return (
    <div className="space-y-4">
      {/* 排名表 */}
      <div className="neu-table-card overflow-hidden">
        <table className="neu-table">
          <thead>
            <tr>
              <th className="w-14 !text-left">排名</th>
              <th className="!text-left">投标人</th>
              <th className="w-20 !text-right">总分</th>
              <th className="w-20 !text-right">资格</th>
              <th className="w-20 !text-right">风险</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((b, i) => {
              const rank = i + 1;
              const isActive = b.supplierId === activeSupplier;
              return (
                <tr key={b.supplierId} data-selected={isActive ? 'true' : undefined}>
                  <td className="!text-left">
                    <RankBadge rank={rank} />
                  </td>
                  <td className={`!text-left font-medium ${isActive ? 'text-[var(--accent-strong)]' : ''}`}>
                    {b.supplierName}
                    {isActive && (
                      <span className="exp-pill ml-1.5" style={{ '--c': 'var(--accent-strong)' } as React.CSSProperties}>
                        当前
                      </span>
                    )}
                    {/* 系统已标记废标、且 AI 自己也判了不通过才显示（同合规门那枚标签，条件只有一处） */}
                    {showSystemInvalidMark(b.qualificationStatus, invalidSupplierIds.has(b.supplierId)) && (
                      <span className="exp-pill ml-1.5" style={{ '--c': 'var(--danger)' } as React.CSSProperties}>
                        系统已标记废标
                      </span>
                    )}
                  </td>
                  <td className="!text-right font-bold tabular-nums">
                    {Number(b.totalScore).toFixed(1)}
                  </td>
                  <td className="!text-right">
                    <span
                      className="exp-pill"
                      style={{
                        '--c':
                          b.qualificationStatus === '通过' ? 'var(--success)'
                          : b.qualificationStatus === '不通过' ? 'var(--danger)'
                          : 'var(--warning)',
                      } as React.CSSProperties}
                    >
                      {b.qualificationStatus ?? '—'}
                    </span>
                  </td>
                  <td className="!text-right">
                    <span
                      className="exp-pill"
                      style={{
                        '--c':
                          b.riskLevel === 'high' ? 'var(--danger)'
                          : b.riskLevel === 'medium' ? 'var(--warning)'
                          : 'var(--success)',
                      } as React.CSSProperties}
                    >
                      {b.riskLevel === 'high' ? '高' : b.riskLevel === 'medium' ? '中' : '低'}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sorted.some((b) => b.qualificationStatus === '不通过') && (
        <p className="text-center text-[11px] text-[var(--muted-foreground)]">资格审查未通过的投标人排在最后</p>
      )}

      {/* 识别说明（其他投标单位）：与单供应商区那一块同一副样子 */}
      {otherDocs.length > 0 && data?.ocrAttention && (
        <div className="rounded-xl bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-4 py-3 text-xs leading-relaxed">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-semibold text-[var(--warning)]">
            <AlertCircle size={14} strokeWidth={1.5} className="shrink-0" />
            <span>识别说明</span>
            <span className="font-normal text-[var(--muted-foreground)]">
              其他投标人有以下页面可能识别不完整，{data.ocrAttention.guide}
            </span>
          </div>
          <ul className="mt-2 space-y-1 text-[var(--foreground)]">
            {otherDocs.map((doc, idx) => (
              <li key={`${doc.supplierId}-${doc.label}-${idx}`}>
                <span className="font-semibold">
                  {doc.supplierName} · {doc.label}：
                </span>
                <span className="text-[var(--muted-foreground)]">
                  {doc.pages.map((p) => `第 ${p.page} 页（${p.note}）`).join('；')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 维度对比 + 投标报价对比（合并卡片）*/}
      {sorted.length >= 2 && (
        <div className="neu-card-static space-y-4 p-4">
          {/* 上半：雷达/柱状图 + 切换 */}
          <div>
            <div className="mb-3 flex items-center justify-between">
              <h4 className="flex items-center gap-2 text-sm font-bold text-[var(--foreground)]">
                <BarChart3 size={14} strokeWidth={1.5} className="text-[var(--accent-strong)]" />
                维度对比
              </h4>
              <div className="neu-tab-bar !p-1">
                <button
                  onClick={() => setChartType('radar')}
                  className={`neu-tab !px-2.5 !py-1 !text-[11px] ${chartType === 'radar' ? 'is-active' : ''}`}
                >
                  雷达图
                </button>
                <button
                  onClick={() => setChartType('bar')}
                  className={`neu-tab !px-2.5 !py-1 !text-[11px] ${chartType === 'bar' ? 'is-active' : ''}`}
                >
                  柱状图
                </button>
              </div>
            </div>
            <div className="flex min-h-[200px] items-center justify-center">
              {chartType === 'radar' ? (
                radarAxes.length >= 3 && radarBidders.length >= 2 ? (
                  <RadarChart axes={radarAxes} bidders={radarBidders} size={320} />
                ) : (
                  <p className="text-xs text-[var(--muted-foreground)]">需要至少 3 个评分维度</p>
                )
              ) : barChartData.length >= 1 ? (
                <div className="flex w-full justify-center overflow-x-auto">
                  <ScoreBarChart data={barChartData} categoryMaxes={barCategoryMaxes} />
                </div>
              ) : null}
            </div>
          </div>

          <hr className="wb-section-rule" />

          {/* 下半：投标报价对比 */}
          <div>
            <h4 className="mb-3 text-sm font-bold text-[var(--foreground)]">投标报价对比</h4>
            <PriceComparisonChart
              data={sorted.map((b) => ({
                name: b.supplierName,
                price: b.totalScore,
              }))}
              highlightName={sorted.find((b) => b.supplierId === activeSupplier)?.supplierName}
              unit="分"
            />
          </div>
        </div>
      )}

      {/* 合规性审查（围标串标风险检测）——完整详情（2026-09-28 起本端为唯一查看入口） */}
      {data?.projectFraud && (
        <FraudReviewCard
          fraud={data.projectFraud}
          priceData={openingPriceData}
          ceilingPriceWan={data.ceilingPriceWan}
          highlightName={sorted.find((b) => b.supplierId === activeSupplier)?.supplierName}
          bidderCount={sorted.length}
          bidDocLabel={bidDocLabel}
        />
      )}

      {/* 导出 AI 分析报告 */}
      {data?.reportDocxUrl && (
        <div className="text-center">
          <a
            href={data.reportDocxUrl}
            target="_blank"
            rel="noopener"
            className="neu-btn-soft"
          >
            <Download size={13} /> 导出 AI 分析报告（DOCX）
          </a>
        </div>
      )}

      {/* 免责 */}
      <p className="text-center text-[10px] text-[var(--muted-foreground)]">
        以上排名与数据由 AI 分析引擎生成，最终评标结果以专家人工评分为准。
      </p>

      {/* 多轮报价历史（谈判/竞价采购项目） */}
      <QuoteHistoryPanel projectId={projectId} defaultCollapsed />
    </div>
  );
}
