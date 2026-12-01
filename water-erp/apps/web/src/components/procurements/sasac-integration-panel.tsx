"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpenText, ChevronDown, ChevronRight, Copy, Download, KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { CopyIconButton } from "@/components/copy-icon-button";
import { SasacInterfaceDocModal } from "@/components/procurements/sasac-interface-doc-modal";
import { copyToClipboard } from "@/lib/copy-to-clipboard";
import {
  createSasacCredential, fetchSasacAccessLogs, fetchSasacAccessStats, fetchSasacConfig, fetchSasacCredential, fetchSasacInterfaceDoc, fetchSasacLatest,
  fetchSasacVersionHistory, fetchShuiliSettings, saveShuiliSettings,
  type SasacAccessLog, type SasacAccessStats, type SasacLatest, type SasacShuiliSettings, type SasacVersionRecord,
} from "@/lib/api/sasac";
import { SASAC_TRIGGER_LABEL, buildIntegrationText, formatLastSuccess, formatPublishedAt, type SasacProfile } from "@/lib/sasac-publish";

/** 「对接信息」页签内容（spec §12，2026-12-01 用户裁定：与发送合并为一个弹窗）：当前版本 / 最近提取 / 累计提取 →
 *  对接信息（接口地址、访问凭证、复制对接信息）→ 提取记录（成功逐条；被拒绝的访问合并一行可展开）。
 *  挂载时加载一次；凭证生成中通过 onBusyChange 通知外层锁住弹窗关闭。 */
