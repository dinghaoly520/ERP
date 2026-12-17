"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, ChevronRight, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { userFacingMessage } from "@water-erp/client";
import { Modal } from "@/components/workbench";
import { SasacIntegrationPanel } from "@/components/procurements/sasac-integration-panel";
import {
  checkSasacPublish, fetchSasacLatest, fetchShuiliSettings, publishSasac, type SasacCheckResult, type SasacLatest, type SasacPublishScope, type SasacShuiliSettings,
} from "@/lib/api/sasac";
import { SHUILI_TABLE_DEFS, tableLabel, formatReasonCounts, formatPublishedAt, formatTrigger, type ShuiliTableKey } from "@/lib/sasac-publish";
import { exportShuiliWorkbook } from "@/lib/sasac-shuili-export";

type Phase = "checking" | "confirm" | "publishing" | "published";

/** 「发送监管平台」弹窗（spec §12；2026-12-01 用户裁定：一个按钮、一个弹窗、多步骤而非两个分割的页签）：
 *  步骤① 发布数据（顶部显示最近发布时间，打开即检查，按指标汇总提示 → 发布 → 已发布）→ 步骤② 对接信息（SasacIntegrationPanel）。
 *  版本号不在界面显示（2026-12-01 用户裁定「进行全局统一」：版本随自动发布累积过大）——最近发布 / 最近提取 / 发布记录 / 提取记录 / 已发布 一律按时间标识。
 *  按钮编排（同日二次裁定「确认发布和流程格格不入，重新编排」）：每个状态只有一个主按钮——检查中=关闭；
 *  确认态=返回+发布/确认发布（未完备时按钮即确认，2026-11-30 完备性确认裁定的载体）；已发布=完成+「下一步 · 对接信息」
 *  （发布后的自然去向）；步骤②=上一步+完成。对接信息首次进入后保持挂载：来回切步骤不丢刚生成、只显示一次的 AppSecret；
 *  发布成功/重新打开经 refreshKey 通知面板重拉版本与提取统计。 */
