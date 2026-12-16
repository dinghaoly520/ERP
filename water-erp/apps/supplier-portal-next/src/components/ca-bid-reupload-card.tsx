/* =================================================================
   ca-bid-reupload-card — dual-v3 开标期补传（阶段2.5 T3 · 2026-10-15 重构）
   交互（同解密卡模式）：按钮触发 → 弹窗（文件选择+PIN）→ 执行；完成后刷新。
   流程：取锚点（reupload-context）→ 盾复原 fields+nonce → 重选原文件 →
        reuseNonce 重封 → prepare(reupload) → 盾签 → reupload-v3。
   绑定的签名证书已过期：按钮置灰、原因常驻（2026-12-02 用户裁定）——此前整张不出。
   平台暂时收不了、补传要用的信息取不到：同样置灰并写明原因（2026-12-03 用户提出）——此前不出入口、只弹接口原话。
   取不到供应商身份：同样置灰并写明原因（2026-12-03 用户裁定）——此前不出入口。
   什么时候判（2026-12-03 用户裁定「让大厅的「刷新」按钮也重新判一次」）：进页面判一次；大厅卡片右上角的「刷新」每点一次
   再判一次（recheck）；外壳提示条上的「刷新」把身份读取恢复以后也再判一次。正用着入口的时候（弹窗开着、正在补传）不判——
   这一次不补判，下一次点「刷新」再判。
   ================================================================= */
'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { FileWarning, LoaderCircle, TriangleAlert, UploadCloud } from 'lucide-react';
import { toast } from 'sonner';
import { serverNowMs, syncServerClock, isLegalTenderMethod } from '@water-erp/shared';
import { supplierApi } from '@/lib/api/supplier';
import { useSupplierStatus } from '@/lib/supplier-status-context';
import { judgeSubmitReadiness, reuploadBlockFor, type SubmitBlock } from '@/lib/submit-readiness';
import { reuploadAcceptForRole } from '@/lib/bid-file-validation';
import * as scca from '@/utils/scca-ukey';
import { ukeyErrorMessage } from '@/utils/ukey-error-message';
import { encryptAndUploadV3, unwrapSealedFields, nextRevisionContext, pickShieldByFingerprint } from '@/utils/dual-v3-client';
import { withCryptoOverlay } from '@/utils/crypto-overlay';
import { getDefaultCryptoEngine } from '@/utils/crypto-engine';
import type { V3Fields, V3Role } from '@water-erp/ukey';
import { SpButton, SpDialog } from '@/components/ui';

/** ② 重封段遮罩取消文案（cancel 置旗 + terminate 引擎后 inline error 展示） */
const CRYPTO_CANCEL_MSG = '已取消加密，文件未提交';

/** blocked＝不能补传、要把原因说出来的情形（证书已过期、平台暂时收不了、信息取不到、取不到供应商身份）：按钮置灰、原因常驻（2026-12-02 用户裁定、12-03 用户提出与裁定）。
 *  loading＝什么都不渲染：进页面还没判完，或者判完是「没绑证书」 */
type Stage = 'loading' | 'ready' | 'running' | 'blocked';

interface CtxInfo {
  baseRevision: number;
  roles: Array<{ role: V3Role; plainSha256: string; plainBytes: number }>;
  sealedFields: { cipher: string; kself: { recipientCertFingerprint?: string; value: string } };
  supplierId: string;
  signingBindingId: string;
  signingCertFingerprint: string;
  adminCert: { adminCertId: string; publicKey: string };
}

/** 各文件的叫法与提交页、投递摘要同词（术语基线 §2）：技术部分随采购方式叫「标书文件／响应文件」，没拿到方式按「响应文件」 */
const roleLabel = (role: V3Role, procurementMethod?: string | null): string => {
  switch (role) {
    case 'technical': return isLegalTenderMethod(procurementMethod) ? '标书文件' : '响应文件';
    case 'business': return '商务文件';
    case 'coverLetter': return '投标函';
    case 'bond': return '保证金凭证';
  }
};

