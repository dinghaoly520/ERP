'use client';

/**
 * 采购台账「历史数据导入」向导（2026-11-30，spec
 * docs/superpowers/specs/2026-11-30-ledger-history-import-design.md）：
 * 选文件夹 → 确定采购方式 + AI 字段草稿 → 归集工作窗口（拖拽调整）→ 逐步骤确认 →
 * 执行（建项→回填→逐文件挂阶段→归档落台账行）。单次会话一个项目；文件在工作窗口期
 * 只留浏览器（提交才上传，零服务端孤儿）；草稿不接 UserDraft（File 不可序列化，
 * 跨设备恢复无意义——刷新即重来，beforeunload 兜底提醒）。
 * 三项用户裁定（2026-11-30）：导入完成直接归档；未归集文件排除并明示；放弃自动删除半成品。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Check, ChevronLeft, ChevronRight, Eye, FolderOpen, Loader2, RefreshCw, Search, Undo2, X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Modal, NeuSelect, DatetimeInput } from '@/components/workbench';
import { useConfirm } from '@/components/workbench/use-confirm';
import { UploadProgressRow } from '@/components/upload/upload-progress-row';
import { FilePreviewPane } from '@/components/projects/file-preview-pane';
import {
  PROCUREMENT_CATEGORY_OPTIONS, PROCUREMENT_METHODS, PROCUREMENT_METHOD_STAGES,
  type ProcurementMethod, type ProjectWorkflowStageKey, type StageConfig,
} from '@/lib/types/project-management';
import { classifyFileStage, isJunkPath, isSupportedExtension } from '@/lib/procurement-import/stage-classify';
import {
  analyzeProjectManagementItem, applyImportFields, completeProjectManagementItem,
  createProjectManagementItem, deleteProjectAttachment, deleteProjectPermanently,
  extractImportFields, terminateProject, uploadProjectStageAttachment,
} from '@/lib/api/project-management';
import type { ProjectDetailAnalysis, ProjectManagementAttachment } from '@/lib/types/project-management';

type Step = 'folder' | 'method' | 'organize' | 'confirm' | 'apply';

type ImportFile = {
  id: string; // 相对路径（同文件夹内天然唯一）
  relPath: string;
  name: string;
  size: number;
  file: File;
};

/** 字段面（表单态全字符串，载荷时再转数字）——键集 = 创建承载字段 ∪ 回填端点字段。
 *  年度预算标识与采购组织形式不采集（2026-11-30 用户裁定：向导删两控件），载荷恒定值见 runApply。 */
type FieldValues = {
  requesterName: string;
  requesterDepartment: string;
  procurementTitle: string;
  procurementCategory: string;
  budgetAmount: string;
  projectReason: string;
  supplierRequirements: string;
  initiationDate: string;
  evaluationMethod: string;
  expertInfo: string;
  biddingUnits: string;
  invitedSuppliers: string;
  awardedSupplier: string;
  contractAmount: string;
  contractNumber: string;
  projectOverview: string;
  bidOpeningTime: string;
  paymentPerformance: string;
  implementerName: string;
  procurementDate: string;
};

const EMPTY_FIELDS: FieldValues = {
  requesterName: '', requesterDepartment: '', procurementTitle: '', procurementCategory: '',
  budgetAmount: '', projectReason: '', supplierRequirements: '',
  initiationDate: '', evaluationMethod: '', expertInfo: '', biddingUnits: '', invitedSuppliers: '',
  awardedSupplier: '', contractAmount: '', contractNumber: '', projectOverview: '', bidOpeningTime: '',
  paymentPerformance: '', implementerName: '', procurementDate: '',
};

type FieldDef = {
  key: keyof FieldValues;
  label: string;
  kind: 'text' | 'textarea' | 'date' | 'number' | 'select' | 'datetime' | 'supplierList' | 'expertList';
  placeholder?: string;
};

/** 确认阶段的「步骤 → 相关字段」分组（展示分组；全部写 PMI 行，非步骤行）。
 *  标签保持短名（对齐定宽标签列），格式口径放 placeholder。 */
const STAGE_FIELD_GROUPS: Record<string, FieldDef[]> = {
  PROCUREMENT_DEMAND: [
    { key: 'procurementCategory', label: '采购类别', kind: 'select' },
    { key: 'supplierRequirements', label: '对供方要求', kind: 'textarea' },
  ],
  INITIATION: [
    { key: 'requesterName', label: '申请人', kind: 'text' },
    { key: 'requesterDepartment', label: '申请部门', kind: 'text' },
    { key: 'initiationDate', label: '立项日期', kind: 'date' },
    { key: 'budgetAmount', label: '预算金额（元）', kind: 'number' },
    { key: 'projectReason', label: '立项事由', kind: 'textarea' },
  ],
  TENDER_DOCUMENT: [
    { key: 'evaluationMethod', label: '评审办法', kind: 'text' },
    // 开标时间（2026-11-30 用户要求）：招标文件载明，确认 03 时即可填写——与开标评标步
    // 共用同一字段（写 PMI 行 bidOpeningTime），两处编辑同值；时间选择器同项目管理
    { key: 'bidOpeningTime', label: '开标时间', kind: 'datetime' },
    { key: 'projectOverview', label: '项目概况', kind: 'textarea' },
  ],
  // 供应商名单按方式族拆位（2026-11-30 用户裁定）：邀请招标/直接采购有「供应商邀请」
  // 步骤→受邀供应商（invitedSuppliers）；其余方式有「公告公示」步骤→参与供应商
  // （biddingUnits）——两组步骤互斥存在，无需按方式分支
  PUBLIC_ANNOUNCEMENT: [
    { key: 'biddingUnits', label: '参与供应商', kind: 'supplierList' },
  ],
  SUPPLIER_INVITATION: [
    { key: 'invitedSuppliers', label: '受邀供应商', kind: 'supplierList' },
  ],
  EXPERT_SELECTION: [
    { key: 'expertInfo', label: '评审专家名单', kind: 'expertList' },
  ],
  BID_EVALUATION: [
    { key: 'bidOpeningTime', label: '开标时间', kind: 'datetime' },
  ],
  AWARD_DECISION: [
    { key: 'awardedSupplier', label: '中标供应商', kind: 'text' },
    { key: 'procurementDate', label: '成交日期', kind: 'date' },
  ],
  CONTRACT: [
    { key: 'contractNumber', label: '合同编号', kind: 'text' },
    { key: 'contractAmount', label: '合同金额（元）', kind: 'number' },
    { key: 'implementerName', label: '实施负责人', kind: 'text' },
    { key: 'paymentPerformance', label: '付款履约要点', kind: 'textarea' },
  ],
  DIRECT_PURCHASE_FILING: [],
};

/** 识别文件候选的解析扩展名（document-parser 支持 docx/doc/pdf/图片 OCR） */
const PARSEABLE_EXT = /\.(docx?|pdf|jpe?g|png)$/i;

/** 识别候选优先级：采购文件 > 合同 > 立项审批 > 中标成交 > 公告（先命中先小） */
const candidatePriority = (relPath: string) => {
  const s = relPath.toLowerCase();
  if (/(招标文件|采购文件|谈判文件|询比|竞价)/.test(s)) return 0;
  if (/(合同|协议)/.test(s)) return 1;
  if (/(立项|审批|请示)/.test(s)) return 2;
  if (/(中标|成交|定标)/.test(s)) return 3;
  if (/(公告|公示)/.test(s)) return 4;
  return 9;
};

/** 五步导航（2026-11-30 排版优化：向导内容区顶部步骤条，公告向导进度条范式变体） */
const STEP_LABELS: Array<{ key: Step; label: string }> = [
  { key: 'folder', label: '选择文件夹' },
  { key: 'method', label: '方式与识别' },
  { key: 'organize', label: '归集文件' },
  { key: 'confirm', label: '逐步确认' },
  { key: 'apply', label: '执行导入' },
];

/** 相对路径 → 展示用目录（去根目录与文件名；根名与文件名在列表中重复占宽，2026-11-30 实录） */
const displayDirOf = (relPath: string) => relPath.split('/').slice(1, -1).join('/');

/* ── 名单行编辑器（2026-11-30 用户裁定：供应商/专家不用文本框，表格增减行输入）──
 * 存储口径不变（供应商=顿号分隔串、专家=每行「姓名|公司|专业|职称|角色」），编辑面本地
 * 行态、变更即序列化上行。须为模块级组件：定义在向导内部会随每渲染重建类型致输入态丢失。 */

const parseSupplierRows = (value: string): string[] =>
  value === '' ? [] : value.split(/[、，,;；\n]/).map((s) => s.trim());

function SupplierRowsEditor({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const [rows, setRows] = useState<string[]>(() => parseSupplierRows(value));
  const push = (next: string[]) => { setRows(next); onChange(next.join('、')); };
  return (
    <div className="space-y-1.5">
      {rows.length === 0 && (
        <div className="rounded-[10px] border border-dashed px-3 py-2.5 text-center text-[11px] text-[color:var(--muted-foreground)]/70"
          style={{ borderColor: 'oklch(0.7 0.03 258 / 0.4)' }}>
          尚无{label}
        </div>
      )}
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[9px] font-bold text-white tabular-nums"
            style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))' }}>{i + 1}</span>
          <input
            type="text"
            value={r}
            onChange={(e) => push(rows.map((x, j) => (j === i ? e.target.value : x)))}
            placeholder={`${label}名称`}
            className="workbench-input workbench-input-sm min-w-0 flex-1"
          />
          <button type="button" className="neu-btn-xs !p-1.5" title={`删除第 ${i + 1} 行`}
            onClick={() => push(rows.filter((_, j) => j !== i))}>
            <X size={12} />
          </button>
        </div>
      ))}
      <button type="button" className="neu-btn-soft !h-7 !px-2.5 text-xs" onClick={() => push([...rows, ''])}>
        添加{label}
      </button>
    </div>
  );
}

