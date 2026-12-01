"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Copy, KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { CopyIconButton } from "@/components/copy-icon-button";
import { copyToClipboard } from "@/lib/copy-to-clipboard";
import {
  createSasacCredential, fetchSasacAccessLogs, fetchSasacAccessStats, fetchSasacConfig, fetchSasacCredential, fetchSasacLatest,
  fetchSasacVersionHistory,
  type SasacAccessLog, type SasacAccessStats, type SasacLatest, type SasacVersionRecord,
} from "@/lib/api/sasac";
import { SASAC_TRIGGER_LABEL, buildIntegrationText, formatLastSuccess, formatPublishedAt } from "@/lib/sasac-publish";

/** 「对接信息」页签内容（spec §12，2026-12-01 用户裁定：与发送合并为一个弹窗）：当前版本 / 最近提取 / 累计提取 →
 *  对接信息（接口地址、访问凭证、复制对接信息）→ 提取记录（成功逐条；被拒绝的访问合并一行可展开）。
 *  挂载时加载一次；凭证生成中通过 onBusyChange 通知外层锁住弹窗关闭。 */
export function SasacIntegrationPanel({ companyId, onBusyChange }: { companyId?: string; onBusyChange: (busy: boolean) => void }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<SasacLatest | null>(null);
  const [stats, setStats] = useState<SasacAccessStats | null>(null);
  const [successLogs, setSuccessLogs] = useState<SasacAccessLog[]>([]);
  const [rejectedLogs, setRejectedLogs] = useState<SasacAccessLog[]>([]);
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const [history, setHistory] = useState<SasacVersionRecord[]>([]);
  const [baseUrl, setBaseUrl] = useState("");
  const [appKey, setAppKey] = useState<string | null>(null);
  const [credentialAt, setCredentialAt] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cfg, cred, st, ok, rejected, lat, hist] = await Promise.all([
        fetchSasacConfig(),
        fetchSasacCredential(),
        fetchSasacAccessStats(),
        fetchSasacAccessLogs("success"),
        fetchSasacAccessLogs("rejected", 50),
        fetchSasacLatest(companyId).catch(() => null),
        fetchSasacVersionHistory(10),
      ]);
      setBaseUrl(cfg.baseUrl);
      setAppKey(cred?.appKey ?? null);
      setCredentialAt(cred?.createdAt ?? null);
      setStats(st);
      setSuccessLogs(ok);
      setRejectedLogs(rejected);
      setLatest(lat);
      setHistory(hist);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [companyId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

  const generateCredential = async () => {
    setBusy(true);
    try {
      const r = await createSasacCredential();
      setAppKey(r.appKey);
      setSecret(r.appSecret);
      const cred = await fetchSasacCredential().catch(() => null);
      setCredentialAt(cred?.createdAt ?? null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "生成失败");
    } finally {
      setBusy(false);
    }
  };

  const copyIntegration = async () => {
    if (!appKey) return;
    const ok = await copyToClipboard(buildIntegrationText({ baseUrl, appKey, appSecret: secret }));
    if (ok) toast.success("对接信息已复制");
    else toast.error("复制失败，请手动选择复制");
  };

  const rejectedTotal = stats?.rejectedCount ?? rejectedLogs.length;

  if (loading) {
    return (
      <div className="flex min-h-[200px] items-center justify-center gap-3 text-sm text-[color:var(--muted-foreground)]">
        <Loader2 size={18} className="animate-spin" /> 正在加载
      </div>
    );
  }
  if (error) {
    return <div className="rounded-[16px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-5 py-4 text-sm text-[var(--danger)]">{error}</div>;
  }
  return (
    <>
      <Stat label="当前版本" value={latest ? `v${latest.version} · ${formatPublishedAt(latest.publishedAt)} · ${SASAC_TRIGGER_LABEL[latest.trigger] ?? ""}` : "尚未发布"} />
      <Stat label="最近提取" value={stats?.lastSuccess ? formatLastSuccess(stats.lastSuccess) : "尚无"} />
      <Stat
        label="累计提取"
        value={stats ? `成功 ${stats.successCount} 次 · 被拒绝 ${stats.rejectedCount} 次${stats.missedCount > 0 ? ` · 未取到 ${stats.missedCount} 次` : ""}` : ""}
      />

      <div className="wb-section-rule my-3" />
      <SectionTitle>对接信息</SectionTitle>
      <KV label="接口地址" value={baseUrl} />
      {appKey && <KV label="AppKey" value={appKey} />}
      {secret !== null && <KV label="AppSecret" value={secret} />}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void generateCredential()} disabled={busy} className="neu-btn-soft !h-8 gap-1.5 text-xs">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}
          {appKey ? "重置凭证" : "生成访问凭证"}
        </button>
        {appKey && (
          <button type="button" onClick={() => void copyIntegration()} disabled={busy} className="neu-btn-soft !h-8 gap-1.5 text-xs">
            <Copy size={13} />
            复制对接信息
          </button>
        )}
        {appKey && credentialAt && <span className="text-[11px] text-[color:var(--muted-foreground)]">生成于 {formatPublishedAt(credentialAt)}</span>}
      </div>

      <div className="wb-section-rule my-3" />
      <SectionTitle>发布记录</SectionTitle>
      <div className="neu-table-card mt-2">
        <table className="neu-table w-full">
          <thead>
            <tr>
              <th className="whitespace-nowrap" style={{ width: 70 }}>版本</th>
              <th className="whitespace-nowrap" style={{ width: 150 }}>时间</th>
              <th className="whitespace-nowrap" style={{ width: 120 }}>方式</th>
              <th>发布人</th>
              <th className="whitespace-nowrap" style={{ width: 90 }}>未完备</th>
            </tr>
          </thead>
          <tbody>
            {history.map((h) => (
              <tr key={h.version}>
                <td className="whitespace-nowrap tabular-nums">v{h.version}</td>
                <td className="whitespace-nowrap tabular-nums">{formatPublishedAt(h.publishedAt)}</td>
                <td className="whitespace-nowrap">{SASAC_TRIGGER_LABEL[h.trigger] ?? h.trigger}</td>
                <td className="whitespace-nowrap">{h.publishedByName ?? "—"}</td>
                <td className="whitespace-nowrap tabular-nums">{h.incompleteCount}</td>
              </tr>
            ))}
            {history.length === 0 && (
              <tr><td colSpan={5} className="py-6 text-center text-sm text-[color:var(--muted-foreground)]">尚无发布</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="wb-section-rule my-3" />
      <SectionTitle>提取记录</SectionTitle>
      <div className="neu-table-card mt-2">
        <table className="neu-table w-full">
          <thead>
            <tr>
              <th className="whitespace-nowrap" style={{ width: 150 }}>时间</th>
              <th className="whitespace-nowrap" style={{ width: 90 }}>结果</th>
              <th className="whitespace-nowrap" style={{ width: 80 }}>版本</th>
              <th className="whitespace-nowrap" style={{ width: 90 }}>行数</th>
            </tr>
          </thead>
          <tbody>
            {successLogs.map((l, i) => (
              <tr key={`${l.at}-${i}`}>
                <td className="whitespace-nowrap tabular-nums">{formatPublishedAt(l.at)}</td>
                <td className="whitespace-nowrap text-[var(--success)]">成功</td>
                <td className="whitespace-nowrap tabular-nums">{l.version !== null ? `v${l.version}` : "—"}</td>
                <td className="whitespace-nowrap tabular-nums">{l.rowCount ?? "—"}</td>
              </tr>
            ))}
            {successLogs.length === 0 && (
              <tr><td colSpan={4} className="py-6 text-center text-sm text-[color:var(--muted-foreground)]">尚无成功提取</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {rejectedLogs.length > 0 && (
        <div className="mt-2">
          <button type="button" onClick={() => setRejectedOpen((o) => !o)} className="neu-btn-soft !h-8 gap-1.5 text-xs">
            {rejectedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            被拒绝的访问 {rejectedTotal} 次
          </button>
          {rejectedOpen && (
            <div className="neu-table-card mt-2">
              <div className="max-h-[260px] overflow-y-auto">
                <table className="neu-table w-full">
                  <thead>
                    <tr>
                      <th className="whitespace-nowrap" style={{ width: 150 }}>时间</th>
                      <th className="whitespace-nowrap" style={{ width: 130 }}>来源 IP</th>
                      <th>路径</th>
                      <th className="whitespace-nowrap" style={{ width: 80 }}>结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rejectedLogs.map((l, i) => (
                      <tr key={`${l.at}-${l.path}-${i}`}>
                        <td className="whitespace-nowrap tabular-nums">{formatPublishedAt(l.at)}</td>
                        <td className="whitespace-nowrap tabular-nums">{l.ip ?? "—"}</td>
                        <td className="break-all font-mono text-[11px]">{l.path}</td>
                        <td className="whitespace-nowrap text-[var(--danger)]">{l.statusCode}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** 概览行：标签 + 值 */
function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-4 py-1">
      <span className="w-[72px] shrink-0 text-[11px] text-[color:var(--muted-foreground)]">{label}</span>
      <span className="text-sm font-medium text-[var(--foreground)]">{value}</span>
    </div>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">{children}</div>;
}

/** 键值行：标签 + 只读输入（点击全选）+ 复制图标 */
function KV({ label, value }: { label: string; value: string }) {
  return (
    <div className="mt-3 flex items-center gap-3">
      <span className="w-[72px] shrink-0 text-[11px] text-[color:var(--muted-foreground)]">{label}</span>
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
