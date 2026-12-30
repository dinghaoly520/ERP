'use client';

/**
 * 现场画面网格（:3007）——令牌页与监督视图共用。
 * 数据：GET /api/site-monitor/view（t 或 projectId）→ cameras（whepUrl：null=真视频桥未开放或该台未就绪）。
 * 状态：NOT_STARTED「尚未开标，画面未开放」/ ENDED「开评标已结束，画面已关闭」/ INVALID「链接已失效，请联系经办人」
 *      / LOCATION「该项目开标地点不在视频监控场所」（§11 地点闸：服务端按项目开标地点实时判定，摄像机恒空）。
 * 行为：有地址的机位走真视频（音画同步）；无地址或连接失败的机位回退 0.2 秒快照轮询（逐台错峰、互不影响）。
 *      声音默认静音，点画面开该路声音并静音其余（开新关旧）、卡片悬停出音量条；右上角放大，放大遮罩放同一画面
 *      并保留「高清抓图」（主画面一次性预览）。每 60 秒重取观看会话复验状态、换新地址——地址没变不打断画面；
 *      页签不可见断开全部连接、回到前台自动恢复；卸载清理。
 *
 * 观看接口非 200（登录失效的 401、限流 429 等）与网络异常一律落「加载失败 · 刷新」分支，不映射成「链接已失效」——
 * 那句只给接口回的状态位（令牌通道的语义，Task 6 评审）。放大遮罩沿用门户亮色蒙层惯例（红牌闸不许深色蒙层）。
 * 画面区文案不写轮询间隔、不写「自动刷新」一类的机制表达；真视频连不上时静默回退快照，不提示技术细节。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Maximize2, RefreshCw, Volume2, VolumeX, X } from 'lucide-react';
import { userFacingMessage } from '@water-erp/client';

export type SiteCameraSource = { projectId?: string; t?: string };

type ViewCamera = { id: string; name: string; sortOrder: number; whepUrl: string | null };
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
/** 观看会话复验间隔：重取状态与新的真视频地址；地址没变不打断已建立的画面 */
const VIEW_REFRESH_MS = 60_000;
/** 首帧等待窗口：应答成功后这么久还没等到第一帧，按连接失败回退快照 */
const FIRST_FRAME_TIMEOUT_MS = 8_000;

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

/** 轮询快照 <img>：接口 no-store 直出 JPEG、按时间戳穿透缓存，不走图片优化；首拍未到不渲染 */
function SnapshotImg({ source, cameraId, alt, quality, frame, onError, onLoad }: {
  source: SiteCameraSource;
  cameraId: string;
  alt: string;
  quality: 'sub' | 'main';
  frame?: number;
  onError?: () => void;
  onLoad?: () => void;
}) {
  if (frame === undefined) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- 同源接口直出的轮询快照，非静态资源
    <img
      src={snapshotSrc(source, cameraId, quality, frame)}
      alt={alt}
      className="h-full w-full object-contain"
      onError={onError}
      onLoad={onLoad}
    />
  );
}

/** 音量条：控制所在机位这一路的音量（默认 1），图标随声音开关切换；卡片悬停浮现、放大层常驻 */
function VolumeControl({ name, on, volume, onChange }: {
  name: string;
  on: boolean;
  volume: number;
  onChange: (v: number) => void;
}) {
  return (
    <span className="flex items-center gap-1.5 rounded-lg bg-[oklch(0.97_0.008_258_/_0.94)] px-2 py-1 text-[11px] font-semibold text-[color:var(--foreground)]">
      {on ? <Volume2 size={12} strokeWidth={1.5} aria-hidden="true" /> : <VolumeX size={12} strokeWidth={1.5} aria-hidden="true" />}
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={volume}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={`${name} 音量`}
        className="h-1 w-24 accent-[var(--accent)]"
      />
    </span>
  );
}

/** 单台摄像机卡片：名称行 + 16:9 画面区。
 *  有地址走真视频：默认静音，点画面开该路声音（开新关旧）、悬停出音量条、名称行右侧放大；
 *  连接失败静默回退快照轮询（快照 <img> 常驻盖上，下一拍仍能把它救回来），其余机位不受影响。
 *  无地址的机位整卡就是快照轮询（点画面放大，与升级前同款）。 */
