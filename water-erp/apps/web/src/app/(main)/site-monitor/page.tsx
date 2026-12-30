'use client';
/**
 * 现场监控管理页（:3005）——摄像机配置 / 监督链接签发吊销 / 访问记录。
 * spec：docs/superpowers/specs/2026-12-29-site-monitor-design.md §7.3
 *
 * 三段：摄像机（新增/编辑/删除/启停/连通性测试）｜签发监督链接（关联项目 + 发放对象说明 + 有效期，
 * 完整链接只在签发成功时显示一次；开标地点在监控场所的项目行带红色「视频监控」小标〔§11〕）｜
 * 已签发链接列表（状态/查看次数/最近访问，行内展开访问记录，吊销）。
 * 弹窗共用一个受控状态（摄像机表单 / 删除确认 / 吊销确认 / 签发结果互斥）——守「同一时刻至多一个 Modal」。
 * 链接失效由页面按数据判定（已吊销 ∨ 失效时刻已过），不写机制表述；失败提示一律 userFacingMessage。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  Camera,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Link2,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Save,
  ShieldBan,
  Trash2,
  Video,
  Wifi,
} from 'lucide-react';
import { Modal } from '@/components/workbench/modal';
import { SearchSelect, type SearchSelectOption } from '@/components/workbench/search-select';
import { StatusBadge } from '@/components/workbench';
import { copyToClipboard } from '@/lib/copy-to-clipboard';
import { userFacingMessage } from '@water-erp/client';
import { portalURL } from '@water-erp/config';
import { STAGE_LABEL, type WorkbenchTone } from '@water-erp/shared';
import {
  siteMonitorApi,
  type AccessLogRow,
  type CameraFormValues,
  type MonitorCameraRow,
  type MonitorProjectOption,
  type MonitorTokenRow,
} from '@/lib/api/site-monitor';

/** 有效期档位（小时）：默认 4、上限 72（spec §5.2） */
const TTL_OPTIONS = [1, 2, 4, 8, 24, 48, 72];
const DEFAULT_TTL_HOURS = 4;

/** 可监控项目的红标文案（spec §11.3；与开标地点输入框旁的「视频监控」徽标同一句、同一视觉） */
const MONITORED_BADGE_TEXT = '视频监控';

/** 访问记录动作 → 中文（后端 action：issue / revoke / view；未知名统一按「访问」） */
const ACCESS_ACTION_LABEL: Record<string, string> = { issue: '签发', revoke: '吊销', view: '观看' };

/** 摄像机地址形态（与后端 CreateCameraDto 同尺） */
const HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;

type TokenState = 'active' | 'expired' | 'revoked';
const TOKEN_STATE_META: Record<TokenState, { label: string; tone: WorkbenchTone }> = {
  active: { label: '有效', tone: 'green' },
  expired: { label: '已过期', tone: 'gray' },
  revoked: { label: '已吊销', tone: 'red' },
};

type CameraForm = {
  name: string; host: string; username: string; password: string;
  channelMain: string; channelSub: string; sortOrder: string;
};
const EMPTY_CAMERA_FORM: CameraForm = {
  name: '', host: '', username: '', password: '', channelMain: '101', channelSub: '102', sortOrder: '0',
};

type ModalState =
  | { kind: 'camera-form'; camera: MonitorCameraRow | null }
  | { kind: 'camera-delete'; camera: MonitorCameraRow }
  | { kind: 'token-revoke'; token: MonitorTokenRow }
  | { kind: 'issued'; url: string; expiresAt: string }
  | null;

type LogEntry = AccessLogRow[] | 'loading' | 'error';

function tokenState(t: MonitorTokenRow, now: number): TokenState {
  if (t.revokedAt) return 'revoked';
  if (new Date(t.expiresAt).getTime() < now) return 'expired';
  return 'active';
}

function fmtTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—';
}