/** 判一次的结果：可以补传（带着补传要用的信息）／要把原因说出来／没绑证书不出这个入口 */
type ReuploadEntry =
  | { kind: 'ready'; ctx: CtxInfo }
  | { kind: 'blocked'; block: SubmitBlock }
  | { kind: 'hidden' };

/**
 * 判一次「开标期补传」这个入口现在能不能用。进页面时判一次，大厅点「刷新」、外壳的身份读取恢复时再判。
 * 补传锚点读不到则整段作废（抛出来——调用的地方决定怎么办：进页面时不渲染，重新判时保留上次显示的样子）。
 */
export async function loadReuploadEntry(projectId: string): Promise<ReuploadEntry> {
  const [rc, caps, status, adminCert] = await Promise.all([
    supplierApi.getReuploadContext(projectId),
    // 补传锚点读不到则整段作废（保持原样）：锚点是服务端对「这笔投递现在能不能补传」的回答，
    // 读不到就不出这个入口——哪怕证书已经过期，也不凭猜测说「可以补传、只是证书过期」
    supplierApi.caCapabilities(),
    // 身份、平台加密证书这两样读不到，不让整段作废：证书过没过期排在它们前面（与提交页同一个顺序），
    // 过期了先把「证书已过期」说出来；没过期才轮到它们——轮到了就各说各的原因
    supplierApi.getStatus().catch((e: unknown) => e),
    // 平台没有在用的加密证书（接口回 409）是预期内的答复：不弹接口原话，原因由下面的说明条说。
    // 只对这一个状态码静默——断网、服务异常照常提示：大厅只给四种情形配了说明条，整段静默会让
    // 「没绑证书，同时这一次读取又失败」的人一点反馈都没有（提交页五种情形都有说明条，才整段静默）。
    // 静默按状态码认，前提是这个接口的 409 只有「平台没有在用的加密证书」一种；以后多了别的 409 原因，要改成按业务码静默
    supplierApi.getAdminCert({ silentStatuses: [409] }).catch((e: unknown) => e),
    // 判证书过没过期要用服务器时间：先同步一次（同步失败不抛，退回本机时间）
    syncServerClock(),
  ]);
  // 与提交页同一个判定（绑定 → 证书有没有过期 → 供应商身份 → 平台加密证书）
  const readiness = judgeSubmitReadiness({ caps, status, adminCert, nowMs: serverNowMs() });
  // 要把原因说出来的情形（证书已过期、平台暂时收不了、补传要用的信息取不到、取不到供应商身份）由文案模块定。
  // 必须排在下一行「放行其余情形」之前：反了的话，不能补传的情形在取提示之前就被放走
  const reason = reuploadBlockFor(readiness);
  if (reason) return { kind: 'blocked', block: reason };
  // 没绑证书：照旧不出这个入口
  if (readiness.kind !== 'ready') return { kind: 'hidden' };
  return {
    kind: 'ready',
    ctx: {
      baseRevision: rc.baseRevision,
      roles: rc.roles,
      sealedFields: rc.sealedFields,
      supplierId: readiness.ctx.supplierId,
      signingBindingId: readiness.ctx.signingBindingId,
      signingCertFingerprint: readiness.ctx.signingCertFingerprint,
      adminCert: readiness.ctx.adminCert,
    },
  };
}