export function SasacPublishDialog({ open, onClose, scope, onPublished }: {
  open: boolean;
  onClose: () => void;
  scope: SasacPublishScope;
  onPublished?: (r: { version: number; publishedAt: string; incompleteCount: number; trigger: "MANUAL" | "ARCHIVE" | "SCHEDULED"; triggerDetail: string | null }) => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [integrationMounted, setIntegrationMounted] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [integrationBusy, setIntegrationBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>("checking");
  const [check, setCheck] = useState<SasacCheckResult | null>(null);
  const [latest, setLatest] = useState<SasacLatest | null>(null);
  const [published, setPublished] = useState<{ version: number; publishedAt: string } | null>(null);
  const [shuiliSettings, setShuiliSettings] = useState<SasacShuiliSettings | null>(null);
  const profile = scope.profile ?? "SASAC";
  const [error, setError] = useState<string | null>(null);

  const runCheck = useCallback(async () => {
    setPhase("checking");
    setError(null);
    try {
      setCheck(await checkSasacPublish(scope));
    } catch (e) {
      setError(userFacingMessage(e, "检查失败"));
    }
    setPhase("confirm");
  }, [scope]);
  useEffect(() => {
    if (!open) return;
    setStep(1);
    setRefreshKey((k) => k + 1);
    void runCheck();
    // 最近发布只看「全部公司」范围（弹窗固定该范围，2026-12-02 裁定；与「发布记录」、对方缺省拉取同口径）
    void fetchSasacLatest(undefined, profile).then(setLatest).catch(() => null);
    if (profile === "SHUILI") void fetchShuiliSettings().then(setShuiliSettings).catch(() => null);
  }, [open, runCheck, profile]);

  const publish = async () => {
    setPhase("publishing");
    setError(null);
    try {
      const r = await publishSasac({ ...scope, confirmIncomplete: (check?.incompleteCount ?? 0) > 0 });
      onPublished?.(r);
      setPublished(r);
      setLatest((prev) => ({
        version: r.version,
        publishedAt: r.publishedAt,
        incompleteCount: r.incompleteCount,
        trigger: r.trigger ?? "MANUAL",
        triggerDetail: r.triggerDetail ?? null,
        publishedByName: prev?.publishedByName ?? null,
        counts: { projects: scope.projects.length, suppliers: scope.suppliers.length, orgTree: scope.orgTree.length },
      }));
      toast.success("已发布");
      setRefreshKey((k) => k + 1);
      setPhase("published");
    } catch (e) {
      setError(userFacingMessage(e, "发布失败"));
      setPhase("confirm");
    }
  };

  const incompleteCount = check?.incompleteCount ?? 0;
  const summary = check?.summary ?? [];
  const exportShuili = () => {
    const t = (k: ShuiliTableKey) => (scope[k] ?? []) as Array<Record<string, string | number | null> & { id: string }>;
    exportShuiliWorkbook({ shuiliProjects: t("shuiliProjects"), shuiliProcess: t("shuiliProcess"), shuiliSuppliers: t("shuiliSuppliers") }, shuiliSettings?.yesNoMode ?? "YN");
  };
  // 凭证生成中 / 发布中禁止关闭（AppSecret 明文只在生成响应里出现一次）
  const locked = integrationBusy || phase === "publishing";
  const close = () => { if (!locked) onClose(); };
  const goStep2 = () => { setStep(2); setIntegrationMounted(true); };

  return (
    <Modal
      open={open}
      onClose={close}
      closeOnEsc={!locked}
      closeOnBackdrop={!locked}
      size="lg"
      icon={<Send size={14} />}
      title={<span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">发送监管平台</span>}
      headerExtra={
        <div className="flex items-center gap-2">
          <span className={`text-xs font-semibold ${step === 1 ? "text-[var(--accent)]" : "text-[color:var(--muted-foreground)]"}`}>● 发布数据</span>
          <span className="text-xs text-[color:var(--muted-foreground)]">→</span>
          <span className={`text-xs font-semibold ${step === 2 ? "text-[var(--accent)]" : "text-[color:var(--muted-foreground)]"}`}>○ 对接信息</span>
        </div>
      }
      footer={
        step === 2 ? (
          <>
            <button type="button" onClick={() => setStep(1)} disabled={integrationBusy} className="neu-btn-soft">上一步</button>
            <button type="button" onClick={close} disabled={integrationBusy} className="neu-btn-primary !h-[38px]">完成</button>
          </>
        ) : phase === "confirm" || phase === "publishing" ? (
          <>
            <button type="button" onClick={close} disabled={phase === "publishing"} className="neu-btn-soft">返回</button>
            <button type="button" onClick={() => void publish()} disabled={phase === "publishing" || !check} className="neu-btn-primary !h-[38px]">
              {phase === "publishing" ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              {incompleteCount > 0 ? "确认发布" : "发布"}
            </button>
          </>
        ) : phase === "published" ? (
          <>
            {profile === "SHUILI" && (
              <button type="button" onClick={exportShuili} className="neu-btn-soft">导出 Excel</button>
            )}
            <button type="button" onClick={close} className="neu-btn-soft">完成</button>
            <button type="button" onClick={goStep2} className="neu-btn-primary !h-[38px]">
              下一步 · 对接信息
              <ChevronRight size={14} />
            </button>
          </>
        ) : (
          <button type="button" onClick={close} className="neu-btn-soft">关闭</button>
        )
      }
    >
      {step === 1 && (
        phase === "checking" ? (
          <div className="flex min-h-[160px] items-center justify-center gap-3 text-sm text-[color:var(--muted-foreground)]">
            <Loader2 size={18} className="animate-spin" /> 正在检查
          </div>
        ) : phase === "confirm" || phase === "publishing" ? (
          <>
            {latest && (
              <div className="mb-3 text-xs text-[color:var(--muted-foreground)]">
                最近发布 {formatPublishedAt(latest.publishedAt)} · {formatTrigger(latest.trigger, latest.triggerDetail)}
              </div>
            )}
            {check && incompleteCount === 0 && (
              <>
                <div className="text-sm text-[var(--foreground)]">
                  {Object.entries(check.counts ?? {}).map(([k, n]) => `${tableLabel(k)} ${n} 条`).join(" · ")}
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
                  {Object.entries(check.affectedRows ?? {}).filter(([, n]) => (n as number) > 0).map(([k, n]) => `${tableLabel(k)} ${n} 条`).join(" · ") || "无受影响的行"}
                </div>
                <div className="neu-table-card mt-2">
                  <div className="max-h-[360px] overflow-y-auto">
                    <table className="neu-table w-full">
                      <thead>
                        <tr>
                          <th style={{ width: 120 }}>表</th>
                          <th>指标</th>
                          <th style={{ width: 260 }}>未完备</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.map((it) => (
                          <tr key={`${it.table}-${it.field}`}>
                            <td className="whitespace-nowrap text-center">{tableLabel(it.table)}</td>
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
              <div className="text-base font-semibold tracking-[-0.02em] text-[var(--foreground)]">已发布</div>
              <div className="mt-1 text-sm text-[color:var(--muted-foreground)]">{published ? formatPublishedAt(published.publishedAt) : ""}</div>
              <div className="mt-1 text-sm text-[var(--foreground)]">
                {profile === "SHUILI"
                  ? SHUILI_TABLE_DEFS.map((d) => `${d.label} ${(scope[d.key] as unknown[] | undefined)?.length ?? 0} 条`).join(" · ")
                  : `采购项目 ${scope.projects.length} 条 · 供应商 ${scope.suppliers.length} 条`}
              </div>
            </div>
          </div>
        )
      )}
      {/* 对接信息步骤首次进入后保持挂载：来回切步骤不丢刚生成、只显示一次的 AppSecret */}
      <div className={step === 2 ? "" : "hidden"}>
        {integrationMounted && <SasacIntegrationPanel profile={profile} refreshKey={refreshKey} onBusyChange={setIntegrationBusy} />}
      </div>
    </Modal>
  );
}