export function SasacIntegrationPanel({ companyId, profile = "SASAC", refreshKey = 0, onBusyChange }: { companyId?: string; profile?: SasacProfile; refreshKey?: number; onBusyChange: (busy: boolean) => void }) {
  const shuili = profile === "SHUILI";
  const [settings, setSettings] = useState<SasacShuiliSettings | null>(null);
  const [draft, setDraft] = useState<{ groupName: string; groupCode: string; yesNoMode: "YN" | "CN" } | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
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
  const [doc, setDoc] = useState<{ filename: string; markdown: string } | null>(null);
  const [docOpen, setDocOpen] = useState(false);
  const [docBusy, setDocBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cfg, cred, st, ok, rejected, lat, hist, sh] = await Promise.all([
        fetchSasacConfig(),
        fetchSasacCredential(profile),
        fetchSasacAccessStats(profile),
        fetchSasacAccessLogs("success", 20, profile),
        fetchSasacAccessLogs("rejected", 50, profile),
        fetchSasacLatest(companyId, profile).catch(() => null),
        fetchSasacVersionHistory(10, profile),
        ...(profile === "SHUILI" ? [fetchShuiliSettings()] : [Promise.resolve(null)]),
      ]);
      setBaseUrl(shuili ? cfg.shuiliBaseUrl : cfg.baseUrl);
      setAppKey(cred?.appKey ?? null);
      setCredentialAt(cred?.createdAt ?? null);
      setStats(st);
      setSuccessLogs(ok);
      setRejectedLogs(rejected);
      setLatest(lat);
      setHistory(hist);
      if (sh) {
        setSettings(sh);
        setDraft({ groupName: sh.groupName, groupCode: sh.groupCode, yesNoMode: sh.yesNoMode });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [companyId, profile, shuili]);
  useEffect(() => { void load(); }, [load]);
  // 发布成功 / 弹窗重新打开后重拉版本与提取统计（外层 refreshKey 变化）；首拉由上面的挂载 effect 负责，跳过首次
  const firstRefresh = useRef(true);
  useEffect(() => {
    if (firstRefresh.current) {
      firstRefresh.current = false;
      return;
    }
    void load();
  }, [refreshKey, load]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

  const generateCredential = async () => {
    setBusy(true);
    try {
      const r = await createSasacCredential(profile);
      setAppKey(r.appKey);
      setSecret(r.appSecret);
      const cred = await fetchSasacCredential(profile).catch(() => null);
      setCredentialAt(cred?.createdAt ?? null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "生成失败");
    } finally {
      setBusy(false);
    }
  };

  const copyIntegration = async () => {
    if (!appKey) return;
    const ok = await copyToClipboard(buildIntegrationText({ baseUrl, appKey, appSecret: secret, profile }));
    if (ok) toast.success("对接信息已复制");
    else toast.error("复制失败，请手动选择复制");
  };

  /** 接口文档：首次点击拉取原文，之后复用；阅读=弹窗渲染，下载=按服务端文件名另存 */
  const ensureDoc = async () => {
    if (doc) return doc;
    const d = await fetchSasacInterfaceDoc();
    setDoc(d);
    return d;
  };
  const openDoc = async () => {
    setDocBusy(true);
    try {
      await ensureDoc();
      setDocOpen(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "文档加载失败");
    } finally {
      setDocBusy(false);
    }
  };
  const downloadDoc = async () => {
    setDocBusy(true);
    try {
      const d = await ensureDoc();
      const url = URL.createObjectURL(new Blob([d.markdown], { type: "text/markdown;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = d.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "下载失败");
    } finally {
      setDocBusy(false);
    }
  };

  const saveSettings = async () => {
    if (!draft) return;
    setSavingSettings(true);
    try {
      const saved = await saveShuiliSettings(draft);
      setSettings(saved);
      toast.success("设置已保存");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存失败");
    } finally {
      setSavingSettings(false);
    }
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
        <button type="button" onClick={() => void openDoc()} disabled={docBusy} className="neu-btn-soft !h-8 gap-1.5 text-xs">
          {docBusy ? <Loader2 size={13} className="animate-spin" /> : <BookOpenText size={13} />}
          阅读接口文档
        </button>
        <button type="button" onClick={() => void downloadDoc()} disabled={docBusy} className="neu-btn-soft !h-8 gap-1.5 text-xs">
          <Download size={13} />
          下载接口文档
        </button>
        {appKey && credentialAt && <span className="text-[11px] text-[color:var(--muted-foreground)]">生成于 {formatPublishedAt(credentialAt)}</span>}
      </div>

      {shuili && draft && (
        <>
          <div className="wb-section-rule my-3" />
          <SectionTitle>水利厅设置</SectionTitle>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[color:var(--muted-foreground)]">所属集团名称</span>
              <input className="neu-input !h-8 text-xs" value={draft.groupName} onChange={(e) => setDraft({ ...draft, groupName: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[color:var(--muted-foreground)]">所属集团编码</span>
              <input className="neu-input !h-8 font-mono text-xs" value={draft.groupCode} onChange={(e) => setDraft({ ...draft, groupCode: e.target.value })} />
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-[color:var(--muted-foreground)]">是否类字段格式</span>
              <div className="neu-segment" role="group" aria-label="是否类字段格式" data-count="2" data-index={draft.yesNoMode === "CN" ? "1" : "0"}>
                <span className="neu-segment-thumb" aria-hidden="true" />
                {(["YN", "CN"] as const).map((m) => (
                  <button key={m} type="button" className="neu-segment-btn" aria-pressed={draft.yesNoMode === m} onClick={() => setDraft({ ...draft, yesNoMode: m })}>
                    {m === "YN" ? "Y / N" : "是 / 否"}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="mt-3 flex justify-end">
            <button type="button" onClick={() => void saveSettings()} disabled={savingSettings || !draft} className="neu-btn-soft !h-8 text-xs">
              {savingSettings ? <Loader2 size={13} className="animate-spin" /> : null}
              保存设置
            </button>
          </div>
        </>
      )}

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
              <th className="whitespace-nowrap" style={{ width: 90 }}>内容</th>
              <th className="whitespace-nowrap" style={{ width: 80 }}>版本</th>
              <th className="whitespace-nowrap" style={{ width: 90 }}>行数</th>
            </tr>
          </thead>
          <tbody>
            {successLogs.map((l, i) => (
              <tr key={`${l.at}-${i}`}>
                <td className="whitespace-nowrap tabular-nums">{formatPublishedAt(l.at)}</td>
                <td className="whitespace-nowrap text-[var(--success)]">成功</td>
                <td className="whitespace-nowrap">{l.path.endsWith("/versions") ? "版本列表" : "提取数据"}</td>
                <td className="whitespace-nowrap tabular-nums">{l.version !== null ? `v${l.version}` : "—"}</td>
                <td className="whitespace-nowrap tabular-nums">{l.rowCount ?? "—"}</td>
              </tr>
            ))}
            {successLogs.length === 0 && (
              <tr><td colSpan={5} className="py-6 text-center text-sm text-[color:var(--muted-foreground)]">尚无成功提取</td></tr>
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

      {doc && (
        <SasacInterfaceDocModal open={docOpen} onClose={() => setDocOpen(false)} markdown={doc.markdown} onDownload={() => void downloadDoc()} />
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
