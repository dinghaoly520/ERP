/* =================================================================
   ca-binding-wizard — SCCA CA 双证绑定向导（cgzxui 化 2026-10-14）
   流程：近期密码验证(reauth) → 探测/枚举盾内双证 → bind-challenge →
         PIN 解锁 → 盾内签挑战 → bind 提交 → 刷新能力投影
   取消绑定（2026-12-16）：已绑定的面板上有「取消绑定」——只要登录密码验证，不用 U 盾签名；
         有在途业务时服务端拦下，照接口给的话显示原因
   换证书（2026-12-16 用户选定）：「更换证书（换绑）」不是一步换掉——先进取消绑定的确认一步，
         取消成功后再点「开始绑定」。所以这里的绑定流程只在没绑定的时候走，恒按「当前没有绑定」提交
   视觉：.neu-card + .neu-btn-soft/primary 三态 + .neu-input + 凸起选择行
   ================================================================= */
'use client';
import { useState, useCallback, useRef, useEffect } from 'react';
import { Usb, ShieldCheck, KeyRound, LoaderCircle, ChevronRight, X, RefreshCw, TriangleAlert, Unlink } from 'lucide-react';
import * as scca from '@/utils/scca-ukey';
import { NO_CERT_MESSAGE, reauthFailureText, ukeyErrorMessage } from '@/utils/ukey-error-message';
import type { SccaDualCert } from '@water-erp/ukey';
import { supplierApi } from '@/lib/api/supplier';
import { getActiveCaBinding } from '@/lib/ca-binding';
import { REPLACE_LEAD_IN, REPLACE_NEXT, UNBIND_CONSEQUENCE, unbindCaBinding } from '@/lib/ca-unbind';
import { boundPanel } from '@/lib/ukey-status-copy';
import { CaApplyGuide, CaRenewHint } from '@/components/ca-apply-hints';
import { applyHintFor } from '@/lib/ca-apply';
import { serverNowMs } from '@water-erp/shared';

type Step ='idle' | 'reauth' | 'probing' | 'select-cert' | 'challenge' | 'awaiting-pin' | 'submitting' | 'success' | 'failed'
  | 'unbind' | 'revoking' | 'unbound';

/** 这一次在做什么：绑定（没绑定时才走）；取消绑定——单纯解绑，或为了更换证书先解绑 */
type Intent = 'bind' | 'unbind' | 'replace';

