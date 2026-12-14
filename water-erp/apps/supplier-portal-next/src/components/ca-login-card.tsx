/* =================================================================
   ca-login-card — CA 证书登录流程卡片（2026-10-14 胶囊入口化）
   入口形态：登录页 lp-foot 胶囊「CA 证书登录」（页面侧）；
   本组件只在面板展开时挂载——autoStart 即刻探测，onClose 收起。
   流程：探测→枚举→选证→挑战→PIN→签名→登录→remember session
   视觉：.neu-card 玻璃卡 + .neu-btn-soft 三态 + .neu-input 内凹输入
         + --danger-soft 色调警示（无边框/无 bg-* 反模式/无 emoji）
   ================================================================= */
'use client';
import { useState, useCallback, useEffect, useRef } from 'react';
import { Usb, ShieldCheck, X, ChevronRight, LoaderCircle } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';
import * as scca from '@/utils/scca-ukey';
import { NO_CERT_MESSAGE, ukeyErrorMessage } from '@/utils/ukey-error-message';

/** 接口没给出中文说明时的那句话（非 JSON 响应、网关错误页）——不把「HTTP 500」摆给使用者 */
function serverMessage(body: unknown, fallback: string): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error ? error : fallback;
}
import type { SccaDualCert } from '@water-erp/ukey';

type Step = 'idle' | 'probing' | 'select-cert' | 'challenge' | 'awaiting-pin' | 'verifying' | 'success' | 'failed';

