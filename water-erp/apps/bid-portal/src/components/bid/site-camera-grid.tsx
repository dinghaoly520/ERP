'use client';

/**
 * 现场画面轮询网格（:3007）——令牌页与监督视图共用。
 * 数据：GET /api/site-monitor/view（t 或 projectId）→ cameras；快照 <img src=/api/site-monitor/view/cameras/:id/snapshot?...&_=<ts>>。
 * 状态：NOT_STARTED「尚未开标，画面未开放」/ ENDED「开评标已结束，画面已关闭」/ INVALID「链接已失效，请联系经办人」
 *      / LOCATION「该项目开标地点不在视频监控场所」（§11 地点闸：服务端按项目开标地点实时判定，摄像机恒空）。
 * 行为：子码流轮询（逐台错峰）、页签不可见暂停、点击放大切主码流（遮罩层，X 关闭）。
 *
 * 观看接口非 200（登录失效的 401、限流 429 等）与网络异常一律落「加载失败 · 刷新」分支，不映射成「链接已失效」——
 * 那句只给接口回的状态位（令牌通道的语义，Task 6 评审）。放大遮罩沿用门户亮色蒙层惯例（红牌闸不许深色蒙层）。
 * 画面区文案不写轮询间隔、不写「自动刷新」一类的机制表达。
 */
import { useCallback, useEffect, useState } from 'react';
import { Camera, Maximize2, RefreshCw, X } from 'lucide-react';
import { userFacingMessage } from '@water-erp/client';

export type SiteCameraSource = { projectId?: string; t?: string };

type ViewCamera = { id: string; name: string; sortOrder: number };
type ViewStatus = 'OK' | 'NOT_STARTED' | 'ENDED' | 'INVALID' | 'LOCATION';
type ViewResponse = {
  status: ViewStatus;
  project?: { projectCode: string | null; name: string | null };
  cameras: ViewCamera[];
  expiresAt?: string | null;
  note?: string | null;
};

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; view: ViewResponse };

/** 子码流轮询间隔、首拍错峰（逐台 index × 错峰） */
const POLL_MS = 200; // 0.2 秒一拍（2026-12-30 用户裁定提频）；与服务端快照缓存 200ms 对齐
const STAGGER_MS = 100;

const NO_CAMERAS: ViewCamera[] = [];

const STATUS_COPY: Record<Exclude<ViewStatus, 'OK'>, string> = {
  NOT_STARTED: '尚未开标，画面未开放',
  ENDED: '开评标已结束，画面已关闭',
  INVALID: '链接已失效，请联系经办人',
  LOCATION: '该项目开标地点不在视频监控场所',
};

/** 通道参数：监督令牌（t）或内部登录（projectId）——与观看接口的双通道同尺，二者互斥、t 优先 */
function channelQuery(source: SiteCameraSource): string {
  return source.t
    ? `t=${encodeURIComponent(source.t)}`
    : `projectId=${encodeURIComponent(source.projectId ?? '')}`;
}

function snapshotSrc(source: SiteCameraSource, cameraId: string, quality: 'sub' | 'main', ts: number): string {
  return `/api/site-monitor/view/cameras/${encodeURIComponent(cameraId)}/snapshot?${channelQuery(source)}&q=${quality}&_=${ts}`;
}

