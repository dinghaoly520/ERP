'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { UsersRound, X, Loader2, BellRing } from 'lucide-react';
import { Modal } from '@/components/workbench';
import { ExpertExtractPage } from '@/app/(main)/expert/extract/page';
import { getPmBidProject } from '@/lib/api/project-management';
import type { ProjectManagementItem } from '@/lib/types/project-management';

type Props = {
  isOpen: boolean;
  onClose: () => void;
  project: ProjectManagementItem | null;
};

export function ExpertExtractModal({ isOpen, onClose, project }: Props) {
  const [defaultPid, setDefaultPid] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  // 关闭守卫（2026-12-04 用户需求）：向导注册 pendingAlts/goNotify——候补已抽未通知时，
  // 关窗（背景点击/Esc/关闭钮）先弹确认提醒，避免抽出的候补只留在会话里、名册看不到
  const guardRef = useRef<{ pendingAlts: () => number; goNotify: () => void } | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [pendingAltCount, setPendingAltCount] = useState(0);
  const attemptClose = () => {
    const n = guardRef.current?.pendingAlts() ?? 0;
    if (n > 0) { setPendingAltCount(n); setConfirmClose(true); return; }
    onClose();
  };

  useEffect(() => {
    if (!isOpen || confirmClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') attemptClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attemptClose 读守卫 ref，随 isOpen/confirmClose 重挂即可
  }, [isOpen, confirmClose, onClose]);

  // 直接通过项目管理项查对应的开评标项目 ID，不做任何匹配
  useEffect(() => {
    if (!isOpen || !project?.id) return;
    setResolving(true);
    getPmBidProject(project.id, project.currentRound ?? 1)
      .then((bp) => setDefaultPid(bp.id))
      .catch(() => setDefaultPid(null))
      .finally(() => setResolving(false));
  }, [isOpen, project?.id, project?.currentRound]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[500] flex flex-col">
      <div
        className="absolute inset-0"
        style={{ background: 'oklch(0.975 0.012 258 / 0.72)', backdropFilter: 'blur(5px)' }}
        onClick={attemptClose}
      />
      <div
        className="relative z-10 mx-5 my-5 flex flex-1 flex-col overflow-hidden rounded-[28px]"
        style={{
          background: 'linear-gradient(170deg, oklch(1 0 0 / 0.94), oklch(0.988 0.005 258 / 0.62))',
          boxShadow:
            'inset 0 1px 0 oklch(1 0 0 / 0.88), 3px 4px 16px oklch(0.46 0.07 258 / 0.18), -3px -3px 10px oklch(1 0 0 / 0.94)',
        }}
      >
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
          style={{
            background:
              'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.975 0.006 258 / 0.58) 60%)',
            borderBottom: '1px solid oklch(0.6 0.04 258 / 0.14)',
          }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px]"
              style={{
                background: 'color-mix(in oklch, var(--accent-soft) 45%, transparent)',
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.1)',
              }}
            >
              <UsersRound size={17} className="text-[var(--accent)]" />
            </div>
            <div className="min-w-0">
              <div className="text-[0.92rem] font-semibold tracking-[-0.02em] text-[var(--foreground)] truncate">专家智能抽取</div>
              <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">专业匹配 / 随机抽取 / 综合择优，AI 分析项目需求并智能组建专家组</div>
            </div>
          </div>
          <button type="button" onClick={attemptClose} className="neu-btn-soft !p-2">
            <X size={16} />
          </button>
        </div>

        <div
          className="flex-1 min-h-0 overflow-y-auto px-5"
          style={{
            background: 'oklch(0.975 0.012 258 / 0.32)',
            boxShadow: 'inset 2px 3px 8px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55)',
          }}
        >
          {resolving ? (
            <div className="flex min-h-[300px] items-center justify-center gap-2 text-sm text-[var(--muted-foreground)]">
              <Loader2 size={16} className="animate-spin" />
              定位开评标项目…
            </div>
          ) : (
            <Suspense fallback={
              <div className="flex min-h-[300px] items-center justify-center text-sm text-[var(--muted-foreground)]">加载专家抽取配置...</div>
            }>
              <ExpertExtractPage
                hideHeader
                defaultProjectTitle={project?.title}
                defaultPid={defaultPid}
                registerCloseGuard={g => { guardRef.current = g; }}
              />
            </Suspense>
          )}
        </div>
      </div>

      {/* 关闭确认（2026-12-04）：候补已抽未通知——未通知的候补不入库，名册/替换都看不到 */}
      <Modal
        open={confirmClose}
        onClose={() => setConfirmClose(false)}
        size="sm"
        icon={<BellRing size={14} strokeWidth={1.9} />}
        title="候补专家尚未通知"
        description={`已抽出 ${pendingAltCount} 名候补专家，但尚未发送通知`}
        footer={
          <>
            <button
              type="button"
              onClick={() => { setConfirmClose(false); onClose(); }}
              className="neu-btn-soft !h-9 !text-[13px]"
            >
              直接关闭
            </button>
            <button
              type="button"
              onClick={() => { setConfirmClose(false); guardRef.current?.goNotify(); }}
              className="neu-btn-primary is-water !h-[38px] !px-5 !text-[13px]"
            >
              返回去通知
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="rounded-[12px] px-4 py-3 text-[12px] leading-5"
            style={{ background: 'color-mix(in oklch, var(--warning) 9%, transparent)' }}>
            未通知的候补只保存在本次会话中：<b>不会写入项目名册</b>，开标确认页与「替换」都看不到。
            建议先到「候补专家抽取与通知」步骤点击「通知候补专家」。
          </div>
        </div>
      </Modal>
    </div>
  );
}
