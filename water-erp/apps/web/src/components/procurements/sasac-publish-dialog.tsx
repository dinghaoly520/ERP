"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/workbench";
import { checkSasacPublish, publishSasac, type SasacCheckResult, type SasacPublishScope } from "@/lib/api/sasac";
import { SASAC_TABLE_LABEL, formatReasonCounts, formatPublishedAt } from "@/lib/sasac-publish";

type Phase = "checking" | "confirm" | "publishing" | "published";

/** 「发送监管平台」发布窗（spec §6 / §12）：检查 → 确认（按指标汇总提示需要完善的信息）→ 发布 → 已发布（只报结果）。
 *  接口地址 / 凭证 / 提取情况在「监管平台对接」面板（SasacIntegrationDialog）。 */
export function SasacPublishDialog({ open, onClose, scope, onPublished, onOpenIntegration }: {
  open: boolean;
  onClose: () => void;
  scope: SasacPublishScope;
  onPublished: (r: { version: number; publishedAt: string; incompleteCount: number }) => void;
  onOpenIntegration: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [check, setCheck] = useState<SasacCheckResult | null>(null);
  const [published, setPublished] = useState<{ version: number; publishedAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runCheck = useCallback(async () => {
    setPhase("checking");
    setError(null);
    try {
      setCheck(await checkSasacPublish(scope));
    } catch (e) {
      setError(e instanceof Error ? e.message : "检查失败");
    }
    setPhase("confirm");
  }, [scope]);
  useEffect(() => { if (open) void runCheck(); }, [open, runCheck]);

  const publish = async () => {
    setPhase("publishing");
    setError(null);
    try {
      const r = await publishSasac({ ...scope, confirmIncomplete: (check?.incompleteCount ?? 0) > 0 });
      onPublished(r);
      setPublished(r);
      toast.success(`已发布 v${r.version}`);
      setPhase("published");
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败");
      setPhase("confirm");
    }
  };

  const incompleteCount = check?.incompleteCount ?? 0;
  const summary = check?.summary ?? [];

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeOnEsc={phase !== "publishing"}
      closeOnBackdrop={phase !== "publishing"}
      size="lg"
      icon={<Send size={14} />}
      title={<span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">发送监管平台</span>}
      footer={
        phase === "confirm" || phase === "publishing" ? (
          <>
            <button type="button" onClick={onClose} disabled={phase === "publishing"} className="neu-btn-soft">返回</button>
            <button type="button" onClick={() => void publish()} disabled={phase === "publishing" || !check} className="neu-btn-primary">
              {phase === "publishing" ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              {incompleteCount > 0 ? "确认发布" : "发布"}
            </button>
          </>
        ) : phase === "published" ? (
          <>
            <button type="button" onClick={onOpenIntegration} className="neu-btn-soft">监管平台对接</button>
            <button type="button" onClick={onClose} className="neu-btn-primary">完成</button>
          </>
        ) : (
          <button type="button" onClick={onClose} className="neu-btn-primary">完成</button>
        )
      }
    >
      {phase === "checking" ? (
        <div className="flex min-h-[160px] items-center justify-center gap-3 text-sm text-[color:var(--muted-foreground)]">
          <Loader2 size={18} className="animate-spin" /> 正在检查
        </div>
      ) : phase === "confirm" || phase === "publishing" ? (
        <>
          {check && incompleteCount === 0 && (
            <>
              <div className="text-sm text-[var(--foreground)]">
                采购项目 {check.counts.projects} 条 · 供应商 {check.counts.suppliers} 条
              </div>
              <div className="mt-3 text-sm font-semibold text-[var(--success)]">所有信息已完备</div>
            </>
          )}
          {error && (
            <div className="mt-3 rounded-[16px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-5 py-4 text-sm text-[var(--danger)]">{error}</div>
          )}
          {check && incompleteCount > 0 && (
            <>
              <div className="text-sm font-semibold text-[var(--warning)]">未完备 {incompleteCount} 项</div>
              <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">
                涉及采购项目 {check.affectedRows?.projects ?? 0} 条 · 供应商 {check.affectedRows?.suppliers ?? 0} 条
              </div>
              <div className="neu-table-card mt-2">
                <div className="max-h-[360px] overflow-y-auto">
                  <table className="neu-table w-full">
                    <thead>
                      <tr>
                        <th style={{ width: 120 }}>分区</th>
                        <th>需要完善的信息</th>
                        <th style={{ width: 260 }}>未完备</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.map((it) => (
                        <tr key={`${it.table}-${it.field}`}>
                          <td className="text-center">{SASAC_TABLE_LABEL[it.table]}</td>
                          <td className="text-center">{it.label}</td>
                          <td className="whitespace-nowrap text-center text-[var(--warning)]">{formatReasonCounts(it.reasons)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </>
      ) : (
        <div className="flex items-start gap-3">
          <Check size={18} className="mt-0.5 shrink-0 text-[var(--success)]" />
          <div>
            <div className="text-base font-semibold tracking-[-0.02em] text-[var(--foreground)]">已发布 v{published?.version}</div>
            <div className="mt-1 text-sm text-[color:var(--muted-foreground)]">{published ? formatPublishedAt(published.publishedAt) : ""}</div>
            <div className="mt-1 text-sm text-[var(--foreground)]">
              采购项目 {scope.projects.length} 条 · 供应商 {scope.suppliers.length} 条
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