type ExpertRow = [string, string, string, string, string]; // 姓名|公司|专业|职称|角色

const parseExpertRows = (value: string): ExpertRow[] =>
  value.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const p = line.split('|');
    return [p[0]?.trim() ?? '', p[1]?.trim() ?? '', p[2]?.trim() ?? '', p[3]?.trim() ?? '', p[4]?.trim() ?? ''];
  });

/** 角色存储值 ⇄ 下拉短名（存储口径与名册写端一致：正选·组长/正选/候补/需求方代表） */
const EXPERT_ROLE_STORE: Array<{ store: string; short: string }> = [
  { store: '正选·组长', short: '组长' },
  { store: '正选', short: '正选' },
  { store: '候补', short: '候补' },
  { store: '需求方代表', short: '需求方代表' },
];

function ExpertRowsEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [rows, setRows] = useState<ExpertRow[]>(() => parseExpertRows(value));
  const push = (next: ExpertRow[]) => {
    setRows(next);
    onChange(next.map((r) => r.map((c) => c.trim()).join('|')).join('\n'));
  };
  const update = (i: number, col: number, v: string) =>
    push(rows.map((r, j) => (j === i ? r.map((c, k) => (k === col ? v : c)) as ExpertRow : r)));
  return (
    <div className="space-y-1.5">
      <div className="grid items-center gap-2 text-[10px] font-semibold text-[color:var(--muted-foreground)]"
        style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1fr) 92px 30px' }}>
        <span>姓名</span><span>公司</span><span>专业</span><span>职称</span><span>角色</span><span />
      </div>
      {rows.length === 0 && (
        <div className="rounded-[10px] border border-dashed px-3 py-2.5 text-center text-[11px] text-[color:var(--muted-foreground)]/70"
          style={{ borderColor: 'oklch(0.7 0.03 258 / 0.4)' }}>
          尚无专家
        </div>
      )}
      {rows.map((r, i) => (
        <div key={i} className="grid items-center gap-2"
          style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1fr) 92px 30px' }}>
          <input type="text" value={r[0]} onChange={(e) => update(i, 0, e.target.value)} placeholder="姓名" className="workbench-input workbench-input-sm min-w-0" />
          <input type="text" value={r[1]} onChange={(e) => update(i, 1, e.target.value)} placeholder="所属公司" className="workbench-input workbench-input-sm min-w-0" />
          <input type="text" value={r[2]} onChange={(e) => update(i, 2, e.target.value)} placeholder="专业" className="workbench-input workbench-input-sm min-w-0" />
          <input type="text" value={r[3]} onChange={(e) => update(i, 3, e.target.value)} placeholder="职称" className="workbench-input workbench-input-sm min-w-0" />
          <NeuSelect
            value={EXPERT_ROLE_STORE.find((o) => o.store === r[4])?.short ?? r[4] ?? ''}
            onChange={(e) => {
              const short = e.target.value;
              const store = EXPERT_ROLE_STORE.find((o) => o.short === short)?.store ?? short;
              update(i, 4, store);
            }}
            className="min-w-0"
          >
            <option value="">未选</option>
            {EXPERT_ROLE_STORE.map((o) => <option key={o.store} value={o.short}>{o.short}</option>)}
            {/* 存量角色不在标准集（如历史自由文本）——按原值出选项，不静默改写 */}
            {r[4] && !EXPERT_ROLE_STORE.some((o) => o.store === r[4]) && <option value={r[4]}>{r[4]}</option>}
          </NeuSelect>
          <button type="button" className="neu-btn-xs justify-self-end !p-1.5" title={`删除第 ${i + 1} 行`}
            onClick={() => push(rows.filter((_, j) => j !== i))}>
            <X size={12} />
          </button>
        </div>
      ))}
      <button type="button" className="neu-btn-soft !h-7 !px-2.5 text-xs"
        onClick={() => push([...rows, ['', '', '', '', '正选']])}>
        添加专家
      </button>
    </div>
  );
}

const fmtSize = (n: number) =>
  n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;