export function CaBidReuploadCard({ projectId, recheck = 0, procurementMethod, onReuploaded }: {
  projectId: string;
  /** 项目采购方式：技术部分的叫法按它取词，没传按「响应文件」 */
  procurementMethod?: string | null;
  /** 每变一次就重新判一次：大厅卡片右上角的「刷新」每点一次加一（2026-12-03 用户裁定） */
  recheck?: number;
  onReuploaded?: () => void;
}) {
  const [stage, setStage] = useState<Stage>('loading');
  const [block, setBlock] = useState<SubmitBlock | null>(null);
  const [open, setOpen] = useState(false);
  const [ctx, setCtx] = useState<CtxInfo | null>(null);
  const [files, setFiles] = useState<Partial<Record<V3Role, File>>>({});
  const [pin, setPin] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  // 外壳那次身份读取失败过、后来好了（提示条上的「刷新」）：身份变了样，入口跟着重新判——所以它也在下面效果函数的依赖里
  const { statusError: shellIdentityFailed } = useSupplierStatus();

  // 正用着这个入口的时候（弹窗开着、正在补传）不重新判：判完的结果一放上去，开着的弹窗可能就被收走了。
  // 记在 ref 里——效果函数里读得到最新值，又不用把它放进依赖数组（放进去的话，开关弹窗都会触发重新判）
  const busy = open || stage === 'running';
  const busyRef = useRef(busy);
  useEffect(() => { busyRef.current = busy; }, [busy]);

  useEffect(() => {
    if (busyRef.current) return;
    let alive = true;
    (async () => {
      // 读不到（锚点接口拒收、断网）：这一次没有结果——进页面时什么都不出，重新判时保留上次显示的样子
      const result = await loadReuploadEntry(projectId).catch(() => null);
      // 组件卸载了，或者等结果的时候开始用入口了：结果不放上去
      if (!alive || busyRef.current || !result) return;
      // 没绑证书：不出这个入口。重新判以后变成这样，上一次显示的入口、说明条也要收走（loading 态什么都不渲染）
      if (result.kind === 'hidden') { setStage('loading'); return; }
      if (result.kind === 'blocked') { setBlock(result.block); setStage('blocked'); return; }
      setCtx(result.ctx);
      setStage('ready');
    })();
    return () => { alive = false; };
  }, [projectId, recheck, shellIdentityFailed]);

  const allFiles = !!ctx && ctx.roles.every((r) => files[r.role]);
  const canSubmit = stage !== 'loading' && stage !== 'running' && allFiles && !!pin && !!ctx;

  async function submit() {
    if (!ctx || !pin) return;
    setStage('running');
    setError('');
    // ② 重封段遮罩取消旗：cancel 回调置旗 + abort 信号 + terminate 引擎
    //   （均幂等，双击安全；F5 修复波：local 降级引擎靠 AbortSignal 中断流式管线）
    let cryptoCancelled = false;
    const cancelController = new AbortController();
    try {
      // ① 盾复原 fields+nonce（补传必须复用原 nonce——fieldsCommit 与原版一致）
      setNote('盾复原唱标字段…');
      const certs = await scca.listSccaCerts();
      // 按原信封收件证书指纹选盾——错盾既解不开原 kself，重封还会把新信封封给错盾（2026-10-22 实录）
      const shield = await pickShieldByFingerprint(certs, ctx.sealedFields.kself.recipientCertFingerprint);
      const encCertPem = shield.enc?.pem;
      if (!encCertPem) throw new Error('U盾证书缺少加密证');
      await scca.loginScca(shield.container, pin);
      const dekFJson = await scca.unwrapSccaKey(shield.container, ctx.sealedFields.kself.value);
      const { fields, nonce } = await unwrapSealedFields(dekFJson, ctx.sealedFields);

      // ② 重封（reuseNonce——fieldsCommit 必然与原版一致）——加密+上传段挂遮罩（同投递页③）：
      //    加密相位=engine 分块进度（byte 口径）、上传相位=XHR 百分比内嵌 phase 文案；
      //    取消=置旗 + terminate 引擎 + 文件边界哨兵，遮罩待 promise 落定才撤。③ 签名/提交在遮罩外。
      const roleFiles = ctx.roles.map((r) => ({ role: r.role, file: files[r.role]! }));
      let fileIdx = 0; // 已完成上传的文件数——file i 的加密先于其上传，加密相位标签=fileIdx+1
      const { envelope } = await withCryptoOverlay(
        async (report) => {
          const ensureNotCancelled = () => {
            if (cryptoCancelled) throw new Error(CRYPTO_CANCEL_MSG);
          };
          const built = await encryptAndUploadV3(
            projectId, roleFiles, fields as V3Fields, encCertPem, {
              wrapKeyToEncCert: (pem, json) => scca.wrapSccaKey(pem, json),
            }, ctx.adminCert, {
              // 加密相位：deps.onProgress → engine 第 4 参 →「加密中 i/n xx%（a/b MB）」
              onProgress: (done, total) => report({
                phase: `加密中 ${fileIdx + 1}/${roleFiles.length}`,
                doneBytes: done, totalBytes: total,
              }),
              // 取消信号（F5）：透传 engine 第 5 参——local 引擎块边界中断、worker abort 即 terminate
              signal: cancelController.signal,
              uploadOuter: (role, blob, filename) => {
                ensureNotCancelled(); // 上传相位点取消——止步于下一文件边界
                const idx = ++fileIdx;
                setNote(`双层加密并暂存新密文 ${idx}/${roleFiles.length}…`);
                return supplierApi.caUploadEncryptedOuter(projectId, blob, filename, (pct) =>
                  report({ phase: `上传中 ${idx}/${roleFiles.length} ${pct}%` }),
                )
                  .then((r) => ({ fileAssetId: r.fileAssetId, outerSha256: r.outerSha256, outerBytes: r.outerBytes }));
              },
            },
            nextRevisionContext({
              supplierId: ctx.supplierId, submissionId: '', revision: ctx.baseRevision,
              signingBindingId: ctx.signingBindingId, signingCertFingerprint: ctx.signingCertFingerprint,
            }),
            nonce,
          );
          ensureNotCancelled(); // 单文件场景在上传中点取消——上传完成即止步，不进③签名
          return built;
        },
        { cancel: () => { cryptoCancelled = true; cancelController.abort(); getDefaultCryptoEngine().terminate(); } },
      );

      // ③ 冻结 → 盾签 → 提交
      setNote('正在用 U盾签名补传文件…');
      const prep = await supplierApi.caPrepare(projectId, 'reupload');
      const frozen = await supplierApi.caSigningPayload(projectId, prep.operationId, envelope);
      const signP7 = await scca.signSccaP7(shield.container, frozen.canonical);
      setNote('提交补传（版本推进）…');
      await supplierApi.reuploadV3(projectId, {
        operationId: prep.operationId, signatureFormat: 'scca-pkcs7-base64',
        signP7, baseRevision: ctx.baseRevision,
      });
      toast.success('补传完成，版本已推进，等待重新解密');
      setOpen(false);
      setPin('');
      setFiles({});
      onReuploaded?.();
    } catch (e: any) {
      // 取消走专用文案（留在弹窗可重投——finally 已复位 stage/note）；其余给 message
      if (cryptoCancelled) setError(CRYPTO_CANCEL_MSG);
      else setError(ukeyErrorMessage(e, '补传没有成功，请重试'));
    } finally {
      setStage('ready');
      setNote('');
    }
  }

  if (stage === 'loading') return null;
  // 不能补传又要把原因说出来的情形：按钮置灰、原因常驻。弹窗整个不渲染——没有可以点开的地方
  if (stage === 'blocked') return block ? <CaBidReuploadBlocked block={block} /> : null;

  return (
    <>
      <SpButton variant="primary" icon={FileWarning} disabled={stage === 'running'} onClick={() => { setError(''); setOpen(true); }}>
        开标期补传
      </SpButton>

      <SpDialog
        open={open}
        onClose={() => stage !== 'running' && setOpen(false)}
        title="开标期补传（重新加密上传）"
        width={480}
        footer={
          <>
            <SpButton variant="soft" disabled={stage === 'running'} onClick={() => setOpen(false)}>取消</SpButton>
            <SpButton variant="primary" disabled={!canSubmit} loading={stage === 'running'} onClick={submit}>
              {stage === 'running' ? (note || '补传中…') : '重封并补传'}
            </SpButton>
          </>
        }
      >
        <p className="text-sm font-medium text-[var(--fg-1)]">重新上传原始投递文件</p>
        <p className="mt-1 text-xs text-[var(--fg-2)]">文件须与投递时一致，报价不变</p>
        {ctx?.roles.map((r) => (
          <div key={r.role} className="mt-3">
            <label className="mb-1 block text-sm font-medium">{roleLabel(r.role, procurementMethod)}</label>
            <input
              type="file" accept={reuploadAcceptForRole(r.role)} disabled={stage === 'running'}
              onChange={(e) => { const f = e.target.files?.[0]; if (f) setFiles((p) => ({ ...p, [r.role]: f })); e.target.value = ''; }}
              className="neu-input w-full text-sm"
            />
            {files[r.role] && (
              <p className="mt-1 text-xs text-[var(--fg-2)]">{files[r.role]!.name}（{Math.round(files[r.role]!.size / 1024)}KB）</p>
            )}
          </div>
        ))}
        <div className="mt-3">
          <label className="mb-1 block text-sm font-medium">U盾 PIN</label>
          <input type="password" value={pin} autoComplete="off" disabled={stage === 'running'}
            onChange={(e) => setPin(e.target.value)} placeholder="请输入 U盾 PIN"
            className="neu-input w-full" />
        </div>
        {stage === 'running' && (
          <div className="mt-3 flex items-center gap-2 text-xs text-[var(--fg-2)]">
            <LoaderCircle size={12} className="animate-spin" />{note || '处理中…'}
          </div>
        )}
        {error && (
          <div className="mt-3 text-xs text-[var(--danger)]" role="alert">{error}</div>
        )}
      </SpDialog>
    </>
  );
}