/** 失效时刻「YYYY-MM-DD HH:mm」，按浏览器本地时区 */
function formatExpiry(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 接口错误体里的说明（有才用；没有由取文案函数兜底，网络层的原始报错不给用户看） */
async function readPayloadMessage(res: Response): Promise<string | null> {
  try {
    const payload = (await res.json()) as { message?: unknown };
    const raw = payload.message;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  } catch {
    /* 错误体不是 JSON：没有可显示的说明 */
  }
  return null;
}

const isVisible = () => document.visibilityState === 'visible';

/** 观看会话：非 200 时带上接口错误体里的说明抛出（没有说明就只有状态码，由取文案函数兜底成中文） */
async function fetchView(query: string): Promise<ViewResponse> {
  const res = await fetch(`/api/site-monitor/view?${query}`, { credentials: 'include', headers: { 'X-Portal': 'bid' } });
  if (!res.ok) throw new Error((await readPayloadMessage(res)) ?? `HTTP ${res.status}`);
  return (await res.json()) as ViewResponse;
}

/** 画面区占位：灰底 + 摄像机图标（画面暂不可用 / 画面加载中） */
function PicturePlaceholder({ text }: { text: string }) {
  return (
    <span className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[oklch(0.3_0.02_258)] text-[oklch(0.82_0.01_258)]">
      <Camera size={22} strokeWidth={1.5} aria-hidden="true" />
      <span className="text-[11px]">{text}</span>
    </span>
  );
}

/** 单台摄像机卡片：名称行 + 16:9 画面区；画面区可点开放大。
 *  快照 <img> 一旦有首拍就常驻（出错时只在上面盖占位），这样下一拍仍能把它救回来。 */
function CameraCard({ camera, source, frame, offline, onEnlarge, onError, onLoad }: {
  camera: ViewCamera;
  source: SiteCameraSource;
  frame?: number;
  offline: boolean;
  onEnlarge: () => void;
  onError: () => void;
  onLoad: () => void;
}) {
  return (
    <div className="neu-card-static overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-2.5">
        <span className="min-w-0 truncate text-[12px] font-semibold text-[color:var(--foreground)]">{camera.name}</span>
        <Maximize2 size={13} strokeWidth={1.5} className="ml-auto shrink-0 text-[color:var(--muted-foreground)]" aria-hidden="true" />
      </div>
      <div className="relative aspect-video bg-[oklch(0.18_0.02_258)]">
        <button type="button" onClick={onEnlarge} className="block h-full w-full cursor-zoom-in" aria-label={`放大 ${camera.name} 画面`}>
          {frame !== undefined ? (
            // 轮询快照：接口 no-store 直出 JPEG、按时间戳穿透缓存，不走图片优化
            // eslint-disable-next-line @next/next/no-img-element -- 同源接口直出的轮询快照，非静态资源
            <img
              src={snapshotSrc(source, camera.id, 'sub', frame)}
              alt={`${camera.name} 现场画面`}
              className="h-full w-full object-contain"
              onError={onError}
              onLoad={onLoad}
            />
          ) : null}
        </button>
        {frame === undefined ? (
          <PicturePlaceholder text="画面加载中…" />
        ) : offline ? (
          <PicturePlaceholder text="画面暂不可用" />
        ) : null}
      </div>
    </div>
  );
}

/** 全屏放大：切主码流、同间隔轮询；右上角 X、ESC、点击空白处关闭 */
function CameraLightbox({ camera, source, initialTs, onClose }: {
  camera: ViewCamera;
  source: SiteCameraSource;
  initialTs: number;
  onClose: () => void;
}) {
  const [frame, setFrame] = useState(initialTs);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled || !isVisible()) return;
      const ts = Date.now();
      setFrame(ts);
    };
    const timer = setInterval(tick, POLL_MS);
    const onVisibility = () => { if (isVisible()) tick(); };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  return (
    <div role="dialog" aria-modal="true" aria-label={`${camera.name} 现场画面`} className="fixed inset-0 z-[100] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-[var(--background)]/60 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />
      <button type="button" onClick={onClose} className="neu-btn-xs absolute right-4 top-4" aria-label="关闭" autoFocus>
        <X size={16} strokeWidth={1.5} />
      </button>
      <div className="relative w-full max-w-[min(1280px,96vw)]">
        <div className="mb-2 flex items-baseline gap-3 px-1">
          <span className="text-[13px] font-semibold text-[color:var(--foreground)]">{camera.name}</span>
          <span className="text-[11px] text-[color:var(--muted-foreground)]">点击空白处关闭</span>
        </div>
        <div className="relative aspect-video overflow-hidden rounded-2xl bg-[oklch(0.18_0.02_258)]">
          {/* eslint-disable-next-line @next/next/no-img-element -- 同源接口直出的轮询快照，非静态资源 */}
          <img
            src={snapshotSrc(source, camera.id, 'main', frame)}
            alt={`${camera.name} 现场画面`}
            className="h-full w-full object-contain"
            onError={() => setOffline(true)}
            onLoad={() => setOffline(false)}
          />
          {offline ? <PicturePlaceholder text="画面暂不可用" /> : null}
        </div>
      </div>
    </div>
  );
}