export function CaBindingWizard({ onBound, nowMs }: {
  onBound?: () => void;
  /** 看证书过没过期用的时间（毫秒）；不传按服务器时钟 */
  nowMs?: number;
}) {
  const [step, setStep] = useState<Step>('idle');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [certs, setCerts] = useState<SccaDualCert[]>([]);
  const [selected, setSelected] = useState<SccaDualCert | null>(null);
  const [error, setError] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; toSign: string } | null>(null);
  const [bound, setBound] = useState<{ id?: string; signingSerial?: string; encryptionSerial?: string; notAfter?: string } | null>(null);
  const [loadingBound, setLoadingBound] = useState(true);
  const proofRef = useRef<string>('');
  const actionIdRef = useRef(0);
  /**
   * 这一次是在做哪件事：绑定；还是取消绑定——单纯解绑，或为了更换证书。确认一步、取消成功一步按它出话，
   * 失败后的「重试」接着做同一件
   */
  const [intent, setIntent] = useState<Intent>('bind');
  /** 取消绑定的请求正在路上 */
  const revokingRef = useRef(false);

  // 挂载时查服务端绑定状态（已绑定→详情+换绑入口）
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const caps = await supplierApi.caCapabilities();
        if (!alive) return;
        const binding = getActiveCaBinding(caps);
        if (binding) {
          setBound({
            id: binding.id,
            signingSerial: binding.signingCert?.serialHex,
            encryptionSerial: binding.encryptionCert?.serialHex,
            notAfter: binding.signingCert?.notAfter,
          });
        }
      } catch { /* 查询失败保持未绑定视图 */ }
      if (alive) setLoadingBound(false);
    })();
    return () => { alive = false; };
  }, []);

  const start = useCallback(() => {
    actionIdRef.current++;
    setIntent('bind');
    setError('');
    setPassword('');
    setStep('reauth');
  }, []);

  const submitReauth = useCallback(async () => {
    if (!password) return;
    const actionId = ++actionIdRef.current;
    setError('');
    try {
      const proof = await supplierApi.caReauth({ password, action: 'bind' });
      if (actionId !== actionIdRef.current) return;
      proofRef.current = proof.credentialProofId;
      setPassword('');

      setStep('probing');
      const online = await scca.probeScca();
      if (actionId !== actionIdRef.current) return;
      if (!online) { setStep('failed'); setError('未检测到 U盾——请插入四川CA办理的 U盾，并打开证书助手后重试'); return; }
      const list = await scca.listSccaCerts();
      if (actionId !== actionIdRef.current) return;
      if (!list.length) { setStep('failed'); setError(NO_CERT_MESSAGE); return; }
      setCerts(list);
      setStep('select-cert');
    } catch (e: any) {
      if (actionId !== actionIdRef.current) return;
      setStep('failed');
      setError(reauthFailureText(e, '没有验证成功，请重试'));
    }
  }, [password]);

  const selectCert = useCallback(async (cert: SccaDualCert) => {
    const actionId = ++actionIdRef.current;
    setSelected(cert);
    setError('');
    setStep('challenge');
    try {
      const res = await supplierApi.caBindChallenge(proofRef.current, cert.sign.pem, cert.enc.pem);
      if (actionId !== actionIdRef.current) return;
      setChallenge({ challengeId: res.challengeId, toSign: res.toSign });
      setStep('awaiting-pin');
    } catch (e: any) {
      if (actionId !== actionIdRef.current) return;
      setStep('failed');
      setError(ukeyErrorMessage(e, '没有连上验证服务，请检查网络后重试'));
    }
  }, []);

  const submitPin = useCallback(async () => {
    if (!selected || !challenge || !pin) return;
    const actionId = ++actionIdRef.current;
    setStep('submitting');
    setError('');
    try {
      await scca.loginScca(selected.container, pin);
      const signP7 = await scca.signSccaP7(selected.container, challenge.toSign);
      setPin('');

      const result = await supplierApi.caBind({
        credentialScheme: 'scca-pkcs7',
        challengeId: challenge.challengeId,
        signP7,
        credentialProofId: proofRef.current,
        signCertPem: selected.sign.pem,
        encCertPem: selected.enc.pem,
        // 页面只在没绑定的时候出「开始绑定」，它认为当前没有绑定——照这个提交，服务端拿它跟库里比：
        // 别的标签页抢先绑上了就回「绑定状态已变化，请刷新后重试」，不会被这里悄悄换掉
        expectedActiveBindingId: null,
      });
      if (actionId !== actionIdRef.current) return;
      setStep('success');
      setBound({ signingSerial: '（刚绑定）' });
      onBound?.();
      void result;
    } catch (e: any) {
      if (actionId !== actionIdRef.current) return;
      setPin('');
      setStep('failed');
      setError(ukeyErrorMessage(e, '绑定没有成功，请重试'));
    }
  }, [selected, challenge, pin, onBound]);

  const cancel = useCallback(() => {
    actionIdRef.current++;
    setPin('');
    setPassword('');
    setStep('idle');
    setError('');
  }, []);

  // ── 取消绑定：面板上的「取消绑定」「更换证书（换绑）」→ 说清后果 + 验登录密码 → 提交 ──
  // 换证书也从这里走（2026-12-16 用户选定）：先取消当前绑定，取消成功后再点「开始绑定」。
  // 参数必填：直接当成点击处理器传出去的话，点进来的是事件对象，类型过不了
  const startUnbind = useCallback((which: 'unbind' | 'replace') => {
    if (!bound?.id) return;
    actionIdRef.current++;
    setIntent(which);
    setError('');
    setPassword('');
    setStep('unbind');
  }, [bound]);

  const submitUnbind = useCallback(async () => {
    if (!bound?.id || !password || revokingRef.current) return;
    const actionId = ++actionIdRef.current;
    // 页面还没来得及重画时又被叫了一次（按住回车、连点两下）：正在办就不办第二遍
    revokingRef.current = true;
    setError('');
    // 先离开确认一步再去请求：请求回来之前面板上没有可点的按钮
    setStep('revoking');
    try {
      await unbindCaBinding(supplierApi, { bindingId: bound.id, password });
      if (actionId !== actionIdRef.current) return;
      setPassword('');
      setBound(null);
      setStep('unbound');
      onBound?.();
    } catch (e) {
      if (actionId !== actionIdRef.current) return;
      setPassword('');
      setStep('failed');
      setError(reauthFailureText(e, '没有取消成功，请重试'));
    } finally {
      revokingRef.current = false;
    }
  }, [bound, password, onBound]);

  // 失败后的「重试」接着做刚才那件事：绑定回到验密码那一步，取消绑定（含为换证书取消）回到确认那一步
  const retry = useCallback(() => {
    if (intent === 'bind') start();
    else startUnbind(intent);
  }, [intent, start, startUnbind]);

  const certName = (c: SccaDualCert) => {
    const m = /CN=([^,]+)/.exec(c.displayName);
    return m ? m[1] : c.displayName;
  };

  // 已绑定面板说什么、标什么色由文案模块判——证书过期后绑定还在生效，不能还用绿色的「已绑定 CA 证书」
  const boundView = !loadingBound && bound && step !== 'success' ? boundPanel(bound.notAfter, nowMs ?? serverNowMs()) : null;
  // 取消绑定办到一半（确认中、提交中）：面板上的「更换证书」「取消绑定」两个入口先收起
  const unbinding = step === 'unbind' || step === 'revoking';
  // 办证指引、换发提示出不出由判定函数定；证书有效时不出（2026-12-18 用户裁定）
  const hint = applyHintFor({ loading: loadingBound, bound: !!bound, expired: !!boundView?.expired, step });

  return (
    <div className="neu-card p-5" data-testid="ca-binding-wizard">
      {/* 面板头要会换行：「还没有U盾？」排在最右侧，放不下时自己换到下一行。
          图标井与标题块包成一组：窄屏下标题块照旧排在图标右边，不会掉到图标下面 */}
      <div className="mb-3 flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <div className="flex items-center gap-2.5">
          {/* 面板头一换行，弹性收缩会把图标井挤窄（2026-12-21 走查在 390/600 宽抓到）——图标井不收缩；
              标题块可以换行（min-w-0），缺口由它自己吸收 */}
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-[var(--brand-soft)] text-[var(--brand)]">
            <ShieldCheck size={14} strokeWidth={1.9} />
          </span>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[var(--ink)]">CA 证书绑定</div>
            <div className="text-[11px] text-[var(--fg-2)]">使用四川CA签发的 U盾（含签名证书和加密证书）——绑定后可用 CA 证书登录</div>
          </div>
        </div>
        {/* 办理指引的开关（2026-12-21 用户裁定：面板头最右侧、红字）；展开的内容占满一行、出在面板头下面。检测到已绑定就不出 */}
        {hint === 'guide' && <CaApplyGuide />}
      </div>

      {loadingBound && <div className="py-2 text-sm text-[var(--fg-2)]">查询绑定状态…</div>}

      {boundView && bound && (
        <div className={`ca-bound-box rounded-xl p-4 ${boundView.expired ? "bg-[var(--warning-soft)]" : "bg-[var(--success-soft)]"}`}>
          <div className={`mb-1 flex items-center gap-2 text-sm font-semibold ${boundView.expired ? "text-[var(--warning-text)]" : "text-[var(--success-text)]"}`}>
            {boundView.expired ? <TriangleAlert size={15} strokeWidth={1.9} /> : <ShieldCheck size={15} strokeWidth={1.9} />}
            {boundView.title}
          </div>
          {bound.signingSerial && bound.signingSerial !== '（刚绑定）' && (
            <div className="text-xs text-[var(--fg-2)]">
              签名证书 <span className="font-mono">{bound.signingSerial.slice(0, 12)}…{bound.signingSerial.slice(-4)}</span>
              {bound.encryptionSerial ? <> · 加密证书 <span className="font-mono">{bound.encryptionSerial.slice(0, 12)}…</span></> : null}
              {boundView.validity ? <> · {boundView.validity}</> : null}
            </div>
          )}
          {hint === 'renew' && <CaRenewHint />}
          {!unbinding && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button onClick={() => startUnbind('replace')} className="neu-btn-xs justify-center gap-1.5">
                <RefreshCw size={12} strokeWidth={1.9} />
                更换证书（换绑）
              </button>
              <button onClick={() => startUnbind('unbind')} className="neu-btn-xs is-danger justify-center gap-1.5">
                <Unlink size={12} strokeWidth={1.9} />
                取消绑定
              </button>
            </div>
          )}
        </div>
      )}

      {step === 'unbound' && (
        <div className="py-2">
          <div className="flex items-center gap-2 text-sm font-medium text-[var(--success-text)]">
            <ShieldCheck size={15} strokeWidth={1.9} />
            已取消绑定
          </div>
          {intent === 'replace' && (
            <div className="mt-1 text-xs leading-relaxed text-[var(--fg-2)]">{REPLACE_NEXT}</div>
          )}
        </div>
      )}

      {!loadingBound && !bound && (step === 'idle' || step === 'unbound') && (
        <button onClick={start} className="neu-btn-soft w-full justify-center gap-2">
          <Usb size={15} strokeWidth={1.9} />
          开始绑定
        </button>
      )}

      {step === 'reauth' && (
        <div>
          <div className="mb-2 text-sm text-[var(--fg-2)]">请输入登录密码验证身份：</div>
          <input type="password" value={password} autoFocus
            onChange={e => setPassword(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submitReauth(); }}
            className="neu-input mb-3 font-mono"
            placeholder="登录密码" autoComplete="current-password" />
          <div className="neu-btn-group w-full">
            <button onClick={submitReauth} disabled={!password}
              className="neu-btn-primary flex-1 justify-center gap-2 disabled:opacity-50">
              <KeyRound size={15} strokeWidth={1.9} />
              验证并继续
            </button>
            <button onClick={cancel} className="neu-btn-soft justify-center">取消</button>
          </div>
        </div>
      )}

      {step === 'unbind' && (
        <div>
          {intent === 'replace' && (
            <div className="mb-2 text-sm font-medium text-[var(--fg)]">{REPLACE_LEAD_IN}</div>
          )}
          <div className="mb-3 text-sm leading-relaxed text-[var(--fg)]">{UNBIND_CONSEQUENCE}</div>
          <div className="mb-2 text-sm text-[var(--fg-2)]">请输入登录密码验证身份：</div>
          <input type="password" value={password} autoFocus
            onChange={e => setPassword(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submitUnbind(); }}
            className="neu-input mb-3 font-mono"
            placeholder="登录密码" autoComplete="current-password" />
          <div className="neu-btn-group w-full">
            <button onClick={submitUnbind} disabled={!password}
              className="neu-btn-primary flex-1 justify-center gap-2 disabled:opacity-50">
              <Unlink size={15} strokeWidth={1.9} />
              确认取消绑定
            </button>
            <button onClick={cancel} className="neu-btn-soft justify-center">取消</button>
          </div>
        </div>
      )}

      {step === 'revoking' && (
        <div className="flex items-center gap-2.5 py-2 text-sm text-[var(--fg-2)]">
          <LoaderCircle size={15} className="animate-spin" strokeWidth={1.9} />
          正在取消绑定…
        </div>
      )}

      {step === 'probing' && (
        <div className="flex items-center gap-2.5 py-2 text-sm text-[var(--fg-2)]">
          <LoaderCircle size={15} className="animate-spin" strokeWidth={1.9} />
          正在检测 U盾…
        </div>
      )}

      {step === 'select-cert' && (
        <div>
          <div className="mb-2 text-sm text-[var(--fg-2)]">选择证书（签名证+加密证同容器）：</div>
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
                <span className="flex items-center gap-1.5 text-xs text-[var(--fg-2)]">
                  <span className="font-mono">{c.container.slice(0, 12)}…</span>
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
          正在获取绑定挑战…
        </div>
      )}

      {step === 'awaiting-pin' && (
        <div>
          <div className="mb-2 text-sm text-[var(--fg-2)]">请输入 U盾 PIN：</div>
          <input type="password" value={pin} autoFocus
            onChange={e => setPin(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submitPin(); }}
            className="neu-input mb-3 font-mono"
            placeholder="PIN 码" autoComplete="one-time-code" />
          <div className="neu-btn-group w-full">
            <button onClick={submitPin} disabled={!pin}
              className="neu-btn-primary flex-1 justify-center gap-2 disabled:opacity-50">
              <ShieldCheck size={15} strokeWidth={1.9} />
              签名并绑定
            </button>
            <button onClick={cancel} className="neu-btn-soft justify-center">取消</button>
          </div>
        </div>
      )}

      {step === 'submitting' && (
        <div className="flex items-center gap-2.5 py-2 text-sm text-[var(--fg-2)]">
          <LoaderCircle size={15} className="animate-spin" strokeWidth={1.9} />
          正在验证签名并写入绑定…
        </div>
      )}

      {step === 'success' && (
        <div className="flex items-center gap-2 py-2 text-sm font-medium text-[var(--success-text)]">
          <ShieldCheck size={15} strokeWidth={1.9} />
          绑定成功！可使用 CA 证书登录了
        </div>
      )}

      {step === 'failed' && (
        <div>
          <div className="mb-3 flex items-start gap-2 rounded-[10px] bg-[var(--danger-soft)] mt-3 px-3 py-2.5 text-sm text-[var(--danger)]">
            <X size={15} className="mt-0.5 shrink-0" strokeWidth={1.9} />
            <span>{error}</span>
          </div>
          <div className="flex items-center gap-3">
            <button onClick={retry} className="neu-btn-xs justify-center">重试</button>
            <button onClick={cancel} className="text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]">返回</button>
          </div>
        </div>
      )}
    </div>
  );
}
