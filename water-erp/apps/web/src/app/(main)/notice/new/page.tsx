'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  createAnnouncement, updateAnnouncement, listAnnouncements,
  listAttachments, addAttachment, removeAttachment, uploadFile, getBidDocument, listPublisherCompanies,
  aiGenerateAnnouncementField, aiGenerateAnnouncementBody,
} from '@/lib/api/announcement';
import type { AnnouncementType, AnnouncementStatus, AnnouncementAttachment, BidDocumentManage } from '@/lib/api/announcement';
import { handleListFormatPaste } from '@/lib/paste-list-format';
import { NOTICE_DOC_CONTENT_CSS } from '@/lib/notice-doc-content-css';
import { AddendumRefDocSection } from '@/components/notice/bid-doc-edit-section';
import { UploadProgressRow } from '@/components/upload/upload-progress-row';
import { Upload, PlusCircle, Save, Send, FolderKanban, Megaphone, Search, X, Sparkles, Wand2, Loader2 } from 'lucide-react';
import { RichTextEditor } from '@/components/rich-text-editor';
import { useConfirm } from '@/components/workbench/use-confirm';
import { normalizeAnnouncementContentHtml } from '@/lib/announcement-prose';
import { NoticePublishPreviewModal } from '@/components/notice/notice-publish-preview-modal';
import { PublishConfigSection, DEFAULT_PUBLISH_CONFIG, configToMetadata, type PublishConfig } from '@/components/notice/publish-config-section';
import { Modal } from '@/components/workbench';
import { SearchSelect } from '@/components/workbench/search-select';
import { fetchProjectManagementList, fetchPmBidProjectRefs } from '@/lib/api/project-management';
import { localDateInputValue } from '@/lib/local-date';
import { ATTACHMENT_ACCEPT, ATTACHMENT_HINT, validateAttachmentFile } from '@/lib/upload-rules';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { fetchCurrentUser } from '@/lib/api/auth';
import { userFacingMessage } from '@water-erp/client';
import { bidDocumentLabel } from '@water-erp/shared';

/** 可手工新建的公告类型。
 *  采购公告（BID_NOTICE）、流标公告（FAILED_BID_NOTICE）、中标公告（WIN_BID_NOTICE）
 *  在项目管理中随流程进行制作和发布，均不在此创建（2026-11-06 文案口径）。
 *  2026-10-16 用户裁定：中标公告（PRE_WIN_NOTICE）、成交公告（WIN_NOTICE）、合同公告（CONTRACT_NOTICE）、
 *  履行结果公告（PERFORMANCE_NOTICE）同样收归项目向导（announcement-publish-wizard）
 *  生成——此四类不再提供手工创建入口。
 *  2026-11-11 用户裁定：补遗公告（ADDENDUM，经项目变更登记后由变更流程发布）、
 *  资格预审公告（PREQUAL_NOTICE）不再提供手工创建入口——类型联合/字段表保留，
 *  供 notice/[id] 编辑既有公告与项目变更补遗链路使用。 */
type NoticeType =
  | 'ADDENDUM'
  | 'PREQUAL_NOTICE'
  | 'POLICY'
  | 'PLATFORM';

/** 本页类型选择器实际开放的类型（2026-11-11） */
const CREATABLE_TYPES: NoticeType[] = ['POLICY', 'PLATFORM'];

const typeLabel: Record<NoticeType, string> = {
  ADDENDUM: '补遗公告', PREQUAL_NOTICE: '资格预审公告', POLICY: '政策法规', PLATFORM: '平台通知',
};

interface MetaField { key: string; label: string; area?: boolean; date?: boolean; ph?: string; required?: boolean }

