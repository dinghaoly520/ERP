"use client";

/**
 * 证书与U盾 — 四川CA（SCCA）专属（2026-10-14 全面适配）
 *  - 本机连接：SccaUKeyAdapter.probe（wss://localhost:36171），2s 轮询
 *  - 证书投影：GET /api/ca/capabilities（provider/credentialScheme/revision/activeBinding 双证）
 *  - 绑定链：CaBindingWizard（reauth→盾枚举→bind-challenge→PIN 签→bind）
 *  - 自检：SCCA 本机链（枚举→签名→密钥封装往返）
 *  mock 轨（VendorUKeyAdapter :17999 / supplier_ukey_bound 缓存 / legacy PoP 绑定）已全删。
 */
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  CalendarClock,
  KeyRound,
  ShieldCheck,
  TriangleAlert,
  Usb,
  LoaderCircle,
  FileLock,
} from "lucide-react";
import { supplierApi } from "@/lib/api/supplier";
import { getActiveCaBinding } from "@/lib/ca-binding";
import { ApiError } from "@/lib/api";
import { bindingStatusCard, certValidityText, connectionSub } from "@/lib/ukey-status-copy";
import { serverNowMs, syncServerClock } from "@water-erp/shared";
import { EmptyState, LoadingBlock } from "@/components/ui";
import { CaBindingWizard } from '@/components/ca-binding-wizard';
import { CaSelftestDialog } from "@/components/profile/ca-selftest-dialog";
import { SpPageHero } from "@/components/sp-page-hero";
import { probeScca } from "@/utils/scca-ukey";
import "@/styles/pages/ukey.css";
import "@/styles/pages/shared.css";

/** 能力投影（后端 GET /api/ca/capabilities 契约） */
interface CaCapabilities {
  provider: string;
  credentialScheme: string;
  activeBinding: {
    id: string;
    kind: string;
    signingCert: { serialHex: string; subject: string; notAfter: string } | null;
    encryptionCert: { serialHex: string; subject: string; notAfter: string } | null;
  } | null;
  allowedActions: string[];
}

/** 证书卡内的主体名提取（DN 的 CN） */
function certCn(subject: string | undefined): string {
  if (!subject) return "—";
  const m = /CN=([^,]+)/.exec(subject);
  return m ? m[1] : subject;
}

/** 证书卡（签名/加密通用）——nowMs 是页面那份服务器时间 */
function CertCard({ icon: Icon, title, serialHex, subject, notAfter, nowMs }: {
  icon: typeof ShieldCheck; title: string; serialHex: string | null; subject: string | null; notAfter: string | null; nowMs: number;
}) {
  const v = certValidityText(notAfter, nowMs);
  return (
    <div className="neu-card flex flex-col gap-3 p-5">
      <div className="flex items-center gap-2.5">
        <span className="flex h-7 w-7 items-center justify-center rounded-[9px] bg-[var(--brand-soft)] text-[var(--brand)]">
          <Icon size={14} strokeWidth={1.9} />
        </span>
        <div>
          <div className="text-sm font-semibold text-[var(--ink)]">{title}</div>
          <div className="text-[11px] text-[var(--fg-2)]">{certCn(subject ?? undefined)}</div>
        </div>
      </div>
      <div className="ca-carved-box flex flex-col gap-1.5 rounded-[10px] bg-[var(--success-soft)] px-3 py-2.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--fg-2)]">证书序列号</span>
        <span className="font-mono text-xs text-[var(--fg)] break-all">{serialHex ?? "未绑定"}</span>
      </div>
      <div className={`flex items-center gap-1.5 text-xs ${v.expired ? "text-[var(--danger)]" : "text-[var(--fg-2)]"}`}>
        <CalendarClock size={13} strokeWidth={1.9} className="shrink-0" />
        {v.text}
      </div>
    </div>
  );
}

