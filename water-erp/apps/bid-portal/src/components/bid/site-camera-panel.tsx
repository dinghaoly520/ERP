'use client';

/**
 * 监督视图「现场画面」区块——阶段闸前端侧（服务端为准）：仅 OPENING / EVALUATING 渲染，
 * 其余阶段（含旧轮 viewOnly 的 ARCHIVED / ABORTED）整体不出。
 * 走内部登录通道（projectId），壳同监督视图其余面板：静态卡 + hairline 标题行。
 */
import { SiteCameraGrid } from './site-camera-grid';

export function SiteCameraPanel({ projectId, stage }: { projectId: string; stage?: string }) {
  if (stage !== 'OPENING' && stage !== 'EVALUATING') return null;
  return (
    <section className="neu-card-static overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-[oklch(0.6_0.04_258_/_0.14)] px-5 py-3.5">
        <h3 className="text-sm font-semibold text-[color:var(--foreground)]">现场画面</h3>
      </div>
      <div className="px-5 py-4">
        <SiteCameraGrid source={{ projectId }} />
      </div>
    </section>
  );
}