function CameraCard({ camera, source, frame, offline, failed, stream, soundOn, soundSuppressed, volume, retryToken, onToggleSound, onVolume, onEnlarge, onError, onLoad, onStream, onLiveFail, onLiveReady }: {
  camera: ViewCamera;
  source: SiteCameraSource;
  frame?: number;
  offline: boolean;
  failed: boolean;
  stream: MediaStream | null;
  soundOn: boolean;
  soundSuppressed: boolean;
  volume: number;
  onToggleSound: (id: string) => void;
  onVolume: (id: string, v: number) => void;
  onEnlarge: () => void;
  onError: () => void;
  onLoad: () => void;
  onStream: (id: string, stream: MediaStream | null) => void;
  onLiveFail: (id: string) => void;
  onLiveReady: (id: string) => void;
  /** 复验重试轮次：变化即重连（失败格专用——地址可能没变但链路已恢复） */
  retryToken?: number;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /** 首帧等待定时器：首帧到了/连接被替换/卸载都要清 */
  const firstFrameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [started, setStarted] = useState(false);
  /** 本格连接轮次：页签不可见→断开，回到前台→按当前地址重连 */
  const [epoch, setEpoch] = useState(0);
  const live = !!camera.whepUrl;
  const whepUrl = camera.whepUrl;

  // 真视频连接（标准客户端流程，无第三方库）。依赖只有地址、机位与轮次——60 秒复验拿回同一地址时
  // 依赖不变、不打断画面；地址轮换了才会拆旧建新。失败静默回退（onLiveFail 逐格上报，网格补快照轮询）：
  // 建连阶段（发请求/应答）抛错、连接中途断开（ICE failed）、首帧超时未到三类都算失败。失败后该格由快照
  // 轮询接管，不无限自旋——恢复途径：页签切回（epoch 重连）、地址轮换、以及失败格在下一次 60 秒复验时
  // 的 retryToken 强制重试一次（桥按 owner+camera 复用同一流名，地址不变但链路可能已恢复）。
  useEffect(() => {
    if (!whepUrl) return;
    if (!isVisible()) {
      const onWake = () => { if (isVisible()) setEpoch(e => e + 1); };
      document.addEventListener('visibilitychange', onWake);
      return () => document.removeEventListener('visibilitychange', onWake);
    }
    let closed = false;
    let pc: RTCPeerConnection | null = null;
    (async () => {
      try {
        pc = new RTCPeerConnection();
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });
        pc.ontrack = (e) => {
          if (closed) return;
          const video = videoRef.current;
          if (video) video.srcObject = e.streams[0];
          onStream(camera.id, e.streams[0]);
        };
        // 应答成功≠画面能到：桥中途断开（重启/网络抖动）即刻回退快照，不让人盯着冻结画面
        pc.oniceconnectionstatechange = () => {
          if (closed || !pc || pc.iceConnectionState !== 'failed') return;
          onLiveFail(camera.id);
          pc.close();
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const res = await fetch(whepUrl, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: offer.sdp! });
        if (!res.ok) throw new Error('桥不可达');
        await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
        // 失败标记的摘除挪到首帧到达（video onLoadedData）：应答成功但轨迟迟不来，超窗按失败回退
        firstFrameTimerRef.current = setTimeout(() => {
          if (!closed) onLiveFail(camera.id);
        }, FIRST_FRAME_TIMEOUT_MS);
      } catch {
        if (!closed) onLiveFail(camera.id);
      }
    })();
    const onVisibility = () => { if (!isVisible()) setEpoch(e => e + 1); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      closed = true;
      if (firstFrameTimerRef.current) {
        clearTimeout(firstFrameTimerRef.current);
        firstFrameTimerRef.current = null;
      }
      pc?.close();
      onStream(camera.id, null);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [whepUrl, camera.id, epoch, retryToken, onStream, onLiveFail, onLiveReady]);

  // 声音三件套（默认静音、点开一路、音量条）+ ontrack 之外的流绑定兜底
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (stream) v.srcObject = stream;
    v.muted = !soundOn || soundSuppressed;
    v.volume = volume;
  }, [stream, soundOn, soundSuppressed, volume]);

  return (
    <div className="neu-card-static overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-2.5">
        <span className="min-w-0 truncate text-[12px] font-semibold text-[color:var(--foreground)]">{camera.name}</span>
        {soundOn ? (
          <Volume2 size={13} strokeWidth={1.5} className="shrink-0 text-[color:var(--accent-strong)]" aria-label="声音已开启" />
        ) : null}
        <button type="button" onClick={onEnlarge} aria-label={`放大 ${camera.name} 画面`} className="ml-auto shrink-0 cursor-zoom-in text-[color:var(--muted-foreground)] transition-colors hover:text-[color:var(--foreground)]">
          <Maximize2 size={13} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <div className="group relative aspect-video bg-[oklch(0.18_0.02_258)]">
        {live ? (
          <>
            <video
              ref={videoRef}
              muted
              playsInline
              autoPlay
              onPlaying={() => setStarted(true)}
              onLoadedData={() => {
                setStarted(true);
                onLiveReady(camera.id);
                if (firstFrameTimerRef.current) {
                  clearTimeout(firstFrameTimerRef.current);
                  firstFrameTimerRef.current = null;
                }
              }}
              className="h-full w-full object-contain"
            />
            {failed ? (
              <span className="absolute inset-0">
                <SnapshotImg source={source} cameraId={camera.id} alt={`${camera.name} 现场画面`} quality="sub" frame={frame} onError={onError} onLoad={onLoad} />
              </span>
            ) : null}
            {failed
              ? frame === undefined
                ? <PicturePlaceholder text="画面加载中…" />
                : offline
                  ? <PicturePlaceholder text="画面暂不可用" />
                  : null
              : !started
                ? <PicturePlaceholder text="画面加载中…" />
                : null}
            <button type="button" onClick={() => onToggleSound(camera.id)} aria-label={soundOn ? `关闭${camera.name}声音` : `开启${camera.name}声音`} className="absolute inset-0 h-full w-full cursor-pointer" />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-end p-2 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100">
              <VolumeControl name={camera.name} on={soundOn} volume={volume} onChange={(v) => onVolume(camera.id, v)} />
            </div>
          </>
        ) : (
          <>
            <button type="button" onClick={onEnlarge} className="block h-full w-full cursor-zoom-in" aria-label={`放大 ${camera.name} 画面`}>
              <SnapshotImg source={source} cameraId={camera.id} alt={`${camera.name} 现场画面`} quality="sub" frame={frame} onError={onError} onLoad={onLoad} />
            </button>
            {frame === undefined ? (
              <PicturePlaceholder text="画面加载中…" />
            ) : offline ? (
              <PicturePlaceholder text="画面暂不可用" />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** 全屏放大：真视频机位放同一画面（点画面开/关这一路声音）+「高清抓图」（主画面一次性预览）；
 *  快照机位维持主画面同间隔轮询。右上角 X、ESC、点击空白处关闭；抓图预览开着时 ESC 先关预览。 */
function CameraLightbox({ camera, source, live, stream, soundOn, volume, initialTs, onToggleSound, onVolume, onClose }: {
  camera: ViewCamera;
  source: SiteCameraSource;
  live: boolean;
  stream: MediaStream | null;
  soundOn: boolean;
  volume: number;
  initialTs: number;
  onToggleSound: (id: string) => void;
  onVolume: (id: string, v: number) => void;
  onClose: () => void;
}) {
  const [frame, setFrame] = useState(initialTs);
  const [offline, setOffline] = useState(false);
  /** 高清抓图的取图时刻（null=预览收起）——点击时刻定格，不随轮询走 */
  const [grabTs, setGrabTs] = useState<number | null>(null);
  const [grabOffline, setGrabOffline] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled || live || !isVisible()) return;
      const ts = Date.now();
      setFrame(ts);
    };
    const timer = setInterval(tick, POLL_MS);
    const onVisibility = () => { if (isVisible()) tick(); };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (grabTs !== null) setGrabTs(null);
      else onClose();
    };
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [live, grabTs, onClose]);

  // 同一画面：把流绑到放大层的 video 上（卡片那份照常在放，声音只从这一份出）
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (stream) v.srcObject = stream;
    v.muted = !soundOn;
    v.volume = volume;
  }, [stream, soundOn, volume]);

  return (
    <div role="dialog" aria-modal="true" aria-label={`${camera.name} 现场画面`} className="fixed inset-0 z-[100] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-[var(--background)]/60 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />
      <button type="button" onClick={onClose} className="neu-btn-xs absolute right-4 top-4" aria-label="关闭" autoFocus>
        <X size={16} strokeWidth={1.5} />
      </button>
      <div className="relative w-full max-w-[min(1280px,96vw)]">
        <div className="mb-2 flex items-center gap-3 px-1">
          <span className="text-[13px] font-semibold text-[color:var(--foreground)]">{camera.name}</span>
          <span className="text-[11px] text-[color:var(--muted-foreground)]">点击空白处关闭</span>
          {live ? (
            <span className="ml-auto flex shrink-0 items-center gap-2">
              <VolumeControl name={camera.name} on={soundOn} volume={volume} onChange={(v) => onVolume(camera.id, v)} />
              <button type="button" className="neu-btn-xs" onClick={() => { setGrabOffline(false); setGrabTs(Date.now()); }}>
                <Camera size={12} strokeWidth={1.5} /> 高清抓图
              </button>
            </span>
          ) : null}
        </div>
        <div className="relative aspect-video overflow-hidden rounded-2xl bg-[oklch(0.18_0.02_258)]">
          {live ? (
            <>
              <video ref={videoRef} muted playsInline autoPlay className="h-full w-full object-contain" />
              {!stream ? <PicturePlaceholder text="画面加载中…" /> : null}
              <button type="button" onClick={() => onToggleSound(camera.id)} aria-label={soundOn ? `关闭${camera.name}声音` : `开启${camera.name}声音`} className="absolute inset-0 h-full w-full cursor-pointer" />
            </>
          ) : (
            <>
              <SnapshotImg source={source} cameraId={camera.id} alt={`${camera.name} 现场画面`} quality="main" frame={frame} onError={() => setOffline(true)} onLoad={() => setOffline(false)} />
              {offline ? <PicturePlaceholder text="画面暂不可用" /> : null}
            </>
          )}
        </div>
      </div>

      {grabTs !== null ? (
        <div role="dialog" aria-modal="true" aria-label={`${camera.name} 高清抓图`} className="absolute inset-0 z-[110] flex items-center justify-center p-6">
          <div className="absolute inset-0 bg-[var(--background)]/70 backdrop-blur-sm" onClick={() => setGrabTs(null)} aria-hidden="true" />
          <button type="button" onClick={() => setGrabTs(null)} className="neu-btn-xs absolute right-4 top-4" aria-label="关闭高清抓图">
            <X size={16} strokeWidth={1.5} />
          </button>
          <div className="relative w-full max-w-[min(1280px,94vw)]">
            {grabOffline ? (
              <div className="flex aspect-video w-full items-center justify-center rounded-2xl bg-[oklch(0.18_0.02_258)] text-[12px] text-[oklch(0.82_0.01_258)]">画面暂不可用</div>
            ) : (
              // eslint-disable-next-line @next/next/no-img-element -- 点击时刻的一次性主画面抓图，非静态资源
              <img
                src={snapshotSrc(source, camera.id, 'main', grabTs)}
                alt={`${camera.name} 高清抓图`}
                className="max-h-[78vh] w-full rounded-2xl object-contain"
                onError={() => setGrabOffline(true)}
                onLoad={() => setGrabOffline(false)}
              />
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SiteCameraGrid({ source }: { source: SiteCameraSource }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  /** 各机最近一拍的时间戳（既是缓存穿透参数，也是「已有首拍」的标记）——只给快照轮询的机位用 */
  const [frames, setFrames] = useState<Record<string, number>>({});
  /** 各机最近一拍是否取不到画面 */
  const [offline, setOffline] = useState<Record<string, boolean>>({});
  /** 真视频连接失败的机位（回退快照轮询；复验拿到新地址会再试） */
  const [liveFailed, setLiveFailed] = useState<Record<string, boolean>>({});
  /** 复验重试轮次：key=cameraId。失败格在下一次 60 秒复验时强制重连一次（同地址也重试）——
   *  桥重启后端按 (owner,camera) 复用同一流名，地址不变但链路已恢复，靠这个轮次驱动 effect 重连 */
  const [retryTokens, setRetryTokens] = useState<Record<string, number>>({});
  /** 各机当前的画面流（放大层放同一画面） */
  const [streams, setStreams] = useState<Record<string, MediaStream | null>>({});
  /** 正在放声音的机位（开新关旧；null=全静音） */
  const [audioId, setAudioId] = useState<string | null>(null);
  /** 各机音量（音量条写入，缺省 1） */
  const [volumes, setVolumes] = useState<Record<string, number>>({});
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
        setLiveFailed({});
        setStreams({});
        setAudioId(null);
        setState({ kind: 'ready', view });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState({ kind: 'error', message: userFacingMessage(e, '现场画面加载失败') });
      });
    return () => { cancelled = true; };
  }, [query, reloadKey]);

  // 60 秒复验：重取观看会话（状态翻转、地址轮换都在这拿新值——地址没变各机不打断画面）；失败沿用当前画面，下一轮再试
  useEffect(() => {
    let cancelled = false;
    const timer = setInterval(() => {
      fetchView(query)
        .then(view => {
          if (cancelled) return;
          setState({ kind: 'ready', view });
          // 失败格借复验重试一次（地址可能未变，但桥/链路可能已恢复）
          setRetryTokens(prev => {
            const next = { ...prev };
            let changed = false;
            for (const id of Object.keys(next)) { next[id] = (next[id] ?? 0) + 1; changed = true; }
            return changed ? next : prev;
          });
        })
        .catch(() => { /* 静默：不打断正在看的画面 */ });
    }, VIEW_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [query, reloadKey]);

  const reload = useCallback(() => {
    setState({ kind: 'loading' });
    setReloadKey(k => k + 1);
  }, []);

  const view = state.kind === 'ready' ? state.view : null;
  const cameras = view?.status === 'OK' ? view.cameras : NO_CAMERAS;
  /** 快照轮询的机位：没有真视频地址的 ∪ 连接失败回退的 */
  const pollCameras = useMemo(() => cameras.filter(c => !c.whepUrl || !!liveFailed[c.id]), [cameras, liveFailed]);

  // 快照轮询：每台独立定时器，首拍按序错峰；页签不可见时跳过，回到前台立即补一拍；卸载清干净
  useEffect(() => {
    if (pollCameras.length === 0) return;
    let cancelled = false;
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    const intervals: ReturnType<typeof setInterval>[] = [];
    const fire = (id: string) => {
      if (cancelled || !isVisible()) return;
      const ts = Date.now();
      setFrames(prev => ({ ...prev, [id]: ts }));
    };
    pollCameras.forEach((camera, index) => {
      timeouts.push(setTimeout(() => {
        fire(camera.id);
        intervals.push(setInterval(() => fire(camera.id), POLL_MS));
      }, index * STAGGER_MS));
    });
    const onVisibility = () => { if (isVisible()) pollCameras.forEach(c => fire(c.id)); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      timeouts.forEach(clearTimeout);
      intervals.forEach(clearInterval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pollCameras]);

  const handleStream = useCallback((id: string, stream: MediaStream | null) => {
    setStreams(prev => (prev[id] === stream ? prev : { ...prev, [id]: stream }));
  }, []);
  const handleLiveFail = useCallback((id: string) => {
    setLiveFailed(prev => (prev[id] ? prev : { ...prev, [id]: true }));
    setRetryTokens(prev => (id in prev ? prev : { ...prev, [id]: 0 })); // 登记：此后每次 60 秒复验 bump 一次（强制重试）
  }, []);
  const handleLiveReady = useCallback((id: string) => {
    setLiveFailed(prev => (prev[id] ? { ...prev, [id]: false } : prev));
    setRetryTokens(prev => { if (!(id in prev)) return prev; const next = { ...prev }; delete next[id]; return next; }); // 成功即摘：不再复验重试
  }, []);
  /** 点画面开该路声音并静音其余（开新关旧）；再点同一路=关掉 */
  const toggleSound = useCallback((id: string) => {
    setAudioId(prev => (prev === id ? null : id));
  }, []);
  const handleVolume = useCallback((id: string, v: number) => {
    setVolumes(prev => (prev[id] === v ? prev : { ...prev, [id]: v }));
  }, []);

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
              failed={!!liveFailed[camera.id]}
              retryToken={retryTokens[camera.id] ?? 0}
              stream={streams[camera.id] ?? null}
              soundOn={audioId === camera.id}
              soundSuppressed={enlargedId === camera.id}
              volume={volumes[camera.id] ?? 1}
              onToggleSound={toggleSound}
              onVolume={handleVolume}
              onEnlarge={() => { setEnlargeTs(Date.now()); setEnlargedId(camera.id); }}
              onError={() => setOffline(prev => (prev[camera.id] ? prev : { ...prev, [camera.id]: true }))}
              onLoad={() => setOffline(prev => (prev[camera.id] ? { ...prev, [camera.id]: false } : prev))}
              onStream={handleStream}
              onLiveFail={handleLiveFail}
              onLiveReady={handleLiveReady}
            />
          ))}
        </div>
      )}

      {enlarged ? (
        <CameraLightbox
          camera={enlarged}
          source={source}
          live={!!enlarged.whepUrl && !liveFailed[enlarged.id]}
          stream={streams[enlarged.id] ?? null}
          soundOn={audioId === enlarged.id}
          volume={volumes[enlarged.id] ?? 1}
          initialTs={enlargeTs}
          onToggleSound={toggleSound}
          onVolume={handleVolume}
          onClose={closeEnlarge}
        />
      ) : null}
    </>
  );
}