export default function UkeyManagePage() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [caps, setCaps] = useState<CaCapabilities | null>(null);

  // ── 本机连接（SCCA 中间件 wss://localhost:36171，2s 轮询）──
  const [sccaOnline, setSccaOnline] = useState<boolean | null>(null);
  const pollRef = useRef(0);

  async function refreshCaps() {
    try {
      setCaps(await supplierApi.caCapabilities());
    } catch { /* 查询失败保持旧值 */ }
  }

  useEffect(() => {
    (async () => {
      try {
        await refreshCaps();
      } catch { setError(true); }
      finally { setLoading(false); }
    })();
  }, []);

  useEffect(() => {
    let alive = true;
    let bad = 0;
    const tick = async () => {
      const online = await probeScca().catch(() => false);
      if (!alive) return;
      if (!online) { bad++; } else { bad = 0; }
      setSccaOnline(bad < 3 ? online : false); // 3 次连续离线才翻转——防瞬断闪跳
    };
    tick();
    const timer = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  // 看证书过没过期用服务器时间（本机系统时间不对也说得对）；挂载时同步一次，之后每分钟刷新
  const [nowMs, setNowMs] = useState(() => serverNowMs());
  useEffect(() => {
    void syncServerClock().then(() => setNowMs(serverNowMs()));
    const timer = window.setInterval(() => setNowMs(serverNowMs()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // 绑没绑定以共用判据为准（与提交页、绑定向导、补传卡同一处）；证书卡的文字照接口原样显示
  const isBound = !!getActiveCaBinding(caps);
  const binding = caps?.activeBinding;
  // 顶部那排卡的副行说什么、标什么色由文案模块判——证书过期时不再是绿色的「已绑定」
  const bindingCard = bindingStatusCard(caps, nowMs);

  if (loading) return <LoadingBlock />;
  if (error) return <EmptyState icon={TriangleAlert} title="加载失败" desc="请刷新页面重试" />;

  return (
    <>
      <SpPageHero icon={KeyRound} title="证书与U盾" sub="四川CA 数字证书与 U盾管理" />

      {/* ═══ KPI 行：本机连接 / 绑定状态 / 签名证 / 加密证 ═══ */}
      <div className="ukey-kpi-row">
        <div className="kpi-card">
          <span className="kpi-card__label">本机连接</span>
          <span className="kpi-card__value" style={sccaOnline ? { "--kpi-tone": "var(--success-text)" } as React.CSSProperties : undefined}>
            {sccaOnline === null ? "检测中" : sccaOnline ? "证书助手在线" : "未连接"}
          </span>
          <span className="kpi-card__sub">{connectionSub(sccaOnline)}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-card__label">绑定状态</span>
          <span className="kpi-card__value" style={bindingCard.tone ? { "--kpi-tone": `var(--${bindingCard.tone}-text)` } as React.CSSProperties : undefined}>
            {isBound ? "已绑定" : "未绑定"}
          </span>
          <span className="kpi-card__sub">{bindingCard.sub}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-card__label">签名证书</span>
          <span className="kpi-card__value text-sm font-bold tracking-tight">
            {binding?.signingCert ? binding.signingCert.serialHex.slice(0, 10) + "…" : "—"}
          </span>
          <span className="kpi-card__sub">{certValidityText(binding?.signingCert?.notAfter, nowMs).text}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-card__label">加密证书</span>
          <span className="kpi-card__value text-sm font-bold tracking-tight">
            {binding?.encryptionCert ? binding.encryptionCert.serialHex.slice(0, 10) + "…" : "—"}
          </span>
          <span className="kpi-card__sub">{certValidityText(binding?.encryptionCert?.notAfter, nowMs).text}</span>
        </div>
      </div>

      {/* ═══ 绑定向导（未绑定→绑定；已绑定→详情+换绑）═══ */}
      <div className="mb-6 mt-4">
        <CaBindingWizard onBound={() => { refreshCaps(); }} nowMs={nowMs} />
      </div>

      {/* ═══ 双证书卡 ═══ */}
      <div className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <CertCard
          icon={ShieldCheck} title="签名证书"
          serialHex={binding?.signingCert?.serialHex ?? null}
          subject={binding?.signingCert?.subject ?? null}
          notAfter={binding?.signingCert?.notAfter ?? null}
          nowMs={nowMs}
        />
        <CertCard
          icon={FileLock} title="加密证书"
          serialHex={binding?.encryptionCert?.serialHex ?? null}
          subject={binding?.encryptionCert?.subject ?? null}
          notAfter={binding?.encryptionCert?.notAfter ?? null}
          nowMs={nowMs}
        />
      </div>

      {/* ═══ SCCA 自检 ═══ */}
      <div className="mb-6">
        <CaSelftestDialog
          onRefresh={refreshCaps}
          trigger={
            <button className="neu-btn-soft gap-2">
              <Usb size={15} strokeWidth={1.9} />
              连接与加解密自检
            </button>
          }
        />
      </div>

      {/* ═══ 未绑定提示 ═══ */}
      {!isBound && (
        <div className="flex items-start gap-2 rounded-[10px] bg-[var(--warning-soft)] px-3 py-2.5 text-sm text-[var(--warning-text)]">
          <TriangleAlert size={15} className="mt-0.5 shrink-0" strokeWidth={1.9} />
          <span>尚未绑定 CA 证书——完成上方绑定后，即可使用 CA 证书登录供应商门户并参与双信封投标。</span>
        </div>
      )}
    </>
  );
}
