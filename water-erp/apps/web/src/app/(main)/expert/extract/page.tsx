'use client';

import { Fragment, useEffect, useState, Suspense, useMemo, useRef, useCallback } from 'react';
import { companyColor } from '@/components/company/company-tag';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { fetchCurrentUser } from '@/lib/api/auth';
import { restoreSyncedDraft, saveDraft, deleteDraft } from '@/lib/api/drafts';
import { localDateInputValue, localTimeInputValue } from '@/lib/local-date';
import { useCompanyInfo } from '@/lib/api/company-info';
import { listBidProjects, previewExtraction, confirmExtraction, sendExtractionNotify, prepRsvpLinks, getExtractionHistory, listSpecialties, fetchExpertDepartmentOptions, specialtyPoolCounts, listPoolCompanies, listExperts, getDemandRepDirectory, getBidProjectDetail, getProjectInvitations, proxyMarkExpertInvitation, retrospectExtraction, analyzeExtractionFiles, analyzeProjectSpecialties, createCustomProject, uploadExtractionFile, setLeader, aiSelectLeaderApi, setCommitteeAssignment, fetchExtractionProfiles, fetchCommitteeAnalysis, createExternalDemandRep, type BidProjectOption, type BidProjectDetail, type ExtractionPreview, type ExtractionSelected, type ExpertListItem, type ExtractionFileAnalysis, type DemandRepDirectoryItem, stampExpertExtractFinalized } from '@/lib/api/expert';
import { TypeaheadCombobox } from '@/components/workbench/typeahead-combobox';
import { UnitSearchSelect } from '@/components/login/unit-search-select';
import { UploadProgressRow } from '@/components/upload/upload-progress-row';
import { StatusBadge, Modal, NeuSelect } from '@/components/workbench';
import { RulesPopover } from '@/components/rules-popover';
import { QuotaMultiSelect } from '@/components/expert/quota-multi-select';
import { StepTrack } from '@/components/step-track';
import { CopyIconButton } from '@/components/copy-icon-button';
import { Sparkles, ShieldCheck, AlertTriangle, Check, X, RefreshCw, UsersRound, Info, MessageSquare, Bell, Plus, Clock, FileText, UserCircle, UserRoundPlus, Search, ClipboardList, Upload, Loader2, Brain, Send, MapPin, ArrowLeftRight, ListChecks } from 'lucide-react';
import { EXPERT_TITLES, EXPERT_QUALIFICATIONS } from '@/lib/expert-standard-options';
import { STAGE_LABEL } from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';

/** 兼容新旧 API：新版返回 { total, items }，旧版返回数组 */
function unwrapList<T>(res: T[] | { total: number; items: T[] }): { items: T[]; total: number } {
  if (Array.isArray(res)) return { items: res, total: res.length };
  return { items: (res as any).items || [], total: (res as any).total || 0 };
}

/** A-129：配额区域/等级档案过滤生效提示（preview 返回即展示；note 为多值并集说明，可选） */
function QuotaFiltersAppliedHint({ filters }: { filters?: ExtractionPreview['quotaFiltersApplied'] }) {
  if (!filters) return null;
  const parts = [
    ...(filters.regionCode?.length ? [`区域 ${filters.regionCode.join('、')}`] : []),
    ...(filters.expertLevel?.length ? [`等级 ${filters.expertLevel.join(',')}`] : []),
  ];
  if (parts.length === 0) return null;
  return <p className="text-[11px] text-[var(--muted-foreground)] mt-2">已启用档案过滤：{parts.join(' · ')}{filters.note ? `（${filters.note}）` : ''}</p>;
}

/** 配额行（2026-10-13 多选化）：specialties=相近专业并桶（空=专业不限）；companyIds=公司并集（空=按池 scope）；
 *  employer/department=需求方代表「部门抽取」限定（employer=公司名、department=Department.name） */
interface SpecialtyQuota { specialties: string[]; count: number; employer?: string; department?: string; regionCode?: string; expertLevel?: string; companyIds?: string[] }

/** 行内非空专业列表（trim 后） */
const quotaSpecsOf = (q: SpecialtyQuota) => (q.specialties ?? []).map(s => s.trim()).filter(Boolean);
/** 行是否已选专业（false=专业不限） */
const quotaFilled = (q: SpecialtyQuota) => quotaSpecsOf(q).length > 0;
/** 行展示名：顿号连接专业组 */
const quotaLabel = (q: SpecialtyQuota) => quotaSpecsOf(q).join('、') || '专业不限';
/** 旧 shape（specialty/companyId 单值，localStorage 会话/历史缓存）→ 数组 coerce */
const coerceQuota = (q: Omit<SpecialtyQuota, 'specialties' | 'companyIds'> & { specialty?: string; companyId?: string; specialties?: unknown; companyIds?: unknown }): SpecialtyQuota => ({
  ...q,
  specialties: Array.isArray(q.specialties) ? q.specialties.filter(s => typeof s === 'string' && s.trim()) : (q.specialty ? [q.specialty] : []),
  companyIds: Array.isArray(q.companyIds) ? q.companyIds.filter(s => typeof s === 'string' && s.trim()) : (q.companyId ? [q.companyId] : []),
});

/** AI 专业 → 库内专业对齐（原词→词缀包含），对不上返回 '' */
const mkMatchSpec = (specs: string[]) => (sp: string): string => {
  const t = sp.trim();
  if (!t) return '';
  if (specs.includes(t)) return t;
  return specs.find(x => x.includes(t) || t.includes(x)) || '';
};

/** AI 返回行（specialty 单值兜底 + specialties 相近组）→ 多选配额行：逐专业库内纠偏，相同专业组并桶累加席数；
 *  行带 companyIds（后端附挂持有该专业的公司并集）则透传——跨公司专业直达可抽，不卡死在本公司默认 */
const aiRowsToQuotas = (rows: { specialty?: string; specialties?: string[]; companyIds?: string[]; count: number }[], matchSpec: (sp: string) => string): SpecialtyQuota[] => {
  const merged = new Map<string, SpecialtyQuota>();
  for (const s of rows) {
    const list = [...new Set([...(s.specialties ?? []).map(matchSpec), matchSpec(s.specialty ?? '')].filter(Boolean))];
    if (!list.length) continue;
    const key = list.join('、');
    const ex = merged.get(key);
    if (ex) {
      ex.count += Math.max(1, s.count);
      if (s.companyIds?.length) ex.companyIds = [...new Set([...(ex.companyIds ?? []), ...s.companyIds])];
    } else merged.set(key, { specialties: list, count: Math.max(1, s.count), ...(s.companyIds?.length ? { companyIds: s.companyIds } : {}) });
  }
  return [...merged.values()];
};

type ExtractMode = 'specialty_match' | 'random' | 'merit_best' | 'manual';
type ApiExtractMode = Exclude<ExtractMode, 'manual'>;
const MODE_LABELS: Record<ExtractMode, string> = { specialty_match: '专业匹配', random: '随机抽取', merit_best: '综合择优', manual: '专家选取' };
// 手动录入需求方代表·档案选项集（2026-11-17 与专家录入同款；职称/执业资格走标准集，民族/学历同清单）
const EXT_REP_EDUCATIONS = ['博士', '硕士', '本科', '大专', '其他'];
const EXT_REP_ETHNICITIES = ['汉族', '蒙古族', '回族', '藏族', '维吾尔族', '苗族', '彝族', '壮族', '布依族', '朝鲜族', '满族', '侗族', '瑶族', '白族', '土家族', '其他'];
const EXT_REP_STEP = ({ n }: { n: number }) => <span className="flex h-[18px] w-[18px] items-center justify-center rounded-md text-[10px] font-extrabold bg-[var(--accent)] text-white">{n}</span>;
const MODE_DESCS: Record<ExtractMode, string> = {
  specialty_match: '按专业契合度加权抽取，优先专业对口，AI 推断各专业配比',
  random: '在各专业配额内加密随机抽签，公平合规、机会均等，不做能力排序',
  merit_best: '在各专业配额内按履职等级+偏离度+负荷+经验综合打分，择优录取',
  manual: '直接搜索专家姓名/专业/单位，人工精确指定评标委员会成员',
};

/** 通知关键词编辑器（开标时间/归属公司/开标地点/采购方式四项，2026-10-29 抽共享）：
 *  正选通知（步骤3/4）、候补通知（步骤6）、补选弹窗通知共用同一组 state。此前输入框只在
 *  正选通知卡片渲染，候补/补选在无输入框的界面硬校验「请填写开标地点」即报错死局
 *  （2026-10-29 步骤6 候补「重新抽取→确认」实录）——本组件在所有校验点就地可改。
 *  开标地点（2026-11-02 用户裁定）与公司信息管理关联：维护了多个开标地点时改下拉选择
 *  （默认条目由外层自动带出预选），保留「自定义地点…」逃生口应对未维护的特殊场地。 */
function NotifyKeywordsEditor({ openTimeDate, openTimeTime, onOpenTimeChange, keywords, onKeywordsChange, placeOptions = [] }: {
  openTimeDate: string;
  openTimeTime: string;
  onOpenTimeChange: (date: string, time: string) => void;
  keywords: { company: string; openLocation: string; method: string };
  onKeywordsChange: (next: { company: string; openLocation: string; method: string }) => void;
  /** 公司信息管理维护的开标地点地址列表（默认在前）；≥2 个时启用下拉 */
  placeOptions?: string[];
}) {
  const placeChoices = [...new Set(placeOptions.map(p => p.trim()).filter(Boolean))];
  const usePlaceDropdown = placeChoices.length >= 2;
  const placeInList = placeChoices.includes(keywords.openLocation.trim());
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div>
        <span className="text-xs font-semibold text-[var(--muted-foreground)] block mb-1.5">
          开标时间 <span className="text-[var(--danger)]">*</span>
        </span>
        <input
          type="datetime-local"
          value={openTimeDate && openTimeTime ? `${openTimeDate}T${openTimeTime}` : ''}
          onChange={e => {
            const [d, t] = e.target.value.split('T');
            onOpenTimeChange(d || '', t || '');
          }}
          className="neu-input text-sm w-full"
        />
      </div>
      <div>
        <span className="text-xs font-semibold text-[var(--muted-foreground)] block mb-1.5">
          归属公司 <span className="text-[var(--danger)]">*</span>
        </span>
        <input value={keywords.company}
          onChange={e => onKeywordsChange({ ...keywords, company: e.target.value })}
          placeholder="四川省水利发展集团" className="neu-input text-sm w-full" />
      </div>
      <div>
        <span className="text-xs font-semibold text-[var(--muted-foreground)] block mb-1.5">
          开标地点 <span className="text-[var(--danger)]">*</span>
        </span>
        {usePlaceDropdown ? (
          <div className="flex flex-col gap-1.5">
            <NeuSelect
              value={placeInList ? keywords.openLocation.trim() : '__custom__'}
              onChange={e => onKeywordsChange({ ...keywords, openLocation: e.target.value === '__custom__' ? '' : e.target.value })}
              className="w-full"
            >
              {placeChoices.map(p => <option key={p} value={p}>{p}</option>)}
              <option value="__custom__">
                {placeInList ? '自定义地点…' : keywords.openLocation.trim() ? `自定义：${keywords.openLocation.trim().slice(0, 18)}${keywords.openLocation.trim().length > 18 ? '…' : ''}` : '自定义地点…'}
              </option>
            </NeuSelect>
            {!placeInList && (
              <input value={keywords.openLocation}
                onChange={e => onKeywordsChange({ ...keywords, openLocation: e.target.value })}
                placeholder="输入自定义开标地点" className="neu-input text-sm w-full" />
            )}
          </div>
        ) : (
          <input value={keywords.openLocation}
            onChange={e => onKeywordsChange({ ...keywords, openLocation: e.target.value })}
            placeholder="如：成都市双流区红莲街" className="neu-input text-sm w-full" />
        )}
      </div>
      <div>
        <span className="text-xs font-semibold text-[var(--muted-foreground)] block mb-1.5">
          采购方式 <span className="text-[var(--danger)]">*</span>
        </span>
        <input value={keywords.method}
          onChange={e => onKeywordsChange({ ...keywords, method: e.target.value })}
          placeholder="如：谈判采购" className="neu-input text-sm w-full" />
      </div>
    </div>
  );
}

