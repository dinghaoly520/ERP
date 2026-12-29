'use client';
/**
 * 监督观看令牌页（公开路由，仅凭 ?t= 进入）——外部监督人员无 ERP 账号。
 * 页面只有：标题、项目/发放对象/失效时刻一行信息、画面网格、状态文案。无任何登录入口与导航。
 *
 * 位于 (public) 路由组：只继承根布局，不套 (dashboard) 的 AppShell；proxy.ts 放行页面本身，
 * 鉴权在 API 侧（/api/site-monitor/view 的 t 校验）。先例：专家门户 (pair)/tablet/pair。
 * 项目名/发放对象/失效时刻由 SiteCameraGrid 的信息条展示；状态文案（未开标/已结束/已失效/加载失败）同样在网格内。
 */
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { SiteCameraGrid } from '@/components/bid/site-camera-grid';

function SupervisionInner() {
  const t = useSearchParams().get('t') ?? '';
  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <header className="mb-4">
        <h1 className="text-lg font-semibold tracking-[-0.015em] text-[color:var(--foreground)]">开评标现场监控</h1>
        <p className="mt-1 text-sm text-[color:var(--muted-foreground)]">本画面仅供开评标监督使用</p>
      </header>
      <hr className="wb-section-rule mb-4" />
      <SiteCameraGrid source={{ t }} />
    </main>
  );
}

export default function SupervisionPage() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center py-6 text-[12px] text-[color:var(--muted-foreground)]">正在加载…</div>}>
      <SupervisionInner />
    </Suspense>
  );
}