export function SiteCameraGrid({ source }: { source: SiteCameraSource }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  /** 各机最近一拍的时间戳（既是缓存穿透参数，也是「已有首拍」的标记） */
  const [frames, setFrames] = useState<Record<string, number>>({});
  /** 各机最近一拍是否取不到画面 */
  const [offline, setOffline] = useState<Record<string, boolean>>({});
  const [enlargedId, setEnlargedId] = useState<string | null>(null);
  const [enlargeTs, setEnlargeTs] = useState(0);

  const query = channelQuery(source);

  // 取观看会话：进页面一次、「刷新」一次；换通道或卸载后迟到的回应丢弃
  useEffect(() => {
    let cancelled = false;
    fetchView(query)
      .then(view => {
        if (cancelled) return;
        setFrames({});
        setOffline({});
        setState({ kind: 'ready', view });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState({ kind: 'error', message: userFacingMessage(e, '现场画面加载失败') });
      });
    return () => { cancelled = true; };
  }, [query, reloadKey]);

  const reload = useCallback(() => {
    setState({ kind: 'loading' });
    setReloadKey(k => k + 1);
  }, []);

  const view = state.kind === 'ready' ? state.view : null;
  const cameras = view?.status === 'OK' ? view.cameras : NO_CAMERAS;

  // 子码流轮询：每台独立定时器，首拍按序错峰；页签不可见时跳过，回到前台立即补一拍；卸载清干净
  useEffect(() => {
    if (cameras.length === 0) return;
    let cancelled = false;
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    const intervals: ReturnType<typeof setInterval>[] = [];
    const fire = (id: string) => {
      if (cancelled || !isVisible()) return;
      const ts = Date.now();
      setFrames(prev => ({ ...prev, [id]: ts }));
    };
    cameras.forEach((camera, index) => {
      timeouts.push(setTimeout(() => {
        fire(camera.id);
        intervals.push(setInterval(() => fire(camera.id), POLL_MS));
      }, index * STAGGER_MS));
    });
    const onVisibility = () => { if (isVisible()) cameras.forEach(c => fire(c.id)); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      timeouts.forEach(clearTimeout);
      intervals.forEach(clearInterval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cameras]);

  const closeEnlarge = useCallback(() => setEnlargedId(null), []);
  const enlarged = enlargedId ? cameras.find(c => c.id === enlargedId) ?? null : null;

  if (state.kind === 'loading') {
    return (
      <div className="flex items-center gap-2 py-6 text-[12px] text-[color:var(--muted-foreground)]">
        <Camera size={14} strokeWidth={1.5} aria-hidden="true" /> 现场画面加载中…
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <div className="flex flex-wrap items-center gap-3 py-2 text-[12px] text-[color:var(--muted-foreground)]">
        <span>{state.message}</span>
        <button type="button" onClick={reload} className="neu-btn-xs">
          <RefreshCw size={12} strokeWidth={1.5} /> 刷新
        </button>
      </div>
    );
  }

  if (state.view.status !== 'OK') {
    return (
      <div className="flex items-center gap-2 rounded-xl bg-[oklch(0.62_0.16_251_/_0.1)] px-4 py-3 text-[12px] text-[color:var(--accent-strong)]">
        <Camera size={14} strokeWidth={1.5} aria-hidden="true" /> {STATUS_COPY[state.view.status]}
      </div>
    );
  }

  const { project, note, expiresAt } = state.view;
  const cols =
    cameras.length <= 1 ? 'grid-cols-1'
      : cameras.length === 2 ? 'grid-cols-1 sm:grid-cols-2'
        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3';

  return (
    <>
      {/* 信息条：项目「编号 · 名称」、（令牌通道）发放对象、失效时刻 */}
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-[color:var(--muted-foreground)]">
        {project ? (
          <span className="inline-flex items-center gap-1.5">
            {project.projectCode ? <span className="font-mono">{project.projectCode}</span> : null}
            {project.projectCode && project.name ? <span>·</span> : null}
            {project.name ? <span>{project.name}</span> : null}
          </span>
        ) : null}
        {note ? <span>{note}</span> : null}
        {expiresAt ? <span>失效时刻：{formatExpiry(expiresAt)}</span> : null}
      </div>

      {cameras.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-[color:var(--muted-foreground)]">
          <Camera size={14} strokeWidth={1.5} aria-hidden="true" /> 暂无摄像机
        </div>
      ) : (
        <div className={`grid gap-4 ${cols}`}>
          {cameras.map(camera => (
            <CameraCard
              key={camera.id}
              camera={camera}
              source={source}
              frame={frames[camera.id]}
              offline={!!offline[camera.id]}
              onEnlarge={() => { setEnlargeTs(Date.now()); setEnlargedId(camera.id); }}
              onError={() => setOffline(prev => (prev[camera.id] ? prev : { ...prev, [camera.id]: true }))}
              onLoad={() => setOffline(prev => (prev[camera.id] ? { ...prev, [camera.id]: false } : prev))}
            />
          ))}
        </div>
      )}

      {enlarged ? <CameraLightbox camera={enlarged} source={source} initialTs={enlargeTs} onClose={closeEnlarge} /> : null}
    </>
  );
}