export function ExpertExtractPage({
  hideHeader,
  defaultProjectTitle,
  defaultPid,
  autoExtractResult,
  registerCloseGuard,
}: {
  hideHeader?: boolean;
  defaultProjectTitle?: string;
  /** 由调用方（ExpertExtractModal）定位后直接传入的 bid project ID，不走页面内模糊匹配 */
  defaultPid?: string | null;
  /** 关闭守卫注册（2026-12-04 用户需求）：ExpertExtractModal 关窗前询问——候补已抽未通知时提醒。
   *  守卫随候补态重注册，持最新闭包；卸载时注销（null）。 */
  registerCloseGuard?: (guard: { pendingAlts: () => number; goNotify: () => void } | null) => void;
  autoExtractResult?: {
    preview: ExtractionPreview;
    selected: ExtractionSelected[];
    alternatives: ExtractionSelected[];
    quotas: { specialties: string[]; count: number }[];
    pid: string;
    notifyMessage: string;
  } | null;
}) {
  const router = useRouter(); const q = useSearchParams();
  const [projects, setProjects] = useState<BidProjectOption[]>([]);
  // 当前用户（抽取公司默认值来源）
  const [user, setUser] = useState<{ company?: string | null } | null>(null);
  // 抽取配置「公司」（2026-09-24）：默认本公司，可显式选其他公司的专家池（后端按 companyId 取池+确认白名单）
  const [companies, setCompanies] = useState<Array<{ id: string; name: string; shortName?: string | null }>>([]);
  const [myCompanyId, setMyCompanyId] = useState('');
  const [specs, setSpecs] = useState<string[]>([]);
  // 公司id→该公司可选专业（懒加载缓存）：专业下拉随配额行所选公司联动（2026-10-20 用户口径，
  // 选多公司=专业并集同名合并）；此前仅挂载时拉一次池口径列表，多选公司后专业不随之加载
  const [companySpecs, setCompanySpecs] = useState<Map<string, string[]>>(new Map());
  const [pid, setPid] = useState(q.get('projectId') || '');
  const [pd, setPd] = useState<BidProjectDetail | null>(null);
  const [pool, setPool] = useState<Map<string, number>>(new Map());
  const [tn, setTn] = useState(5); const [alt, setAlt] = useState(2);
  const [extractMode, setExtractMode] = useState<ExtractMode>('random');
  // 补选：弹窗内闭环（抽取→审核→一键通知），步骤4 只记录历史，不占主轨道
  const ORDINAL = ['', '一', '二', '三', '四', '五', '六', '七'];
  // 已入库的补选轮次记录（步骤4 工作区展示 + 支持重开继续通知）
  type ReHistoryItem = {
    roundNo: number;               // 第几次补选（1-based）
    preview: ExtractionPreview | null;
    selected: ExtractionSelected[];
    alternatives: ExtractionSelected[];
    expertIds: string[];           // 入库的 BidExpert userId（按此从 invitationData 取回复）
    confirmed: boolean;            // 是否已 append 入库
    notified: boolean;             // 本轮是否已通知
    isAlt?: boolean;               // 是否为候补记录（候补不入库，直接从 selected 展示）
  };
  const [reHistory, setReHistory] = useState<ReHistoryItem[]>([]);
  // 当前进行中的补选草稿（null = 弹窗关闭）；仅一个并发轮次
  type ReDraft = {
    phase: 'extracting' | 'configuring' | 'review' | 'sending' | 'done';
    preview: ExtractionPreview | null;
    selected: ExtractionSelected[];
    alternatives: ExtractionSelected[];
    quotas: SpecialtyQuota[];          // 配置阶段 AI 推荐的补选配额（用户可手动调整人数）
    confirmed: boolean;                // 已 append 入库
    notified: boolean;                 // 已一键通知
    expertIds: string[];
    roundNo: number;
  };
  const [reDraft, setReDraft] = useState<ReDraft | null>(null);
  const [reModalOpen, setReModalOpen] = useState(false); // 弹窗可见位与草稿解耦：关闭保留草稿、重开恢复（2026-10-20 用户口径）
  const updateDraft = (patch: Partial<ReDraft>) => setReDraft(prev => prev ? { ...prev, ...patch } : prev);
  const [showReNotifyPreview, setShowReNotifyPreview] = useState(false); // 弹窗内通知内容预览展开
  const [reShortfallSpecs, setReShortfallSpecs] = useState<string[]>([]); // 池不足时需调整的专业列表
  // 步骤6：候补专家抽取与确认
  const [altPreview, setAltPreview] = useState<ExtractionPreview | null>(null);
  const [altSelected, setAltSelected] = useState<ExtractionSelected[]>([]);
  const [altExtracting, setAltExtracting] = useState(false);
  const [altNotified, setAltNotified] = useState(false);
  const [altNotifying, setAltNotifying] = useState(false);
  // 候补池枯竭（NO_ELIGIBLE_EXPERTS / 配额全部 fallback 失败）：候补为可选席位，软空态放行，不算错误
  const [altExhausted, setAltExhausted] = useState(false);
  // 候补配额草稿（先配额再抽取，与补选同思路——2026-10-20 用户口径）：非 null=配置态；
  // 配额配置在弹窗内完成（页面只展示抽取结果/入口）
  const [altQuotas, setAltQuotas] = useState<SpecialtyQuota[] | null>(null);
  const [altModalOpen, setAltModalOpen] = useState(false);
  const [quotas, setQuotas] = useState<SpecialtyQuota[]>([{ specialties: [], count: 2 }]);
  // 需求方代表配置
  const [needDemandRep, setNeedDemandRep] = useState(false);
  const [demandRepMode, setDemandRepMode] = useState<'designated' | 'department' | null>(null);
  const [demandRepPersons, setDemandRepPersons] = useState<{ userId: string; name: string; specialty: string; title?: string | null; employer?: string | null; companyId?: string; reason?: string; evaluationLevel?: string; isTemp?: boolean }[]>([]);
  const [demandRepCount, setDemandRepCount] = useState(1); // 需求方代表人数（>100万可选 1 或 2；≤100万固定 1）
  const [demandRepDept, setDemandRepDept] = useState('');
  const [demandRepDeptSpecialty, setDemandRepDeptSpecialty] = useState('');
  const [demandRepSearch, setDemandRepSearch] = useState('');
  // 手动录入需求方代表（2026-11-05；2026-11-17 扩面专家注册同套档案字段）：库外人员建临时专家账号
  const [extRepOpen, setExtRepOpen] = useState(false);
  const [extRepSaving, setExtRepSaving] = useState(false);
  const EMPTY_EXT_REP_FORM = { name: '', idCard: '', phone: '', employer: '', departmentName: '', specialty: '', title: '', qualifications: '', email: '', ethnicity: '', education: '', licenseNo: '', notes: '' };
  const [extRepForm, setExtRepForm] = useState(EMPTY_EXT_REP_FORM);
  // 专业/职称/单位/部门四件套与专家录入同款（2026-11-17 用户裁定）：TypeaheadCombobox + UnitSearchSelect + 部门随单位级联
  const [extRepSpecialties, setExtRepSpecialties] = useState<string[]>([]);
  const [extRepDepartments, setExtRepDepartments] = useState<string[]>([]);
  useEffect(() => {
    if (!extRepOpen) return;
    let cancelled = false;
    listSpecialties().then(rows => { if (!cancelled) setExtRepSpecialties(rows); }).catch(() => setExtRepSpecialties([]));
    return () => { cancelled = true; };
  }, [extRepOpen]);
  useEffect(() => {
    const company = extRepForm.employer.trim();
    if (!company) { setExtRepDepartments([]); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchExpertDepartmentOptions(company)
        .then(rows => { if (!cancelled) setExtRepDepartments(rows.map(r => r.name)); })
        .catch(() => { if (!cancelled) setExtRepDepartments([]); });
    }, 300); // 防抖同专家录入口径
    return () => { cancelled = true; clearTimeout(timer); };
  }, [extRepForm.employer]);
  const handleExtRepEmployerChange = (v: string) => {
    // 换公司后原部门大概率不属于新公司：级联清空（同专家录入 handleEmployerChange）
    if (v !== extRepForm.employer) {
      setExtRepForm(prev => ({ ...prev, employer: v, ...(prev.departmentName ? { departmentName: '' } : {}) }));
    }
  };
  const submitExtRep = async () => {
    const f = extRepForm;
    // 必填口径与专家录入一致（2026-11-17 用户裁定：信息采用专家注册的那些信息）
    const missing: string[] = [];
    if (!f.name.trim()) missing.push('姓名');
    if (!f.specialty.trim()) missing.push('专业');
    if (!f.title.trim()) missing.push('职称');
    if (!f.employer.trim()) missing.push('工作单位');
    if (!f.departmentName.trim()) missing.push('所属部门');
    if (!f.phone.trim()) missing.push('手机号');
    if (!f.email.trim()) missing.push('电子邮箱');
    if (!f.idCard.trim()) missing.push('身份证号');
    if (!f.ethnicity.trim()) missing.push('民族');
    if (!f.education.trim()) missing.push('学历');
    if (!f.notes.trim()) missing.push('备注');
    if (missing.length > 0) { toast.error(`请填写：${missing.join('、')}`); return; }
    if (demandRepPersons.length >= demandRepCount) { toast.error(`代表人数已达上限（${demandRepCount} 名）`); return; }
    setExtRepSaving(true);
    try {
      const res = await createExternalDemandRep({
        name: f.name.trim(), idCard: f.idCard.trim(), phone: f.phone.trim(),
        employer: f.employer.trim() || undefined, departmentName: f.departmentName.trim() || undefined, specialty: f.specialty.trim() || undefined,
        title: f.title.trim() || undefined, qualifications: f.qualifications.trim() || undefined, email: f.email.trim() || undefined,
        ethnicity: f.ethnicity.trim() || undefined, education: f.education.trim() || undefined, licenseNo: f.licenseNo.trim() || undefined, notes: f.notes.trim() || undefined,
      });
      setDemandRepPersons(prev => prev.some(x => x.userId === res.userId)
        ? prev
        : [...prev, { userId: res.userId, name: res.name, specialty: res.specialty || '', employer: res.employer ?? undefined, reason: '手动录入需求方代表', isTemp: true }]);
      setExtRepOpen(false);
      setExtRepForm(EMPTY_EXT_REP_FORM);
      toast.success(`${res.reused ? '已复用既有临时账号' : '临时账号已创建'}：${res.name}`, { description: '专家门户登录名为其姓名、初始密码为其身份证号；仅本项目评标期间可登录，项目结束后自动失效' });
    } catch (e: any) {
      toast.error(userFacingMessage(e, '录入失败'));
    } finally {
      setExtRepSaving(false);
    }
  };
  const [demandRepDirectory, setDemandRepDirectory] = useState<DemandRepDirectoryItem[]>([]); // 全库目录（级联 + 指定代表搜索数据源，无 PII）
  const [employerSpecs, setEmployerSpecs] = useState<Map<string, string[]>>(new Map()); // 公司 → 该公司专家的可选专业
  // 公司→真部门映射（User.department）+ 公司→部门→专业映射（公司→部门→专业三级级联）
  const [companyDepartments, setCompanyDepartments] = useState<Map<string, string[]>>(new Map());
  const [companyDeptSpecs, setCompanyDeptSpecs] = useState<Map<string, string[]>>(new Map()); // key `${company}||${dept}`
  const [deptByUser, setDeptByUser] = useState<Map<string, string>>(new Map()); // userId → 真部门名（User.department）——确认表「部门」列数据源
  const [demandRepCompany, setDemandRepCompany] = useState(''); // 抽取公司（默认当前用户公司）
  const [step, setStep] = useState(1); // 向导步骤：1=抽取配置 2=抽取结果 3=确认通知 4=专家确认
  const [loading, setLoading] = useState(false); const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState(''); const [preview, setPreview] = useState<ExtractionPreview | null>(null); const [done, setDone] = useState(false);
  // 手动调整后的名单
  const [selectedExperts, setSelectedExperts] = useState<ExtractionSelected[]>([]);
  const [alternativeExperts, setAlternativeExperts] = useState<ExtractionSelected[]>([]);
  const [leadExpertId, setLeadExpertId] = useState<string | null>(null);
  const [step3Confirmed, setStep3Confirmed] = useState(false); // 步骤3确认后启用下一步
  // 选用理由查看弹窗（2026-11-02 用户口径：理由不内联进表——长文撑坏表格，改按钮+弹窗查看）
  const [reasonView, setReasonView] = useState<{ name: string; reason: string } | null>(null);
  const [notifyChannelsByExpert, setNotifyChannelsByExpert] = useState<Map<string, string[]>>(new Map());
  const [notifyMessages, setNotifyMessages] = useState<Map<string, string>>(new Map());
  const [notifyVersion, setNotifyVersion] = useState(0);
  const updateMessages = (next: Map<string, string>) => { setNotifyMessages(next); setNotifyVersion(v => v + 1); };
  // 统一切换通知渠道（适用于全部专家）——站内+短信（电话渠道 2026-10-27 已下线，与供应商邀请同口径）
  const toggleExpertChannel = (chKey: string) => {
    const allExperts = step4Experts;
    const current = new Set(notifyChannelsByExpert.get(allExperts[0]?.userId || '') || ['sms']);
    const updated = current.has(chKey) ? [...current].filter(c => c !== chKey) : [...current, chKey];
    const newMap = new Map(notifyChannelsByExpert);
    for (const e of allExperts) newMap.set(e.userId, updated.length > 0 ? updated : ['sms']);
    setNotifyChannelsByExpert(newMap);
    if (!notifyActiveExpert && step4Experts[0]) setNotifyActiveExpert(step4Experts[0].userId);
  };
  const [notifyActiveExpert, setNotifyActiveExpert] = useState<string>('');
  const [openTimeDate, setOpenTimeDate] = useState('');
  const [openTimeTime, setOpenTimeTime] = useState('');
  // 开标时间同步源（2026-11-09 用户裁定）：记录当前 openTimeDate/Time 载入自哪个 pd.openTime——
  // pd.openTime 与之不同（基本信息修改后重拉/快照恢复）→ 重新识别覆盖；相同 → 保留用户手改。
  // 声明前置（同 expertNotifyKeywords）：localStorage 存/读与 stateRef 快照在组件更早处引用，勿下移
  const [openTimeSource, setOpenTimeSource] = useState('');
  // 通知关键词（2026-10-27 与供应商邀请同口径：固定语句+关键词——无 AI 文案、无标题输入、无电话话术）
  // 声明前置（2026-10-29）：localStorage 存/读与 stateRef 快照在组件更早处引用，勿下移
  const [expertNotifyKeywords, setExpertNotifyKeywords] = useState({ company: '四川省水利发展集团', openLocation: '', method: '' });
  const openTimeFormatted = openTimeDate
    ? `${openTimeDate.replace(/-/g, '年').replace(/^(\d{4})年(\d{2})年(\d{2})$/, '$1年$2月$3日')} ${openTimeTime || '00:00'}`
    : '';
  const [notifying, setNotifying] = useState(false);
  const [notifyResults, setNotifyResults] = useState<any>(null);
  const [confirmedExpertIds, setConfirmedExpertIds] = useState<string[]>([]);
  const [notifyExpertList, setNotifyExpertList] = useState<ExtractionSelected[]>([]);
  // 候补专家通知状态
  const [candidateNotifiedIds, setCandidateNotifiedIds] = useState<string[]>([]);
  // 抽取通知/RSVP 手机号直接明文（2026-10-12 用户裁定）：后端 getProjectInvitations/
  // 候选池已拆封明文出口（存储仍密封）；主持人逐一致电场景不再逐行点击揭示
  const phoneCell = (_userId: string, phone?: string | null) => (
    <span className="inline-flex items-center justify-center gap-1">
      <span className="font-mono">{phone || '—'}</span>
      {phone ? <CopyIconButton value={phone} label="手机号" /> : null}
    </span>
  );
  // 专家手机号兜底链（通知名单行）：本人值 → 邀请名单 → 候选池快照
  const phoneOf = (userId: string, own?: string | null) =>
    own || invitationData?.experts.find(x => x.userId === userId)?.phone || preview?.candidatePool.find(c => c.userId === userId)?.phone;
  // 步骤5 组长选定/切换（从 DB isLead 恢复，关闭页面重进不丢失）
  const [step5LeaderId, setStep5LeaderId] = useState<string | null>(null);
  const [selectingLeader, setSelectingLeader] = useState(false);
  const [aiSelectingLeader, setAiSelectingLeader] = useState(false);
  // A-132 评委分工草稿（分组/职责）——「不设置」= 本次不提交该项（保留现值）；「清除」(__CLEAR__) = 提交 null 置空
  const [committeeDraft, setCommitteeDraft] = useState<Record<string, { reviewGroup: string; dutyRole: string }>>({});
  const [savingCommittee, setSavingCommittee] = useState(false);
  // 预排除专家（随机抽取 / 综合择优模式下可用）
  const [excludedExpertIds, setExcludedExpertIds] = useState<string[]>([]);
  const [excludedExpertMap, setExcludedExpertMap] = useState<Map<string, { name: string; specialty: string }>>(new Map());
  const [excludeSearch, setExcludeSearch] = useState('');
  const [excludeResults, setExcludeResults] = useState<ExpertListItem[]>([]);
  const [excludeSearching, setExcludeSearching] = useState(false);
  // 专家选取
  const [manualSearch, setManualSearch] = useState('');
  const [manualResults, setManualResults] = useState<ExpertListItem[]>([]);
  const [manualSearching, setManualSearching] = useState(false);
  const [manualExperts, setManualExperts] = useState<ExtractionSelected[]>([]);
  // 抽取历史弹窗
  const [showHistory, setShowHistory] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyData, setHistoryData] = useState<{ total: number; page: number; pageSize: number; items: any[] } | null>(null);
  const [historyPage, setHistoryPage] = useState(1);
  // 抽取质量复盘
  const [retrospect, setRetrospect] = useState<{ loading: boolean; data: Awaited<ReturnType<typeof retrospectExtraction>> | null } | null>(null);
  // 专家确认状态
  const [invitationData, setInvitationData] = useState<Awaited<ReturnType<typeof getProjectInvitations>> | null>(null);
  // 专家邀请代回应/代变更（2026-10-21 口径统一：原「确认参加/无法参加」直改按钮收编为
  // 留痕通道——必填理由 + 轨迹 + 确认→婉拒联动通知/递补；已回执行补「代为变更/恢复」入口）
  const [exProxy, setExProxy] = useState<{
    userId: string; name: string; role: string;
    target: 'confirmed' | 'declined';
    current: 'pending' | 'confirmed' | 'declined';
  } | null>(null);
  const [exProxyReason, setExProxyReason] = useState('');
  const [exProxyBusy, setExProxyBusy] = useState(false);
  // 邀请全量轨迹展开（2026-10-21 用户口径：理由须全量记录——invitationReason 是当前值，
  // 每次变更的完整理由/时刻/操作人在 invitationTrail，逐行展开查看）+ 回执时间展示
  const [trailOpenExpertId, setTrailOpenExpertId] = useState<string | null>(null);
  const fmtDt = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  const stCnLabel = (s: string | null | undefined) => (s === 'confirmed' ? '确认参加' : s === 'declined' ? '已拒绝' : '待回复');
  // 轨迹动作中文化（2026-12-04 用户裁定：轨迹处不允许出现英文）——未知动作兜底「系统操作」，
  // 绝不裸显 action 代码
  const TRAIL_ACTION_LABEL: Record<string, string> = {
    NOTIFIED: '发出通知', RESPONDED: '专家自答', AUTO_DECLINED: '超时自动弃权', STAFF_MARKED: '经办人代回应/变更',
    PROMOTED: '递补转正', SWAP_OUT: '替换换出', SWAP_IN: '替换换入',
  };
  /** 轨迹节点圆点色：通知=蓝、确认类=绿、婉拒/弃权类=红、角色流转=紫 */
  const trailDotColor = (action: string): string =>
    action === 'NOTIFIED' ? 'var(--accent)'
    : action === 'RESPONDED' || action === 'PROMOTED' || action === 'SWAP_IN' ? 'var(--success)'
    : action === 'AUTO_DECLINED' || action === 'SWAP_OUT' ? 'var(--danger)'
    : 'var(--warning)';
  const renderExpertTrailRow = (e: { id: string; invitationTrail?: { action: string; actorType: string; actorName: string | null; fromStatus: string | null; toStatus: string | null; fromRole: string | null; toRole: string | null; reason: string | null; createdAt: string }[] }, colSpan: number) => {
    const trail = e.invitationTrail ?? [];
    return (
    <tr>
      <td colSpan={colSpan} style={{ background: 'oklch(1 0 0 / 0.35)' }}>
        <div className="mx-auto max-w-[760px] px-6 py-3">
          <div className="mb-2.5 flex items-center gap-2">
            <span className="text-[10px] font-extrabold tracking-[0.08em] text-[var(--muted-foreground)]">邀请轨迹</span>
            <span className="rounded-[5px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-1.5 py-0.5 text-[9px] font-bold text-[var(--accent)]">共 {trail.length} 条 · 全量留痕</span>
          </div>
          {/* 时间线：左侧竖轨 + 动作色点；行内=时刻/动作(操作人)/流转胶囊/理由 */}
          <div className="relative space-y-2.5 pl-5">
            <span className="absolute left-[6px] top-[6px] bottom-[6px] w-px" style={{ background: 'oklch(0.6 0.04 258 / 0.22)' }} aria-hidden />
            {trail.map((t, i) => (
              <div key={i} className="relative flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4">
                <span className="absolute -left-5 top-[4px] h-[9px] w-[9px] rounded-full border-2" style={{ background: 'oklch(1 0 0 / 0.9)', borderColor: trailDotColor(t.action) }} aria-hidden />
                <span className="shrink-0 tabular-nums text-[var(--muted-foreground)]">{fmtDt(t.createdAt)}</span>
                <span className="shrink-0 font-bold text-[var(--foreground)]">
                  {TRAIL_ACTION_LABEL[t.action] ?? '系统操作'}{t.actorType === 'STAFF' ? `（${t.actorName || '经办人'}）` : ''}
                </span>
                {t.fromStatus && t.toStatus && t.fromStatus !== t.toStatus && (
                  <span className="shrink-0 rounded-[5px] bg-[color-mix(in_oklch,var(--accent)_7%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--foreground)]">{stCnLabel(t.fromStatus)} → {stCnLabel(t.toStatus)}</span>
                )}
                {t.fromRole && t.toRole && t.fromRole !== t.toRole && (
                  <span className="shrink-0 rounded-[5px] bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold text-[color-mix(in_oklch,var(--warning)_80%,black)]">{t.fromRole} → {t.toRole}</span>
                )}
                {t.reason && <span className="min-w-0 flex-1 basis-full sm:basis-auto text-[color-mix(in_oklch,var(--warning)_80%,black)]">理由：{t.reason}</span>}
              </div>
            ))}
          </div>
        </div>
      </td>
    </tr>
    );
  };

  const submitExProxy = async () => {
    if (!exProxy || !pid) return;
    if (exProxyReason.trim().length < 5) { toast.error('请填写理由（至少 5 个字），将展示在确认面板'); return; }
    setExProxyBusy(true);
    try {
      const r = await proxyMarkExpertInvitation(pid, exProxy.userId, exProxy.target, exProxyReason.trim());
      toast.success(
        r.changed
          ? exProxy.target === 'confirmed' ? `已代为确认：${exProxy.name}` : `已代为拒绝：${exProxy.name}`
          : '状态未变化，无需重复操作',
      );
      setExProxy(null); setExProxyReason('');
      setInvitationData(await getProjectInvitations(pid));
    } catch (err: any) {
      toast.error(userFacingMessage(err, '代回应提交失败，请重试'));
    } finally {
      setExProxyBusy(false);
    }
  };
  // 从 DB isLead 恢复组长状态（关闭页面重进时不丢失）
  useEffect(() => {
    const leadExpert = invitationData?.experts.find(e => e.isLead);
    if (leadExpert) {
      setStep5LeaderId(prev => prev ?? leadExpert.userId);
    }
  }, [invitationData]);
  // A-132：从 DB reviewGroup/dutyRole 恢复分工草稿（同组长恢复模式）。合并式——
  // 步骤5 有 2s 轮询刷 invitationData，已编辑/已保存的行不被冲掉，只补缺失行
  useEffect(() => {
    if (!invitationData) return;
    setCommitteeDraft(prev => {
      const next = { ...prev };
      for (const e of invitationData.experts) {
        if (e.expertRole !== '正选' || next[e.userId]) continue;
        next[e.userId] = { reviewGroup: e.reviewGroup ?? '', dutyRole: e.dutyRole ?? '' };
      }
      return next;
    });
  }, [invitationData]);
  // 自定义项目（文件上传 + AI 分析 + 影子项目）
  const [projectSource, setProjectSource] = useState<'existing' | 'custom'>('existing');
  const [customFiles, setCustomFiles] = useState<{ id: string; name: string; size: number }[]>([]);
  const [uploading, setUploading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [quotaAnalyzing, setQuotaAnalyzing] = useState(false); // AI 配额推断中
  const [analysis, setAnalysis] = useState<ExtractionFileAnalysis | null>(null);
  const [customName, setCustomName] = useState('');
  const [customMethod, setCustomMethod] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const autoAnalyzedRef = useRef(false);
  // 通知发送标记（ref 不受 state 重置影响，补选 flow 里 done=false 后仍能判定已通知）
  const notifySentRef = useRef(false);
  // 原始正选专家组 userId 集合（步骤2确认入的，不受补选覆盖），步骤4仅展示此集合内专家
  const originalConfirmedIdsRef = useRef<Set<string>>(new Set());
  // AI 配额缓存：按可分配席位数 key，记录已生成的配额结果（切回同一席位数时直接恢复，不走 AI）
  const quotaCacheRef = useRef<Map<number, SpecialtyQuota[]>>(new Map());
  // 由调用方传入的 defaultPid 在一次匹配成功后标记为已消费，避免后续 deps 变化重复触发
  const defaultPidAppliedRef = useRef(false);
  // 会话恢复标记：本次 pid 由 localStorage 恢复写入时记录，[pid] effect 对该 pid 跳过一次重置
  const restoredPidRef = useRef('');
  // [pid] effect 是否已以非空 pid 真正执行过（首次挂载时状态均为初始值，无需重置）
  const pidEffectRanRef = useRef(false);
  // 搜索竞态守卫：递增 requestId，过期响应直接丢弃，避免旧结果覆盖新结果
  const manualReqIdRef = useRef(0);
  const excludeReqIdRef = useRef(0);
  const storageKey = 'expert-extract-session';
  const LAST_PID_KEY = 'expert-extract-last-pid';
  /** 服务端草稿键（账号维度，跨设备续作）：与本机缓存同「按项目分桶」语义（pid=BidProject.id） */
  const draftKeyFor = (pid: string) => `expert-extract-session:${pid}`;

  // 步骤3 渲染时：拉 RSVP 链接 + 查服务端通知状态（{RSVP_LINK} 占位符替换已随固定语句拼装下线，2026-10-27）
  // 空 links 结果不 set（防身份变化触发派生 effect 乒乓）；同 pid 只自动拉一次，手动刷新走「刷新确认链接」
  const rsvpAutoFetchedRef = useRef('');
  useEffect(() => {
    if (step !== 3 || !pid) return;
    if (!Object.keys(rsvpLinks).length && rsvpAutoFetchedRef.current !== pid) {
      rsvpAutoFetchedRef.current = pid;
      prepRsvpLinks(pid)
        .then(d => { const l = d.links || {}; if (Object.keys(l).length) setRsvpLinks(l); })
        .catch(() => {});
    }
    // 并行查询服务端专家通知状态（BidExpert 表有 token 即已通知）
    getProjectInvitations(pid).then(setInvitationData).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, pid]);
  useEffect(() => {
    // 步骤4/5 + 补选弹窗打开时：轮询服务端回复状态（实时反映专家确认/拒绝）
    if ((step !== 4 && step !== 5 && !reDraft) || !pid) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      try {
        const data = await getProjectInvitations(pid);
        setInvitationData(data);
        // 所有邀请均为终态（confirmed/declined，无 pending）时清除轮询定时器
        if (data.experts.length > 0 && data.experts.every(e => e.invitationStatus !== 'pending') && timer) {
          clearInterval(timer);
        }
      } catch {}
    };
    poll();
    timer = setInterval(poll, 2000);
    return () => clearInterval(timer);
  }, [step, pid, reDraft]);

  // modal 模式状态恢复——两个独立 effect 不互等（消除 localStorage ↔ invitationData 加载竞态）：
  // ① pid 就绪立即查 localStorage（上次抽取状态）恢复；② 仅当 localStorage 无数据时从 invitationData 还原。

  // ① modal 模式 localStorage 恢复（pid 就绪即触发，不依赖 invitationData）
  const lskeyForPid = `${storageKey}-${pid}`;
  const modalLocalRestoredRef = useRef(false);
  /** modal 模式会话快照应用（本机缓存与服务端草稿共用）——缺 pid 的畸形快照拒收；
   *  preview 为空（步骤1配好配额还没抽取就关闭）照常恢复（2026-11-24 修正：此前整份丢弃，
   *  与 standalone 恢复语义对齐——确认名单依赖 preview，早期会话不可能有确认态，无冲突） */
  const applyModalSnapshot = (snap: any, pid: string) => {
    if (snap.pid !== pid) return false;
    modalLocalRestoredRef.current = true;
    if (snap.extractMode) setExtractMode(snap.extractMode);
    if (snap.quotas?.length) setQuotas(snap.quotas.map(coerceQuota));
    if (snap.selectedExperts?.length) {
      // 分离需求方代表：旧快照不含 demandRepPersons，需求方代表混在 selectedExperts 中
      // 迁移键含部门抽取（2026-11-13 修复：旧键只认「指定」，部门抽取代表 reason=
      // 「部门抽取需求方代表」命中不上——重载后代表无法归位、确认只送部分人（生产实录））
      const drs = snap.selectedExperts.filter((s: ExtractionSelected) => s.reason === '指定需求方代表' || s.reason === '部门抽取需求方代表');
      const nonDrs = snap.selectedExperts.filter((s: ExtractionSelected) => s.reason !== '指定需求方代表');
      if (drs.length > 0 && !snap.needDemandRep) {
        setNeedDemandRep(true);
        setDemandRepMode('designated');
        setDemandRepCount(drs.length);
        setDemandRepPersons(drs.map((s: ExtractionSelected) => ({ userId: s.userId, name: s.name, specialty: s.specialty !== '需求方代表' ? s.specialty : '', title: s.title, employer: s.employer })));
      }
      setSelectedExperts(nonDrs);
    }
    if (snap.alternativeExperts?.length) setAlternativeExperts(snap.alternativeExperts);
    if (snap.leadExpertId != null) setLeadExpertId(snap.leadExpertId);
    if (snap.preview) {
      setPreview(snap.preview);
      // 旧快照占位/过期分析（2026-11-04 前会话存下「项目已有分配专家」/过渡文案/含组长表述的旧组队总结）→ 重新生成。
      // 仅限重建类快照（候选池为空）——首次抽取的 preview（池非空）analysis 是抽取逻辑分析，不动。
      const snapAnalysis = String(snap.preview?.analysis || '');
      const isRebuildSnap = (snap.preview?.candidatePool?.length ?? 0) === 0;
      if (!snapAnalysis || snapAnalysis === '项目已有分配专家' || snapAnalysis === '正在总结组队逻辑…'
        || (isRebuildSnap && snapAnalysis.includes('组长'))) {
        fetchCommitteeAnalysis(pid).then(res => {
          if (res?.analysis) setPreview(p => p ? { ...p, analysis: res.analysis, engine: res.engine } : p);
        }).catch(() => {});
      }
    }
    if (snap.done) setDone(snap.done);
    if (snap.confirmedExpertIds?.length) { setConfirmedExpertIds(snap.confirmedExpertIds); originalConfirmedIdsRef.current = new Set(snap.confirmedExpertIds); setStep3Confirmed(true); }
    if (snap.step3Confirmed) setStep3Confirmed(snap.step3Confirmed);
    if (snap.step) setStep(snap.step);
    if (snap.needDemandRep || snap.demandRepPersons?.length) { setNeedDemandRep(true); if (snap.demandRepPersons?.length) setDemandRepPersons(snap.demandRepPersons); if (snap.demandRepCount) setDemandRepCount(snap.demandRepCount); if (snap.demandRepMode) setDemandRepMode(snap.demandRepMode); if (snap.demandRepCompany) setDemandRepCompany(snap.demandRepCompany); if (snap.demandRepDept) setDemandRepDept(snap.demandRepDept); if (snap.demandRepDeptSpecialty) setDemandRepDeptSpecialty(snap.demandRepDeptSpecialty); }
    if (snap.totalSeats) setTotalSeats(snap.totalSeats);
    if (snap.notifyMessagesArr?.length) setNotifyMessages(new Map(snap.notifyMessagesArr));
    if (snap.phoneScriptsArr?.length) { /* 电话话术已下线（2026-10-27），旧快照字段忽略 */ }
    if (snap.reHistory?.length) setReHistory(snap.reHistory);
    if (snap.altPreview) setAltPreview(snap.altPreview);
    if (snap.altExhausted) setAltExhausted(true);
    if (snap.altSelected?.length) setAltSelected(snap.altSelected);
    if (snap.altNotified) setAltNotified(snap.altNotified);
    // 开标时间/通知关键词（2026-10-29 补）：modal 重开此前不恢复——通知硬校验项随会话丢失，
    // 且关键词无自动带出兜底时步骤4/6 报错死局（步骤6 候补确认实录）
    if (snap.openTimeDate) setOpenTimeDate(snap.openTimeDate);
    if (snap.openTimeTime) setOpenTimeTime(snap.openTimeTime);
    if (snap.openTimeSource !== undefined) setOpenTimeSource(snap.openTimeSource);
    if (snap.expertNotifyKeywords) setExpertNotifyKeywords(snap.expertNotifyKeywords);
    return true;
  };
  useEffect(() => {
    if (defaultPid === undefined) return; // standalone 页面走自己的 localStorage
    if (!pid || modalLocalRestoredRef.current) return;
    // localStorage 读是同步的，直接读即恢复；服务端草稿（账号维度，跨设备续作）随后异步合并——
    // 换设备打开同账号时抽取各步骤内容（配额/名单/通知关键词/步骤位）完整可见
    let localRaw: string | null = null;
    let localSnap: any = null;
    try {
      localRaw = localStorage.getItem(lskeyForPid);
      if (localRaw) localSnap = JSON.parse(localRaw);
    } catch { localStorage.removeItem(lskeyForPid); localSnap = null; localRaw = null; }
    if (localSnap) applyModalSnapshot(localSnap, pid);
    let alive = true;
    void (async () => {
      try {
        const remote = await restoreSyncedDraft(draftKeyFor(pid), localRaw);
        if (!alive || !remote) return;
        const newer = Number(remote.savedAt ?? 0) > Number(localSnap?.savedAt ?? 0);
        if (!newer) return; // 本机已是最新（restoreSyncedDraft 已把本机回写服务端）
        try { localStorage.setItem(lskeyForPid, JSON.stringify(remote)); } catch {}
        applyModalSnapshot(remote, pid);
      } catch { /* 服务端不可达 → 本机缓存离线兜底 */ }
    })();
    return () => { alive = false; };
  }, [pid, lskeyForPid, defaultPid]);

  // ② modal 模式 invitationData 兜底（仅无 localStorage 时还原已分配专家）
  const invitationRestoredRef = useRef(false);
  // ②-a modal 模式：pid 就绪即拉取服务端已分配专家——不等步骤3。
  // 重开步骤（reopen）后再次进入专家抽取时，BidExpert 记录仍在服务端，
  // 立即加载才能触发下方兜底还原，而不是当作全新抽取从步骤1重来。
  useEffect(() => {
    if (defaultPid === undefined || !pid || invitationData) return;
    getProjectInvitations(pid).then(setInvitationData).catch(() => {});
  }, [pid, invitationData, defaultPid]);
  useEffect(() => {
    if (defaultPid === undefined) return;
    if (!pid || !invitationData || modalLocalRestoredRef.current || invitationRestoredRef.current) return;
    if (!invitationData?.experts?.length) return;
    invitationRestoredRef.current = true;
    const main = invitationData.experts.filter(e => e.expertRole === '正选');
    const alt = invitationData.experts.filter(e => e.expertRole === '候补');
    if (main.length === 0 && alt.length === 0) return;
    // 补全 originalConfirmedIdsRef（步骤4/5 依赖此过滤）
    originalConfirmedIdsRef.current = new Set(main.map(e => e.userId));
    const toSelected = (e: typeof invitationData.experts[number]): ExtractionSelected => ({
      userId: e.userId, name: e.expertName,
      specialty: e.major,
      title: e.title, employer: e.employer, phone: e.phone,
      matchScore: 100,
      reason: '已有专家',
      role: e.expertRole as '正选' | '候补',
    });
    const mainSelected = main.map(toSelected);
    const altSelected = alt.map(toSelected);
    setSelectedExperts(mainSelected);
    setAlternativeExperts(altSelected);
    setPreview({
      engine: 'rules', model: '', extractMode: 'specialty_match',
      analysis: '正在总结组队逻辑…',
      requiredSpecialties: [],
      eligiblePool: main.length + alt.length,
      candidatePool: [],
      selected: mainSelected,
      alternatives: altSelected,
      shortages: [],
      suggestedLeaderId: null,
      generatedAt: new Date().toISOString(),
    });
    // B2（2026-12-03 实录：换设备/清缓存重开，步骤6 候补区为空）：库内已有候补行时
    // 重建步骤6候补态——候补无确认语义（用户口径），入库即名单；altPreview 合成最小形态，
    // 防进入步骤6时误弹配置框；altNotified 按 NOTIFIED 留痕推导
    const liveAlt = alt.filter(e => e.invitationStatus !== 'declined');
    if (liveAlt.length > 0) {
      const altRows = liveAlt.map(toSelected);
      setAltSelected(altRows);
      setAltPreview({
        engine: 'rules', model: '', extractMode: 'specialty_match',
        analysis: `候补 ${altRows.length} 人（以库内名单为准）`,
        requiredSpecialties: [], eligiblePool: altRows.length, candidatePool: [],
        selected: altRows, alternatives: [], shortages: [], suggestedLeaderId: null,
        generatedAt: new Date().toISOString(),
      });
      setAltNotified(liveAlt.every(e => e.notified));
    }
    // 组队逻辑 AI 总结（2026-11-04）：重进场景与首次抽取的分析同形态——按已分配名单生成，规则降级由后端兜底
    fetchCommitteeAnalysis(pid).then(res => {
      if (res?.analysis) setPreview(p => p ? { ...p, analysis: res.analysis, engine: res.engine } : p);
    }).catch(() => {});
    // 之前已确认过名单（BidExpert 存在即步骤3已完成）→ 按通知进度回到对应步骤：
    // 全部终态（已确认/已拒绝）→ 步骤5 专家组确认；部分已通知 → 步骤4 查看回复；否则 → 步骤3 确认通知
    setConfirmedExpertIds(main.map(e => e.userId));
    setStep3Confirmed(true);
    const anyNotified = invitationData.experts.some(e => e.notified || e.invitationStatus !== 'pending');
    const allFinal = invitationData.experts.length > 0 && invitationData.experts.every(e => e.invitationStatus !== 'pending');
    setStep(allFinal ? 5 : anyNotified ? 4 : 3);
  }, [pid, invitationData, defaultPid]);

  // 关闭守卫（2026-12-04 用户需求）：候补已抽出但未点「通知候补专家」时，宿主弹窗关闭前提醒
  useEffect(() => {
    if (!registerCloseGuard) return;
    registerCloseGuard({
      pendingAlts: () => (altSelected.length > 0 && !altNotified ? altSelected.length : 0),
      goNotify: () => setStep(6),
    });
    return () => registerCloseGuard(null);
  }, [registerCloseGuard, altSelected, altNotified]);

  // F1（2026-12-03 替换/递补对账）：库内真相对账——无论是否走了快照恢复，invitationData 到达后一律吸收。
  // 此前快照优先恢复 + originalConfirmedIds 快照过滤，导致开标确认页替换/递补转正的专家在步骤4/5
  // 整行消失、候补名单停在旧口径（重确认会把转正者打回候补，服务端 F4 闸兜底）。
  useEffect(() => {
    if (!invitationData?.experts?.length) return;
    const liveMain = invitationData.experts.filter(e => e.expertRole === '正选');
    const liveAlt = invitationData.experts.filter(e => e.expertRole === '候补' && e.invitationStatus !== 'declined');
    // ① 正选集合吸收式合并：递补转正/补选入正选者不再被快照集合滤掉（只增不减，幂等）
    if (liveMain.length > 0) {
      const merged = new Set([...originalConfirmedIdsRef.current, ...liveMain.map(e => e.userId)]);
      if (merged.size !== originalConfirmedIdsRef.current.size) originalConfirmedIdsRef.current = merged;
    }
    // ② 步骤6 候补名单（重确认载荷）对账——只剔除「库内已是正选（递补/替换转正）或已婉拒」者；
    //    未入库的保留（抽取后未点确认的阶段结果只存在于会话草稿，按「在库才算」过滤会把它清空——
    //    2026-12-03 实录：抽完候补关窗重开步骤6为空）
    setAltSelected(prev => {
      const kept = prev.filter(s => {
        const l = liveByUser.get(s.userId);
        return !l || (l.expertRole !== '正选' && l.invitationStatus !== 'declined');
      });
      return kept.length === prev.length ? prev : kept;
    });
    // ③ 席位数以服务端 committeeSeats 为准（F8 权威；null=存量未落值，保持本地配置）
    if (invitationData.committeeSeats != null) {
      setTotalSeats(prev => (prev === invitationData.committeeSeats ? prev : (invitationData.committeeSeats as 3 | 5 | 7 | 9 | 11)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- liveByUser 为 invitationData 的派生 memo，同拍更新
  }, [invitationData]);

  // 步骤6：进入时初始化候补配额（默认=步骤1配额行×1 席；先配额再抽取——2026-10-20 用户口径，
  // 不再进入即自动抽取）；已抽过/池枯竭/已在配置态时不重置；已有在册候补时不自动弹配置
  // （2026-12-04 统一表+常驻「继续抽取」入口，自动弹窗成噪音）
  useEffect(() => {
    if (step !== 6 || !pid || altPreview || altExhausted || altQuotas) return;
    if (liveAltExperts.length > 0) return;
    setAltQuotas(quotas.map(q => ({ ...q, count: 1 })));
    setAltModalOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, pid, altPreview, altExhausted, altQuotas]);

  // 状态变更时自动保存到 localStorage（页面切换后恢复）
  const stateRef = useRef({ pid, step, extractMode, quotas, selectedExperts, alternativeExperts, leadExpertId, preview, done, notifyResults, confirmedExpertIds, manualExperts, openTimeDate, openTimeTime, openTimeSource, expertNotifyKeywords, tn, alt, error, pd, step3Confirmed, candidateNotifiedIds, reHistory, altPreview, altSelected, altNotified, altExhausted, needDemandRep, demandRepCount, demandRepPersons, demandRepMode, demandRepCompany, demandRepDept, demandRepDeptSpecialty, totalSeats: 5 as 3 | 5 | 7 | 9 | 11 });
  useEffect(() => {
    const save = () => {
      const s = stateRef.current;
      if (!s.pid) return;
      const payload = { ...s, notifyMessagesArr: [...notifyMessages.entries()], savedAt: Date.now() };
      // 本机写失败（配额满/隐私模式）不拦服务端留档——服务端无此限，仍可跨设备恢复
      try {
        localStorage.setItem(`${storageKey}-${s.pid}`, JSON.stringify(payload));
        localStorage.setItem(LAST_PID_KEY, s.pid);
      } catch { /* 本机缓存尽力而为 */ }
      // 双写服务端草稿（账号维度）：换设备打开同账号时各步骤内容完整可见；
      // 卸载/通知变更时点即存，频率低无须防抖
      void saveDraft(draftKeyFor(s.pid), payload).catch((e) => console.warn('[draft-sync] 抽取会话服务端留档失败', s.pid, e?.message ?? e));
    };
    window.addEventListener('beforeunload', save);
    return () => { save(); window.removeEventListener('beforeunload', save); };
  }, [storageKey, notifyMessages]);

  // 初始化时从 localStorage 恢复状态（按项目唯一性匹配）
  /** standalone 会话快照应用（本机缓存与服务端草稿共用；含项目/技术上下文字段） */
  const applyStandaloneSnapshot = (snap: any) => {
    if (snap.pid) { restoredPidRef.current = snap.pid; setPid(snap.pid); }
    if (snap.extractMode) setExtractMode(snap.extractMode);
    if (snap.quotas?.length) setQuotas(snap.quotas.map(coerceQuota));
    if (snap.selectedExperts?.length) {
      // 迁移键含部门抽取（2026-11-13 修复：旧键只认「指定」，部门抽取代表 reason=
      // 「部门抽取需求方代表」命中不上——重载后代表无法归位、确认只送部分人（生产实录））
      const drs = snap.selectedExperts.filter((s: ExtractionSelected) => s.reason === '指定需求方代表' || s.reason === '部门抽取需求方代表');
      const nonDrs = snap.selectedExperts.filter((s: ExtractionSelected) => s.reason !== '指定需求方代表');
      if (drs.length > 0 && !snap.needDemandRep) {
        setNeedDemandRep(true);
        setDemandRepMode('designated');
        setDemandRepCount(drs.length);
        setDemandRepPersons(drs.map((s: ExtractionSelected) => ({ userId: s.userId, name: s.name, specialty: s.specialty !== '需求方代表' ? s.specialty : '', title: s.title, employer: s.employer })));
      }
      setSelectedExperts(nonDrs);
    }
    if (snap.alternativeExperts?.length) setAlternativeExperts(snap.alternativeExperts);
    if (snap.leadExpertId != null) setLeadExpertId(snap.leadExpertId);
    if (snap.preview) setPreview(snap.preview);
    if (snap.done) setDone(snap.done);
    if (snap.notifyResults) setNotifyResults(snap.notifyResults);
    if (snap.confirmedExpertIds?.length) { setConfirmedExpertIds(snap.confirmedExpertIds); originalConfirmedIdsRef.current = new Set(snap.confirmedExpertIds); setStep3Confirmed(true); }
    if (snap.reHistory?.length) setReHistory(snap.reHistory);
    if (snap.step3Confirmed) setStep3Confirmed(snap.step3Confirmed);
    if (snap.candidateNotifiedIds?.length) setCandidateNotifiedIds(snap.candidateNotifiedIds);
    if (snap.manualExperts?.length) setManualExperts(snap.manualExperts);
    if (snap.notifyMessagesArr?.length) setNotifyMessages(new Map(snap.notifyMessagesArr));
    if (snap.phoneScriptsArr?.length) { /* 电话话术已下线（2026-10-27），旧快照字段忽略 */ }
    if (snap.openTimeDate) setOpenTimeDate(snap.openTimeDate);
    if (snap.openTimeTime) setOpenTimeTime(snap.openTimeTime);
    if (snap.openTimeSource !== undefined) setOpenTimeSource(snap.openTimeSource);
    // 通知关键词（2026-10-29 补）：存档侧早已随 stateRef 落盘但恢复侧漏读——重进向导后
    // 开标地点/采购方式只剩自动带出兜底，公司未维护默认开标地点即步骤4/6 报错
    if (snap.expertNotifyKeywords) setExpertNotifyKeywords(snap.expertNotifyKeywords);
    if (snap.tn != null) setTn(snap.tn);
    if (snap.alt != null) setAlt(snap.alt);
    if (snap.error) setError(snap.error);
    if (snap.pd) setPd(snap.pd);
    if (snap.step) setStep(snap.step);
    if (snap.altPreview) setAltPreview(snap.altPreview);
    if (snap.altExhausted) setAltExhausted(true);
    if (snap.altSelected?.length) setAltSelected(snap.altSelected);
    if (snap.altNotified) setAltNotified(snap.altNotified);
    if (snap.needDemandRep || snap.demandRepPersons?.length) { setNeedDemandRep(true); if (snap.demandRepPersons?.length) setDemandRepPersons(snap.demandRepPersons); if (snap.demandRepCount) setDemandRepCount(snap.demandRepCount); if (snap.demandRepMode) setDemandRepMode(snap.demandRepMode); if (snap.demandRepCompany) setDemandRepCompany(snap.demandRepCompany); if (snap.demandRepDept) setDemandRepDept(snap.demandRepDept); if (snap.demandRepDeptSpecialty) setDemandRepDeptSpecialty(snap.demandRepDeptSpecialty); }
    if (snap.totalSeats) setTotalSeats(snap.totalSeats);
  };
  // 仅 standalone 页面执行 —— modal 内嵌时 defaultPid 被显式传入（null 或 string），
  // 不应恢复 localStorage 中其他项目的旧会话（包括 pid/配额/专家/步骤等全部状态）。
  useEffect(() => {
    if (defaultPid !== undefined) return; // modal 模式（null 亦表示"正在解析"，不恢复）
    let alive = true;
    try {
      // 确定要恢复的项目：URL 指定 > 上次会话
      const urlPid = q.get('projectId');
      const targetPid = urlPid || localStorage.getItem(LAST_PID_KEY);
      if (!targetPid) return;
      // URL 已指定项目时，只恢复该项目会话，不恢复其他项目
      if (urlPid && targetPid !== urlPid) return;
      const raw = localStorage.getItem(`${storageKey}-${targetPid}`);
      if (!raw || autoAnalyzedRef.current) return;
      const snap = JSON.parse(raw);
      applyStandaloneSnapshot(snap);
      // 跨设备续作（账号维度服务端草稿）：服务端快照更新时采用并回写本机——换设备打开同账号
      // 时各步骤内容完整恢复；本机更新由 save() 的服务端推送覆盖
      const localAt = Number(snap.savedAt ?? 0);
      void (async () => {
        try {
          const remote = await restoreSyncedDraft(draftKeyFor(targetPid), raw);
          if (!alive || !remote) return;
          if (Number(remote.savedAt ?? 0) <= localAt) return;
          try { localStorage.setItem(`${storageKey}-${targetPid}`, JSON.stringify(remote)); } catch {}
          applyStandaloneSnapshot(remote);
        } catch { /* 服务端不可达 → 本机缓存离线兜底 */ }
      })();
    } catch { localStorage.removeItem(LAST_PID_KEY); }
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!autoExtractResult || autoAnalyzedRef.current) return;
    autoAnalyzedRef.current = true;
    setPid(autoExtractResult.pid);
    setQuotas(autoExtractResult.quotas);
    setPreview(autoExtractResult.preview);
    setSelectedExperts(autoExtractResult.selected);
    setAlternativeExperts(autoExtractResult.alternatives);
    setNotifyMessages(new Map(autoExtractResult.selected.map((s: ExtractionSelected) => [s.userId, autoExtractResult.notifyMessage])));
    setStep(2); // 已有抽取结果 → 直接进入抽取结果
  }, [autoExtractResult]);

  // 专业池取全库口径（scope=group）：专家库换血后专业分散 8 公司，本公司口径会把 AI 配额行全部滤成 0 个专业；
  // 与后端 AI 专业池、跨公司抽取（配额 companyIds 白名单）同口径
  useEffect(() => { listBidProjects().then(setProjects).catch(() => toast.error('加载项目列表失败')); listSpecialties(undefined, 'group').then(setSpecs).catch(() => {}); specialtyPoolCounts().then(list => { const m = new Map<string, number>(); list.forEach(({ specialty, count }) => { if (count > 0) m.set(specialty, count); }); setPool(m); }).catch(() => {}); }, []);

  // 专业下拉随配额行所选公司懒加载（2026-10-20）：逐公司调 listSpecialties(companyId) 缓存，
  // 行内专业选项=所选公司专业并集（Set 去重=同名合并）。resolveScope 支持 admin 多公司；
  // 非 admin 后端强制本公司（传参忽略防伪造），天然不出隔离边界。
  const companySpecsPending = useRef(new Set<string>());
  useEffect(() => {
    const wanted = new Set<string>();
    for (const q of quotas) {
      for (const id of q.companyIds ?? []) { // 空=不限公司=全库（2026-10-29 裁定）；无公司则不预取（下拉兜底全量 specs）
        const v = id.trim();
        if (v) wanted.add(v);
      }
    }
    for (const id of wanted) {
      if (companySpecs.has(id) || companySpecsPending.current.has(id)) continue;
      companySpecsPending.current.add(id);
      listSpecialties(id)
        .then((list) => setCompanySpecs(prev => { const n = new Map(prev); n.set(id, list); return n; }))
        .catch(() => {})
        .finally(() => { companySpecsPending.current.delete(id); });
    }
  }, [quotas, myCompanyId, companySpecs]);

  /** 行内专业池人数（2026-10-20 修复）：按所选公司并集口径计数——此前恒显全库计数，选任何
   *  公司置顶都是「水利工程管理 29人」（全集团数、该公司可能仅 1 人），看似专业列表不跟公司走。
   *  所选公司口径取自需求方代表目录（在用可用库，与抽取池资格同口径）；未选公司=全库 pool。 */
  const rowSpecCount = (ids: string[], sp: string): number => {
    if (!ids.length) return pool.get(sp) ?? 0;
    let n = 0;
    for (const e of demandRepDirectory) if (ids.includes(e.companyId) && e.specialty === sp) n++;
    return n;
  };

  /** 行内专业选项：所选公司专业并集（同名合并去重，按**所选公司口径**人数降序）；
   *  未选公司=池口径全量 specs；懒加载未就绪时暂以全量兜底（按公司口径预排序）避免空下拉 */
  const rowSpecOptions = (ids: string[]): string[] => {
    if (ids.length === 0) return [...specs].sort((a, b) => (pool.get(b) ?? 0) - (pool.get(a) ?? 0));
    const union = new Set<string>();
    ids.forEach(id => (companySpecs.get(id) ?? []).forEach(sp => union.add(sp)));
    const byRow = (a: string, b: string) => rowSpecCount(ids, b) - rowSpecCount(ids, a);
    return union.size > 0 ? [...union].sort(byRow) : [...specs].sort(byRow);
  };

  // 从 modal 传入 defaultPid 时预选该项目（不自动抽取，由用户在步骤1配置后手动「开始抽取」）
  useEffect(() => {
    if (!defaultPid || defaultPidAppliedRef.current) return;
    defaultPidAppliedRef.current = true;
    setPid(defaultPid);
  }, [defaultPid]);

  // 回退：无 defaultPid 时根据项目名称模糊匹配并预选（不自动抽取）
  useEffect(() => {
    if (defaultPid) return;
    if (!defaultProjectTitle || !projects.length || autoAnalyzedRef.current) return;
    const match = projects.find(
      p => p.name === defaultProjectTitle || p.name.includes(defaultProjectTitle) || defaultProjectTitle.includes(p.name),
    );
    if (!match) return;
    autoAnalyzedRef.current = true;
    setPid(match.id);
  }, [defaultProjectTitle, defaultPid, projects]);

  useEffect(() => {
    if (!pid) { setPd(null); return; }
    getBidProjectDetail(pid).then(setPd).catch(() => setPd(null));
    const firstRealRun = !pidEffectRanRef.current;
    pidEffectRanRef.current = true;
    // 跳过重置的两种情形：
    // 1) 首次以非空 pid 执行（挂载时各状态均为初始值，无内容可清）；
    // 2) 该 pid 来自 localStorage 恢复——必须保留刚恢复的名单/预览/完成态，否则恢复等于无效
    if (firstRealRun || restoredPidRef.current === pid) { restoredPidRef.current = ''; return; }
    // 切换项目后清空已选专家和抽取结果，避免跨项目混淆
    setSelectedExperts([]);
    setAlternativeExperts([]);
    setManualExperts([]);
    setLeadExpertId(null);
    setPreview(null);
    setDone(false);
    notifySentRef.current = false;
    // 重置需求方代表配置（切换项目时重置为默认不选）
    setNeedDemandRep(false);
    setDemandRepMode(null);
    setDemandRepPersons([]);
    setDemandRepCount(1);
    setDemandRepDept('');
    setDemandRepDeptSpecialty('');
    setError('');
    quotaCacheRef.current.clear();
  }, [pid]);
  // 专业池人数已随挂载一次取全（specialtyPoolCounts，全库口径）——原逐专业 listExperts 扇出（86 专业×1 次）已删

  // 开标时间跟随项目基本信息（2026-11-09 用户裁定）：项目详情「采购文件」的开标时间为唯一权威，
  // 专家抽取识别到的开标时间（含此前已加载的值——快照恢复/modal 重开/确认后）必须与其一致——
  // pd.openTime 变化即重新识别覆盖（后端在各写路径同步 BidProject.openTime，pd 即权威载体）；
  // 源未变时不打扰用户在通知编辑器里的手改。取代旧「confirm 预填一次 + 空值自愈」：pd 到达/变化
  // 即覆盖，确认时详情接口失败的场景亦由本 effect 在 pd 后续到达时兜底。
  useEffect(() => {
    if (!pd?.openTime) return;
    const src = new Date(pd.openTime).toISOString();
    if (src === openTimeSource) return;
    setOpenTimeSource(src);
    // 日期/时间统一本地取值（2026-10-28）：UTC 日期 + 本地时间混取会让 UTC≥16:00 的开标整体早一天
    const d = new Date(pd.openTime);
    setOpenTimeDate(localDateInputValue(d));
    setOpenTimeTime(localTimeInputValue(d));
  }, [pd?.openTime, openTimeSource]);

  // AI 配额不自动触发（2026-10-20 用户口径）：项目加载/席位变化均不后台调 AI，仅用户点「AI 配额」
  // 按钮时执行（aiQuota）——原「项目加载自动推断」effect 已删（补选弹窗内 AI 为显式打开弹窗触发，保留）。

  // 专家选取：搜索专家（防抖 300ms）
  useEffect(() => {
    if (extractMode !== 'manual' || !manualSearch.trim()) { setManualResults([]); return; }
    const t = setTimeout(async () => {
      setManualSearching(true);
      const rid = ++manualReqIdRef.current;
      try {
        const list = unwrapList(await listExperts({ search: manualSearch.trim() })).items;
        if (rid !== manualReqIdRef.current) return;
        setManualResults(list);
      } catch {
        if (rid !== manualReqIdRef.current) return;
        setManualResults([]);
      }
      setManualSearching(false);
    }, 300);
    return () => clearTimeout(t);
  }, [manualSearch, extractMode]);

  useEffect(() => {
    fetchCurrentUser().then(u => { setUser(u); setMyCompanyId((u as any).companyId ?? ''); }).catch(() => {});
    // 公司下拉与专家库同口径（2026-10-20）：仅列库内确有可抽取专家的公司（pool-companies），
    // 不再直拉 /companies 主数据全集——0 专家的残留公司会混进下拉（走查测试集团实录）
    listPoolCompanies().then(setCompanies).catch(() => {});
  }, []);

  // 陈旧公司清洗（一次性，2026-10-20）：配额行 companyIds 里不在 pool-companies 的 ID（旧会话快照/
  // 历史回填带出的 0 可抽取专家公司，如大岷管业）——chip 查不到名称回落显原始 ID 且抽取恒 0 候选；
  // 剔除后行自然回到「不限公司」（空=全库，2026-10-29 裁定）
  const companySanitizedRef = useRef(false);
  useEffect(() => {
    if (companySanitizedRef.current || companies.length === 0) return;
    companySanitizedRef.current = true;
    const pool = new Set(companies.map(c => c.id));
    setQuotas(p => p.some(q => (q.companyIds ?? []).some(id => !pool.has(id)))
      ? p.map(q => ({ ...q, companyIds: (q.companyIds ?? []).filter(id => pool.has(id)) }))
      : p);
  }, [companies]);

  // 公司/部门/专业三级映射 + 人员目录：全库目录端点构建（供需求方代表「公司→部门→专业」级联）。
  // 2026-10-20 前误在隔离的列表端点上聚合——非 admin 只回本公司专家，其余公司部门恒空且误报
  // 「该公司专家库内暂无专家」；跨公司选需求方代表为既定口径（抽取配额公司白名单）
  useEffect(() => {
    getDemandRepDirectory().then(res => {
      const items = (res?.items ?? []) as DemandRepDirectoryItem[];
      setDemandRepDirectory(items);
      const empSpecs = new Map<string, Set<string>>();
      const compDepts = new Map<string, Set<string>>();
      const compDeptSpecs = new Map<string, Set<string>>();
      const uDepts = new Map<string, string>();
      for (const e of items) {
        const emp = e.employer?.trim();
        const dept = e.department?.trim();
        if (dept) uDepts.set(e.userId, dept);
        if (!emp) continue;
        const sp = e.specialty?.trim();
        if (!empSpecs.has(emp)) empSpecs.set(emp, new Set());
        if (sp) empSpecs.get(emp)!.add(sp);
        if (dept) {
          if (!compDepts.has(emp)) compDepts.set(emp, new Set());
          compDepts.get(emp)!.add(dept);
          const key = `${emp}||${dept}`;
          if (!compDeptSpecs.has(key)) compDeptSpecs.set(key, new Set());
          if (sp) compDeptSpecs.get(key)!.add(sp);
        }
      }
      setEmployerSpecs(new Map([...empSpecs.entries()].map(([k, v]) => [k, [...v].sort()])));
      setCompanyDepartments(new Map([...compDepts.entries()].map(([k, v]) => [k, [...v].sort()])));
      setCompanyDeptSpecs(new Map([...compDeptSpecs.entries()].map(([k, v]) => [k, [...v].sort()])));
      setDeptByUser(uDepts);
      // 公司默认值：当前用户公司（列表无该公司时回退第一个）
      setDemandRepCompany(prev => prev || (user?.company?.trim() || [...empSpecs.keys()][0] || ''));
    }).catch(() => {});
  }, [user?.company]);

  // 指定需求方代表：全库目录内本地检索，不限公司（跨公司指定需求方代表为既定口径）——
  // 曾按 demandRepCompany 过滤：该值默认登录人公司且指定代表模式无公司选择器，搜索被静默锁死在
  // 本公司；关键词匹配姓名/专业/部门/单位（占位符承诺「单位」但曾漏匹配 employer）
  const demandRepResults = useMemo(() => {
    if (demandRepMode !== 'designated' || !demandRepSearch.trim()) return [] as DemandRepDirectoryItem[];
    const kw = demandRepSearch.trim().toLowerCase();
    return demandRepDirectory
      .filter(e => e.name.toLowerCase().includes(kw) || e.specialty.toLowerCase().includes(kw) || e.department.toLowerCase().includes(kw) || e.employer.toLowerCase().includes(kw))
      .slice(0, 10);
  }, [demandRepDirectory, demandRepMode, demandRepSearch]);

  const addManualExpert = (e: ExpertListItem) => {
    if (manualExperts.some(x => x.userId === e.id)) return;
    setManualExperts(prev => [...prev, {
      userId: e.id,
      name: e.displayName,
      specialty: e.expertProfile?.specialty ?? '',
      title: e.expertProfile?.title || null,
      employer: e.expertProfile?.employer || null,
      matchScore: 100,
      reason: '管理员手动指定',
      role: '正选',
    }]);
  };
  const removeManualExpert = (userId: string) => setManualExperts(prev => prev.filter(x => x.userId !== userId));

  // 预排除：搜索专家（防抖 300ms，随机抽取/综合择优模式下可用）
  useEffect(() => {
    if (!excludeSearch.trim() || (extractMode !== 'random' && extractMode !== 'merit_best')) { setExcludeResults([]); return; }
    const t = setTimeout(async () => {
      setExcludeSearching(true);
      const rid = ++excludeReqIdRef.current;
      try {
        const list = unwrapList(await listExperts({ search: excludeSearch.trim() })).items;
        if (rid !== excludeReqIdRef.current) return;
        setExcludeResults(list);
      } catch {
        if (rid !== excludeReqIdRef.current) return;
        setExcludeResults([]);
      }
      setExcludeSearching(false);
    }, 300);
    return () => clearTimeout(t);
  }, [excludeSearch, extractMode]);

  const toggleExcludeExpert = (e: ExpertListItem) => {
    if (excludedExpertIds.includes(e.id)) {
      setExcludedExpertIds(prev => prev.filter(id => id !== e.id));
      setExcludedExpertMap(prev => { const m = new Map(prev); m.delete(e.id); return m; });
    } else {
      setExcludedExpertIds(prev => [...prev, e.id]);
      setExcludedExpertMap(prev => new Map(prev).set(e.id, { name: e.displayName, specialty: e.expertProfile?.specialty ?? '' }));
    }
  };

  const sel = useMemo<BidProjectOption | undefined>(() => {
    const found = projects.find(p => p.id === pid);
    if (found) return found;
    // 影子项目（自定义抽取创建）被列表过滤掉，用按 id 加载的详情 pd 兜底
    if (pd && pd.id === pid) {
      return { id: pd.id, name: pd.name, projectCode: pd.projectCode, stage: pd.stage, procurementMethod: pd.procurementMethod, deadline: pd.deadline, _count: { suppliers: pd.suppliers?.length ?? 0 } };
    }
    return undefined;
  }, [projects, pid, pd]);

  // 候补通知文案自愈：文案在候补抽取时定格——若当时项目名/开标时间缺失（如详情接口故障期，
  // 名称落占位「采购项目」、无开标时间），待名称/时间到位后对仍是模板样式的候补文案原位补齐；
  // 已含开标时间或非候补模板（正选 AI 文案/人工改写不含特征句）的不动；
  // 2026-11-10 裁定后候补模板不含项目名称，名称占位替换分支已随之移除
  useEffect(() => {
    if (altSelected.length === 0 || notifyMessages.size === 0) return;
    let changed = false;
    const next = new Map(notifyMessages);
    for (const e of altSelected) {
      const cur = next.get(e.userId);
      if (!cur || !cur.includes('候补评审专家，若参与评审专家因故无法参加') || cur.includes('开标时间：')) continue;
      let msg = cur;
      if (openTimeFormatted) msg = msg.replace('将按序递补您参加评标。', `将按序递补您参加评标。\n开标时间：${openTimeFormatted}\n`);
      if (msg !== cur) { next.set(e.userId, msg); changed = true; }
    }
    if (changed) updateMessages(next);
  }, [altSelected, notifyMessages, openTimeFormatted]);

  // 集团更名自愈：通知正文/电话话术在发送前定格于旧名（四川水发集团）的，统一替换为现名
  // （四川省水利发展集团有限公司）——覆盖正选 AI 文案与候补模板；新名不含旧名子串，幂等安全
  useEffect(() => {
    const OLD = '四川水发集团';
    const NEW = '四川省水利发展集团有限公司';
    let changed = false;
    const nm = new Map(notifyMessages);
    for (const [k, v] of nm) if (v.includes(OLD)) { nm.set(k, v.split(OLD).join(NEW)); changed = true; }
    if (changed) { setNotifyMessages(nm); setNotifyVersion(v => v + 1); }
  }, [notifyMessages]);
  // 委员会席位数（用户主动选择 3/5/7）
  const [totalSeats, setTotalSeats] = useState<3 | 5 | 7 | 9 | 11>(5);
  const demandRepSeats = needDemandRep ? demandRepCount : 0;
  const expertSeats = Math.max(0, totalSeats - demandRepSeats); // 专业专家可分配席位
  const quotaSum = quotas.reduce((s, q) => s + q.count, 0); // 所有专业行的人数和（含未选专业的占位行，与 addQ/adjustQuota 调配一致）
  /** 步骤2「抽取配置」摘要（2026-11-02 用户口径：按序=配额总人数 → 公司选择 → 专业选择 → 抽取方式；
   *  2026-11-04 改 chips 回显——与供应商选取摘要同款设计） */
  const companyNameOf = useCallback((id: string) => companies.find(c => c.id === id)?.name ?? id, [companies]);
  const extractConfigSummary = useMemo(() => {
    const companySigs = quotas.map(q => {
      const ids = (q.companyIds ?? []).map(companyNameOf).sort();
      return ids.length === 0 ? '' : ids.join('、');
    });
    const companyChips = companySigs.every(s => s === '')
      ? ['不限公司（全库专家池）']
      : [...new Set(companySigs)].length === 1
        ? [companySigs[0]]
        : companySigs.map((s, i) => `配额${i + 1}·${s === '' ? '不限公司' : s}`);
    const specialtyChips = quotas.map(q => `${quotaLabel(q)} × ${q.count}`);
    return { companyChips, specialtyChips };
  }, [quotas, companyNameOf]);
  // 补选配置上限（F8-3 2026-12-03 统一口径）：缺口 = 总席位 − 非婉拒正选数（待回复也占席——
  // 2026-10-27 裁定「已确认+待回复+补选数不超编」的准确实现）。旧口径只减 confirmed，漏数待回复者
  // 造成超编（生产实录 4/3）；与补选弹窗开启条件、服务端 SEAT_OVERBOOKED 闸同源。
  const reShortfall = invitationData
    ? Math.max(0, totalSeats - (invitationData.nonDeclinedMain ?? invitationData.experts.filter(e => e.expertRole === '正选' && e.invitationStatus !== 'declined').length))
    : 0;
  const reQuotaSum = reDraft?.quotas.reduce((s, q) => s + q.count, 0) ?? 0;
  const seatsBalanced = quotaSum === expertSeats && expertSeats > 0;
  // 配额适配 expertSeats（2026-10-20 双向化）：少→裁减；多→轮转均分到已有行——全行「专业不限」
  // 同样参与调配（拆自动 AI 后全不限是合法配置，旧 filled-only 口径会漏配）；空列表兜底单行专业不限。
  const clampToExpertSeats = (list: SpecialtyQuota[], target = expertSeats): SpecialtyQuota[] => {
    if (target <= 0) return list;
    if (list.length === 0) return [{ specialties: [], count: target } as SpecialtyQuota];
    const sum = list.reduce((s, q) => s + q.count, 0);
    if (sum === target) return list;
    const next = [...list];
    const diff = target - sum;
    if (diff < 0) {
      // 缩减
      let remain = -diff;
      for (let i = 0; i < next.length && remain > 0; i++) {
        while (next[i].count > 2 && remain > 0) { next[i] = { ...next[i], count: next[i].count - 1 }; remain--; }
      }
      for (let i = 0; i < next.length && remain > 0; i++) {
        while (next[i].count > 1 && remain > 0) { next[i] = { ...next[i], count: next[i].count - 1 }; remain--; }
      }
      while (remain > 0 && next.length > 1) { const last = next.pop()!; remain -= last.count; }
      if (remain > 0 && next.length === 1) { next[0] = { ...next[0], count: Math.max(1, next[0].count - remain) }; }
    } else {
      // 增加：轮转均分到已有行（含专业不限行）
      let remain = diff;
      while (remain > 0) {
        let done = false;
        for (let i = 0; i < next.length && remain > 0; i++) {
          next[i] = { ...next[i], count: next[i].count + 1 };
          remain--;
          done = true;
        }
        if (!done) break;
      }
    }
    return next;
  };

// expertSeats 变化时的自动响应：减少→裁剪/恢复缓存；增加→缓存命中直接恢复。
  // AI 配额不再随席位变化自动触发（2026-10-20 用户口径：仅按钮执行）——原防抖 AI 分支与 aiQuotaTimerRef 已删。
  const prevExpertSeatsRef = useRef(expertSeats);
  useEffect(() => {
    const prev = prevExpertSeatsRef.current;
    prevExpertSeatsRef.current = expertSeats;
    if (prev === expertSeats) return;
    // 席位切换（3/5/7、需求方代表增减）：缓存命中恢复该席位规模的历史配额；未命中交由下方
    // 双向不变量自动配平（2026-10-20 用户口径：任何时刻不超配、不不足，牢记可分配席位数）
    const cached = quotaCacheRef.current.get(expertSeats);
    if (cached) setQuotas(cached);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expertSeats]);

  // 配额总量不变量（2026-10-20 双向强化）：任何来源（席位切换 3/5/7、localStorage 快照恢复 /
  // 历史抽取回填 / 旧版本数据）写入的配额总和必须恰好等于 expertSeats——超配裁剪、不足轮转
  // 补足（clampToExpertSeats 双向），配额区始终牢记可分配席位数；expertSeats=0（席位未定）不动。
  useEffect(() => {
    if (expertSeats > 0 && quotaSum !== expertSeats) setQuotas(prev => clampToExpertSeats(prev, expertSeats));
  }, [quotaSum, expertSeats]);
  const demandRepOk = !needDemandRep || (demandRepMode === 'designated' ? demandRepPersons.length === demandRepCount : demandRepMode === 'department' ? !!demandRepDept : false);
  // 手动选取模式 UI 已移除；其余模式须配平专业配额
  const canExtract = !!pid && extractMode !== 'manual' && seatsBalanced && demandRepOk;

  // 专业配额增删改：始终在专业间调配席位，总和恒 = expertSeats（"一定要分配满"）
  const addQ = () => setQuotas(p => {
    const sum = p.reduce((s, q) => s + q.count, 0);
    const next = [...p, { specialties: [], count: 1, companyIds: [] } as SpecialtyQuota]; // 新配额默认不限公司（不强制选公司；空=全库，2026-10-29 裁定）
    // 总和已满 → 从 count 最大的现有专业借 1 席给新专业；未满 → 直接占 1 席（向 expertSeats 靠拢）
    if (sum >= expertSeats) {
      let donor = 0; for (let i = 1; i < p.length; i++) if (p[i].count > p[donor].count) donor = i;
      if (next[donor].count > 1) next[donor] = { ...next[donor], count: next[donor].count - 1 };
    }
    return next;
  });
  const rmQ = (i: number) => setQuotas(p => {
    if (p.length <= 1) return p;
    const removedCount = p[i].count;
    const next = p.filter((_, x) => x !== i);
    // 删掉的专业席位转给剩余专业中 count 最小者，保持总和不变
    let target = 0; for (let j = 1; j < next.length; j++) if (next[j].count < next[target].count) target = j;
    next[target] = { ...next[target], count: next[target].count + removedCount };
    return next;
  });
  const upQ = (i: number, f: keyof SpecialtyQuota, v: string | number | string[]) => setQuotas(p => p.map((q, x) => x === i ? { ...q, [f]: v } : q));
  // 加/减某专业人数：未满 expertSeats 时向其靠拢；已满则在专业间调配（加=从最大专业借，减=补到最小专业）
  const adjustQuota = (idx: number, delta: 1 | -1) => setQuotas(p => {
    const sum = p.reduce((s, q) => s + q.count, 0);
    const next = [...p];
    if (delta === 1) {
      if (sum < expertSeats) {
        next[idx] = { ...next[idx], count: next[idx].count + 1 };
      } else {
        let donor = -1, maxC = 0;
        for (let i = 0; i < next.length; i++) if (i !== idx && next[i].count > maxC) { donor = i; maxC = next[i].count; }
        if (donor < 0 || next[donor].count <= 1) return p;
        next[idx] = { ...next[idx], count: next[idx].count + 1 };
        next[donor] = { ...next[donor], count: next[donor].count - 1 };
      }
    } else {
      if (next[idx].count <= 1) return p;
      // 超配态直减本行（总量向 expertSeats 收敛）——减席旧语义是行间转移，单行超配无处转移
      // 恒 no-op，用户被锁死在超配态无法自救（2026-10-20 实录：专业不限×4 / 可分配 2 减不动）
      if (sum > expertSeats) { next[idx] = { ...next[idx], count: next[idx].count - 1 }; return next; }
      let donee = -1, minC = Infinity;
      for (let i = 0; i < next.length; i++) if (i !== idx && next[i].count < minC) { donee = i; minC = next[i].count; }
      if (donee < 0) return p; // 只有一个专业，无处转移
      next[idx] = { ...next[idx], count: next[idx].count - 1 };
      next[donee] = { ...next[donee], count: next[donee].count + 1 };
    }
    return next;
  });

  // AI 配额：手动触发，读取项目需求/立项/采购文件等生成专业配额（仅保留库内真实存在的专业）
  const aiQuota = async () => {
    if (!pid) { toast.warning('请先选择采购项目'); return; }
    setQuotaAnalyzing(true); setError('');
    toast.loading('正在根据项目信息生成专业配额…', { id: 'ai-quota' });
    try {
      const res = await analyzeProjectSpecialties(pid);
      if (!res.requiredSpecialties?.length) { toast.warning('未能生成专业配额，请手动配置', { id: 'ai-quota' }); return; }
      // 与专家库已有专业对齐：仅保留能匹配库内专业的项（命中词缀包含关系），库内无对应专业的丢弃；
      // AI 按相近专业并桶返回 specialties 组，整组保留为多选配额行
      const newQuotas = aiRowsToQuotas(res.requiredSpecialties, mkMatchSpec(specs));
      if (newQuotas.length > 0) {
        const clamped = clampToExpertSeats(newQuotas);
        quotaCacheRef.current.set(expertSeats, clamped);
        setQuotas(clamped);
        toast.success(`已根据项目信息生成 ${newQuotas.length} 个专业配额，请核对后开始抽取`, { id: 'ai-quota' });
      } else {
        toast.warning('库内无匹配专业，请手动配置', { id: 'ai-quota' });
      }
    } catch (e: any) {
      toast.error(userFacingMessage(e, 'AI 配额推断失败，请手动配置'), { id: 'ai-quota' });
    } finally {
      setQuotaAnalyzing(false);
    }
  };

  // 切换需求方代表：同步把专业配额总和自动调整到新的可分配席位数
  const toggleDemandRep = (next: boolean) => {
    if (next === needDemandRep) return;
    setNeedDemandRep(next);
    if (!next) { setDemandRepMode(null); setDemandRepPersons([]); setDemandRepCount(1); setDemandRepDept(''); setDemandRepDeptSpecialty(''); setDemandRepSearch(''); }
    const newFixed = next ? demandRepCount : 0;
    const newExpert = Math.max(0, totalSeats - newFixed);
    // 重平衡走双向 clamp（2026-10-20）：全行参与（含专业不限行）。旧 filled-only 手写平衡对
    // 全不限配置会丢行重造再原样追加空行（双行超配实录来源），已弃用
    setQuotas(prev => clampToExpertSeats(prev, newExpert));
  };
  // 切换需求方代表人数（0-2 人）：同步截断已选指定代表 + 重平衡专业配额
  const changeDemandRepCount = (n: number) => {
    if (n === demandRepCount) return;
    setDemandRepCount(n);
    setDemandRepPersons(prev => prev.slice(0, n));
    const newExpert = Math.max(0, totalSeats - n);
    // 重平衡走双向 clamp（同 toggleDemandRep 口径，2026-10-20）
    setQuotas(prev => clampToExpertSeats(prev, newExpert));
  };
  const qt = quotas.reduce((s, q) => s + (quotaFilled(q) ? q.count : 0), 0);
  const qp = extractMode === 'specialty_match' ? quotas.filter(quotaFilled).map(q => ({ specialties: quotaSpecsOf(q), count: q.count })) : undefined;
  const et = extractMode === 'specialty_match' ? Math.max(qt, 1) : tn;

  // 候选池去重：补选弹窗打开时基于 reDraft，否则基于初始抽取
  // 2026-11-06 上传进度条：字节进度实时亮在上传钮下方（每文件行）
  const [upRows, setUpRows] = useState<Array<{ name: string; pct: number }>>([]);
  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    const list = Array.from(files);
    setUpRows(list.map(f => ({ name: f.name, pct: 0 })));
    let okCount = 0;
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      try {
        const res = await uploadExtractionFile(f, {
          onProgress: (l, t) => setUpRows(rows => rows.map((r, j) => (j === i ? { ...r, pct: t > 0 ? Math.round((l / t) * 100) : 0 } : r))),
        });
        setCustomFiles(prev => [...prev, { id: res.id, name: res.originalName, size: res.size }]);
        okCount++;
      } catch (e: any) {
        toast.error(`「${f.name}」上传失败：${userFacingMessage(e, '未知错误')}`);
      }
    }
    if (okCount > 0) toast.success(`已上传 ${okCount} 个文件`);
    setUploading(false);
    setUpRows([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleAnalyze = async () => {
    if (customFiles.length === 0) { setError('请先上传项目文件'); return; }
    setError(''); setAnalyzing(true); setAnalysis(null);
    try {
      const res = await analyzeExtractionFiles(customFiles.map(f => f.id));
      setAnalysis(res);
      setCustomName(res.suggestedName || '');
      setCustomMethod(res.procurementType || '公开招标');
      toast.success(res.engine === 'ai' ? 'AI 分析完成，请核对推断结果' : '已给出默认推断（AI 暂不可用），请手动调整');
    } catch (e: any) {
      setError(userFacingMessage(e, 'AI 分析失败'));
      toast.error(userFacingMessage(e, 'AI 分析失败'));
    }
    setAnalyzing(false);
  };

  const handleCreateCustomAndProceed = async () => {
    if (!analysis) { setError('请先点击「AI 分析文件」'); return; }
    if (!customName.trim()) { setError('请填写项目名称'); return; }
    setCreatingProject(true); setError('');
    try {
      const res = await createCustomProject({
        name: customName.trim(),
        procurementMethod: customMethod.trim() || '公开招标',
        background: analysis.projectBackground || analysis.analysis || '',
      });
      // 预填抽取配置：专业配额 + 总人数 + 专业匹配模式
      // 生成专业先向库内专业对齐（精确→包含匹配），库内无匹配则丢弃；AI 相近专业组整组保留
      const q = aiRowsToQuotas(analysis.requiredSpecialties, mkMatchSpec(specs));
      setQuotas(clampToExpertSeats(q.length ? q : [{ specialties: [], count: expertSeats }]));
      setTn(Math.max(analysis.totalExperts || 3, 1));
      setExtractMode('random');
      setPid(res.projectId); // 触发 [pid] effect 加载影子项目详情（留在步骤1，展开配置区）
      toast.success('已根据文件分析预填专业配额，可在下方配置后开始抽取');
    } catch (e: any) {
      setError(userFacingMessage(e, '创建项目失败'));
      toast.error(userFacingMessage(e, '创建项目失败'));
    }
    setCreatingProject(false);
  };

  // 抽取配置确认（2026-12-25 用户裁定）：点「开始抽取」先弹窗核对 人数/需求方代表/专业配置，
  // 确认后才真正发起抽取——确认载荷与摘要均取点击时刻组装的 allQuotas 快照，不随表单漂移
  const [confirmCfg, setConfirmCfg] = useState<{
    allQuotas: { specialties: string[]; count: number; companyIds?: string[]; employer?: string; department?: string }[];
    totalNeeded: number;
    repLine: string;
    quotaRows: { specs: string; count: number; companies: string }[];
  } | null>(null);

  const run = async () => {
    if (!pid) { setError('请选择采购项目'); return; }
    // 专业可不选（2026-10-20 用户口径）：全行「专业不限」=不限专业桶，后端 draw 阶段从全池抽
    //（extraction.service「空专业=不选择」语义，选中标签回退「不限专业」）；席位配平闸保持
    if (extractMode !== 'manual' && !seatsBalanced) { setError(`专业配额合计须等于可分配席位 ${expertSeats} 席（当前 ${quotaSum} 席）`); return; }
    if (needDemandRep) {
      if (demandRepMode === 'designated' && demandRepPersons.length !== demandRepCount) { setError(`请指定 ${demandRepCount} 名需求方代表（已选 ${demandRepPersons.length} 名）`); return; }
      if (needDemandRep && !demandRepCompany) { setError('请选择抽取公司（默认为当前用户所属公司）'); return; }
      if (demandRepMode === 'department' && !demandRepDept) { setError('请选择需求方代表部门'); return; }
    }
    setError('');
    // 组装抽取配额：专业可空=不限专业桶（2026-09-24）；公司=配额所选（默认本公司，可跨公司）；部门需求方
    // 代表走 employer+department 限定配额并带 companyIds——跨公司池按白名单并集取（与普通配额同口径；
    // 2026-10-20 前只传 employer，非 admin 池被本公司隔离恒抽 0 人）。顶层 employer 大锤已删（会把整池
    // 错砍到需求方公司）；区域/等级过滤已随 UI 下线不再发送。
    const manualQuotas: { specialties: string[]; count: number; companyIds?: string[] }[] = [];
    for (const qq of quotas) manualQuotas.push({
      specialties: quotaSpecsOf(qq), count: qq.count, // 空=专业不限（不限专业桶）
      companyIds: qq.companyIds ?? [], // 空=不限公司=全库所有专家（2026-10-29 用户裁定，推翻旧「按登录人公司收窄」口径）
    });
    const demandRepCompanyId = companyIdOfName(demandRepCompany);
    const allQuotas = (needDemandRep && demandRepMode === 'department')
      ? [...manualQuotas, { specialties: demandRepDeptSpecialty ? [demandRepDeptSpecialty] : [], count: demandRepCount, employer: demandRepCompany, department: demandRepDept, companyIds: demandRepCompanyId ? [demandRepCompanyId] : [] }]
      : manualQuotas;
    const totalNeeded = allQuotas.reduce((s, q) => s + q.count, 0);
    const repLine = !needDemandRep
      ? '不设（预算未超 100 万元）'
      : demandRepMode === 'designated'
        ? `指定 ${demandRepPersons.length} 人：${demandRepPersons.map(p => p.name).join('、')}`
        : `部门抽取 ${demandRepCount} 人 · ${demandRepCompany}${demandRepDept ? ` · ${demandRepDept}` : ''}${demandRepDeptSpecialty ? ` · ${demandRepDeptSpecialty}` : ''}`;
    const quotaRows = quotas.map(qq => ({
      specs: quotaSpecsOf(qq).join('、') || '不限专业',
      count: qq.count,
      companies: (qq.companyIds ?? []).length > 0 ? `所选 ${(qq.companyIds ?? []).length} 家` : '不限',
    }));
    setConfirmCfg({ allQuotas, totalNeeded, repLine, quotaRows });
  };

  const runConfirmed = async () => {
    const cfg = confirmCfg;
    if (!cfg) return;
    setConfirmCfg(null);
    const { allQuotas, totalNeeded } = cfg;
    setLoading(true);
    // 清空之前抽取的全部内容（含 invitationData 还原态），再开始新一轮抽取
    setPreview(null); setSelectedExperts([]); setAlternativeExperts([]);
    setDone(false); setLeadExpertId(null); setStep3Confirmed(false);
    setConfirmedExpertIds([]); setNotifyExpertList([]); setNotifyResults(null);
    setCommitteeDraft({}); // A-132：旧专家组分工草稿随邀请一并作废
    notifySentRef.current = false; originalConfirmedIdsRef.current = new Set();
    setReHistory([]);
    setAltPreview(null); setAltSelected([]); setAltNotified(false); setAltExhausted(false);
    invitationRestoredRef.current = false;
    modalLocalRestoredRef.current = false;
    updateMessages(new Map());
    toast.loading('AI 正在分析项目需求并抽取专家组…', { id: 'extract-loading' });

    try {
      const result = await previewExtraction({ projectId: pid, totalNeeded, alternatives: 0, extractMode: extractMode as ApiExtractMode, manualQuotas: allQuotas });
      if (!result?.selected) throw new Error('服务器返回数据异常');
      setPreview(result);
      // 部门模式：抽取结果末尾 demandRepCount 人为需求方代表，从 selectedExperts 中分离
      if (needDemandRep && demandRepMode === 'department' && demandRepCount > 0) {
        const all = [...result.selected];
        const dps = all.splice(-demandRepCount);
        setSelectedExperts(all);
        setAlternativeExperts([...result.alternatives]);
        setDemandRepPersons(dps.map(s => ({
          userId: s.userId, name: s.name,
          specialty: s.specialty, title: s.title, employer: s.employer,
          reason: s.reason, evaluationLevel: s.evaluationLevel ?? undefined,
        })));
      } else {
        setSelectedExperts([...result.selected]);
        setAlternativeExperts([...result.alternatives]);
      }
      setStep(2); // 重新抽取 → 抽取结果（初始专家组）
      toast.dismiss('extract-loading');
    } catch (e: any) {
      toast.dismiss('extract-loading');
      setError(userFacingMessage(e, '抽取失败'));
    } finally {
      setLoading(false);
    }
  };

  /** 公司名 → 公司主数据 id（需求方代表按公司名选择，配额/白名单按 id 递交；未匹配返回 ''） */
  const companyIdOfName = (name: string) => companies.find(c => c.name === name)?.id ?? '';

  /** 抽取配置公司白名单：各配额所选公司（默认本公司）∪ 需求方代表所选公司/人员所属公司的去重集合，
   *  确认抽取时随 payload 递交（跨公司放行依据）——部门模式=所选公司；指定模式=代表所属公司
   *  （2026-10-20 前缺此段，指定/抽取跨公司代表在 confirm 被 COMPANY_SCOPE_FORBIDDEN 拦）。
   *  2026-10-30 裁定：配额未声明公司（不限公司=全库）时不注入代表公司——曾使白名单非空、
   *  确认公司闸被激活，全库抽出的跨公司专家整组被拒（组建死局根因；后端闸已同步改留痕放行） */
  const extractionCompanyIds = (extraQuotas: SpecialtyQuota[] = []): string[] | undefined => {
    const ids = new Set([...quotas, ...extraQuotas].flatMap(q => (q.companyIds ?? []).map(c => c.trim())).filter(Boolean)); // 空配额行不注入本公司（2026-10-20 用户口径）
    if (ids.size > 0 && needDemandRep) {
      if (demandRepMode === 'department') {
        const cid = companyIdOfName(demandRepCompany);
        if (cid) ids.add(cid);
      } else {
        for (const p of demandRepPersons) {
          const cid = p.companyId || demandRepDirectory.find(d => d.userId === p.userId)?.companyId;
          if (cid) ids.add(cid);
        }
      }
    }
    return ids.size ? [...ids] : undefined;
  };

  // 需求方代表（正选成员，不参与 AI 抽取；designated 来自手动指定，department 来自抽取分离）
  const demandRepItems: ExtractionSelected[] = needDemandRep
    ? demandRepPersons.map(p => ({
        userId: p.userId, name: p.name,
        specialty: p.specialty || '需求方代表',
        title: p.title, employer: p.employer,
        matchScore: 100,
        reason: p.reason || (demandRepMode === 'designated' ? '指定需求方代表' : '部门抽取需求方代表'),
        role: '正选' as const,
        evaluationLevel: p.evaluationLevel,
      }))
    : [];
  // 需求方代表 userId 集合 —— 用于在各步骤表格中标注身份（姓名后追加「（需求方代表）」）
  const demandRepIdSet = useMemo(() => new Set(demandRepPersons.map(p => p.userId)), [demandRepPersons]);
  // 手动录入（临时账号）需求方代表集合——步骤2配置chips与结果表身份列标注（2026-11-05）
  const demandRepTempIds = useMemo(() => new Set(demandRepPersons.filter(p => p.isTemp).map(p => p.userId)), [demandRepPersons]);

  // 画像补齐（2026-11-04）：重进/恢复场景本地重建的 preview 候选池为空、需求方代表不在池内——
  // 对结果表中不在候选池的行批量补拉联系方式+五指标（与抽取候选池同口径），失败静默保持「—」。
  // 请求带项目（2026-12-08 审计第 4 处）：电话是明文还是掩码由接口按项目名单与登录人公司逐人判；
  // 没有项目时不发请求；同一批人换了项目要重新拉，去重键里带上项目
  const profileFetchedKeyRef = useRef('');
  useEffect(() => {
    if (!pid) return;
    const poolIds = new Set((preview?.candidatePool || []).map(c => c.userId));
    const needIds = [...new Set([
      ...demandRepItems.map(d => d.userId),
      ...(preview ? [...selectedExperts, ...alternativeExperts].map(s => s.userId) : []),
    ].filter(id => id && !poolIds.has(id)))];
    if (needIds.length === 0) return;
    const key = `${pid}|${needIds.sort().join(',')}`;
    if (profileFetchedKeyRef.current === key) return;
    profileFetchedKeyRef.current = key;
    fetchExtractionProfiles(pid, needIds).then(res => {
      if (!res.items?.length) return;
      setPreview(p => {
        if (!p) return p;
        const existing = new Set(p.candidatePool.map(c => c.userId));
        return { ...p, candidatePool: [...p.candidatePool, ...res.items.filter(i => !existing.has(i.userId))] };
      });
    }).catch(() => {});
  }, [preview, demandRepItems, selectedExperts, alternativeExperts, pid]);
  // 需求方代表 userId → 真实专业（demandRepPersons 配置时选取的专业）
  const demandRepSpecialtyMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of demandRepPersons) m.set(p.userId, p.specialty || '');
    return m;
  }, [demandRepPersons]);
  /** 格式化专家姓名：需求方代表追加「（需求方代表）」后缀 */
  const fmtExpertName = (userId: string, name: string) => demandRepIdSet.has(userId) ? `${name}（需求方代表）` : name;
  /** 取专家**本人档案专业**（2026-10-20 口径）：不再透传 selected[].specialty——那是配额标签
   *  （用户所选专业组拼串），非专家本人专业。优先候选池真实专业（preview/altPreview），快照恢复
   *  池空时回退需求方代表目录（全库在用可用）；需求方代表用配置时选取的真实专业。 */
  const fmtExpertSpecialty = (userId: string, fallback: string) => {
    if (demandRepIdSet.has(userId)) return demandRepSpecialtyMap.get(userId) || fallback;
    const poolHit = preview?.candidatePool.find(c => c.userId === userId)?.specialty
      ?? altPreview?.candidatePool.find(c => c.userId === userId)?.specialty;
    return poolHit || demandRepDirectory.find(d => d.userId === userId)?.specialty || fallback;
  };

  // 步骤4正选专家列表（含指定需求方代表，按 userId 去重）
  const step4Experts = useMemo(() => {
    const seen = new Set<string>();
    const merged = [...selectedExperts, ...demandRepItems];
    return merged.filter(e => {
      if (seen.has(e.userId)) return false;
      seen.add(e.userId);
      return true;
    });
  }, [selectedExperts, demandRepItems]);

  // 步骤2 展示用：按专业配额顺序排序的正选/候补视图（仅展示，不改原数组）
  const quotaOrderMap = useMemo(() => {
    const m = new Map<string, number>();
    // 按库内人数降序（与步骤1 配额行展示顺序一致），不在库内的专业排最后
    [...specs].sort((a, b) => (pool.get(b) ?? 0) - (pool.get(a) ?? 0)).forEach((s, i) => m.set(s, i));
    return m;
  }, [specs, pool]);
  const sortByQuota = (list: ExtractionSelected[]) =>
    [...list].sort((a, b) => {
      const oa = quotaOrderMap.has(a.specialty) ? quotaOrderMap.get(a.specialty)! : 9999;
      const ob = quotaOrderMap.has(b.specialty) ? quotaOrderMap.get(b.specialty)! : 9999;
      if (oa !== ob) return oa - ob;
      return a.name.localeCompare(b.name, 'zh-CN'); // 同专业按姓名
    });
  const sortedSelectedExperts = useMemo(() => sortByQuota(selectedExperts), [selectedExperts, quotaOrderMap]);

  // userId → 第几次补选（1-based），用于步骤5 专家组确认中的来源标注
  const reHistoryRoundMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of reHistory) { for (const uid of h.expertIds) m.set(uid, h.roundNo); }
    return m;
  }, [reHistory]);

  // ── F1/F2/F8（2026-12-03 替换/递补/席位对账）派生数据 ──
  // 库内按 userId 索引——现状徽章与过滤共用
  const liveByUser = useMemo(() => new Map((invitationData?.experts ?? []).map(e => [e.userId, e])), [invitationData]);
  // 补选轮次成员集合：步骤4 正选表排除（各轮在「补选历史」区单独展示）
  const reRoundMemberIds = useMemo(() => {
    const s = new Set<string>();
    for (const h of reHistory) { if (!h.isAlt) for (const uid of h.expertIds) s.add(uid); }
    return s;
  }, [reHistory]);
  // 步骤4 正选表 = 初次抽取的正选名单（席位原班人马，2026-12-04 用户裁定「应是5人不是7人」）：
  // 确认与婉拒都留原位 − 补选轮次成员（在轮次表）− 开标确认域产物（source=RE_EXTRACT 补抽、
  // 候补轨转入者=轨迹有 SWAP_IN/PROMOTED 且无 SWAP_OUT——换出又转回的正选元老除外）。
  // 候补轨转入与补抽人员只在开标确认「专家确认情况」表显示。
  const isAltTrackOrigin = (e: { invitationTrail?: { action: string }[] }) => {
    const trail = e.invitationTrail ?? [];
    const cameIn = trail.some(t => t.action === 'SWAP_IN' || t.action === 'PROMOTED');
    const wentOut = trail.some(t => t.action === 'SWAP_OUT');
    return cameIn && !wentOut;
  };
  const mainTableExperts = useMemo(
    () => (invitationData?.experts ?? []).filter(e => e.expertRole === '正选' && !reRoundMemberIds.has(e.userId) && (e as any).source !== 'RE_EXTRACT' && !isAltTrackOrigin(e)),
    [invitationData, reRoundMemberIds],
  );
  // 候补实时表（2026-12-03 用户口径：交换/递补后换出来的候补在本页可见、可操作）——库内现任候补全集，
  // 含步骤6 抽取入库与开标确认替换换出者（轨迹 SWAP_OUT 标「替换换出」）
  const liveAltExperts = useMemo(
    () => (invitationData?.experts ?? []).filter(e => e.expertRole === '候补'),
    [invitationData],
  );
  /** F2 现状徽章：快照角色 vs 库内现状不一致时才显示——历史记录保持当时事实，仅附加现状标注 */
  const rosterNowBadge = (userId: string, snapshotRole: '正选' | '候补'): { tone: 'red' | 'orange' | 'blue'; label: string } | null => {
    const l = liveByUser.get(userId);
    if (!l) return null;
    if (l.invitationStatus === 'declined') return { tone: 'red', label: '已拒绝' };
    if (snapshotRole === '正选' && l.expertRole === '候补') return { tone: 'orange', label: '已转候补' };
    if (snapshotRole === '候补' && l.expertRole === '正选') return { tone: 'blue', label: '已递补转正' };
    return null;
  };

  /** AI 选定组长：调用后端 AI 综合分析专家职称/经验/偏离度等维度 */
  const aiSelectLeader = async () => {
    if (!pid) return;
    setAiSelectingLeader(true);
    try {
      const res = await aiSelectLeaderApi(pid);
      setStep5LeaderId(res.leaderId);
      toast.success(`AI 已选定 ${res.leaderName} 为评标组长`, { description: res.reason });
    } catch (e: any) {
      toast.error(userFacingMessage(e, 'AI 组长选定失败'));
    } finally {
      setAiSelectingLeader(false);
    }
  };

  /** 手动切换组长 */
  const manualSetLeader = async (userId: string) => {
    if (!pid) return;
    try {
      await setLeader(pid, userId);
      setStep5LeaderId(userId);
      setSelectingLeader(false);
      const expert = invitationData?.experts.find(e => e.userId === userId);
      toast.success(`已切换 ${expert?.expertName || '专家'} 为评标组长`);
    } catch (e: any) {
      toast.error(userFacingMessage(e, '切换组长失败'));
    }
  };

  /** A-132 保存评委分工（分组/职责）——partial 语义：只提交至少一维非空的行；
   *  空维度不含键（=不动），「清除」(__CLEAR__) 映射 null 显式置空，保存后回读刷新 */
  const saveCommittee = async () => {
    if (!pid) return;
    const assignments = Object.entries(committeeDraft)
      .filter(([, d]) => d.reviewGroup || d.dutyRole)
      .map(([userId, d]) => ({
        userId,
        ...(d.reviewGroup ? { reviewGroup: d.reviewGroup === '__CLEAR__' ? null : d.reviewGroup } : {}),
        ...(d.dutyRole ? { dutyRole: d.dutyRole === '__CLEAR__' ? null : d.dutyRole } : {}),
      }));
    if (assignments.length === 0) {
      toast.error('请先为至少一位专家设置分组或职责');
      return;
    }
    setSavingCommittee(true);
    try {
      await setCommitteeAssignment(pid, { assignments });
      setInvitationData(await getProjectInvitations(pid));
      toast.success(`评标专家分工已保存（${assignments.length} 人），将写入评标委员会名单`);
    } catch (e: any) {
      toast.error(userFacingMessage(e, '保存分工失败'));
    } finally {
      setSavingCommittee(false);
    }
  };

  const confirm = async () => {
    if (!pid || selectedExperts.length === 0) return;
    setConfirming(true);
    try {
      const exps = [...selectedExperts, ...demandRepItems].map(s => ({
        userId: s.userId, expertName: s.name,
        major: s.specialty,
        isLead: false,
        // 代表标识（2026-11-13 修复：此前漏送致代表行入库 isPurchaserRepresentative 恒 false）
        isPurchaserRepresentative: demandRepIdSet.has(s.userId),
      }));
      const result = await confirmExtraction({ projectId: pid, experts: exps, extractMode: extractMode === 'manual' ? undefined : extractMode, companyIds: extractionCompanyIds(), totalSeats });
      const ids = result.expertIds || exps.map(e => e.userId);
      setConfirmedExpertIds(ids);
      originalConfirmedIdsRef.current = new Set(ids);

      // 开标时间不再在此预填（2026-11-09）：跟随 pd.openTime 的 effect（见「开标时间跟随项目
      // 基本信息」）已覆盖首次载入与变化重载，含确认时详情接口失败的迟到兜底

      setNotifyActiveExpert(exps[0]?.userId || '');
      const notifyList: ExtractionSelected[] = [...selectedExperts, ...demandRepItems];
      setNotifyExpertList(notifyList);
      setStep3Confirmed(true);
      toast.success(`专家组已确认（${exps.length} 人），可进入下一步发送通知`);
    } catch (e: any) { toast.error(userFacingMessage(e, '确认失败')); }
    setConfirming(false);
  };

  const [rsvpLinks, setRsvpLinks] = useState<Record<string, string>>({});
  // 归属公司=当前登录采购人员账号的归属公司（2026-10-27 用户口径）：自动带出，仍可手改；仅初始默认值时覆盖
  useEffect(() => {
    let alive = true;
    fetchCurrentUser()
      .then(u => {
        if (!alive || !u?.company?.trim()) return;
        const company = u.company.trim();
        setExpertNotifyKeywords(prev => (prev.company === '四川省水利发展集团' ? { ...prev, company } : prev));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  // 开标地点=该公司信息管理维护的开标地点（2026-10-27 口径；2026-11-02 用户裁定放宽）——
  // 直接填入默认：显式默认条目 → 首条（未设默认也预填，不再空着等手填）→ 旧单值字段兜底；仍仅空值时填入、可手改/下拉换
  const companyInfo = useCompanyInfo();
  const placeList = companyInfo?.places ?? [];
  const defaultPlace = placeList.find(p => p.isDefault)?.address ?? placeList[0]?.address ?? companyInfo?.bidOpeningAddress ?? null;
  // 公司信息管理维护的开标地点列表（2026-11-02 用户裁定）：≥2 个时通知关键词「开标地点」改下拉选择
  const openPlaceOptions = (companyInfo?.places ?? []).map(p => p.address ?? '').map(a => a.trim()).filter(Boolean);
  useEffect(() => {
    if (!defaultPlace) return;
    setExpertNotifyKeywords(prev => (prev.openLocation === '' ? { ...prev, openLocation: defaultPlace } : prev));
  }, [defaultPlace]);
  // 采购方式自动带出：项目档案 procurementMethod（仅空值填入，可手改）
  useEffect(() => {
    const m = sel?.procurementMethod?.trim();
    if (!m) return;
    setExpertNotifyKeywords(prev => (prev.method === '' ? { ...prev, method: m } : prev));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel?.procurementMethod]);
  // 服务端已通知真值（2026-10-27）：正选全员 NOTIFIED 留痕（或已作答）→ 已通知徽章/下一步兜底放行；
  // 强制换发链接=显式重邀意图（reInviteArmed），换发后允许再发一次
  const mainInvitedRows = invitationData?.experts?.filter(e => e.expertRole === '正选') ?? [];
  const serverAllNotified = mainInvitedRows.length > 0 && mainInvitedRows.every(e => !!e.notified || e.invitationStatus !== 'pending');
  const [reInviteArmed, setReInviteArmed] = useState(false);
  // 固定语句拼装（composeExpertMessage 同款策略）：关键词外全部固定；专家姓名与确认链接逐人自动。
  // 分段同源（2026-10-29 关键词高亮）：同一段定义同时驱动纯文本（发送）与 JSX 预览
  // （关键词蓝色加粗，步骤3/6 预览同供应商邀请模板形态）——两形态永不漂移。
  const expertMessageSegments = (expertName: string, link: string | null): Array<{ t: string } | { kw: string }> => [
    { kw: expertName },
    { t: '专家您好！' },
    { kw: expertNotifyKeywords.company },
    { t: '现有采购项目定于' },
    { kw: openTimeFormatted },
    { t: '在' },
    { kw: expertNotifyKeywords.openLocation },
    { t: '开标评审，采购方式为' },
    { kw: expertNotifyKeywords.method },
    { t: '。' },
    ...(link !== null
      ? [{ t: '您被选为评审专家，请务必于收到通知后15分钟内点击链接确认是否参加：' } as const, { kw: link }, { t: '，超时则自动视为放弃。' } as const]
      : [{ t: '您被选为评审候补专家，请保持联络。' } as const]),
  ];
  const segmentsToText = (segs: Array<{ t: string } | { kw: string }>) => segs.map(s => ('t' in s ? s.t : s.kw)).join('');
  /** 预览渲染：关键词蓝色加粗（font-semibold + accent-strong，同供应商邀请模板） */
  const renderMessageSegments = (segs: Array<{ t: string } | { kw: string }>) =>
    segs.map((s, i) => ('t' in s ? <span key={i}>{s.t}</span> : <b key={i} className="font-semibold text-[var(--accent-strong)]">{s.kw}</b>));
  const composeExpertMessage = (expertName: string, link: string) => segmentsToText(expertMessageSegments(expertName, link));
  // 候补专用（2026-10-27 用户口径）：同款开头，结尾「您被选为评审候补专家，请保持联络。」——无确认链接无时限（候补不确认，递补转正后另走通知）
  const composeAltExpertMessage = (expertName: string) => segmentsToText(expertMessageSegments(expertName, null));
  // 关键词/开标时间/确认链接变化 → 重算正选逐人内容（合并写，保留补选/候补条目）；已发送冻结。
  // ★ 变更闸（2026-10-27 修死循环）：内容无变化时原样返回 prev——绝不无条件造新 Map，
  //   否则与步骤3拉链 effect 经 rsvpLinks/notifyVersion 身份变化互触形成 Maximum update depth。
  useEffect(() => {
    if (notifySentRef.current || (notifyResults?.length ?? 0) > 0) return;
    if (step4Experts.length === 0) return;
    setNotifyMessages(prev => {
      const m = new Map(prev);
      let changed = false;
      for (const e of step4Experts) {
        const next = composeExpertMessage(e.name || '未知', rsvpLinks[e.userId] || '');
        if (m.get(e.userId) !== next) { m.set(e.userId, next); changed = true; }
      }
      return changed ? m : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step4Experts, expertNotifyKeywords, openTimeFormatted, rsvpLinks]);

  // 保持 stateRef 同步最新渲染值（必须在所有 useState 之后，供 beforeunload 保存使用）
  stateRef.current = { pid, step, extractMode, quotas, selectedExperts, alternativeExperts, leadExpertId, preview, done, notifyResults, confirmedExpertIds, manualExperts, openTimeDate, openTimeTime, openTimeSource, expertNotifyKeywords, tn, alt, error, pd, step3Confirmed, candidateNotifiedIds, reHistory, altPreview, altSelected, altNotified, altExhausted, needDemandRep, demandRepCount, demandRepPersons, demandRepMode, demandRepCompany, demandRepDept, demandRepDeptSpecialty, totalSeats };

  /** 打开补选弹窗（2026-10-20 用户口径）：不直接抽取、不 AI 推荐——进手动配额。默认行按
   *  「确认无法参加」专家的公司分组：同公司缺席合并一行（席位=该公司缺席人数），不同公司
   *  各自单列；公司列=缺席专家所属公司（不再默认不限），专业=组内缺席专业并集；部门模式
   *  需求方代表缺席走 employer+department 限定行（与初次抽取同口径）。用户调整后点
   *  「开始抽取」（extractReDraft）。 */
  const openReModal = () => {
    if (!invitationData || !pid) return;
    // 未完结草稿恢复（2026-10-20 用户口径）：刚抽出结果但未确认就关窗——再点「补选」直接恢复
    // 到该结果（或配置中途态），不重进配置重建默认行；已确认且已通知的完结轮才开新一轮。
    if (reDraft && !(reDraft.confirmed && reDraft.notified)) { setReModalOpen(true); return; }
    const allMain = invitationData.experts.filter(e => e.expertRole === '正选');
    // F8-3（2026-12-03 统一口径）：缺口 = 总席位 − 非婉拒正选数（待回复也占席）。旧口径只减
    // confirmed——待回复者不占席时补选配额虚高，叠加历史双填造成超编（4/3 生产实录）。
    // 历史轮已补位的拒绝者留在列表（append 不清旧记录）——按缺口只取最近拒绝的缺口数人。
    const onRoster = invitationData.nonDeclinedMain ?? allMain.filter(e => e.invitationStatus !== 'declined').length;
    const shortfall = Math.max(0, totalSeats - onRoster);
    let declined = allMain
      .filter(e => e.invitationStatus === 'declined')
      .sort((a, b) => new Date(b.rsvpRespondedAt ?? 0).getTime() - new Date(a.rsvpRespondedAt ?? 0).getTime());
    if (declined.length > shortfall) declined = declined.slice(0, shortfall);
    if (declined.length <= 0) {
      toast.warning(shortfall <= 0 ? '席位已满，无需补选' : '暂无「已拒绝」的成员，无需补选'); return;
    }
    const roundNo = reHistory.length + 1;

    // 需求方代表缺席（部门模式）→ employer+department 限定行（指定代表模式缺席由用户
    // 在个人中心/后续流程自行补位，不自动建行）
    const declinedDemandRep = declined.filter(e => demandRepIdSet.has(e.userId));
    const declinedNormal = declined.filter(e => !demandRepIdSet.has(e.userId));
    const reEmployerQuotas: SpecialtyQuota[] = [];
    if (declinedDemandRep.length > 0 && demandRepMode === 'department' && demandRepDept) {
      const reCid = companyIdOfName(demandRepCompany);
      reEmployerQuotas.push({
        specialties: demandRepDeptSpecialty ? [demandRepDeptSpecialty] : [],
        count: declinedDemandRep.length,
        employer: demandRepCompany,
        department: demandRepDept,
        companyIds: reCid ? [reCid] : [],
      });
    }

    // 普通专家默认行（2026-10-20 用户口径）：按缺席专家的公司分组——同公司缺席合并为一行
    //（席位=该公司缺席人数，如 2 席），不同公司各自单列（1 行 1 席）；专业=组内缺席专业并集；
    // 公司列恒为缺席专家所属公司（不再默认「不限公司」），公司名对不上主数据时才退化为不限。
    const cidOfEmployer = (name: string): string => {
      const n = name.trim();
      if (!n) return '';
      return companies.find(c => c.name === n)?.id
        ?? companies.find(c => c.name.includes(n) || n.includes(c.name))?.id
        ?? '';
    };
    const groups = new Map<string, { cid: string; specialties: Set<string>; count: number }>();
    // 缺席专家的 major 可能是上一轮配额标签（顿号拼接串，如「工商管理、会计师」）——拆分并
    // 归一到库内专业（精确→包含），避免拼接串与真实专业并列出现在专业列（2026-10-20 实录）
    const matchSpec = mkMatchSpec(specs);
    for (const e of declinedNormal) {
      const comp = (e.employer ?? '').trim();
      const cid = cidOfEmployer(comp);
      const key = cid || comp || '未归属';
      if (!groups.has(key)) groups.set(key, { cid, specialties: new Set(), count: 0 });
      const g = groups.get(key)!;
      g.count += 1;
      const m = (e.major ?? '').trim();
      if (m) {
        for (const part of m.split(/[、,，]/).map(x => x.trim()).filter(Boolean)) {
          g.specialties.add(matchSpec(part) || part);
        }
      }
    }
    const reQuotas: SpecialtyQuota[] = [...groups.values()].map(g => ({
      specialties: [...g.specialties],
      count: g.count,
      ...(g.cid ? { companyIds: [g.cid] } : {}),
    }));
    // 兜底：全部缺席均为指定代表（无行可建）→ 一行专业不限供用户调整
    if (reQuotas.length === 0 && reEmployerQuotas.length === 0) reQuotas.push({ specialties: [], count: declined.length });

    setReDraft({ phase: 'configuring', preview: null, selected: [], alternatives: [], quotas: [...reQuotas, ...reEmployerQuotas], confirmed: false, notified: false, expertIds: [], roundNo });
    setReModalOpen(true);
  };

  /** 弹窗配置阶段 → 开始抽取：用户调整配额后触发 previewExtraction */
  const extractReDraft = async () => {
    if (!reDraft || !pid || !invitationData) return;
    // 专业可不选（同主流程口径）：空 specialties=不限专业桶，仅按行数>0 过滤
    const quotas = reDraft.quotas.filter(q => q.count > 0);
    if (quotas.length === 0) { toast.warning('请至少配置一行配额'); return; }
    // 检查池（行内多专业=并集池；不限专业行无行级口径，跳过——池不足由后端报错兜底）
    const shortages: string[] = [];
    for (const q of quotas) {
      const list = quotaSpecsOf(q);
      if (list.length === 0) continue;
      const pc = list.reduce((n, sp) => n + (pool.get(sp) ?? 0), 0);
      // major 可能为配额标签拼接串（如「工商管理、会计师」）——按拆分后任一部分命中计数
      const invited = invitationData.experts.filter(e => (e.major ?? '').split(/[、,，]/).map(x => x.trim()).filter(Boolean).some(x => list.includes(x))).length;
      if (pc - invited < q.count) shortages.push(`${quotaLabel(q)}（池内${pc}人，已邀请${invited}人，需补${q.count}人）`);
    }
    if (shortages.length > 0) { setReShortfallSpecs(quotas.map(quotaLabel)); toast.warning(shortages.join('；')); return; }
    setReShortfallSpecs([]);
    const totalNeeded = quotas.reduce((s, q) => s + q.count, 0);
    const excludedIds = Array.from(new Set(invitationData.experts.map(e => e.userId)));
    // employer/department/companyIds 随行透传（部门模式需求方代表限定 + 步骤1公司对应保留）
    const manualQuotas: { specialties: string[]; count: number; employer?: string; department?: string; companyIds?: string[] }[] = quotas.map(q => ({ specialties: quotaSpecsOf(q), count: q.count, employer: q.employer, department: q.department, companyIds: q.companyIds }));
    updateDraft({ phase: 'extracting' });
    try {
      const result = await previewExtraction({ projectId: pid, totalNeeded, alternatives: Math.min(manualQuotas.length, 9), extractMode: extractMode as ApiExtractMode, manualQuotas, excludedUserIds: excludedIds.length > 0 ? excludedIds : undefined });
      if (!result?.selected) throw new Error('返回数据异常');
      // 分离部门抽取的需求方代表（末尾 employer 行总人数），替换已缺席的原代表
      const repCount = quotas.filter(q => q.employer).reduce((s, q) => s + q.count, 0);
      if (repCount > 0) {
        const all = [...result.selected];
        const dps = all.splice(-repCount);
        updateDraft({ phase: 'review', preview: result, selected: [...all], alternatives: [...result.alternatives] });
        const declinedRepIds = new Set(invitationData.experts.filter(e => e.invitationStatus === 'declined' && demandRepIdSet.has(e.userId)).map(e => e.userId));
        setDemandRepPersons(prev => [...prev.filter(p => !declinedRepIds.has(p.userId)), ...dps.map(s => ({ userId: s.userId, name: s.name, specialty: s.specialty, title: s.title, employer: s.employer, reason: s.reason, evaluationLevel: s.evaluationLevel ?? undefined }))]);
      } else {
        updateDraft({ phase: 'review', preview: result, selected: [...result.selected], alternatives: [...result.alternatives] });
      }
      if (result.suggestedLeaderId) setLeadExpertId(result.suggestedLeaderId);
    } catch (e: any) {
      toast.error(userFacingMessage(e, '补选抽取失败'));
      updateDraft({ phase: 'configuring' });
    }
  };

  /** 弹窗内：确认补选专家 → append 入库 + 立即写入历史（避免关闭弹窗后专家"消失") */
  const confirmReDraft = async () => {
    if (!reDraft || !pid || reDraft.selected.length === 0) return;
    setConfirming(true); setError('');
    try {
      const exps = reDraft.selected.map(s => ({ userId: s.userId, expertName: s.name, major: s.specialty, isLead: false }));
      const result = await confirmExtraction({ projectId: pid, experts: exps, extractMode: extractMode === 'manual' ? undefined : extractMode, append: true, companyIds: extractionCompanyIds(reDraft?.quotas ?? []), totalSeats });
      const ids = result.expertIds || exps.map(e => e.userId);
      updateDraft({ confirmed: true, expertIds: ids });
      // 入库即入历史（roundNo 已存在则更新，避免重开时重复 push）
      const item: ReHistoryItem = {
        roundNo: reDraft.roundNo,
        preview: reDraft.preview,
        selected: [...reDraft.selected],
        alternatives: [...reDraft.alternatives],
        expertIds: ids,
        confirmed: true,
        notified: false,
      };
      setReHistory(prev => prev.some(h => h.roundNo === item.roundNo)
        ? prev.map(h => h.roundNo === item.roundNo ? { ...h, ...item } : h)
        : [...prev, item]);
      // 入库后立即预拉 RSVP 链接（await 等就绪，供通知预览和发送使用，避免预览时链接未生成）
      const linksRes = await prepRsvpLinks(pid).catch(() => ({ links: {} as Record<string, string> }));
      if (linksRes.links) setRsvpLinks(prev => ({ ...prev, ...linksRes.links }));
      toast.success(`第${reDraft.roundNo}次补选专家组已确认（${exps.length} 人），可一键通知`);
    } catch (e: any) { toast.error(userFacingMessage(e, '确认失败')); }
    setConfirming(false);
  };

  /** 弹窗内：一键通知（固定语句按关键词+逐人链接现场拼装，与步骤3同口径） */
  const sendReDraftNotify = async () => {
    if (!reDraft || !pid) return;
    // 前置硬校验（与 sendNotify 同口径）
    if (!openTimeDate || !openTimeTime) { toast.error('请先填写开标日期与时间'); return; }
    if (!expertNotifyKeywords.company.trim()) { toast.error('请填写归属公司'); return; }
    if (!expertNotifyKeywords.openLocation.trim()) { toast.error('请填写开标地点'); return; }
    if (!expertNotifyKeywords.method.trim()) { toast.error('请填写采购方式'); return; }
    updateDraft({ phase: 'sending' });
    setNotifying(true);
    try {
      const rsvpData = await prepRsvpLinks(pid);
      const links = rsvpData.links || {};
      if (!Object.keys(links).length) { toast.error('确认链接获取失败（未找到专家记录）'); return; }
      setRsvpLinks(prev => ({ ...prev, ...links }));
      const tasks = reDraft.selected.map(e => {
        const link = links[e.userId] || rsvpLinks[e.userId] || '';
        if (!link) return null;
        const channels = (notifyChannelsByExpert.get(e.userId) || ['sms']).filter(c => c !== 'phone');
        if (channels.length === 0) return null;
        return { eid: e.userId, msg: composeExpertMessage(e.name || '未知', link), channels };
      }).filter((x): x is { eid: string; msg: string; channels: string[] } => x !== null);
      if (tasks.length === 0) { toast.warning('补选专家确认链接或通知渠道未就绪'); return; }
      const reMsg = new Map(notifyMessages);
      for (const t of tasks) reMsg.set(t.eid, t.msg);
      updateMessages(reMsg);
      await Promise.allSettled(tasks.map(t => sendExtractionNotify({ projectId: pid, expertIds: [t.eid], channels: t.channels, message: t.msg })));
      updateDraft({ notified: true, phase: 'done' });
      setReHistory(prev => prev.map(h => h.roundNo === reDraft.roundNo ? { ...h, notified: true } : h));
      toast.success(`已一键通知 ${tasks.length} 名补选专家`);
    } catch (e: any) {
      toast.error(userFacingMessage(e, '一键通知失败'));
      updateDraft({ phase: 'review' });
    } finally {
      setNotifying(false);
    }
  };

  /** 弹窗内：完成/关闭 → 同步排除集合（去重）+ 关闭弹窗。历史已在 confirmReDraft 入库时写入，不会丢 */
  const closeReModal = () => {
    // 把当前 declined 专家加入排除集合（去重），避免下一轮重复抽到
    const declinedIds = (invitationData?.experts ?? []).filter(e => e.invitationStatus === 'declined').map(e => e.userId);
    if (declinedIds.length > 0) {
      setExcludedExpertIds(prev => Array.from(new Set([...prev, ...declinedIds])));
      const exclMap = new Map(excludedExpertMap);
      for (const e of (invitationData?.experts ?? [])) if (e.invitationStatus === 'declined') exclMap.set(e.userId, { name: e.expertName, specialty: e.major });
      setExcludedExpertMap(exclMap);
    }
    // 只关弹窗不清草稿（2026-10-20 用户口径）：未确认的抽取结果保留，重开补选时直接恢复
    setReModalOpen(false);
    setReShortfallSpecs([]);
  };

  /** 重开历史中某轮的弹窗（继续通知/查看）：仅未通知轮次需要继续 */
  const reopenReModal = (roundNo: number) => {
    const h = reHistory.find(x => x.roundNo === roundNo);
    if (!h) return;
    setReModalOpen(true);
    setReDraft({
      phase: 'review',
      preview: h.preview,
      selected: [...h.selected],
      alternatives: [...h.alternatives],
      quotas: [],
      confirmed: true,
      notified: h.notified,
      expertIds: [...h.expertIds],
      roundNo,
    });
  };

  /** 步骤6：候补按配置配额抽取（先配额再抽取，与补选同思路——2026-10-20 用户口径；默认=步骤1
   *  配额行×1 席，可调公司/专业/人数；同公司同专业不足按分层补位优先级放行），排除所有已邀请专家 */
  const extractAlternates = async () => {
    if (!pid || !invitationData) return;
    const quotaRows = (altQuotas ?? []).filter(q => q.count > 0);
    if (quotaRows.length === 0) { toast.warning('请至少配置一行候补配额'); return; }
    // 排除集：库内已占用 + 会话内待通知批次（未入库，库里查不到——不排除会在下一批重复抽到）
    const allInvited = new Set([...invitationData.experts.map(e => e.userId), ...altSelected.map(a => a.userId)]);
    setAltExhausted(false);
    setAltExtracting(true);
    try {
      const manualQuotas = quotaRows.map(q => ({ specialties: quotaSpecsOf(q), count: q.count, companyIds: q.companyIds }));
      const totalNeeded = quotaRows.reduce((s, q) => s + q.count, 0);
      const excludedIds = [...allInvited];
      const result = await previewExtraction({ projectId: pid, totalNeeded, extractMode: extractMode as ApiExtractMode, manualQuotas, excludedUserIds: excludedIds.length > 0 ? excludedIds : undefined });
      if (!result?.selected) throw new Error('返回数据异常');
      setAltPreview(result);
      // 累加不清场（2026-12-04 用户口径：继续抽取不得清除前一批结果）；轮次标签=已通知候补轮数与
      // 会话内已有标签取最大后 +1（来源列显示「第N次抽取」）
      const histAltRounds = reHistory.filter(h => h.isAlt).length;
      const nextRound = Math.max(histAltRounds, ...altSelected.map(a => (a as any).altRound ?? 0), 0) + 1;
      setAltSelected(prev => {
        const known = new Set(prev.map(a => a.userId));
        return [...prev, ...result.selected.filter(r => !known.has(r.userId)).map(r => ({ ...r, altRound: nextRound }) as typeof r)];
      });
      setAltQuotas(null); // 抽出结果即离开配置态（重新抽取/重试时再回配置）
      setAltModalOpen(false); // 结果回页面展示，关配置弹窗
      if (result.suggestedLeaderId) setLeadExpertId(result.suggestedLeaderId);
      // 候补通知：专属文案（不含 RSVP 链接，不要求确认，仅告知准备参加；含开标时间；
      // 2026-11-10 裁定：专家短信不透露项目名称）
      const altMsg = new Map(notifyMessages);
      for (const e of result.selected) {
        altMsg.set(e.userId, `${e.name}专家您好！\n您被选为候补评审专家，若参与评审专家因故无法参加，将按序递补您参加评标。${openTimeFormatted ? `\n开标时间：${openTimeFormatted}` : ''}\n请您提前做好准备并保持通讯畅通。感谢您的支持与配合。\n\n${new Date().toLocaleDateString('zh-CN', { year:'numeric', month:'long', day:'numeric' })}`);
      }
      updateMessages(altMsg);
      toast.success(`候补专家抽取完成，共 ${result.selected.length} 人`);
    } catch (e: any) {
      // 候补池枯竭：候补为可选席位（2026-10-20 用户裁定「允许没有候补专家」）——软空态而非报错；
      // 正选抽取（步骤1 开始抽取）不经过本函数，NO_ELIGIBLE_EXPERTS 在那里仍是硬错误
      if (e?.code === 'NO_ELIGIBLE_EXPERTS') { setAltExhausted(true); toast.info('专家库已无可抽候补专家，本次不设候补（不影响评标委员会组建）'); }
      else toast.error(userFacingMessage(e, '抽取失败'));
    }
    setAltExtracting(false);
  };

  const goToNotify = async () => {
    setStep(3);
    if (step4Experts.length > 0 && !notifyActiveExpert) {
      setNotifyActiveExpert(step4Experts[0].userId);
    }
    if (pid) {
      try {
        const data = await prepRsvpLinks(pid);
        setRsvpLinks(data.links || {});
      } catch {}
    }
  };

  // O4：仅确认专家组入库、暂不发通知——支持"先组队、延后通知"。
  // 落库后直接进完成态（step4 done），可从完成页"发送通知"按钮重新打开通知弹窗补发。
  const confirmOnly = async () => {
    if (!pid || selectedExperts.length === 0) return;
    setConfirming(true); setError('');
    try {
      const exps = [...selectedExperts, ...demandRepItems].map(s => ({
        userId: s.userId, expertName: s.name,
        major: s.specialty,
        isLead: false,
        // 代表标识（2026-11-13 修复：此前漏送致代表行入库 isPurchaserRepresentative 恒 false）
        isPurchaserRepresentative: demandRepIdSet.has(s.userId),
      }));
      const result = await confirmExtraction({ projectId: pid, experts: exps, extractMode: extractMode === 'manual' ? undefined : extractMode, companyIds: extractionCompanyIds(), totalSeats });
      const ids = result.expertIds || exps.map(e => e.userId);
      setConfirmedExpertIds(ids);
      originalConfirmedIdsRef.current = new Set(ids);
      const notifyList: ExtractionSelected[] = [...selectedExperts, ...demandRepItems];
      setNotifyExpertList(notifyList);
      setDone(true);
      setStep(3);
      toast.success(`专家组已确认（${exps.length} 人），未发通知，可稍后补发`);
    } catch (e: any) { toast.error(userFacingMessage(e, '确认失败')); }
    setConfirming(false);
  };

  const sendNotify = async () => {
    if (confirmedExpertIds.length === 0) return;
    // 前置硬校验（2026-10-27 与供应商邀请同口径：不做兜底，缺项直接报错）
    if (!openTimeDate || !openTimeTime) { toast.error('请先填写开标日期与时间'); return; }
    if (!expertNotifyKeywords.company.trim()) { toast.error('请填写归属公司'); return; }
    if (!expertNotifyKeywords.openLocation.trim()) { toast.error('请填写开标地点'); return; }
    if (!expertNotifyKeywords.method.trim()) { toast.error('请填写采购方式'); return; }
    const noLinkIds = confirmedExpertIds.filter(eid => !rsvpLinks[eid]);
    if (noLinkIds.length > 0) { toast.error(`确认链接未生成（${noLinkIds.length} 名专家）——请点击「刷新确认链接」后重试`); return; }
    setNotifying(true);
    try {
      // 内容按关键词+逐人链接现场拼装（固定语句）；渠道即所选（电话已下线，filter 防御旧态）
      const msgMap = new Map(notifyMessages);
      const tasks = confirmedExpertIds
        .map(eid => {
          const name = step4Experts.find(x => x.userId === eid)?.name || '未知';
          const msg = composeExpertMessage(name, rsvpLinks[eid]);
          msgMap.set(eid, msg);
          const channels = (notifyChannelsByExpert.get(eid) || ['sms']).filter(c => c !== 'phone');
          if (channels.length === 0) return null;
          return { eid, msg, channels };
        })
        .filter((x): x is { eid: string; msg: string; channels: string[] } => x !== null);
      updateMessages(msgMap);

      // 全员无渠道时实际 0 条发送：不置完成态，提示渠道未选
      if (tasks.length === 0) {
        toast.warning('未发送任何通知：请至少选择一个通知渠道（站内/短信）');
        return;
      }

      // 并行发送，逐条独立成败（部分失败不阻断其余），便于汇总与重试
      const settled = await Promise.allSettled(
        tasks.map(t => sendExtractionNotify({ projectId: pid, expertIds: [t.eid], channels: t.channels, message: t.msg })),
      );
      const allResults: any[] = [];
      let okCount = 0;
      let failCount = 0;
      settled.forEach((r, i) => {
        if (r.status === 'fulfilled') {
          okCount++;
          if (r.value.results) allResults.push(...r.value.results);
        } else {
          failCount++;
          allResults.push({ userId: tasks[i].eid, results: { error: (r.reason as any)?.message || '发送失败' } });
        }
      });

      setNotifyResults(allResults);
      setDone(true);
      setReInviteArmed(false);
      notifySentRef.current = true;
      setStep(4);
      if (failCount === 0) {
        toast.success(`通知已发送（${okCount} 名专家）`);
      } else {
        toast.warning(`通知部分成功：成功 ${okCount} 名，失败 ${failCount} 名（可稍后重试失败项）`);
      }
    } catch (e: any) { toast.error(userFacingMessage(e, '通知发送失败')); }
    finally { setNotifying(false); }
  };

  const toggleChannelForExpert = (expertId: string, ch: string) => {
    setNotifyChannelsByExpert(prev => {
      const current = prev.get(expertId) || ['sms'];
      const updated = current.includes(ch) ? current.filter(c => c !== ch) : [...current, ch];
      return new Map(prev).set(expertId, updated);
    });
  };
  const getChannelsForExpert = (expertId: string) => notifyChannelsByExpert.get(expertId) || ['sms'];

  // 抽取历史
  const openHistory = async (page = 1) => {
    setShowHistory(true); setHistoryLoading(true); setHistoryPage(page);
    try {
      const data = await getExtractionHistory({ page, pageSize: 15 });
      setHistoryData(data);
    } catch { setHistoryData(null); }
    setHistoryLoading(false);
  };

  // 抽取质量复盘（AI 总结，失败降级）
  const openRetrospect = async (projectId: string) => {
    setRetrospect({ loading: true, data: null });
    try {
      const data = await retrospectExtraction(projectId);
      setRetrospect({ loading: false, data });
    } catch (e: any) {
      toast.error(userFacingMessage(e, '复盘生成失败'));
      setRetrospect(null);
    }
  };

  const reset = () => { setStep(1); setDone(false); setPreview(null); setSelectedExperts([]); setAlternativeExperts([]); setNotifyResults(null); setConfirmedExpertIds([]); setStep3Confirmed(false); notifySentRef.current = false; originalConfirmedIdsRef.current = new Set(); quotaCacheRef.current.clear(); setReHistory([]); setAltPreview(null); setAltSelected([]); setAltNotified(false); setAltExhausted(false); invitationRestoredRef.current = false; modalLocalRestoredRef.current = false; localStorage.removeItem(`${storageKey}-${pid}`); localStorage.removeItem(LAST_PID_KEY); void deleteDraft(draftKeyFor(pid)).catch(() => {}); };

  // 通知弹窗
  return (
    <div className="flex flex-col gap-5 pb-8">
      {!hideHeader && (
      <div className="page-hero">
        <div className="page-hero__row">
          <div className="page-hero__left">
            <div className="page-hero__icon"><UsersRound size={17} /></div>
            <div><div className="page-hero__title">专家智能抽取</div><div className="page-hero__sub">按评标所需专业从专家库中抽取并组建评标委员会</div></div>
          </div>
          <div className="page-hero__right">
            <button onClick={() => openHistory()} className="neu-btn-soft gap-1.5">
              <Clock size={15} />抽取历史
            </button>
            <RulesPopover>
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--muted-foreground)] mb-3">专家抽取规则</h3>
              <ol className="space-y-2 text-xs text-[var(--muted-foreground)] leading-relaxed">
                <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--accent)]">1.</span>合规过滤：仅「可用」状态专家，工作单位与供应商无关联，未被重复分配至同一项目，自动回避利益相关方</li>
                <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--accent)]">2.</span>席位规则：可选择 3 / 5 / 7 人委员会；需求方代表可选 0-2 人（指定人员或按部门抽取）；其余席位按专业配额抽取，每专业候补 1 位</li>
                <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--accent)]">3.</span>多维评估：AI 综合专家履职评价等级（A/B/C/D）、出勤/质量/廉洁三方面评分、评分偏离度、历史经验与当前负荷</li>
                <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--accent)]">4.</span>配额冻结：开始抽取进入「抽取结果」后不可返回「抽取配置」，顶部步骤按钮同样锁定；如需调整个别人员，请在后续步骤使用补选或替换</li>
                <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--accent)]">5.</span>通知送达：确认后支持 OA站内信 / 短信 / 电话 多渠道通知被选专家</li>
              </ol>
            </RulesPopover>
          </div>
        </div>
      </div>
      )}

      {/* ══ 步骤轨道 ══ */}
      <StepTrack
        steps={[
          { num: 1, label: '抽取配置', desc: '委员会席位、需求方代表与专业配额' },
          { num: 2, label: '抽取结果', desc: '查看抽取结果与专家完整信息' },
          { num: 3, label: '确认通知', desc: '确定组长、发送通知给专家' },
          { num: 4, label: '专家确认与补选', desc: '查看专家回复，弹窗内补选并记录历史' },
          { num: 5, label: '专家组确认', desc: '完成组建，查看最终专家组成员' },
          { num: 6, label: '候补专家抽取与通知', desc: '按专业配额抽取候补，短信通知即可（候补无需确认回复）' },
        ]}
        current={step}
        onStepClick={(s) => setStep(s)}
        reachable={(s) => {
          // 进入步骤2（抽取结果既出）后配置冻结、禁回步骤1（2026-11-02 用户裁定；2026-10-27 首次设锁、
          // 2026-10-30 曾短暂解锁）——顶部步骤按钮与一切回退入口同口径；个别调整走后续步骤补选/替换，
          // 服务端 RE_EXTRACTION_LOCKED 硬闸（评标/归档/流标项目）不变。
          if (s === 1) return step === 1;
          if (s <= step) return true;
          if (s === 2 && !!preview) return true;
          if (s === 3 && confirmedExpertIds.length > 0) return true;
          if (s === 4 && notifySentRef.current) return true;
          if (s === 5 && notifySentRef.current) return true;
          if (s === 6 && notifySentRef.current) return true;
          return false;
        }}
      />

      {error && <div className="rounded-xl bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3 text-sm font-semibold text-[var(--danger)] shadow-[inset_0_1px_0_oklch(1_0_0/0.3)]">{error}</div>}

      {/* F5（2026-12-03）：名册已在向导外发生替换/递补时知情提示——当前名册以库内为准（步骤2 为抽取时名单） */}
      {(invitationData?.experts ?? []).some(e => (e.invitationTrail ?? []).some(t => t.action === 'SWAP_IN' || t.action === 'SWAP_OUT' || t.action === 'PROMOTED')) && (
        <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-4 py-3 text-sm font-semibold text-[var(--foreground)] shadow-[inset_0_1px_0_oklch(1_0_0/0.3)] flex items-center gap-2">
          <ArrowLeftRight size={15} className="text-[var(--accent)]" />
          本项目专家组在开标确认等入口发生过替换/递补，当前名册以最新为准（下方各表「现状」徽章标注变化）
        </div>
      )}

      {/* 步骤 1：抽取配置 */}
      {step === 1 && (
        <div className="space-y-4">
          <div className="neu-table-card p-5 space-y-4">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent)] text-xs font-extrabold text-white">1</span>
              <div><span className="text-sm font-bold text-[var(--foreground)]">抽取配置</span>{(pid || defaultProjectTitle) && <span className="ml-2 text-xs text-[var(--muted-foreground)]">委员会 {totalSeats} 席</span>}</div>
            </div>

            {/* 项目上下文：未选项目 → 来源选择；已选 → 项目摘要 */}
            {!pid && !defaultProjectTitle ? (
              <div className="space-y-4">
                {/* 来源切换 */}
                <div className="neu-tab-bar inline-flex p-1">
                  {(['existing', 'custom'] as const).map(src => (
                    <button key={src} type="button" onClick={() => { setProjectSource(src); setError(''); }}
                      className={`neu-tab px-4 py-1.5 text-xs font-bold ${projectSource === src ? 'is-active' : ''}`}>
                      {src === 'existing' ? '已有项目' : '自定义项目'}
                    </button>
                  ))}
                </div>

                {/* 已有项目 */}
                {projectSource === 'existing' && (
                  <div>
                    <label className="text-xs font-semibold text-[var(--muted-foreground)] block mb-1.5">采购项目 *</label>
                    {projects.length === 0 ? (
                      <div className="neu-input text-sm w-full flex items-center justify-center py-3 !text-[var(--muted-foreground)]">暂无采购项目，请先在采购管理工作台创建，或切换到「自定义项目」</div>
                    ) : (
                      <NeuSelect value={pid} onChange={e => setPid(e.target.value)} className="max-w-[600px]"><option value="">请选择需要组建评标委员会的项目</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}（{p.projectCode}）</option>)}</NeuSelect>
                    )}
                  </div>
                )}

                {/* 自定义项目：上传文件 + AI 分析 */}
                {projectSource === 'custom' && (
                  <div className="space-y-4">
                    <div>
                      <label className="text-xs font-semibold text-[var(--muted-foreground)] block mb-1.5">上传项目相关文件 *（招标公告/采购需求/项目背景等，支持 PDF/Word/图片，可多选）</label>
                      <input ref={fileInputRef} type="file" multiple accept=".pdf,.doc,.docx,image/*,.txt" className="hidden" onChange={e => handleUploadFiles(e.target.files)} />
                      <button type="button" onClick={() => fileInputRef.current?.click()} disabled={uploading}
                        className="neu-drop-zone w-full">
                        {uploading ? <Loader2 size={20} className="animate-spin" /> : <Upload size={20} />}
                        <span className="text-xs font-semibold">{uploading ? '上传中…' : '点击选择文件上传'}</span>
                        <span className="text-[10px] text-[var(--muted-foreground)]">PDF / Word / 图片 / TXT，可多选</span>
                      </button>
                      {upRows.length > 0 && (
                        <div className="mt-2 space-y-1.5">
                          {upRows.map((r, i) => (
                            <UploadProgressRow key={i} label={r.name} pct={r.pct} />
                          ))}
                        </div>
                      )}
                      {customFiles.length > 0 && (
                        <div className="mt-2 space-y-1.5">
                          {customFiles.map(f => (
                            <div key={f.id} className="neu-attachment-item flex items-center gap-2 px-3 py-2 text-xs">
                              <FileText size={13} className="shrink-0 text-[var(--accent)]" />
                              <span className="min-w-0 flex-1 truncate text-[var(--foreground)]">{f.name}</span>
                              <span className="shrink-0 text-[var(--muted-foreground)] tabular-nums">{(f.size / 1024).toFixed(0)} KB</span>
                              <button type="button" onClick={() => setCustomFiles(prev => prev.filter(x => x.id !== f.id))} className="neu-btn-xs is-danger shrink-0 !h-5 !w-5 !p-0 justify-center"><X size={11} /></button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <button type="button" onClick={handleAnalyze} disabled={analyzing || customFiles.length === 0}
                      className="neu-btn-soft is-info">
                      {analyzing ? <Loader2 size={13} className="animate-spin" /> : <Brain size={13} />}
                      {analyzing ? 'AI 正在读取文件并推断需求…' : analysis ? '重新分析' : 'AI 分析文件'}
                    </button>

                    {analysis && (
                      <div className="space-y-3 rounded-xl bg-[color-mix(in_oklch,var(--accent)_5%,transparent)] p-4 shadow-[inset_0_1px_0_oklch(1_0_0/0.4)]">
                        <div className="flex items-center gap-2 text-xs font-bold text-[var(--accent)]">
                          <Sparkles size={13} /> {analysis.engine === 'ai' ? '分析结果（请核对后可编辑）' : '默认配额（分析暂不可用，请手动调整）'}
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label className="text-[11px] font-semibold text-[var(--muted-foreground)] block mb-1">项目名称 *</label>
                            <input value={customName} onChange={e => setCustomName(e.target.value)} className="neu-input text-sm w-full" placeholder="项目名称" />
                          </div>
                          <div>
                            <label className="text-[11px] font-semibold text-[var(--muted-foreground)] block mb-1">采购方式</label>
                            <input value={customMethod} onChange={e => setCustomMethod(e.target.value)} className="neu-input text-sm w-full" placeholder="如：公开招标" />
                          </div>
                        </div>
                        {analysis.projectBackground && (
                          <div>
                            <span className="text-[11px] font-semibold text-[var(--muted-foreground)] block mb-1">项目背景</span>
                            <p className="rounded-lg bg-[color-mix(in_oklch,var(--surface)_70%,transparent)] px-3 py-2 text-xs leading-relaxed text-[var(--foreground)]">{analysis.projectBackground}</p>
                          </div>
                        )}
                        <div>
                          <span className="text-[11px] font-semibold text-[var(--muted-foreground)] block mb-1">推断所需专业（将预填到抽取配置）</span>
                          <div className="space-y-1">
                            {[...analysis.requiredSpecialties].sort((a,b)=>(quotaOrderMap.get(a.specialty)??999)-(quotaOrderMap.get(b.specialty)??999)).map((s, i) => (
                              <div key={i} className="flex items-center gap-2 rounded-lg bg-[color-mix(in_oklch,var(--surface)_70%,transparent)] px-3 py-1.5 text-xs">
                                <span className="font-bold text-[var(--foreground)]">{s.specialties?.length ? s.specialties.join('、') : (s.specialty || '专业不限')}</span>
                                <span className="rounded bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-1.5 py-0.5 font-bold text-[var(--accent)]">{s.count} 人</span>
                                {s.reason && <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]">{s.reason}</span>}
                              </div>
                            ))}
                          </div>
                          <p className="mt-1.5 text-[11px] text-[var(--muted-foreground)]">建议评标专家总数：<span className="font-bold text-[var(--foreground)]">{analysis.totalExperts} 人</span></p>
                        </div>
                        {analysis.analysis && (
                          <p className="rounded-lg bg-[color-mix(in_oklch,var(--surface)_70%,transparent)] px-3 py-2 text-[11px] leading-relaxed text-[var(--muted-foreground)]">推断依据：{analysis.analysis}</p>
                        )}
                        <button onClick={handleCreateCustomAndProceed} disabled={!analysis || creatingProject || !customName.trim()} className="neu-btn-soft is-info">
                          {creatingProject ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                          {creatingProject ? '创建项目并进入抽取…' : '创建项目并配置抽取'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* 项目摘要：名称 + 编号 + 采购方式 + 阶段 + 开标时间 + 回避提示 */
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-sm font-bold text-[var(--foreground)]">{defaultProjectTitle || sel?.name}</span>
                  {sel && <span className="rounded-lg bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-2 py-0.5 font-semibold text-[var(--accent-strong)]">{sel.projectCode}</span>}
                  {sel && <span className="rounded-lg bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-2 py-0.5 font-semibold text-[var(--accent-strong)]">{sel.procurementMethod}</span>}
                </div>
                {/* 项目详情行 */}
                {pd && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--muted-foreground)]">
                    <span>阶段：<strong className="text-[var(--foreground)]">{STAGE_LABEL[pd.stage] || pd.stage}</strong></span>
                    {pd.openTime && <span>开标时间：<strong className="text-[var(--foreground)] tabular-nums">{new Date(pd.openTime).toLocaleDateString('zh-CN')} {new Date(pd.openTime).toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit'})}</strong></span>}
                    {pd.budget != null && <span>预算：<strong className="text-[var(--foreground)] tabular-nums">{typeof pd.budget === 'number' ? `${(pd.budget / 10000).toFixed(0)} 万元` : String(pd.budget)}</strong></span>}
                    <span>供应商：<strong className="text-[var(--foreground)] tabular-nums">{pd.suppliers?.length ?? 0} 家</strong></span>
                    {pd.riskNote && <span className="text-[var(--warning)] max-w-[360px] truncate" title={pd.riskNote}>风险提示：{pd.riskNote}</span>}
                  </div>
                )}
                {(() => { const avoided = pd?.suppliers?.filter(s => s.submitStatus === '已提交' || s.confirmStatus === 'CONFIRMED' || s.confirmStatus === 'EXCEPTION') ?? []; return avoided.length > 0 ? <div className="rounded-lg bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-3 py-2 text-xs font-semibold text-[var(--warning)]">已投标参与的供应商将自动回避：{avoided.map(s => s.supplierName).join('、')}</div> : null; })()}
              </div>
            )}

            {/* 抽取配置区（项目确定后显示） */}
            {(pid || defaultProjectTitle) && (
            <>
            {/* 委员会席位构成（用户主动选择） */}
            <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_5%,transparent)] p-4 shadow-[inset_0_1px_0_oklch(1_0_0/0.4)]">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 text-xs font-bold text-[var(--accent)]">
                  <UsersRound size={13} /> 委员会席位构成
                </div>
                <div className="flex items-center gap-1.5">
                  {demandRepSeats > 0 && <span className="rounded bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-2 py-0.5 text-xs font-semibold text-[var(--accent)]">需求方代表 × {demandRepSeats}</span>}
                  <span className="rounded bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-xs font-semibold text-[var(--success)]">专业专家 × {expertSeats}</span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">总席位</span>
                {/* 席位档位（2026-11-20 用户裁定）：3/5/7 基础上增 9/11 两档 */}
                <div className="neu-segment" data-count="5" data-index={[3, 5, 7, 9, 11].indexOf(totalSeats)}>
                  <span className="neu-segment-thumb" aria-hidden="true" />
                  {([3, 5, 7, 9, 11] as const).map(n => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => { setTotalSeats(n); if (needDemandRep && demandRepCount >= n) { setDemandRepCount(Math.max(0, n - 1)); setDemandRepPersons(prev => prev.slice(0, Math.max(0, n - 1))); } }}
                      className="neu-segment-btn"
                      aria-pressed={totalSeats === n}
                    >
                      {n} 人
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 需求方代表 + 专业配额：左右布局（窄屏自动堆叠） */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[5fr_7fr] lg:items-start">
              {/* 左列：需求方代表 */}
              <div className="neu-table-card p-4">
            {/* 需求方代表（可选） */}
            <div className="space-y-3">
              <div className="flex items-center gap-2.5">
                <span className="neu-icon-well inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]">
                  <UserCircle size={16} strokeWidth={1.9} className="text-[var(--accent)]" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-bold leading-tight tracking-[-0.01em] text-[var(--foreground)]">需求方代表</div>
                  <div className="mt-0.5 text-[10px] leading-tight text-[var(--muted-foreground)]">{needDemandRep ? `可选 · 占用 ${demandRepCount} 席` : '未启用 · 不占用席位'}</div>
                </div>
                <div className="neu-segment shrink-0" data-count="2" data-index={needDemandRep ? 1 : 0}>
                  <span className="neu-segment-thumb" aria-hidden="true" />
                  <button type="button" onClick={() => toggleDemandRep(false)} className="neu-segment-btn" aria-pressed={!needDemandRep}>不需要</button>
                  <button type="button" onClick={() => toggleDemandRep(true)} className="neu-segment-btn" aria-pressed={needDemandRep}>需要</button>
                </div>
              </div>

              {needDemandRep && (
                <>
                  {/* 人数选择（0-2 人，不超过剩余席位） */}
                  <div className="flex items-center gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] px-2.5 py-1.5 shadow-[inset_0_1px_0_oklch(1_0_0/0.4)]">
                    <span className="text-xs font-semibold text-[var(--foreground)]">代表人数</span>
                    <div className="ml-auto neu-segment" data-count="2" data-index={demandRepCount - 1}>
                      <span className="neu-segment-thumb" aria-hidden="true" />
                      {[1, 2].filter(n => n <= totalSeats - 1).map(n => (
                        <button key={n} type="button" onClick={() => changeDemandRepCount(n)} className="neu-segment-btn" aria-pressed={demandRepCount === n}>{n} 人</button>
                      ))}
                    </div>
                  </div>
                  {/* 两种方式二选一 */}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => { setDemandRepMode('designated'); setDemandRepDept(''); setDemandRepDeptSpecialty(''); }}
                      className={`neu-tab flex-col gap-0.5 py-2.5 ${demandRepMode === 'designated' ? 'is-active' : ''}`}
                    >
                      <span className="text-xs font-bold">1. 指定代表</span>
                      <span className="text-[10px] text-[var(--muted-foreground)] leading-tight">搜索并直接指定具体人员</span>
                    </button>
                    <button
                      onClick={() => { setDemandRepMode('department'); setDemandRepPersons([]); setDemandRepSearch(''); }}
                      className={`neu-tab flex-col gap-0.5 py-2.5 ${demandRepMode === 'department' ? 'is-active' : ''}`}
                    >
                      <span className="text-xs font-bold">2. 选择部门</span>
                      <span className="text-[10px] text-[var(--muted-foreground)] leading-tight">按部门抽取，专业可不选</span>
                    </button>
                  </div>

                  {/* 指定代表：搜索选人（支持 1-2 人，受 demandRepCount 限制） */}
                  {demandRepMode === 'designated' && (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2">
                        <div className="relative flex-1">
                          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)] z-10" />
                          <input value={demandRepSearch} onChange={e => setDemandRepSearch(e.target.value)} placeholder="搜索代表姓名、专业或单位…" className="neu-input !pl-9 text-sm" />
                        </div>
                        <button onClick={() => setExtRepOpen(true)} disabled={demandRepPersons.length >= demandRepCount} title={demandRepPersons.length >= demandRepCount ? `代表人数已达上限（${demandRepCount} 名）` : '库外人员建临时账号，仅本项目评标期间可登录专家门户'} className="neu-btn-xs is-info shrink-0 gap-1"><Plus size={12} />手动录入</button>
                      </div>
                      {demandRepPersons.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {demandRepPersons.map(p => (
                            <span key={p.userId} className="inline-flex items-center gap-1.5 rounded-lg bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] px-2.5 py-1 text-xs font-semibold text-[var(--accent)]">
                              {p.name}{p.specialty && <span className="font-normal text-[var(--muted-foreground)]">{p.specialty}</span>}
                              {p.isTemp && <span className="rounded-[4px] bg-[color-mix(in_oklch,var(--warning)_16%,transparent)] px-1 py-0.5 text-[9px] font-bold text-[var(--warning)]">临时</span>}
                              <button onClick={() => setDemandRepPersons(prev => prev.filter(x => x.userId !== p.userId))} className="ml-0.5 opacity-70 hover:opacity-100"><X size={11} /></button>
                            </span>
                          ))}
                        </div>
                      )}
                      {demandRepSearch.trim() && demandRepPersons.length < demandRepCount && (
                        <div className="max-h-[200px] overflow-y-auto space-y-1 rounded-xl bg-[var(--surface)] p-2 shadow-[inset_0_1px_0_oklch(1_0_0/0.4)]">
                          {demandRepResults.length === 0 ? <p className="text-xs text-[var(--muted-foreground)] text-center py-3">未匹配到人员</p>
                          : demandRepResults.map(e => (
                            <div key={e.userId} className="flex items-center justify-between rounded-lg px-2.5 py-1.5">
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2"><span className="text-sm font-bold text-[var(--foreground)]">{e.name}</span>{e.specialty && <span className="text-xs text-[var(--muted-foreground)]">{e.specialty}</span>}</div>
                                <div className="text-[11px] text-[var(--muted-foreground)] truncate">{[e.department, e.employer].filter(Boolean).join(' · ')}</div>
                              </div>
                              <button onClick={() => { setDemandRepPersons(prev => prev.some(x => x.userId === e.userId) ? prev : [...prev, { userId: e.userId, name: e.name, specialty: e.specialty ?? '', employer: e.employer, companyId: e.companyId }]); setDemandRepSearch(''); }} className="neu-btn-xs is-info shrink-0 ml-2">选定</button>
                            </div>
                          ))}
                        </div>
                      )}
                      {demandRepPersons.length < demandRepCount && <p className="text-[10px] text-[var(--muted-foreground)]">还需选定 {demandRepCount - demandRepPersons.length} 名代表（共需 {demandRepCount} 名）</p>}
                    </div>
                  )}

                  {/* 选择部门：公司（默认本公司）→ 部门 →（可选）专业 */}
                  {demandRepMode === 'department' && (
                    <div className="space-y-2">
                      <div className="flex gap-2">
                        <QuotaMultiSelect
                          single
                          className="flex-1 min-w-0"
                          options={companies.map(c => ({ value: c.name, label: c.name }))}
                          selected={demandRepCompany ? [demandRepCompany] : []}
                          onChange={list => { setDemandRepCompany(list[0] ?? ''); setDemandRepDept(''); setDemandRepDeptSpecialty(''); }}
                          placeholder="选择公司"
                          title="抽取公司：默认本公司，可选其他公司（公司主数据，附搜索）"
                        />
                        <QuotaMultiSelect
                          single
                          className="flex-1 min-w-0"
                          disabled={!demandRepCompany}
                          options={(companyDepartments.get(demandRepCompany) || []).map(d => ({ value: d, label: d }))}
                          selected={demandRepDept ? [demandRepDept] : []}
                          onChange={list => { setDemandRepDept(list[0] ?? ''); setDemandRepDeptSpecialty(''); }}
                          placeholder="选择部门"
                          title="需求方代表所在部门（所选公司专家库内真部门；再点当前项=回全公司）"
                        />
                        <QuotaMultiSelect
                          single
                          className="flex-1 min-w-0"
                          disabled={!demandRepDept}
                          options={(companyDeptSpecs.get(`${demandRepCompany}||${demandRepDept}`) || []).map(s => ({ value: s, label: s }))}
                          selected={demandRepDeptSpecialty ? [demandRepDeptSpecialty] : []}
                          onChange={list => setDemandRepDeptSpecialty(list[0] ?? '')}
                          placeholder="专业不限"
                          title="在所选部门内按专业进一步筛选；再点当前项则恢复专业不限"
                        />
                      </div>
                      {demandRepCompany && (
                        <div className="flex items-start gap-1.5 rounded-[9px] bg-[color-mix(in_oklch,var(--muted-foreground)_5%,transparent)] px-2.5 py-1.5">
                          <Info size={11} strokeWidth={2} className="mt-px shrink-0 text-[var(--muted-foreground)]" />
                          <p className="text-[10px] leading-4 text-[var(--muted-foreground)]">本次抽取仅限「{demandRepCompany}」的专家；需求方代表{demandRepDept ? `将从「${demandRepDept}」` : '将从全公司'}{demandRepDeptSpecialty ? `·「${demandRepDeptSpecialty}」` : ''}中抽取 1 名。</p>
                        </div>
                      )}
                      {demandRepCompany && (companyDepartments.get(demandRepCompany) || []).length === 0 && (
                        <div className="flex items-start gap-1.5 rounded-[9px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-2.5 py-1.5">
                          <AlertTriangle size={11} strokeWidth={2} className="mt-px shrink-0 text-[var(--warning)]" />
                          <p className="text-[10px] leading-4 text-[color-mix(in_oklch,var(--warning)_85%,black)]">「{demandRepCompany}」专家库内暂无专家，部门下拉为空；如需按部门抽取，请联系管理员在专家库为该公司录入专家。</p>
                        </div>
                      )}
                      {!demandRepCompany && (
                        <div className="flex items-start gap-1.5 rounded-[9px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-2.5 py-1.5">
                          <AlertTriangle size={11} strokeWidth={2} className="mt-px shrink-0 text-[var(--warning)]" />
                          <p className="text-[10px] leading-4 text-[color-mix(in_oklch,var(--warning)_85%,black)]">请先选择公司（默认为当前用户所属公司）。</p>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
              </div>
              </div>

              {/* 右列：专业配额（2026-09-24 全面优化：头部席位芯片 + 信息条 + 公司色标瓷片行） */}
              <div className="neu-table-card p-4">
                <div>
                  {/* 头部：标题 + 席位芯片 + 操作按钮 */}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="neu-icon-well inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]">
                      <UsersRound size={16} strokeWidth={1.9} className="text-[var(--accent)]" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-[13px] font-bold leading-tight tracking-[-0.01em] text-[var(--foreground)]">抽取专家 · 专业配额</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-1.5 py-0.5 text-[10px] font-bold tabular-nums text-[color-mix(in_oklch,var(--accent)_85%,black)]">可分配 {expertSeats} 席</span>
                        <span className={`rounded-[6px] px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${seatsBalanced ? 'bg-[color-mix(in_oklch,var(--success)_10%,transparent)] text-[color-mix(in_oklch,var(--success)_80%,black)]' : 'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] text-[color-mix(in_oklch,var(--warning)_80%,black)]'}`}>已配 {quotaSum}/{expertSeats}{seatsBalanced ? ' ✓' : ''}</span>
                      </div>
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      <button onClick={aiQuota} disabled={quotaAnalyzing || !pid} className="neu-btn-xs is-info" title="读取项目需求/立项/采购文件生成专业配额">
                        {quotaAnalyzing ? <><RefreshCw size={12} className="animate-spin inline mr-0.5" />分析中…</> : <><Sparkles size={12} className="inline mr-0.5" />AI 配额</>}
                      </button>
                      <button onClick={addQ} className="neu-btn-xs"><Plus size={12} />添加专业</button>
                    </div>
                  </div>

                  {/* 信息条：一行说清两个下拉的语义 */}
                  <div className="mt-2.5 flex items-start gap-1.5 rounded-[9px] bg-[color-mix(in_oklch,var(--muted-foreground)_5%,transparent)] px-2.5 py-1.5">
                    <Info size={11} strokeWidth={2} className="mt-px shrink-0 text-[var(--muted-foreground)]" />
                    <p className="text-[10px] leading-4 text-[var(--muted-foreground)]">公司/专业均支持多选：候选池=所选相近专业并集 ∩ 所选公司并集；清空专业＝「专业不限」、清空公司＝不限公司。</p>
                  </div>

                  {/* 配额行：公司色标 + 公司（短名）/ 专业 + 席位步进 + 删除 */}
                  <div className="mt-3 space-y-1.5">
                    {quotas
                      .map((q, idx) => ({ q, idx }))
                      .sort((a, b) => {
                        // 行内专业池人数取最大值（多选并桶），未选专业排末尾
                        const ca = Math.max(-1, ...quotaSpecsOf(a.q).map(sp => pool.get(sp) ?? 0));
                        const cb = Math.max(-1, ...quotaSpecsOf(b.q).map(sp => pool.get(sp) ?? 0));
                        return cb - ca; // 库内人数降序，未选专业排末尾
                      })
                      .map(({ q, idx }) => {
                        const qcIds = q.companyIds ?? []; // 空=不限公司=全库（2026-10-29 裁定），不回填本公司
                        const qc = companies.find(c => c.id === qcIds[0]);
                        const qcNames = qcIds.map(id => companies.find(c => c.id === id)?.name).filter(Boolean).join('、');
                        return (
                          <div key={idx} className="group flex flex-wrap items-center gap-2 rounded-[11px] bg-[color-mix(in_oklch,var(--muted-foreground)_4%,transparent)] px-2 py-1.5 shadow-[inset_0_1px_0_oklch(1_0_0/0.5)] transition-colors hover:bg-[color-mix(in_oklch,var(--muted-foreground)_7%,transparent)]">
                            <span className="h-8 w-1 shrink-0 self-center rounded-full" style={{ backgroundColor: companyColor(qc?.name ?? '') }} title={qcNames} />
                            <QuotaMultiSelect
                              className="min-w-[210px] flex-[1.4] shrink-0"
                              options={companies.map(c => ({ value: c.id, label: c.id === myCompanyId ? `${c.name}（本公司）` : c.name }))}
                              selected={qcIds}
                              onChange={list => upQ(idx, 'companyIds', list)}
                              placeholder="不限公司"
                              title={`公司（可多选）：本配额从所选公司并集的专家库抽取（${qcNames || '不限'}）`}
                            />
                            <QuotaMultiSelect
                              className="min-w-[150px] flex-1"
                              options={rowSpecOptions(qcIds).map(s => { const n = rowSpecCount(qcIds, s); return { value: s, label: s, hint: n > 0 ? `${n}人·库内` : undefined }; })}
                              selected={quotaSpecsOf(q)}
                              onChange={list => upQ(idx, 'specialties', list)}
                              placeholder="专业不限"
                              title="专业可多选：候选专家来自所选专业的合并范围，清空则不限专业"
                            />
                            <div className="ml-auto flex shrink-0 items-center gap-1">
                              <button onClick={() => adjustQuota(idx, -1)} className="neu-btn-xs" aria-label="减 1 席">−</button>
                              <span className="min-w-[40px] rounded-[7px] bg-[color-mix(in_oklch,var(--background)_75%,transparent)] px-1 py-1 text-center text-[13px] font-extrabold leading-none tabular-nums text-[var(--foreground)]">{q.count}<span className="ml-0.5 text-[9px] font-semibold text-[var(--muted-foreground)]">席</span></span>
                              <button onClick={() => adjustQuota(idx, 1)} className="neu-btn-xs" aria-label="加 1 席">+</button>
                              <button onClick={() => rmQ(idx)} disabled={quotas.length <= 1} className="neu-btn-xs is-danger ml-1 opacity-60 transition-opacity group-hover:opacity-100" aria-label="删除该配额" title="删除该配额">×</button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                  {!seatsBalanced && (
                    <div className="mt-2 rounded-lg bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-3 py-2 text-[11px] font-semibold text-[var(--warning)]">
                      专业配额合计须等于可分配席位 {expertSeats} 席（当前 {quotaSum} 席）
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* 抽取方式：标签与按钮同处一个右对齐组件 */}
            <div className="flex justify-end">
              <div className="inline-flex items-center gap-2.5 rounded-xl bg-[color-mix(in_oklch,var(--surface)_70%,transparent)] py-1.5 pl-3.5 pr-1.5 shadow-[inset_0_1px_0_oklch(1_0_0/0.6),1.5px_1.5px_3px_oklch(0.55_0.03_258/0.08),-1px_-1px_2.5px_oklch(1_0_0/0.8)]">
                <span className="text-xs font-semibold text-[var(--muted-foreground)] whitespace-nowrap">抽取方式</span>
                <div className="neu-tab-bar">
                {(['random', 'merit_best'] as ExtractMode[]).map(m => (
                  <button
                    key={m}
                    onClick={() => {
                      if (m !== extractMode) {
                        setExtractMode(m);
                        if (quotas.some(quotaFilled)) toast.info(`已切换至「${MODE_LABELS[m]}」模式，专业配额已保留`);
                      }
                    }}
                    title={MODE_DESCS[m]}
                    className={`neu-tab px-3.5 py-1.5 text-xs font-bold ${extractMode === m ? 'is-active' : ''}`}
                  >
                    {MODE_LABELS[m]}
                  </button>
                ))}
              </div>
              </div>
            </div>

            {/* 开始抽取 */}
            <div className="flex items-center justify-end gap-3">
              {!canExtract && pid && (
                <span className="text-[11px] text-[var(--muted-foreground)]">
                  {!seatsBalanced ? '请先配平专业配额' : needDemandRep && !demandRepMode ? '请选择需求方代表方式' : needDemandRep && demandRepMode === 'designated' && demandRepPersons.length !== demandRepCount ? `请指定 ${demandRepCount} 名需求方代表（已选 ${demandRepPersons.length} 名）` : needDemandRep && demandRepMode === 'department' && !demandRepDept ? '请选择需求方代表部门' : ''}
                </span>
              )}
              <button onClick={run} disabled={loading || !canExtract} className="neu-btn-soft !w-auto justify-center px-6"><Sparkles size={15} />{loading ? '抽取中…' : '开始抽取'}</button>
            </div>
            </>
            )}
          </div>
          {preview && (
            <div className="flex justify-end pr-4">
              <button onClick={() => setStep(2)} className="neu-btn-soft is-info">
                下一步：抽取结果<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── 步骤 2：抽取结果 ── */}
      {step === 2 && (
        <div className="space-y-4">
          {loading && <div className="neu-table-card py-14 text-center"><div className="inline-flex items-center gap-2 text-sm font-bold text-[var(--accent)]"><RefreshCw size={14} className="animate-spin" />AI 正在分析项目需求并抽取专家组…</div></div>}

          {preview && !loading && (
              <div className="space-y-4">
                {/* 抽取配置板块（2026-11-04 合并；骨架对齐供应商选取「智能分析摘要」卡）：
                    标题+引擎徽标在顶部 → 配置 chips（人数→公司→专业→方式）→ 组队分析正文 → 配额明细。
                    配额与方式正交（manualQuotas 恒随请求发送，方式只决定池内选人规则），
                    公司=各配额行白名单并集（空=不限公司全库） */}
                <div className="neu-table-card p-4">
                  <div className="flex items-center gap-2 mb-3">
                    {preview.engine === 'deepseek' ? <Sparkles size={15} className="text-[var(--accent)]" /> : <ShieldCheck size={15} className="text-[var(--warning)]" />}
                    <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">{preview.engine === 'deepseek' ? 'AI 评标委员会分析' : '规则引擎组建'}</h2>
                    <span className={`ml-auto inline-flex items-center rounded-[6px] px-1.5 py-0.5 text-[10px] font-bold shadow-[inset_0_0.5px_0_oklch(1_0_0/0.5)] ${preview.engine === 'deepseek' ? 'bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[var(--accent)]' : 'bg-[color-mix(in_oklch,var(--warning)_14%,transparent)] text-[var(--warning)]'}`}>{preview.engine === 'deepseek' ? 'AI 抽取' : '规则'}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 mb-3">
                    <span className="mr-1 text-[10px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">抽取配置</span>
                    <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[var(--accent-strong)]"
                      style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)' }}>人数·{quotaSum} 人</span>
                    {demandRepItems.length > demandRepTempIds.size && (
                      <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[var(--muted-foreground)]"
                        style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>另需求方代表·{demandRepItems.length - demandRepTempIds.size} 人</span>
                    )}
                    {demandRepPersons.filter(p => p.isTemp).map(p => (
                      <span key={p.userId} title="手动录入的库外人员：临时账号，仅本项目评标期间可登录专家门户，项目结束后自动失效"
                        className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--warning)]"
                        style={{ background: 'color-mix(in oklch, var(--warning) 12%, transparent)' }}>手动录入·{p.name}·临时</span>
                    ))}
                    {extractConfigSummary.companyChips.map((c, i) => (
                      <span key={`company-${i}`} className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--muted-foreground)]"
                        style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>公司·{c}</span>
                    ))}
                    {extractConfigSummary.specialtyChips.map((s, i) => (
                      <span key={`spec-${i}`} className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--muted-foreground)]"
                        style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>专业·{s}</span>
                    ))}
                    <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--muted-foreground)]"
                      style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>方式·{MODE_LABELS[extractMode as ExtractMode] ?? extractMode}</span>
                  </div>
                  <p className="text-sm text-[var(--muted-foreground)] leading-relaxed">{preview.analysis}</p>
                  {preview.requiredSpecialties.length > 0 && <div className="flex flex-wrap items-center gap-2 mt-3">{[...preview.requiredSpecialties].sort((a,b)=>(quotaOrderMap.get(a.specialty)??999)-(quotaOrderMap.get(b.specialty)??999)).map((q, i) => <span key={`${q.specialty}-${i}`} className="neu-tab-count">{q.specialties?.length ? q.specialties.join('、') : (q.specialty || '专业不限')} × {q.count}</span>)}</div>}
                  <QuotaFiltersAppliedHint filters={preview.quotaFiltersApplied} />
                </div>

                {preview.shortages.length > 0 && <div className="rounded-xl bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-4 py-3 text-sm text-[var(--warning)]"><AlertTriangle size={16} className="inline mr-2" />专业候选人不足{preview.shortages.map(s => `：${s.specialty} 需${s.needed}人/仅${s.available}人`).join('')}</div>}

                {/* 分层补位透明化（2026-11-13）：凑人优先裁定不变——本专业可用不足时按分层从其他专业
                    补入，此处显式列出补入人员，避免「其他专业专家混入」无解释 */}
                {(preview.backfills?.length ?? 0) > 0 && (
                  <div className="rounded-xl bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-4 py-3 text-sm text-[var(--warning)]">
                    <AlertTriangle size={16} className="inline mr-2" />
                    以下 {preview.backfills!.length} 人为分层补位（配额专业可用候选不足，按同公司优先从其他专业补入）：{preview.backfills!.map(b => `${b.name}（配额 ${b.quota}·实际 ${b.actualSpecialty}）`).join('、')}。如需严格限定专业，请返回调整配额或公司后重新抽取。
                  </div>
                )}

                {/* 抽取结果全信息表（2026-09-24 改版：表格式全量信息；配置已冻结不可回步骤1重抽（2026-11-02），个别调整走后续步骤补选，表内不提供单项添加/替换/移除） */}
                <div className="neu-table-card p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">抽取结果 · 专家组 {selectedExperts.length + demandRepItems.length} 人（正选 {selectedExperts.filter(s => !demandRepIdSet.has(s.userId)).length} · 需求方代表 {demandRepItems.length}）
                      {/* F2（2026-12-03 用户裁定）：本表=抽取时名单（历史事实），替换/递补不改写——现状变化只在「身份」列附加徽章 */}
                      <span className="ml-1.5 rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-1.5 py-0.5 text-[9px] font-bold text-[var(--accent)]">抽取时名单</span>
                    </span>
                    <span className="text-[10px] text-[var(--muted-foreground)]">候选池 {preview.eligiblePool} 人 · {preview.engine === 'deepseek' ? 'AI 抽取' : '规则引擎'} · {new Date(preview.generatedAt).toLocaleString('zh-CN', { hour12: false })}</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="neu-table w-full min-w-[1140px]">
                      <thead>
                        <tr>
                          <th className="w-[44px]">#</th>
                          <th>姓名</th>
                          <th>身份</th>
                          <th>工作单位</th>
                          <th>部门</th>
                          <th>职称</th>
                          <th>专业</th>
                          <th>联系方式</th>
                          <th className="text-center">库内等级</th>
                          <th className="text-center">履职等级</th>
                          <th className="text-center">当前负荷</th>
                          <th className="text-center">历史参评</th>
                          <th className="text-center">评分偏离</th>
                          <th className="text-center">匹配度</th>
                          <th>选用理由</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          const poolMap = new Map(preview.candidatePool.map(c => [c.userId, c]));
                          const levelBadge = (lv?: string | null) => !lv ? <span className="text-xs text-[var(--muted-foreground)]">—</span> : (
                            <span className="inline-flex h-6 w-6 items-center justify-center rounded text-[10px] font-extrabold text-white" style={{ backgroundColor: ({ A: '#059669', B: '#0a5eb8', C: '#d97706', D: '#ca8a04', E: '#dc2626' } as Record<string, string>)[lv] ?? 'var(--muted-foreground)' }}>{lv}</span>
                          );
                          const loadClass = (t?: string) => t === '过载' ? 'text-[var(--danger)]' : t === '繁忙' ? 'text-[var(--warning)]' : t === '正常' ? 'text-[var(--success)]' : 'text-[var(--muted-foreground)]';
                          const rows = [
                            ...demandRepItems.map(item => ({ s: item, isRep: true })),
                            ...sortedSelectedExperts.filter(x => !demandRepIdSet.has(x.userId)).map(x => ({ s: x, isRep: false })),
                          ];
                          let seq = 0;
                          return rows.map(({ s, isRep }) => {
                            const c = poolMap.get(s.userId);
                            seq += 1;
                            const reason = s.reason || c?.reason || '';
                            const ph = s.phone ?? c?.phone ?? null; // 手机号兜底链收敛为一处（避免 ?? / || 混用致空串假真）
                            return (
                              <tr key={`${s.userId}-${seq}`} className="row-clickable" onClick={() => router.push(`/expert/${s.userId}`)}>
                                <td className="font-mono text-xs font-bold tabular-nums text-[var(--muted-foreground)]">{String(seq).padStart(2, '0')}</td>
                                <td className="whitespace-nowrap text-sm font-bold text-[var(--foreground)]">{s.name}</td>
                                <td className="whitespace-nowrap">{(() => {
                                  // F2 现状徽章：抽取后被替换换出/婉拒的，在冻结名单上附加现状标注
                                  const badge = rosterNowBadge(s.userId, isRep ? '正选' : '正选');
                                  return (<>
                                    {isRep ? (demandRepTempIds.has(s.userId) ? <StatusBadge tone="orange">需求方代表·临时</StatusBadge> : <StatusBadge tone="orange">需求方代表</StatusBadge>) : <StatusBadge tone="green">正选</StatusBadge>}
                                    {badge && <StatusBadge tone={badge.tone} className="ml-1 !px-2 !py-0.5 !text-[10px]">{badge.label}</StatusBadge>}
                                  </>);
                                })()}</td>
                                <td className="max-w-[180px] truncate text-sm text-[var(--muted-foreground)]" title={s.employer ?? c?.employer ?? ''}>{s.employer ?? c?.employer ?? '—'}</td>
                                <td className="max-w-[120px] truncate text-sm text-[var(--muted-foreground)]" title={c?.department ?? ''}>{c?.department ?? '—'}</td>
                                <td className="whitespace-nowrap text-sm text-[var(--muted-foreground)]">{s.title ?? c?.title ?? '—'}</td>
                                <td className="whitespace-nowrap"><StatusBadge tone="blue">{fmtExpertSpecialty(s.userId, s.specialty)}</StatusBadge></td>
                                <td className="whitespace-nowrap font-mono text-xs text-[var(--muted-foreground)]"><span className="inline-flex items-center gap-1">{ph || '—'}{ph ? <CopyIconButton value={ph} label="手机号" /> : null}</span></td>
                                <td className="text-center">{levelBadge(c?.expertLevel ?? null)}</td>
                                <td className="text-center">{levelBadge(s.evaluationLevel ?? c?.evaluationLevel ?? null)}</td>
                                <td className={`text-center text-xs font-semibold ${loadClass(c?.currentLoadStatus)}`}>{c?.currentLoadStatus ?? '—'}</td>
                                <td className="text-center text-sm font-semibold tabular-nums text-[var(--foreground)]">{c?.pastProjects ?? '—'}</td>
                                <td className="text-center text-sm tabular-nums text-[var(--muted-foreground)]">{c?.scoreDeviation != null ? c.scoreDeviation : '—'}</td>
                                <td className="text-center">
                                  <span className="inline-flex items-baseline gap-0.5 text-sm font-bold tabular-nums text-[var(--accent)]">{s.matchScore ?? c?.matchScore ?? '—'}<span className="text-[10px] font-semibold text-[var(--muted-foreground)]">分</span></span>
                                </td>
                                <td className="whitespace-nowrap">
                                  {reason ? (
                                    <button
                                      type="button"
                                      className="neu-btn-xs"
                                      title="查看完整选用理由"
                                      onClick={(e) => { e.stopPropagation(); setReasonView({ name: s.name, reason }); }}
                                    >
                                      查看
                                    </button>
                                  ) : (
                                    <span className="text-xs text-[var(--muted-foreground)]">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          });
                        })()}
                      </tbody>
                    </table>
                  </div>
                </div>




              </div>
            )}



            <div className="flex items-center justify-between pt-4 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
              <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
                <ShieldCheck size={13} className="text-[var(--success)]" />抽取已完成；开始抽取后不可返回「抽取配置」重新抽取，如需调整个别人员请在后续步骤使用补选/替换
              </span>
              <div className="flex items-center gap-3">
                {step3Confirmed || confirmedExpertIds.length > 0 ? (
                  <span className="inline-flex items-center gap-1.5 rounded-xl bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-4 py-2 text-sm font-bold text-[var(--success)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">
                    <Check size={15} strokeWidth={2.5} />已组建
                  </span>
                ) : (
                  <button onClick={confirm} disabled={confirming || selectedExperts.length === 0} className="neu-btn-soft is-success">
                    <Check size={16} />{confirming ? '组建中…' : `组建专家组（${selectedExperts.length + demandRepItems.length} 人）`}
                  </button>
                )}
                <button onClick={goToNotify} disabled={!step3Confirmed && confirmedExpertIds.length === 0} className="neu-btn-soft is-info">
                  下一步：通知专家<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                </button>
              </div>
            </div>
        </div>
      )}

      {/* 步骤 3：发送通知 */}
      {step === 3 && (
        <div className="space-y-4">

          {/* 通知表单（发送通知后可回看编辑） */}

            <div className="neu-table-card p-5 space-y-4">
              <div className="flex items-center gap-2">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent)] text-xs font-extrabold text-white">3</span>
                <span className="text-sm font-bold text-[var(--foreground)]">发送通知 · {confirmedExpertIds.length} 名专家</span>
              </div>



              {/* 通知关键词（2026-10-27 终版·四项 2×2 排布；2026-10-29 抽 NotifyKeywordsEditor 共享组件）：
                  开标时间/归属公司/开标地点/采购方式——自动带出可改，格式化结果见预览 */}
              <NotifyKeywordsEditor
                openTimeDate={openTimeDate} openTimeTime={openTimeTime}
                onOpenTimeChange={(d, t) => { setOpenTimeDate(d); setOpenTimeTime(t); }}
                keywords={expertNotifyKeywords}
                onKeywordsChange={setExpertNotifyKeywords}
                placeOptions={openPlaceOptions}
              />

              {/* 通知渠道（统一，适用于全部专家）—— 标签 + 分组按钮同一行 */}
              <div className="flex items-center gap-3 flex-wrap rounded-xl p-3" style={{ background: 'color-mix(in oklch, var(--accent) 5%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6)' }}>
                <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--foreground)] flex-shrink-0">
                  <Send size={12} className="text-[var(--accent)]" />
                  通知渠道
                </span>
                <div className="flex gap-1.5 items-center flex-wrap">
                  {/* 站内 + 短信：内容一致，归为一组（电话渠道 2026-10-27 已下线） */}
                  <div className="flex gap-1 rounded-[8px] p-0.5" style={{ background: 'oklch(1 0 0 / 0.45)' }}>
                    {[
                      { key: 'sms', icon: MessageSquare, label: '短信通知' },
                    ].map(ch => {
                      const active = getChannelsForExpert(notifyActiveExpert || step4Experts[0]?.userId || '').includes(ch.key);
                      return (
                        <button key={ch.key} onClick={() => toggleExpertChannel(ch.key)}
                          className={`neu-tab flex-row items-center gap-1.5 py-1.5 px-3 ${active ? 'is-active' : ''}`}>
                          <ch.icon size={13} />
                          <span className="text-[11px] font-semibold">{ch.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* 正选通知内容 */}
              <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[var(--accent)]">正选专家组通知 · {step4Experts.length} 人</span>
                  <button
                    onClick={async () => {
                      if (!pid) { toast.error('缺少项目 ID'); return; }
                      try {
                        // force=true 强制换发（2026-10-27：刷新须有实质作用）——未回复行换新 token 重置 15 分钟有效期
                        const data = await prepRsvpLinks(pid, true);
                        const links = data.links || {};
                        if (!Object.keys(links).length) { toast.error('未找到专家记录，请先确认专家组组建'); return; }
                        setRsvpLinks(links);
                        setReInviteArmed(true); // 换发即重邀：允许再发一轮通知
                        toast.success('确认链接已重新生成（未回复专家换新链接，已回复者保持原链接）');
                      } catch (e: any) { toast.error(userFacingMessage(e, '确认链接获取失败')); }
                    }}
                    className="neu-btn-xs is-info"
                  >
                    <RefreshCw size={11} />刷新确认链接
                  </button>
                </div>
                {/* 固定语句模板（蓝色加粗=关键词名称；专家姓名/确认链接逐人自动，具体取值见下方逐人预览） */}
                <p className="rounded-lg px-3 py-2.5 text-xs leading-relaxed break-all" style={{ background: 'oklch(0.972 0.012 258 / 0.55)' }}>
                  <b className="font-semibold text-[var(--accent-strong)]">专家姓名</b>
                  {'专家您好！'}
                  <b className="font-semibold text-[var(--accent-strong)]">归属公司</b>
                  {'现有采购项目定于'}
                  <b className="font-semibold text-[var(--accent-strong)]">开标时间</b>
                  {'在'}
                  <b className="font-semibold text-[var(--accent-strong)]">开标地点</b>
                  {'开标评审，采购方式为'}
                  <b className="font-semibold text-[var(--accent-strong)]">采购方式</b>
                  {'。您被选为评审专家，请务必于收到通知后15分钟内点击链接确认是否参加：'}
                  <b className="font-semibold text-[var(--accent-strong)]">确认链接</b>
                  {'，超时则自动视为放弃。'}
                </p>
                {(() => {
                  const activeId = notifyActiveExpert && step4Experts.some(x => x.userId === notifyActiveExpert) ? notifyActiveExpert : step4Experts[0]?.userId || '';
                  const active = step4Experts.find(x => x.userId === activeId);
                  return (
                    <>
                      {/* 专家名单（点击行切换预览）：三列对齐替代宽窄不一的双行 chips（2026-10-27 拥挤优化） */}
                      <div className="overflow-hidden rounded-[12px]" style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6)' }}>
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-[10px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]" style={{ boxShadow: 'inset 0 -1px 0 oklch(0.6 0.04 258 / 0.12)' }}>
                              <th className="px-3 py-1.5 text-left w-[80px]">姓名</th>
                              <th className="px-3 py-1.5 text-left">专业</th>
                              <th className="px-3 py-1.5 text-left w-[120px]">联系电话</th>
                            </tr>
                          </thead>
                          <tbody>
                            {step4Experts.map(e => {
                              const on = e.userId === activeId;
                              return (
                                <tr
                                  key={e.userId}
                                  onClick={() => setNotifyActiveExpert(e.userId)}
                                  className={`cursor-pointer transition-colors hover:bg-[oklch(0.985_0.006_258)] ${on ? 'bg-[color-mix(in_oklch,var(--accent)_8%,transparent)]' : ''}`}
                                  style={{ boxShadow: 'inset 0 -1px 0 oklch(0.6 0.04 258 / 0.08)' }}
                                >
                                  <td className="px-3 py-2 font-bold whitespace-nowrap text-[var(--foreground)]">{fmtExpertName(e.userId, e.name || '未知')}{on && <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle" style={{ background: 'var(--accent)' }} />}</td>
                                  <td className="px-3 py-2 text-[var(--muted-foreground)]">{fmtExpertSpecialty(e.userId, e.specialty)}</td>
                                  <td className="px-3 py-2 font-mono tabular-nums text-[var(--muted-foreground)]"><span className="inline-flex items-center gap-1">{phoneOf(e.userId, e.phone) || '—'}{phoneOf(e.userId, e.phone) ? <CopyIconButton value={phoneOf(e.userId, e.phone)} label="手机号" /> : null}</span></td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      {/* 只读逐人预览（关键词+专属链接实时拼装；行点击切换） */}
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
                          <Bell size={11} /><MessageSquare size={11} /><span>发送内容{active ? ` · ${active.name}` : ''}</span>
                        </div>
                        <p className="rounded-lg px-3 py-2.5 text-xs leading-relaxed break-all" style={{ background: 'oklch(1 0 0 / 0.55)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                          {active ? renderMessageSegments(expertMessageSegments(active.name || '未知', rsvpLinks[active.userId] || '')) : '（暂无专家）'}
                        </p>
                      </div>
                    </>
                  );
                })()}
              </div>


            </div>
          <div className="flex items-center justify-between pt-4 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
            <button onClick={() => { setStep(2); setStep3Confirmed(false); }} className="neu-btn-soft">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg> 上一步：抽取结果
            </button>
            <div className="flex items-center gap-3">
              {done || (notifyResults && notifyResults.length > 0) || notifySentRef.current || (serverAllNotified && !reInviteArmed) ? (
                <span className="inline-flex items-center gap-1.5 rounded-xl bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-4 py-2 text-sm font-bold text-[var(--success)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">
                  <Check size={15} strokeWidth={2.5} />已通知
                </span>
              ) : (
                <button onClick={sendNotify} disabled={notifying} className="neu-btn-soft is-success">
                  {notifying ? '发送中…' : '发送通知并邀请确认'}
                </button>
              )}
              <button onClick={() => setStep(4)} disabled={!done && !(notifyResults && notifyResults.length > 0) && !serverAllNotified} className="neu-btn-soft is-info">
                下一步：专家确认与补选<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 步骤 4：专家确认与补选 */}
      {step === 4 && (
        <div className="space-y-4">
          {invitationData && (
            <>
              {/* F8-4（2026-12-03）：超编警示——正选在册（非婉拒）超过核定席位（历史双填成因，处置=代为婉拒多余者） */}
              {invitationData.overbooked && (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--danger)_10%,transparent)] px-4 py-3 text-sm font-semibold text-[var(--danger)] shadow-[inset_0_1px_0_oklch(1_0_0/0.3)]">
                  <AlertTriangle size={16} className="inline mr-2" />
                  正选在册 {invitationData.nonDeclinedMain} 人，超过核定 {invitationData.committeeSeats} 席——请将多余专家「代为变更」为拒绝释放席位后补选
                </div>
              )}
              {(() => {
                // B2（2026-12-04 审查）：横幅与进度条按全域口径（正选全集，含替换/补抽域）——
                // 域内各卡数字不加总会误读「已确认比可见的少」；引导同时给补选与补抽两条路
                const fullMain = (invitationData?.experts ?? []).filter(e => e.expertRole === '正选');
                const fullConfirmed = fullMain.filter(e => e.invitationStatus === 'confirmed').length;
                const allResponded = fullMain.every(e => e.invitationStatus !== 'pending');
                if (!allResponded || fullConfirmed >= totalSeats) return null;
                return (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] px-4 py-3 text-sm font-semibold text-[var(--warning)] shadow-[inset_0_1px_0_oklch(1_0_0/0.3)]">
                  <AlertTriangle size={16} className="inline mr-2" />
                  当前专家组成员未满 {totalSeats} 人（已确认 {fullConfirmed} 人），可在下方「补选」，或到开标确认页对已拒绝者「补抽」
                </div>
                );
              })()}

              {/* 总席位汇总：原始 + 各轮补选的总体进度（在册=非婉拒正选，F8 口径——待回复也占席） */}
              {(() => {
                const allMain = (invitationData?.experts ?? []).filter(e => e.expertRole === '正选');
                const totalConfirmed = allMain.filter(e => e.invitationStatus === 'confirmed').length;
                const totalPending = allMain.filter(e => e.invitationStatus === 'pending').length;
                const totalDeclined = allMain.filter(e => e.invitationStatus === 'declined').length;
                const totalOnRoster = allMain.filter(e => e.invitationStatus !== 'declined').length;
                const reached = totalConfirmed >= totalSeats;
                return (
                <div className={`rounded-xl pl-4 pr-6 py-2.5 text-xs font-bold flex items-center gap-3 ${reached ? 'bg-[color-mix(in_oklch,var(--success)_10%,transparent)] text-[var(--success)]' : 'bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] text-[var(--foreground)]'}`}>
                  <Check size={14} className={reached ? '' : 'text-[var(--accent)]'} />
                  <span>{reached ? '专家组已满员' : '专家组组建进度'}</span>
                  <span className="ml-1">{totalConfirmed} / {totalSeats} 席 · 在册 {totalOnRoster}</span>
                  <div className="ml-auto flex gap-1.5">
                    <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">{totalConfirmed} 已确认</span>
                    {totalPending > 0 && <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--warning)]">{totalPending} 待回复</span>}
                    {totalDeclined > 0 && <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--danger)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--danger)]">{totalDeclined} 已拒绝</span>}
                  </div>
                </div>
                );
              })()}

              <div className="neu-table-card">
                <div className="flex items-center gap-3 py-2 pr-2 mb-3 border-b border-[color-mix(in_oklch,var(--success)_20%,transparent)]">
                  <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[color-mix(in_oklch,var(--success)_15%,transparent)] text-[11px] font-extrabold text-[var(--success)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]" title="在册（未拒绝）人数">
                    {mainTableExperts.filter(e => e.invitationStatus !== 'declined').length}</div>
                  <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">正选评标专家</span>
                  {(() => {
                    const experts = mainTableExperts;
                    const confirmedByMajor = new Map<string,number>();
                    const totalByMajor = new Map<string,number>();
                    // 需求方代表：不按真实专业归入普通专业计数，独立展示
                    let repConfirmed = 0, repTotal = 0;
                    experts.forEach(e=>{
                      if (demandRepIdSet.has(e.userId)) {
                        repTotal++;
                        if(e.invitationStatus==='confirmed') repConfirmed++;
                        return; // 不计入专业分布
                      }
                      const m = fmtExpertSpecialty(e.userId, e.major || '综合');
                      totalByMajor.set(m,(totalByMajor.get(m)||0)+1);
                      if(e.invitationStatus==='confirmed') confirmedByMajor.set(m,(confirmedByMajor.get(m)||0)+1);
                    });
                    const nonDemandMajors = [...new Set(experts.filter(e=>!demandRepIdSet.has(e.userId)).map(e=>fmtExpertSpecialty(e.userId, e.major || '综合')))].filter(Boolean);
                    return (
                  <div className="flex items-center gap-1.5">
                    {nonDemandMajors.map(m=>{const done=confirmedByMajor.get(m)||0;const total=totalByMajor.get(m)||0;return(<span key={m} className={`rounded-[6px] px-2 py-0.5 text-[10px] font-bold ${done>=total?'bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]':'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] text-[var(--warning)]'}`}>{m} {done}/{total}</span>);})}
                    {needDemandRep && repTotal > 0 && <span className={`rounded-[6px] px-2 py-0.5 text-[10px] font-bold ${repConfirmed>=repTotal?'bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]':'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] text-[var(--warning)]'}`}>需求方代表 {repConfirmed}/{repTotal}</span>}
                  </div>
                    );
                  })()}
                  <div className="flex gap-1.5 ml-auto">
                    <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">{mainTableExperts.filter(e=>e.invitationStatus==='confirmed').length} 已确认</span>
                    <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--warning)]">{mainTableExperts.filter(e=>e.invitationStatus==='pending').length} 待回复</span>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="neu-table w-full table-fixed">
                    <thead><tr><th className="text-center">专家</th><th className="text-center">专业</th><th className="text-center">职称</th><th className="text-center">公司</th><th className="text-center">部门</th><th className="text-center">联系方式</th><th className="text-center">回复状态</th><th className="text-center">回执号</th><th className="text-center">操作</th></tr></thead>
                    <tbody>
                      {mainTableExperts.map(e => (
                        <Fragment key={e.id}>
                        <tr>
                          <td className="text-center"><span className="text-sm font-bold text-[var(--foreground)]">{fmtExpertName(e.userId, e.expertName)}</span></td>
                          <td className="text-center text-sm text-[var(--muted-foreground)]">{fmtExpertSpecialty(e.userId, e.major)}</td>
                          <td className="text-center text-xs text-[var(--muted-foreground)]">{e.title || '—'}</td>
                          <td className="text-center text-xs text-[var(--muted-foreground)]">{e.employer || '—'}</td><td className="text-center text-xs text-[var(--muted-foreground)]">{deptByUser.get(e.userId) || '—'}</td>
                          <td className="text-center text-xs font-mono text-[var(--muted-foreground)]">{phoneCell(e.userId, e.phone)}</td>
                          <td className="text-center"><div className="flex flex-col items-center gap-0.5">{e.invitationStatus==='confirmed'?<StatusBadge tone="green">确认参加</StatusBadge>:e.invitationStatus==='pending'?<StatusBadge tone="blue">待回复</StatusBadge>:(e.invitationActorType === 'SYSTEM' || (!e.invitationActorType && e.rsvpExpiresAt && e.rsvpRespondedAt && new Date(e.rsvpRespondedAt).getTime() >= new Date(e.rsvpExpiresAt).getTime()) ? <StatusBadge tone="red">超时弃权</StatusBadge> : <StatusBadge tone="red">已拒绝</StatusBadge>)}{e.rsvpRespondedAt && (<span className="text-[10px] leading-4 text-[var(--muted-foreground)] tabular-nums">{e.invitationActorType === 'STAFF' && e.expertRespondedAt ? `自答 ${fmtDt(e.expertRespondedAt)}（原${e.expertStatus === 'confirmed' ? '确认' : '拒绝'}）→ 变更 ${fmtDt(e.rsvpRespondedAt)}` : e.invitationActorType === 'STAFF' ? `代回应于 ${fmtDt(e.rsvpRespondedAt)}` : `回执于 ${fmtDt(e.rsvpRespondedAt)}`}</span>)}</div></td>
                          <td className="text-center">{/* 回执号口径（2026-10-21 正式化）：回执号=专家自答凭证——
    代回应/代变更行不展示号，改显标注 + 代回应理由明示（title 悬停看全文） */}
              <div className="flex flex-col items-center gap-0.5">
                <span className="text-[11px] font-mono text-[var(--muted-foreground)]">{e.invitationActorType === 'STAFF' ? (e.invitationActorName ? `代回应·${e.invitationActorName}` : '经办人代回应') : (e.invitationActorType === 'SYSTEM' ? (e.invitationStatus === 'confirmed' ? '递补转正' : '超时弃权') : (e.invitationStatus !== 'pending' ? (e.rsvpNo || '—') : '—'))}</span>
                {e.invitationReason && (
                  <span className="inline-block max-w-[180px] truncate rounded-[4px] px-1.5 py-0.5 text-[9px] font-semibold"
                    style={{ background: 'color-mix(in oklch, var(--warning) 10%, transparent)', color: 'var(--foreground)' }}
                    title={`代回应理由：${e.invitationReason}`}>理由：{e.invitationReason}</span>
                )}
                {(e.invitationTrail?.length ?? 0) > 0 && (
                  <button onClick={() => setTrailOpenExpertId(trailOpenExpertId === e.id ? null : e.id)}
                    className="text-[9px] font-bold text-[var(--accent)] underline underline-offset-2">
                    轨迹({e.invitationTrail!.length}){trailOpenExpertId === e.id ? ' ▲' : ' ▼'}
                  </button>
                )}
              </div>
                          </td>
                          <td className="text-center">
                            <div className="flex justify-center gap-1">
                              {e.invitationStatus==='pending' ? (<>
                                <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:'confirmed',current:'pending'})}} className="neu-btn-xs is-success" title="电话或线下核实后代为确认，必填理由并留痕">代确认</button>
                                <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:'declined',current:'pending'})}} className="neu-btn-xs is-danger" title="代为拒绝，必填理由；拒绝释放席位后可补选" /* copy-lint-allow: 按钮有可见文字「代拒绝」，弹窗内另有完整说明（原行在基线，本次只改术语） */>代拒绝</button>
                              </>) : (<>
                                <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:e.invitationStatus==='confirmed'?'declined':'confirmed',current:e.invitationStatus as 'confirmed'|'declined'})}} className="neu-btn-xs" title={e.invitationStatus==='confirmed'?'经办人代为变更，必填理由；由确认改为拒绝将通知专家本人':'恢复该专家的确认；席位已被递补占用时无法恢复'}>{e.invitationStatus==='confirmed'?'代为变更':'恢复'}</button>
                              </>)}
                            </div>
                          </td>
                        </tr>
                        {trailOpenExpertId === e.id && renderExpertTrailRow(e, 9)}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* 替换/补抽专家（2026-12-04 审查 A1）：开标确认域产物——补抽（source=RE_EXTRACT）
                  与候补轨转入者（换入/递补转正，轨迹 SWAP_IN/PROMOTED 且无 SWAP_OUT）统一在此，
                  置于正选表下方、补选历史上方；操作与正选表同款（代确认/代婉拒/代为变更/恢复）——
                  修复「换入转正且确认的专家此前在向导与开标确认两处都无代为变更入口」的缺口 */}
              {(() => {
                const reRows = (invitationData?.experts ?? []).filter(e => (e as any).source === 'RE_EXTRACT' || isAltTrackOrigin(e));
                if (reRows.length === 0) return null;
                return (
                <div className="neu-table-card">
                  <div className="flex items-center gap-3 py-2 pr-2 mb-3 border-b border-[color-mix(in_oklch,var(--accent)_20%,transparent)]">
                    <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[color-mix(in_oklch,var(--accent)_15%,transparent)] text-[11px] font-extrabold text-[var(--accent)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">{reRows.length}</div>
                    <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">替换/补抽专家</span>
                    <span className="text-[10px] text-[var(--muted-foreground)]">开标确认页替换换入与按席位补抽的专家，确认参加与已拒绝均在列</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="neu-table w-full table-fixed">
                      <thead><tr><th className="text-center">专家</th><th className="text-center">专业</th><th className="text-center">职称</th><th className="text-center">公司</th><th className="text-center">部门</th><th className="text-center">联系方式</th><th className="text-center">回复状态</th><th className="text-center">回执号</th><th className="text-center">操作</th></tr></thead>
                      <tbody>
                        {reRows.map(e => (
                          <Fragment key={e.id}>
                          <tr style={e.invitationStatus === 'declined' ? { opacity: 0.72 } : undefined}>
                            <td className="text-center"><span className="text-sm font-bold text-[var(--foreground)]">{fmtExpertName(e.userId, e.expertName)}</span></td>
                            <td className="text-center text-sm text-[var(--muted-foreground)]">{fmtExpertSpecialty(e.userId, e.major)}</td>
                            <td className="text-center text-xs text-[var(--muted-foreground)]">{e.title || '—'}</td>
                            <td className="text-center text-xs text-[var(--muted-foreground)]">{e.employer || '—'}</td><td className="text-center text-xs text-[var(--muted-foreground)]">{deptByUser.get(e.userId) || '—'}</td>
                            <td className="text-center text-xs font-mono text-[var(--muted-foreground)]">{phoneCell(e.userId, e.phone)}</td>
                            <td className="text-center"><div className="flex flex-col items-center gap-0.5">{e.invitationStatus==='confirmed'?<StatusBadge tone="green">确认参加</StatusBadge>:e.invitationStatus==='pending'?<StatusBadge tone="blue">待回复</StatusBadge>:(e.invitationActorType === 'SYSTEM' || (!e.invitationActorType && e.rsvpExpiresAt && e.rsvpRespondedAt && new Date(e.rsvpRespondedAt).getTime() >= new Date(e.rsvpExpiresAt).getTime()) ? <StatusBadge tone="red">超时弃权</StatusBadge> : <StatusBadge tone="red">已拒绝</StatusBadge>)}{e.rsvpRespondedAt && (<span className="text-[10px] leading-4 text-[var(--muted-foreground)] tabular-nums">{e.invitationActorType === 'STAFF' && e.expertRespondedAt ? `自答 ${fmtDt(e.expertRespondedAt)}（原${e.expertStatus === 'confirmed' ? '确认' : '拒绝'}）→ 变更 ${fmtDt(e.rsvpRespondedAt)}` : e.invitationActorType === 'STAFF' ? `代回应于 ${fmtDt(e.rsvpRespondedAt)}` : `回执于 ${fmtDt(e.rsvpRespondedAt)}`}</span>)}</div></td>
                            <td className="text-center">
                              <div className="flex flex-col items-center gap-0.5">
                                <span className="text-[11px] font-mono text-[var(--muted-foreground)]">{e.invitationActorType === 'STAFF' ? (e.invitationActorName ? `代回应·${e.invitationActorName}` : '经办人代回应') : (e.invitationActorType === 'SYSTEM' ? (e.invitationStatus === 'confirmed' ? '递补转正' : '超时弃权') : (e.invitationStatus !== 'pending' ? (e.rsvpNo || '—') : '—'))}</span>
                                {(e.invitationTrail?.length ?? 0) > 0 && (
                                  <button onClick={() => setTrailOpenExpertId(trailOpenExpertId === e.id ? null : e.id)} className="text-[9px] font-bold text-[var(--accent)] underline underline-offset-2">
                                    轨迹({e.invitationTrail!.length}){trailOpenExpertId === e.id ? ' ▲' : ' ▼'}
                                  </button>
                                )}
                              </div>
                            </td>
                            <td className="text-center">
                              <div className="flex justify-center gap-1">
                                {e.invitationStatus==='pending' ? (<>
                                  <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:'confirmed',current:'pending'})}} className="neu-btn-xs is-success">代确认</button>
                                  <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:'declined',current:'pending'})}} className="neu-btn-xs is-danger">代拒绝</button>
                                </>) : (<>
                                  <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:e.invitationStatus==='confirmed'?'declined':'confirmed',current:e.invitationStatus as 'confirmed'|'declined'})}} className="neu-btn-xs">{e.invitationStatus==='confirmed'?'代为变更':'恢复'}</button>
                                </>)}
                              </div>
                            </td>
                          </tr>
                          {trailOpenExpertId === e.id && renderExpertTrailRow(e, 9)}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                );
              })()}

              {/* 补选历史记录：每次补选的专家 + 回复状态（从 invitationData 按 expertIds 取）。
                  候补轮次（isAlt）不进本步骤（2026-12-04 用户口径：候补只在步骤6 统一表） */}
              {(() => { const reRoundsVisible = reHistory.filter(h => !h.isAlt); return reRoundsVisible.length > 0 && (
                <div className="neu-table-card">
                  <div className="flex items-center gap-3 py-2 mb-3 border-b border-[color-mix(in_oklch,var(--accent)_20%,transparent)]">
                    <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[color-mix(in_oklch,var(--accent)_15%,transparent)] text-[11px] font-extrabold text-[var(--accent)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">{reRoundsVisible.length}</div>
                    <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">补选历史</span>
                  </div>
                  <div className="space-y-3">
                    {reRoundsVisible.map((h, hi) => {
                      const idSet = new Set(h.expertIds);
                      const experts = (invitationData?.experts ?? []).filter(e => idSet.has(e.userId));
                      const confirmed = experts.filter(e => e.invitationStatus === 'confirmed').length;
                      const isAlt = !!h.isAlt;
                      return (
                        <div key={hi} className="rounded-xl border border-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)] overflow-hidden">
                          <div className="flex flex-wrap items-center gap-2 px-3 py-2 bg-[color-mix(in_oklch,var(--accent)_4%,transparent)]">
                            <span className="text-xs font-bold text-[var(--foreground)]">{isAlt ? '候补专家' : `第${h.roundNo}次补选`}</span>
                            <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--accent)]">{h.selected.length} 人</span>
                            {isAlt ? (
                              <div className="ml-auto flex items-center gap-1.5">
                                <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">已记录</span>
                              </div>
                            ) : (
                              <>
                                {/* 专业进度芯片：与正选表头同款同口径（专业=专家本人档案专业 fmtExpertSpecialty，
                                    不用落库 major 配额标签；需求方代表独立计数不入专业分布） */}
                                {(() => {
                                  const confirmedByMajor = new Map<string, number>();
                                  const totalByMajor = new Map<string, number>();
                                  let repConfirmed = 0, repTotal = 0;
                                  experts.forEach(e => {
                                    if (demandRepIdSet.has(e.userId)) { repTotal++; if (e.invitationStatus === 'confirmed') repConfirmed++; return; }
                                    const m = fmtExpertSpecialty(e.userId, e.major || '综合');
                                    totalByMajor.set(m, (totalByMajor.get(m) || 0) + 1);
                                    if (e.invitationStatus === 'confirmed') confirmedByMajor.set(m, (confirmedByMajor.get(m) || 0) + 1);
                                  });
                                  const chipCls = (ok: boolean) => `rounded-[6px] px-2 py-0.5 text-[10px] font-bold ${ok ? 'bg-[color-mix(in_oklch,var(--success)_12%,transparent)] text-[var(--success)]' : 'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] text-[var(--warning)]'}`;
                                  return (
                                    <div className="flex items-center gap-1.5">
                                      {[...totalByMajor.keys()].map(m => { const done = confirmedByMajor.get(m) || 0; const total = totalByMajor.get(m) || 0; return (<span key={m} className={chipCls(done >= total)}>{m} {done}/{total}</span>); })}
                                      {repTotal > 0 && <span className={chipCls(repConfirmed >= repTotal)}>需求方代表 {repConfirmed}/{repTotal}</span>}
                                    </div>
                                  );
                                })()}
                                <div className="ml-auto flex items-center gap-1.5">
                                  <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--success)]">{confirmed} 已确认</span>
                                  <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--warning)]">{experts.filter(e => e.invitationStatus === 'pending' && e.expertRole === '正选').length} 待回复</span>
                                  {experts.filter(e => e.invitationStatus === 'declined').length > 0 && <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--danger)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--danger)]">{experts.filter(e => e.invitationStatus === 'declined').length} 已拒绝</span>}
                                  {!h.notified && <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--muted-foreground)_12%,transparent)] px-2 py-0.5 text-[10px] font-bold text-[var(--muted-foreground)]">未通知</span>}
                                  {!h.notified && <button onClick={() => reopenReModal(h.roundNo)} disabled={reModalOpen} className="neu-btn-xs is-info">继续通知</button>}
                                </div>
                              </>
                            )}
                          </div>
                          {isAlt ? (
                            <table className="neu-table w-full table-fixed">
                              <thead><tr><th className="text-center">专家</th><th className="text-center">专业</th><th className="text-center">职称</th><th className="text-center">公司</th><th className="text-center">部门</th><th className="text-center">联系方式</th></tr></thead>
                              <tbody>
                                {h.selected.map(s => {
                                  // F2 现状徽章：候补记录冻结当时名单，仅附加现状（已递补转正/已婉拒）——不改写历史
                                  const badge = rosterNowBadge(s.userId, '候补');
                                  return (
                                  <tr key={s.userId}>
                                    <td className="text-center"><span className="text-sm font-bold text-[var(--foreground)]">{s.name}</span>{badge && <StatusBadge tone={badge.tone} className="ml-1.5 !px-2 !py-0.5 !text-[10px]">{badge.label}</StatusBadge>}</td>
                                    <td className="text-center text-sm text-[var(--muted-foreground)]">{fmtExpertSpecialty(s.userId, s.specialty)}</td>
                                    <td className="text-center text-xs text-[var(--muted-foreground)]">{s.title || '—'}</td>
                                    <td className="text-center text-xs text-[var(--muted-foreground)]">{s.employer || '—'}</td><td className="text-center text-xs text-[var(--muted-foreground)]">{deptByUser.get(s.userId) || '—'}</td>
                                  <td className="text-center text-xs font-mono text-[var(--muted-foreground)]">{phoneCell(s.userId, (invitationData?.experts ?? []).find(x => x.userId === s.userId)?.phone)}</td>
                                  </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          ) : (
                          <table className="neu-table w-full table-fixed">
                            <thead><tr><th className="text-center">专家</th><th className="text-center">专业</th><th className="text-center">职称</th><th className="text-center">公司</th><th className="text-center">部门</th><th className="text-center">联系方式</th><th className="text-center">回复状态</th><th className="text-center">回执号</th><th className="text-center">操作</th></tr></thead>
                            <tbody>
                              {experts.map(e => (
                                <Fragment key={e.id}>
                                <tr>
                                  <td className="text-center"><span className="text-sm font-bold text-[var(--foreground)]">{e.expertName}</span></td>
                                  <td className="text-center text-sm text-[var(--muted-foreground)]">{fmtExpertSpecialty(e.userId, e.major)}</td>
                                  <td className="text-center text-xs text-[var(--muted-foreground)]">{e.title || '—'}</td>
                                  <td className="text-center text-xs text-[var(--muted-foreground)]">{e.employer || '—'}</td><td className="text-center text-xs text-[var(--muted-foreground)]">{deptByUser.get(e.userId) || '—'}</td>
                                  <td className="text-center text-xs font-mono text-[var(--muted-foreground)]">{phoneCell(e.userId, e.phone)}</td>
                                  <td className="text-center"><div className="flex flex-col items-center gap-0.5">{e.expertRole !== '正选' ? <StatusBadge tone="red">已拒绝</StatusBadge> : e.invitationStatus==='confirmed'?<StatusBadge tone="green">确认参加</StatusBadge>:e.invitationStatus==='pending'?<StatusBadge tone="blue">待回复</StatusBadge>:(e.invitationActorType === 'SYSTEM' || (!e.invitationActorType && e.rsvpExpiresAt && e.rsvpRespondedAt && new Date(e.rsvpRespondedAt).getTime() >= new Date(e.rsvpExpiresAt).getTime()) ? <StatusBadge tone="red">超时弃权</StatusBadge> : <StatusBadge tone="red">已拒绝</StatusBadge>)}{e.expertRole !== '正选' && (e.invitationTrail ?? []).some(t => t.action === 'SWAP_OUT') && (<span className="text-[10px] leading-4 text-[var(--muted-foreground)] tabular-nums">换出于 {fmtDt((e.invitationTrail ?? []).filter(t => t.action === 'SWAP_OUT').pop()!.createdAt)}</span>)}{e.rsvpRespondedAt && (<span className="text-[10px] leading-4 text-[var(--muted-foreground)] tabular-nums">{e.invitationActorType === 'STAFF' && e.expertRespondedAt ? `自答 ${fmtDt(e.expertRespondedAt)}（原${e.expertStatus === 'confirmed' ? '确认' : '拒绝'}）→ 变更 ${fmtDt(e.rsvpRespondedAt)}` : e.invitationActorType === 'STAFF' ? `代回应于 ${fmtDt(e.rsvpRespondedAt)}` : `回执于 ${fmtDt(e.rsvpRespondedAt)}`}</span>)}</div></td>
                                  <td className="text-center">{/* 回执号口径（2026-10-21）：代回应行显标注+理由+全量轨迹入口，自答显回执号 */}
              <div className="flex flex-col items-center gap-0.5">
                <span className="text-[11px] font-mono text-[var(--muted-foreground)]">{e.invitationActorType === 'STAFF' ? (e.invitationActorName ? `代回应·${e.invitationActorName}` : '经办人代回应') : (e.invitationActorType === 'SYSTEM' ? (e.invitationStatus === 'confirmed' ? '递补转正' : '超时弃权') : (e.invitationStatus !== 'pending' ? (e.rsvpNo || '—') : '—'))}</span>
                {e.invitationReason && (
                  <span className="inline-block max-w-[180px] truncate rounded-[4px] px-1.5 py-0.5 text-[9px] font-semibold"
                    style={{ background: 'color-mix(in oklch, var(--warning) 10%, transparent)', color: 'var(--foreground)' }}
                    title={`代回应理由：${e.invitationReason}`}>理由：{e.invitationReason}</span>
                )}
                {(e.invitationTrail?.length ?? 0) > 0 && (
                  <button onClick={() => setTrailOpenExpertId(trailOpenExpertId === e.id ? null : e.id)}
                    className="text-[9px] font-bold text-[var(--accent)] underline underline-offset-2">
                    轨迹({e.invitationTrail!.length}){trailOpenExpertId === e.id ? ' ▲' : ' ▼'}
                  </button>
                )}
              </div>
                                  </td>
                                  <td className="text-center">
                                    <div className="flex justify-center gap-1">
                                      {/* F2（2026-12-03）：轮次成员被替换换出（现为候补）时只读——候补无回复状态，不给代回应入口 */}
                                      {e.expertRole !== '正选' ? (
                                        <span className="text-[10px] text-[var(--muted-foreground)]">已转候补</span>
                                      ) : e.invitationStatus==='pending' ? (<>
                                        <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:'confirmed',current:'pending'})}} className="neu-btn-xs is-success" title="电话/线下核实后代为确认（必填理由，留痕展示）">代确认</button>
                                        <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:'declined',current:'pending'})}} className="neu-btn-xs is-danger" title="代为拒绝（必填理由）">代拒绝</button>
                                      </>) : (<>
                                        <button onClick={()=>{setExProxyReason('');setExProxy({userId:e.userId,name:e.expertName,role:e.expertRole,target:e.invitationStatus==='confirmed'?'declined':'confirmed',current:e.invitationStatus as 'confirmed'|'declined'})}} className="neu-btn-xs" title={e.invitationStatus==='confirmed'?'经办人代为变更，必填理由；由确认改为拒绝将通知专家本人':'恢复该专家的确认；席位已被递补占用时无法恢复'}>{e.invitationStatus==='confirmed'?'代为变更':'恢复'}</button>
                                      </>)}
                                    </div>
                                  </td>
                                </tr>
                                {trailOpenExpertId === e.id && renderExpertTrailRow(e, 9)}
                                </Fragment>
                              ))}
                            </tbody>
                          </table>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ); })()}
            </>
          )}
          {!invitationData && (
            <div className="neu-table-card py-14 text-center text-sm text-[var(--muted-foreground)]"><RefreshCw size={14} className="animate-spin inline mr-2" />加载专家确认状态…</div>
          )}

              <div className="flex justify-between pr-4 pt-4 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
                <button onClick={() => setStep(3)} className="neu-btn-soft"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg> 返回上一步：确认通知</button>
                {(() => {
                  const full = (invitationData?.experts?.filter(e => e.expertRole === '正选' && e.invitationStatus === 'confirmed').length ?? 0) >= totalSeats;
                  if (full) return (
                    <button onClick={() => { void stampExpertExtractFinalized(pid).catch(() => {}); setStep(5); }} className="neu-btn-soft is-info">
                      下一步：专家组确认<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                    </button>
                  );
                  return (
                    <button onClick={openReModal} disabled={reModalOpen} className="neu-btn-soft"><Plus size={13} className="mr-0.5" />{reModalOpen ? '补选中…' : reDraft ? '继续补选' : '补选'}</button>
                  );
                })()}
              </div>

        </div>
      )}

      {/* 步骤 5：专家组确认（常态化，展示最终专家组成员） */}
      {step === 5 && (
        <div className="space-y-4">
          {invitationData && (
            <>
              {/* F8-4（2026-12-03）：在册/席位与超编警示——在册=非婉拒正选（服务端口径下发） */}
              {invitationData.overbooked && (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--danger)_10%,transparent)] px-4 py-3 text-sm font-semibold text-[var(--danger)] shadow-[inset_0_1px_0_oklch(1_0_0/0.3)] flex items-center gap-2">
                  <AlertTriangle size={16} />
                  正选在册 {invitationData.nonDeclinedMain} 人，超过核定 {invitationData.committeeSeats} 席——请返回「专家确认与补选」将多余专家代为拒绝
                </div>
              )}
              <div className={`rounded-xl px-4 py-3 text-sm font-bold shadow-[inset_0_1px_0_oklch(1_0_0/0.5)] flex items-center gap-2 ${invitationData.overbooked ? 'bg-[color-mix(in_oklch,var(--warning)_10%,transparent)] text-[var(--warning)]' : 'bg-[color-mix(in_oklch,var(--success)_10%,transparent)] text-[var(--success)]'}`}>
                <Check size={16} strokeWidth={2.5} />
                {(() => {
                  const finalMain = invitationData.experts.filter(e => e.expertRole === '正选');
                  const confirmed = finalMain.filter(e => e.invitationStatus === 'confirmed').length;
                  const pending = finalMain.filter(e => e.invitationStatus === 'pending').length;
                  const onRoster = invitationData.nonDeclinedMain ?? finalMain.filter(e => e.invitationStatus !== 'declined').length;
                  if (confirmed >= totalSeats) return <span>专家组已组建完成，在册 {onRoster}/{totalSeats} 席，全部确认参加</span>;
                  if (pending > 0) return <span>专家组组建中，{confirmed}/{totalSeats} 已确认（在册 {onRoster}），{pending} 待回复</span>;
                  return <span>专家组已组建，在册 {onRoster}/{totalSeats} 席，{confirmed} 人确认参加</span>;
                })()}
              </div>

              {/* 最终专家组成员表 */}
              <div className="neu-table-card">
                <div className="flex items-center gap-3 py-2 mb-3 border-b border-[color-mix(in_oklch,var(--success)_20%,transparent)]">
                  <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[color-mix(in_oklch,var(--success)_15%,transparent)] text-[11px] font-extrabold text-[var(--success)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">
                    {invitationData.experts.filter(e => e.expertRole === '正选' && e.invitationStatus === 'confirmed').length}</div>
                  <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">最终专家组成员</span>
                  {/* 组长选定 / 切换 + A-132 分工保存 */}
                  <div className="ml-auto flex items-center gap-2 mr-2">
                    {step5LeaderId ? (
                      <button onClick={() => setSelectingLeader(s => !s)} className="neu-btn-xs is-info">
                        <RefreshCw size={12} className="inline mr-0.5" />切换组长
                      </button>
                    ) : (
                      <button onClick={aiSelectLeader} disabled={aiSelectingLeader} className="neu-btn-xs is-info">
                        {aiSelectingLeader ? <><RefreshCw size={12} className="animate-spin inline mr-0.5" />AI 分析中…</> : <><Sparkles size={12} className="inline mr-0.5" />AI 选定组长</>}
                      </button>
                    )}
                    {/* A-132：批量保存分组/职责（写入 BidExpert，报告委员会名单消费） */}
                    <button
                      onClick={saveCommittee}
                      disabled={savingCommittee || !Object.values(committeeDraft).some(d => d.reviewGroup || d.dutyRole)}
                      className="neu-btn-xs is-info"
                      title="保存评标专家分组/职责分工；「不设置」＝本次不提交该项（保留现值）；「清除」＝置空已保存分工" /* copy-lint-allow: 同口径说明已写在页面上（表格上方提示行），悬浮只是重复；原行在基线，本次只改术语 */
                    >
                      {savingCommittee ? <><RefreshCw size={12} className="animate-spin inline mr-0.5" />保存中…</> : <><Check size={12} className="inline mr-0.5" />保存分工</>}
                    </button>
                  </div>
                </div>
                {/* A-132 分工语义提示：「不设置」= 不提交（保留现值），「清除」= 显式置空 */}
                <p className="mb-2 text-[10px] text-[var(--muted-foreground)]">
                  分组/职责「不设置」＝ 本次不提交该项（保留现值）；「清除」＝ 置空已保存分工；保存后写入评标委员会名单。
                </p>
                <div className="overflow-x-auto">
                  <table className="neu-table w-full table-fixed">
                    <thead><tr><th className="text-center">专家</th><th className="text-center">专业</th><th className="text-center">职称</th><th className="text-center">公司</th><th className="text-center">部门</th><th className="text-center">来源</th><th className="text-center">回复状态</th><th className="text-center">回执号</th><th className="text-center">分组</th><th className="text-center">职责</th>{selectingLeader && <th className="text-center">操作</th>}</tr></thead>
                    <tbody>
                      {invitationData.experts.filter(e => e.expertRole === '正选' && e.invitationStatus !== 'declined').sort((a, b) => {
                        // 组长排第一，其次已确认在前
                        const la = step5LeaderId === a.userId ? 0 : 1;
                        const lb = step5LeaderId === b.userId ? 0 : 1;
                        if (la !== lb) return la - lb;
                        return (a.invitationStatus === 'confirmed' ? -1 : 1) - (b.invitationStatus === 'confirmed' ? -1 : 1);
                      }).map(e => {
                        const isOriginal = originalConfirmedIdsRef.current.has(e.userId);
                        const roundNo = reHistoryRoundMap.get(e.userId);
                        // F1（2026-12-03）：递补/替换转正者（轨迹 SWAP_IN，存量含 PROMOTED）来源=「递补转正」
                        // ——此前不在快照集合又无补选轮次，渲染成字面「第?次补选」
                        const isSwapIn = (e.invitationTrail ?? []).some(t => t.action === 'SWAP_IN' || t.action === 'PROMOTED');
                        const isLeader = step5LeaderId === e.userId;
                        return (
                        <Fragment key={e.id}>
                        <tr className={isLeader ? 'bg-[color-mix(in_oklch,var(--accent)_6%,transparent)]' : ''}>
                          <td className="text-center">
                            <span className="text-sm font-bold text-[var(--foreground)]">{fmtExpertName(e.userId, e.expertName)}</span>
                            {isLeader && <StatusBadge tone="purple">组长</StatusBadge>}
                          </td>
                          <td className="text-center text-sm text-[var(--muted-foreground)]">{fmtExpertSpecialty(e.userId, e.major)}</td>
                          <td className="text-center text-xs text-[var(--muted-foreground)]">{e.title || '—'}</td>
                          <td className="text-center text-xs text-[var(--muted-foreground)]">{e.employer || '—'}</td><td className="text-center text-xs text-[var(--muted-foreground)]">{deptByUser.get(e.userId) || '—'}</td>
                          <td className="text-center">{(e as any).source === 'RE_EXTRACT' ? <StatusBadge tone="purple">补抽</StatusBadge> : isOriginal ? <StatusBadge tone="green">正选</StatusBadge> : isSwapIn ? <StatusBadge tone="purple">递补转正</StatusBadge> : roundNo ? <StatusBadge tone="blue">第{roundNo}次补选</StatusBadge> : <StatusBadge tone="green">正选</StatusBadge>}</td>
                          <td className="text-center"><div className="flex flex-col items-center gap-0.5">{e.invitationStatus === 'confirmed' ? <StatusBadge tone="green">确认参加</StatusBadge> : e.invitationStatus === 'declined' ? (e.invitationActorType === 'SYSTEM' ? <StatusBadge tone="red">超时弃权</StatusBadge> : <StatusBadge tone="red">已拒绝</StatusBadge>) : <StatusBadge tone="blue">待回复</StatusBadge>}{e.rsvpRespondedAt && (<span className="text-[10px] leading-4 text-[var(--muted-foreground)] tabular-nums">{e.invitationActorType === 'STAFF' && e.expertRespondedAt ? `自答 ${fmtDt(e.expertRespondedAt)}（原${e.expertStatus === 'confirmed' ? '确认' : '拒绝'}）→ 变更 ${fmtDt(e.rsvpRespondedAt)}` : e.invitationActorType === 'STAFF' ? `代回应于 ${fmtDt(e.rsvpRespondedAt)}` : `回执于 ${fmtDt(e.rsvpRespondedAt)}`}</span>)}</div></td>
                          <td className="text-center">{/* 回执号口径（2026-10-21 正式化）：代回应行显标注+理由+全量轨迹入口，自答显回执号 */}
              <div className="flex flex-col items-center gap-0.5">
                <span className="text-[11px] font-mono text-[var(--muted-foreground)]">{e.invitationActorType === 'STAFF' ? (e.invitationActorName ? `代回应·${e.invitationActorName}` : '经办人代回应') : (e.invitationActorType === 'SYSTEM' ? (e.invitationStatus === 'confirmed' ? '递补转正' : '超时弃权') : (e.invitationStatus !== 'pending' ? (e.rsvpNo || '—') : '—'))}</span>
                {e.invitationReason && (
                  <span className="inline-block max-w-[180px] truncate rounded-[4px] px-1.5 py-0.5 text-[9px] font-semibold"
                    style={{ background: 'color-mix(in oklch, var(--warning) 10%, transparent)', color: 'var(--foreground)' }}
                    title={`代回应理由：${e.invitationReason}`}>理由：{e.invitationReason}</span>
                )}
                {(e.invitationTrail?.length ?? 0) > 0 && (
                  <button onClick={() => setTrailOpenExpertId(trailOpenExpertId === e.id ? null : e.id)}
                    className="text-[9px] font-bold text-[var(--accent)] underline underline-offset-2">
                    轨迹({e.invitationTrail!.length}){trailOpenExpertId === e.id ? ' ▲' : ' ▼'}
                  </button>
                )}
              </div>
                          </td>
                          {/* A-132：评审分组（「不设置」= 本次不提交该项；「清除」= 置空已保存分组） */}
                          <td className="text-center">
                            <NeuSelect
                              value={committeeDraft[e.userId]?.reviewGroup ?? ''}
                              onChange={ev => setCommitteeDraft(prev => ({ ...prev, [e.userId]: { reviewGroup: ev.target.value, dutyRole: prev[e.userId]?.dutyRole ?? '' } }))}
                              className="!h-[30px] !w-[96px] !px-2"
                              title="评标分组（技术组/商务组/综合组）；「不设置」＝ 本次不提交该项（保留现值）；「清除」＝ 置空已保存分组" /* copy-lint-allow: 同口径说明已写在页面上（表格上方提示行），悬浮只是重复；原行在基线，本次只改术语 */
                            >
                              <option value="">不设置</option>
                              <option value="__CLEAR__">清除</option>
                              <option value="技术组">技术组</option>
                              <option value="商务组">商务组</option>
                              <option value="综合组">综合组</option>
                            </NeuSelect>
                          </td>
                          {/* A-132：组内职责（组长另由 isLead 表达，不在此列；「清除」= 置空已保存职责） */}
                          <td className="text-center">
                            <NeuSelect
                              value={committeeDraft[e.userId]?.dutyRole ?? ''}
                              onChange={ev => setCommitteeDraft(prev => ({ ...prev, [e.userId]: { reviewGroup: prev[e.userId]?.reviewGroup ?? '', dutyRole: ev.target.value } }))}
                              className="!h-[30px] !w-[80px] !px-2"
                              title="组内职责（主审/复核/成员）；「不设置」＝ 本次不提交该项（保留现值）；「清除」＝ 置空已保存职责"
                            >
                              <option value="">不设置</option>
                              <option value="__CLEAR__">清除</option>
                              <option value="主审">主审</option>
                              <option value="复核">复核</option>
                              <option value="成员">成员</option>
                            </NeuSelect>
                          </td>
                          {selectingLeader && (
                            <td className="text-center">
                              <button onClick={() => manualSetLeader(e.userId)} disabled={isLeader || e.invitationStatus !== 'confirmed'} className="neu-btn-xs is-info">
                                {isLeader ? '当前组长' : '设为组长'}
                              </button>
                            </td>
                          )}
                        </tr>
                        {trailOpenExpertId === e.id && renderExpertTrailRow(e, selectingLeader ? 11 : 10)}
                        </Fragment>
                        );})}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="flex justify-between pt-4 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
                <button onClick={() => { setSelectingLeader(false); setStep(4); }} className="neu-btn-soft"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg> 上一步：专家确认与补选</button>
                <div className="flex items-center gap-3">
                  {!step5LeaderId && <span className="text-[11px] text-[var(--warning)]">请先选定组长</span>}
                  <button onClick={() => setStep(6)} disabled={!step5LeaderId} className="neu-btn-soft is-info">下一步：候补专家抽取与确认<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg></button>
                </div>
              </div>
            </>
          )}
          {!invitationData && (
            <div className="neu-table-card py-14 text-center text-sm text-[var(--muted-foreground)]"><RefreshCw size={14} className="animate-spin inline mr-2" />加载专家确认状态…</div>
          )}
        </div>
      )}

      {/* 步骤 6：候补专家抽取与确认 */}
      {step === 6 && (
        <div className="space-y-4">
          {/* 统一候补专家表（2026-12-04 用户口径）：在册候补（含替换换出者）+ 本轮已抽待通知，
              同一张表同一套列；「继续抽取」按钮常驻头部。替换换出者=无法到场（其本就因来不了被换下） */}
          {(() => {
            const liveIds = new Set(liveAltExperts.map(e => e.userId));
            const pendingBatch = altSelected.filter(a => !liveIds.has(a.userId));
            // 来源轮次（2026-12-04 用户口径）：在册候补按已通知候补轮序（第一次抽取、第二次抽取…）；
            // 待通知批次按抽取时打的 altRound 标签；替换换出者保持「替换换出」
            const altSeqByUser = new Map<string, number>();
            reHistory.filter(h => h.isAlt).forEach((h, hi) => { for (const uid of h.expertIds) if (!altSeqByUser.has(uid)) altSeqByUser.set(uid, hi + 1); });
            const rows: Array<{ key: string; name: string; specialty: string; title: string; employer: string; dept: string; phone: React.ReactNode; source: React.ReactNode; status: React.ReactNode; reason?: string }> = [
              ...liveAltExperts.map(e => {
                const swappedOut = (e.invitationTrail ?? []).some(t => t.action === 'SWAP_OUT');
                // 状态时间（2026-12-04 用户口径：所有状态处带时间）——婉拒类动作有 rsvpRespondedAt；
                // 替换换出=SWAP_OUT 轨迹时刻；待命无时间
                const statusAt = e.invitationStatus === 'declined' ? e.rsvpRespondedAt
                  : swappedOut ? (e.invitationTrail ?? []).filter(t => t.action === 'SWAP_OUT').pop()?.createdAt
                  : null;
                const statusAtLabel = statusAt
                  ? (e.invitationStatus === 'declined'
                      ? (e.invitationActorType === 'STAFF' ? '代回应于' : e.invitationActorType === 'SYSTEM' ? '系统于' : '回执于')
                      : '换出于')
                  : '';
                return {
                  key: e.id, name: fmtExpertName(e.userId, e.expertName),
                  specialty: fmtExpertSpecialty(e.userId, e.major), title: e.title || '—',
                  employer: e.employer || '—', dept: deptByUser.get(e.userId) || '—',
                  phone: phoneCell(e.userId, e.phone),
                  source: swappedOut ? <StatusBadge tone="orange">替换换出</StatusBadge>
                    : altSeqByUser.has(e.userId) ? <StatusBadge tone="gray">{`第${altSeqByUser.get(e.userId)}次抽取`}</StatusBadge>
                    : <StatusBadge tone="gray">候补</StatusBadge>,
                  status: (
                    <div className="flex flex-col items-center gap-0.5">
                      {swappedOut || e.invitationStatus === 'declined' ? <StatusBadge tone="red">已拒绝</StatusBadge>
                        : <StatusBadge tone="blue">待命</StatusBadge>}
                      {statusAt && statusAtLabel && <span className="text-[10px] leading-4 text-[var(--muted-foreground)] tabular-nums">{statusAtLabel} {fmtDt(statusAt)}</span>}
                    </div>
                  ),
                };
              }),
              ...pendingBatch.map(a => ({
                key: `pending-${a.userId}`, name: a.name,
                specialty: fmtExpertSpecialty(a.userId, a.specialty), title: a.title || '—',
                employer: a.employer || '—', dept: deptByUser.get(a.userId) || '—',
                phone: phoneCell(a.userId, a.phone),
                source: <StatusBadge tone="purple">{(a as any).altRound ? `第${(a as any).altRound}次抽取` : '本轮抽取'}</StatusBadge>,
                status: <StatusBadge tone="blue">待通知</StatusBadge>,
                reason: a.reason,
              })),
            ];
            return (
            <div className="neu-table-card">
              <div className="flex flex-wrap items-center gap-3 py-2 mb-3 border-b border-[color-mix(in_oklch,var(--warning)_16%,transparent)]">
                <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[color-mix(in_oklch,var(--warning)_12%,transparent)] text-[11px] font-extrabold text-[var(--warning)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">{rows.length}</div>
                <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">候补专家</span>
                <span className="text-[10px] text-[var(--muted-foreground)]">无需确认回复；替换换出者已拒绝，不参与后续替换/递补</span>
                {/* 继续抽取常驻（2026-12-04 用户口径）：任何状态都可补抽；在册候补不受影响（入库只增不改） */}
                <button
                  onClick={() => { setAltPreview(null); setAltNotified(false); setAltExhausted(false); setAltQuotas(quotas.map(q => ({ ...q, count: 1 }))); setAltModalOpen(true); }}
                  disabled={altExtracting}
                  className="neu-btn-xs ml-auto mr-2"
                >
                  <RefreshCw size={12} className="inline mr-0.5" />继续抽取
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="neu-table w-full table-fixed">
                  <thead><tr><th className="text-center">专家</th><th className="text-center">专业</th><th className="text-center">职称</th><th className="text-center">公司</th><th className="text-center">部门</th><th className="text-center">联系方式</th><th className="text-center">来源</th><th className="text-center">状态</th></tr></thead>
                  <tbody>
                    {rows.length === 0 ? (
                      <tr><td colSpan={8} className="py-6 text-center text-xs text-[var(--muted-foreground)]">尚无候补专家——点击右上「继续抽取」按配额补抽（可选席位）</td></tr>
                    ) : rows.map(r => (
                      <tr key={r.key} title={r.reason}>
                        <td className="text-center"><span className="text-sm font-bold text-[var(--foreground)]">{r.name}</span></td>
                        <td className="text-center text-sm text-[var(--muted-foreground)]">{r.specialty}</td>
                        <td className="text-center text-xs text-[var(--muted-foreground)]">{r.title}</td>
                        <td className="text-center text-xs text-[var(--muted-foreground)]">{r.employer}</td>
                        <td className="text-center text-xs text-[var(--muted-foreground)]">{r.dept}</td>
                        <td className="text-center text-xs font-mono text-[var(--muted-foreground)]">{r.phone}</td>
                        <td className="text-center">{r.source}</td>
                        <td className="text-center">{r.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            );
          })()}

          {altExtracting ? (
            <div className="neu-table-card py-14 text-center">
              <RefreshCw size={26} className="animate-spin text-[var(--accent)] mx-auto mb-3" />
              <p className="text-sm font-bold text-[var(--foreground)]">AI 正在抽取候补专家…</p>
              <p className="text-xs text-[var(--muted-foreground)] mt-1">按专业配额抽取，自动排除已邀请专家</p>
            </div>
          ) : altPreview && altSelected.length > 0 ? (
            <>
              {/* AI 分析（统一表已承载本轮名单——此处仅留抽取逻辑说明） */}
              <div className="neu-table-card p-4">
                <div className="flex items-center gap-2 mb-2">
                  {altPreview.engine === 'deepseek' ? <Sparkles size={16} className="text-[var(--accent)]" /> : <ShieldCheck size={16} className="text-[var(--warning)]" />}
                  <h2 className="text-sm font-bold text-[var(--foreground)]">候补专家抽取结果</h2>
                  <span className={`inline-flex items-center rounded-[6px] px-1.5 py-0.5 text-[10px] font-bold shadow-[inset_0_0.5px_0_oklch(1_0_0/0.5)] ${altPreview.engine === 'deepseek' ? 'bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[var(--accent)]' : 'bg-[color-mix(in_oklch,var(--warning)_14%,transparent)] text-[var(--warning)]'}`}>{altPreview.engine === 'deepseek' ? 'AI' : '规则'}</span>
                </div>
                <p className="text-sm text-[var(--muted-foreground)] leading-relaxed">{altPreview.analysis}</p>
              </div>

              {/* 通知关键词（2026-10-29 用户裁定）：不在步骤 6 重复渲染编辑卡——直接沿用步骤 3
                  正选通知已填的同一组 state（续存修复后全程跟随不丢）；缺失时回步骤 3 补齐 */}

              {/* 通知渠道（适用于全部候补专家；电话渠道 2026-10-27 已下线） */}
              <div className="space-y-2">
                <span className="text-xs font-semibold text-[var(--muted-foreground)] block">通知渠道</span>
                <div className="flex flex-wrap gap-2">
                  {([{ key: 'sms', icon: MessageSquare, label: '短信通知' }] as const).map(ch => {
                    const active = (notifyChannelsByExpert.get(altSelected[0]?.userId || '') || ['sms']).includes(ch.key);
                    return (
                      <button key={ch.key} onClick={() => {
                        const current = new Set(notifyChannelsByExpert.get(altSelected[0]?.userId || '') || ['sms']);
                        if (current.has(ch.key)) current.delete(ch.key); else current.add(ch.key);
                        const updated = [...current];
                        const newMap = new Map(notifyChannelsByExpert);
                        for (const e of altSelected) newMap.set(e.userId, updated.length > 0 ? updated : ['sms']);
                        setNotifyChannelsByExpert(newMap);
                      }} className={`neu-tab px-3 py-1.5 text-xs font-bold ${active ? 'is-active' : ''}`}>
                        <ch.icon size={12} className="inline mr-1" />{ch.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 通知内容预览 */}
              <div className="neu-table-card p-4">
                <div className="flex items-center gap-2 mb-3">
                  <MessageSquare size={14} className="text-[var(--accent)]" />
                  <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">候补专家通知内容</span>
                </div>
                <div className="space-y-2 max-h-[400px] overflow-y-auto">
                  {altSelected.map(e => (
                    <div key={e.userId} className="rounded-xl bg-[var(--surface)] p-2 shadow-[inset_0_1px_0_oklch(1_0_0/0.4)]">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-xs font-bold text-[var(--foreground)]">{e.name}</span>
                        <StatusBadge tone="blue">{e.specialty}</StatusBadge>
                      </div>
                      <p className="rounded-lg px-3 py-2 text-xs leading-relaxed break-all" style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                        {renderMessageSegments(expertMessageSegments(e.name || '未知', null))}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between pt-4 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
                <button onClick={() => setStep(5)} className="neu-btn-soft"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg> 上一步：专家组确认</button>
                <div className="flex items-center gap-3">
                  {altSelected.length > 0 && altNotified ? (
                    <span className="inline-flex items-center gap-1.5 rounded-xl bg-[color-mix(in_oklch,var(--success)_12%,transparent)] px-4 py-2 text-sm font-bold text-[var(--success)] shadow-[inset_0_1px_0_oklch(1_0_0/0.5)]">
                      <Check size={15} strokeWidth={2.5} />已通知
                    </span>
                  ) : altSelected.length > 0 ? (
                    <>
                    <button onClick={async () => {
                      setAltNotifying(true);
                      try {
                        // 前置校验同正选口径（2026-10-29 补归属公司项——候补文案同样使用，此前漏检）
                        if (!openTimeDate || !openTimeTime) { toast.error('请先填写开标日期与时间'); return; }
                        if (!expertNotifyKeywords.company.trim()) { toast.error('请填写归属公司'); return; }
                        if (!expertNotifyKeywords.openLocation.trim()) { toast.error('请填写开标地点'); return; }
                        if (!expertNotifyKeywords.method.trim()) { toast.error('请填写采购方式'); return; }
                        const m = new Map(notifyMessages);
                        // F4（2026-12-03）+批次累加（2026-12-04）：只通知尚未入库的成员——
                        // 已入库者（早前批次已通知/已转正/已婉拒）不重复发短信（服务端另有硬闸兜底）
                        const altSubmit = altSelected.filter(e => !liveByUser.has(e.userId));
                        if (altSubmit.length < altSelected.length) {
                          toast.info(`已跳过 ${altSelected.length - altSubmit.length} 名已入库的候补（此前批次已通知）`);
                        }
                        if (altSubmit.length === 0) { toast.warning('候补名单中已无现任候补专家'); return; }
                        const tasks = altSubmit.map(e => {
                          const channels = (notifyChannelsByExpert.get(e.userId) || ['sms']).filter(c => c !== 'phone');
                          if (channels.length === 0) return null;
                          const msg = composeAltExpertMessage(e.name || '未知');
                          m.set(e.userId, msg);
                          return { eid: e.userId, msg, channels };
                        }).filter((x): x is { eid: string; msg: string; channels: string[] } => x !== null);
                        if (tasks.length === 0) { toast.warning('候补专家通知渠道未就绪'); return; }
                        updateMessages(m);
                        // 1. 写入 BidExpert 表（expertRole='候补'），开源确认面板/开标端可读
                        const altCandidates = altSubmit.map(e => ({ userId: e.userId, expertName: e.name, major: e.specialty }));
                        await confirmExtraction({ projectId: pid, experts: [], candidates: altCandidates, append: true, totalSeats });
                        // 2. 发送通知（候补文案无确认链接——noRsvpLink 抑制后端追加链接/刷新 token）
                        await Promise.allSettled(tasks.map(t => sendExtractionNotify({ projectId: pid, expertIds: [t.eid], channels: t.channels, message: t.msg, noRsvpLink: true })));
                        setAltNotified(true);
                        // 3. 写入补选历史
                        const altRoundNo = reHistory.length + 1;
                        setReHistory(prev => [...prev, {
                          roundNo: altRoundNo,
                          preview: altPreview,
                          selected: [...altSubmit],
                          alternatives: [],
                          expertIds: altSubmit.map(e => e.userId),
                          confirmed: true,
                          notified: true,
                          isAlt: true,
                        }]);
                        toast.success(`候补通知已发送（${tasks.length} 名专家）`);
                        // 回拉邀请数据：待通知行即时转为在册行（统一表内不再挂「待通知」）
                        try { setInvitationData(await getProjectInvitations(pid)); } catch { /* 回拉失败由轮询兜底 */ }
                      } catch (e: any) { toast.error(userFacingMessage(e, '发送失败')); }
                      setAltNotifying(false);
                    }} disabled={altNotifying} className="neu-btn-soft is-success">
                      {altNotifying ? '发送中…' : '通知候补专家'}
                    </button>
                    </>
                  ) : null}
                </div>
              </div>
            </>
          ) : altExhausted ? (
            /* 候补池枯竭软空态（2026-10-20 用户裁定：允许没有候补专家）——不算错误，可维护专家后重试 */
            <div className="neu-table-card py-10 px-6 text-center">
              <Info size={22} strokeWidth={1.9} className="mx-auto mb-3 text-[var(--muted-foreground)]" />
              <p className="text-sm font-bold text-[var(--foreground)]">专家库已无可抽候补专家，本次不设候补</p>
              <p className="mx-auto mt-1.5 max-w-[480px] text-xs leading-relaxed text-[var(--muted-foreground)]">可用专家均已被本项目占用、列入预排除或不符合配额条件。候补为可选席位，不影响评标委员会组建与后续流程；如需候补，可先在「专家管理」维护可用专家后重试。</p>
              <button onClick={() => { setAltExhausted(false); setAltQuotas(quotas.map(q => ({ ...q, count: 1 }))); setAltModalOpen(true); }} disabled={altExtracting} className="neu-btn-soft mt-4 mx-auto"><RefreshCw size={13} className="inline mr-1" />调整配额再试</button>
            </div>
          ) : null}
        </div>
      )}

      {/* 候补配额弹窗：先配额再抽取（与补选同思路，2026-10-20 用户口径）——配额在弹窗内完成，结果回页面展示 */}
      {/* 抽取配置确认（2026-12-25 用户裁定）：人数/需求方代表/专业配置 三项核对，确认后才发起抽取 */}
      {confirmCfg && (
        <Modal open onClose={() => setConfirmCfg(null)} size="md"
          icon={<ListChecks size={14} strokeWidth={1.9} className="text-[var(--accent)]" />}
          title="确认抽取配置"
          description="请核对以下配置，确认后开始抽取"
          footer={
            <>
              <button type="button" onClick={() => setConfirmCfg(null)} className="neu-btn-soft !h-9 !text-[13px]">返回检查</button>
              <button type="button" onClick={() => { void runConfirmed(); }} className="neu-btn-primary is-water !h-[38px] !px-5 !text-[13px]">确认抽取</button>
            </>
          }
        >
          <div className="space-y-3">
            <div className="grid grid-cols-[84px_1fr] items-start gap-x-3 gap-y-2 rounded-[12px] px-4 py-3 text-[13px]"
              style={{ background: 'color-mix(in oklch, var(--accent-soft, var(--accent)) 10%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
              <span className="pt-0.5 text-[11px] font-bold tracking-wide text-[var(--muted-foreground)]">人数</span>
              <span className="font-semibold text-[var(--foreground)]">
                共 {confirmCfg.totalNeeded} 人（评标委员会 {expertSeats} 席）
              </span>
              <span className="pt-0.5 text-[11px] font-bold tracking-wide text-[var(--muted-foreground)]">需求方代表</span>
              <span className="text-[var(--foreground)]">{confirmCfg.repLine}</span>
              <span className="pt-0.5 text-[11px] font-bold tracking-wide text-[var(--muted-foreground)]">专业配置</span>
              <span className="flex flex-col gap-1.5">
                {confirmCfg.quotaRows.map((r, i) => (
                  <span key={i} className="inline-flex items-baseline gap-2">
                    <span className="font-semibold text-[var(--foreground)]">{r.count} 人</span>
                    <span className="text-[var(--foreground)]">{r.specs}</span>
                    <span className="text-[11px] text-[var(--muted-foreground)]">公司 {r.companies}</span>
                  </span>
                ))}
                {confirmCfg.quotaRows.length === 0 && <span className="text-[var(--muted-foreground)]">未配置配额（智能分配）</span>}
              </span>
            </div>
          </div>
        </Modal>
      )}

      {altQuotas !== null && altModalOpen && (
        <Modal open onClose={() => { if (!altExtracting) setAltModalOpen(false); }} size="lg"
          title={<span className="flex items-center gap-2"><UsersRound size={15} className="text-[var(--accent)]" />候补配额 · 共 {altQuotas.reduce((s, q) => s + q.count, 0)} 人</span>}
          description="配置候补配额并抽取，已邀请专家自动排除"
        >
          {altExtracting ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16">
              <RefreshCw size={26} className="animate-spin text-[var(--accent)]" />
              <p className="text-sm font-bold text-[var(--foreground)]">AI 正在抽取候补专家…</p>
              <p className="text-xs text-[var(--muted-foreground)] mt-1">按配置配额抽取，自动排除已邀请专家</p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] px-3 py-2 text-xs text-[var(--muted-foreground)]">
                默认沿用步骤1配额（每行 1 席），可手动调整公司/专业/人数后开始抽取；同公司同专业不足时按优先级补位（同公司其他专业 → 其他公司）
              </div>
              <div className="space-y-1.5">
                {altQuotas.map((q, qi) => (
                <div key={qi} className="flex flex-wrap items-center gap-2">
                  <span className="h-8 w-1 shrink-0 self-center rounded-full" style={{ backgroundColor: companyColor(companies.find(c => c.id === (q.companyIds ?? [])[0])?.name ?? '') }} title={(q.companyIds ?? []).map(id => companies.find(c => c.id === id)?.name).filter(Boolean).join('、') || '不限公司'} />
                  <QuotaMultiSelect
                    className="min-w-[150px] flex-1"
                    options={companies.map(c => ({ value: c.id, label: c.id === myCompanyId ? `${c.name}（本公司）` : c.name }))}
                    selected={q.companyIds ?? []}
                    onChange={list => setAltQuotas(prev => prev!.map((x, i) => i === qi ? { ...x, companyIds: list } : x))}
                    placeholder="不限公司"
                    title="公司（可多选）：本配额从所选公司并集的专家库抽取；清空=不限公司"
                  />
                  <QuotaMultiSelect
                    className="min-w-[150px] flex-1"
                    options={rowSpecOptions(q.companyIds ?? []).map(s => { const n = rowSpecCount(q.companyIds ?? [], s); return { value: s, label: s, hint: n > 0 ? `${n}人·库内` : undefined }; })}
                    selected={quotaSpecsOf(q)}
                    onChange={list => setAltQuotas(prev => prev!.map((x, i) => i === qi ? { ...x, specialties: list } : x))}
                    placeholder="专业不限"
                    title="专业（可多选，名额按所选的几个专业合并计算）；清空表示专业不限"
                  />
                  <div className="flex items-center gap-1">
                    <button onClick={() => setAltQuotas(prev => prev!.map((x, i) => i === qi ? { ...x, count: x.count > 0 ? x.count - 1 : 0 } : x))} className="neu-btn-xs">−</button>
                    <span className="w-8 text-center text-sm font-extrabold tabular-nums text-[var(--foreground)]">{q.count}</span>
                    <button onClick={() => setAltQuotas(prev => prev!.map((x, i) => i === qi ? { ...x, count: x.count + 1 } : x))} className="neu-btn-xs">+</button>
                  </div>
                  <button onClick={() => setAltQuotas(prev => prev!.filter((_, i) => i !== qi))} className="neu-btn-xs is-danger">×</button>
                </div>
                ))}
                <button onClick={() => setAltQuotas(prev => [...(prev ?? []), { specialties: [], count: 1, companyIds: [] }])} className="neu-btn-xs"><Plus size={12} />添加专业</button>
              </div>
              <div className="flex items-center gap-2 pt-3 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
                <span className="flex-1 text-[11px] text-[var(--muted-foreground)]">抽出结果将在页面展示；候补不入库，仅通知备选</span>
                <button onClick={extractAlternates} disabled={altExtracting} className="neu-btn-soft is-info"><Search size={14} className="inline mr-1" />开始抽取候补</button>
              </div>
            </div>
          )}
        </Modal>
      )}

      {/* 补选弹窗：抽取 → 审核 → 一键通知，闭环后写入历史 */}
      {reDraft && reModalOpen && (
        <Modal open onClose={() => { if (reDraft.phase !== 'extracting' && reDraft.phase !== 'sending') closeReModal(); }} size="lg"
          title={<span className="flex items-center gap-2"><RefreshCw size={15} className="text-[var(--accent)]" />第{reDraft.roundNo}次补选</span>}
          description="补选专家抽取 · 审核 · 一键通知"
        >
          {reDraft.phase === 'extracting' ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16">
              <RefreshCw size={26} className="animate-spin text-[var(--accent)]" />
              <p className="text-sm font-bold text-[var(--foreground)]">{reDraft.quotas.length > 0 ? 'AI 正在抽取补选专家…' : 'AI 正在分析项目，推荐补选专业…'}</p>
            </div>
          ) : reDraft.phase === 'configuring' ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] px-3 py-2 text-xs text-[var(--muted-foreground)]">
                缺 {reShortfall} 席，默认按已拒绝专家的公司分组（同公司合并为一行、不同公司单列），可手动调整后开始抽取 · 已配 {reQuotaSum}/{reShortfall}
              </div>
              <div className="space-y-2">
                {reDraft.quotas.map((q, qi) => (
                <div key={qi} className="flex flex-wrap items-center gap-2">
                  {/* 公司色标 + 公司列（2026-10-20 用户口径：补选配置行需显示公司）——普通行可改（同步骤1），
                      需求方代表限定行公司为限定条件（employer+department）只读展示 */}
                  <span className="h-8 w-1 shrink-0 self-center rounded-full" style={{ backgroundColor: companyColor(q.employer ?? companies.find(c => c.id === (q.companyIds ?? [])[0])?.name ?? '') }} title={q.employer ?? ((q.companyIds ?? []).map(id => companies.find(c => c.id === id)?.name).filter(Boolean).join('、') || '不限公司')} />
                  {q.employer ? (
                    <span className="min-w-[150px] flex-1 truncate rounded-[9px] bg-[color-mix(in_oklch,var(--accent)_6%,transparent)] px-2.5 py-2 text-xs font-semibold text-[var(--foreground)]" title={`需求方代表限定：${q.employer}${q.department ? ` · ${q.department}` : ''}`}>{q.employer}{q.department ? ` · ${q.department}` : ''}</span>
                  ) : (
                    <QuotaMultiSelect
                      className="min-w-[150px] flex-1"
                      options={companies.map(c => ({ value: c.id, label: c.id === myCompanyId ? `${c.name}（本公司）` : c.name }))}
                      selected={q.companyIds ?? []}
                      onChange={list => updateDraft({ quotas: reDraft.quotas.map((x, i) => i === qi ? { ...x, companyIds: list } : x) })}
                      placeholder="不限公司"
                      title="公司（可多选）：本配额从所选公司并集的专家库抽取；清空=不限公司"
                    />
                  )}
                  <QuotaMultiSelect
                    className="min-w-[150px] flex-1"
                    options={rowSpecOptions(q.companyIds ?? []).map(s => { const n = rowSpecCount(q.companyIds ?? [], s); return { value: s, label: s, hint: n > 0 ? `${n}人·库内` : undefined }; })}
                    selected={quotaSpecsOf(q)}
                    onChange={list => updateDraft({ quotas: reDraft.quotas.map((x, i) => i === qi ? { ...x, specialties: list } : x) })}
                    placeholder="选择专业"
                    title="专业（可多选，名额按所选的几个专业合并计算）"
                  />
                  <div className="flex items-center gap-1">
                    <button onClick={() => updateDraft({ quotas: reDraft.quotas.map((x, i) => i === qi ? { ...x, count: x.count > 0 ? x.count - 1 : 0 } : x) })} className="neu-btn-xs">−</button>
                    <span className="w-8 text-center text-sm font-extrabold tabular-nums text-[var(--foreground)]">{q.count}</span>
                    <button onClick={() => updateDraft({ quotas: reDraft.quotas.map((x, i) => i === qi ? { ...x, count: x.count + 1 } : x) })} disabled={reQuotaSum >= reShortfall} title={reQuotaSum >= reShortfall ? `最多补 ${reShortfall} 席（缺口）` : undefined} className="neu-btn-xs">+</button>
                  </div>
                  <button onClick={() => updateDraft({ quotas: reDraft.quotas.filter((_, i) => i !== qi) })} className="neu-btn-xs is-danger">×</button>
                </div>
                ))}
                <button onClick={() => updateDraft({ quotas: [...reDraft.quotas, { specialties: [], count: 1, companyIds: [] }] })} disabled={reQuotaSum >= reShortfall} title={reQuotaSum >= reShortfall ? `最多补 ${reShortfall} 席（缺口）` : undefined} className="neu-btn-xs"><Plus size={12} />添加专业</button>
              </div>
              {reShortfallSpecs.length > 0 && (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-3 py-2 text-xs text-[var(--warning)] flex items-center gap-2">
                  <AlertTriangle size={14} />{reShortfallSpecs.join('、')}池内可用专家不足，请调整后重试
                </div>
              )}
              <div className="flex justify-end pt-2 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
                <button onClick={extractReDraft} disabled={!reDraft.quotas.some(q => q.count > 0)} className="neu-btn-soft is-info">
                  <Search size={14} className="inline mr-1" />开始抽取
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {reDraft.preview && (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] p-3">
                  <div className="flex items-center gap-2 mb-1">
                    {reDraft.preview.engine === 'deepseek' ? <Sparkles size={14} className="text-[var(--accent)]" /> : <ShieldCheck size={14} className="text-[var(--warning)]" />}
                    <span className="text-xs font-bold">{reDraft.preview.engine === 'deepseek' ? 'AI 评标委员会分析' : '规则引擎组建'}</span>
                  </div>
                  <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">{reDraft.preview.analysis}</p>
                </div>
              )}

              <div className="neu-table-card p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">补选专家 · {reDraft.selected.length} 人{reDraft.confirmed ? '（已确认入库）' : '（确认后入库）'}</span>
                </div>
                {reDraft.selected.length === 0 ? (
                    <p className="text-xs text-[var(--muted-foreground)] text-center py-4">无补选专家</p>
                ) : reDraft.selected.map((s, i) => (
                  <div key={s.userId} className={`flex items-start gap-3 ${i > 0 ? 'border-t border-[color-mix(in_oklch,var(--muted-foreground)_8%,transparent)] mt-2 pt-2' : 'mt-2'}`}>
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-xs font-extrabold text-white">{i + 1}</span>
                    <div className="min-w-0 flex-1"><div className="flex items-center gap-2 flex-wrap"><span className="text-sm font-bold text-[var(--foreground)]">{s.name}</span><StatusBadge tone="blue">{fmtExpertSpecialty(s.userId, s.specialty)}</StatusBadge>{s.evaluationLevel && <StatusBadge tone={s.evaluationLevel === 'A' ? 'green' : s.evaluationLevel === 'B' ? 'blue' : s.evaluationLevel === 'D' ? 'orange' : s.evaluationLevel === 'E' ? 'red' : 'gray'}>{s.evaluationLevel}</StatusBadge>}</div><p className="text-[11px] text-[var(--muted-foreground)] mt-0.5">公司：{s.employer || '—'} · 职称：{s.title || '—'}</p></div>
                  </div>
                ))}
              </div>

              {reDraft.confirmed && reDraft.notified && (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--success)_10%,transparent)] px-3 py-2 text-xs font-bold text-[var(--success)] flex items-center gap-2">
                  <Check size={14} />已确认入库并通知 {reDraft.expertIds.length} 名专家，专家回复可在步骤4「补选历史」查看
                </div>
              )}

              {/* 通知关键词（2026-10-29）：一键通知的硬校验四项在弹窗内就地可改——与正选/候补共用 state */}
              {reDraft.confirmed && !reDraft.notified && (
                <div className="rounded-xl bg-[color-mix(in_oklch,var(--accent)_4%,transparent)] p-3">
                  <div className="flex items-center gap-2 mb-3">
                    <MapPin size={13} className="text-[var(--accent)]" />
                    <span className="text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">通知关键词（与正选通知共用，缺失项在此补齐）</span>
                  </div>
                  <NotifyKeywordsEditor
                    openTimeDate={openTimeDate} openTimeTime={openTimeTime}
                    onOpenTimeChange={(d, t) => { setOpenTimeDate(d); setOpenTimeTime(t); }}
                    keywords={expertNotifyKeywords}
                    onKeywordsChange={setExpertNotifyKeywords}
                    placeOptions={openPlaceOptions}
                  />
                </div>
              )}

              <div className="flex items-center gap-2 pt-3 border-t border-[color-mix(in_oklch,var(--muted-foreground)_10%,transparent)]">
                <span className="flex-1 text-[11px] text-[var(--muted-foreground)]">{!reDraft.confirmed ? '名单以抽取结果为准，确认后追加入库（不影响已确认专家）' : !reDraft.notified ? '通知内容默认复用步骤3模板' : '本轮补选已完成'}</span>
                <div className="flex items-center gap-2">
                  {!reDraft.confirmed ? (
                    /* 2026-11-09 用户裁定：补选不提供自主选择（添加/替换/移除）与重新抽取，抽取结果仅确认 */
                    <button onClick={confirmReDraft} disabled={confirming || reDraft.selected.length === 0} className="neu-btn-soft is-success">
                      <Check size={14} />{confirming ? '确认中…' : `确认补选专家（${reDraft.selected.length} 人）`}
                    </button>
                  ) : !reDraft.notified ? (
                    <>
                      <button onClick={() => setShowReNotifyPreview(v => !v)} className="neu-btn-soft">
                        <FileText size={14} className="inline mr-1" />通知内容
                      </button>
                      <button onClick={sendReDraftNotify} disabled={notifying} className="neu-btn-soft is-info">
                        {notifying ? <><RefreshCw size={14} className="animate-spin inline mr-1" />通知中…</> : <><Send size={14} className="inline mr-1" />一键通知</>}
                      </button>
                    </>
                  ) : (
                    <button onClick={closeReModal} className="neu-btn-soft is-success">
                      <Check size={14} />完成
                    </button>
                  )}
                </div>
              </div>
              {/* 通知内容预览（展开时显示，同步派生模板，不调 API） */}
              {showReNotifyPreview && reDraft.confirmed && !reDraft.notified && (() => {
                const tplExpert = step4Experts[0];
                const tplMsg = tplExpert ? (notifyMessages.get(tplExpert.userId) || '') : '';
                if (!tplMsg) return <div className="mt-3 text-xs text-[var(--muted-foreground)]">步骤3「确认通知」尚未生成通知内容，请先返回步骤3</div>;
                const tplName = tplExpert?.name || '';
                const nameRe = tplName ? new RegExp(tplName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') : null;
                return (
                <div className="mt-3 space-y-2 max-h-[300px] overflow-y-auto">
                  {reDraft.selected.map(e => {
                    let content = tplMsg;
                    if (nameRe) content = content.replace(nameRe, e.name);
                    const eLink = rsvpLinks[e.userId];
                    if (eLink) {
                      // 把模板消息中所有 http/https 链接替换为该专家的 RSVP 链接
                      content = content.replace(/https?:\/\/\S+/g, eLink);
                      content = content.replace(/\{RSVP_LINK\}/g, eLink);
                    }
                    return (
                      <div key={e.userId} className="rounded-xl bg-[var(--surface)] p-2 shadow-[inset_0_1px_0_oklch(1_0_0/0.4)]">
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-xs font-bold text-[var(--foreground)]">{e.name}</span>
                          <StatusBadge tone="blue">{e.specialty}</StatusBadge>
                        </div>
                        <textarea readOnly value={content} className="neu-input text-xs w-full min-h-[80px] resize-none bg-transparent opacity-90" rows={4} />
                      </div>
                    );
                  })}
                </div>
                );
              })()}
            </div>
          )}
        </Modal>
      )}

      {/* 抽取历史弹窗 */}
      {showHistory && (
        <Modal
          open
          onClose={() => setShowHistory(false)}
          size="lg"
          title={
            <span className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 items-center justify-center rounded-[10px] shadow-[inset_2px_2px_5px_oklch(0.55_0.03_258/0.12),inset_-2px_-2px_5px_oklch(1_0_0/0.55)]">
                <Clock size={15} className="text-[var(--accent)]" />
              </span>
              抽取历史
            </span>
          }
          description="全部项目的专家组抽取与组建记录"
        >
          {/* 内容区 */}
          {historyLoading ? (
            <div className="flex items-center justify-center gap-2 py-14 text-sm font-bold text-[var(--accent)]">
              <RefreshCw size={14} className="animate-spin" />加载中…
            </div>
          ) : !historyData || historyData.items.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-14">
              <FileText size={36} className="text-[var(--muted-foreground)]/40" />
              <p className="text-sm text-[var(--muted-foreground)]">暂无抽取记录</p>
              <p className="text-[11px] text-[var(--muted-foreground)]/60">确认专家抽取后将自动记录于此</p>
            </div>
          ) : (
            <>
              <div className="space-y-2">
                {historyData.items.map((item: any) => {
                  const d = item.details || {};
                  const time = new Date(item.createdAt).toLocaleString('zh-CN', {
                    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
                  });
                  return (
                    <div
                      key={item.id}
                      className="rounded-[14px] bg-[color-mix(in_oklch,var(--surface)_70%,transparent)] px-4 py-3
                        shadow-[inset_0_1px_0_oklch(1_0_0/0.65),1.5px_1.5px_3px_oklch(0.55_0.03_258/0.08),-1px_-1px_2.5px_oklch(1_0_0/0.8)]
                        hover:shadow-[inset_0_1px_0_oklch(1_0_0/0.75),2.5px_2.5px_5px_oklch(0.55_0.03_258/0.12),-1.5px_-1.5px_4px_oklch(1_0_0/0.88)]
                        transition-all duration-300 ease-out"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          {/* 第一行：项目名 + 时间 */}
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[13px] font-bold text-[var(--foreground)] truncate">
                              {d.projectName || '采购项目'}
                            </span>
                            <span className="text-[10px] tabular-nums text-[var(--muted-foreground)] shrink-0">
                              {time}
                            </span>
                          </div>
                          {/* 第二行：操作人 + 专家数 */}
                          <div className="flex items-center gap-3 text-[11px] text-[var(--muted-foreground)]">
                            <span className="inline-flex items-center gap-1">
                              <UserCircle size={12} className="text-[var(--muted-foreground)]/60" />
                              {item.user?.displayName || '系统'}
                            </span>
                            <span>组建专家组 {d.expertCount ?? (Array.isArray(d.experts) ? d.experts.length : 0)} 人</span>
                          </div>
                          {/* 第三行：专家名单 */}
                          {Array.isArray(d.experts) && d.experts.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {d.experts.map((ex: any, ei: number) => (
                                <span
                                  key={ei}
                                  className={`inline-flex items-center rounded-[7px] px-2 py-0.5 text-[10px] font-medium
                                    shadow-[inset_0_0.5px_0_oklch(1_0_0/0.5),0.5px_0.5px_1.5px_oklch(0.55_0.03_258/0.06)]
                                    ${ex.isLead ? 'bg-[color-mix(in_oklch,var(--accent)_12%,transparent)] text-[var(--accent)]' : 'text-[var(--foreground)] bg-[color-mix(in_oklch,var(--surface)_50%,transparent)]'}`}
                                >
                                  {ex.name}
                                  <span className="ml-1 text-[var(--muted-foreground)]/70">{ex.major}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <button
                          onClick={() => item.resourceId && openRetrospect(item.resourceId)}
                          disabled={!item.resourceId}
                          className="neu-btn-xs shrink-0"
                          title={item.resourceId ? '对本次抽取做质量复盘' : '该记录缺少项目关联，无法复盘'}
                        >
                          <ClipboardList size={12} />复盘
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 分页 */}
              {historyData.total > historyData.pageSize && (
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--muted-foreground)] tabular-nums">
                    共 {historyData.total} 条 · 第 {historyData.page}/{Math.ceil(historyData.total / historyData.pageSize)} 页
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      onClick={() => openHistory(historyPage - 1)}
                      disabled={historyPage <= 1}
                      className="neu-btn-xs"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
                    </button>
                    <button
                      onClick={() => openHistory(historyPage + 1)}
                      disabled={historyPage >= Math.ceil(historyData.total / historyData.pageSize)}
                      className="neu-btn-xs"
                    >
                       <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </Modal>
      )}

      {retrospect && (
        <Modal
          open
          onClose={() => setRetrospect(null)}
          size="md"
          title={
            <span className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 items-center justify-center rounded-[10px] shadow-[inset_2px_2px_5px_oklch(0.55_0.03_258/0.12),inset_-2px_-2px_5px_oklch(1_0_0/0.55)]">
                <ClipboardList size={15} className="text-[var(--accent)]" />
              </span>
              抽取质量复盘
            </span>
          }
          description={retrospect.data ? retrospect.data.summary.projectName : '回顾专家组构成与履职表现'}
        >
          {retrospect.loading || !retrospect.data ? (
            <div className="flex items-center justify-center gap-2 py-14 text-sm font-bold text-[var(--accent)]">
              <RefreshCw size={14} className="animate-spin" />正在生成复盘…
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-2">
                {([
                  ['专家总数', retrospect.data.summary.total],
                  ['平均进度', `${retrospect.data.summary.avgProgress}%`],
                  ['拒绝人数', retrospect.data.summary.declined],
                ] as [string, string | number][]).map(([label, value]) => (
                  <div key={label} className="rounded-[12px] bg-[color-mix(in_oklch,var(--surface)_70%,transparent)] px-3 py-2.5 shadow-[inset_0_1px_0_oklch(1_0_0/0.65),1.5px_1.5px_3px_oklch(0.55_0.03_258/0.08),-1px_-1px_2.5px_oklch(1_0_0/0.8)]">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--muted-foreground)]">{label}</div>
                    <div className="text-[1.3rem] font-black tabular-nums text-[var(--foreground)]">{value}</div>
                  </div>
                ))}
              </div>
              <div className="rounded-[12px] bg-[color-mix(in_oklch,var(--surface)_55%,transparent)] p-3.5 shadow-[inset_0_1px_0_oklch(1_0_0/0.6),1px_1px_2.5px_oklch(0.55_0.03_258/0.07),-1px_-1px_2px_oklch(1_0_0/0.75)]">
                <div className="mb-1.5 text-xs font-bold tracking-[0.06em] uppercase text-[var(--muted-foreground)]">复盘总结{retrospect.data.aiSummary ? '（AI）' : '（规则）'}</div>
                <p className="text-sm leading-relaxed text-[var(--foreground)]">
                  {retrospect.data.aiSummary || `本项目共组建 ${retrospect.data.summary.total} 人专家组（正选 ${retrospect.data.summary.regular}、候补 ${retrospect.data.summary.alternative}），平均完成进度 ${retrospect.data.summary.avgProgress}%。`}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {retrospect.data.experts.map((e, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-[7px] bg-[color-mix(in_oklch,var(--surface)_50%,transparent)] px-2 py-0.5 text-[10px] font-medium text-[var(--foreground)] shadow-[inset_0_0.5px_0_oklch(1_0_0/0.5),0.5px_0.5px_1.5px_oklch(0.55_0.03_258/0.06)]">
                    {e.name}
                    <span className="text-[var(--muted-foreground)]/70">{e.role}·{e.major}·进度{e.progress}%{e.latestEvalLevel ? `·${e.latestEvalLevel}级` : ''}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </Modal>
      )}

      {/* 专家邀请代回应/代变更弹窗（2026-10-21 口径统一：替代原「确认参加/无法参加」无痕直改） */}
      {exProxy && (
        <Modal
          open
          onClose={() => { if (!exProxyBusy) setExProxy(null); }}
          closeOnBackdrop={!exProxyBusy}
          closeOnEsc={!exProxyBusy}
          size="md"
          title={
            <span className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border text-[var(--warning)]"
                style={{ borderColor: 'color-mix(in oklch, var(--warning) 25%, transparent)', background: 'color-mix(in oklch, var(--warning) 10%, transparent)' }}>
                <ShieldCheck size={16} />
              </span>
              {exProxy.current === 'pending' ? '经办人代回应专家邀请' : '经办人代为变更专家邀请'}
            </span>
          }
          description={`${exProxy.name}（${exProxy.role}） · 当前${exProxy.current === 'pending' ? (exProxy.role === '候补' ? '待命' : '待回复') : exProxy.current === 'confirmed' ? '确认参加' : '已拒绝'}`}
          footer={
            <>
              <button onClick={() => setExProxy(null)} disabled={exProxyBusy} className="neu-btn-soft !h-9 !text-[13px] disabled:opacity-40">取消</button>
              <button onClick={() => void submitExProxy()} disabled={exProxyBusy} className="neu-btn-primary !h-9 !text-[13px] disabled:opacity-50">
                {exProxyBusy && <Loader2 size={14} className="animate-spin" />}
                {exProxy.target === 'confirmed' ? '确认代为确认参加' : '确认代为拒绝'}
              </button>
            </>
          }
        >
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-[12px] px-4 py-3"
              style={{ background: 'oklch(1 0 0 / 0.45)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
              <span className="text-[12px] font-semibold"
                style={{ color: exProxy.current === 'confirmed' ? 'var(--success)' : exProxy.current === 'declined' ? 'var(--danger)' : 'var(--muted-foreground)' }}>
                {exProxy.current === 'pending' ? (exProxy.role === '候补' ? '待命' : '待回复') : exProxy.current === 'confirmed' ? '确认参加' : '已拒绝'}
              </span>
              <span className="text-[var(--muted-foreground)]">→</span>
              <span className="text-[12px] font-bold" style={{ color: exProxy.target === 'confirmed' ? 'var(--success)' : 'var(--danger)' }}>
                {exProxy.target === 'confirmed' ? '确认参加' : '拒绝参加'}
              </span>
            </div>
            {exProxy.current === 'confirmed' && exProxy.target === 'declined' && (
              <div className="rounded-[12px] px-4 py-3 text-[11px] leading-5"
                style={{ background: 'color-mix(in oklch, var(--warning) 9%, transparent)', color: 'var(--foreground)' }}>
                该专家已确认参加。代为变更为「拒绝」后：系统将<b>站内信通知专家本人</b>（含理由与操作人）、
                邀请轨迹留痕，其席位随之空出（可补选或替换）。请确认已与专家充分沟通。
              </div>
            )}
            {exProxy.role === '候补' && exProxy.target === 'declined' && (
              <div className="rounded-[12px] px-4 py-3 text-[11px] leading-5"
                style={{ background: 'color-mix(in oklch, var(--warning) 9%, transparent)', color: 'var(--foreground)' }}>
                候补专家无需确认回复——此操作仅登记其<b>已拒绝</b>：该候补不再可被替换/递补选中，轨迹留痕。
              </div>
            )}
            <div>
              <label className="text-[11px] font-bold text-[var(--foreground)] mb-1.5 block">
                代回应理由 <span className="text-[var(--danger)]">*</span>
                <span className="ml-1.5 font-normal text-[var(--muted-foreground)]">必填，至少 5 个字，提交后展示并留痕</span>
              </label>
              <textarea
                value={exProxyReason}
                onChange={(ev) => setExProxyReason(ev.target.value)}
                rows={3}
                maxLength={500}
                disabled={exProxyBusy}
                placeholder={exProxy.target === 'confirmed' ? '如：电话核实专家档期，对方口头确认参加评审…' : '如：电话核实档期冲突无法出席 / 健康原因请假，取消邀请…'}
                className="neu-input w-full resize-none text-[13px]"
              />
              <div className="mt-1 text-right text-[10px] tabular-nums text-[var(--muted-foreground)]">{exProxyReason.trim().length} / 500</div>
            </div>
          </div>
        </Modal>
      )}

      {/* 选用理由查看弹窗（确认表「选用理由」列按钮唤起——理由长文不入表） */}
      {/* 手动录入需求方代表（2026-11-05）：库外人员建临时专家账号——确认抽取入组后可登录 :3006，项目终态自动失效。
          2026-11-17 弹窗规范 A 版 + 表单内容范式：图标井头部（Modal icon/title/description）、
          临时账号口径入 warning 淡底警示条、输入回归 workbench-input 标准 40px、底栏走 Modal footer（38px 等高） */}
      {extRepOpen && (
        <Modal
          open
          onClose={() => setExtRepOpen(false)}
          size="lg"
          icon={<UserRoundPlus size={14} />}
          title="手动录入需求方代表"
          description="库外人员创建临时专家账号，确认抽取入组后生效"
          footer={
            <>
              <button onClick={() => setExtRepOpen(false)} className="neu-btn-soft">取消</button>
              <button onClick={() => void submitExtRep()} disabled={extRepSaving} className="neu-btn-primary !h-[38px] gap-1.5">
                {extRepSaving ? <Loader2 size={14} className="animate-spin" /> : null}
                {extRepSaving ? '创建中…' : '创建临时账号'}
              </button>
            </>
          }
        >
          {/* 影响面提示（表单范式 #5）：临时账号口径——warning 淡底条 + 关键词加粗，不用裸灰字 */}
          <div className="flex items-start gap-2 rounded-[10px] bg-[color-mix(in_oklch,var(--warning)_8%,transparent)] px-3 py-2.5">
            <Info size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" />
            <p className="text-xs leading-5 text-[var(--foreground)]">
              登录名为<strong>专家姓名</strong>、初始密码为<strong>身份证号</strong>（与专家注册同口径），仅本项目评标期间可登录专家门户；项目结束、归档或流标后账号<strong>自动失效</strong>。
            </p>
          </div>

          {/* 五节表单（2026-11-17 用户裁定）：信息与分节均采用专家注册同款——fieldset/legend/Step 序号 */}
          <fieldset>
            <legend className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><EXT_REP_STEP n={1} />基本信息</legend>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">专家姓名 <span className="text-[var(--danger)]">*</span></span>
                <input value={extRepForm.name} onChange={e => setExtRepForm(p => ({ ...p, name: e.target.value }))} placeholder="真实姓名" className="workbench-input w-full" />
              </label>
              {/* 右列凭证说明（与专家录入①同构占位，双列边缘对齐不断行） */}
              <div className="flex items-end pb-1 text-[10px] leading-relaxed text-[var(--muted-foreground)]/70">登录凭证自动生成：账号=姓名，初始密码=身份证号</div>
            </div>
          </fieldset>
          <hr className="wb-section-rule" />

          <fieldset>
            <legend className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><EXT_REP_STEP n={2} />专业资质</legend>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">专业 <span className="text-[var(--danger)]">*</span></span>
                <TypeaheadCombobox value={extRepForm.specialty} onChange={v => setExtRepForm(p => ({ ...p, specialty: v }))} options={extRepSpecialties} allowCustom placeholder="输入或选择专业" emptyText="无匹配专业" />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">职称 <span className="text-[var(--danger)]">*</span></span>
                <TypeaheadCombobox value={extRepForm.title} onChange={v => setExtRepForm(p => ({ ...p, title: v }))} options={[...EXPERT_TITLES]} allowCustom placeholder="输入或选择职称" emptyText="无匹配职称" />
              </label>
              <div className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">工作单位 <span className="text-[var(--danger)]">*</span></span>
                <UnitSearchSelect value={extRepForm.employer} onChange={handleExtRepEmployerChange} />
              </div>
              <div className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">所属部门 <span className="text-[var(--danger)]">*</span></span>
                <TypeaheadCombobox
                  value={extRepForm.departmentName}
                  onChange={v => setExtRepForm(p => ({ ...p, departmentName: v }))}
                  options={extRepDepartments}
                  allowCustom
                  placeholder="选择或输入部门"
                  emptyText={extRepForm.employer.trim() ? '该公司暂无部门记录，可直接输入' : '请先选择工作单位，或直接输入部门'}
                  customHint="直接使用"
                  triggerClassName="!h-[40px]"
                />
              </div>
              <label className="space-y-1 md:col-span-2">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">执业资格</span>
                <input value={extRepForm.qualifications} onChange={e => setExtRepForm(p => ({ ...p, qualifications: e.target.value }))} list="ext-rep-qual-list" placeholder="如 一级建造师、监理工程师（顿号分隔）" className="workbench-input w-full" />
                <datalist id="ext-rep-qual-list">{EXPERT_QUALIFICATIONS.map(q => <option key={q} value={q} />)}</datalist>
              </label>
            </div>
          </fieldset>
          <hr className="wb-section-rule" />

          <fieldset>
            <legend className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><EXT_REP_STEP n={3} />联系信息</legend>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">手机号 <span className="text-[var(--danger)]">*</span></span>
                <input value={extRepForm.phone} onChange={e => setExtRepForm(p => ({ ...p, phone: e.target.value }))} placeholder="11 位，通知触达用" className="workbench-input w-full" />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">电子邮箱 <span className="text-[var(--danger)]">*</span></span>
                <input value={extRepForm.email} onChange={e => setExtRepForm(p => ({ ...p, email: e.target.value }))} placeholder="example@domain.com" className="workbench-input w-full" />
              </label>
              <label className="space-y-1 md:col-span-2">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">身份证号 <span className="text-[var(--danger)]">*</span></span>
                <input value={extRepForm.idCard} onChange={e => setExtRepForm(p => ({ ...p, idCard: e.target.value }))} placeholder="18 位，将作为初始密码" className="workbench-input w-full font-mono" />
              </label>
            </div>
          </fieldset>
          <hr className="wb-section-rule" />

          <fieldset>
            <legend className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><EXT_REP_STEP n={4} />档案信息</legend>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">民族 <span className="text-[var(--danger)]">*</span></span>
                <input value={extRepForm.ethnicity} onChange={e => setExtRepForm(p => ({ ...p, ethnicity: e.target.value }))} list="ext-rep-eth-list" placeholder="如 汉族" className="workbench-input w-full" />
                <datalist id="ext-rep-eth-list">{EXT_REP_ETHNICITIES.map(t => <option key={t} value={t} />)}</datalist>
              </label>
              <label className="space-y-1">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">学历 <span className="text-[var(--danger)]">*</span></span>
                <input value={extRepForm.education} onChange={e => setExtRepForm(p => ({ ...p, education: e.target.value }))} list="ext-rep-edu-list" placeholder="如 硕士" className="workbench-input w-full" />
                <datalist id="ext-rep-edu-list">{EXT_REP_EDUCATIONS.map(t => <option key={t} value={t} />)}</datalist>
              </label>
              <label className="space-y-1 md:col-span-2">
                <span className="text-xs font-semibold text-[var(--muted-foreground)]">执业资格证号</span>
                <input value={extRepForm.licenseNo} onChange={e => setExtRepForm(p => ({ ...p, licenseNo: e.target.value }))} placeholder="选填" className="workbench-input w-full font-mono" />
              </label>
            </div>
          </fieldset>
          <hr className="wb-section-rule" />

          <fieldset>
            <legend className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.1em] text-[var(--muted-foreground)]"><EXT_REP_STEP n={5} />补充信息</legend>
            <label className="space-y-1">
              <span className="text-xs font-semibold text-[var(--muted-foreground)]">备注 <span className="text-[var(--danger)]">*</span></span>
              <textarea value={extRepForm.notes} onChange={e => setExtRepForm(p => ({ ...p, notes: e.target.value }))} placeholder="补充说明、特殊资质说明、回避事项等" rows={3} className="workbench-input w-full resize-y" />
            </label>
          </fieldset>
        </Modal>
      )}

      {reasonView && (
        <Modal open onClose={() => setReasonView(null)} size="md">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="text-base font-bold text-[color:var(--foreground)]">选用理由</h3>
              <p className="mt-1 text-sm text-[var(--muted-foreground)]">{reasonView.name}</p>
            </div>
          </div>
          <div className="mt-4 rounded-[14px] px-4 py-3.5" style={{ background: 'oklch(1 0 0 / 0.32)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 2px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.7)' }}>
            <p className="text-sm leading-7 whitespace-pre-wrap break-words text-[color:var(--foreground)]">{reasonView.reason}</p>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default function ExpertExtractPageWrapper() {
  return <Suspense fallback={<div className="flex min-h-[300px] items-center justify-center text-sm text-[var(--muted-foreground)]">加载抽取配置…</div>}><ExpertExtractPage /></Suspense>;
}
