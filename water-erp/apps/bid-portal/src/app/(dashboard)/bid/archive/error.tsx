'use client';

import { useEffect } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { boundaryErrorCopy } from '@/lib/boundary-error';

export default function ArchiveError({ error, reset }: { error: Error; reset: () => void }) {
  // 异常原文只进浏览器控制台（排查用），页面上只显示固定文案
  useEffect(() => {
    console.error('[bid] 归档端页面渲染出错', error);
  }, [error]);
  const copy = boundaryErrorCopy(error);
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-[oklch(0.66_0.175_27_/_0.12)]">
        <AlertTriangle size={20} strokeWidth={1.5} className="text-[var(--danger)]" />
      </div>
      <h2 className="mb-2 text-sm font-bold text-[color:var(--foreground)]">{copy.title}</h2>
      <p className="mb-6 max-w-md text-xs text-[color:var(--muted-foreground)]">
        {copy.description}
        {copy.reference ? ` ${copy.reference}` : ''}
      </p>
      <button onClick={reset} className="neu-btn-primary is-water">
        <RotateCw size={12} strokeWidth={2} />
        刷新
      </button>
    </div>
  );
}
