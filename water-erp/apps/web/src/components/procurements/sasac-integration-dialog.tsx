"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Copy, KeyRound, Link2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/workbench";
import { CopyIconButton } from "@/components/copy-icon-button";
import { copyToClipboard } from "@/lib/copy-to-clipboard";
import {
  createSasacCredential, fetchSasacAccessLogs, fetchSasacAccessStats, fetchSasacConfig, fetchSasacCredential, fetchSasacLatest,
  type SasacAccessLog, type SasacAccessStats, type SasacLatest,
} from "@/lib/api/sasac";
import { buildIntegrationText, formatLastSuccess, formatPublishedAt } from "@/lib/sasac-publish";

/** 「监管平台对接」面板（spec §12，2026-12-01 用户裁定方案 A）：当前版本 / 最近提取 / 累计提取 →
 *  对接信息（接口地址、访问凭证、复制对接信息）→ 提取记录（成功逐条；被拒绝的访问合并一行可展开）。 */
export function SasacIntegrationDialog({ open, onClose, companyId }: { open: boolean; onClose: () => void; companyId?: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<SasacLatest | null>(null);
  const [stats, setStats] = useState<SasacAccessStats | null>(null);
  const [successLogs, setSuccessLogs] = useState<SasacAccessLog[]>([]);
  const [rejectedLogs, setRejectedLogs] = useState<SasacAccessLog[]>([]);
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [appKey, setAppKey] = useState<string | null>(null);
  const [credentialAt, setCredentialAt] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cfg, cred, st, ok, rejected, lat] = await Promise.all([
        fetchSasacConfig(),
        fetchSasacCredential(),
        fetchSasacAccessStats(),
        fetchSasacAccessLogs("success"),
        fetchSasacAccessLogs("rejected", 50),
        fetchSasacLatest(companyId).catch(() => null),
      ]);
      setBaseUrl(cfg.baseUrl);
      setAppKey(cred?.appKey ?? null);
      setCredentialAt(cred?.createdAt ?? null);
      setStats(st);
      setSuccessLogs(ok);
      setRejectedLogs(rejected);
      setLatest(lat);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [companyId]);
  useEffect(() => { if (open) void load(); }, [open, load]);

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

  // 凭证生成中禁止关闭：AppSecret 明文只在生成响应里出现一次（ESC / 遮罩 / 关闭钮 / 关闭均锁住）
  const close = () => { if (!busy) onClose(); };
  const rejectedTotal = stats?.rejectedCount ?? rejectedLogs.length;

  return (
    <Modal
      open={open}
      onClose={close}
      closeOnEsc={!busy}
      closeOnBackdrop={!busy}
      size="lg"
      icon={<Link2 size={14} />}
      title={<span className="text-base font-semibold tracking-[-0.03em] text-[var(--foreground)]">监管平台对接</span>}
      footer={<button type="button" onClick={close} disabled={busy} className="neu-btn-primary">关闭</button>}
    >
      {loading ? (
        <div className="flex min-h-[200px] items-center justify-center gap-3 text-sm text-[color:var(--muted-foreground)]">
          <Loader2 size={18} className="animate-spin" /> 正在加载
        </div>
      ) : error ? (
        <div className="rounded-[16px] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-5 py-4 text-sm text-[var(--danger)]">{error}</div>
      ) : (
        <>
          <Stat label="当前版本" value={latest ? `v${latest.version} · ${formatPublishedAt(latest.publishedAt)}` : "尚未发布"} />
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
      )}
    </Modal>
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