function toIntOrUndefined(raw: string): number | undefined {
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function projectLabel(t: MonitorTokenRow): string {
  if (!t.projectCode && !t.projectName) return '项目已删除';
  return [t.projectCode, t.projectName].filter(Boolean).join(' · ');
}

/** 读取失败行：说明 + 刷新（「刷新」= 把数据重新读一遍，本门户按钮叫法统一） */
function ErrorRow({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="wb-alert wb-alert--danger flex flex-wrap items-center justify-between gap-3">
      <span className="flex items-center gap-2">
        <AlertCircle size={14} className="shrink-0" />
        {message}
      </span>
      <button type="button" onClick={onRetry} className="neu-btn-xs">
        <RefreshCw size={13} /> 刷新
      </button>
    </div>
  );
}

export default function SiteMonitorPage() {
  // 失效判定的「现在」：定时推进，页面久留时状态不会停在旧值
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // ── 摄像机 ──
  const [cameras, setCameras] = useState<MonitorCameraRow[] | null>(null);
  const [camerasError, setCamerasError] = useState<string | null>(null);
  const [cameraForm, setCameraForm] = useState<CameraForm>(EMPTY_CAMERA_FORM);
  const [savingCamera, setSavingCamera] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  // ── 签发表单 ──
  const [projects, setProjects] = useState<MonitorProjectOption[]>([]);
  /** 无关键词时的全量名单（最近 50 条）：搜索词清空后回到它，不重新请求 */
  const baseProjectsRef = useRef<MonitorProjectOption[]>([]);
  const [projectsSearching, setProjectsSearching] = useState(false);
  const projectSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 当前生效的搜索词（去首尾空白）：同词不重复发请求 */
  const lastProjectKeywordRef = useRef('');
  /** 搜索拍号：每次改词 / 重读全量都加一，在途请求按它判「回来的是不是最新一拍」、以及收尾能不能碰「搜索中」标记 */
  const projectSearchSeqRef = useRef(0);
  /** 已选中的项目行：名单被搜索结果换掉后仍并进选项，触发框不退化成显示主键 */
  const [pickedProject, setPickedProject] = useState<MonitorProjectOption | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState('');
  const [note, setNote] = useState('');
  const [ttlHours, setTtlHours] = useState(DEFAULT_TTL_HOURS);
  const [issuing, setIssuing] = useState(false);

  // ── 链接列表 / 访问记录 ──
  const [tokens, setTokens] = useState<MonitorTokenRow[] | null>(null);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [openLogId, setOpenLogId] = useState<string | null>(null);
  const [logs, setLogs] = useState<Record<string, LogEntry>>({});

  const [modal, setModal] = useState<ModalState>(null);

  // 三个读取器：状态写入都在 await 之后（错误横幅在读取成功时才撤），不在 effect 的同步调用链里 setState
  const loadCameras = useCallback(async () => {
    try {
      const rows = await siteMonitorApi.listCameras();
      setCameras(rows);
      setCamerasError(null);
    } catch (e) {
      setCamerasError(userFacingMessage(e, '加载失败'));
    }
  }, []);

  const loadProjects = useCallback(async () => {
    try {
      const rows = await siteMonitorApi.listProjects();
      setProjects(rows);
      baseProjectsRef.current = rows;
      // 重读全量后把搜索词归零、在途搜索作废（它们回来后既不覆盖名单，也不再碰「搜索中」标记——标记在这里清）
      lastProjectKeywordRef.current = '';
      projectSearchSeqRef.current += 1;
      setProjectsSearching(false);
      setProjectsError(null);
    } catch (e) {
      setProjectsError(userFacingMessage(e, '加载失败'));
    }
  }, []);

  /**
   * 项目选择器的服务端搜索（2026-12-29 终审修复：选择器只拿得到最近 50 条，更早的项目在客户端过滤里永远搜不到）。
   * 300ms 防抖后按关键词请求（后端 ?keyword= 按编号/名称包含匹配，仍取 50 条）；空词回到无关键词的全量名单、不发请求。
   * 结果只认「回来时仍是最新一拍」的：慢回来的旧结果不覆盖新词的名单。
   * 「搜索中」标记只由最新一拍收尾（拍号相同才清）：改词 / 清空 / 重读全量都会把拍号加一并当场清标记，
   * 旧请求的 finally 不再碰它——否则重读全量后旧请求的 finally 因拍号不符跳过清理，标记会卡在「正在搜索…」。
   */
  const searchProjects = useCallback((raw: string) => {
    const keyword = raw.trim();
    if (keyword === lastProjectKeywordRef.current) return;
    lastProjectKeywordRef.current = keyword;
    if (projectSearchTimerRef.current) clearTimeout(projectSearchTimerRef.current);
    const seq = ++projectSearchSeqRef.current;
    if (!keyword) {
      setProjectsSearching(false);
      setProjects(baseProjectsRef.current);
      return;
    }
    projectSearchTimerRef.current = setTimeout(async () => {
      if (seq !== projectSearchSeqRef.current) return;
      setProjectsSearching(true);
      try {
        const rows = await siteMonitorApi.listProjects(keyword);
        if (seq !== projectSearchSeqRef.current) return;
        setProjects(rows);
        setProjectsError(null);
      } catch (e) {
        if (seq !== projectSearchSeqRef.current) return;
        toast.error(userFacingMessage(e, '项目搜索失败'));
      } finally {
        if (seq === projectSearchSeqRef.current) setProjectsSearching(false);
      }
    }, 300);
  }, []);

  useEffect(() => () => {
    if (projectSearchTimerRef.current) clearTimeout(projectSearchTimerRef.current);
  }, []);

  const loadTokens = useCallback(async () => {
    try {
      const rows = await siteMonitorApi.listTokens();
      setTokens(rows);
      setTokensError(null);
    } catch (e) {
      setTokensError(userFacingMessage(e, '加载失败'));
    }
  }, []);

  const loadAll = useCallback(() => {
    void loadCameras();
    void loadProjects();
    void loadTokens();
  }, [loadCameras, loadProjects, loadTokens]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const fetchLog = useCallback(async (id: string) => {
    setLogs((prev) => ({ ...prev, [id]: 'loading' }));
    try {
      const rows = await siteMonitorApi.accessLog(id);
      setLogs((prev) => ({ ...prev, [id]: rows }));
    } catch (e) {
      setLogs((prev) => ({ ...prev, [id]: 'error' }));
      toast.error(userFacingMessage(e, '访问记录加载失败'));
    }
  }, []);

  const cameraNameById = useMemo(() => new Map((cameras ?? []).map((c) => [c.id, c.name])), [cameras]);
  const cameraLabel = (id: string | null) => (id == null ? '—' : cameraNameById.get(id) ?? '已删除的摄像机');

  // 已选中的项目不在当前名单里（名单被搜索结果换掉）时并进选项：触发框仍显示它的编号与名称
  // 可监控（服务端按开标地点判定）的项目行带红色「视频监控」小标——只标注，不拦选择（签发闸在服务端）
  const projectOptions = useMemo(() => {
    const list = pickedProject && !projects.some((p) => p.id === pickedProject.id) ? [pickedProject, ...projects] : projects;
    return list.map((p) => ({
      value: p.id,
      label: `${p.projectCode} · ${p.name}`,
      sub: STAGE_LABEL[p.stage] ?? '',
      badge: p.monitorable ? MONITORED_BADGE_TEXT : undefined,
    }));
  }, [projects, pickedProject]);
  const pickProject = (o: SearchSelectOption) => {
    setProjectId(o.value);
    setPickedProject((prev) => projects.find((p) => p.id === o.value) ?? (prev?.id === o.value ? prev : null));
  };
  const activeTokenCount = (tokens ?? []).filter((t) => tokenState(t, now) === 'active').length;

  // ── 摄像机操作 ──
  const openCameraForm = (camera: MonitorCameraRow | null) => {
    setCameraForm(
      camera
        ? {
            name: camera.name, host: camera.host, username: camera.username, password: '',
            channelMain: String(camera.channelMain), channelSub: String(camera.channelSub), sortOrder: String(camera.sortOrder),
          }
        : EMPTY_CAMERA_FORM,
    );
    setModal({ kind: 'camera-form', camera });
  };

  const submitCameraForm = async (editing: MonitorCameraRow | null) => {
    const name = cameraForm.name.trim();
    const host = cameraForm.host.trim();
    const username = cameraForm.username.trim();
    if (!name || !host || !username) {
      toast.error('请填写摄像机名称、地址与账号');
      return;
    }
    if (!HOST_PATTERN.test(host)) {
      toast.error('摄像机地址只能填写 IP 或主机名');
      return;
    }
    if (!editing && !cameraForm.password) {
      toast.error('请填写摄像机密码');
      return;
    }
    const payload: CameraFormValues = {
      name, host, username,
      channelMain: toIntOrUndefined(cameraForm.channelMain),
      channelSub: toIntOrUndefined(cameraForm.channelSub),
      sortOrder: toIntOrUndefined(cameraForm.sortOrder),
    };
    if (cameraForm.password) payload.password = cameraForm.password;
    setSavingCamera(true);
    try {
      if (editing) {
        await siteMonitorApi.updateCamera(editing.id, payload);
      } else {
        await siteMonitorApi.createCamera(payload);
      }
      toast.success(editing ? '摄像机已更新' : '摄像机已新增');
      setModal(null);
      await loadCameras();
    } catch (e) {
      toast.error(userFacingMessage(e, '操作失败'));
    } finally {
      setSavingCamera(false);
    }
  };

  const toggleCamera = async (camera: MonitorCameraRow) => {
    setTogglingId(camera.id);
    setCameras((prev) => (prev ?? []).map((c) => (c.id === camera.id ? { ...c, enabled: !c.enabled } : c)));
    try {
      await siteMonitorApi.updateCamera(camera.id, { enabled: !camera.enabled });
    } catch (e) {
      toast.error(userFacingMessage(e, '操作失败'));
      await loadCameras();
    } finally {
      setTogglingId(null);
    }
  };

  const testCamera = async (camera: MonitorCameraRow) => {
    setTestingId(camera.id);
    try {
      await siteMonitorApi.testCamera(camera.id);
      toast.success(`「${camera.name}」连接正常`);
    } catch (e) {
      toast.error(userFacingMessage(e, '连接失败'));
    } finally {
      setTestingId(null);
    }
  };

  const confirmDeleteCamera = async (camera: MonitorCameraRow) => {
    setDeleting(true);
    try {
      await siteMonitorApi.deleteCamera(camera.id);
      toast.success('摄像机已删除');
      setModal(null);
      await loadCameras();
    } catch (e) {
      toast.error(userFacingMessage(e, '操作失败'));
    } finally {
      setDeleting(false);
    }
  };

  // ── 签发 / 复制 / 吊销 / 访问记录 ──
  const submitIssue = async () => {
    if (!projectId) {
      toast.error('请选择关联项目');
      return;
    }
    const trimmedNote = note.trim();
    if (trimmedNote.length < 2) {
      toast.error('请填写发放对象说明');
      return;
    }
    setIssuing(true);
    try {
      const r = await siteMonitorApi.issueToken({ projectId, note: trimmedNote, ttlHours });
      setModal({ kind: 'issued', url: portalURL('bid', r.path), expiresAt: r.expiresAt });
      setProjectId('');
      setPickedProject(null);
      setNote('');
      await loadTokens();
    } catch (e) {
      toast.error(userFacingMessage(e, '签发失败'));
    } finally {
      setIssuing(false);
    }
  };

  const copyUrl = async (url: string) => {
    const ok = await copyToClipboard(url);
    if (ok) toast.success('已复制');
    else toast.error('复制失败，请手动选择复制');
  };

  const confirmRevoke = async (token: MonitorTokenRow) => {
    setRevoking(true);
    try {
      await siteMonitorApi.revokeToken(token.id);
      toast.success('链接已吊销');
      setModal(null);
      // 吊销会新增一条访问记录：直接重读——展开中的行即时带上吊销留痕，收起着的行下次展开用新缓存。
      // 不能只删缓存不重读：行仍处于展开态会停在读取态，而唯一取数入口是点击切换（评审修复 2026-12-29）
      void fetchLog(token.id);
      await loadTokens();
    } catch (e) {
      toast.error(userFacingMessage(e, '操作失败'));
    } finally {
      setRevoking(false);
    }
  };

  const toggleLog = (id: string) => {
    if (openLogId === id) {
      setOpenLogId(null);
      return;
    }
    setOpenLogId(id);
    const cached = logs[id];
    if (cached && cached !== 'error') return;
    void fetchLog(id);
  };

  return (
    <div className="space-y-5">
      {/* ══ 标题卡：图标井 + 标题 + 统计胶囊 + 刷新 / 新增 ══ */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <Radio size={17} strokeWidth={1.9} />
            </div>
            <div>
              <div className="page-hero__title">现场监控</div>
              <div className="page-hero__sub">配置开评标现场摄像机，为监督人员签发限时观看链接</div>
            </div>
          </div>
          <div className="page-hero__right">
            {cameras && <StatusBadge tone="blue">摄像机 {cameras.length} 台</StatusBadge>}
            {tokens && <StatusBadge tone={activeTokenCount > 0 ? 'green' : 'gray'}>有效链接 {activeTokenCount} 条</StatusBadge>}
            <button type="button" onClick={loadAll} className="neu-btn-soft">
              <RefreshCw size={15} /> 刷新
            </button>
            <button type="button" onClick={() => openCameraForm(null)} className="neu-btn-primary is-water !h-[38px] !px-5">
              <Plus size={15} /> 新增摄像机
            </button>
          </div>
        </div>
        <div className="page-hero__divider" />
      </div>

      {/* ══ 一、摄像机 ══ */}
      <section className="wb-panel">
        <div className="wb-panel-header">
          <div className="flex items-center gap-2">
            <Video size={16} strokeWidth={1.8} className="shrink-0 text-[var(--accent)]" />
            <h2 className="text-sm font-bold text-[var(--foreground)]">摄像机</h2>
          </div>
        </div>
        <div className="wb-panel-body space-y-3">
          {camerasError && cameras !== null && <ErrorRow message={camerasError} onRetry={loadCameras} />}
          {cameras === null ? (
            camerasError ? (
              <div className="py-6">
                <ErrorRow message={camerasError} onRetry={loadCameras} />
              </div>
            ) : (
              <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-[var(--muted-foreground)]">
                <Loader2 size={15} className="animate-spin" /> 读取摄像机中…
              </div>
            )
          ) : cameras.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-10 text-center text-[13px] text-[var(--muted-foreground)]">
              <span className="neu-icon-well flex h-11 w-11 items-center justify-center rounded-[12px]">
                <Camera size={18} strokeWidth={1.7} />
              </span>
              尚未配置摄像机，请新增后使用
            </div>
          ) : (
            cameras.map((camera) => (
              <div key={camera.id} className="neu-card-static flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
                <span className="neu-icon-well flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] text-[var(--accent)]">
                  <Camera size={16} strokeWidth={1.8} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-[var(--foreground)]">{camera.name}</span>
                    <StatusBadge tone={camera.enabled ? 'green' : 'gray'}>{camera.enabled ? '已启用' : '已停用'}</StatusBadge>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--muted-foreground)]">
                    <span>
                      地址 <span className="font-mono text-[var(--foreground)]">{camera.host}</span>
                    </span>
                    <span>
                      账号 <span className="font-mono text-[var(--foreground)]">{camera.username}</span>
                    </span>
                    <span>
                      主码流通道 <span className="font-mono tabular-nums text-[var(--foreground)]">{camera.channelMain}</span>
                      {' · '}
                      子码流通道 <span className="font-mono tabular-nums text-[var(--foreground)]">{camera.channelSub}</span>
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={camera.enabled}
                    aria-label={camera.enabled ? '停用摄像机' : '启用摄像机'}
                    title={camera.enabled ? '停用' : '启用'}
                    data-on={camera.enabled}
                    disabled={togglingId === camera.id}
                    onClick={() => void toggleCamera(camera)}
                    className="neu-toggle"
                  >
                    <span className="neu-toggle__knob" />
                  </button>
                  <button type="button" onClick={() => void testCamera(camera)} disabled={testingId === camera.id} className="neu-btn-xs">
                    {testingId === camera.id ? <Loader2 size={13} className="animate-spin" /> : <Wifi size={13} />}
                    {testingId === camera.id ? '测试中…' : '测试'}
                  </button>
                  <button type="button" onClick={() => openCameraForm(camera)} className="neu-btn-xs">
                    <Pencil size={13} /> 编辑
                  </button>
                  <button type="button" onClick={() => setModal({ kind: 'camera-delete', camera })} className="neu-btn-xs is-danger">
                    <Trash2 size={13} /> 删除
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* ══ 二、签发监督链接 ══ */}
      <section className="wb-panel">
        <div className="wb-panel-header">
          <div className="flex items-center gap-2">
            <Link2 size={16} strokeWidth={1.8} className="shrink-0 text-[var(--accent)]" />
            <h2 className="text-sm font-bold text-[var(--foreground)]">签发监督链接</h2>
          </div>
        </div>
        <div className="wb-panel-body">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-[2fr_2fr_160px_auto] xl:items-end">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">关联项目</span>
              <SearchSelect
                options={projectOptions}
                value={projectId}
                onPick={pickProject}
                onSearch={searchProjects}
                placeholder="选择项目"
                searchPlaceholder="搜索编号或名称"
                emptyText={projectsSearching ? '正在搜索…' : projectsError ? '项目加载失败' : '没有匹配的项目'}
                ariaLabel="关联项目"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">发放对象说明</span>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="例如：集团纪检监察组、项目监督人员"
                maxLength={60}
                className="workbench-input w-full"
              />
            </label>
            <label className="block md:max-w-[190px]">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">有效期</span>
              <SearchSelect
                compact
                options={TTL_OPTIONS.map((h) => ({ value: String(h), label: `${h} 小时` }))}
                value={String(ttlHours)}
                onPick={(o) => setTtlHours(Number(o.value))}
                placeholder="选择有效期"
                ariaLabel="有效期"
              />
            </label>
            <button
              type="button"
              onClick={() => void submitIssue()}
              disabled={issuing || !!projectsError}
              className="neu-btn-primary is-water !h-[40px] justify-center px-5"
            >
              {issuing ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} />}
              {issuing ? '签发中…' : '签发链接'}
            </button>
          </div>
          <div className="mt-3 space-y-2">
            {projectsError && <ErrorRow message={projectsError} onRetry={loadProjects} />}
            <p className="text-xs leading-5 text-[var(--muted-foreground)]">
              链接在关联项目开标后生效，到达失效时刻或评标结束后不可再观看；完整链接只在签发成功时显示一次，请及时复制转交。
            </p>
          </div>
        </div>
      </section>

      {/* ══ 三、已签发的监督链接 ══ */}
      <section className="neu-table-card">
        <div className="neu-table-card-header flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Link2 size={16} strokeWidth={1.8} className="shrink-0 text-[var(--accent)]" />
            <h2 className="text-sm font-bold text-[var(--foreground)]">已签发的监督链接</h2>
            {tokens && <span className="text-xs text-[var(--muted-foreground)]">最近 {tokens.length} 条</span>}
          </div>
          <button type="button" onClick={loadTokens} className="neu-btn-xs">
            <RefreshCw size={13} /> 刷新
          </button>
        </div>
        {tokensError && tokens !== null && (
          <div className="mx-5 mb-3">
            <ErrorRow message={tokensError} onRetry={loadTokens} />
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="neu-table w-full min-w-[960px]">
            <thead>
              <tr>
                <th className="text-left">发放对象</th>
                <th className="text-left">关联项目</th>
                <th>经办人</th>
                <th>失效时刻</th>
                <th>状态</th>
                <th>查看次数</th>
                <th>最近访问</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {tokens === null ? (
                <tr>
                  <td colSpan={8} className="py-10">
                    {tokensError ? (
                      <div className="mx-auto max-w-[420px]">
                        <ErrorRow message={tokensError} onRetry={loadTokens} />
                      </div>
                    ) : (
                      <div className="flex items-center justify-center gap-2 text-[13px] text-[var(--muted-foreground)]">
                        <Loader2 size={15} className="animate-spin" /> 读取链接中…
                      </div>
                    )}
                  </td>
                </tr>
              ) : tokens.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-sm text-[var(--muted-foreground)]">尚未签发监督链接</td>
                </tr>
              ) : (
                tokens.flatMap((t) => {
                  const state = tokenState(t, now);
                  const meta = TOKEN_STATE_META[state];
                  const open = openLogId === t.id;
                  const log = logs[t.id];
                  return [
                    <tr key={t.id} data-selected={open ? 'true' : undefined}>
                      <td className="text-left">
                        <div className="font-medium">{t.note}</div>
                      </td>
                      <td className="text-left">
                        <div className="font-mono text-xs">{projectLabel(t)}</div>
                      </td>
                      <td>{t.createdByName || '—'}</td>
                      <td className="tabular-nums">{fmtTime(t.expiresAt)}</td>
                      <td>
                        <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                      </td>
                      <td className="tabular-nums">{t.viewCount}</td>
                      <td className="tabular-nums">{fmtTime(t.lastViewAt)}</td>
                      <td>
                        <div className="flex items-center justify-center gap-2">
                          <button
                            type="button"
                            className="neu-btn-xs"
                            aria-expanded={open}
                            onClick={() => toggleLog(t.id)}
                          >
                            {open ? <ChevronUp size={13} /> : <ChevronDown size={13} />} 访问记录
                          </button>
                          {state === 'active' && (
                            <button type="button" className="neu-btn-xs is-danger" onClick={() => setModal({ kind: 'token-revoke', token: t })}>
                              <ShieldBan size={13} /> 吊销
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>,
                    open && (
                      <tr key={`${t.id}-log`}>
                        <td colSpan={8} className="!py-3">
                          <div className="neu-pre rounded-[10px] px-4 py-3">
                            {log === 'loading' || log === undefined ? (
                              <div className="flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
                                <Loader2 size={13} className="animate-spin" /> 读取访问记录中…
                              </div>
                            ) : log === 'error' ? (
                              <ErrorRow message="访问记录加载失败" onRetry={() => void fetchLog(t.id)} />
                            ) : log.length === 0 ? (
                              <div className="text-xs text-[var(--muted-foreground)]">暂无访问记录</div>
                            ) : (
                              <table className="w-full text-xs">
                                <thead>
                                  <tr className="text-[var(--muted-foreground)]">
                                    <th className="pb-2 pr-4 text-left font-semibold">时间</th>
                                    <th className="pb-2 pr-4 text-left font-semibold">动作</th>
                                    <th className="pb-2 pr-4 text-left font-semibold">摄像机</th>
                                    <th className="pb-2 text-left font-semibold">来源地址</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {log.map((r) => (
                                    <tr key={r.id}>
                                      <td className="py-1 pr-4 tabular-nums">{fmtTime(r.createdAt)}</td>
                                      <td className="py-1 pr-4">{ACCESS_ACTION_LABEL[r.action] ?? '访问'}</td>
                                      <td className="py-1 pr-4">{cameraLabel(r.cameraId)}</td>
                                      <td className="py-1 font-mono">{r.ip || '—'}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            )}
                          </div>
                        </td>
                      </tr>
                    ),
                  ];
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* ══ 弹窗：摄像机表单 / 删除确认 / 吊销确认 / 签发结果（互斥） ══ */}
      {modal?.kind === 'camera-form' && (
        <Modal
          open
          onClose={() => setModal(null)}
          closeOnBackdrop={!savingCamera}
          closeOnEsc={!savingCamera}
          size="md"
          icon={<Camera size={14} strokeWidth={1.9} />}
          title={modal.camera ? '编辑摄像机' : '新增摄像机'}
          description="填写摄像机的连接信息，用于开评标现场画面"
          footer={
            <>
              <button type="button" className="neu-btn-soft is-porcelain" onClick={() => setModal(null)} disabled={savingCamera}>
                取消
              </button>
              <button type="button" className="neu-btn-primary is-water !h-[38px]" onClick={() => void submitCameraForm(modal.camera)} disabled={savingCamera}>
                {savingCamera ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                {savingCamera ? '保存中…' : '保存'}
              </button>
            </>
          }
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">名称</span>
              <input
                type="text"
                value={cameraForm.name}
                onChange={(e) => setCameraForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="例如：开标室一号机"
                maxLength={60}
                className="workbench-input w-full"
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">地址</span>
              <input
                type="text"
                value={cameraForm.host}
                onChange={(e) => setCameraForm((f) => ({ ...f, host: e.target.value }))}
                placeholder="IP 或主机名，例如 192.168.1.100"
                maxLength={60}
                className="workbench-input w-full font-mono"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">账号</span>
              <input
                type="text"
                value={cameraForm.username}
                onChange={(e) => setCameraForm((f) => ({ ...f, username: e.target.value }))}
                autoComplete="off"
                maxLength={60}
                className="workbench-input w-full font-mono"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">密码</span>
              <input
                type="password"
                value={modal.camera ? '********' : cameraForm.password}
                onChange={(e) => setCameraForm((f) => ({ ...f, password: e.target.value }))}
                disabled={!!modal.camera}
                autoComplete="new-password"
                placeholder={modal.camera ? undefined : '摄像机登录密码'}
                maxLength={64}
                className="workbench-input w-full font-mono disabled:opacity-60"
              />
              {modal.camera ? (
                <span className="mt-1 block text-xs text-[var(--muted-foreground)]">编辑不可改密码；如需更换请删除后重新添加</span>
              ) : null}
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">主码流通道</span>
              <input
                type="text"
                inputMode="numeric"
                value={cameraForm.channelMain}
                onChange={(e) => setCameraForm((f) => ({ ...f, channelMain: e.target.value }))}
                className="workbench-input w-full font-mono"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">子码流通道</span>
              <input
                type="text"
                inputMode="numeric"
                value={cameraForm.channelSub}
                onChange={(e) => setCameraForm((f) => ({ ...f, channelSub: e.target.value }))}
                className="workbench-input w-full font-mono"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--muted-foreground)]">排序</span>
              <input
                type="text"
                inputMode="numeric"
                value={cameraForm.sortOrder}
                onChange={(e) => setCameraForm((f) => ({ ...f, sortOrder: e.target.value }))}
                className="workbench-input w-full font-mono"
              />
            </label>
          </div>
        </Modal>
      )}

      {modal?.kind === 'camera-delete' && (
        <Modal
          open
          compact
          size="sm"
          onClose={() => setModal(null)}
          closeOnBackdrop={!deleting}
          closeOnEsc={!deleting}
          icon={<Camera size={14} strokeWidth={1.9} />}
          title="删除摄像机"
          footer={
            <>
              <button type="button" className="neu-btn-soft is-porcelain" onClick={() => setModal(null)} disabled={deleting}>
                取消
              </button>
              <button type="button" className="neu-btn-primary is-water is-danger !h-[38px]" onClick={() => void confirmDeleteCamera(modal.camera)} disabled={deleting}>
                {deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                {deleting ? '删除中…' : '确认删除'}
              </button>
            </>
          }
        >
          <p className="text-sm leading-relaxed text-[var(--foreground)]">
            删除后不可恢复。已签发的监督链接将不再显示这台摄像机的画面。
          </p>
          <div className="neu-pre flex items-center gap-2.5 rounded-[10px] px-3 py-2.5">
            <Camera size={14} className="shrink-0 text-[var(--muted-foreground)]" />
            <span className="font-semibold text-[var(--foreground)]">{modal.camera.name}</span>
            <span className="font-mono text-xs text-[var(--muted-foreground)]">{modal.camera.host}</span>
          </div>
        </Modal>
      )}

      {modal?.kind === 'token-revoke' && (
        <Modal
          open
          compact
          size="sm"
          onClose={() => setModal(null)}
          closeOnBackdrop={!revoking}
          closeOnEsc={!revoking}
          icon={<Link2 size={14} strokeWidth={1.9} />}
          title="吊销监督链接"
          footer={
            <>
              <button type="button" className="neu-btn-soft is-porcelain" onClick={() => setModal(null)} disabled={revoking}>
                取消
              </button>
              <button type="button" className="neu-btn-primary is-water is-danger !h-[38px]" onClick={() => void confirmRevoke(modal.token)} disabled={revoking}>
                {revoking ? <Loader2 size={14} className="animate-spin" /> : <ShieldBan size={14} />}
                {revoking ? '吊销中…' : '确认吊销'}
              </button>
            </>
          }
        >
          <p className="text-sm leading-relaxed text-[var(--foreground)]">
            吊销后持有该链接的人员将无法继续观看，且不可恢复。
          </p>
          <div className="neu-pre rounded-[10px] px-3 py-2.5 text-xs">
            <div className="text-sm font-semibold text-[var(--foreground)]">{modal.token.note}</div>
            <div className="mt-1 text-[var(--muted-foreground)]">
              {projectLabel(modal.token)} · 失效时刻 <span className="tabular-nums">{fmtTime(modal.token.expiresAt)}</span>
            </div>
          </div>
        </Modal>
      )}

      {modal?.kind === 'issued' && (
        <Modal
          open
          size="md"
          onClose={() => setModal(null)}
          closeOnBackdrop={false}
          icon={<Link2 size={14} strokeWidth={1.9} />}
          title="监督链接已签发"
          description="链接仅此一次显示，请立即复制保存"
          footer={
            <>
              <button type="button" className="neu-btn-soft is-porcelain" onClick={() => setModal(null)}>
                关闭
              </button>
              <button type="button" className="neu-btn-primary is-water !h-[38px]" onClick={() => void copyUrl(modal.url)}>
                <ClipboardCopy size={14} /> 复制链接
              </button>
            </>
          }
        >
          <div className="neu-pre flex items-center gap-2.5 rounded-[10px] px-3 py-2.5">
            <Link2 size={14} className="shrink-0 text-[var(--muted-foreground)]" />
            <span className="min-w-0 flex-1 break-all font-mono text-xs leading-5 text-[var(--foreground)]">{modal.url}</span>
            <button type="button" className="neu-btn-xs shrink-0" onClick={() => void copyUrl(modal.url)}>
              <ClipboardCopy size={13} /> 复制
            </button>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            <dt className="text-[var(--muted-foreground)]">失效时刻</dt>
            <dd className="tabular-nums text-[var(--foreground)]">{fmtTime(modal.expiresAt)}</dd>
          </dl>
        </Modal>
      )}
    </div>
  );
}