export function HistoryImportWizard({
  open, onClose, onImported,
}: {
  open: boolean;
  onClose: () => void;
  /** 导入成功后回调（父页刷新台账列表） */
  onImported?: () => void;
}) {
  const { dialog: confirmDialog, confirm } = useConfirm({ mountToBody: true });

  const [step, setStep] = useState<Step>('folder');
  const [files, setFiles] = useState<ImportFile[]>([]);
  const [skippedCount, setSkippedCount] = useState({ junk: 0, unsupported: 0 });
  const [rootName, setRootName] = useState('');

  const [method, setMethod] = useState<ProcurementMethod | null>(null);
  const [aiMethod, setAiMethod] = useState<string | null>(null);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([]);
  const [extracting, setExtracting] = useState<{ stage: 'upload'; pct: number } | { stage: 'analyzing'; startedAt: number } | null>(null);
  const [extractionSources, setExtractionSources] = useState<string[] | null>(null);
  const [fields, setFields] = useState<FieldValues>(EMPTY_FIELDS);

  const [assignments, setAssignments] = useState<Record<string, string | null>>({});
  const [poolSearch, setPoolSearch] = useState('');
  const [poolChecked, setPoolChecked] = useState<Set<string>>(new Set());
  const [dragOver, setDragOver] = useState<string | null>(null); // 'pool' | stageKey

  const [activeConfirmStage, setActiveConfirmStage] = useState<string | null>(null);
  const [confirmedStages, setConfirmedStages] = useState<Set<string>>(new Set());

  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);

  // 准备期状态（建项→回填→上传，进入第 4 步即执行——阶段分析要求附件已落库）
  const [prepPhase, setPrepPhase] = useState<'idle' | 'creating' | 'fields' | 'uploading' | 'ready' | 'stale' | 'failed'>('idle');
  const [prepFailedPhase, setPrepFailedPhase] = useState<'creating' | 'fields' | 'uploading' | null>(null);
  const [prepError, setPrepError] = useState<string | null>(null);
  const [uploadRows, setUploadRows] = useState<Array<{ id: string; name: string; stageLabel: string; state: 'pending' | 'uploading' | 'done' | 'failed'; pct: number }>>([]);
  const [createdProject, setCreatedProject] = useState<{ id: string; projectCode?: string | null; title?: string | null } | null>(null);
  const createdRef = useRef(false);
  const applyingRef = useRef(false);
  const [aborting, setAborting] = useState(false);
  // 已上传附件台账（fileId → 服务端落位）：确认步移回/改归属时对账（删旧附件/补传新位）
  const uploadStateRef = useRef<Record<string, { stageKey: string; attachmentId: string; name: string }>>({});
  // 各步骤 AI 分析（项目管理同款：POST /analyze?stageKey= 的 fileAnalyses 逐文件摘要）
  const [stageAnalysis, setStageAnalysis] = useState<Record<string, { status: 'loading' | 'done' | 'failed'; data?: ProjectDetailAnalysis; error?: string }>>({});

  // 归档期状态（第 5 步：写最终字段 + 完成归档）
  const [archivePhase, setArchivePhase] = useState<'idle' | 'fields' | 'completing' | 'done' | 'failed'>('idle');
  const [archiveFailedAt, setArchiveFailedAt] = useState<'fields' | 'completing' | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  const stages: StageConfig[] = useMemo(
    () => (method ? PROCUREMENT_METHOD_STAGES[method] : []),
    [method],
  );
  const methodStageKeys = useMemo(() => stages.map((s) => s.key), [stages]);

  const assignedCount = useMemo(
    () => files.filter((f) => assignments[f.id]).length,
    [files, assignments],
  );
  const poolFiles = useMemo(
    () => files.filter((f) => !assignments[f.id]),
    [files, assignments],
  );
  const filesOfStage = (stageKey: string) => files.filter((f) => assignments[f.id] === stageKey);

  // 离开页面提醒（文件在浏览器内存，刷新即全丢——D6 裁定；组件由父级条件挂载，
  // 打开即全新会话，无需 open 重置效应）
  useEffect(() => {
    if (step === 'folder' || archivePhase === 'done') return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [step, archivePhase]);

  // 识别阶段计时（每秒走表）：识别无真实百分比，计时让「还在跑」可感知
  const [analysisElapsed, setAnalysisElapsed] = useState(0);
  useEffect(() => {
    if (extracting?.stage !== 'analyzing') return;
    const startedAt = (extracting as { stage: 'analyzing'; startedAt: number }).startedAt;
    const timer = setInterval(() => {
      setAnalysisElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [extracting]);

  const closePreview = () => {
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };
  const openPreview = (f: ImportFile) => {
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview({ name: f.name, url: URL.createObjectURL(f.file) });
  };

  const handleFolderPicked = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const kept: ImportFile[] = [];
    let junk = 0; let unsupported = 0; let firstSeg = '';
    for (const file of Array.from(list)) {
      const rel = file.webkitRelativePath || file.name;
      const segs = rel.split('/');
      if (!firstSeg && segs.length > 1) firstSeg = segs[0];
      if (isJunkPath(rel)) { junk += 1; continue; }
      if (!isSupportedExtension(file.name)) { unsupported += 1; continue; }
      kept.push({ id: rel, relPath: rel, name: file.name, size: file.size, file });
    }
    setFiles(kept);
    setSkippedCount({ junk, unsupported });
    setRootName(firstSeg);
    // 识别候选自动预选：可解析扩展名按 关键词优先级+大小 排序取前 4（用户可改选）
    setSelectedCandidateIds(
      kept
        .filter((f) => PARSEABLE_EXT.test(f.name))
        .sort((a, b) => candidatePriority(a.relPath) - candidatePriority(b.relPath) || b.size - a.size)
        .slice(0, 4)
        .map((f) => f.id),
    );
  };

  const runAutoAssign = (fileList: ImportFile[], keys: string[]) => {
    const next: Record<string, string | null> = {};
    for (const f of fileList) next[f.id] = classifyFileStage(f.relPath, keys);
    setAssignments(next);
    setConfirmedStages(new Set());
  };

  /** 进入归集步：先跑自动归集 + 准备识别候选 */
  const enterOrganize = () => {
    runAutoAssign(files, methodStageKeys);
    setPoolChecked(new Set());
    setStep('organize');
  };

  const assignFiles = (ids: string[], stageKey: string | null) => {
    setAssignments((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = stageKey;
      return next;
    });
  };
  /** 确认步移回单个文件：该文件回池 + 本步骤取消确认（须重新确认）；
   *  附件已上传后置 stale——下次 runPrepare 对账删除服务端附件并重分析 */
  const removeOneFromStage = (stageKey: string, id: string) => {
    setAssignments((prev) => ({ ...prev, [id]: null }));
    setConfirmedStages((prev) => { const n = new Set(prev); n.delete(stageKey); return n; });
    if (createdRef.current) setPrepPhase((prev) => (prev === 'ready' ? 'stale' : prev));
  };

  const toggleCandidate = (id: string) => {
    setSelectedCandidateIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 4) { toast.info('一次最多识别 4 个文件'); return prev; }
      return [...prev, id];
    });
  };

  const runExtraction = async () => {
    const picked = files.filter((f) => selectedCandidateIds.includes(f.id));
    if (picked.length === 0) return;
    setExtracting({ stage: 'upload', pct: 0 });
    try {
      const res = await extractImportFields(picked.map((f) => f.file), {
        onProgress: (loaded, total) => setExtracting({ stage: 'upload', pct: total ? Math.round((loaded / total) * 100) : 0 }),
        // 上传完成即转入识别态：小文件上传瞬时到 100% 不是整体进度——识别阶段无真实
        // 百分比可报，改显示计时（2026-11-30 用户指出「点击即 100%」的误导设计）
        onUploaded: () => { setAnalysisElapsed(0); setExtracting({ stage: 'analyzing', startedAt: Date.now() }); },
      });
      setExtractionSources(res.sources ?? []);
      if ((res.sources ?? []).length === 0) {
        toast.info('未能从所选文件中读取到文字，字段请人工填写');
      } else {
        toast.success(`已从 ${res.sources.length} 个文件识别字段草稿`);
      }
      const draft = res.fields ?? {};
      setFields((prev) => {
        const next = { ...prev };
        for (const [k, v] of Object.entries(draft)) {
          if (!(k in next)) continue;
          const cur = (next as unknown as Record<string, unknown>)[k];
          const sv = typeof v === 'number' ? String(v) : String(v ?? '').trim();
          if (sv && !(typeof cur === 'string' ? cur.trim() : cur)) {
            (next as unknown as Record<string, unknown>)[k] = sv;
          }
        }
        return next;
      });
      const m = typeof draft.procurementMethod === 'string' ? draft.procurementMethod.trim() : '';
      if (m) setAiMethod(m);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '识别失败，请人工填写');
    } finally {
      setExtracting(null);
    }
  };

  const methodStepValid =
    !!method &&
    fields.requesterName.trim() && fields.requesterDepartment.trim() && fields.procurementTitle.trim() &&
    fields.budgetAmount.trim() !== '' && Number.isFinite(Number(fields.budgetAmount)) && Number(fields.budgetAmount) >= 0;

  // ─── 执行编排（§5）──────────────────────────────────────────

  /** 同步骤同名防覆盖（附件端点对同名是覆盖语义）：重名改用去根相对路径，仍冲突加序号 */
  const buildUploadFile = (stageKey: string, used: Set<string>, f: ImportFile): File => {
    const base = f.name;
    const withoutRoot = f.relPath.split('/').slice(1).join('/') || base;
    let chosen = !used.has(base) ? base : !used.has(withoutRoot) ? withoutRoot : '';
    if (!chosen) {
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      for (let i = 2; ; i++) {
        const cand = `${stem}(${i})${ext}`;
        if (!used.has(cand)) { chosen = cand; break; }
      }
    }
    used.add(chosen);
    return new File([f.file], chosen, { type: f.file.type });
  };

  const numberOrUndefined = (s: string) => {
    const v = Number(s);
    return s.trim() !== '' && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  const trimmedOrUndefined = (s: string) => (s.trim() ? s.trim() : undefined);

  /** 准备期（进入第 4 步即执行）：建项 → 回填字段 → 附件对账上传。阶段 AI 分析要求
   *  附件已落库（项目管理同款 POST /analyze?stageKey= 读已传附件），故上传前移至此。
   *  幂等：已建项跳过①②；对账只处理「当前归属 ≠ 已上传落位」的文件（确认步移回/
   *  改归属后置 stale，删除旧位附件、补传新位）。返回是否就绪。 */
  const runPrepare = async (): Promise<boolean> => {
    if (applyingRef.current) return false;
    applyingRef.current = true;
    setPrepError(null);
    setPrepFailedPhase(null);

    // 阶段顺序快照（按方式模板序）
    const ordered: Array<{ key: string; label: string; files: ImportFile[] }> = stages.map((s) => ({
      key: s.key, label: s.label, files: files.filter((f) => assignments[f.id] === s.key),
    }));
    let projectId = createdProject?.id as string | undefined;
    const changedStages = new Set<string>();

    try {
      // ① 创建项目（含导入标记；重试不重复建）+ ② 回填字段（先于上传——上传期各阶段
      // AI 提取块「空值才写」，确认值即权威）
      if (!createdRef.current) {
        setPrepPhase('creating');
        const created = await createProjectManagementItem({
          requesterName: fields.requesterName.trim(),
          requesterDepartment: fields.requesterDepartment.trim(),
          procurementTitle: fields.procurementTitle.trim(),
          procurementMethod: method as ProcurementMethod,
          procurementCategory: fields.procurementCategory.trim(),
          procurementOrganizationForm: '自行招标',
          budgetAmount: numberOrUndefined(fields.budgetAmount) ?? 0,
          projectReason: fields.projectReason.trim(),
          supplierRequirements: fields.supplierRequirements.trim(),
          // 年度预算标识不采集（2026-11-30 用户裁定：向导删「年度预算内项目」勾选），恒 false
          isAnnualBudget: false,
          hasProcurementDemand: false,
          initiationDate: trimmedOrUndefined(fields.initiationDate),
          isHistoricalImport: true,
        });
        projectId = created.id;
        setCreatedProject({ id: created.id, projectCode: created.projectCode, title: created.title });
        setPrepPhase('fields');
        await applyImportFields(created.id, {
          requesterName: fields.requesterName.trim(),
          requesterDepartment: fields.requesterDepartment.trim(),
          procurementCategory: trimmedOrUndefined(fields.procurementCategory),
          budgetAmount: numberOrUndefined(fields.budgetAmount),
          projectReason: trimmedOrUndefined(fields.projectReason),
          supplierRequirements: trimmedOrUndefined(fields.supplierRequirements),
          initiationDate: trimmedOrUndefined(fields.initiationDate),
          evaluationMethod: trimmedOrUndefined(fields.evaluationMethod),
          expertInfo: trimmedOrUndefined(fields.expertInfo),
          biddingUnits: trimmedOrUndefined(fields.biddingUnits),
          invitedSuppliers: trimmedOrUndefined(fields.invitedSuppliers),
          awardedSupplier: trimmedOrUndefined(fields.awardedSupplier),
          contractAmount: numberOrUndefined(fields.contractAmount),
          contractNumber: trimmedOrUndefined(fields.contractNumber),
          projectOverview: trimmedOrUndefined(fields.projectOverview),
          bidOpeningTime: trimmedOrUndefined(fields.bidOpeningTime),
          paymentPerformance: trimmedOrUndefined(fields.paymentPerformance),
          implementerName: trimmedOrUndefined(fields.implementerName),
        });
        createdRef.current = true;
      }
      if (!projectId) throw new Error('项目尚未创建');

      // ③ 附件对账：当前归属 vs 已上传落位（uploadStateRef），差异=删旧位附件 + 补传新位。
      // 改名确定性：同步骤内以「已用名集合」推进（含已传件的记录名），新件沿用同名防覆盖口径
      const uploads: Array<{ id: string; name: string; stageLabel: string; stageKey: string; file: ImportFile }> = [];
      const toDelete: string[] = [];
      for (const f of files) {
        const uploaded = uploadStateRef.current[f.id];
        const want = assignments[f.id] ?? null;
        if (uploaded && want !== uploaded.stageKey) {
          toDelete.push(uploaded.attachmentId);
          delete uploadStateRef.current[f.id];
          changedStages.add(uploaded.stageKey);
        }
        if (!uploaded && want) {
          const stage = ordered.find((s) => s.key === want);
          if (stage) uploads.push({ id: f.id, name: f.name, stageLabel: stage.label, stageKey: stage.key, file: f });
        }
      }
      for (const attachmentId of toDelete) {
        try { await deleteProjectAttachment(projectId, attachmentId); }
        catch { /* 删除旧位失败不阻断补传——同阶段同名覆盖语义兜底 */ }
      }
      if (toDelete.length > 0) changedStages.add('__any__');

      if (uploads.length > 0 || toDelete.length > 0) {
        setPrepPhase('uploading');
        setUploadRows(ordered.filter((s) => s.files.length > 0).flatMap((s) => s.files.map((f) => ({
          id: f.id, name: f.name, stageLabel: s.label,
          state: uploadStateRef.current[f.id] ? ('done' as const) : ('pending' as const), pct: 0,
        }))));
        let failedCount = 0;
        let lastError: string | null = null;
        for (const stage of ordered) {
          const used = new Set<string>(
            Object.values(uploadStateRef.current).filter((u) => u.stageKey === stage.key).map((u) => u.name),
          );
          for (const f of stage.files) {
            if (uploadStateRef.current[f.id]) continue; // 已落位同名同步骤
            const uploadFile = buildUploadFile(stage.key, used, f);
            setUploadRows((prev) => prev.map((r) => (r.id === f.id ? { ...r, state: 'uploading', pct: 0 } : r)));
            try {
              const result = await uploadProjectStageAttachment(projectId, stage.key as ProjectWorkflowStageKey, uploadFile, undefined, {
                onProgress: (loaded, total) => setUploadRows((prev) => prev.map((r) => (r.id === f.id ? { ...r, pct: total ? Math.round((loaded / total) * 100) : 0 } : r))),
              });
              if (!result?.id) throw new Error('附件编号缺失');
              uploadStateRef.current[f.id] = { stageKey: stage.key, attachmentId: result.id, name: uploadFile.name };
              changedStages.add(stage.key);
              setUploadRows((prev) => prev.map((r) => (r.id === f.id ? { ...r, state: 'done', pct: 100 } : r)));
            } catch (err) {
              failedCount += 1;
              lastError = err instanceof Error ? err.message : '上传失败';
              setUploadRows((prev) => prev.map((r) => (r.id === f.id ? { ...r, state: 'failed' } : r)));
            }
          }
        }
        if (failedCount > 0) {
          setPrepPhase('failed');
          setPrepFailedPhase('uploading');
          setPrepError(`有 ${failedCount} 个文件上传失败，可重试或放弃导入。${lastError ? `（最后错误：${lastError}）` : ''}`);
          return false;
        }
      }

      setPrepPhase('ready');
      // 各步骤文件 AI 分析（项目管理同款）：逐阶段后台串行生成，就绪即入确认面板
      const stagesToAnalyze = ordered
        .filter((s) => s.files.length > 0)
        .map((s) => s.key)
        .filter((key) => changedStages.has(key) || changedStages.has('__any__') || !stageAnalysis[key]);
      if (stagesToAnalyze.length > 0) startStageAnalyses(projectId, stagesToAnalyze);
      return true;
    } catch (err) {
      setPrepFailedPhase(prepPhase === 'fields' ? 'fields' : prepPhase === 'uploading' ? 'uploading' : 'creating');
      setPrepPhase('failed');
      setPrepError(err instanceof Error ? err.message : '准备失败');
      return false;
    } finally {
      applyingRef.current = false;
    }
  };

  /** 逐阶段串行分析（后台流式就绪；LLM/OCR 按阶段逐个跑，不并发轰击） */
  const startStageAnalyses = (projectId: string, stageKeys: string[]) => {
    for (const key of stageKeys) {
      setStageAnalysis((prev) => ({ ...prev, [key]: { status: 'loading' } }));
    }
    void (async () => {
      for (const key of stageKeys) {
        try {
          const data = await analyzeProjectManagementItem(projectId, key as ProjectWorkflowStageKey);
          setStageAnalysis((prev) => ({ ...prev, [key]: { status: 'done', data } }));
        } catch (err) {
          setStageAnalysis((prev) => ({ ...prev, [key]: { status: 'failed', error: err instanceof Error ? err.message : '分析失败' } }));
        }
      }
    })().catch(() => undefined);
  };

  const retryStageAnalysis = async (stageKey: string) => {
    if (!createdProject?.id) return;
    setStageAnalysis((prev) => ({ ...prev, [stageKey]: { status: 'loading' } }));
    try {
      const data = await analyzeProjectManagementItem(createdProject.id, stageKey as ProjectWorkflowStageKey);
      setStageAnalysis((prev) => ({ ...prev, [stageKey]: { status: 'done', data } }));
    } catch (err) {
      setStageAnalysis((prev) => ({ ...prev, [stageKey]: { status: 'failed', error: err instanceof Error ? err.message : '分析失败' } }));
    }
  };

  /** 第 5 步执行：确认字段终值回填 + 归档落台账行（准备在进入第 4 步时已完成） */
  const runApply = async () => {
    const ok = await runPrepare();
    if (!ok) return;
    const projectId = createdProject?.id;
    if (!projectId) return;
    setArchiveError(null);
    try {
      // 确认阶段的字段终值（第 4 步内编辑的名单/金额/日期等）在此写入
      setArchivePhase('fields');
      await applyImportFields(projectId, {
        requesterName: fields.requesterName.trim(),
        requesterDepartment: fields.requesterDepartment.trim(),
        procurementCategory: trimmedOrUndefined(fields.procurementCategory),
        budgetAmount: numberOrUndefined(fields.budgetAmount),
        projectReason: trimmedOrUndefined(fields.projectReason),
        supplierRequirements: trimmedOrUndefined(fields.supplierRequirements),
        initiationDate: trimmedOrUndefined(fields.initiationDate),
        evaluationMethod: trimmedOrUndefined(fields.evaluationMethod),
        expertInfo: trimmedOrUndefined(fields.expertInfo),
        biddingUnits: trimmedOrUndefined(fields.biddingUnits),
        invitedSuppliers: trimmedOrUndefined(fields.invitedSuppliers),
        awardedSupplier: trimmedOrUndefined(fields.awardedSupplier),
        contractAmount: numberOrUndefined(fields.contractAmount),
        contractNumber: trimmedOrUndefined(fields.contractNumber),
        projectOverview: trimmedOrUndefined(fields.projectOverview),
        bidOpeningTime: trimmedOrUndefined(fields.bidOpeningTime),
        paymentPerformance: trimmedOrUndefined(fields.paymentPerformance),
        implementerName: trimmedOrUndefined(fields.implementerName),
      });
      // 归档落台账行（用户裁定 2026-11-30：导入完成直接归档；采购日期直传仅导入项目生效）
      setArchivePhase('completing');
      await completeProjectManagementItem(projectId, true, trimmedOrUndefined(fields.procurementDate));
      setArchivePhase('done');
      onImported?.();
      toast.success(`已导入并归档：${createdProject?.projectCode ?? fields.procurementTitle}`);
    } catch (err) {
      setArchiveFailedAt(archivePhase === 'fields' ? 'fields' : 'completing');
      setArchivePhase('failed');
      setArchiveError(err instanceof Error ? err.message : '归档失败');
    }
  };

  const abortImport = async () => {
    const ok = await confirm({
      title: '放弃导入',
      message: '将删除已创建的半成品项目与其文件记录，确定放弃？',
      danger: true,
    });
    if (!ok) return;
    setAborting(true);
    try {
      if (createdProject?.id) {
        // 直删四闸要求先终止再移除（进行中项目不可直删）——先终止（留痕），已终止则跳过
        try {
          await terminateProject(createdProject.id, '历史数据导入向导放弃', 'none');
        } catch { /* 已终止等状态重复不阻断删除 */ }
        await deleteProjectPermanently(createdProject.id);
      }
      toast.info('已放弃导入，半成品项目已删除');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}（可在项目管理页手动删除）` : '删除失败，请在项目管理页手动删除');
    } finally {
      setAborting(false);
    }
  };

  const executing = ['creating', 'fields', 'uploading'].includes(prepPhase) || archivePhase === 'completing';

  const handleWizardClose = async () => {
    // 执行期禁止直接关闭（ESC/背景点击已被 Modal 参数禁掉，此处拦页头 X）
    if (executing) {
      toast.info('正在执行导入，请等待完成或选择放弃');
      return;
    }
    // 已归档=直接关；已建项（含准备失败/待对账）=放弃并删半成品；未建项=确认退出
    if (archivePhase === 'done') { onClose(); return; }
    if (createdRef.current || prepPhase !== 'idle') {
      await abortImport();
      return;
    }
    if (step !== 'folder' && files.length > 0) {
      const ok = await confirm({ title: '退出导入', message: '退出后本次选择的文件夹与归集结果不会保留，确定退出？', danger: true });
      if (!ok) return;
    }
    onClose();
  };

  // ─── 渲染 ───────────────────────────────────────────

  const stepIndex = { folder: 1, method: 2, organize: 3, confirm: 4, apply: 5 }[step];

  /** 步骤条：完成步打勾（绿）、当前步品牌蓝描边、未来步灰 */
  const renderStepRail = () => {
    const curIdx = STEP_LABELS.findIndex((s) => s.key === step);
    return (
      <div className="mb-4 flex flex-wrap items-center gap-1">
        {STEP_LABELS.map((s, i) => {
          const state = i < curIdx || archivePhase === 'done' ? 'done' : i === curIdx ? 'active' : 'pending';
          return (
            <div key={s.key} className="flex min-w-0 items-center gap-1">
              {i > 0 && (
                <div className="h-px w-3.5 shrink-0" style={{ background: state === 'pending' ? 'oklch(0.8 0.02 258)' : 'oklch(0.55 0.1 258 / 0.45)' }} />
              )}
              <span
                className="flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[10px] font-semibold"
                style={
                  state === 'active'
                    ? { background: 'color-mix(in oklch, var(--accent) 12%, oklch(1 0 0 / 0.6))', color: 'var(--accent)', boxShadow: 'inset 0 0 0 1px color-mix(in oklch, var(--accent) 35%, transparent)' }
                    : state === 'done'
                      ? { background: 'oklch(0.97 0.04 164 / 0.35)', color: 'oklch(0.5 0.12 164)' }
                      : { background: 'oklch(1 0 0 / 0.32)', color: 'var(--muted-foreground)' }
                }
              >
                {state === 'done' ? <Check size={10} strokeWidth={2.6} /> : <span className="tabular-nums">{i + 1}</span>}
                <span className="whitespace-nowrap">{s.label}</span>
              </span>
            </div>
          );
        })}
      </div>
    );
  };

  /** 小节眉题（公告编写向导「编辑区」眉题范式） */
  const renderSectionHead = (title: string, hint?: string, right?: ReactNode) => (
    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
      <div className="text-[11px] font-semibold uppercase tracking-[0.16em]" style={{ color: 'color-mix(in oklch, var(--accent) 55%, transparent)' }}>
        {title}
      </div>
      <div className="flex items-center gap-2.5">
        {hint && <span className="text-[11px] text-[color:var(--muted-foreground)]">{hint}</span>}
        {right}
      </div>
    </div>
  );

  const renderFieldInput = (def: FieldDef) => {
    const value = fields[def.key];
    const common = 'workbench-input workbench-input-sm';
    if (def.kind === 'select') {
      // NeuSelect 契约：className 只承载宽度约束，外观类（workbench-input 内凹盒）会被
      // 触发器自带瓷片叠出「框中框」——宽度撑满单元格即可，视觉高 38px 由组件统一
      return (
        <NeuSelect
          value={String(value)}
          onChange={(e) => setFields((p) => ({ ...p, [def.key]: e.target.value }))}
          className="w-full"
        >
          <option value="">未选择</option>
          {PROCUREMENT_CATEGORY_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
        </NeuSelect>
      );
    }
    if (def.kind === 'textarea') {
      return (
        <textarea
          value={String(value)}
          onChange={(e) => setFields((p) => ({ ...p, [def.key]: e.target.value }))}
          rows={3}
          placeholder={def.placeholder}
          className={`${common} min-h-[72px] resize-y`}
        />
      );
    }
    if (def.kind === 'datetime') {
      // 开标时间：与项目管理详情同款 DatetimeInput（Chrome 原生 datetime-local /
      // Safari 增强，值契约 YYYY-MM-DDTHH:mm，2026-11-30 用户要求同设计）
      return (
        <DatetimeInput
          value={String(value)}
          onChange={(v) => setFields((p) => ({ ...p, [def.key]: v }))}
          className={`${common} flex-1`}
        />
      );
    }
    if (def.kind === 'supplierList') {
      // 名单表格增减行（2026-11-30 用户裁定：非文本框）；字段值仍为顿号分隔串
      return <SupplierRowsEditor value={String(value)} label={def.label} onChange={(v) => setFields((p) => ({ ...p, [def.key]: v }))} />;
    }
    if (def.kind === 'expertList') {
      // 专家名单表格：每行 姓名|公司|专业|职称|角色，序列化口径与名册读端一致
      return <ExpertRowsEditor value={String(value)} onChange={(v) => setFields((p) => ({ ...p, [def.key]: v }))} />;
    }
    return (
      <input
        type={def.kind === 'date' ? 'date' : def.kind === 'number' ? 'number' : 'text'}
        value={String(value)}
        onChange={(e) => setFields((p) => ({ ...p, [def.key]: e.target.value }))}
        placeholder={def.placeholder}
        className={common}
      />
    );
  };

  const renderStepFolder = () => (
    <div className="space-y-4">
      <label className="neu-drop flex min-h-[160px] cursor-pointer flex-col items-center justify-center gap-2 text-center">
        <FolderOpen size={22} className="text-[var(--accent)]" />
        <span className="text-sm font-semibold">选择项目文件夹</span>
        <span className="text-xs text-[color:var(--muted-foreground)]">将读取文件夹内全部层级的文件，每次导入一个项目</span>
        <input
          type="file"
          className="hidden"
          // @ts-expect-error webkitdirectory 非标准属性（Chrome/Edge 支持，目录选择必需）
          webkitdirectory=""
          multiple
          onChange={(e) => handleFolderPicked(e.target.files)}
        />
      </label>
      {files.length > 0 && (
        <div className="rounded-[14px] px-4 py-3 text-sm" style={{ background: 'oklch(1 0 0 / 0.4)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.55)' }}>
          <div className="font-semibold">{rootName || '已选择文件夹'}</div>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[color:var(--muted-foreground)]">
            <span>文件 {files.length} 个 · 共 {fmtSize(files.reduce((s, f) => s + f.size, 0))}</span>
            {skippedCount.junk > 0 && <span>跳过系统文件 {skippedCount.junk} 个</span>}
            {skippedCount.unsupported > 0 && <span>不支持的格式 {skippedCount.unsupported} 个（支持 Word/PDF/Excel/图片/压缩包）</span>}
          </div>
          {files.length > 200 && (
            <div className="mt-2 text-xs text-[color:var(--foreground)]">文件较多，上传耗时相应较长</div>
          )}
        </div>
      )}
    </div>
  );

  const candidates = useMemo(
    () => files.filter((f) => PARSEABLE_EXT.test(f.name)),
    [files],
  );

  const renderStepMethod = () => {
    // 候选列表：已选置顶（稳定排序），行内只显文件名+目录徽标+大小（整路径进 title）
    const selectedSet = new Set(selectedCandidateIds);
    const orderedCandidates = [...candidates].sort(
      (a, b) => Number(selectedSet.has(b.id)) - Number(selectedSet.has(a.id)),
    );
    return (
      <div className="space-y-5">
        {/* 一、采购方式 */}
        <section>
          {renderSectionHead('一、采购方式', method ? undefined : '必选')}
          <div className="grid grid-cols-3 gap-2 md:grid-cols-6">
            {PROCUREMENT_METHODS.map((m) => (
              <button key={m} type="button" onClick={() => setMethod(m)}
                className={`neu-opt px-3 py-2.5 text-xs font-medium ${method === m ? 'is-on' : ''}`}>
                {m}
              </button>
            ))}
          </div>
          {aiMethod && method && aiMethod !== method && (
            <div className="mt-2 text-xs text-[color:var(--muted-foreground)]">
              识别到的方式：{aiMethod}
              {(PROCUREMENT_METHODS as readonly string[]).includes(aiMethod) && (
                <button type="button" className="ml-2 text-[var(--accent)] underline underline-offset-2" onClick={() => setMethod(aiMethod as ProcurementMethod)}>改用此方式</button>
              )}
            </div>
          )}
        </section>

        <div className="wb-section-rule" />

        {/* 二、识别文件 */}
        {candidates.length > 0 && (
          <section>
            {renderSectionHead(
              '二、识别文件',
              undefined,
              <>
                <span className="rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums"
                  style={{ background: selectedCandidateIds.length > 0 ? 'color-mix(in oklch, var(--accent) 10%, oklch(1 0 0 / 0.5))' : 'oklch(1 0 0 / 0.35)', color: 'var(--muted-foreground)' }}>
                  已选 {selectedCandidateIds.length}/4
                </span>
                <button type="button" onClick={runExtraction} disabled={selectedCandidateIds.length === 0 || !!extracting}
                  className="neu-btn-soft !h-8 !px-3 text-xs">
                  {extracting ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
                  {extracting
                    ? (extracting.stage === 'upload' ? `上传中 ${extracting.pct}%` : '识别中…')
                    : extractionSources ? '重新识别' : '开始识别'}
                </button>
              </>,
            )}
            {extracting?.stage === 'upload' && (
              <UploadProgressRow pct={extracting.pct} state="uploading" label="上传识别文件" />
            )}
            {extracting?.stage === 'analyzing' && (
              <div className="flex items-center gap-2 py-1 text-xs text-[color:var(--muted-foreground)]">
                <Loader2 size={13} className="animate-spin text-[var(--accent)]" />
                正在识别文件内容，可能需要一两分钟
                <span className="tabular-nums">{analysisElapsed}s</span>
              </div>
            )}
            {extractionSources && !extracting && (
              <div className="mb-2 text-xs text-[color:var(--muted-foreground)]">已识别文件：{extractionSources.join('、')}</div>
            )}
            <div className="max-h-[210px] space-y-1 overflow-y-auto rounded-[10px] p-1.5" style={{ background: 'oklch(1 0 0 / 0.32)' }}>
              {orderedCandidates.slice(0, 60).map((f) => {
                const checked = selectedSet.has(f.id);
                const dir = displayDirOf(f.relPath);
                return (
                  <label key={f.id} title={f.relPath}
                    className="flex cursor-pointer items-center gap-2 rounded-[8px] px-1.5 py-1.5 text-xs transition-colors"
                    style={checked ? { background: 'color-mix(in oklch, var(--accent) 7%, transparent)' } : undefined}>
                    <input type="checkbox" checked={checked} onChange={() => toggleCandidate(f.id)} className="accent-[var(--accent)]" />
                    <span className="min-w-0 shrink truncate font-medium text-[color:var(--foreground)]">{f.name}</span>
                    {dir && (
                      <span className="min-w-0 max-w-[40%] shrink truncate text-[10px] text-[color:var(--muted-foreground)]/70">
                        <FolderOpen size={9} className="mr-0.5 inline shrink-0 align-[-1px]" />{dir}
                      </span>
                    )}
                    <span className="ml-auto shrink-0 tabular-nums text-[color:var(--muted-foreground)]">{fmtSize(f.size)}</span>
                  </label>
                );
              })}
              {orderedCandidates.length > 60 && (
                <div className="px-1.5 py-1.5 text-center text-[10px] text-[color:var(--muted-foreground)]">仅显示前 60 个</div>
              )}
            </div>
          </section>
        )}

        <div className="wb-section-rule" />

        {/* 三、项目基本信息（列对齐：字段=定宽标签列+输入列，两字段一行 →
            标签/输入四列纵向对齐，不受下拉/日期/文本控件差异影响，2026-11-30 用户要求） */}
        <section>
          {renderSectionHead('三、项目基本信息', '标 * 为必填')}
          <div
            className="grid grid-cols-1 gap-x-8 gap-y-3 md:grid-cols-2"
            style={{ '--import-label-col': '112px' } as React.CSSProperties}
          >
            {([
              { key: 'requesterName', label: '申请人', kind: 'text', required: true },
              { key: 'requesterDepartment', label: '申请部门', kind: 'text', required: true },
              { key: 'budgetAmount', label: '预算金额（元）', kind: 'number', required: true },
              { key: 'initiationDate', label: '立项日期', kind: 'date' },
              // 采购组织形式不采集（2026-11-30 用户裁定：向导删除该字段），创建载荷恒「自行招标」
              { key: 'procurementCategory', label: '采购类别', kind: 'select' },
            ] as Array<FieldDef & { required?: boolean }>).map((def) => (
              <div key={def.key} className="grid items-center gap-2.5" style={{ gridTemplateColumns: 'var(--import-label-col) minmax(0, 1fr)' }}>
                <label className="truncate text-xs font-semibold text-[color:var(--muted-foreground)]" title={def.label}>
                  {def.label}
                  {def.required && <span className="ml-0.5" style={{ color: 'var(--danger)' }}>*</span>}
                </label>
                {renderFieldInput(def)}
              </div>
            ))}
            <div className="grid items-center gap-2.5 md:col-span-2" style={{ gridTemplateColumns: 'var(--import-label-col) minmax(0, 1fr)' }}>
              <label className="truncate text-xs font-semibold text-[color:var(--muted-foreground)]">
                采购事项名称<span className="ml-0.5" style={{ color: 'var(--danger)' }}>*</span>
              </label>
              {renderFieldInput({ key: 'procurementTitle', label: '', kind: 'text' })}
            </div>
            {([
              { key: 'projectReason', label: '立项事由', kind: 'textarea' },
              { key: 'supplierRequirements', label: '对供方的主要要求', kind: 'textarea' },
            ] as FieldDef[]).map((def) => (
              <div key={def.key} className="grid items-start gap-2.5 md:col-span-2" style={{ gridTemplateColumns: 'var(--import-label-col) minmax(0, 1fr)' }}>
                <label className="pt-2 text-xs font-semibold text-[color:var(--muted-foreground)]">{def.label}</label>
                {renderFieldInput(def)}
              </div>
            ))}
          </div>
          {method && !methodStepValid && (
            <div className="mt-3 text-xs" style={{ color: 'oklch(0.5 0.13 70)' }}>请补全带 * 的必填项后继续</div>
          )}
        </section>
      </div>
    );
  };

  const fileRow = (f: ImportFile, opts: {
    onRemove?: () => void;
    checked?: boolean;
    onCheck?: () => void;
    /** 归集徽标（第 3 步全量清单）：assigned 时点击可移回待归集 */
    badge?: { label: string; assigned: boolean; onClear?: () => void };
  }) => (
    <div
      key={f.id}
      draggable
      onDragStart={(e) => { e.dataTransfer.setData('text/plain', f.id); e.dataTransfer.effectAllowed = 'move'; }}
      className="group flex items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-xs"
      style={{ background: 'oklch(1 0 0 / 0.42)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}
    >
      {opts.onCheck && (
        <input type="checkbox" checked={!!opts.checked} onChange={opts.onCheck} className="accent-[var(--accent)]" />
      )}
      <span className="min-w-0 flex-1 truncate font-medium" title={f.relPath}>{f.name}</span>
      {opts.badge && (
        <button
          type="button"
          onClick={opts.badge.onClear}
          disabled={!opts.badge.onClear}
          title={opts.badge.assigned ? '移回待归集' : undefined}
          className="max-w-[130px] shrink-0 truncate rounded-full px-2 py-0.5 text-[10px] font-semibold"
          style={opts.badge.assigned
            ? { background: 'color-mix(in oklch, var(--accent) 10%, oklch(1 0 0 / 0.5))', color: 'var(--accent)' }
            : { background: 'oklch(0.93 0.02 258)', color: 'var(--muted-foreground)' }}
        >
          {opts.badge.label}
        </button>
      )}
      <span className="shrink-0 tabular-nums text-[color:var(--muted-foreground)]">{fmtSize(f.size)}</span>
      <button type="button" onClick={() => openPreview(f)} className="neu-btn-xs !p-1.5" title="查阅"><Eye size={12} /></button>
      {opts.onRemove && (
        <button type="button" onClick={opts.onRemove} className="neu-btn-xs !p-1.5" title="移回待归集"><Undo2 size={12} /></button>
      )}
    </div>
  );

  const renderStepOrganize = () => {
    // 左侧全量清单（2026-11-30 用户裁定：所有文件都在左侧，已归集的标步骤徽标；
    // 拖到右侧步骤卡改变归属）：待归集置顶，其余按步骤序
    const q = poolSearch.trim().toLowerCase();
    const stageRank = (stageKey: string | null) => {
      if (!stageKey) return -1;
      const idx = stages.findIndex((s) => s.key === stageKey);
      return idx < 0 ? 99 : idx;
    };
    const sortedAll = [...files].sort((a, b) => stageRank(assignments[a.id] ?? null) - stageRank(assignments[b.id] ?? null));
    const shownAll = sortedAll.filter((f) => !q || f.relPath.toLowerCase().includes(q));
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[color:var(--muted-foreground)]">
          <span>共 {files.length} 个文件 · 已归集 {assignedCount} · 待归集 {poolFiles.length}</span>
          <button type="button" className="neu-btn-soft !h-7 !px-2.5 text-xs"
            onClick={async () => {
              const ok = await confirm({ title: '重新自动归集', message: '将按文件名规则重新归集全部文件，现有手动调整会被覆盖，确定？' });
              if (ok) runAutoAssign(files, methodStageKeys);
            }}>
            <RefreshCw size={12} /> 重新自动归集
          </button>
          <span>拖动文件到右侧步骤卡改变归属，点已归集徽标移回待归集</span>
        </div>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-[7fr_5fr]">
          {/* 左：全量文件清单（含已归集，徽标标注步骤） */}
          <div className="flex max-h-[58vh] flex-col rounded-[14px] p-3" style={{ background: 'oklch(1 0 0 / 0.32)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.55)' }}>
            <div className="mb-2 flex items-center gap-2">
              <span className="text-xs font-semibold">全部文件（{files.length}）</span>
              {poolChecked.size > 0 && <span className="text-[10px] text-[color:var(--muted-foreground)]">已勾选 {poolChecked.size}</span>}
            </div>
            <div className="relative mb-2">
              <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[color:var(--muted-foreground)]" />
              <input value={poolSearch} onChange={(e) => setPoolSearch(e.target.value)} placeholder="搜索文件" className="workbench-input workbench-input-sm !pl-7" />
            </div>
            <div className="flex-1 space-y-1 overflow-y-auto">
              {shownAll.length === 0 && <div className="px-1 py-4 text-center text-xs text-[color:var(--muted-foreground)]/60">无匹配文件</div>}
              {shownAll.slice(0, 250).map((f) => {
                const stageKey = assignments[f.id] ?? null;
                const stage = stages.find((s) => s.key === stageKey);
                return fileRow(f, {
                  checked: poolChecked.has(f.id),
                  onCheck: () => setPoolChecked((prev) => { const n = new Set(prev); if (n.has(f.id)) n.delete(f.id); else n.add(f.id); return n; }),
                  badge: {
                    label: stage ? stage.label : '待归集',
                    assigned: !!stage,
                    onClear: stage ? () => assignFiles([f.id], null) : undefined,
                  },
                });
              })}
              {shownAll.length > 250 && <div className="px-1 py-2 text-center text-[10px] text-[color:var(--muted-foreground)]">仅显示前 250 个，可搜索定位</div>}
            </div>
          </div>

          {/* 右：步骤放置卡（拖到卡上即归入该步骤） */}
          <div className="max-h-[58vh] space-y-2 overflow-y-auto pr-1">
            {/* 待归集放置卡：拖回此处取消归集 */}
            <div
              onDragOver={(e) => { e.preventDefault(); setDragOver('pool'); }}
              onDragLeave={() => setDragOver(null)}
              onDrop={(e) => { e.preventDefault(); setDragOver(null); const id = e.dataTransfer.getData('text/plain'); if (id) assignFiles([id], null); }}
              className="flex items-center justify-between rounded-[12px] border border-dashed px-3 py-2"
              style={{
                borderColor: dragOver === 'pool' ? 'var(--accent)' : 'oklch(0.7 0.03 258 / 0.4)',
                background: dragOver === 'pool' ? 'color-mix(in oklch, var(--accent) 6%, transparent)' : 'transparent',
              }}
            >
              <span className="text-xs font-semibold text-[color:var(--muted-foreground)]">拖到此处移回待归集</span>
              <span className="text-[10px] tabular-nums text-[color:var(--muted-foreground)]">待归集 {poolFiles.length}</span>
            </div>
            {stages.map((s, i) => {
              const stageFiles = filesOfStage(s.key);
              return (
                <div
                  key={s.key}
                  onDragOver={(e) => { e.preventDefault(); setDragOver(s.key); }}
                  onDragLeave={() => setDragOver(null)}
                  onDrop={(e) => { e.preventDefault(); setDragOver(null); const id = e.dataTransfer.getData('text/plain'); if (id) assignFiles([id], s.key); }}
                  className="rounded-[14px] p-3"
                  style={{
                    background: 'oklch(1 0 0 / 0.32)',
                    boxShadow: dragOver === s.key ? 'inset 0 0 0 2px var(--accent)' : 'inset 0 1px 0 oklch(1 0 0 / 0.55)',
                  }}
                >
                  <div className="mb-2 flex items-center gap-2">
                    <span className="flex h-5 w-5 items-center justify-center rounded-[6px] text-[9px] font-bold text-white tabular-nums"
                      style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))' }}>{i + 1}</span>
                    <span className="text-xs font-semibold">{s.label}</span>
                    <span className="text-[10px] tabular-nums text-[color:var(--muted-foreground)]">{stageFiles.length} 个文件</span>
                    {poolChecked.size > 0 && (
                      <button type="button" className="neu-btn-soft ml-auto !h-7 !px-2.5 text-xs"
                        onClick={() => { assignFiles(Array.from(poolChecked), s.key); setPoolChecked(new Set()); }}>
                        归入选中（{poolChecked.size}）
                      </button>
                    )}
                  </div>
                  {stageFiles.length === 0 ? (
                    <div className="px-1 py-2 text-center text-[10px] text-[color:var(--muted-foreground)]/60">拖入文件归入本步骤</div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {stageFiles.map((f) => (
                        <span key={f.id} title={f.relPath}
                          className="rounded-full px-2 py-0.5 text-[10px] text-[color:var(--foreground)]"
                          style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                          {f.name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  /** 确认当前步骤并跳到下一个未确认步骤 */
  const confirmStage = () => {
    const cur = activeConfirmStage ?? stages[0]?.key ?? null;
    if (!cur) return;
    setConfirmedStages((prev) => new Set(prev).add(cur));
    const next = stages.findIndex((s) => s.key === cur) + 1;
    const target = stages.slice(next).find((s) => !confirmedStages.has(s.key))?.key ?? stages[Math.min(next, stages.length - 1)]?.key ?? cur;
    setActiveConfirmStage(target);
  };

  /** 准备进度块（确认步就绪前显示）：建项→回填→上传（各步骤分析在就绪后后台生成） */
  const renderPrepBlock = () => {
    const totalDone = uploadRows.filter((r) => r.state === 'done').length;
    return (
      <div className="space-y-4">
        <div className="space-y-1.5 text-sm">
          {([
            { key: 'creating', label: '创建项目' },
            { key: 'fields', label: '写入字段' },
            { key: 'uploading', label: `上传文件（${totalDone}/${uploadRows.length || 0}）` },
          ] as const).map((ph) => {
            const order = ['creating', 'fields', 'uploading'];
            const phIdx = order.indexOf(ph.key);
            if (prepPhase === 'failed' && prepFailedPhase === ph.key) {
              return (
                <div key={ph.key} className="flex items-center gap-2" style={{ color: 'oklch(0.5 0.14 70)' }}>
                  <X size={14} /><span className="font-semibold">{ph.label}（失败）</span>
                </div>
              );
            }
            const curIdx = prepPhase === 'failed' ? order.indexOf(prepFailedPhase ?? 'creating') : order.indexOf(prepPhase === 'ready' || prepPhase === 'stale' ? 'uploading' : prepPhase);
            const state = prepPhase === 'ready' || prepPhase === 'stale' || phIdx < curIdx ? 'done' : phIdx === curIdx ? 'active' : 'pending';
            return (
              <div key={ph.key} className="flex items-center gap-2">
                {state === 'done' ? <Check size={14} style={{ color: 'oklch(0.6 0.13 164)' }} /> : state === 'active' ? <Loader2 size={14} className="animate-spin text-[var(--accent)]" /> : <span className="h-3.5 w-3.5 rounded-full" style={{ background: 'oklch(0.85 0.02 258)' }} />}
                <span className={state === 'active' ? 'font-semibold' : 'text-[color:var(--muted-foreground)]'}>{ph.label}</span>
              </div>
            );
          })}
        </div>
        {uploadRows.length > 0 && (
          <div className="max-h-[40vh] space-y-1.5 overflow-y-auto rounded-[12px] p-3" style={{ background: 'oklch(1 0 0 / 0.32)' }}>
            {uploadRows.map((r) => (
              <UploadProgressRow key={r.id} label={`${r.stageLabel} · ${r.name}`} pct={r.pct} state={r.state} />
            ))}
          </div>
        )}
        {prepError && (
          <div className="rounded-[10px] px-3 py-2 text-xs" style={{ background: 'oklch(0.97 0.03 70 / 0.5)', color: 'oklch(0.45 0.12 70)' }}>{prepError}</div>
        )}
      </div>
    );
  };

  const renderStepConfirm = () => {
    // 准备期（建项/回填/上传/失败）：确认面板待就绪，先显示进度
    if (prepPhase !== 'ready' && prepPhase !== 'stale') {
      return renderPrepBlock();
    }
    const active = activeConfirmStage ?? stages[0]?.key ?? null;
    const activeStage = stages.find((s) => s.key === active);
    const activeIdx = active ? stages.findIndex((s) => s.key === active) : -1;
    const fieldDefs = active ? STAGE_FIELD_GROUPS[active] ?? [] : [];
    const activeFiles = active ? filesOfStage(active) : [];
    const isActiveConfirmed = active ? confirmedStages.has(active) : false;
    const poolLeft = poolFiles.length;
    const allConfirmed = stages.every((s) => confirmedStages.has(s.key));
    const remaining = stages.length - confirmedStages.size;
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[color:var(--muted-foreground)]">
          <span>已确认 {confirmedStages.size}/{stages.length} 个步骤</span>
          {poolLeft > 0 && <span style={{ color: 'oklch(0.55 0.13 70)' }}>{poolLeft} 个文件未归集，不会写入项目</span>}
        </div>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-[230px_1fr]">
          {/* 左：步骤导航轨 */}
          <div className="space-y-1">
            {stages.map((s, i) => (
              <button key={s.key} type="button" onClick={() => setActiveConfirmStage(s.key)}
                className={`flex w-full items-center gap-2 rounded-[10px] px-3 py-2 text-left text-xs ${active === s.key ? 'font-semibold' : ''}`}
                style={{
                  background: active === s.key ? 'color-mix(in oklch, var(--accent) 10%, oklch(1 0 0 / 0.5))' : 'oklch(1 0 0 / 0.32)',
                  boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)',
                }}>
                {confirmedStages.has(s.key)
                  ? <Check size={13} className="shrink-0" style={{ color: 'oklch(0.6 0.13 164)' }} />
                  : <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-[8px] font-bold tabular-nums text-[color:var(--muted-foreground)]" style={{ background: 'oklch(0.88 0.02 258)' }}>{i + 1}</span>}
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
                <span className="shrink-0 tabular-nums text-[10px] text-[color:var(--muted-foreground)]">{filesOfStage(s.key).length}</span>
              </button>
            ))}
          </div>

          {/* 右：当前步骤确认面板（头/体/底三段式，弹窗 A 版同构） */}
          <div className="flex max-h-[58vh] flex-col overflow-hidden rounded-[16px]"
            style={{ background: 'oklch(1 0 0 / 0.38)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.55), 2px 2px 6px oklch(0.55 0.03 258 / 0.06)' }}>
            {/* 头：步骤编号 + 名称 + 确认状态 */}
            <div className="flex shrink-0 flex-wrap items-center gap-2.5 border-b px-4 py-3" style={{ borderColor: 'oklch(0.6 0.04 258 / 0.16)' }}>
              <span className="flex h-6 w-6 items-center justify-center rounded-[8px] text-[10px] font-bold text-white tabular-nums"
                style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))' }}>{activeIdx + 1}</span>
              <span className="text-sm font-bold tracking-[-0.02em]">{activeStage?.label}</span>
              <span className="text-[11px] tabular-nums text-[color:var(--muted-foreground)]">第 {activeIdx + 1} / {stages.length} 步 · {activeFiles.length} 个文件</span>
              <span className="ml-auto rounded-full px-2.5 py-0.5 text-[10px] font-semibold"
                style={isActiveConfirmed
                  ? { background: 'oklch(0.97 0.04 164 / 0.35)', color: 'oklch(0.5 0.12 164)' }
                  : { background: 'oklch(0.96 0.05 85 / 0.4)', color: 'oklch(0.5 0.12 85)' }}>
                {isActiveConfirmed ? '已确认' : '待确认'}
              </span>
            </div>

            {/* 体：文件 + 字段（与第 2 步同款分节范式） */}
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
              <section>
                {renderSectionHead('文件', undefined)}
                {activeFiles.length === 0 ? (
                  <div className="rounded-[10px] border border-dashed px-3 py-3 text-center text-xs text-[color:var(--muted-foreground)]/70"
                    style={{ borderColor: 'oklch(0.7 0.03 258 / 0.4)' }}>
                    本步骤无文件，确认后按无文件处理
                  </div>
                ) : (
                  <div className="space-y-1">
                    {activeFiles.map((f) => {
                      // 各文件 AI 分析（项目管理同款卡片）：按上传名匹配 fileAnalyses
                      const analysis = active ? stageAnalysis[active] : undefined;
                      const uploadedName = uploadStateRef.current[f.id]?.name ?? f.name;
                      const fa = analysis?.data?.fileAnalyses?.find((item) => item.fileName === uploadedName);
                      return (
                        <div key={f.id} className="space-y-1">
                          {fileRow(f, { onRemove: () => active && removeOneFromStage(active, f.id) })}
                          {analysis?.status === 'loading' && (
                            <div className="flex items-center gap-2 rounded-[10px] px-3 py-2 text-xs text-[color:var(--muted-foreground)]" style={{ background: 'oklch(1 0 0 / 0.4)' }}>
                              <Loader2 size={12} className="animate-spin text-[var(--accent)]" />
                              正在生成该文件的分析…
                            </div>
                          )}
                          {fa && (
                            <div className="rounded-[10px] px-3 py-2.5" style={{ background: 'oklch(1 0 0 / 0.45)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                              <div className="text-[11px] font-semibold tracking-[0.14em] text-[color:var(--muted-foreground)]">与当前步骤是否匹配</div>
                              <div className="mt-1 text-xs leading-5 text-[color:var(--foreground)]">{fa.stageMatch}</div>
                              <div className="mt-2 text-[11px] font-semibold tracking-[0.14em] text-[color:var(--muted-foreground)]">核心内容摘要</div>
                              <div className="mt-1 text-xs leading-5 text-[color:var(--foreground)] whitespace-pre-wrap">{fa.contentSummary}</div>
                            </div>
                          )}
                          {analysis?.status === 'done' && !fa && (
                            <div className="rounded-[10px] px-3 py-2 text-xs text-[color:var(--muted-foreground)]/70" style={{ background: 'oklch(1 0 0 / 0.35)' }}>
                              该文件未进入本步骤分析范围
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {active && stageAnalysis[active]?.status === 'failed' && (
                      <div className="flex items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-xs" style={{ background: 'oklch(0.97 0.03 70 / 0.5)', color: 'oklch(0.45 0.12 70)' }}>
                        <span>本步骤文件分析未生成：{stageAnalysis[active]?.error ?? '未知原因'}</span>
                        <button type="button" className="neu-btn-soft !h-7 !px-2.5 text-xs shrink-0" onClick={() => void retryStageAnalysis(active)}>重新分析</button>
                      </div>
                    )}
                  </div>
                )}
              </section>
              {fieldDefs.length > 0 && <div className="wb-section-rule" />}
              <section style={{ '--import-label-col': '104px' } as React.CSSProperties}>
                {renderSectionHead('字段内容', undefined)}
                {fieldDefs.length === 0 ? (
                  <div className="rounded-[10px] border border-dashed px-3 py-3 text-center text-xs text-[color:var(--muted-foreground)]/70"
                    style={{ borderColor: 'oklch(0.7 0.03 258 / 0.4)' }}>
                    本步骤仅确认文件
                  </div>
                ) : (
                  <div className="space-y-3">
                    {fieldDefs.map((def) => (
                      <div key={def.key}
                        className={`grid gap-2.5 ${def.kind === 'textarea' || def.kind === 'supplierList' || def.kind === 'expertList' ? 'items-start' : 'items-center'}`}
                        style={{ gridTemplateColumns: 'var(--import-label-col) minmax(0, 1fr)' }}>
                        <label className={def.kind === 'textarea' ? 'pt-2 truncate text-xs font-semibold text-[color:var(--muted-foreground)]' : 'truncate text-xs font-semibold text-[color:var(--muted-foreground)]'} title={def.label}>
                          {def.label}
                        </label>
                        {renderFieldInput(def)}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {/* 底：进度提示 + 确认动作（主操作未确认时用品牌主钮） */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3" style={{ borderColor: 'oklch(0.6 0.04 258 / 0.16)' }}>
              <span className="text-[11px] text-[color:var(--muted-foreground)]">
                {allConfirmed ? '全部步骤已确认，可开始导入' : `还剩 ${remaining} 个步骤待确认`}
              </span>
              <button type="button" onClick={confirmStage} className={isActiveConfirmed ? 'neu-btn-soft !h-[38px]' : 'neu-btn-primary !h-[38px]'}>
                {isActiveConfirmed ? '已确认，继续下一步' : '确认本阶段'}
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderStepApply = () => {
    return (
      <div className="space-y-4">
        <div className="space-y-1.5 text-sm">
          {([
            { key: 'fields', label: '写入确认字段' },
            { key: 'completing', label: '完成归档' },
          ] as const).map((ph) => {
            const order = ['fields', 'completing', 'done'];
            const phIdx = order.indexOf(ph.key);
            const failedHere = archivePhase === 'failed' && archiveFailedAt === ph.key;
            if (failedHere) {
              return (
                <div key={ph.key} className="flex items-center gap-2" style={{ color: 'oklch(0.5 0.14 70)' }}>
                  <X size={14} /><span className="font-semibold">{ph.label}（失败）</span>
                </div>
              );
            }
            const curIdx = archivePhase === 'failed' ? order.indexOf(archiveFailedAt ?? 'completing') : order.indexOf(archivePhase === 'done' ? 'done' : archivePhase);
            const state = archivePhase === 'done' || phIdx < curIdx ? 'done' : phIdx === curIdx ? 'active' : 'pending';
            return (
              <div key={ph.key} className="flex items-center gap-2">
                {state === 'done' ? <Check size={14} style={{ color: 'oklch(0.6 0.13 164)' }} /> : state === 'active' ? <Loader2 size={14} className="animate-spin text-[var(--accent)]" /> : <span className="h-3.5 w-3.5 rounded-full" style={{ background: 'oklch(0.85 0.02 258)' }} />}
                <span className={state === 'active' ? 'font-semibold' : 'text-[color:var(--muted-foreground)]'}>{ph.label}</span>
              </div>
            );
          })}
        </div>

        {archiveError && (
          <div className="rounded-[10px] px-3 py-2 text-xs" style={{ background: 'oklch(0.97 0.03 70 / 0.5)', color: 'oklch(0.45 0.12 70)' }}>{archiveError}</div>
        )}

        {archivePhase === 'done' && createdProject && (
          <div className="rounded-[12px] px-4 py-3 text-sm" style={{ background: 'oklch(0.97 0.04 164 / 0.35)' }}>
            <div className="font-semibold">导入完成，已归档并入台账</div>
            <div className="mt-1 text-xs text-[color:var(--muted-foreground)]">
              项目编号 {createdProject.projectCode ?? '—'} · {createdProject.title ?? fields.procurementTitle}
            </div>
          </div>
        )}
      </div>
    );
  };

  const stepBody = {
    folder: renderStepFolder,
    method: renderStepMethod,
    organize: renderStepOrganize,
    confirm: renderStepConfirm,
    apply: renderStepApply,
  }[step]();

  const footer = (
    <div className="flex items-center justify-between">
      <div className="text-[10px] text-[color:var(--muted-foreground)]">历史数据导入 · {STEP_LABELS[stepIndex - 1].label}</div>
      <div className="flex gap-3">
        {step === 'apply' ? (
          <>
            {archivePhase === 'failed' && (
              <>
                <button type="button" onClick={() => void runApply()} className="neu-btn-soft !h-[38px]">重试归档</button>
                <button type="button" onClick={abortImport} disabled={aborting} className="neu-btn-soft !h-[38px] is-danger">
                  {aborting ? <Loader2 size={13} className="animate-spin" /> : null}放弃导入
                </button>
              </>
            )}
            {archivePhase === 'done' && (
              <button type="button" onClick={() => onClose()} className="neu-btn-primary !h-[38px]">完成</button>
            )}
          </>
        ) : step === 'confirm' && prepPhase === 'failed' ? (
          <>
            <button type="button" onClick={() => void runPrepare()} className="neu-btn-soft !h-[38px]">重试</button>
            <button type="button" onClick={abortImport} disabled={aborting} className="neu-btn-soft !h-[38px] is-danger">
              {aborting ? <Loader2 size={13} className="animate-spin" /> : null}放弃导入
            </button>
          </>
        ) : (
          <>
            {/* 附件一旦上传（建项完成），文件集已落库——确认步不可回归集步改归属，
                改归属走确认步「移回」触发下次对账 */}
            {step !== 'folder' && step !== 'confirm' && (
              <button type="button" className="neu-btn-soft !h-[38px]" onClick={() => setStep(step === 'method' ? 'folder' : 'organize')}>
                <ChevronLeft size={14} /> 上一步
              </button>
            )}
            {step === 'folder' && (
              <button type="button" className="neu-btn-soft !h-[38px]" onClick={onClose}>取消</button>
            )}
            {step === 'folder' && (
              <button type="button" disabled={files.length === 0} onClick={() => setStep('method')} className="neu-btn-primary !h-[38px]">下一步<ChevronRight size={14} /></button>
            )}
            {step === 'method' && (
              <button type="button" disabled={!methodStepValid} onClick={enterOrganize} className="neu-btn-primary !h-[38px]">下一步<ChevronRight size={14} /></button>
            )}
            {step === 'organize' && (
              <button type="button" onClick={() => { setActiveConfirmStage(stages[0]?.key ?? null); setStep('confirm'); void runPrepare(); }} className="neu-btn-primary !h-[38px]">下一步<ChevronRight size={14} /></button>
            )}
            {step === 'confirm' && (
              <button type="button"
                disabled={!(prepPhase === 'ready' || prepPhase === 'stale') || !stages.every((s) => confirmedStages.has(s.key))}
                onClick={() => { setStep('apply'); void runApply(); }} className="neu-btn-primary !h-[38px]">开始导入</button>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <>
      <Modal
        open={open}
        onClose={handleWizardClose}
        size="4xl"
        closeOnBackdrop={!executing}
        closeOnEsc={!executing}
        icon={<FolderOpen size={14} />}
        title="历史数据导入"
        description={step === 'folder' ? '将历史项目的文件夹归档导入平台，形成与手工办理一致的台账记录' : undefined}
        footer={footer}
      >
        {renderStepRail()}
        {stepBody}
      </Modal>

      {preview && (
        <div className="fixed inset-0 z-[660] flex flex-col">
          <div className="wb-overlay-backdrop" onClick={closePreview} />
          <div className="relative m-4 flex h-[calc(100%-2rem)] flex-col overflow-hidden wb-modal-shell">
            <div className="flex shrink-0 items-center gap-3 px-6 pt-5 pb-4">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px] text-[var(--accent)]"><Eye size={14} /></span>
              <span className="min-w-0 flex-1 truncate text-base font-bold">{preview.name}</span>
              <button type="button" onClick={closePreview} className="neu-btn-xs !p-1.5"><X size={14} /></button>
            </div>
            <div className="mx-6 h-px" style={{ background: 'oklch(0.6 0.04 258 / 0.16)' }} />
            <div className="min-h-0 flex-1 overflow-auto p-4">
              <FilePreviewPane
                projectId="history-import"
                file={{ fileName: preview.name } as ProjectManagementAttachment}
                urlOverride={preview.url}
              />
            </div>
          </div>
        </div>
      )}

      {confirmDialog}
    </>
  );
}