/** datetime-local 值归一：存量纯日期（2026-07-01）补 T00:00，否则控件显示空；已合规/空原样 */
function toDateInputValue(raw: string): string {
  if (!raw) return '';
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00` : raw;
}
/** 四类型结构化字段（2026-11-06 用户裁定逐项优化——每个字段都有实际意义且在三端详情页渲染；
 *  ph=填写引导占位符。展示端字段表须与本表同步：web notice-view、public lib/announcements、
 *  supplier 公告详情 ANNO_TYPE_META） */
const TYPE_META: Record<NoticeType, MetaField[]> = {
  // C5（GB/T 43711 7.2.6）：采购文件澄清/修改 → 补遗公告（发布后自动通知已获取文件的供应商）
  // projectCode 不在通用网格——移入「关联信息」区块（选择器自动带出，2026-10-16；手填入口 2026-11-06 删除）
  ADDENDUM: [
    { key: 'changes', label: '澄清/修改内容', area: true, required: true, ph: '逐条列出对采购文件的澄清或修改事项' },
    // 开标时间调整（openTimeChanged/newOpenTime）为专用行渲染（segment + 窄时间框），不在通用网格
  ],
  // 7.2.3 资格预审公告：供应商按公告约定提交资格预审申请。原「预审名称」与公告标题重复（2026-11-06 删），
  // 改收「申请人资格条件」——资格预审公告的法定核心内容
  PREQUAL_NOTICE: [
    { key: 'requirements', label: '申请人资格条件', area: true, ph: '资质等级、类似业绩、财务状况、人员配置等要求' },
    { key: 'method', label: '预审方式', ph: '合格制 / 有限数量制' },
    { key: 'applyDeadline', label: '申请截止时间', date: true },
    { key: 'documents', label: '需提交的申请材料', area: true, ph: '营业执照、资质证书、业绩证明、财务报表等' },
    { key: 'validUntil', label: '预审结果有效期', date: true },
    { key: 'contact', label: '联系方式', ph: '联系人及电话' },
  ],
  POLICY: [
    { key: 'docNo', label: '文号', ph: '如 川水发〔2026〕12 号' },
    { key: 'issuer', label: '发布机关', ph: '如：国资委' },
    { key: 'effectiveDate', label: '生效日期', date: true },
    { key: 'status', label: '时效状态', ph: '现行有效 / 已修订 / 已废止' },
    { key: 'scope', label: '适用范围', area: true, ph: '适用的业务、单位或人员范围' },
  ],
  PLATFORM: [
    { key: 'impactScope', label: '影响范围', ph: '受影响的门户与用户，如 全部用户 / 供应商门户' },
    { key: 'changes', label: '功能变化', area: true, ph: '本次更新新增、调整或下线的功能' },
    { key: 'schedule', label: '时间安排', ph: '上线/维护时间窗，如 2026-11-08 22:00–24:00' },
    { key: 'guide', label: '操作指引', area: true, ph: '受影响用户的应对步骤' },
    { key: 'support', label: '支持渠道', ph: '咨询电话或平台客服入口' },
  ],
};

/** 项目绑定类公告：projectCode 字段同步写入 relatedProjectCode（供项目反查/期满派生/发布联动） */
const PROJECT_LINKED_TYPES: NoticeType[] = ['ADDENDUM', 'PREQUAL_NOTICE'];

const Step = ({ n }: { n: number }) => (
  <span className="flex h-[18px] w-[18px] items-center justify-center rounded-md text-[10px] font-extrabold bg-[var(--accent)] text-white">{n}</span>
);

/** 关联条目（项目/公告）选择器弹窗：搜索 + 列表 + 空态，选中即回调（2026-10-16 关联信息区块） */
function LinkOptionPicker({ open, title, hint, busy, options, query, onQuery, onPick, onClose }: {
  open: boolean;
  title: string;
  hint: string;
  busy: boolean;
  options: { id: string; primary: string; secondary?: string | null }[];
  query: string;
  onQuery: (q: string) => void;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? options.filter(o => o.primary.toLowerCase().includes(q) || (o.secondary || '').toLowerCase().includes(q))
    : options;
  return (
    <Modal open={open} onClose={onClose} title={title} size="xl"
      footer={<span className="text-xs text-[var(--muted-foreground)]">{hint}</span>}>
      <div className="relative mb-3">
        <Search size={14} className="absolute left-3 top-1/2 z-10 -translate-y-1/2 text-[var(--muted-foreground)]" />
        {/* !pl-9：压过 .neu-input 自带 padding-left（操作日志/供应商库同款口径），否则文字与放大镜重叠 */}
        <input autoFocus value={query} onChange={e => onQuery(e.target.value)} placeholder="搜索名称 / 编号…" className="neu-input !pl-9" />
      </div>
      {busy ? (
        <p className="py-8 text-center text-xs text-[var(--muted-foreground)]">加载中…</p>
      ) : filtered.length === 0 ? (
        <p className="py-8 text-center text-xs text-[var(--muted-foreground)]">无可选项</p>
      ) : (
        <div className="max-h-[46vh] space-y-1.5 overflow-y-auto tender-scroll pr-1">
          {filtered.map(o => (
            <button key={o.id} type="button" onClick={() => onPick(o.id)}
              className="w-full rounded-xl border border-[oklch(0.6_0.04_258_/_0.14)] bg-[oklch(1_0_0_/_0.45)] px-4 py-3 text-left transition-all hover:border-[rgba(107,149,240,0.4)] hover:bg-[oklch(1_0_0_/_0.7)]">
              <div className="truncate text-sm font-semibold text-[color:var(--foreground)]">{o.primary}</div>
              {o.secondary && <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--muted-foreground)]">{o.secondary}</div>}
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}

export default function NewNoticePage() {
  const router = useRouter();
  const [annId, setAnnId] = useState<string | null>(null);
  // 已发布标记：publish 成功后 router.push 生效前的窗口期内，再点「保存草稿」会把
  // 已发布公告降级回 DRAFT——用 ref 拦住（2026-09-29 健壮性复查补充）
  const publishedRef = useRef(false);
  // 最近一次保存的完整响应（发布后取 openTimeSyncWarning 警示面）
  const savedResultRef = useRef<any>(null);
  const [type, setType] = useState<NoticeType>('POLICY');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [summary, setSummary] = useState('');
  const [isTop, setIsTop] = useState(false);
  const [publishDate, setPublishDate] = useState(localDateInputValue());
  const [metadata, setMetadata] = useState<Record<string, string>>({});
  const [publishConfig, setPublishConfig] = useState<PublishConfig>({ ...DEFAULT_PUBLISH_CONFIG });
  const [busy, setBusy] = useState(false);

  const [attachments, setAttachments] = useState<AnnouncementAttachment[]>([]);

  // ── 关联信息（补遗/资格预审，2026-10-16）：关联项目 / 关联采购公告，均限本公司（服务端公司隔离）──
  // 补遗公告、资格预审公告须挂在具体项目上（补遗发布联动/资格预审反查），改自由手输为选择器 + 手填兜底
  const isProjectLinked = type === 'ADDENDUM' || type === 'PREQUAL_NOTICE';
  const [publisher, setPublisher] = useState(''); // 发布单位（登录人公司，发布时标明）
  // procurementMethod：补遗「改变开标时间」提示里按采购方式取「标书／响应文件」（bidDocumentLabel）
  const [linkedProject, setLinkedProject] = useState<{ id: string; title: string; projectCode?: string | null; procurementMethod?: string | null } | null>(null);
  const [linkedAnnouncement, setLinkedAnnouncement] = useState<{ id: string; title: string; relatedProjectCode?: string | null } | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [annPickerOpen, setAnnPickerOpen] = useState(false);
  const [projectOptions, setProjectOptions] = useState<ProjectManagementItem[] | null>(null); // null=未加载
  const [annOptions, setAnnOptions] = useState<{ id: string; title: string; relatedProjectCode?: string | null; publishDate?: string | null }[] | null>(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [projectQuery, setProjectQuery] = useState('');
  const [annQuery, setAnnQuery] = useState('');

  const [bidDoc, setBidDoc] = useState<BidDocumentManage | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();

  const onTypeChange = (t: NoticeType) => {
    setType(t); setMetadata(t === 'ADDENDUM' ? { refBidDoc: '', openTimeChanged: '', newOpenTime: '' } : {});
    setLinkedProject(null); setLinkedAnnouncement(null); setProjectQuery(''); setAnnQuery('');
    setBidDoc(null);
  };

  // 发布单位：登录人公司（后端 create 时 stampFor 落 companyName 快照，此处仅展示口径一致）。
  // admin（2026-12-08 用户裁定）：发布单位可选「/（适用所有公司）」= 平台级公告（落 companyId=null，
  // 全员可见），或代任意公司发布——公司列表取 GET /companies，默认登录人公司；非 admin 维持只读。
  const [me, setMe] = useState<{ role?: string; company?: string | null } | null>(null);
  const [companies, setCompanies] = useState<Array<{ id: string; name: string }>>([]);
  const [publisherChoice, setPublisherChoice] = useState<string | null>(null); // null=默认登录人公司
  const isAdmin = me?.role === 'admin';
  const myCompanyId = companies.find(c => c.name === me?.company)?.id ?? '';
  useEffect(() => { fetchCurrentUser().then(u => { setPublisher(u.company || ''); setMe(u); }).catch(() => {}); }, []);
  useEffect(() => {
    if (me?.role !== 'admin') return;
    let alive = true;
    listPublisherCompanies()
      .then(list => { if (alive) setCompanies(list); })
      .catch(() => { if (alive) setCompanies([]); });
    return () => { alive = false; };
  }, [me?.role]);

  // 结构化长文本字段「AI 生成/优化」（2026-12-09）：值为空=结合上下文生成、非空=优化润色；
  // 上下文=标题/类型/正文/已填兄弟字段；单飞（忙期间全字段按钮禁用），结果回填草稿表单不落库
  const [aiFieldBusy, setAiFieldBusy] = useState<string | null>(null);
  const aiGenerateField = async (f: { key: string; label: string }) => {
    if (aiFieldBusy) return;
    setAiFieldBusy(f.key);
    try {
      const r = await aiGenerateAnnouncementField({
        fieldKey: f.key,
        fieldLabel: f.label,
        currentValue: metadata[f.key] || '',
        context: {
          title,
          typeLabel: typeLabel[type],
          content,
          siblings: Object.fromEntries(
            TYPE_META[type].filter(x => x.key !== f.key).map(x => [x.label, metadata[x.key] || '']),
          ),
        },
      });
      if (r.content) setMetadata(m => ({ ...m, [f.key]: r.content }));
      else toast.error('AI 未返回内容，请稍后重试');
    } catch (e) {
      toast.error(userFacingMessage(e, 'AI 生成失败，请稍后重试'));
    } finally {
      setAiFieldBusy(null);
    }
  };

  // 正文双按钮（2026-12-09 用户裁定）：「AI 生成/优化」按正文空否自动选模式（空=结合字段
  // 上下文生成、非空=润色改写），「自动调整格式」固定 format——服务端要求 optimize/format
  // 正文须有文字，格式按钮对空正文先拦（AI 按钮空正文走 generate 不受影响）；两按钮共享
  // 单飞 busy。上下文=标题/类型/TYPE_META 全字段（正文自身不在 siblings）；结果过公文
  // 归一后回填编辑器（与各读端归一同款，幂等）。
  const [aiBodyBusy, setAiBodyBusy] = useState<'ai' | 'format' | null>(null);
  const bodyHasText = () => content.replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, '').trim().length > 0;
  const runBodyAi = async (which: 'ai' | 'format') => {
    if (aiBodyBusy) return;
    const hasText = bodyHasText();
    if (which === 'format' && !hasText) { toast.error('正文为空，请先生成或填写内容'); return; }
    setAiBodyBusy(which);
    try {
      const r = await aiGenerateAnnouncementBody({
        mode: which === 'format' ? 'format' : hasText ? 'optimize' : 'generate',
        title,
        typeLabel: typeLabel[type],
        currentValue: content,
        siblings: Object.fromEntries(TYPE_META[type].map(x => [x.label, metadata[x.key] || ''])),
        // 结尾落款（2026-12-10 用户裁定「若有发布单位，右下角需要落款和日期」）：
        // 发布单位=admin 选定/登录人的公司名（平台级「/」不落款），日期=发布时间字段
        publisherName: publisherChoice === '__platform__'
          ? ''
          : companies.find(c => c.id === (publisherChoice ?? myCompanyId))?.name ?? publisher,
        publishDate,
      });
      if (r.content) setContent(normalizeAnnouncementContentHtml(r.content, title));
      else toast.error(which === 'format' ? '未产生格式调整，正文已是规范结构' : 'AI 未返回内容，请稍后重试');
    } catch (e) {
      toast.error(userFacingMessage(e, which === 'format' ? '格式调整失败，请稍后重试' : 'AI 生成失败，请稍后重试'));
    } finally {
      setAiBodyBusy(null);
    }
  };

  const openProjectPicker = () => {
    setProjectPickerOpen(true);
    if (projectOptions === null) {
      setPickerBusy(true);
      // GET /project-management 已按登录人公司隔离（非 admin 强制本公司；admin 默认全部公司视野）
      // 关联项目只能选自己的（2026-11-06 用户裁定）——mine=true 服务端强制本人创建
      fetchProjectManagementList('ACTIVE', undefined, true)
        .then(setProjectOptions)
        .catch(() => { toast.error('项目列表加载失败'); setProjectOptions([]); })
        .finally(() => setPickerBusy(false));
    }
  };

  const openAnnPicker = () => {
    setAnnPickerOpen(true);
    if (annOptions === null) {
      setPickerBusy(true);
      // GET /announcements 已按登录人公司隔离；仅列已发布采购公告（补遗/预审的对象）
      listAnnouncements({ type: 'BID_NOTICE', status: 'PUBLISHED', pageSize: 100 })
        .then(res => setAnnOptions(res.items || []))
        .catch(() => { toast.error('公告列表加载失败'); setAnnOptions([]); })
        .finally(() => setPickerBusy(false));
    }
  };

  const pickProject = (id: string) => {
    const p = (projectOptions || []).find(x => x.id === id);
    if (!p) return;
    setLinkedProject(p);
    setMetadata(prev => ({ ...prev, projectCode: p.projectCode || '' }));
    // 标题为空时按类型给建议标题（可改）
    if (!title.trim()) setTitle(type === 'ADDENDUM' ? `关于「${p.title}」的补遗公告` : `${p.title}资格预审公告`);
    setProjectPickerOpen(false); setProjectQuery('');
  };

  const pickAnnouncement = (id: string) => {
    const a = (annOptions || []).find(x => x.id === id);
    if (!a) return;
    setLinkedAnnouncement(a);
    setMetadata(prev => ({
      ...prev,
      relatedAnnouncementTitle: a.title,
      // 关联公告可带出项目编号（采购公告发布时必挂 relatedProjectCode）；未带则不覆盖已填值
      ...(a.relatedProjectCode && !prev.projectCode ? { projectCode: a.relatedProjectCode } : {}),
    }));
    setAnnPickerOpen(false); setAnnQuery('');
  };

  /** 补遗「改变开标时间」：预填所关联项目当前轮的开标时间（只读 refs，不建项目；
   *  已有值不覆盖；取不到留空由用户填写） */
  const enableOpenTimeChange = async () => {
    setMetadata(prev => ({ ...prev, openTimeChanged: '1' }));
    if (metadata.newOpenTime) return;
    const pmId = linkedProject?.id;
    if (!pmId) return;
    try {
      const refs = await fetchPmBidProjectRefs(pmId);
      const ref = [...(refs || [])].sort((a, b) => (b.round ?? 0) - (a.round ?? 0))[0];
      const raw = ref?.openTime || ref?.roundOpeningTime;
      if (!raw) return;
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return;
      const pad = (n: number) => String(n).padStart(2, '0');
      const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      setMetadata(prev => (prev.newOpenTime ? prev : { ...prev, newOpenTime: local }));
    } catch { /* 预填失败不阻塞——留空由用户填写 */ }
  };

  const loadExtras = useCallback(async () => {
    if (!annId) return;
    try { setAttachments(await listAttachments(annId)); } catch {}
    // 补遗公告引用的采购文件（2026-11-06）：与采购公告同链回显
    if (type === 'ADDENDUM') { try { setBidDoc(await getBidDocument(annId)); } catch { setBidDoc(null); } }
  }, [annId, type]);
  useEffect(() => { loadExtras(); }, [loadExtras]);

  /** 表单结构化字段 → metadata（2026-12-09 抽取）：保存与发布预览共用同一份组装——
   *  预览所见即发布后门户读到的 meta，两处不再各拼各的 */
  const buildFormMeta = () => {
    const meta: Record<string, any> = {};
    for (const f of TYPE_META[type]) if (metadata[f.key]?.trim()) meta[f.key] = metadata[f.key].trim();
    // 补遗「引用采购文件」开关与「开标时间调整」随 meta 落库（2026-11-06；关=不写键）
    if (type === 'ADDENDUM') {
      if (metadata.refBidDoc === '1') meta.refBidDoc = '1';
      if (metadata.openTimeChanged === '1') {
        meta.openTimeChanged = '1';
        if (metadata.newOpenTime) meta.newOpenTime = metadata.newOpenTime;
      }
    }
    // 关联信息（2026-10-16）：projectCode/relatedAnnouncementTitle 移入选择器区块、不在 TYPE_META，须显式带走
    if (isProjectLinked) {
      if (metadata.projectCode?.trim()) meta.projectCode = metadata.projectCode.trim();
      if (metadata.relatedAnnouncementTitle?.trim()) meta.relatedAnnouncementTitle = metadata.relatedAnnouncementTitle.trim();
    }
    return meta;
  };

  const saveNew = async (targetStatus: AnnouncementStatus): Promise<string | null> => {
    if (!title.trim()) { toast.error('请填写标题'); return null; }
    // 定时发布模式下「发布」按钮实际保存为 DRAFT（scheduler 到点自动发布）
    const actualStatus: AnnouncementStatus =
      targetStatus === 'PUBLISHED' && publishConfig.scheduleMode === 'scheduled' && publishConfig.scheduledPublishDate
        ? 'DRAFT'
        : targetStatus;
    setBusy(true);
    const meta = buildFormMeta();
    // draft 闸（2026-10-23 修正）：剥除定时字段看用户动作（targetStatus）而非落库态（actualStatus——
    // 定时发布落库态也是 DRAFT，误用致 scheduler 永不发布，补遗定时失效实录）；保存草稿仍剥除，防误定时。
    const finalMeta = configToMetadata(publishConfig, meta, { draft: targetStatus === 'DRAFT' });
    const payload: any = { title, content, type, summary, status: actualStatus, isTop, publishDate, metadata: finalMeta };
    // 项目绑定类公告挂项目编号：补遗公告供发布联动（补遗计数 + 供应商定向通知）；
    // 资格预审公告供项目反查与列表关联（中标/成交/合同/履行结果四类已收归项目向导，2026-10-16）
    if (PROJECT_LINKED_TYPES.includes(type) && meta.projectCode) payload.relatedProjectCode = meta.projectCode;
    // 发布单位（2026-12-08）：admin 的选择只随 create 上送——update 不改归属（快照仅建时定）；
    // 默认登录人公司不上送（走后端 stampFor 等价），「/」上 platformWide、他家公司上代发 id
    if (!annId && isAdmin) {
      if (publisherChoice === '__platform__') payload.platformWide = true;
      else if (publisherChoice && publisherChoice !== myCompanyId) payload.publisherCompanyId = publisherChoice;
    }
    try {
      // P0 修复（2026-09-28 审计）：已保存过草稿（annId 存在）时必须 update 原记录——
      // 此前无条件 create，导致「保存草稿→传附件→发布」必产生孤儿草稿且附件滞留旧记录，
      // 多次点「保存草稿」也会每点新建一条
      const saved = annId
        ? await updateAnnouncement(annId, payload)
        : await createAnnouncement(payload);
      setAnnId(saved.id);
      savedResultRef.current = saved;
      return saved.id;
    } catch (e: any) { toast.error(userFacingMessage(e, '保存失败')); return null; }
    finally { setBusy(false); }
  };

  /** 附件/采购文件上传前的按需落草稿（2026-11-06 用户裁定：不再要求先手工保存草稿）——
   *  标题为空时以「未命名{类型}」占位自动建草稿，上传即绑定本记录；后续正常编辑覆盖标题 */
  const ensureDraft = useCallback(async (): Promise<string | null> => {
    if (publishedRef.current) { toast.error('公告已发布，如需调整请从详情页操作'); return null; }
    if (annId) return annId;
    if (busy) return null;
    const fallbackTitle = title.trim() || `未命名${typeLabel[type]}`;
    if (!title.trim()) setTitle(fallbackTitle);
    const id = await saveNew('DRAFT');
    if (id) toast.info('已自动保存草稿');
    return id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annId, busy, title, type, publishConfig, metadata, content, summary, isTop, publishDate, linkedProject, linkedAnnouncement, isAdmin, publisherChoice, myCompanyId]);

  const saveDraft = async () => {
    if (publishedRef.current) { toast.error('公告已发布，如需调整请从详情页操作'); return; }
    const id = await saveNew('DRAFT');
    if (id) {
      // 定时保留提示（2026-10-29 裁定，审计 D）：保存草稿不再静默剥定时——定时态明确告知照常生效
      if (publishConfig.scheduleMode === 'scheduled' && publishConfig.scheduledPublishDate) {
        toast.info(`草稿已保存，定时发布仍生效（${publishConfig.scheduledPublishDate.replace('T', ' ')}）`);
      } else {
        toast.success('草稿已保存');
      }
      loadExtras();
    }
  };
  // 发布拆两段（2026-12-09 用户裁定，公告正文 AI+发布预览确认 spec §C）：发布按钮只做校验段
  // （不通过仍原地 toast、不弹窗），通过后弹发布预览——「确认发布」才执行落库段（行为零变化）。
  const [previewOpen, setPreviewOpen] = useState(false);
  const startPublish = async () => {
    if (publishConfig.scheduleMode === 'scheduled' && !publishConfig.scheduledPublishDate) {
      toast.error('请设置定时发布时间');
      return;
    }
    // 补遗/资格预审公告必须关联项目（2026-11-06 用户裁定）；关联采购公告为可选
    if ((type === 'ADDENDUM' || type === 'PREQUAL_NOTICE') && !linkedProject) {
      toast.error(`${typeLabel[type]}须先选择关联项目`);
      return;
    }
    // 补遗澄清/修改内容必填（2026-11-06 用户裁定）
    if (type === 'ADDENDUM' && !metadata.changes?.trim()) {
      toast.error('请填写澄清/修改内容');
      return;
    }
    // 补遗选择「改变开标时间」须给出新时间（后端发布时联动项目开标/截标与原采购公告）
    if (type === 'ADDENDUM' && metadata.openTimeChanged === '1' && !metadata.newOpenTime) {
      toast.error('已选择改变开标时间，请填写调整后开标时间');
      return;
    }
    // 补遗声明引用采购文件但尚未上传：发布前确认（同采购公告口径，2026-11-06）
    if (type === 'ADDENDUM' && metadata.refBidDoc === '1' && !bidDoc && publishConfig.scheduleMode === 'immediate'
      && !(await confirm({ message: '该补遗公告声明引用采购文件但尚未上传，确认直接发布？' }))) return;
    setPreviewOpen(true);
  };
  const confirmPublish = async () => {
    if (busy) return;
    const id = await saveNew('PUBLISHED');
    if (id) {
      setPreviewOpen(false);
      publishedRef.current = true;
      toast.success(publishConfig.scheduleMode === 'scheduled' ? `已设定定时发布（${publishConfig.scheduledPublishDate.replace('T', ' ')}）` : '已发布');
      const r = savedResultRef.current;
      if (r?.openTimeSyncWarning) toast.error(r.openTimeSyncWarning);
      router.push(`/notice/${id}`);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* page-hero — 标题卡片 */}
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon">
              <PlusCircle size={17} />
            </div>
            <div>
              <div className="page-hero__title">新建公告</div>
              <div className="page-hero__sub">填写{typeLabel[type]}的基本信息；附件与采购文件可随时上传，配齐后发布</div>
            </div>
          </div>
          <div className="page-hero__right">
            <button onClick={() => router.push('/notice')} className="neu-btn-soft">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
              返回信息列表
            </button>
          </div>
        </div>
      </div>

      {/* 表单卡片 — neu-table-card */}
      <div className="neu-table-card p-5 space-y-6">
        {/* ① 信息类型 */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
            <Step n={1} />信息类型
          </legend>
          <div className="neu-tab-bar">
            {CREATABLE_TYPES.map((t) => (
              <span key={t} className="flex items-center gap-1">
                <button
                  onClick={() => onTypeChange(t)}
                  className={`neu-tab ${type === t ? 'is-active' : ''}`}
                  disabled={!!annId}
                >
                  {typeLabel[t]}
                </button>
              </span>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-[var(--muted-foreground)]">
            采购公告、流标公告、中标公告在项目管理中随流程进行制作和发布；变更公告、补遗公告经项目变更登记后由变更流程发布——均不在此处创建。
          </p>
        </fieldset>

        <hr className="wb-section-rule" />

        {/* ② 基本信息 */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
            <Step n={2} />基本信息
          </legend>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className="space-y-1">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">当前状态</span>
              <input value="草稿" disabled className="neu-input !text-[var(--muted-foreground)]" />
            </label>
            <label className="space-y-1">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">发布时间</span>
              <input type="date" value={publishDate} onChange={e => setPublishDate(e.target.value)} className="neu-input" />
            </label>
            {/* 发布单位（2026-10-16）：发布的公告必须标明公司——创建时后端按登录人 stampFor 落快照，此处同步展示。
                admin（2026-12-08）：可选「/（适用所有公司）」= 平台级公告，或代任意公司发布。
                2026-12-09 用户点名：本控件对齐注册页公司选择（SearchSelect 瓷片形态）——notice 域
                「下拉保持原生」裁定的显式例外（同 2026-12-02 评分标准「类别」胶囊先例，勿推及其他编写域下拉） */}
            <label className="space-y-1">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">发布单位</span>
              {isAdmin && companies.length > 0 ? (
                <SearchSelect
                  options={[
                    { value: '__platform__', label: '/（适用所有公司）' },
                    ...companies.map(c => ({ value: c.id, label: c.name })),
                  ]}
                  value={publisherChoice ?? myCompanyId}
                  onPick={o => setPublisherChoice(o.value)}
                  placeholder="选择发布单位"
                  searchPlaceholder="搜索公司…"
                  emptyText="无匹配公司"
                  panelMinWidth={260}
                  ariaLabel="发布单位"
                />
              ) : (
                <input value={publisher || '账号未归属公司，发布后将无法标明'} disabled
                  className={`neu-input ${publisher ? '' : '!text-[var(--danger)]'}`} />
              )}
            </label>
          </div>
          <label className="space-y-1 mt-4 block">
            <span className="text-xs font-semibold text-[var(--muted-foreground)]">标题</span>
            <input value={title} onChange={e => setTitle(e.target.value)} className="neu-input" placeholder="信息标题..." />
          </label>
          <label className="flex items-center gap-2 mt-3 text-sm text-[var(--muted-foreground)] cursor-pointer">
            <input type="checkbox" checked={isTop} onChange={e => setIsTop(e.target.checked)} className="neu-checkbox" />置顶
          </label>
        </fieldset>

        <hr className="wb-section-rule" />

        {/* ③ 关联信息（补遗/资格预审）：选择器限本公司项目/公告（服务端公司隔离），保留手填兜底 */}
        {isProjectLinked && (
          <fieldset>
            <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
              <Step n={3} />关联信息（仅本公司项目 / 公告；项目必选、公告可选）
            </legend>
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={openProjectPicker} className="neu-btn-soft"><FolderKanban size={14} />选择关联项目 <span className="text-[var(--danger)]">*</span></button>
                {linkedProject ? (
                  <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[oklch(0.6_0.04_258_/_0.16)] bg-[color-mix(in_oklch,var(--accent)_7%,transparent)] px-2.5 py-1.5 text-xs text-[color:var(--foreground)]">
                    {linkedProject.projectCode && <span className="font-mono text-[10px] text-[var(--accent-strong)]">{linkedProject.projectCode}</span>}
                    <span className="truncate font-semibold">{linkedProject.title}</span>
                    <button type="button" aria-label="清除关联项目" title="清除关联项目"
                      onClick={() => { setLinkedProject(null); setMetadata(prev => ({ ...prev, projectCode: '' })); }}
                      className="ml-0.5 rounded p-0.5 text-[var(--muted-foreground)] transition-colors hover:bg-[oklch(0.55_0.04_258_/_0.1)] hover:text-[var(--danger)]">
                      <X size={12} />
                    </button>
                  </span>
                ) : (
                  <span className="text-xs text-[var(--muted-foreground)]">必选——关联本公司项目</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={openAnnPicker} className="neu-btn-soft"><Megaphone size={14} />选择关联采购公告</button>
                {linkedAnnouncement ? (
                  <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-[oklch(0.6_0.04_258_/_0.16)] bg-[color-mix(in_oklch,var(--accent)_7%,transparent)] px-2.5 py-1.5 text-xs text-[color:var(--foreground)]">
                    <span className="truncate font-semibold">{linkedAnnouncement.title}</span>
                    <button type="button" aria-label="清除关联公告" title="清除关联公告"
                      onClick={() => { setLinkedAnnouncement(null); setMetadata(prev => ({ ...prev, relatedAnnouncementTitle: '' })); }}
                      className="ml-0.5 rounded p-0.5 text-[var(--muted-foreground)] transition-colors hover:bg-[oklch(0.55_0.04_258_/_0.1)] hover:text-[var(--danger)]">
                      <X size={12} />
                    </button>
                  </span>
                ) : (
                  <span className="text-xs text-[var(--muted-foreground)]">可选——关联本公司的已发布采购公告</span>
                )}
              </div>
              {/* 项目编号由选择项目/关联公告自动带出（随 PROJECT_LINKED_TYPES 写入 relatedProjectCode，发布联动/项目反查）；2026-11-06 用户裁定删除手填修正入口 */}
            </div>
          </fieldset>
        )}

        {isProjectLinked && <hr className="wb-section-rule" />}

        {/* ③/④ 结构化元数据（有项目关联区块时顺延一步） */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
            <Step n={isProjectLinked ? 4 : 3} />{typeLabel[type]} — 关键信息（按字段填写，发布后随公告展示）
          </legend>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {TYPE_META[type].map(f => {
              const val = metadata[f.key] || '';
              return (
                <div key={f.key} className={f.area ? 'sm:col-span-2' : ''}>
                  {/* AI 生成/优化（2026-12-09）：仅长文本字段（area）——短文本多为事实性字段
                      （文号/日期/联系方式），AI 易编造不加 */}
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--muted-foreground)]">{f.label}{f.required && <span className="text-[var(--danger)]"> *</span>}</span>
                    {/* AI 钮图标化（2026-12-10 用户裁定「过于散乱」）：文字按钮在字段间读起来
                        像内容噪声——改 ✨ 图标 + 悬浮提示（忙态转圈），语义进 title/aria-label */}
                    {f.area && (
                      <button type="button" onClick={() => aiGenerateField(f)} disabled={aiFieldBusy !== null}
                        title={aiFieldBusy === f.key ? 'AI 生成中…' : val.trim() ? 'AI 优化：在现有内容上润色' : 'AI 生成：结合标题与正文生成'}
                        aria-label={aiFieldBusy === f.key ? 'AI 生成中' : val.trim() ? 'AI 优化' : 'AI 生成'}
                        className="neu-btn-xs is-info shrink-0">
                        {aiFieldBusy === f.key ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                      </button>
                    )}
                  </div>
                  <label className="block">
                    {f.area
                      ? <textarea value={val} placeholder={f.ph} onChange={e => setMetadata({ ...metadata, [f.key]: e.target.value })} onPaste={e => handleListFormatPaste(e, next => setMetadata({ ...metadata, [f.key]: next }))} className="neu-input h-20 resize-y" />
                      : f.date
                        ? <input type="datetime-local" value={toDateInputValue(val)} onChange={e => setMetadata({ ...metadata, [f.key]: e.target.value })} className="neu-input" />
                        : <input value={val} placeholder={f.ph} onChange={e => setMetadata({ ...metadata, [f.key]: e.target.value })} className="neu-input" />
                    }
                  </label>
                </div>
              );
            })}
          </div>
          {/* 补遗：开标时间调整（2026-11-06 用户裁定）——不改变沿用所关联公告/项目的开标时间；
              改变则发布时投标截止时间随开标时间调整（10 分钟铁律随动），原采购公告展示值一并联动。
              「引用采购文件」开关与文件段在下方「附件与采购文件」双栏区块（2026-11-06 UI 重设计） */}
          {type === 'ADDENDUM' && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">开标时间</span>
              <div className="neu-segment" role="group" aria-label="开标时间" data-index={metadata.openTimeChanged === '1' ? '1' : '0'}>
                <span aria-hidden className="neu-segment-thumb" />
                <button type="button" aria-pressed={metadata.openTimeChanged !== '1'} onClick={() => setMetadata({ ...metadata, openTimeChanged: '' })} className="neu-segment-btn">不改变</button>
                <button type="button" aria-pressed={metadata.openTimeChanged === '1'} onClick={enableOpenTimeChange} className="neu-segment-btn">改变</button>
              </div>
              {metadata.openTimeChanged === '1' ? (
                <input type="datetime-local" value={toDateInputValue(metadata.newOpenTime || '')} onChange={e => setMetadata({ ...metadata, newOpenTime: e.target.value })} className="neu-input !w-[13.5rem]" />
              ) : (
                <span className="text-[11px] text-[var(--muted-foreground)]">沿用所关联公告/项目的开标时间</span>
              )}
              {metadata.openTimeChanged === '1' && metadata.newOpenTime && new Date(metadata.newOpenTime).getTime() - Date.now() < 3 * 86400000 && (
                <p className="w-full text-[11px] font-medium text-[var(--warning)]">新开标时间距现在不足 3 日——请保证供应商有足够时间编制{bidDocumentLabel(linkedProject?.procurementMethod)}（GB/T 43711 7.2.6.2）</p>
              )}
            </div>
          )}
        </fieldset>

        <hr className="wb-section-rule" />

        {/* ⑤ 正文 */}
        <fieldset>
          {/* w-full（2026-12-10 用户裁定「按钮放最右侧」）：legend 默认收缩到内容宽，
              ml-auto 推不动——拉满行宽后按钮组才真正贴右 */}
          <legend className="flex w-full items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
            <Step n={isProjectLinked ? 5 : 4} />正文内容
            {/* 正文 AI 双按钮（2026-12-09 用户裁定）：AI 生成/优化（按正文空否自动选模式）+
                自动调整格式——见 runBodyAi；normal-case 抵消 legend 的字距样式 */}
            <span className="ml-auto flex items-center gap-2 normal-case tracking-normal">
              <button type="button" onClick={() => runBodyAi('ai')} disabled={aiBodyBusy !== null} className="neu-btn-xs is-info gap-1">
                <Sparkles size={11} />{aiBodyBusy === 'ai' ? 'AI 生成中…' : bodyHasText() ? 'AI 优化' : 'AI 生成'}
              </button>
              <button type="button" onClick={() => runBodyAi('format')} disabled={aiBodyBusy !== null} className="neu-btn-xs gap-1">
                <Wand2 size={12} />{aiBodyBusy === 'format' ? '调整中…' : '自动调整格式'}
              </button>
            </span>
          </legend>
          {/* 公文排版 WYSIWYG（2026-12-10 用户裁定「标题加粗居中/段落首行缩进/大点加粗」）：
              contentClassName + 规则注入两件配套——此前缺这两件，AI 格式调整输出的类名齐全
              但编辑器渲染无样式（与编辑页同款，单一源 lib/notice-doc-content-css） */}
          <style>{NOTICE_DOC_CONTENT_CSS}</style>
          <RichTextEditor value={content} onChange={setContent} placeholder="开始输入正文内容..." contentClassName="notice-doc-content" />
          {/* 摘要输入已删（2026-10-16 用户裁定）：summary state 保留恒空传参，公开页摘要展示回退 aiSummary/正文截取 */}
        </fieldset>

        <hr className="wb-section-rule" />

        {/* ⑤ 发布配置 */}
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
            <Step n={isProjectLinked ? 6 : 5} />发布配置
          </legend>
          <PublishConfigSection config={publishConfig} onChange={setPublishConfig} />
        </fieldset>

        {/* ⑥ 附件与采购文件 — 随时可传（2026-11-06：免先存草稿 + 补遗双栏并排 UI 重设计）：
            补遗类型左附件右采购文件，其余类型附件独占整行 */}
        <hr className="wb-section-rule" />
        <fieldset>
          <legend className="flex items-center gap-2 mb-3 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">
            <Step n={isProjectLinked ? 7 : 6} />{type === 'ADDENDUM' ? '附件与采购文件' : '附件（公开可下载）'}
          </legend>
          <div className={`grid grid-cols-1 gap-6 ${type === 'ADDENDUM' ? 'lg:grid-cols-[1fr_auto_1fr]' : 'max-w-2xl'}`}>
            <div className="space-y-2">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">附件（公开可下载）</span>
              <AttachmentUploader annId={annId} ensureAnnId={ensureDraft} attachments={attachments} onChanged={loadExtras} />
            </div>
            {type === 'ADDENDUM' && (
              <>
                {/* 双栏中缝 hairline 竖线（与信息类型 tab 分隔同款） */}
                <span aria-hidden className="hidden w-px self-stretch bg-[var(--border)] lg:block" />
                <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--muted-foreground)]">引用采购文件</span>
                  <div className="neu-segment" role="group" aria-label="引用采购文件" data-index={metadata.refBidDoc === '1' ? '1' : '0'}>
                    <span aria-hidden className="neu-segment-thumb" />
                    <button type="button" aria-pressed={metadata.refBidDoc !== '1'} onClick={() => setMetadata({ ...metadata, refBidDoc: '' })} className="neu-segment-btn">不引用</button>
                    <button type="button" aria-pressed={metadata.refBidDoc === '1'} onClick={() => setMetadata({ ...metadata, refBidDoc: '1' })} className="neu-segment-btn">引用</button>
                  </div>
                </div>
                {metadata.refBidDoc === '1' ? (
                  <AddendumRefDocSection annId={annId} bidDoc={bidDoc} onChanged={loadExtras} ensureAnnId={ensureDraft} />
                ) : (
                  <p className="text-[11px] text-[var(--muted-foreground)] py-6 text-center">开启「引用」后补遗附带采购文件下载通道（免费 / 解密），供应商在公告详情下载</p>
                )}
                </div>
              </>
            )}
          </div>
        </fieldset>

        {/* 操作栏 */}
        <div className="flex items-center justify-between gap-3 pt-4 border-t border-[color-mix(in_oklch,var(--muted-foreground)_16%,transparent)]">
          <span className="text-xs text-[var(--muted-foreground)]">{annId ? 'ID: ' + annId.slice(-8) : '未保存'}</span>
          <div className="flex gap-3">
            <button onClick={() => router.push('/notice')} className="neu-btn-soft">取消</button>
            <button onClick={saveDraft} disabled={busy} className="neu-btn-soft is-info disabled:opacity-50">
              <Save size={14} />{busy ? '保存中...' : '保存草稿'}
            </button>
            <button onClick={startPublish} disabled={busy} className="neu-btn-primary disabled:opacity-50">
              <Send size={14} />{busy ? '处理中...' : publishConfig.scheduleMode === 'scheduled' ? '设定时发布' : '发布'}
            </button>
          </div>
        </div>
      </div>

      {/* 关联选择器弹窗：数据源均为公司隔离端点（非 admin 服务端强制本公司；admin 默认全部视野） */}
      {isProjectLinked && (
        <>
          <LinkOptionPicker
            open={projectPickerOpen} title="选择关联项目（本公司）"
            hint="项目列表按登录人公司隔离——仅本公司项目可选，admin 为全部公司视野"
            busy={pickerBusy && projectOptions === null}
            options={(projectOptions || []).map(p => ({ id: p.id, primary: p.title, secondary: p.projectCode }))}
            query={projectQuery} onQuery={setProjectQuery} onPick={pickProject}
            onClose={() => setProjectPickerOpen(false)}
          />
          <LinkOptionPicker
            open={annPickerOpen} title="选择关联采购公告（本公司）"
            hint="仅列本公司的已发布采购公告；选中后自动带出其项目编号"
            busy={pickerBusy && annOptions === null}
            options={(annOptions || []).map(a => ({
              id: a.id, primary: a.title,
              secondary: [a.relatedProjectCode, a.publishDate ? new Date(a.publishDate).toLocaleDateString('zh-CN') + ' 发布' : ''].filter(Boolean).join(' · '),
            }))}
            query={annQuery} onQuery={setAnnQuery} onPick={pickAnnouncement}
            onClose={() => setAnnPickerOpen(false)}
          />
        </>
      )}
      {confirmDialog}
      {/* 发布预览确认弹窗（2026-12-09）：meta 按保存同款组装（configToMetadata 叠发布配置）——预览即落库内容 */}
      <NoticePublishPreviewModal
        open={previewOpen}
        busy={busy}
        onClose={() => setPreviewOpen(false)}
        onConfirm={confirmPublish}
        announcementType={type}
        typeLabel={typeLabel[type]}
        title={title}
        meta={configToMetadata(publishConfig, buildFormMeta())}
        contentHtml={content}
        scheduleMode={publishConfig.scheduleMode}
        scheduledPublishDate={publishConfig.scheduledPublishDate}
        publishDate={publishDate}
        objectionContact={String(metadata.objectionContact ?? '')}
      />
    </div>
  );
}

/* 附件上传器 */
function AttachmentUploader({ annId, ensureAnnId, attachments, onChanged }: { annId: string | null; ensureAnnId: () => Promise<string | null>; attachments: AnnouncementAttachment[]; onChanged: () => void }) {
  const [title, setTitle] = useState('');
  const [uploading, setUploading] = useState(false);
  // 上传行（2026-11-06 上传进度条）：每文件字节进度，行随批次清理
  const [upRows, setUpRows] = useState<Array<{ name: string; pct: number }>>([]);
  const { confirm, dialog } = useConfirm();
  // 附件统一限制（2026-10-19）：多选 + 100MB + 9 扩展白名单，坏文件当场提示并剔除；
  // 未保存草稿时先自动落草稿（2026-11-06：不再要求先手工保存）
  const onUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    const invalid = files.map((f) => validateAttachmentFile(f)).filter(Boolean) as string[];
    const okFiles = files.filter((f) => !validateAttachmentFile(f));
    if (invalid.length > 0) toast.error(invalid[0] + (invalid.length > 1 ? ` 等 ${invalid.length} 个文件被跳过` : ''));
    if (okFiles.length === 0) { e.target.value = ''; return; }
    const targetId = annId ?? (await ensureAnnId());
    if (!targetId) { e.target.value = ''; return; }
    setUploading(true);
    setUpRows(okFiles.map(f => ({ name: f.name, pct: 0 })));
    let done = 0;
    for (let i = 0; i < okFiles.length; i++) {
      const f = okFiles[i];
      try {
        const asset = await uploadFile(f, 'announcement', {
          onProgress: (l, t) => setUpRows(rows => rows.map((r, j) => (j === i ? { ...r, pct: t > 0 ? Math.round((l / t) * 100) : 0 } : r))),
        });
        await addAttachment(targetId, asset.id, title || f.name); done++;
      }
      catch (err: any) { toast.error(`${f.name}：${userFacingMessage(err, '上传失败')}`); }
    }
    if (done > 0) { setTitle(''); toast.success(`已添加 ${done} 个附件`); }
    setUploading(false); setUpRows([]); e.target.value = ''; onChanged();
  };
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="附件标题（可选）" className="neu-input flex-1" />
        <label className={'neu-btn-primary cursor-pointer whitespace-nowrap ' + (uploading ? 'opacity-50' : '')}>
          <Upload size={14} />{uploading ? '上传中...' : '添加附件'}
          <input type="file" multiple accept={ATTACHMENT_ACCEPT} className="hidden" onChange={onUpload} />
        </label>
      </div>
      <p className="text-[11px] text-[var(--muted-foreground)]">{ATTACHMENT_HINT}，可选择多个文件</p>
      {upRows.length > 0 && (
        <div className="space-y-1.5">
          {upRows.map((r, i) => (
            <UploadProgressRow key={i} label={r.name} pct={r.pct} />
          ))}
        </div>
      )}
      {attachments.length === 0 ? <p className="text-xs text-[var(--muted-foreground)]">暂无附件</p> : attachments.map(a => (
        <div key={a.id} className="neu-attachment-item">
          <div><div className="text-sm font-semibold text-[var(--foreground)]">{a.title}</div><div className="text-xs text-[var(--muted-foreground)]">{a.fileAsset.originalName} · {(a.fileAsset.size / 1024).toFixed(0)} KB</div></div>
          <button onClick={async () => { if (!(await confirm({ message: '删除该附件？', danger: true }))) return; await removeAttachment(a.id); onChanged(); }} className="neu-btn-xs is-danger">删除</button>
        </div>
      ))}
      {dialog}
    </div>
  );
}