export function CaLoginCard({ redirect, autoStart, onClose }: { redirect?: string; autoStart?: boolean; onClose?: () => void }) {
  const { login: _pw } = useAuth();
  const [step, setStep] = useState<Step>('idle');
  const [certs, setCerts] = useState<SccaDualCert[]>([]);
  const [selected, setSelected] = useState<SccaDualCert | null>(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [challengeData, setChallengeData] = useState<{ challengeId: string; toSign: string } | null>(null);
  const actionIdRef = useRef(0);

  const startCaLogin = useCallback(async () => {
    const actionId = ++actionIdRef.current;
    setError('');
    setStep('probing');
    try {
      const online = await scca.probeScca();
      if (actionId !== actionIdRef.current) return;
      if (!online) { setStep('failed'); setError('未检测到 U盾——请插入四川CA办理的 U 盾，并打开证书助手后重试'); return; }
      const list = await scca.listSccaCerts();
      if (actionId !== actionIdRef.current) return;
      if (!list.length) { setStep('failed'); setError(NO_CERT_MESSAGE); return; }
      setCerts(list);
      setStep('select-cert');
    } catch (e: any) {
      if (actionId !== actionIdRef.current) return;
      setStep('failed'); setError(ukeyErrorMessage(e, '检测 U 盾失败，请稍后重试'));
    }
  }, []);

  // 胶囊入口模式：挂载即开跑探测（面板展开 = 用户已点「CA 证书登录」胶囊）
  useEffect(() => {
    if (autoStart) startCaLogin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectCert = useCallback(async (cert: SccaDualCert) => {
    const actionId = ++actionIdRef.current;
    setSelected(cert);
    setError('');
    setStep('challenge');
    try {
      const res = await fetch('/api/auth/ca/challenge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'scca', signCertPem: cert.sign.pem }),
      });
      if (actionId !== actionIdRef.current) return;
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(serverMessage(body, '登录服务暂时不可用，请稍后重试'));
      }
      const data = await res.json();
      setChallengeData({ challengeId: data.challengeId, toSign: data.toSign });
      setStep('awaiting-pin');
    } catch (e: any) {
      if (actionId !== actionIdRef.current) return;
      setStep('failed'); setError(ukeyErrorMessage(e, '连接登录服务失败，请检查网络后重试'));
    }
  }, []);

  const submitPin = useCallback(async () => {
    if (!selected || !challengeData || !pin) return;
    const actionId = ++actionIdRef.current;
    setStep('verifying');
    setError('');
    try {
      await scca.loginScca(selected.container, pin);
      const signP7 = await scca.signSccaP7(selected.container, challengeData.toSign);
      setPin('');
      const res = await fetch('/api/auth/ca/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challengeId: challengeData.challengeId, signP7 }),
      });
      if (actionId !== actionIdRef.current) return;
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(serverMessage(body, '登录服务暂时不可用，请稍后重试'));
      }
      const data = await res.json();
      setStep('success');
      const { rememberSupplierSession } = await import('@/lib/session-store');
      rememberSupplierSession(data.access_token);
      const target = redirect ?? '/dashboard';
      window.location.href = target;
    } catch (e: any) {
      if (actionId !== actionIdRef.current) return;
      setPin('');
      setStep('failed'); setError(ukeyErrorMessage(e, '登录没有成功，请稍后重试'));
    }
  }, [selected, challengeData, pin, redirect]);

  const cancel = useCallback(() => {
    actionIdRef.current++;
    setPin('');
    setStep('idle');
    setError('');
    onClose?.();
  }, [onClose]);

  const certName = (c: SccaDualCert) => {
    // DN 内 CN= 企业名提取（展示用；归属以后端校验为准）
    const m = /CN=([^,]+)/.exec(c.displayName);
    return m ? m[1] : c.displayName;
  };

  return (
    <div className="neu-card p-5" data-testid="ca-login-card">
      {/* 卡头：图标 + 标题 */}
      <div className="mb-3 flex items-center gap-2.5">
        <span className="flex h-7 w-7 items-center justify-center rounded-[9px] bg-[var(--brand-soft)] text-[var(--brand)]">
          <Usb size={14} strokeWidth={1.9} />
        </span>
        <div>
          <div className="text-sm font-semibold text-[var(--ink)]">CA 证书登录</div>
          <div className="text-[11px] text-[var(--fg-2)]">使用四川CA办理的 U 盾登录</div>
        </div>
      </div>

      {step === 'idle' && (
        <button onClick={startCaLogin}
          className="neu-btn-soft w-full justify-center gap-2">
          <Usb size={15} strokeWidth={1.9} />
          插入 U盾，使用 CA 证书登录
        </button>
      )}

      {step === 'probing' && (
        <div className="flex items-center gap-2.5 py-2 text-sm text-[var(--fg-2)]">
          <LoaderCircle size={15} className="animate-spin" strokeWidth={1.9} />
          正在检测 U盾…
        </div>
      )}

      {step === 'select-cert' && (
        <div>
          <div className="mb-2 text-sm text-[var(--fg-2)]">选择证书：</div>
          <div className="flex flex-col gap-2">
            {certs.map(c => (
              <button key={c.container} onClick={() => selectCert(c)}
                className="group flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm text-[var(--fg)]
                  transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]
                  [box-shadow:inset_0_1px_0_oklch(1_0_0/0.7),2px_2px_4px_oklch(0.55_0.03_258/0.1),-1px_-1px_3px_oklch(1_0_0/0.85)]
                  hover:-translate-y-px hover:[box-shadow:inset_0_1px_0_oklch(1_0_0/0.8),3px_3px_6px_oklch(0.55_0.03_258/0.14),-2px_-2px_5px_oklch(1_0_0/0.9)]
                  active:translate-y-0 active:[box-shadow:inset_2px_2px_5px_oklch(0.55_0.03_258/0.15),inset_-2px_-2px_5px_oklch(1_0_0/0.5)]
                  motion-reduce:transition-none">
                <span className="truncate font-medium">{certName(c)}</span>
                <span className="flex items-center text-xs text-[var(--fg-3)]">
                  <ChevronRight size={14} className="transition-transform group-hover:translate-x-0.5" />
                </span>
              </button>
            ))}
          </div>
          <button onClick={cancel} className="mt-3 text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]">取消</button>
        </div>
      )}

      {step === 'challenge' && (
        <div className="flex items-center gap-2.5 py-2 text-sm text-[var(--fg-2)]">
          <LoaderCircle size={15} className="animate-spin" strokeWidth={1.9} />
          正在准备登录验证…
        </div>
      )}

      {step === 'awaiting-pin' && (
        <div>
          <div className="mb-2 text-sm text-[var(--fg-2)]">请输入 U盾 PIN：</div>
          <input
            type="password"
            value={pin}
            onChange={e => setPin(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submitPin(); }}
            className="neu-input mb-3 font-mono"
            placeholder="PIN 码"
            autoComplete="one-time-code"
            autoFocus
          />
          <div className="neu-btn-group w-full">
            <button onClick={submitPin} disabled={!pin}
              className="neu-btn-primary flex-1 justify-center gap-2 disabled:opacity-50">
              <ShieldCheck size={15} strokeWidth={1.9} />
              签名并登录
            </button>
            <button onClick={cancel} className="neu-btn-soft justify-center">取消</button>
          </div>
        </div>
      )}

      {step === 'verifying' && (
        <div className="flex items-center gap-2.5 py-2 text-sm text-[var(--fg-2)]">
          <LoaderCircle size={15} className="animate-spin" strokeWidth={1.9} />
          正在验证签名…
        </div>
      )}

      {step === 'success' && (
        <div className="flex items-center gap-2 py-2 text-sm font-medium text-[var(--success-text)]">
          <ShieldCheck size={15} strokeWidth={1.9} />
          登录成功，正在跳转…
        </div>
      )}

      {step === 'failed' && (
        <div>
          <div className="mb-3 flex items-start gap-2 rounded-[10px] bg-[var(--danger-soft)] px-3 py-2.5 text-sm text-[var(--danger)]">
            <X size={15} className="mt-0.5 shrink-0" strokeWidth={1.9} />
            <span>{error}</span>
          </div>
          <div className="flex items-center gap-3">
            <button onClick={startCaLogin} className="neu-btn-xs justify-center">重试</button>
            <button onClick={cancel} className="text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]">返回</button>
          </div>
        </div>
      )}
    </div>
  );
}