/** 不能补传、要把原因说出来的补传入口。去证书页要用路由，所以单独一层；里面那层是纯展示，便于做渲染测试 */
function CaBidReuploadBlocked({ block }: { block: SubmitBlock }) {
  const router = useRouter();
  return <CaBidReuploadBlockedView block={block} onGoUkey={() => router.push('/profile/ukey')} />;
}

/**
 * 「开标期补传」置灰 ＋ 常驻的原因（四句话都与提交页同一句：证书过期、信息取不到两句只把「投递」换成「补传」，
 * 取不到供应商身份那句取提交页的标题，平台暂时收不了那句多「刷新页面」一步；各句见文案模块）。
 * 原因写在页面文字里，不放进悬浮提示——触屏上看不到。
 * 两样都是大厅操作行的直接子元素：原因占满一行、排在按钮行之后（样式见 opening.css 的 .hall-act-alert）。
 * 只有标题的情形（如「请刷新重试」）不出正文那一行——空的一行会在说明条下面多留一截空白。
 */
export function CaBidReuploadBlockedView({ block, onGoUkey }: { block: SubmitBlock; onGoUkey: () => void }) {
  const noteId = useId();
  return (
    <>
      <SpButton variant="primary" icon={FileWarning} disabled aria-describedby={noteId}>
        开标期补传
      </SpButton>
      <div className="hall-act-alert" id={noteId}>
        <TriangleAlert className="hall-act-alert-ico" size={15} strokeWidth={2} />
        <div className="hall-act-alert-body">
          <span className="hall-act-alert-title">{block.title}</span>
          {(block.body || block.goToUkey) && (
            <div className="hall-act-alert-row">
              <span>{block.body}</span>
              {block.goToUkey && <SpButton variant="xs" onClick={onGoUkey}>{block.goToUkey}</SpButton>}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
