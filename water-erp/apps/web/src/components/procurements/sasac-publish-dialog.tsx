"use client";

import { useCallback, useEffect, useState } from "react";
import { KeyRound, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/workbench";
import { CopyIconButton } from "@/components/copy-icon-button";
import {
  checkSasacPublish, publishSasac, fetchSasacConfig, fetchSasacCredential, createSasacCredential, fetchSasacAccessLogs,
  type SasacAccessLog, type SasacCheckResult, type SasacPublishScope,
} from "@/lib/api/sasac";
import { SASAC_TABLE_LABEL, formatReasonCounts, formatPublishedAt } from "@/lib/sasac-publish";

type Phase = "checking" | "confirm" | "publishing" | "published";

/** 「发送监管平台」发布窗（2026-11-30 spec §6）：检查 → 确认（按指标汇总提示需要完善的信息）→ 发布 → 已发布（版本 / 接口地址 / 凭证 / 提取记录） */
export function SasacPublishDialog({ open, onClose, scope, onPublished }: {
  open: boolean;
  onClose: () => void;
  scope: SasacPublishScope;
  onPublished: (r: { version: number; publishedAt: string; incompleteCount: number }) => void;
}) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [check, setCheck] = useState<SasacCheckResult | null>(null);
  const [published, setPublished] = useState<{ version: number; publishedAt: string } | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [appKey, setAppKey] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [logs, setLogs] = useState<SasacAccessLog[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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

  const loadPublished = useCallback(async () => {
    const [cfg, cred, rows] = await Promise.all([fetchSasacConfig(), fetchSasacCredential(), fetchSasacAccessLogs()]);
    setBaseUrl(cfg.baseUrl);
    setAppKey(cred?.appKey ?? null);
    setLogs(rows);
  }, []);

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
      return;
    }
    await loadPublished().catch(() => setError("接口信息加载失败"));
  };

  const generateCredential = async () => {
    setBusy(true);
    try {
      const r = await createSasacCredential();
      setAppKey(r.appKey);
      setSecret(r.appSecret);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "生成失败");
    } finally {
      setBusy(false);
    }
  };

  const incompleteCount = check?.incompleteCount ?? 0;
  const summary = check?.summary ?? [];
  // 凭证生成中禁止关闭：AppSecret 明文只在生成响应里出现一次，关掉弹窗就丢了（ESC / 遮罩 / 关闭钮 / 完成一并锁住）
  const close = () => { if (!busy) onClose(); };

  return (
    <Modal
      open={open}
      onClose={close}
      closeOnEsc={!busy}
      closeOnBackdrop={!busy}
      size="lg"
      icon={<Send size={14} />}
      title={<span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">发送监管平台</span>}
      footer={
        phase === "confirm" || phase === "publishing" ? (
          <>
            <button type="button" onClick={close} disabled={phase === "publishing"} className="neu-btn-soft">返回</button>
            <button type="button" onClick={() => void publish()} disabled={phase === "publishing" || !check} className="neu-btn-primary">
              {phase === "publishing" ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              {incompleteCount > 0 ? "确认发布" : "发布"}
            </button>
          </>
        ) : (
          <button type="button" onClick={close} disabled={busy} className="neu-btn-primary">完成</button>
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
        <>
          <div className="text-sm text-[var(--foreground)]">
            已发布 <span className="font-semibold text-[var(--accent)]">v{published?.version}</span> · {published ? formatPublishedAt(published.publishedAt) : ""}
          </div>
          {error && (
            <div className="mt-3 rounded-[16px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-5 py-4 text-sm text-[var(--danger)]">{error}</div>
          )}
          <KV label="接口地址" value={baseUrl} />
          {appKey && <KV label="AppKey" value={appKey} />}
          {secret !== null && <KV label="AppSecret" value={secret} />}
          <div className="mt-3">
            <button type="button" onClick={() => void generateCredential()} disabled={busy} className="neu-btn-soft !h-8 gap-1.5 text-xs">
              {busy ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}
              {appKey ? "重置凭证" : "生成凭证"}
            </button>
          </div>
          <div className="wb-section-rule my-3" />
          <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">提取记录</div>
          <div className="neu-table-card mt-2">
            <div className="overflow-x-auto">
              <table className="neu-table w-full min-w-[560px]">
                <thead>
                  <tr>
                    <th className="whitespace-nowrap" style={{ width: 150 }}>时间</th>
                    <th className="whitespace-nowrap" style={{ width: 130 }}>IP</th>
                    {/* 路径列不锁 nowrap：长路径按字符换行，把宽度让给右侧「结果」列——否则六列全 nowrap 时表格宽于 lg 弹窗，结果列被挤出视口 */}
                    <th>路径</th>
                    <th className="whitespace-nowrap" style={{ width: 70 }}>版本</th>
                    <th className="whitespace-nowrap" style={{ width: 70 }}>行数</th>
                    <th className="whitespace-nowrap" style={{ width: 70 }}>结果</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((l, i) => (
                    <tr key={`${l.at}-${i}`}>
                      <td className="whitespace-nowrap tabular-nums">{formatPublishedAt(l.at)}</td>
                      <td className="whitespace-nowrap tabular-nums">{l.ip ?? "—"}</td>
                      <td className="break-all font-mono text-[11px]">{l.path}</td>
                      <td className="whitespace-nowrap tabular-nums">{l.version ?? "—"}</td>
                      <td className="whitespace-nowrap tabular-nums">{l.rowCount ?? "—"}</td>
                      <td className={"whitespace-nowrap " + (l.statusCode === 200 ? "text-[var(--success)]" : "text-[var(--danger)]")}>{l.statusCode}</td>
                    </tr>
                  ))}
                  {logs.length === 0 && (
                    <tr><td colSpan={6} className="py-8 text-center text-sm text-[color:var(--muted-foreground)]">暂无记录</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}

/** 键值行：标签 + 只读输入（点击全选）+ 复制图标 */
function KV({ label, value }: { label: string; value: string }) {
  return (
    <div className="mt-3 flex items-center gap-3">
      <span className="w-[72px] shrink-0 text-[11px] text-[var(--muted-foreground)]">{label}</span>
      <input
        readOnly
        value={value}
        onFocus={(e) => e.currentTarget.select()}
        aria-label={label}
        className="neu-input !h-8 flex-1 font-mono text-xs"
      />
      <CopyIconButton value={value} label={label} />
    </div>
  );
}
