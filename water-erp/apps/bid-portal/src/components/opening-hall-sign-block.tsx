'use client';

import { useEffect, useState } from 'react';
import { FileSignature, Printer, Upload } from 'lucide-react';
import {
  getOpeningSignStatus, generateOpeningSignPage, uploadOpeningSignScan, registerOpeningSign,
  type OpeningSignStatus,
} from '@/lib/api/bid';
import { downloadAsBlob } from '@/lib/guarded-download';
import { WaterBar } from './upload/water-bar';
import { userFacingMessage } from '@water-erp/client';

/** P1-3①A：开标记录签字卡——唯一入口在「评标签字」tab（评标结束一次性打印、一次签完的运营口径）。
 * 未闭环才显示；扫描件到齐（主持人+监督人如有）自动登记并入包存档，无需手动「完成登记」。
 * 错误取值走 ApiError.message/.code（@water-erp/client 非 axios，无 e.response.data——L5 修于 2026-08-28）。 */
export function OpeningSignBlock({ projectId, refreshKey }: { projectId: string; refreshKey?: number }) {
  const [status, setStatus] = useState<OpeningSignStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  // 上传字节进度（2026-11-06 上传进度条）：busy 期间实时水波行
  const [upPct, setUpPct] = useState<number | null>(null);

  const refresh = async (): Promise<OpeningSignStatus | null> => {
    try {
      const s = await getOpeningSignStatus(projectId);
      setStatus(s);
      return s;
    } catch { return null; }
  };
  useEffect(() => { void refresh(); }, [projectId, refreshKey]);

  if (!status?.hasSession) return null;
  const registered = !!status.registeredAt;
  if (registered) return null;

  const onGenerate = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await generateOpeningSignPage(projectId);
      setMsg(`签字页已生成（校验码 ${r.sha256.slice(0, 8)}），请下载打印`);
      // §五.4-1：window.open 直链改守护式下载（X-Portal 确定性+CD 带名落盘——原新标签 401 即静默死）
      void downloadAsBlob(r.downloadUrl, `开标记录签字页-${projectId.slice(-8)}.pdf`, '签字页');
    } catch (e: any) { setMsg(userFacingMessage(e, '生成失败')); }
    finally { setBusy(false); }
  };

  /** 上传签字扫描件（可多选）：文件名含「主持人/host」→主持人、含「监督」→监督人；无关键词按空槽顺序（主持人优先） */
  const onUpload = () => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'application/pdf,image/*'; input.multiple = true;
    input.onchange = async () => {
      const files = [...(input.files ?? [])];
      if (!files.length) return;
      setBusy(true); setMsg('');
      const uploaded: string[] = [];
      let s: OpeningSignStatus | null = status;
      try {
        for (const file of files) {
          const name = file.name.toLowerCase();
          let role: 'host' | 'supervisor' | null = null;
          if (name.includes('主持人') || name.includes('host')) role = 'host';
          else if (name.includes('监督') || name.includes('supervisor')) role = 'supervisor';
          else if (!s?.hostScanUploaded) role = 'host';
          else if (s?.supervisor && !s.supervisorScanUploaded) role = 'supervisor';
          if (!role || (role === 'host' && s?.hostScanUploaded) || (role === 'supervisor' && (!s?.supervisor || s.supervisorScanUploaded))) continue; // 无空槽可填
          await uploadOpeningSignScan(projectId, role, file, {
            onProgress: (l, t) => { const p = t > 0 ? Math.round((l / t) * 100) : 0; setUpPct(p); setMsg(`正在上传 ${file.name} · ${p}%`); },
          });
          uploaded.push(role === 'host' ? '主持人' : '监督人');
          s = await refresh();
        }
        if (!uploaded.length) { setMsg('所选文件没有可填的签字项：均已上传或本项目无监督人'); setBusy(false); return; }
        // 到齐即自动登记（无监督人：主持人件即齐；有监督人：两者齐）——登记幂等，失败不丢上传态
        if (s?.hostScanUploaded && (!s.supervisor || s.supervisorScanUploaded)) {
          try {
            await registerOpeningSign(projectId);
            setMsg(`${uploaded.join('、')}签字已上传，登记完成，开标文件包已更新`);
          } catch (e: any) {
            setMsg(`${uploaded.join('、')}签字已上传；自动登记失败：${userFacingMessage(e, '请稍后重试')}`);
          }
          await refresh();
        } else {
          setMsg(`${uploaded.join('、')}签字已上传，等待监督人签字上传后自动登记`);
        }
      } catch (e: any) { setMsg(`${uploaded.length ? uploaded.join('、') + '签字已上传；' : ''}${userFacingMessage(e, '上传失败')}`); }
      finally { setBusy(false); setUpPct(null); }
    };
    input.click();
  };

  return (
    <div className="neu-card-static p-4">
      <div className="mb-2 flex items-center gap-2">
        <FileSignature size={16} strokeWidth={1.5} className="text-[var(--accent-strong)]" />
        <h3 className="text-sm font-semibold text-[color:var(--foreground)]">开标记录签字</h3>
        <button type="button" onClick={onGenerate} disabled={busy} className="neu-btn-soft ml-auto !h-[28px] !text-[11px]">
          <Printer size={12} /> 下载签字页
        </button>
      </div>
      <p className="mb-3 text-xs text-[color:var(--muted-foreground)]">
        开标记录待签署。签字页可与评标签字包一并打印；扫描件在此上传，到齐后自动登记存档。
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onUpload} disabled={busy} className="neu-btn-soft !h-[34px] !text-xs">
          <Upload size={13} /> 上传签字扫描件
        </button>
      </div>
      {upPct != null && (
        <div className="mt-2 flex items-center gap-2">
          <WaterBar pct={upPct} state="uploading" />
          <span className="shrink-0 font-mono text-[11px] font-bold tabular-nums text-[var(--accent)]">{upPct}%</span>
        </div>
      )}
      {msg && <p className="mt-2 text-xs text-[color:var(--muted-foreground)]">{msg}</p>}
    </div>
  );
}
