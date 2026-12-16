'use client';

import { Fragment, useEffect, useState, useMemo, useRef, useCallback } from 'react';
import React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { recommendSuppliers, suggestBusinessTags, getTagVocabulary, polishRequirement, updateSelectionShortlist, notifySuppliers, generateNotificationContent, getSupplierList, getRsvpList, sendNegotiationConfig, markRsvpManual, markInvitedNotified, getHardConditionVocab, suggestHardConditions, revealSupplierField } from '@/lib/api/supplier';
import type { TagVocabularyItem, RsvpListResult, RsvpListItem, HardConditions, HardConditionVocab } from '@/lib/api/supplier';
import { HardConditionsSection } from './hard-conditions-section';
import { normalizeEnterpriseType } from '@/lib/utils/enterprise-type';
import { copyToClipboard } from '@/lib/copy-to-clipboard';
import { getPmBidProject } from '@/lib/api/project-management';
import type { SupplierRecommendation, SupplierSelectionResult } from '@/lib/api/supplier';
import type { SupplierSelectionHistoryRecord } from '@/lib/api/supplier';
import type { Supplier } from '@/lib/types';
import { listBidProjects, getBidProjectDetail, type BidProjectOption, type BidProjectDetail } from '@/lib/api/expert';
import { analyzeProjectManagementItem, extractTenderFields } from '@/lib/api/project-management';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { Wand2, Copy, X, Plus, FileSearch, ChevronDown, ChevronUp, ChevronRight, Award, Zap, Building2, RefreshCw, Sparkles, Clock3, Columns3, FileSpreadsheet, Send, ListPlus, Bell, MessageSquare, ShieldCheck, Check, Search, User, Upload, Loader2, FileText, Calendar, FileSignature } from 'lucide-react';
import { Modal, NeuSelect, DatetimeInput } from '@/components/workbench';
import { useConfirm } from '@/components/workbench/use-confirm';
import { RulesPopover } from '@/components/rules-popover';
import { SelectionHistoryDialog } from '@/components/supplier/selection-history-dialog';
import { InvitationLetterModal } from '@/components/supplier/invitation-letter-modal';
import { fetchDraft, saveDraft, deleteDraft } from '@/lib/api/drafts';
import { readConfirmThresholdLocal, writeConfirmThreshold, syncConfirmThresholdFromServer } from '@/lib/supplier-confirm-threshold';
import { QualificationAnalysisPanel } from '@/components/supplier/qualification-analysis-panel';
import { ComparePanel } from '@/components/supplier/compare-panel';
import { exportShortlistToExcel } from '@/lib/excel-export';
import { summarizeChangeValue } from '@/lib/change-value-summary';
import { StepTrack } from '@/components/step-track';
import { apiFetch } from '@/lib/api/api-fetch';
import { CopyIconButton } from '@/components/copy-icon-button';
import { api } from '@/lib/api';
import { SUPPLIER_STATUS_LABEL, tenderDocumentLabel, invitationLetterLabel } from '@water-erp/shared';
import { tenderDraftStorageKey } from '@/lib/tender-write/storage';
import { userFacingMessage } from '@water-erp/client';

const scoreVar = (s: number): string => (s >= 85 ? 'var(--success)' : s >= 70 ? 'var(--accent)' : s >= 55 ? 'var(--warning)' : 'var(--danger)');
const scoreLabel = (s: number) => (s >= 85 ? '强匹配' : s >= 70 ? '较匹配' : s >= 55 ? '可考虑' : '弱匹配');

const METHOD_LABELS: Record<string, string> = {
  '公开招标': '公开招标', '邀请招标': '邀请招标', '竞争性谈判': '竞争性谈判', '竞争性磋商': '竞争性磋商', '询价': '询价', '单一来源': '单一来源',
};

// 向导步骤定义 — 从项目管理进入且为竞争性谈判时，确认通知后插入「附件选择」
// 2026-11-04 二次裁定：步骤 1 = 条件筛选（业务标签必选 + 行业/资质/业绩/评价结构化条件）+ 补充说明（业绩/其他文字仅入文书）；
// 推荐语义素材=项目上下文通道+结构化条件，文字段不再进推荐 prompt
const STEPS = [
  { num: 1, label: '供应商选择', desc: '选业务标签与资格条件，AI 智能推荐' },
  { num: 2, label: '审核候选', desc: '查看 AI 推荐，构建候选名单' },
  { num: 3, label: '确认通知', desc: '发送通知给候选供应商' },
  { num: 4, label: '供应商确认', desc: '跟踪候选供应商确认参加' },
] as const;
const NEGOTIATION_STEPS = [
  { num: 1, label: '供应商选择', desc: '选业务标签与资格条件，AI 智能推荐' },
  { num: 2, label: '审核候选', desc: '查看 AI 推荐，构建候选名单' },
  { num: 3, label: '确认通知', desc: '发送通知给候选供应商' },
  { num: 4, label: '附件选择', desc: '上传谈判所需附件供供应商下载' },
  { num: 5, label: '供应商确认', desc: '跟踪候选供应商确认参加' },
] as const;
// 直接采购（2026-11-18 用户裁定）：与标准流程一致——先选择供应商、确认通知、供应商确认，
// 不再跳过选取直达通知步；拟定供应商自动预填候选名单（见 auto-inject），用户可增删调整
/** 智能匹配 0 推荐时的提示（2026-11-02 排障定案）：仅属步骤1-2 的获取阶段问题——
 *  获取完成后（手动补选入列/已发通知）即为陈旧信息，不得跟随到后续步骤（曾在步骤4 误导排障）。 */
const NO_MATCH_ERROR = '未找到匹配的候选供应商，请调整需求描述或筛选条件';
// 补选模式下追加的步骤
const RERUN_EXTRA_STEPS = [
  { label: '补选候选', desc: '智能推荐或手动搜索补选供应商' },
  { label: '补选通知', desc: '生成并发送补选供应商通知' },
  { label: '供应商确认', desc: '全部供应商确认状态一览' },
] as const;

/** 邀请短信关键词字段配置（正选通知/补选重邀两步共用输入） */
const INVITE_KEYWORD_FIELDS = [
  { key: 'company', label: '归属公司', ph: '四川省水利发展集团有限公司' },
  { key: 'projectName', label: '项目名称', ph: '项目名称' },
  { key: 'projectCode', label: '项目编号', ph: '项目编号' },
  { key: 'method', label: '采购方式', ph: '如：竞争性谈判' },
] as const;

/** 自动撑高的 textarea，高度随内容变化 */
function AutoTextarea({ value, onChange, placeholder, minRows = 2 }: {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  minRows?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, minRows * 24)}px`;
  }, [value, minRows]);
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      rows={minRows}
      className="neu-input w-full resize-y text-xs leading-relaxed"
    />
  );
}

/** 业务标签选取 — 三层视觉结构：操作栏 / 已选过滤区 / 可选词表区 */
function BusinessTagsPicker({
  tagVocab, selectedTags, tagQuery, setTagQuery,
  tagSuggesting, runTagSuggestion, markTagsEdited, setSelectedTags,
  removeTag, toggleTag, addCustomTag,
}: {
  tagVocab: TagVocabularyItem[];
  selectedTags: string[];
  tagQuery: string;
  setTagQuery: (q: string) => void;
  tagSuggesting: boolean;
  runTagSuggestion: () => void;
  markTagsEdited: () => void;
  setSelectedTags: (t: string[]) => void;
  removeTag: (t: string) => void;
  toggleTag: (t: string) => void;
  addCustomTag: (t: string) => void;
}) {
  const q = tagQuery.trim();
  const ql = q.toLowerCase();
  const exactInVocab = !q || tagVocab.some(t => t.tag.toLowerCase() === ql);
  const alreadySelected = !!q && selectedTags.some(t => t.toLowerCase() === ql);
  const showCustomAdd = !!q && !exactInVocab && !alreadySelected;
  const filtered = q ? tagVocab.filter(t => t.tag.toLowerCase().includes(ql)) : tagVocab;
  const hasSelected = selectedTags.length > 0;
  const hasVocab = tagVocab.length > 0;

  return (
    <div className="rounded-xl border border-[oklch(0.6_0.04_258_/_0.12)]" style={{ background: 'oklch(0.98 0.008 258 / 0.35)' }}>
      {/* 第一层：操作栏（搜索 + AI 匹配） */}
      <div className="flex items-center gap-2 px-3 py-2.5">
        <div className="relative flex-1">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
          <input
            value={tagQuery}
            onChange={e => setTagQuery(e.target.value)}
            placeholder="搜索标签或输入自定义标签…"
            className="workbench-input w-full !pl-8 !pr-2 text-xs !h-7"
          />
        </div>
        <button
          type="button" onClick={runTagSuggestion} disabled={tagSuggesting || !hasVocab} title="AI 匹配标签"
          className="neu-btn-xs is-info gap-1 shrink-0"
        >
          {tagSuggesting ? <span className="h-3 w-3 rounded-full border-2 border-[var(--accent)]/30 border-t-[var(--accent)] animate-spin" /> : <Sparkles size={11} />}
          AI 匹配
        </button>
      </div>

      {/* 第二层：已选过滤标签（有标签时才显示，视觉独立） */}
      {hasSelected && (
        <div className="px-3 pb-2.5">
          <div className="flex items-start gap-1.5 rounded-lg px-2.5 py-2"
            style={{ background: 'color-mix(in oklch, var(--accent) 6%, transparent)', boxShadow: 'inset 0 1px 2px oklch(0.5 0.04 258 / 0.06)' }}>
            <div className="flex flex-wrap items-center gap-1 flex-1 min-w-0">
              <span className="mr-0.5 shrink-0 text-[10px] font-extrabold tabular-nums text-[var(--accent-strong)]">已选 {selectedTags.length}</span>
              {selectedTags.map(t => (
                <span key={t} className="neu-tag is-on text-xs">
                  {t}
                  <button type="button" onClick={() => removeTag(t)} aria-label={`移除 ${t}`} className="neu-tag__x">
                    <X size={11} strokeWidth={2.5} />
                  </button>
                </span>
              ))}
            </div>
            <button type="button" onClick={() => { markTagsEdited(); setSelectedTags([]); }} className="neu-btn-xs shrink-0">清空</button>
          </div>
        </div>
      )}

      {/* 第三层：可选词表（内凹滚动区） */}
      {!hasVocab && (
        <p className="px-3 pb-3 text-[10px] leading-5 text-[var(--muted-foreground)]">暂无可选业务标签——请先在「供应商管理」中维护业务标签。</p>
      )}
      {hasVocab && (
        <div className="px-3 pb-3">
          {showCustomAdd && (
            <button type="button" onClick={() => { addCustomTag(tagQuery); setTagQuery(''); }} className="neu-btn-xs is-info mb-2">
              <Plus size={11} />添加自定义标签「{q}」
            </button>
          )}
          {filtered.length > 0 ? (
            <div className="flex max-h-[120px] flex-wrap content-start gap-1 overflow-y-auto rounded-lg px-2.5 py-2"
              style={{ background: 'oklch(0.968 0.01 258 / 0.45)', boxShadow: 'inset 1px 1px 4px oklch(0.52 0.05 258 / 0.08), inset -1px -1px 2px oklch(1 0 0 / 0.55)' }}>
              {[...filtered].sort((a, b) => b.count - a.count).map(t => {
                const on = selectedTags.includes(t.tag);
                return (
                  <button key={t.tag} type="button" onClick={() => toggleTag(t.tag)} title={`${t.count} 家供应商`}
                    className={`neu-tag text-xs ${on ? 'is-on' : ''}`}>
                    {on && <Check size={10} strokeWidth={3} className="shrink-0" />}{t.tag}<span className="neu-tag__count">{t.count}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            q && !showCustomAdd ? <p className="text-[10px] text-[var(--muted-foreground)]">无匹配标签</p> : null
          )}
        </div>
      )}
    </div>
  );
}

/** 档案行可复制字段（2026-11-09）；法人联系电话为掩码，单独走 reveal */
const ARCHIVE_COPY_LABELS = new Set(['统一社会信用代码', '机构代码', '公司邮箱']);

export function SupplierSelectionPage({
  hideHeader,
  defaultProjectTitle,
  project,
  onAttachmentUploaded,
}: {
  hideHeader?: boolean;
  defaultProjectTitle?: string;
  project?: ProjectManagementItem | null;
  /** 弹窗内产生项目阶段附件（如采购邀请书挂档）后回调：父级据此即时刷新项目数据，无需刷新页面 */
  onAttachmentUploaded?: () => void;
}) {
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [projects, setProjects] = useState<BidProjectOption[]>([]);
  const [projectId, setProjectId] = useState('');
  const [projectDetail, setProjectDetail] = useState<BidProjectDetail | null>(null);
  const [requirement, setRequirement] = useState('');
  // 业务标签多选：作为收敛候选池 + 喂给 AI/规则引擎的「适应性」维度。
  // 选项目后 / 文件分析后由 AI 预填，用户可删减、补充（含自定义标签）。
  const [tagVocab, setTagVocab] = useState<TagVocabularyItem[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagQuery, setTagQuery] = useState('');             // 标签搜索关键字
  const [tagSuggesting, setTagSuggesting] = useState(false); // AI 预选标签进行中
  const [tagsUserEdited, setTagsUserEdited] = useState(false); // 用户已手动改过标签 → 停止自动预填
  const tagsUserEditedRef = useRef(false);
  const markTagsEdited = () => { tagsUserEditedRef.current = true; setTagsUserEdited(true); };
  const toggleTag = (t: string) => { markTagsEdited(); setSelectedTags(prev => prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]); };
  const removeTag = (t: string) => { markTagsEdited(); setSelectedTags(prev => prev.filter(x => x !== t)); };
  const addCustomTag = (t: string) => { const v = t.trim(); if (!v) return; markTagsEdited(); setSelectedTags(prev => prev.includes(v) ? prev : [...prev, v]); setTagQuery(''); };
  // 条件筛选（2026-11-04 spec）：词表=库内真实数据，推荐时三态核验；手动改过 → AI 预填不再覆盖（同业务标签范式）
  const [hardVocab, setHardVocab] = useState<HardConditionVocab | null>(null);
  const [hardConditions, setHardConditions] = useState<HardConditions>({});
  const hardCondUserEditedRef = useRef(false);
  const markHardCondEdited = () => { hardCondUserEditedRef.current = true; };
  const changeHardConditions = (v: HardConditions) => { markHardCondEdited(); setHardConditions(v); };
  const activeHardConditions: HardConditions | undefined =
    hardConditions.industries?.length || hardConditions.qualifications?.length || hardConditions.minGrade
    || hardConditions.performance?.years || hardConditions.performance?.minCount || hardConditions.performance?.keywords?.length
      ? hardConditions : undefined;
  const [maxCount, setMaxCount] = useState(3);
  const [loading, setLoading] = useState(false);
  const [showFilteredOut, setShowFilteredOut] = useState(false); // 摘要卡「硬性条件剔除 N 家」名单展开
  const [reqGenerating, setReqGenerating] = useState(false);
  const reqGeneratedRef = useRef(false);
  // 会话恢复完成标记：草稿回填（localStorage 与服务端取新）后置 true。自动 AI 生成
  // 必须等它——恢复要 await 服务端草稿，挂载首拍字段恒空，不等则每次打开页面都白发
  // 一次 AI 请求、再被草稿覆盖（2026-10-19 用户裁定：有内容就不触发 AI 更新）
  const [sessionRestored, setSessionRestored] = useState(false);
  // 结构化需求字段（替代单一 textarea：5 个独立输入区 → 组合为 requirement 字符串）
  // 文字段（2026-11-04 二次裁定）：概况/经营范围/资质要求三段删除——信息由业务标签/行业/资质 pickers + 项目上下文通道覆盖；
  // 文字区仅留 业绩要求（仅入文书）/其他（商务条款·仅入文书），推荐 prompt 改由结构化条件组装（buildStructuredRequirement）。
  const [reqSpecial, setReqSpecial] = useState('');
  const [reqOther, setReqOther] = useState('');
  /** 文书全文（业绩/其他两段）——供资质分析面板、导出、历史存档等文书消费方 */
  const buildRequirement = useCallback(() => {
    const parts: string[] = [];
    if (reqSpecial.trim()) parts.push(`【业绩要求】\n${reqSpecial.trim()}`);
    if (reqOther.trim()) parts.push(`【其他】\n${reqOther.trim()}`);
    return parts.join('\n\n');
  }, [reqSpecial, reqOther]);
  const [showHistory, setShowHistory] = useState(false);
  const [showCompare, setShowCompare] = useState(false);
  const [savedHistoryId, setSavedHistoryId] = useState<string | null>(null);
  // 通知渠道（2026-10-27）：默认站内+短信；电话渠道已下线（话术/语音桩从未真发，用户裁定删除）
  const [notifyChannels, setNotifyChannels] = useState<string[]>(['in_app', 'sms']);
  const [notifyLinksLoading, setNotifyLinksLoading] = useState(false);
  const [notifySending, setNotifySending] = useState(false);
  const [notifyActiveSupplier, setNotifyActiveSupplier] = useState<string>('');
  // 逐供应商通知消息（key=sid, value={title,body}）——2026-10-27 起由关键词+固定语句自动拼装（无 AI 正文、无标题输入、无电话话术）。
  const [notifyPerSupplier, setNotifyPerSupplier] = useState<Map<string, { title: string; body: string }>>(new Map());
  // 短信内容关键词（固定语句模板的变量槽，2026-10-27）：进入确认通知步骤时自项目数据初始化；供应商名称与确认链接逐家自动。
  const [notifyKeywords, setNotifyKeywords] = useState({ company: '', projectName: '', projectCode: '', method: '' });
  // 逐家无登录回执链接（RSVP）：generateNotificationContent 返回，{rsvpLink} 占位符替换源 + 发送时作站内信 link。
  const [notifyRsvpTokens, setNotifyRsvpTokens] = useState<Record<string, string>>({});
  // 回执看板（采购端查看供应商「参加/不参加」回执结果）
  const [rsvpList, setRsvpList] = useState<RsvpListResult | null>(null);

  const [error, setError] = useState('');
  const [result, setResult] = useState<SupplierSelectionResult | null>(null);
  const [shortlist, setShortlist] = useState<Map<string, { item: SupplierRecommendation; note: string }>>(new Map());

  // 「未找到匹配」在供应商已入列（手动补选/AI 选用）后即为陈旧信息，自动清除（2026-11-02 排障定案）
  useEffect(() => { if (error === NO_MATCH_ERROR && shortlist.size > 0) setError(''); }, [error, shortlist.size]);  const [step, setStepInner] = useState(1);
  const [maxStepReached, setMaxStepReached] = useState(1); // 历史最大步骤（允许回看后仍点击前进）
  const setStep = (s: number) => { setStepInner(s); setMaxStepReached(prev => Math.max(prev, s)); };
  // 谈判采购（从项目管理进入）在确认通知后增加附件选择步骤
  const neg = !!(project && project.procurementMethod === '谈判采购');
  const isDirect = !!(project && project.procurementMethod === '直接采购');
  const [isRerun, setIsRerun] = useState(false);
  const baseConfirmStep = neg ? 5 : 4;
  const attachStep = neg ? 4 : -1;
  // 多轮补选累积数据（须在动态步骤编号前声明）
  const [rerunHistory, setRerunHistory] = useState<Array<{ shortlist: Map<string, { item: SupplierRecommendation; note: string }>; confirmations: Map<string, 'pending' | 'confirmed' | 'declined'>; notifyPerSupplier: Map<string, { title: string; body: string }> }>>([]);
  const previousRerunShortlist = useMemo(() => {
    const m = new Map<string, { item: SupplierRecommendation; note: string }>();
    for (const h of rerunHistory) { for (const [k, v] of h.shortlist) m.set(k, v); }
    return m;
  }, [rerunHistory]);
  const previousRerunConfirmations = useMemo(() => {
    const m = new Map<string, 'pending' | 'confirmed' | 'declined'>();
    for (const h of rerunHistory) { for (const [k, v] of h.confirmations) m.set(k, v); }
    return m;
  }, [rerunHistory]);
  // 补选模式下步骤编号（动态：随 continueRerun 轮次递增）
  const rerunRound = rerunHistory.length; // 已完成的轮次数
  const firstRerunPickStep = baseConfirmStep + 1; // 第一轮补选候选（固定 = 步骤7/8），步骤6"下一步"用
  const rerunPickStep = baseConfirmStep + 1 + rerunRound * 3;     // 当前轮补选候选
  const rerunNotifyStep = baseConfirmStep + 2 + rerunRound * 3;   // 当前轮补选通知
  const finalConfirmStep = baseConfirmStep + 3 + rerunRound * 3;  // 当前轮供应商确认
  // 当前步骤所在的补选轮次索引：-1=非补选步骤，0/1/2...=第N轮
  const currentRerunRound = step > baseConfirmStep ? Math.floor((step - baseConfirmStep - 1) / 3) : -1;
  const isAnyRerunPick = step > baseConfirmStep && (step - baseConfirmStep - 1) % 3 === 0;
  const isAnyRerunNotify = step > baseConfirmStep && (step - baseConfirmStep - 2) % 3 === 0;
  const isAnyRerunConfirm = step > baseConfirmStep && (step - baseConfirmStep) % 3 === 0;
  // 动态步骤轨道
  const steps = useMemo(() => {
    // 直接采购（2026-11-18 用户裁定）：删「审核候选」步——选取完成直达确认通知；
    // 过滤后重编号（1 选取 / 2 确认通知 / 3 供应商确认），内部步骤号经 StepTrack 边界翻译
    const baseSrc = isDirect ? STEPS.filter(s => s.label !== '审核候选') : (neg ? NEGOTIATION_STEPS : STEPS);
    const base: { num: number; label: string; desc: string }[] = baseSrc.map((s, i) => (isDirect ? { ...s, num: i + 1 } : { ...s }));
    if (!isRerun) return base;
    const baseRenumbered = base.map((s, i) => ({ ...s, num: i + 1 }));
    const lastIdx = baseRenumbered.length - 1;
    baseRenumbered[lastIdx] = { ...baseRenumbered[lastIdx], label: '正选确认并补选' };
      // 已完成的轮次：最后一步改名为「第N轮确认」
      for (let r = 0; r < rerunRound; r++) {
        RERUN_EXTRA_STEPS.forEach((e, i) => {
          const label = i === 2 ? `第${r + 1}轮确认` : e.label;
          baseRenumbered.push({ num: baseRenumbered.length + 1, label, desc: e.desc });
        });
      }
      // 当前轮次（最后一步永远是「供应商确认」）
      RERUN_EXTRA_STEPS.forEach((e, i) => {
        baseRenumbered.push({ num: baseRenumbered.length + 1, label: e.label, desc: e.desc });
      });
      return baseRenumbered;
  }, [neg, isDirect, isRerun, rerunRound]);
  // 日期解析：从 AI 提取的中文/ISO 格式字符串中提取日期和时分
  // 开标时间为单点时间："2026年3月27日14:00"→ {date, time}
  const parseChineseDatetime = (raw: string | null | undefined) => {
    const s = (raw || '').trim();
    if (!s) return { date: '', time: '' };
    // 尝试 ISO 格式
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      return { date: s.slice(0, 10), time: s.slice(11, 16) || '00:00' };
    }
    // 中文格式：2026年3月27日14:00
    const m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/);
    if (m) {
      return {
        date: `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`,
        time: `${String(Number(m[4])).padStart(2, '0')}:${m[5]}`,
      };
    }
    // 中文格式无时间：2026年3月27日
    const md = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (md) return { date: `${md[1]}-${String(Number(md[2])).padStart(2, '0')}-${String(Number(md[3])).padStart(2, '0')}`, time: '00:00' };
    return { date: s, time: '00:00' };
  };

  // 时间选择（2026-11-04 重构）：日期+时刻合一的 datetime-local 单控件（原 date/time 双输入被 .neu-input
  // 的 44px 高/28px 内边距压至不可操作——「无法重新选择」根源）；值为 "YYYY-MM-DDTHH:mm"
  // 获取窗口不再从项目「采购文件获取时间」预填（2026-11-20 用户裁定字段退役）——起止留空
  // 由本流程按谈判安排现填（写谈判配置 acquireStartTime/acquireEndTime）
  const toLocalDt = (date: string, time: string) => (date ? `${date}T${(time || '00:00').slice(0, 5)}` : '');
  const initBid = parseChineseDatetime(project?.bidOpeningTime);
  const [bidAt, setBidAt] = useState(() => toLocalDt(initBid.date, initBid.time));
  const [acquireFrom, setAcquireFrom] = useState('');
  const [acquireTo, setAcquireTo] = useState('');

  // 项目「采购文件」阶段附件（供"引用采购文件"勾选，排除审批/批准类文件）
  const projectTenderFiles = useMemo(() => {
    if (!project?.stages) return [];
    const tenderStages = project.stages.filter(s => s.stageKey === 'TENDER_DOCUMENT');
    return tenderStages.flatMap(stage =>
      (stage.attachments || [])
        .filter(a => {
          const n = a.fileName.toLowerCase();
          return !n.includes('审批') && !n.includes('批准') && !n.includes('申请');
        })
        .map(a => ({
          key: a.objectKey,
          fileName: a.fileName,
          fileSize: a.fileSize,
          stageName: stage.stageName,
          objectKey: a.objectKey,
        })),
    );
  }, [project?.stages]);

  // 附件选择步骤状态
  const [attachFiles, setAttachFiles] = useState<{ id: string; name: string; size: number }[]>([]);
  const [attachUploading, setAttachUploading] = useState(false);
  const [attachUpPct, setAttachUpPct] = useState<number | null>(null); // 附件上传字节进度（2026-11-06）
  // 采购邀请书（AI 起草 → 导出 Word → 自动加入附件）
  const [invitationOpen, setInvitationOpen] = useState(false);
  // 引用采购文件（勾选项目各阶段已上传的附件）
  const [refFileKeys, setRefFileKeys] = useState<Set<string>>(new Set());
  // 默认全选（2026-10-27 用户口径）：引用文件就绪即全勾；用户手动改动一次后不再自动改
  const refFilesTouchedRef = useRef(false);
  useEffect(() => {
    if (refFilesTouchedRef.current || refFileKeys.size > 0 || projectTenderFiles.length === 0) return;
    setRefFileKeys(new Set(projectTenderFiles.map(f => f.objectKey)));
  }, [refFileKeys, projectTenderFiles]);
  // 采购文件下载方式：免费 / 解密下载（随机密码，供应商端下载时必须输入）；付费暂不支持（2026-11-05）
  const [downloadMode, setDownloadMode] = useState<'free' | 'encrypted'>('free');
  const [downloadPassword, setDownloadPassword] = useState('');
  // 项目时间确认
  const [timeConfirmed, setTimeConfirmed] = useState(false);
  // 确认配置下发状态
  const [configSending, setConfigSending] = useState(false);
  const [configSent, setConfigSent] = useState(false);

  // 补选状态
  const [showRerunDialog, setShowRerunDialog] = useState(false);
  const [rerunMode, setRerunMode] = useState<'ai' | 'manual'>('ai');
  const [rerunShortlist, setRerunShortlist] = useState<Map<string, { item: SupplierRecommendation; note: string }>>(new Map());
  const [rerunResult, setRerunResult] = useState<SupplierSelectionResult | null>(null);
  const [rerunLoading, setRerunLoading] = useState(false);
  const [rerunManualSearch, setRerunManualSearch] = useState('');
  const [rerunManualSuppliers, setRerunManualSuppliers] = useState<Supplier[]>([]);
  const [showRerunManualAdd, setShowRerunManualAdd] = useState(false);
  const [rerunManualLoading, setRerunManualLoading] = useState(false);
  const [rerunNotifyPerSupplier, setRerunNotifyPerSupplier] = useState<Map<string, { title: string; body: string }>>(new Map());
  const [rerunNotified, setRerunNotified] = useState(false);
  const [rerunConfirmations, setRerunConfirmations] = useState<Map<string, 'pending' | 'confirmed' | 'declined'>>(new Map());
  const [rerunNotifySending, setRerunNotifySending] = useState(false);
  const patchOnce = useRef(false);
  const loadRsvpList = useCallback(async () => {
    const bidId = projectId;
    const pmId = (project as any)?.id;
    const ids = [...new Set([bidId, pmId].filter(Boolean))];
    if (ids.length === 0) { setRsvpList(null); return; }
    try {
      // 查询所有 id 空间并合并：先按 rsvpNo 去重，再按 supplierId 去重（跨 id 空间的重复行，
      // 优先保留已回复的行，确保通知链接的状态与确认页面一致）
      const mergeResults = (results: (RsvpListResult | null)[]): RsvpListResult => {
        const seenRsvpNo = new Set<string>();
        const allItems: RsvpListItem[] = [];
        for (const r of results) {
          if (!r) continue;
          for (const item of r.items) {
            if (!seenRsvpNo.has(item.rsvpNo)) {
              seenRsvpNo.add(item.rsvpNo);
              allItems.push(item);
            }
          }
        }
        // 按 supplierId 去重：同一供应商多行只数一次——已回复（ACCEPTED/DECLINED）优先于
        // PENDING；均非 PENDING 取 respondedAt 最新（2026-10-23 与后端阶段完成核验同源，
        // 此前保留先见行会造成页面计数与完成提示打架）
        const bySupplier = new Map<string, RsvpListItem>();
        for (const item of allItems) {
          const existing = bySupplier.get(item.supplierId);
          if (!existing) { bySupplier.set(item.supplierId, item); continue; }
          const exResponded = existing.status !== 'PENDING';
          const itResponded = item.status !== 'PENDING';
          if (!exResponded && itResponded) { bySupplier.set(item.supplierId, item); continue; }
          if (exResponded && itResponded) {
            const et = existing.respondedAt ? new Date(existing.respondedAt).getTime() : 0;
            const it = item.respondedAt ? new Date(item.respondedAt).getTime() : 0;
            if (it > et) bySupplier.set(item.supplierId, item);
          }
        }
        const items = [...bySupplier.values()];
        const counts = { ACCEPTED: 0, DECLINED: 0, PENDING: 0 };
        for (const item of items) {
          if (item.status in counts) (counts as Record<string, number>)[item.status]++;
        }
        return { total: items.length, counts, items };
      };
      const results = await Promise.all(ids.map(id => getRsvpList({ projectId: id }).catch(() => null)));
      let data = mergeResults(results);
      if (!patchOnce.current) {
        const allIds = [...shortlist.keys(), ...previousRerunShortlist.keys(), ...rerunShortlist.keys()];
        if (allIds.length > 0) {
          const existingIds = new Set(data.items.map(it => it.supplierId));
          const missing = allIds.filter(sid => !existingIds.has(sid));
          if (missing.length > 0) {
            patchOnce.current = true;
            const snames = missing.map(sid => shortlist.get(sid)?.item.name || previousRerunShortlist.get(sid)?.item.name || rerunShortlist.get(sid)?.item.name || '').filter(Boolean);
            if (snames.length > 0) {
              try {
                const canonicalId = bidId || pmId;
                await generateNotificationContent({ contentMode: 'template', supplierNames: snames, supplierIds: missing, projectName: project?.title || undefined, projectId: canonicalId, validityDays: 1 });
                const results2 = await Promise.all(ids.map(id => getRsvpList({ projectId: id }).catch(() => null)));
                data = mergeResults(results2);
              } catch {}
            }
          }
        }
      }
      setRsvpList(data);
    } catch { setRsvpList(null); }
  }, [projectId, project, project?.title, shortlist, previousRerunShortlist, rerunShortlist, getRsvpList]);
  // 多轮补选累积数据
  // 进入「确认/回执」步骤时自动刷新看板（供应商可能已陆续回执）——须在 step 声明之后。
  useEffect(() => { if (step === baseConfirmStep || step === finalConfirmStep) void loadRsvpList(); }, [step, loadRsvpList, baseConfirmStep, finalConfirmStep]);
  // 在确认/回执步骤时，每 30 秒自动刷新 RSVP 回执状态
  useEffect(() => {
    if (step !== baseConfirmStep && step !== finalConfirmStep) return;
    const timer = setInterval(() => void loadRsvpList(), 30_000);
    return () => clearInterval(timer);
  }, [step, baseConfirmStep, finalConfirmStep, loadRsvpList]);
  const [notified, setNotified] = useState(false); // 第 4 步：是否已完成通知发送
  // 第 5 步：逐供应商确认状态（待确认 / 已确认 / 未参加：拒绝参加或超时弃权）
  const [confirmations, setConfirmations] = useState<Map<string, 'pending' | 'confirmed' | 'declined'>>(new Map());
  const [notifyNotFound, setNotifyNotFound] = useState(0); // 第 5 步：通知未找到关联账户的供应商数
  const [completed, setCompleted] = useState(false); // 第 5 步：本批次选取是否已确认完成
  // 核定最少供应商数量：确认参加回执达到该值即可在项目详情标记「供应商邀请」阶段完成
  //（默认 3；lazy init 从 localStorage 恢复用户设置——SSR 预渲染时 window 不存在须守卫）
  const [confirmThreshold, setConfirmThreshold] = useState(readConfirmThresholdLocal);
  // 跨设备同步（账号维度服务端草稿）：他设备保存过的设置在此处生效
  useEffect(() => {
    void syncConfirmThresholdFromServer().then((v) => { if (v != null) setConfirmThreshold(v); });
  }, []);

  // 手动搜索状态（「手动补充」折叠面板用；手动选取模式已于 2026-10-19 移除，仅剩 AI 智能选取）
  const [manualSearch, setManualSearch] = useState('');
  const [manualSuppliers, setManualSuppliers] = useState<Supplier[]>([]);
  const [manualLoading, setManualLoading] = useState(false);
  const [manualTotal, setManualTotal] = useState(0);
  const [showManualAdd, setShowManualAdd] = useState(false);
  // 步骤一选取方式（2026-11-18 用户裁定）：ai=智能推荐（条件筛选+AI 匹配）/ manual=手动选择（搜索库内供应商）
  // 进入默认手动选择（同日用户裁定）；仅直接采购显示切换，其余方式恒走智能推荐
  const [pickMode, setPickMode] = useState<'ai' | 'manual'>('manual');
  // 增选（在已推荐名单外追加 N 家 AI 推荐）
  const [addMoreOpen, setAddMoreOpen] = useState(false);
  const [addMoreCount, setAddMoreCount] = useState(1);
  const [addMoreLoading, setAddMoreLoading] = useState(false);
  // 记录增选追加的供应商 ID，渲染时标注来源
  const [addMoreIds, setAddMoreIds] = useState<Set<string>>(new Set());

  // 项目文件分析上下文（用于 AI 润色时提供真实文件内容）
  const [fileContextLoaded, setFileContextLoaded] = useState(false);
  const [fileAnalysisContext, setFileAnalysisContext] = useState('');

  // 供应商详情弹窗
  const [detailSupplier, setDetailSupplier] = useState<SupplierRecommendation | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<any>(null);

  const openSupplierDetail = async (r: SupplierRecommendation) => {
    setDetailSupplier(r);
    setDetailData(null);
    setDetailLoading(true);
    try {
      const res = await apiFetch(`/api/supplier/${r.supplierId}`, { credentials: 'include', headers: { 'X-Portal': 'web' } });
      if (res.ok) {
        setDetailData(await res.json());
      } else {
        // 此前非 ok 静默 → 弹窗永远「无法加载供应商详情」且无指引（限流风暴期高频出现）
        toast.error(`供应商档案加载失败（${res.status}），请稍候重开详情`);
      }
    } catch {
      toast.error('供应商档案加载失败，请检查网络后重试');
    }
    setDetailLoading(false);
  };

  useEffect(() => { listBidProjects().then(setProjects).catch(() => {}); getTagVocabulary(60).then(r => setTagVocab(r.items)).catch((e) => { console.warn('getTagVocabulary failed:', e); }); }, []);
  // 硬性条件词表（行业=库内公司视野聚合+家数、资质=后端字典）；失败给空词表（UI 显示空态，不阻塞向导）
  useEffect(() => { if (!sessionRestored || hardVocab) return; getHardConditionVocab().then(setHardVocab).catch(() => setHardVocab({ industries: [], qualifications: [] })); }, [sessionRestored, hardVocab]);

  // 换项目重解析（2026-11-26 SWHI-ZJ-2026112602 实录）：弹窗复用同一组件实例切换项目时，
  // 上一项目解析出的 BidProject id 会残留——代确认/代变更带着旧项目的 BP id 落库，
  // 表现为「界面已确认、本项目回执 0/0、完成闸拒绝」。入口项目一变即清空待重解析。
  const resolvedForPmiRef = useRef<string | null>(null);
  // 切换窗口（2026-11-26 稳健轮）：真实切换项目的同批 effects 里，保存链须跳过
  // （旧项目名单 + 新项目桶的混合态写入正是跨项目污染源头），稍后由整会话重置消费。
  const sessionSwitchingRef = useRef(false);
  const pendingSwitchResetRef = useRef(false);
  useEffect(() => {
    if (!project?.id) return;
    if (resolvedForPmiRef.current !== project.id) {
      if (resolvedForPmiRef.current !== null) {
        sessionSwitchingRef.current = true;
        pendingSwitchResetRef.current = true;
      }
      resolvedForPmiRef.current = project.id;
      setProjectId('');
    }
  }, [project?.id]);
  // 从项目管理弹窗进入时自动将 projectId 解析为 BidProject id（规范 id 空间，rsvp 行创建/读取
  // 与开标确认面板一致）；严格匹配落空（新项目无开评标记录）走 ensureBidProject 创建本轮——留空会
  // 让第四步把 PMI id 当 BidProject id 用（update 静默失败）。
  useEffect(() => {
    if (!project?.id || projectId) return;
    const match = projects.find(p => p.projectManagementItemId === project.id);
    if (match) { setProjectId(match.id); return; }
    let alive = true;
    getPmBidProject(project.id)
      .then((bp) => { if (alive && bp?.id) setProjectId(bp.id); })
      .catch(() => {});
    return () => { alive = false; };
  }, [project?.id, projectId, projects]);

  // 恢复上次会话状态（从详情页返回时不丢失），按项目 ID 分桶
  // 跨设备续作：服务端草稿（账号维度）与 localStorage（本机缓存）比较 savedAt 取新者——
  // 换 IP/换设备打开同账号时，服务端草稿保证进行中的内容不丢
  const sessionKey = `supplier-selection-state${project?.id ? `:${project.id}` : ''}`;
  const draftKey = `supplier-selection${project?.id ? `:${project.id}` : ''}`;
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    void (async () => {
      let saved = localStorage.getItem(sessionKey);
      try {
        const remote = await fetchDraft(draftKey);
        if (remote?.payload) {
          const rp = remote.payload as Record<string, unknown>;
          const remoteAt = rp.savedAt ? Number(rp.savedAt) : 0;
          const local = saved ? JSON.parse(saved) as Record<string, unknown> : null;
          const localAt = local?.savedAt ? Number(local.savedAt) : 0;
          if (remoteAt > localAt) saved = JSON.stringify(rp); // 服务端更新（其他设备保存的）
          else if (localAt > remoteAt) void saveDraft(draftKey, local); // 本机更新 → 回写服务端
        }
      } catch { /* 服务端草稿不可达时退化为纯本地（离线可用） */ }
      if (!saved) { setSessionRestored(true); return; }
      applySnapshot(saved);
      // 与 applySnapshot 的 setState 同批落值——自动生成 effect 重跑时草稿内容已就位
      setSessionRestored(true);
    })();
    function applySnapshot(saved: string | null) {
    try {
      const saved2 = saved;
      if (saved) {
        const state = JSON.parse(saved);
        if (state.requirement) setRequirement(state.requirement);
        if (state.reqSpecial) setReqSpecial(state.reqSpecial);
        if (state.reqOther) setReqOther(state.reqOther);
        if (Array.isArray(state.addMoreIdsArr)) setAddMoreIds(new Set(state.addMoreIdsArr));
        if (Array.isArray(state.selectedTags)) {
          setSelectedTags(state.selectedTags);
          if (state.selectedTags.length) markTagsEdited(); // 恢复的标签视为用户意图，避免 AI 覆盖
        }
        if (state.hardConditions && typeof state.hardConditions === 'object') {
          setHardConditions(state.hardConditions as HardConditions);
          const hc = state.hardConditions as HardConditions;
          if (hc.industries?.length || hc.qualifications?.length || hc.minGrade || hc.performance?.years || hc.performance?.minCount || hc.performance?.keywords?.length) {
            markHardCondEdited(); // 恢复的条件视为用户意图，AI 生成不再覆盖
          }
        }
        // 2026-09-10 防御：持久化的 projectId 可能是旧会话误挂的同名旧轮——
        // 有关联项目且列表已加载时校验归属，不符则丢弃（交由解析 effect 重新 ensure 本轮）。
        // 2026-11-26 收紧：列表未加载（首帧竞态）原样放行的口子封死——被污染的快照
        // （2601 的 BP id 存进 2602 桶）恰从此过；不放行也无损，解析 effect 的
        // getPmBidProject(ensure) 恒补出本项目本轮正确 BP
        if (state.projectId && !!project?.id && projects.length > 0) {
          const belongs = projects.some((p) => p.id === state.projectId && p.projectManagementItemId === project.id)
            || !projects.some((p) => p.id === state.projectId); // 恢复值不在列表（新轮未刷新）也放行
          if (belongs) setProjectId(state.projectId);
        }
        if (state.result) setResult(state.result);
        // 快照版本迁移：v2=合并「选择项目+描述需求」后的新步骤制；无版本标记的旧快照（6 步制）≥2 的步骤号 -1
        const isNewSnapshot = state.v === 2;
        const shiftOld = (n: number) => (isNewSnapshot ? n : n >= 2 ? n - 1 : n);
        // 直采步序兼容（2026-11-18 删审核候选）：旧会话存的 step 2（审核候选）映射到 3（确认通知）
        const shiftDirect = (n: number) => (isDirect && shiftOld(n) === 2 ? 3 : shiftOld(n));
        if (state.step) setStepInner(shiftDirect(state.step));
        if (state.maxStepReached) setMaxStepReached(shiftDirect(state.maxStepReached));
        if (state.notified) setNotified(true);
        if (state.completed) setCompleted(true);
        if (typeof state.notifyNotFound === 'number') setNotifyNotFound(state.notifyNotFound);
        if (state.confirmationsArr) {
          const cm = new Map<string, 'pending' | 'confirmed' | 'declined'>();
          (state.confirmationsArr as [string, string][]).forEach(([k, v]) => cm.set(k, v as 'pending' | 'confirmed' | 'declined'));
          setConfirmations(cm);
        }
        if (state.shortlistArr) {
          const m = new Map<string, { item: SupplierRecommendation; note: string }>();
          (state.shortlistArr as [string, any][]).forEach(([k, v]) => m.set(k, v));
          setShortlist(m);
        }
        if (state.notifyPerSupplierArr) {
          const m = new Map<string, { title: string; body: string }>();
          (state.notifyPerSupplierArr as [string, { title: string; body: string }][]).forEach(([k, v]) => m.set(k, v));
          setNotifyPerSupplier(m);
        }
        if (state.notifyKeywords) setNotifyKeywords(state.notifyKeywords);
        if (state.notifyRsvpTokens) setNotifyRsvpTokens(state.notifyRsvpTokens);
        if (state.manualSearch) setManualSearch(state.manualSearch);
        if (state.manualSuppliers) setManualSuppliers(state.manualSuppliers);
        if (state.manualTotal) setManualTotal(state.manualTotal);
        // 恢复补选状态
        if (state.isRerun) setIsRerun(true);
        if (state.rerunMode) setRerunMode(state.rerunMode);
        if (Array.isArray(state.rerunHistoryArr)) {
          setRerunHistory(state.rerunHistoryArr.map((h: any) => {
            const sl = new Map<string, { item: SupplierRecommendation; note: string }>();
            (h.shortlistArr as [string, any][]).forEach(([k, v]) => sl.set(k, v));
            const cm = new Map<string, 'pending' | 'confirmed' | 'declined'>();
            (h.confirmationsArr as [string, string][]).forEach(([k, v]) => cm.set(k, v as 'pending' | 'confirmed' | 'declined'));
            const nps = new Map<string, { title: string; body: string }>();
            if (Array.isArray(h.notifyPerSupplierArr)) (h.notifyPerSupplierArr as [string, { title: string; body: string }][]).forEach(([k, v]) => nps.set(k, v));
            return { shortlist: sl, confirmations: cm, notifyPerSupplier: nps };
          }));
        }
        if (state.rerunResult) setRerunResult(state.rerunResult);
                if (state.rerunNotified) setRerunNotified(true);
        if (state.rerunShortlistArr) {
          const m = new Map<string, { item: SupplierRecommendation; note: string }>();
          (state.rerunShortlistArr as [string, any][]).forEach(([k, v]) => m.set(k, v));
          setRerunShortlist(m);
        }
        if (state.rerunConfirmationsArr) {
          const cm = new Map<string, 'pending' | 'confirmed' | 'declined'>();
          (state.rerunConfirmationsArr as [string, string][]).forEach(([k, v]) => cm.set(k, v as 'pending' | 'confirmed' | 'declined'));
          setRerunConfirmations(cm);
        }
        if (state.rerunNotifyPerSupplierArr) {
          const m = new Map<string, { title: string; body: string }>();
          (state.rerunNotifyPerSupplierArr as [string, { title: string; body: string }][]).forEach(([k, v]) => m.set(k, v));
          setRerunNotifyPerSupplier(m);
        }
        // 恢复附件 + 下载方式 + 时间确认
        if (state.configSent) setConfigSent(true);
        if (state.timeConfirmed) setTimeConfirmed(true);
        if (Array.isArray(state.attachFiles)) setAttachFiles(state.attachFiles);
        if (Array.isArray(state.refFileKeys)) setRefFileKeys(new Set(state.refFileKeys));
        if (state.downloadMode) setDownloadMode(state.downloadMode === 'encrypted' ? 'encrypted' : 'free'); // 旧 'paid' 草稿归一（付费暂不支持）
        if (state.downloadPassword) setDownloadPassword(state.downloadPassword);
      }
    } catch {}
    } // applySnapshot
  }, [sessionKey, draftKey, isDirect]);

  // 直接采购：拟定供应商自动预填候选名单（2026-11-18 步骤口径修订后保留——流程不再跳过选取，
  // 此注入只是把已定供应商提前放进「审核候选」名单，用户仍可增删调整或另选）。
  // 供应商名来源：awardedSupplier > 采购文件编写草稿 > 后端提取；
  // 注入时用名称到供应商库查真实 ID，确保后续发送通知能命中关联账户。
  // 后端提取可能转后台、晚几分钟才回来（2026-11-25）：这期间名单被用户动过（本 effect 因 shortlist
  // 变化重跑，上一次的 alive 置假）或换了项目，提取结果作废；写入时名单已非空也不覆盖——否则会把
  // 用户等待期间手动加的供应商整份抹掉
  const directInjectDone = useRef(false);
  useEffect(() => {
    if (directInjectDone.current) return;
    if (!isDirect) return;
    if (!project) return;
    if (shortlist.size > 0) return; // 会话已恢复，不覆盖

    let alive = true;
    // 用供应商名称到库中解析真实 id（用 search 精确检索，避免 pageSize 截断漏配）
    const resolveSupplier = async (name: string): Promise<{ id: string; name: string } | null> => {
      try {
        const r = await getSupplierList({ status: 'APPROVED', search: name, pageSize: 20 });
        const exact = r.items.find(s => s.name === name);
        const fuzzy = r.items.find(s => s.name.includes(name) || name.includes(s.name));
        const found = exact || fuzzy;
        return found ? { id: found.id, name: found.name } : null;
      } catch { return null; }
    };

    const inject = async (name: string) => {
      directInjectDone.current = true;
      const resolved = await resolveSupplier(name);
      if (!alive) return;
      // 命中真实供应商 → 用真实 id（可发通知）；未命中 → 保留名称 + 虚构 id（发通知会提示未找到）
      const sid = resolved?.id ?? `direct-${project.id}`;
      const displayName = resolved?.name ?? name;
      const m = new Map<string, { item: SupplierRecommendation; note: string }>();
      m.set(sid, { item: { supplierId: sid, name: displayName, matchScore: 100, reason: '直接采购已定供应商', activeProjects: 1 }, note: '' });
      setShortlist((prev) => (prev.size > 0 ? prev : m));
    };

    (async () => {
      // 来源 1：DB 已提取的 awardedSupplier
      let supplierName = project.awardedSupplier?.trim();

      // 来源 2：采购文件编写草稿（localStorage，按当前轮取键——2026-10-28 二轮隔离）
      if (!supplierName) {
        try {
          const raw = localStorage.getItem(tenderDraftStorageKey(project.id, project.currentRound ?? 1));
          if (raw) {
            supplierName = (JSON.parse(raw)?.SINGLE_SOURCE as Record<string, string>)?.supplierName?.trim();
          }
        } catch {}
      }

      if (supplierName) { await inject(supplierName); return; }

      // 来源 3：后端异步提取
      const tenderStage = project.stages?.find((s: any) => s.stageKey === 'TENDER_DOCUMENT');
      if (tenderStage?.attachments?.length) {
        try {
          const result: any = await extractTenderFields(project.id);
          if (!alive) return;
          const name = result?.awardedSupplier?.trim();
          if (name) await inject(name);
        } catch {}
      }
    })();
    return () => { alive = false; };
  }, [isDirect, project?.id, shortlist.size]);

  // 输入状态变化时持久化到 localStorage（跳过首次渲染，避免覆盖恢复的状态）
  const firstPersistSkip = useRef(true);
  // 将结构化字段合并为单一依赖，避免 useEffect deps 数组长度在 HMR 时变化
  const requirementSnapshot = JSON.stringify({ requirement, reqSpecial, reqOther });
  const addMoreIdsSnapshot = JSON.stringify([...addMoreIds].sort());
  // 服务端草稿同步（账号维度，跨设备）：本地保存后 2s 防抖写服务端——
  // 无论在哪个设备/IP 打开，同账号都能恢复到最新进度
  const draftSyncRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftPayloadRef = useRef<string>('');
  const scheduleDraftSync = useCallback((key: string) => {
    if (draftSyncRef.current) clearTimeout(draftSyncRef.current);
    draftSyncRef.current = setTimeout(() => {
      const raw = draftPayloadRef.current;
      if (!raw) return;
      saveDraft(key, JSON.parse(raw)).catch(() => { /* 草稿同步失败不打断向导（localStorage 仍有本机缓存） */ });
    }, 2000);
  }, []);
  useEffect(() => { return () => { if (draftSyncRef.current) clearTimeout(draftSyncRef.current); }; }, []);

  useEffect(() => {
    if (sessionSwitchingRef.current) return; // 切换窗口：混合态不落桶（见 pendingSwitchReset 消费）
    if (firstPersistSkip.current) { firstPersistSkip.current = false; return; }
    try {
      localStorage.setItem(sessionKey, JSON.stringify({
        v: 2,
        requirement, reqSpecial, reqOther, selectedTags, hardConditions, projectId, step, maxStepReached,
        addMoreIdsArr: [...addMoreIds],
        result: result ? { ...result, recommendations: result.recommendations.slice(0, 20) } : null,
        shortlistArr: [...shortlist.entries()],
        notified, notifyNotFound, completed,
        confirmationsArr: [...confirmations.entries()],
        notifyPerSupplierArr: [...notifyPerSupplier.entries()],
        notifyKeywords,
        notifyRsvpTokens,
        manualSearch, manualSuppliers, manualTotal,
        // 补选状态
        isRerun,
        rerunShortlistArr: [...rerunShortlist.entries()],
        rerunConfirmationsArr: [...rerunConfirmations.entries()],
        rerunResult: rerunResult ? { ...rerunResult, recommendations: rerunResult.recommendations.slice(0, 20) } : null,
        rerunNotified,
        rerunNotifyPerSupplierArr: [...rerunNotifyPerSupplier.entries()],
        rerunMode,
        rerunHistoryArr: rerunHistory.map(h => ({ shortlistArr: [...h.shortlist.entries()], confirmationsArr: [...h.confirmations.entries()], notifyPerSupplierArr: [...(h.notifyPerSupplier || new Map()).entries()] })),
        // 附件 + 下载方式 + 时间确认
        configSent, timeConfirmed,
        attachFiles, refFileKeys: [...refFileKeys],
        downloadMode, downloadPassword,
      }));
      // 双写：payload（含 savedAt 时间戳）缓存到 ref，防抖同步服务端草稿
      const payloadWithTs = JSON.parse(localStorage.getItem(sessionKey) || '{}');
      payloadWithTs.savedAt = Date.now();
      const raw = JSON.stringify(payloadWithTs);
      localStorage.setItem(sessionKey, raw);
      draftPayloadRef.current = raw;
      scheduleDraftSync(draftKey);
    } catch {}
  }, [requirementSnapshot, selectedTags, hardConditions, projectId, step, maxStepReached, result, shortlist, notified, notifyNotFound, completed, confirmations, notifyPerSupplier, notifyRsvpTokens, manualSearch, manualSuppliers, manualTotal, isRerun, rerunShortlist, rerunConfirmations, rerunResult, rerunNotified, rerunNotifyPerSupplier, rerunMode, rerunHistory.length, configSent, timeConfirmed, attachFiles, refFileKeys, downloadMode, downloadPassword, addMoreIdsSnapshot]);
  useEffect(() => { if (!projectId) { setProjectDetail(null); return; } getBidProjectDetail(projectId).then(setProjectDetail).catch(() => setProjectDetail(null)); }, [projectId]);

  // 加载项目文件分析上下文（用于 AI 润色 + 供应商要求预填；步骤 1 即加载）
  // 分析可能转后台、晚几分钟才回来（2026-11-25）：这期间重置或换了项目（本 effect 重跑，上一次的
  // alive 置假），晚到的上下文不写——那是别的项目的摘要，写进去会把后面的 AI 匹配、润色带偏
  useEffect(() => {
    if (!project?.id || fileContextLoaded) return;
    setFileContextLoaded(true);
    let alive = true;
    analyzeProjectManagementItem(project.id)
      .then((analysis) => {
        if (!alive) return;
        const parts: string[] = [];
        // 项目基本信息
        if (project.title) parts.push(`项目名称：${project.title}`);
        if (project.requesterName) parts.push(`需求申请人：${project.requesterName}`);
        if (project.requesterDepartment) parts.push(`需求部门：${project.requesterDepartment}`);
        if (project.procurementMethod) parts.push(`采购方式：${project.procurementMethod}`);
        if (project.procurementCategory) parts.push(`采购类别：${project.procurementCategory}`);
        if (project.budgetAmount) parts.push(`预算金额：${Number(project.budgetAmount).toLocaleString('zh-CN')} 元`);
        if (project.projectReason) parts.push(`立项事由：${project.projectReason.slice(0, 500)}`);
        if (project.supplierRequirements) parts.push(`供方要求：${project.supplierRequirements.slice(0, 500)}`);
        // 各阶段文件分析摘要
        const fileAnalyses = (analysis as any).fileAnalyses || [];
        if (fileAnalyses.length > 0) {
          parts.push('\n各阶段文件分析摘要：');
          for (const fa of fileAnalyses) {
            parts.push(`【${fa.stageMatch || '文件'}】${fa.fileName}：${(fa.contentSummary || '').slice(0, 300)}`);
          }
        }
        setFileAnalysisContext(parts.join('\n'));
      })
      .catch(() => { if (alive) setFileAnalysisContext(''); });
    return () => { alive = false; };
  }, [project?.id, fileContextLoaded, project?.title]);
  const selectedProject = useMemo(() => projects.find(p => p.id === projectId), [projects, projectId]);

  // 业务标签 AI 预填
  // 选项目后调用 LLM 从词表预选标签；
  // 用户一旦手动删减/补充即停止自动预填，可点「AI 匹配」重新触发。
  const runTagSuggestion = useCallback(async () => {
    const vocab = tagVocab.map(t => t.tag);
    if (vocab.length === 0) return;
    if (!selectedProject && !project) return;
    if (tagsUserEditedRef.current) return;
    setTagSuggesting(true);
    try {
      const { tags } = await suggestBusinessTags({
        projectName: selectedProject?.name ?? project?.title,
        projectCode: selectedProject?.projectCode,
        procurementMethod: selectedProject?.procurementMethod,
        stage: selectedProject?.stage,
        requirement: buildStructuredRequirement() || undefined,
        fileSummary: fileAnalysisContext || undefined,
        vocabulary: vocab,
      });
      if (!tagsUserEditedRef.current) setSelectedTags(tags);
      // 空/失败此前完全静默（实测「点击运行但无结果」无从判断）——给出可行动提示
      if (tags.length === 0) {
        toast.info('暂无与本项目匹配的业务标签——可手动选择，或先在供应商库中补充该领域的供应商及业务标签');
      }
    } catch {
      // 预填失败不阻断选取流程，用户仍可手动选择
      toast.error('AI 标签匹配失败，请稍后重试或手动选择');
    } finally {
      setTagSuggesting(false);
    }
  }, [tagVocab, selectedProject, project, requirementSnapshot, fileAnalysisContext]);

  // 切换/选定项目时重置「用户已编辑」标记并清空搜索（仅真实切换，跳过首挂以保留会话恢复的标签）
  const firstProjectRef = useRef(true);
  useEffect(() => {
    if (firstProjectRef.current) { firstProjectRef.current = false; return; }
    tagsUserEditedRef.current = false;
    setTagsUserEdited(false);
    setTagQuery('');
  }, [selectedProject?.id]);

  // 选定项目后即预填业务标签（仅当尚无选中标签时；手动选取模式移除后唯一入口）
  useEffect(() => {
    if (!sessionRestored || !selectedProject || tagVocab.length === 0) return;
    if (tagsUserEditedRef.current) return;
    if (selectedTags.length > 0) return;
    runTagSuggestion();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionRestored, selectedProject?.id, tagVocab.length]);

  // 模态入口：自动解析项目 ID（步骤由 session 恢复决定）；不再按项目名模糊匹配 BidProject——多轮/同名
  // 会误挂旧轮（实录：谈判配置被旧轮固化截标 409 拦截）；id 在手走 ensureBidProject，拿不到兜底严格匹配。
  const autoMatchedRef = useRef(false);
  useEffect(() => {
    if (!defaultProjectTitle || !projects.length || autoMatchedRef.current) return;
    const strict = projects.find(p => p.name === defaultProjectTitle);
    if (strict) {
      autoMatchedRef.current = true;
      setProjectId(strict.id);
      return;
    }
    if (project?.id) {
      autoMatchedRef.current = true;
      getPmBidProject(project.id)
        .then((bp) => { if (bp?.id) setProjectId(bp.id); })
        .catch(() => { autoMatchedRef.current = false; }); // 失败允许下次重试
      return;
    }
    // 不强制跳步——首次进入停留在步骤 1，session 恢复由 restored effect 处理
  }, [defaultProjectTitle, projects, project?.id]);

  // 构建项目上下文供 AI 深度理解采购需求（提升推荐匹配度）
  // requirementText 用于去重：已覆盖的内容不再重复传入
  /** 推荐 prompt 组装（2026-11-04 二次裁定）：项目标题 + 结构化条件——文字段（业绩/其他）仅入文书不进推荐 */
  const buildStructuredRequirement = useCallback(() => {
    const parts: string[] = [];
    const title = selectedProject?.name || defaultProjectTitle || project?.title;
    if (title) parts.push(`【项目】${title}`);
    if (selectedTags.length > 0) parts.push(`【业务标签】${selectedTags.join('、')}`);
    const hc = hardConditions;
    if (hc.industries?.length) parts.push(`【行业要求】${hc.industries.join('、')}`);
    if (hc.qualifications?.length) {
      const labelOf = (k: string) => hardVocab?.qualifications.find((d) => d.key === k)?.label || k;
      parts.push(`【资质要求】${hc.qualifications.map((q) => `${labelOf(q.key)}${q.required ? '（必须）' : '（优先）'}`).join('、')}`);
    }
    const p = hc.performance;
    if (p && (p.years || p.minCount || p.keywords?.length)) {
      parts.push(`【业绩要求】${p.years ? `近${p.years}年` : ''}${p.minCount ? `≥${p.minCount}项` : ''}${p.keywords?.length ? `，关键词：${p.keywords.join('、')}` : ''}`);
    }
    if (hc.minGrade) parts.push(`【评价等级】不低于${hc.minGrade}级`);
    // 补充说明两段（已由提示词约束为简洁、不复读门槛的定性描述）——对选商有语义指导价值，一并送入推荐（2026-11-04 用户裁定）
    if (reqSpecial.trim()) parts.push(`【业绩补充】\n${reqSpecial.trim()}`);
    if (reqOther.trim()) parts.push(`【其他】\n${reqOther.trim()}`);
    return parts.join('\n');
  }, [selectedProject, defaultProjectTitle, project, selectedTags, hardConditions, hardVocab, reqSpecial, reqOther]);

  const buildProjectContext = useCallback((requirementText?: string): Record<string, string> | undefined => {
    const ctx: Record<string, string> = {};
    const req = (requirementText || '').trim();
    // 判断 value 是否已被需求文本覆盖（子串匹配，任一方向）
    const isCovered = (value: string) => {
      if (!req || !value) return false;
      const v = value.trim();
      return v.length >= 8 && (req.includes(v) || v.includes(req));
    };

    // 元数据字段：始终传入（用户手写需求中极少包含）
    if (project?.title) ctx['项目名称'] = project.title;
    if (project?.procurementMethod) ctx['采购方式'] = project.procurementMethod;
    if (project?.procurementCategory) ctx['采购类别'] = project.procurementCategory;
    if (project?.requesterDepartment) ctx['需求部门'] = project.requesterDepartment;
    if (project?.budgetAmount != null) ctx['预算金额'] = `${Number(project.budgetAmount).toLocaleString('zh-CN')} 元`;

    // 内容字段：仅当需求文本未覆盖时才传入（避免重复膨胀 token）
    if (project?.projectReason && !isCovered(project.projectReason)) ctx['立项事由'] = project.projectReason;
    if (project?.supplierRequirements && !isCovered(project.supplierRequirements)) ctx['供方要求'] = project.supplierRequirements;
    if (project?.projectOverview && !isCovered(project.projectOverview)) ctx['采购内容'] = project.projectOverview;
    if (project?.biddingUnits && !isCovered(project.biddingUnits)) ctx['参与的供应商'] = project.biddingUnits;

    // 文件分析摘要来自 docx 解析，用户需求文本中不包含 → 始终传入
    if (fileAnalysisContext) ctx['文件分析摘要'] = fileAnalysisContext;

    return Object.keys(ctx).length > 0 ? ctx : undefined;
  }, [project, fileAnalysisContext]);

  const run = async () => {
    const text = buildStructuredRequirement();
    if (!text) { setError('请至少填写一项采购需求'); return; }
    setError(''); setLoading(true); setResult(null);
    try {
      // companyId=项目归属公司：admin 场景把 AI 候选池收敛到该公司（非 admin 由后端强制本人公司）
      const res = await recommendSuppliers({ requirement: text, tags: selectedTags.length ? selectedTags : undefined, maxCount, projectContext: buildProjectContext(text), companyId: project?.companyId || undefined, hardConditions: activeHardConditions });
      setResult(res);
      setShortlist(new Map());
      setStep(isDirect ? 3 : 2); // 直采无审核候选步，直达确认通知（2026-11-18）
      if (res.recommendations.length === 0) setError(NO_MATCH_ERROR);
      // Capture history ID for later shortlist save
      const { getSelectionHistory } = await import('@/lib/api/supplier');
      const history = await getSelectionHistory().catch(() => []);
      if (history.length > 0) setSavedHistoryId(history[0].id);
    } catch (e: any) { toast.error(userFacingMessage(e, '智能推荐失败')); }
    setLoading(false);
  };

  /** 增选：排除已入围供应商，追加推荐 */
  const handleAddMore = async () => {
    setAddMoreLoading(true);
    setAddMoreOpen(false);
    try {
      const text = buildStructuredRequirement() || selectedProject?.name || project?.title || '采购需求';
      const excludeIds = [...new Set([...shortlist.keys(), ...(result?.recommendations || []).map(r => r.supplierId)])];
      const res = await recommendSuppliers({
        requirement: text,
        tags: selectedTags.length ? selectedTags : undefined,
        maxCount: addMoreCount,
        excludedSupplierIds: excludeIds,
        projectContext: buildProjectContext(text),
        companyId: project?.companyId || undefined,
        hardConditions: activeHardConditions,
      });
      if (res.recommendations.length > 0) {
        setResult(prev => prev ? { ...prev, recommendations: [...prev.recommendations, ...res.recommendations] } : res);
        setAddMoreIds(prev => {
          const n = new Set(prev);
          res.recommendations.forEach(r => n.add(r.supplierId));
          return n;
        });
        toast.success(`已增选 ${res.recommendations.length} 家供应商`);
      } else {
        toast.warning('未找到新的候选供应商');
      }
    } catch (e: any) { toast.error(userFacingMessage(e, '增选失败')); }
    setAddMoreLoading(false);
  };

  /** 将润色/模板文本按【标题】拆回结构化字段 */
  /** 润色/模板文本按【标题】拆回字段（2026-11-04 二次裁定：仅业绩要求/其他两段；历史五段文本的概况/经营范围/资质段忽略） */
  const parsePolishedResult = useCallback((text: string) => {
    const sections = text.split(/(?=【)/g);
    const map: Record<string, string> = {};
    for (const s of sections) {
      const m = s.match(/^【(.+?)】\n?([\s\S]*)/);
      if (m) map[m[1].trim()] = m[2].trim();
    }
    let performance = map['业绩要求'] || map['特殊要求'] || '';
    let other = map['其他'] || '';

    // 条目级语义纠偏（LLM 常把服务/商务条款写进业绩段）：
    // 业绩段中命中服务类关键词且不含业绩语义的条目 → 迁入「其他」段（确定性规则，不依赖模型听话）
    const SERVICE_RE = /运输|安装|调试|培训|质保|保修|维修|响应|到场|备件|售后|报价|限价|付款|结算|供货周期|交付/;
    const PERF_RE = /业绩|案例|合同|项目经验|供货记录|应用案例|同类|近.{0,3}年/;
    if (performance) {
      const kept: string[] = [];
      const moved: string[] = [];
      for (const line of performance.split('\n').filter((l) => l.trim())) {
        if (PERF_RE.test(line) || !SERVICE_RE.test(line)) kept.push(line);
        else moved.push(line);
      }
      performance = kept.join('\n');
      if (moved.length > 0) other = other ? other + '\n' + moved.join('\n') : moved.join('\n');
    }

    setReqSpecial(performance);
    setReqOther(other || (Object.keys(map).length === 0 ? text.trim() : ''));
  }, []);

  const generateRequirement = useCallback(async () => {
    setReqGenerating(true);
    try {
      const contextParts: string[] = [];
      if (project) {
        contextParts.push('--- 采购需求阶段 ---');
        if (project.title) contextParts.push(`项目名称：${project.title}`);
        if (project.requesterDepartment) contextParts.push(`申请部门：${project.requesterDepartment}`);
        if (project.procurementCategory) contextParts.push(`采购类别：${project.procurementCategory}`);
        if (project.budgetAmount) contextParts.push(`预算金额：${Number(project.budgetAmount).toLocaleString('zh-CN')} 元`);
        if (project.demandProject) contextParts.push(`所属项目：${project.demandProject}`);
        if (project.demandContractNumber) contextParts.push(`合同编号：${project.demandContractNumber}`);
        contextParts.push('');
        contextParts.push('--- 采购立项阶段 ---');
        if (project.procurementMethod) contextParts.push(`采购方式：${project.procurementMethod}`);
        if (project.projectReason) contextParts.push(`立项事由：${project.projectReason}`);
        if (project.supplierRequirements) contextParts.push(`供应商资质要求：${project.supplierRequirements}`);
        if (project.initiationDate) contextParts.push(`立项日期：${project.initiationDate}`);
        if (project.projectOverview) contextParts.push(`项目概况：${project.projectOverview}`);
      }
      if (fileAnalysisContext) {
        contextParts.push('');
        contextParts.push(`--- 采购文件阶段（${tenderDocumentLabel(project?.procurementMethod)}/采购公告）---`);
        contextParts.push(fileAnalysisContext);
      }
      const additionalContext = contextParts.join('\n');
      const hasContent = !!(reqSpecial.trim() || reqOther.trim());

      // 已设结构化门槛上下文：告知模型哪些系统已设、正文禁止复述（2026-11-04 用户裁定——生成内容须简洁且对选商有指导意义）
      const perf = hardConditions.performance;
      const setCond: string[] = [];
      if (perf?.years || perf?.minCount) {
        setCond.push(`业绩年限/数量门槛已由系统设定（${perf.years ? `近${perf.years}年` : ''}${perf.minCount ? `≥${perf.minCount}项` : ''}）`);
      }
      if ((hardConditions.qualifications || []).length > 0) setCond.push('资质条件已由系统设定');
      if (hardConditions.minGrade) setCond.push(`评价等级门槛已设定（不低于${hardConditions.minGrade}级）`);

      const FORMAT_SPEC = `【业绩要求】（只写"什么算同类"的界定与经验偏好，不写年限/数量门槛）
1.（同类界定：应用场景、工况或规模，如"深孔（≥800m）钻探项目供货经验"）
2.（行业偏好，如"水利、地勘行业案例优先"）

【其他】（只写对供应商有实际约束的服务条款）
1.（供货周期，如"合同签订后60日内完成供货"）
2.（质保响应，如"整机质保12个月，48小时内到场"）`;

      const RULES = `输出铁律：
1. 每段最多2条、每条不超过35字、一句一事。
2. 年限、数量、资质、认证、评价等级等门槛已由系统另行设定${setCond.length > 0 ? `（${setCond.join('；')}）` : ''}——正文禁止出现任何此类门槛。
3. 报价、限价、付款、截止时间、采购方式响应、联合体、"以采购文件为准"等程序性内容一律不写。
4. 项目信息中没有的数字（深度、年限、金额、时限）不得编造；没有可写内容的段落整段省略。`;

      const prompt = hasContent
        ? `根据项目信息重写现有的供应商补充说明，仅输出【业绩要求】【其他】两段，保持【】标题结构与编号列表格式。\n${RULES}\n\n现有内容（大幅精简重写：删除与系统门槛重复的内容与程序性套话）：\n${buildRequirement()}`
        : `根据项目信息（来自采购需求、采购立项、采购文件）撰写供应商补充说明（供供应商自评与采购文书引用），严格按以下结构与铁律输出编号列表：\n\n${FORMAT_SPEC}\n${RULES}`;

      // 硬性条件 AI 预填（2026-11-04 spec）：与五段文本并行、只从词表选；手动改过则不覆盖（同业务标签范式）
      const hardSuggest = hardCondUserEditedRef.current || !hardVocab || (hardVocab.industries.length === 0 && hardVocab.qualifications.length === 0)
        ? Promise.resolve(null)
        : suggestHardConditions({
            projectContext: additionalContext ? { 项目背景: additionalContext.slice(0, 4000) } : undefined,
            industries: hardVocab.industries.map((i) => i.name),
            qualifications: hardVocab.qualifications.map((q) => ({ key: q.key, label: q.label })),
          }).catch(() => null);
      const [res, hardRes] = await Promise.all([
        polishRequirement({
          text: prompt,
          projectName: selectedProject?.name || defaultProjectTitle || project?.title,
          procurementMethod: selectedProject?.procurementMethod || project?.procurementMethod,
          deadline: selectedProject?.deadline,
          additionalContext: additionalContext || undefined,
        }),
        hardSuggest,
      ]);
      parsePolishedResult(res.polished);
      if (hardRes?.hardConditions && !hardCondUserEditedRef.current) setHardConditions(hardRes.hardConditions);
      toast.success(hasContent ? '需求已润色' : '需求已生成');
    } catch (e: any) { toast.error(userFacingMessage(e, '生成失败')); }
    setReqGenerating(false);
  }, [project, fileAnalysisContext, selectedProject, defaultProjectTitle, buildRequirement, parsePolishedResult, hardVocab, hardConditions]);

  // 首次进入供应商要求步骤（现为第 1 步）时，若无内容则自动 AI 生成。
  // 须等会话恢复完成（sessionRestored）再判空——已有草稿内容就不触发 AI，仅在空白时生成
  useEffect(() => {
    if (step !== 1 || reqGeneratedRef.current || !sessionRestored) return;
    if (reqSpecial.trim() || reqOther.trim() || (hardConditions.industries?.length || 0) > 0 || (hardConditions.qualifications?.length || 0) > 0) {
      reqGeneratedRef.current = true;
      return;
    }
    reqGeneratedRef.current = true;
    generateRequirement();
  }, [step, generateRequirement, sessionRestored]);

  const handleApplyHistory = (record: SupplierSelectionHistoryRecord) => {
    setRequirement(record.requirement);
    parsePolishedResult(record.requirement);
    setShowHistory(false);
    toast.success('已恢复选取记录');
  };

  const handleApplyHistoryShortlist = (record: SupplierSelectionHistoryRecord, items: SupplierRecommendation[]) => {
    handleApplyHistory(record);
    const newMap = new Map<string, { item: SupplierRecommendation; note: string }>();
    items.forEach((item) => newMap.set(item.supplierId, { item, note: '' }));
    setShortlist(newMap);
    toast.success(`已恢复 ${items.length} 家候选供应商`);
  };

  /** 构建通知上下文（正选 + 各轮补选共用，确保 RSVP 链接内容一致） */
  const buildNotifyContext = useCallback(() => {
    const ctxParts: string[] = [];
    if (fileAnalysisContext) ctxParts.push(fileAnalysisContext);
    const deadline = (selectedProject as any)?.deadline || (project as any)?.deadline || undefined;
    return {
      projectName: selectedProject?.name || project?.title,
      projectCode: (project as any)?.projectCode || selectedProject?.projectCode || undefined,
      deadline: deadline ? new Date(deadline).toLocaleDateString('zh-CN') : undefined,
      procurementMethod: project?.procurementMethod || (selectedProject as any)?.procurementMethod,
      procurementCategory: project?.procurementCategory,
      budgetAmount: project?.contractAmount != null
        ? `最高限价 ${Number(project.contractAmount).toLocaleString('zh-CN')}`
        : project?.budgetAmount ? `${Number(project.budgetAmount).toLocaleString('zh-CN')} 元` : undefined,
      requesterDepartment: project?.requesterDepartment,
      projectReason: project?.projectReason,
      supplierRequirements: (project as any)?.supplierRequirements,
      projectOverview: (project as any)?.projectOverview,
      fileAnalysisContext: ctxParts.join('\n') || undefined,
    };
  }, [fileAnalysisContext, selectedProject, project]);

  // ── 固定语句模板（2026-10-27 用户口径·同日修订）：关键词外全部固定；供应商名称与确认链接逐家自动填充 ──
  // 不做任何占位兜底：关键词缺失由发送前校验直接报错（missingKeywordLabels），拼装只吃合格输入。
  // 拼接计算：项目名尾部与固定语「采购项目」重叠时去重——名尾=「采购项目」直接用、名尾=「采购」接「项目」、其余接「采购项目」（仅拼接处，与后端 template 分支同口径）。
  const projectPhrase = (projectName: string): string =>
    projectName.endsWith('采购项目') ? projectName
      : projectName.endsWith('采购') ? `${projectName}项目`
        : `${projectName}采购项目`;
  const composeInviteMessage = (supplierName: string, kw: { company: string; projectName: string; projectCode: string; method: string }, link: string) =>
    `${supplierName} 您好！${kw.company}现邀请贵公司参与${projectPhrase(kw.projectName)}（项目编号：${kw.projectCode}），采购方式为${kw.method}。请在24小时内登录供应商门户或直接点击 ${link} 确认是否参加本次采购邀请，若超时则视为自动放弃；`;
  const inviteTitle = (kw: { projectName: string }) => `关于${projectPhrase(kw.projectName)}候选供应商邀请的通知`;
  const missingKeywordLabels = (): string[] => {
    const miss: string[] = [];
    if (!notifyKeywords.company.trim()) miss.push('归属公司');
    if (!notifyKeywords.projectName.trim()) miss.push('项目名称');
    if (!notifyKeywords.projectCode.trim()) miss.push('项目编号');
    if (!notifyKeywords.method.trim()) miss.push('采购方式');
    return miss;
  };

  /** 邀请短信关键词输入行（正选通知/补选重邀两步共用——handleRerunNotify 与正选同款硬校验，
   *  重邀步此前只读展示、校验失败时当前步无输入框可补（2026-10-29 与专家抽取候补同病，就地可改） */
  const renderKeywordInputs = () => (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
      {INVITE_KEYWORD_FIELDS.map(f => (
        <label key={f.key} className="flex items-center gap-2.5">
          <span className="w-[76px] shrink-0 text-[11px] font-bold text-[var(--muted-foreground)]">{f.label}</span>
          <input
            value={notifyKeywords[f.key]}
            onChange={e => setNotifyKeywords(prev => ({ ...prev, [f.key]: e.target.value }))}
            placeholder={f.ph}
            className="workbench-input flex-1 text-xs !h-8" />
        </label>
      ))}
    </div>
  );

  /** 固定语句模板视图（正选/补选共用）：蓝色加粗=关键词名称（同「确认链接」形态），不随取值变化；逐家实际内容见供应商表行展开预览。 */
  const renderInviteTemplate = () => (
    <p className="rounded-lg px-3 py-2.5 text-xs leading-relaxed break-all text-[var(--foreground)]" style={{ background: 'oklch(0.972 0.012 258 / 0.55)' }}>
      <b className="font-semibold text-[var(--accent-strong)]">受邀供应商名称</b>
      {' 您好！'}
      <b className="font-semibold text-[var(--accent-strong)]">归属公司</b>
      {'现邀请贵公司参与'}
      <b className="font-semibold text-[var(--accent-strong)]">项目名称</b>
      {'采购项目（项目编号：'}
      <b className="font-semibold text-[var(--accent-strong)]">项目编号</b>
      {'），采购方式为'}
      <b className="font-semibold text-[var(--accent-strong)]">采购方式</b>
      {'。请在24小时内登录供应商门户或直接点击 '}
      <b className="font-semibold text-[var(--accent-strong)]">确认链接</b>
      {' 确认是否参加本次采购邀请，若超时则视为自动放弃。'}
    </p>
  );

  /** 表格行展开·逐家实际发送内容：关键词实时取值蓝色加粗（结构须与 composeInviteMessage 同文同序）。 */
  const renderSupplierMessage = (supplierName: string, sid: string) => {
    const link = notifyRsvpTokens[sid] || '';
    return (
      <p className="text-xs leading-relaxed break-all text-[var(--foreground)]">
        <b className="font-semibold text-[var(--accent-strong)]">{supplierName}</b>
        {' 您好！'}
        <b className="font-semibold text-[var(--accent-strong)]">{notifyKeywords.company}</b>
        {'现邀请贵公司参与'}
        <b className="font-semibold text-[var(--accent-strong)]">{projectPhrase(notifyKeywords.projectName)}</b>
        {'（项目编号：'}
        <b className="font-semibold text-[var(--accent-strong)]">{notifyKeywords.projectCode}</b>
        {'），采购方式为'}
        <b className="font-semibold text-[var(--accent-strong)]">{notifyKeywords.method}</b>
        {'。请在24小时内登录供应商门户或直接点击 '}
        <b className="font-semibold text-[var(--accent-strong)]">{link || '（回执链接生成中…）'}</b>
        {' 确认是否参加本次采购邀请，若超时则视为自动放弃。'}
      </p>
    );
  };

  // 签发/补齐逐家 RSVP 回执链接（contentMode:'template'——无 LLM 毫秒级；后端幂等，PENDING 行复用同 token）
  const tokenFetchRef = useRef(false);
  const ensureRsvpTokens = async (
    entries: Array<[string, { item: SupplierRecommendation }]>,
    force = false,
  ): Promise<Record<string, string>> => {
    if (tokenFetchRef.current) return {};
    // force（2026-10-27「刷新须有实质作用」）：对全部名单强制换发新链接（后端仅未回复行换新 token）；否则只补缺失
    const target = force ? entries : entries.filter(([sid]) => !notifyRsvpTokens[sid]);
    if (target.length === 0) return {};
    tokenFetchRef.current = true;
    setNotifyLinksLoading(true);
    try {
      // 关键词透传（用户手改优先，未填回退项目数据）——RSVP 概要与后端模板校验与界面所见一致
      const ctx = buildNotifyContext();
      const res = await generateNotificationContent({
        ...ctx,
        projectName: notifyKeywords.projectName || ctx.projectName,
        projectCode: notifyKeywords.projectCode || ctx.projectCode,
        procurementMethod: notifyKeywords.method || ctx.procurementMethod,
        requesterName: notifyKeywords.company || undefined,
        contentMode: 'template',
        forceNewRsvpToken: force || undefined,
        supplierNames: target.map(([, v]) => v.item.name),
        supplierIds: target.map(([sid]) => sid),
        // 关联性铁律（2026-11-26 稳健轮）：落库载荷携带入口 PMI id（恒正确）——BP 解析态
        // 曾跨项目泄漏把回执行/快照写进别的项目；后端自行 canonical 化到 BP。
        projectId: (project as any)?.id || projectId || null,
        validityDays: 1,
      });
      if (res.rsvpTokens) setNotifyRsvpTokens(prev => ({ ...prev, ...res.rsvpTokens }));
      return res.rsvpTokens || {};
    } catch (e: any) {
      toast.error(userFacingMessage(e, '回执链接生成失败'));
      return {};
    } finally {
      tokenFetchRef.current = false;
      setNotifyLinksLoading(false);
    }
  };

  // 进入确认通知步骤（step 3）：初始化关键词（自项目数据，仅首次）+ 签发逐家回执链接
  useEffect(() => {
    if (step !== 3 || notified) return;
    if (shortlist.size === 0) return;
    setNotifyKeywords(kw => kw.projectName ? kw : {
      company: (project as any)?.companyName || '四川省水利发展集团有限公司',
      projectName: selectedProject?.name || project?.title || '',
      projectCode: (project as any)?.projectCode || selectedProject?.projectCode || '',
      method: project?.procurementMethod || (selectedProject as any)?.procurementMethod || '',
    });
    void ensureRsvpTokens([...shortlist.entries()]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, notified, shortlist, notifyRsvpTokens]);

  // 关键词/回执链接变化 → 重算逐家消息（固定语句 + 逐家名称/链接）；发送后冻结不再重算
  useEffect(() => {
    if (notified || shortlist.size === 0) return;
    const m = new Map<string, { title: string; body: string }>();
    for (const [sid, { item: r }] of shortlist) {
      m.set(sid, { title: inviteTitle(notifyKeywords), body: composeInviteMessage(r.name, notifyKeywords, notifyRsvpTokens[sid] || '') });
    }
    setNotifyPerSupplier(m);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notified, shortlist, notifyKeywords, notifyRsvpTokens]);

  // 补选轮同口径：关键词/链接变化重算补选消息（发送后冻结）
  useEffect(() => {
    if (rerunNotified || rerunShortlist.size === 0) return;
    const m = new Map<string, { title: string; body: string }>();
    for (const [sid, { item: r }] of rerunShortlist) {
      m.set(sid, { title: inviteTitle(notifyKeywords), body: composeInviteMessage(r.name, notifyKeywords, notifyRsvpTokens[sid] || '') });
    }
    setRerunNotifyPerSupplier(m);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rerunNotified, rerunShortlist, notifyKeywords, notifyRsvpTokens]);

  const handleNotify = async () => {
    // 前置硬校验（2026-10-27 用户口径：不做兜底，失败直接报告失败）
    const missingKw = missingKeywordLabels();
    if (missingKw.length > 0) { toast.error(`短信关键词未填写：${missingKw.join('、')}——请补全后再发送`); return; }
    const noToken = [...shortlist.entries()].filter(([sid]) => !notifyRsvpTokens[sid]).map(([, v]) => v.item.name);
    if (noToken.length > 0) { toast.error(`回执链接未生成：${noToken.join('、')}——请点击「重新生成回执链接」后重试`); return; }
    setNotifySending(true);
    try {
      const tokens = { ...notifyRsvpTokens };
      const ids = [...shortlist.keys()];
      // ★ 兜底：将虚构 direct- ID 解析为供应商库中的真实 ID（历史会话可能缓存了旧虚构 ID）
      const idMap = new Map<string, string>();
      for (const sid of ids) {
        if (sid.startsWith('direct-')) {
          const name = shortlist.get(sid)?.item.name || '';
          if (name) {
            try {
              const r = await getSupplierList({ status: 'APPROVED', search: name, pageSize: 20 });
              const exact = r.items.find(s => s.name === name);
              const fuzzy = r.items.find(s => s.name.includes(name) || name.includes(s.name));
              const found = exact || fuzzy;
              if (found) idMap.set(sid, found.id);
            } catch {}
          }
        }
      }
      // 渠道即所选（站内+短信；电话渠道 2026-10-27 已下线，filter 防御旧会话异常态）
      const channels = notifyChannels.filter(c => c !== 'phone');
      // 用 Set 去重统计：同一供应商走多个渠道只计 1 家
      const sentSupplierIds = new Set<string>();
      const notFoundSupplierIds = new Set<string>();
      for (const sid of ids) {
        const realId = idMap.get(sid) || sid; // 用真实 ID 发送
        const supplierName = shortlist.get(sid)!.item.name;
        const link = tokens[sid]!; // 站内信点击直达该供应商专属回执页（前置校验已确保非空）
        const content = composeInviteMessage(supplierName, notifyKeywords, link);
        const r = await notifySuppliers({ supplierIds: [realId], channels, type: 'SELECTION_NOTIFY', title: inviteTitle(notifyKeywords), content, link });
        if (r.sent > 0) sentSupplierIds.add(realId);
        if (r.notFound > 0) notFoundSupplierIds.add(realId);
      }
      const totalSent = sentSupplierIds.size;
      const totalNotFound = notFoundSupplierIds.size;
      setNotified(true);
      setNotifyNotFound(totalNotFound);
      // 发送打戳（2026-10-20 用户口径）：时间轴「供应商邀请」= 一键通知点击时刻——
      // 与 rsvp 行写入同 id 空间（projectId 兜底 PMI id）；失败不阻断流程
      const stampProjectId = (project as any)?.id || projectId;
      if (stampProjectId && sentSupplierIds.size > 0) {
        markInvitedNotified(stampProjectId, [...sentSupplierIds]).catch(() => {});
      }
      setCompleted(false);
      toast.success(`已通知 ${totalSent} 家供应商${totalNotFound > 0 ? `，${totalNotFound} 家未找到关联账户` : ''}`);
      setConfirmations(new Map([...shortlist.keys()].map(sid => [sid, 'pending' as const])));
      setStep(neg ? attachStep : baseConfirmStep);
      void loadRsvpList();
    } catch (e: any) { toast.error(userFacingMessage(e, '通知发送失败')); }
    setNotifySending(false);
  };

  // 取某供应商的实际通知内容（由关键词+固定语句自动拼装；发送用，展示走 renderSupplierMessage）
  const getSupplierMessage = (sid: string): { title: string; body: string } => {
    const m = notifyPerSupplier.get(sid);
    return m ?? { title: '', body: '' };
  };
  const handleBatchAdd = (count?: number) => {
    if (!result) return;
    const merge = new Map(shortlist);
    const toAdd = count ? result.recommendations.slice(0, count) : result.recommendations;
    toAdd.forEach((r) => { if (!merge.has(r.supplierId)) merge.set(r.supplierId, { item: r, note: '' }); });
    setShortlist(merge);
    toast.success(`已加入 ${merge.size} 家候选`);
  };

  const saveShortlistToHistory = async () => {
    if (!savedHistoryId) return;
    await updateSelectionShortlist(savedHistoryId, [...shortlist.keys()]).catch(() => {});
  };

  const toggleShortlist = (r: SupplierRecommendation) => {
    setShortlist(prev => { const n = new Map(prev); n.has(r.supplierId) ? n.delete(r.supplierId) : n.set(r.supplierId, { item: r, note: '' }); return n; });
  };
  const toggleShortlistAndSave = (r: SupplierRecommendation) => {
    toggleShortlist(r);
    setTimeout(() => saveShortlistToHistory(), 100);
  };
  const updateNote = (supplierId: string, note: string) => {
    setShortlist(prev => { const n = new Map(prev); const e = n.get(supplierId); if (e) n.set(supplierId, { ...e, note }); return n; });
  };
  const moveShortlistItem = (from: number, to: number) => {
    const entries = [...shortlist.entries()]; if (to < 0 || to >= entries.length) return;
    const [moved] = entries.splice(from, 1); entries.splice(to, 0, moved); setShortlist(new Map(entries));
  };
  const moveRerunShortlistItem = (from: number, to: number) => {
    const entries = [...rerunShortlist.entries()]; if (to < 0 || to >= entries.length) return;
    const [moved] = entries.splice(from, 1); entries.splice(to, 0, moved); setRerunShortlist(new Map(entries));
  };
  const buildExportHeader = () => {
    const lines: string[] = [];
    lines.push('═══════════════════════════════════');
    lines.push('  供应商候选名单');
    lines.push('═══════════════════════════════════');
    if (project) {
      lines.push('');
      lines.push('【项目情况】');
      if (project.title) lines.push(`  项目名称：${project.title}`);
      if (project.procurementMethod) lines.push(`  采购方式：${project.procurementMethod}`);
      if (project.procurementCategory) lines.push(`  采购类别：${project.procurementCategory}`);
      if (project.requesterDepartment) lines.push(`  申请部门：${project.requesterDepartment}`);
      if (project.requesterName) lines.push(`  申请人：${project.requesterName}`);
      if (project.budgetAmount) lines.push(`  预算金额：${Number(project.budgetAmount).toLocaleString('zh-CN')} 元`);
      if (project.supplierRequirements) lines.push(`  供方要求：${project.supplierRequirements.slice(0, 300)}`);
      if (project.projectReason) lines.push(`  立项事由：${project.projectReason.slice(0, 300)}`);
    } else if (selectedProject) {
      lines.push('');
      lines.push('【项目情况】');
      if (selectedProject.name) lines.push(`  项目名称：${selectedProject.name}`);
      if (selectedProject.procurementMethod) lines.push(`  采购方式：${METHOD_LABELS[selectedProject.procurementMethod] || selectedProject.procurementMethod}`);
      if (selectedProject.projectCode) lines.push(`  项目编号：${selectedProject.projectCode}`);
    }
    lines.push('');
    lines.push('【选取原则】');
    lines.push(`  选取方式：AI 智能选取（基于采购需求语义匹配）`);
    if (selectedTags.length) lines.push(`  业务标签：${selectedTags.join('、')}`);
    if (result) {
      lines.push(`  候选池规模：${result.candidatePool} 家`);
      lines.push(`  匹配度区间：≥85 强匹配 / ≥70 较匹配 / ≥55 可考虑 / 弱匹配`);
    }
    lines.push('');
    lines.push(`  候选数量：${shortlist.size} 家`);
    lines.push(`  导出时间：${new Date().toLocaleString('zh-CN')}`);
    lines.push('');
    lines.push('───────────────────────────────────');
    lines.push('');
    return lines.join('\n');
  };

  const buildExportText = () => {
    const header = buildExportHeader();
    const body = [...shortlist.entries()].map(([_, { item: r, note }], i) => {
      const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
      return [`${i + 1}. ${r.name}`,
        `   公司体制类型：${r.enterpriseType || '—'}  匹配度：${r.matchScore}  ${scoreLabel(r.matchScore)}`,
        `${r.reason !== '手动选取' ? `   推荐理由：${r.reason}` : ''}`,
        contact ? `   联系人：${contact.name} ${contact.phone}` : '',
        note ? `   备注：${note}` : '',
      ].filter(Boolean).join('\n');
    }).join('\n\n');
    return header + body;
  };
  const copyList = async () => { if (shortlist.size === 0) return; if (await copyToClipboard(buildExportText())) toast.success('已复制到剪贴板'); else toast.error('复制失败，请手动复制'); };
  // 附件上传（谈判采购）——2026-11-06 上传进度条：api.upload XHR 轨带字节进度
  const handleAttachUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachUploading(true);
    setAttachUpPct(0);
    for (const f of Array.from(files)) {
      try {
        const fd = new FormData(); fd.append('file', f);
        const data = await api.upload<{ id: string; originalName?: string; size?: number }>('/upload?category=general', fd, {
          onProgress: (l, t) => setAttachUpPct(t > 0 ? Math.round((l / t) * 100) : 0),
        });
        setAttachFiles(prev => [...prev, { id: data.id, name: data.originalName || f.name, size: data.size || f.size }]);
      } catch (e) {
        toast.error(`「${f.name}」上传失败：${userFacingMessage(e, '请稍后重试')}`);
      }
    }
    setAttachUploading(false);
    setAttachUpPct(null);
  };

  // 确认配置：将谈判配置（时间/附件/下载方式）后台推送给供应商端
  const handleConfirmConfig = async () => {
    const pid = (project as any)?.id || projectId;
    if (!pid) { toast.error('未关联项目'); return; }
    setConfigSending(true);
    try {
      await sendNegotiationConfig({
        projectId: pid,
        supplierIds: [...shortlist.keys()],
        acquireStartTime: acquireFrom ? acquireFrom.replace('T', ' ') : '',
        acquireEndTime: acquireTo ? acquireTo.replace('T', ' ') : '',
        bidOpeningTime: bidAt ? bidAt.replace('T', ' ') : '',
        refFileKeys: [...refFileKeys],
        attachFileIds: attachFiles.map(f => f.id),
        downloadMode,
        downloadPassword: downloadMode === 'encrypted' ? downloadPassword : undefined,
      });
      setConfigSent(true);
      toast.success('谈判配置已下发，供应商可在供应商门户查看');
    } catch (e: any) {
      toast.error(userFacingMessage(e, '配置下发失败'));
    }
    setConfigSending(false);
  };

  const reset = () => { setStepInner(1); setMaxStepReached(1); setResult(null); setShortlist(new Map()); setNotified(false); setConfirmations(new Map()); setNotifyNotFound(0); setCompleted(false); setError(''); setFileContextLoaded(false); setFileAnalysisContext(''); setManualSearch(''); setManualSuppliers([]); setManualTotal(0); setNotifyRsvpTokens({}); setIsRerun(false); setRerunShortlist(new Map()); setRerunResult(null); setRerunConfirmations(new Map()); setRerunNotified(false); setRerunNotifyPerSupplier(new Map()); setRerunHistory([]); setConfigSent(false); setTimeConfirmed(false); setAttachFiles([]); setRefFileKeys(new Set()); setDownloadMode('free'); setDownloadPassword(''); setShowManualAdd(false); setShowRerunManualAdd(false); setAddMoreIds(new Set()); setNotifyKeywords({ company: '', projectName: '', projectCode: '', method: '' }); try { localStorage.removeItem(`supplier-selection-state${project?.id ? `:${project.id}` : ''}`); } catch {} deleteDraft(`supplier-selection${project?.id ? `:${project.id}` : ''}`).catch(() => {}); };

  // 切换入口项目的整会话重置（2026-11-26 稳健轮）：弹窗复用实例换绑项目时，上一项目的
  // 名单/通知/确认/草稿不得带入新项目（今日 2601↔2602 系列事故的污染源头）——重置后
  // 保存链以干净初值写入新项目桶。首挂不触发（保留会话恢复语义）；声明于 reset 之后。
  useEffect(() => {
    if (!pendingSwitchResetRef.current) return;
    pendingSwitchResetRef.current = false;
    sessionSwitchingRef.current = false;
    reset();
  });

  // 补选 handlers
  const openRerun = () => setShowRerunDialog(true);
  const continueRerun = () => {
    setShowRerunDialog(true);
  };

  const confirmRerun = (mode: 'ai' | 'manual') => {
    // 将当前轮归档到历史记录（仅在用户实际选择补选方式后）
    if (rerunShortlist.size > 0) {
      setRerunHistory(prev => [...prev, { shortlist: new Map(rerunShortlist), confirmations: new Map(rerunConfirmations), notifyPerSupplier: new Map(rerunNotifyPerSupplier) }]);
    }
    setShowRerunDialog(false);
    setRerunMode(mode);
    if (!isRerun) setIsRerun(true);
    setRerunShortlist(new Map());
    setRerunResult(null);
    setRerunNotified(false);
    setRerunConfirmations(new Map());
    setRerunNotifyPerSupplier(new Map());
    // 目标步骤：当前轮归档后的新轮次第一步
    const willArchive = rerunShortlist.size > 0 ? 1 : 0;
    const nextRound = rerunHistory.length + willArchive;
    const targetPickStep = baseConfirmStep + 1 + nextRound * 3;
    setStep(targetPickStep);
    if (mode === 'manual') return;
    // 智能选取：沿用需求 + 标签，排除所有已选（正选+历史补选）
    // 补选数量 = 未参加数 + 1（pending 不算，避免待确认者最终确认后多补）
    setRerunLoading(true);
    const excludeIds = [...shortlist.keys(), ...previousRerunShortlist.keys(), ...rerunShortlist.keys()];
    const totalDeclined = [...allSupplierStatuses.values()].filter(s => s === 'declined').length;
    const need = totalDeclined + 1;
    const rerunReq = buildStructuredRequirement() || selectedProject?.name || project?.title || '';
    recommendSuppliers({ requirement: rerunReq, tags: selectedTags.length ? selectedTags : undefined, maxCount: need, excludedSupplierIds: excludeIds, projectContext: buildProjectContext(rerunReq), companyId: project?.companyId || undefined, hardConditions: activeHardConditions })
      .then(res => { setRerunResult(res); setRerunLoading(false); })
      .catch(() => { setRerunLoading(false); toast.error('补选推荐失败'); });
  };

  const toggleRerunShortlist = (r: SupplierRecommendation) => {
    setRerunShortlist(prev => { const n = new Map(prev); n.has(r.supplierId) ? n.delete(r.supplierId) : n.set(r.supplierId, { item: r, note: '' }); return n; });
  };

  const toggleRerunManual = (s: Supplier) => {
    const sid = s.id;
    setRerunShortlist(prev => {
      const n = new Map(prev);
      if (n.has(sid)) { n.delete(sid); return n; }
      n.set(sid, { item: { supplierId: sid, name: s.name, matchScore: 0, reason: '手动补选', enterpriseType: (s as any).enterpriseType, industry: (s as any).industry ?? null, contacts: (s as any).contacts || [], activeProjects: 0 }, note: '' });
      return n;
    });
  };

  const handleRerunManualSearch = async () => {
    if (!rerunManualSearch.trim()) return;
    setRerunManualLoading(true);
    try {
      const res = await getSupplierList({ search: rerunManualSearch.trim(), status: 'APPROVED', pageSize: 20 });
      const items = (res as any).items ?? (res as any).data ?? res ?? [];
      setRerunManualSuppliers(Array.isArray(items) ? items : []);
    } catch { toast.error('供应商搜索失败'); }
    setRerunManualLoading(false);
  };

  // 补选手动搜索防抖（自动关联搜索）
  const rerunSearchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!rerunManualSearch.trim() || rerunMode !== 'manual' || step !== rerunPickStep) return;
    clearTimeout(rerunSearchTimerRef.current);
    rerunSearchTimerRef.current = setTimeout(() => { handleRerunManualSearch(); }, 300);
    return () => clearTimeout(rerunSearchTimerRef.current);
  }, [rerunManualSearch, rerunMode, step, rerunPickStep]);

  // 进入补选通知步骤：为补选供应商签发/补齐 RSVP 回执链接（增量幂等；消息体由关键词重算 effect 自动生成）
  useEffect(() => {
    if (step !== rerunNotifyStep || !isRerun) return;
    if (rerunShortlist.size === 0) return;
    void ensureRsvpTokens([...rerunShortlist.entries()]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, rerunNotifyStep, isRerun, rerunShortlist, notifyRsvpTokens]);

  const handleRerunNotify = async () => {
    if (rerunShortlist.size === 0) { toast.error('补选名单为空'); return; }
    // 前置硬校验（与正选同口径：不做兜底，失败直接报告失败）
    const missingKw = missingKeywordLabels();
    if (missingKw.length > 0) { toast.error(`短信关键词未填写：${missingKw.join('、')}——请补全后再发送`); return; }
    const noToken = [...rerunShortlist.entries()].filter(([sid]) => !notifyRsvpTokens[sid]).map(([, v]) => v.item.name);
    if (noToken.length > 0) { toast.error(`回执链接未生成：${noToken.join('、')}——请点击「重新生成回执链接」后重试`); return; }
    setRerunNotifySending(true);
    try {
      const tokens = { ...notifyRsvpTokens };
      // 渠道即所选（电话渠道已下线，filter 防御旧会话异常态）
      const channels = notifyChannels.filter(c => c !== 'phone');
      // 用 Set 去重统计：同一供应商走多个渠道只计 1 家（与正选 handleNotify 同口径）
      const sentSupplierIds = new Set<string>();
      const notFoundSupplierIds = new Set<string>();
      for (const [sid, { item: r }] of rerunShortlist) {
        const link = tokens[sid]!; // 站内信点击直达回执页（前置校验已确保非空）
        const content = composeInviteMessage(r.name, notifyKeywords, link);
        const res = await notifySuppliers({ supplierIds: [sid], channels, type: 'SELECTION_NOTIFY', title: inviteTitle(notifyKeywords), content, link }).catch(() => ({} as any));
        if (res.sent > 0) sentSupplierIds.add(sid);
        if (res.notFound > 0) notFoundSupplierIds.add(sid);
      }
      const totalSent = sentSupplierIds.size;
      const totalNotFound = notFoundSupplierIds.size;
      setRerunNotified(true);
      setRerunConfirmations(new Map([...rerunShortlist.keys()].map(sid => [sid, 'pending' as const])));
      // 补选轮发送打戳（同正选口径；后端仅补空，不覆盖首轮通知时刻）
      const stampProjectId = (project as any)?.id || projectId;
      if (stampProjectId && sentSupplierIds.size > 0) {
        markInvitedNotified(stampProjectId, [...sentSupplierIds]).catch(() => {});
      }
      toast.success(`已通知 ${totalSent} 家补选供应商${totalNotFound > 0 ? `，${totalNotFound} 家未找到关联账户` : ''}`);
      setStep(finalConfirmStep);
      void loadRsvpList();
    } catch (e: any) { toast.error(userFacingMessage(e, '通知发送失败')); }
    setRerunNotifySending(false);
  };

  // 合并名单与确认状态（正选 + 历史补选 + 当前补选）
  const allShortlist = useMemo(() => new Map([...shortlist, ...previousRerunShortlist, ...rerunShortlist]), [shortlist, previousRerunShortlist, rerunShortlist]);

  // 手动搜索供应商（2026-11-18 用户裁定：必须输入关键词——空搜索不浏览全库不出清单；
  // term 参数供 compositionend 直传输入框当前值，规避组词落定前的状态闭包过期）
  const handleManualSearch = async (term?: string) => {
    const kw = (term ?? manualSearch).trim();
    if (!kw) { setManualSuppliers([]); setManualTotal(0); return; }
    setManualLoading(true);
    try {
      const res = await getSupplierList({ search: kw, status: 'APPROVED', pageSize: 20 });
      const items = (res as any).items ?? (res as any).data ?? res ?? [];
      setManualSuppliers(Array.isArray(items) ? items : []);
      setManualTotal((res as any).total ?? (Array.isArray(items) ? items.length : 0));
    } catch { toast.error('供应商搜索失败'); }
    setManualLoading(false);
  };

  // 输入即搜（2026-11-18 用户裁定）：防抖 400ms 热加载，无需点搜索钮；
  // IME 组词中不触发（compositionend 后由 onCompositionEnd 直接搜）
  const manualComposingRef = useRef(false);
  useEffect(() => {
    if (manualComposingRef.current) return;
    const kw = manualSearch.trim();
    if (!kw) { setManualSuppliers([]); setManualTotal(0); return; }
    const t = setTimeout(() => { void handleManualSearch(); }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manualSearch]);

  // 手动将供应商加入候选名单（构造虚拟 SupplierRecommendation）
  const toggleManualSupplier = (s: Supplier) => {
    const sid = s.id;
    setShortlist(prev => {
      const n = new Map(prev);
      if (n.has(sid)) { n.delete(sid); return n; }
      const r: SupplierRecommendation = {
        supplierId: sid,
        name: s.name,
        matchScore: 0,
        reason: '手动选取',
        enterpriseType: (s as any).enterpriseType,
        industry: (s as any).industry ?? null,
        contacts: (s as any).contacts || [],
        activeProjects: 0,
      };
      n.set(sid, { item: r, note: '' });
      return n;
    });
  };

  // 第 5 步：完成本批次选取（记录汇总、清空会话，给采购员闭环）
  const completeSelection = () => {
    // 「未参加」同时覆盖供应商拒绝参加与超时弃权两种（两个数这里分不开）
    const summary = `已记录：${confirmedCount} 家确认 / ${declinedCount} 家未参加 / ${pendingCount} 家待确认`;
    toast.success(summary);
    setCompleted(true);
    // 完成后清空会话，下次进入从第 1 步开始（2026-09-28 审计 S6 修复：此前裸键/服务端
    // 草稿没删，旧向导重进即复活）。2026-09-29 三审 P1：persist effect 的 2s 防抖会在
    // 删后把 completed 草稿写回服务端——必须先掐掉定时器并清空 draftPayloadRef 再删。
    setTimeout(() => {
      if (draftSyncRef.current) { clearTimeout(draftSyncRef.current); draftSyncRef.current = null; }
      draftPayloadRef.current = '';
      try { localStorage.removeItem(sessionKey); } catch { /* ignore */ }
      deleteDraft(draftKey).catch(() => { /* 草稿删除失败不阻塞完成 */ });
    }, 500);
  };

  // 第 5 步：经办人代回应/代变更（2026-10-21 回执锁定口径重设计）：回执锁定后不再点击循环切换，
  // 代确认/代拒绝走弹窗——必填理由落 InvitationRsvp.staffReason + 轨迹 STAFF_MARKED；「确认→拒绝」后端
  // 联动通知供应商（RSVP_OVERRIDDEN）并计回执经历；本地三套确认 Map（正选/补选/历史轮）同源刷新。
  const [proxyMark, setProxyMark] = useState<{
    sid: string; name: string;
    target: 'ACCEPTED' | 'DECLINED';
    current: 'pending' | 'confirmed' | 'declined';
  } | null>(null);
  const [proxyReason, setProxyReason] = useState('');
  const [proxySubmitting, setProxySubmitting] = useState(false);
  // 回执轨迹展开（按行）：点行内时钟图标查看 通知→自答→代变更 全程留痕
  const [expandedTrailSid, setExpandedTrailSid] = useState<string | null>(null);

  const openProxyMark = (sid: string, name: string, target: 'ACCEPTED' | 'DECLINED', current: 'pending' | 'confirmed' | 'declined') => {
    setProxyReason('');
    setProxyMark({ sid, name, target, current });
  };

  const submitProxyMark = async () => {
    if (!proxyMark) return;
    if (proxyReason.trim().length < 5) { toast.error('请填写理由（至少 5 个字），将展示在回执看板'); return; }
    const pid = (project as any)?.id || projectId;
    if (!pid) { toast.error('缺少项目上下文，无法代回应'); return; }
    setProxySubmitting(true);
    try {
      await markRsvpManual(pid, proxyMark.sid, proxyMark.target, proxyReason.trim());
      toast.success(proxyMark.target === 'ACCEPTED' ? `已代为确认：${proxyMark.name}` : `已代为拒绝：${proxyMark.name}`);
      // 本地三套确认 Map 即时对齐；回执看板（含新轨迹/理由）由 loadRsvpList 刷新
      const local: 'confirmed' | 'declined' = proxyMark.target === 'ACCEPTED' ? 'confirmed' : 'declined';
      if (shortlist.has(proxyMark.sid)) setConfirmations(prev => new Map(prev).set(proxyMark.sid, local));
      if (rerunShortlist.has(proxyMark.sid)) setRerunConfirmations(prev => new Map(prev).set(proxyMark.sid, local));
      setRerunHistory(prev => prev.map(h => h.shortlist.has(proxyMark.sid)
        ? { ...h, confirmations: new Map(h.confirmations).set(proxyMark.sid, local) }
        : h));
      setProxyMark(null);
      void loadRsvpList();
    } catch (e: any) {
      toast.error(userFacingMessage(e, '代回应提交失败，请重试'));
    } finally {
      setProxySubmitting(false);
    }
  };
  // 确认状态派生统计
  const confirmedCount = [...confirmations.values()].filter(s => s === 'confirmed').length;
  const declinedCount = [...confirmations.values()].filter(s => s === 'declined').length;
  const pendingCount = shortlist.size - confirmedCount - declinedCount;

  // 可复用：供应商确认行（2026-10-21 重设计）——回执号/回执时间/备注/代回应标注/理由
  // 全量展示；操作从「点击循环切换」改为 代确认/代拒绝/代为变更（弹窗必填理由留痕）
  const renderSupplierRow = (
    sid: string, r: SupplierRecommendation, idx: number,
    status: 'pending' | 'confirmed' | 'declined',
    badge?: '正选' | '补选',
    roundLabel?: string,
    showTags?: boolean,
  ) => {
    const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
    const rsvpItem = filteredRsvp?.items.find(it => it.supplierId === sid);
    const isOriginal = badge === '正选';
    const tags = (r.tags || []).slice(0, 4);
    const trailOpen = expandedTrailSid === sid;
    const statusPill =
      status === 'confirmed'
        ? { label: '已确认', color: 'var(--success)', bg: 'color-mix(in oklch, var(--success) 12%, transparent)' }
        : status === 'declined'
          // 拒绝参加与超时弃权分开叫：超时弃权不是供应商拒绝（术语基线 3.5 回执状态统一「拒绝」）
          ? { label: rsvpItem?.respondentType === 'SYSTEM' ? '超时弃权' : '已拒绝参加', color: 'var(--danger)', bg: 'color-mix(in oklch, var(--danger) 10%, transparent)' }
          : { label: '待确认', color: 'var(--muted-foreground)', bg: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' };
    return (
      <div key={sid} className="rounded-xl px-4 py-3 transition-shadow"
        style={{ background: 'oklch(1 0 0 / 0.42)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), 1px 1px 2px oklch(0.55 0.03 258 / 0.05)' }}>
        <div className="flex items-center gap-3">
        <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[8px] text-[10px] font-extrabold text-white tabular-nums"
          style={{ background: isOriginal ? 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))' : 'linear-gradient(135deg, oklch(0.55 0.14 150), oklch(0.48 0.12 150))' }}>{idx + 1}</span>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-bold text-[var(--foreground)] truncate flex items-center gap-1.5">
            {r.name}
            {/* 回执号=供应商自答凭证（2026-10-21 用户口径）：经办人代回应/代变更的行不展示 */}
            {rsvpItem && rsvpItem.respondentType !== 'STAFF' && (
              <span className="text-[10px] font-mono text-[var(--muted-foreground)] shrink-0" title={`回执号 #${rsvpItem.rsvpNo}`}>#{rsvpItem.rsvpNo}</span>
            )}
          </div>
          <div className="text-[10px] text-[var(--muted-foreground)] tabular-nums">
            {showTags && tags.length > 0
              ? tags.map(t => (
                  <span key={t} className="inline-flex items-center rounded-[4px] px-1 py-0.5 mr-1 text-[9px] font-semibold"
                    style={{ background: 'color-mix(in oklch, var(--accent) 8%, transparent)', color: 'var(--accent-strong)' }}>{t}</span>
                ))
              : <>匹配 <span style={{ color: scoreVar(r.matchScore) }} className="font-bold">{r.matchScore}</span></>
            }
            {contact ? ` · ${contact.name} ${contact.phone}` : ''}
            {/* 回执时间（2026-10-21 用户口径：代变更不覆盖原回执——供应商自答时刻与代变更时刻一并记录） */}
            {rsvpItem?.respondentType === 'STAFF' && rsvpItem.supplierRespondedAt
              ? ` · 供应商自答于 ${new Date(rsvpItem.supplierRespondedAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}（原${rsvpItem.supplierStatus === 'ACCEPTED' ? '确认参加' : '拒绝参加'}）· 代变更于 ${rsvpItem.respondedAt ? new Date(rsvpItem.respondedAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'}`
              : rsvpItem?.respondedAt ? ` · 回执于 ${new Date(rsvpItem.respondedAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''}
            {/* 作答方标注：经办人代回应 / 超时自动弃权（无标注=供应商链接自答） */}
            {rsvpItem?.respondentType === 'STAFF' && (
              <span className="ml-1 inline-flex items-center gap-0.5 rounded-[4px] px-1 py-0.5 text-[9px] font-bold"
                style={{ background: 'color-mix(in oklch, var(--warning) 14%, transparent)', color: 'var(--warning)' }}
                title={`经办人代回应${rsvpItem.respondedByName ? `：${rsvpItem.respondedByName}` : ''}`}>
                <User size={9} />经办人代回应{rsvpItem.respondedByName ? ` · ${rsvpItem.respondedByName}` : ''}
              </span>
            )}
            {rsvpItem?.respondentType === 'SYSTEM' && (
              <span className="ml-1 inline-flex items-center rounded-[4px] px-1 py-0.5 text-[9px] font-bold"
                style={{ background: 'color-mix(in oklch, var(--muted-foreground) 12%, transparent)', color: 'var(--muted-foreground)' }}>
                超时自动弃权
              </span>
            )}
          </div>
          {/* 硬性条件核验矩阵（2026-11-04 spec）：✓满足 / ○资料缺失(黄,悬停提示人工核实) / ✗不满足 / 优先项灰✓ */}
          {(() => {
            const checks = result?.conditionsCheck?.find(c => c.supplierId === sid)?.checks
              ?? rerunResult?.conditionsCheck?.find(c => c.supplierId === sid)?.checks;
            if (!checks || checks.length === 0) return null;
            return (
              <div className="mt-1 flex flex-wrap gap-1">
                {checks.map(ch => (
                  <span key={`${ch.type}-${ch.label}`}
                    title={ch.detail || (ch.status === 'PASS' ? '已核验满足' : ch.status === 'MISSING' ? '库内未见该资料，请人工核实' : '不满足')}
                    className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold"
                    style={{
                      color: ch.status === 'PASS' ? (ch.required ? 'var(--success)' : 'var(--muted-foreground)') : ch.status === 'MISSING' ? 'var(--warning)' : 'var(--danger)',
                      background: `color-mix(in oklch, var(${ch.status === 'PASS' ? (ch.required ? '--success' : '--muted-foreground') : ch.status === 'MISSING' ? '--warning' : '--danger'}) 10%, transparent)`,
                    }}>
                    {ch.label}{ch.status === 'PASS' ? '✓' : ch.status === 'MISSING' ? '○' : '✗'}
                  </span>
                ))}
              </div>
            );
          })()}
          {/* 供应商回执备注（回执页「备注」填写内容；放弃时常见档期冲突/资质说明等） */}
          {rsvpItem?.note && (
            <div className="mt-1 flex items-start gap-1.5 rounded-[6px] px-2 py-1 max-w-full"
              title={rsvpItem.note}
              style={{
                background: rsvpItem.status === 'DECLINED' ? 'color-mix(in oklch, var(--danger) 7%, transparent)' : 'color-mix(in oklch, var(--accent) 6%, transparent)',
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.4)',
              }}>
              <MessageSquare size={10} className={`mt-[3px] shrink-0 ${rsvpItem.status === 'DECLINED' ? 'text-[var(--danger)]' : 'text-[var(--accent)]'}`} />
              <span className="text-[10px] leading-4 truncate text-[var(--foreground)]">
                <span className="font-bold text-[var(--muted-foreground)]">回执备注：</span>{rsvpItem.note}
              </span>
            </div>
          )}
          {/* 经办人代回应理由（必填落库；与供应商自答备注分列展示） */}
          {rsvpItem?.staffReason && (
            <div className="mt-1 flex items-start gap-1.5 rounded-[6px] px-2 py-1 max-w-full"
              title={rsvpItem.staffReason}
              style={{
                background: 'color-mix(in oklch, var(--warning) 8%, transparent)',
                boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.4)',
              }}>
              <User size={10} className="mt-[3px] shrink-0 text-[var(--warning)]" />
              <span className="text-[10px] leading-4 truncate text-[var(--foreground)]">
                <span className="font-bold text-[var(--muted-foreground)]">代回应理由：</span>{rsvpItem.staffReason}
              </span>
            </div>
          )}
        </div>
        {badge && <span className="text-[9px] font-bold rounded px-1.5 py-0.5 shrink-0" style={{ background: isOriginal ? 'color-mix(in oklch, var(--accent) 12%, transparent)' : 'color-mix(in oklch, var(--success) 12%, transparent)', color: isOriginal ? 'var(--accent-strong)' : 'var(--success)' }}>{roundLabel ? `${badge}${roundLabel}` : badge}</span>}
        {/* 回执轨迹开关（2026-10-21 用户口径：理由全量记录）：代回应理由当前值会被后续
            变更覆盖——每次的理由/时刻/操作人在轨迹里，入口必须显眼（原小时钟图标不显眼） */}
        {rsvpItem && (rsvpItem.trail?.length ?? 0) > 0 && (
          <button onClick={() => setExpandedTrailSid(trailOpen ? null : sid)}
            title="回执轨迹：通知发送 → 供应商回执 → 经办人变更，每次理由全量留痕" // copy-lint-allow: 按钮有可见文字「回执轨迹」，这句只是悬浮补充说明
            className={`neu-btn-xs !px-2 shrink-0 gap-1 ${trailOpen ? 'is-warning' : ''}`}>
            <Clock3 size={11} />轨迹({rsvpItem.trail!.length})
          </button>
        )}
        {/* 操作区：供应商回执一次性锁定——采购端只保留留痕的代回应/代变更通道 */}
        {status === 'pending' ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <button onClick={() => openProxyMark(sid, r.name, 'ACCEPTED', status)}
              title="电话或线下核实后代为确认参加，必填理由并留痕"
              className="neu-btn-xs !py-1.5 !px-3 is-success">代确认</button>
            <button onClick={() => openProxyMark(sid, r.name, 'DECLINED', status)}
              title="代为拒绝参加，必填理由并留痕"
              className="neu-btn-xs !py-1.5 !px-3 is-danger">代拒绝</button>
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="inline-flex items-center rounded-[8px] px-3 py-1.5 text-[11px] font-bold whitespace-nowrap"
              style={{ color: statusPill.color, background: statusPill.bg }}>
              {statusPill.label}
            </span>
            <button onClick={() => openProxyMark(sid, r.name, status === 'confirmed' ? 'DECLINED' : 'ACCEPTED', status)}
              title="经办人代为变更回执，必填理由；由确认改为拒绝将通知供应商并计入其邀请回执经历" // copy-lint-allow: 按钮有可见文字「代为变更」，这句只是悬浮补充说明
              className="neu-btn-xs !py-1.5 !px-3">代为变更</button>
          </div>
        )}
        </div>
        {/* 回执轨迹时间线（行内展开） */}
        {trailOpen && rsvpItem && (
          <div className="mt-2 border-t pt-2" style={{ borderColor: 'color-mix(in oklch, var(--muted-foreground) 15%, transparent)' }}>
            <div className="text-[9px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)] mb-1.5">回执轨迹</div>
            <div className="space-y-1">
              {(rsvpItem.trail ?? []).map((t, i) => {
                const actionLabel: Record<string, string> = {
                  NOTIFIED: '邀请通知已发送', RESPONDED: '供应商回执', STAFF_MARKED: '经办人代变更', AUTO_DECLINED: '超时自动弃权',
                };
                const actorLabel = t.actorType === 'STAFF' ? `（${t.actorName || '经办人'}）` : '';
                const statusCn = (s: string | null) => (s === 'ACCEPTED' ? '确认参加' : s === 'DECLINED' ? '拒绝参加' : '待回执');
                const changeLabel = t.fromStatus && t.toStatus && t.fromStatus !== t.toStatus
                  ? `：${statusCn(t.fromStatus)} → ${statusCn(t.toStatus)}`
                  : '';
                return (
                  <div key={i} className="flex items-start gap-2 text-[10px] leading-4">
                    <span className="shrink-0 tabular-nums text-[var(--muted-foreground)]">{new Date(t.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                    <span className="font-bold text-[var(--foreground)] shrink-0">{actionLabel[t.action] ?? t.action}{actorLabel}{changeLabel}</span>
                    {t.reason && <span className="text-[var(--warning)] truncate" title={t.reason}>理由：{t.reason}</span>}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  // 过滤 RSVP 列表：仅展示当前候选名单中供应商的回执记录
  // 同一供应商可能有多条 RSVP 记录（如多次生成通知），优先取已有回执结果的记录；
  // 若全部 PENDING 则取最新一条，确保已确认/已拒绝参加的状态不被新生成的 PENDING 记录覆盖。
  const filteredRsvp = useMemo(() => {
    if (!rsvpList) return null;
    const supplierIds = new Set([...shortlist.keys(), ...previousRerunShortlist.keys(), ...rerunShortlist.keys()]);
    const latestBySupplier = new Map<string, typeof rsvpList.items[number]>();
    // rsvpList.items 按 createdAt desc 排序（最新在前）
    for (const it of rsvpList.items) {
      if (!supplierIds.has(it.supplierId)) continue;
      const existing = latestBySupplier.get(it.supplierId);
      if (!existing) { latestBySupplier.set(it.supplierId, it); continue; }
      // 如有已回执的记录优先保留（避免最新但未回执的记录覆盖已回执的旧记录）
      if (existing.status === 'PENDING' && it.status !== 'PENDING') {
        latestBySupplier.set(it.supplierId, it);
      }
    }
    if (latestBySupplier.size === 0) return null;
    const items = [...latestBySupplier.values()];
    const counts = { ACCEPTED: 0, DECLINED: 0, PENDING: 0 };
    for (const it of items) counts[it.status]++;
    return { ...rsvpList, total: items.length, items, counts };
  }, [rsvpList, shortlist, previousRerunShortlist, rerunShortlist]);

  // supplierId → RSVP 回执状态映射（供渲染时合并到 rerunHistory 的 confirmations）
  const rsvpStatusBySupplier = useMemo(() => {
    if (!filteredRsvp?.items) return new Map<string, 'pending' | 'confirmed' | 'declined'>();
    const m = new Map<string, 'pending' | 'confirmed' | 'declined'>();
    for (const it of filteredRsvp.items) {
      m.set(it.supplierId, it.status === 'ACCEPTED' ? 'confirmed' : it.status === 'DECLINED' ? 'declined' : 'pending');
    }
    return m;
  }, [filteredRsvp]);

  // 统一计算每个供应商的实际显示状态（正选/补选/历史补选），保证统计与行显示完全一致
  const allSupplierStatuses = useMemo(() => {
    const m = new Map<string, 'pending' | 'confirmed' | 'declined'>();
    // 正选：RSVP 已同步到 confirmations，直接取值
    for (const sid of shortlist.keys()) {
      const manual = confirmations.get(sid) || 'pending';
      const rsvp = rsvpStatusBySupplier.get(sid);
      m.set(sid, (rsvp && rsvp !== 'pending') ? rsvp : manual);
    }
    // 历史补选
    for (const h of rerunHistory) {
      for (const [sid] of h.shortlist) {
        const manual = h.confirmations.get(sid) || 'pending';
        const rsvp = rsvpStatusBySupplier.get(sid);
        m.set(sid, (rsvp && rsvp !== 'pending') ? rsvp : manual);
      }
    }
    // 当前补选
    for (const sid of rerunShortlist.keys()) {
      const manual = rerunConfirmations.get(sid) || 'pending';
      const rsvp = rsvpStatusBySupplier.get(sid);
      m.set(sid, (rsvp && rsvp !== 'pending') ? rsvp : manual);
    }
    return m;
  }, [shortlist, confirmations, rerunHistory, rerunShortlist, rerunConfirmations, rsvpStatusBySupplier]);

  const allConfirmationStats = useMemo(() => {
    let confirmed = 0, declined = 0;
    for (const s of allSupplierStatuses.values()) {
      if (s === 'confirmed') confirmed++;
      else if (s === 'declined') declined++;
    }
    return { confirmed, declined, pending: allSupplierStatuses.size - confirmed - declined, total: allSupplierStatuses.size };
  }, [allSupplierStatuses]);

  // 同步 RSVP 回执到 confirmations/rerunConfirmations：
  // 缺失的条目补上，pending 的条目覆盖；已手动设为 confirmed/declined 的不覆盖。
  // 正选只写 confirmations，补选只写 rerunConfirmations——避免 allSupplierStatuses 合并时 stale 历史 Map 覆盖正确值。
  // 对账（2026-11-26 跨项目代确认实录）：名单内供应商在服务端无回执行时，本地非 pending
  // 状态必为脏值（自答/代确认都会落行；无行=没发生过——典型即代确认写到了别的项目名下，
  // 本地乐观值残留）→ 归 pending。空列表同样对账（原空列表直接 return 放过脏值）。
  const rerunSids = useMemo(() => new Set([...rerunShortlist.keys(), ...previousRerunShortlist.keys()]), [rerunShortlist, previousRerunShortlist]);
  useEffect(() => {
    if (!filteredRsvp) return; // null=未加载不碰；已加载（含空）即对账
    const serverSids = new Set(filteredRsvp.items.map(it => it.supplierId));
    const syncFor = (prev: Map<string, 'pending' | 'confirmed' | 'declined'>, sidFilter: Set<string>) => {
      const n = new Map(prev);
      for (const item of filteredRsvp.items) {
        if (!sidFilter.has(item.supplierId)) continue;
        const rsvpStatus: 'pending' | 'confirmed' | 'declined' = item.status === 'ACCEPTED' ? 'confirmed' : item.status === 'DECLINED' ? 'declined' : 'pending';
        if (!n.has(item.supplierId) || n.get(item.supplierId) === 'pending') {
          n.set(item.supplierId, rsvpStatus);
        }
      }
      for (const sid of sidFilter) {
        if (!serverSids.has(sid) && n.get(sid) !== 'pending' && n.get(sid) !== undefined) {
          n.set(sid, 'pending');
        }
      }
      return n;
    };
    // 正选 confirmations：RSVP sync 只针对非补选供应商
    setConfirmations(prev => syncFor(prev, new Set([...shortlist.keys()].filter(id => !rerunSids.has(id)))));
    // 补选 rerunConfirmations：RSVP sync 只针对补选供应商
    setRerunConfirmations(prev => syncFor(prev, rerunSids));
  }, [filteredRsvp, rerunSids, shortlist]);

  // 第 3 步：候选名单 sidebar
  const shortlistPanel = (
    <div className="rounded-[18px] p-4 space-y-3 lg:sticky lg:top-20"
      style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Award size={14} className="text-[var(--accent)]" />
          <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">候选名单</h2>
        </div>
        <span className="tabular-nums text-[11px] font-bold text-[var(--foreground)]">{shortlist.size}</span>
      </div>
      {shortlist.size === 0 ? (
        <div className="py-10 text-center">
          <Zap size={24} className="mx-auto mb-3 text-[var(--muted-foreground)]/25" />
          <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">点击推荐结果中的<br /><span className="font-bold text-[var(--accent)]">「加入」</span> 构建名单</p>
        </div>
      ) : (
        <div className="space-y-1.5">
          {[...shortlist.entries()].map(([sid, { item: r }], idx) => {
            const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
            return (
              <div key={sid} className="rounded-[12px] p-2.5 flex items-center gap-2 transition-shadow"
                style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), 1px 1px 2px oklch(0.55 0.03 258 / 0.05)' }}>
                <div className="flex flex-col gap-0.5 shrink-0">
                  <button onClick={() => moveShortlistItem(idx, idx - 1)} disabled={idx === 0} className="p-0.5 text-[var(--muted-foreground)]/30 hover:text-[var(--muted-foreground)] disabled:opacity-15"><ChevronUp size={12} /></button>
                  <button onClick={() => moveShortlistItem(idx, idx + 1)} disabled={idx === shortlist.size - 1} className="p-0.5 text-[var(--muted-foreground)]/30 hover:text-[var(--muted-foreground)] disabled:opacity-15"><ChevronDown size={12} /></button>
                </div>
                <span className="flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[6px] text-[9px] font-extrabold text-white tabular-nums"
                  style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))' }}>{idx + 1}</span>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[12px] font-bold text-[var(--foreground)] truncate">{r.name}</span>
                    <button onClick={() => toggleShortlist(r)} className="shrink-0 text-[var(--muted-foreground)]/20 hover:text-[var(--danger)] transition"><X size={11} /></button>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums">
                    <span className="font-bold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</span>
                    {contact && <span className="text-[var(--muted-foreground)] truncate">{contact.name}</span>}
                  </div>
                </div>
              </div>
            );
          })}
          <div className="flex gap-1.5 pt-1">
            {shortlist.size >= 2 && (
              <button onClick={() => setShowCompare(true)} className="neu-btn-xs w-0 flex-1 justify-center gap-1.5"><Columns3 size={11} />横向对比</button>
            )}
            <button onClick={setShortlist.bind(null, new Map())} className="neu-btn-xs is-danger w-0 flex-1 justify-center gap-1"><X size={11} />清空</button>
          </div>
        </div>
      )}
      {/* 审核候选导航按钮（2026-11-04 用户裁定：推荐启动后不可回第一步——条件即筛选依据，回改应重新发起选取） */}
      {step === 2 && (
          <div className="flex items-center justify-end pt-3 border-t border-[oklch(0.6_0.04_258_/_0.12)]">
            <button onClick={() => setStep(3)} disabled={shortlist.size === 0} className="neu-btn-soft gap-2" title={shortlist.size === 0 ? '请先加入候选供应商' : undefined}>
              下一步：确认通知<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
              {shortlist.size > 0 && <span className="tabular-nums">（{shortlist.size}）</span>}
            </button>
          </div>
      )}
    </div>
  );

  return (
    <div className="space-y-5 pb-8">
      {/* page-hero */}
      {!hideHeader && (
        <div className="page-hero">
          <div className="page-hero__row">
            <div className="page-hero__left">
              <div className="page-hero__icon"><Building2 size={17} /></div>
              <div>
                <div className="page-hero__title">供应商智能选取</div>
                <div className="page-hero__sub">根据采购需求从供应商库中匹配并推荐候选供应商</div>
              </div>
            </div>
            <div className="page-hero__right">
              <button onClick={() => setShowHistory(true)} className="neu-btn-xs gap-1.5">
                <Clock3 size={13} />选取历史
              </button>
              <RulesPopover accentColor="var(--success)">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--muted-foreground)] mb-3">供应商 AI 匹配规则</h3>
                <ol className="space-y-2 text-xs text-[var(--muted-foreground)] leading-relaxed">
                  <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--success)]">1.</span>需求关键词提取：从采购需求描述中提取项目类型、资质要求、技术参数等关键信息</li>
                  <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--success)]">2.</span>候选池粗筛：按业务标签、公司体制类型、历史评价分数进行合规过滤</li>
                  <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--success)]">3.</span>资质与能力评分：综合资质匹配度、历史履约评价、经营范围与项目契合度，形成 0-100 匹配分</li>
                  <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--success)]">4.</span>综合排序：按匹配度降序输出推荐列表，≥85 强匹配 / ≥70 较匹配 / ≥55 可考虑 / 弱匹配</li>
                  <li className="flex gap-2"><span className="flex-shrink-0 font-extrabold text-[var(--success)]">5.</span>候选管理：支持加入/移除候选名单，拖拽排序，添加备注，导出为 TXT 名单</li>
                </ol>
              </RulesPopover>
            </div>
          </div>
        </div>
      )}

      {/* 步骤轨道 */}
      <StepTrack
        steps={steps}
        current={isDirect ? (step === 1 ? 1 : step - 1) : step}
        onStepClick={(s) => setStep(isDirect ? (s === 1 ? 1 : s + 1) : s)}
        reachable={(s) => {
          // 直采显示号→内部号：1→1、2→3、3→4（审核候选内部 2 已删，显示层不出现）
          const si = isDirect ? (s === 1 ? 1 : s + 1) : s;
          if (s === 1) return false; // 第一步不可回访（2026-11-04 用户裁定）：推荐启动即锁定筛选条件
          if (si <= maxStepReached) return true;
          if (si === 3 && !!result) return true;
          if (isRerun) {
            if (si === rerunPickStep) return true;
            if (si === rerunNotifyStep && rerunShortlist.size > 0) return true;
            if (si === finalConfirmStep && rerunNotified) return true;
          }
          return false;
        }}
      />

      {/* 错误横幅在各步骤内容区内渲染（步骤1 底部操作上方、步骤2 结果区顶部）——勿在步骤轨道下再全局渲染，会与内容区横幅双条堆叠（2026-11-06 修复） */}
      {/* 步骤 1：选择项目 + 业务标签 */}
      {step === 1 && (
        <div className="space-y-5">
          {/* 项目信息 — 独立顶部行，无 label */}
          {defaultProjectTitle ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-bold text-[var(--foreground)]">{defaultProjectTitle}</span>
              {project?.projectCode && (
                <span className="rounded-lg bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-2 py-0.5 text-xs font-semibold text-[var(--accent-strong)]">{project.projectCode}</span>
              )}
              {project?.procurementMethod && (
                <span className="rounded-lg bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-2 py-0.5 text-xs font-semibold text-[var(--accent-strong)]">{METHOD_LABELS[project.procurementMethod] || project.procurementMethod}</span>
              )}
            </div>
          ) : selectedProject && projectDetail ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-bold text-[var(--foreground)]">{selectedProject.name}</span>
              {selectedProject.projectCode && (
                <span className="rounded-lg bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-2 py-0.5 text-xs font-semibold text-[var(--accent-strong)]">{selectedProject.projectCode}</span>
              )}
              <span className="rounded-lg bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-2 py-0.5 text-xs font-semibold text-[var(--accent-strong)]">{METHOD_LABELS[selectedProject.procurementMethod] || selectedProject.procurementMethod}</span>
            </div>
          ) : (
            <NeuSelect value={projectId} onChange={e => setProjectId(e.target.value)} className="w-full">
              <option value="">不关联项目</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </NeuSelect>
          )}

          {/* 选取方式（2026-11-18 用户裁定）：仅直接采购分「智能推荐 / 手动选择」两模式；
              其余采购方式（谈判/竞价/邀请/询比）不显示切换，恒为智能推荐 */}
          {isDirect && (
          <div className="flex flex-wrap items-center gap-4">
            <div className="neu-segment" role="group" aria-label="供应商选取方式" data-count="2" data-index={pickMode === 'manual' ? 0 : 1}>
              <span className="neu-segment-thumb" aria-hidden="true" />
              <button
                type="button"
                className="neu-segment-btn"
                aria-pressed={pickMode === 'manual'}
                onClick={() => setPickMode('manual')}
              >
                手动选择
              </button>
              <button type="button" className="neu-segment-btn" aria-pressed={pickMode === 'ai'} onClick={() => setPickMode('ai')}>智能推荐</button>
            </div>
          </div>
          )}

          {(!isDirect || pickMode === 'ai') ? (<>

          {/* 条件筛选卡（2026-11-04 二次裁定）：业务标签（必选）+ 行业/资质/业绩评价（可选）同款 picker 依次放置 */}
          <div className="rounded-[20px] p-5 space-y-4"
            style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-[var(--foreground)]">条件筛选</span>
              <span className="text-[10px] text-[var(--muted-foreground)]">业务标签必选，其余条件可选</span>
            </div>
            {/* ① 业务标签（选取方式仅 AI 智能选取——手动选取已于 2026-10-19 移除；2026-11-04 裁定必选） */}
            <div>
              <label className="text-xs font-extrabold uppercase tracking-[0.08em] text-[var(--muted-foreground)] block mb-1.5">业务标签 <span className="text-[10px] font-bold normal-case text-[var(--danger)]">必选</span></label>
              <BusinessTagsPicker
                tagVocab={tagVocab} selectedTags={selectedTags} tagQuery={tagQuery} setTagQuery={setTagQuery}
                tagSuggesting={tagSuggesting} runTagSuggestion={runTagSuggestion} markTagsEdited={markTagsEdited}
                setSelectedTags={setSelectedTags} removeTag={removeTag} toggleTag={toggleTag} addCustomTag={addCustomTag}
              />
            </div>
            {/* ② 行业 ③ 资质 ④ 业绩与评价（同款设计依次放置） */}
            <HardConditionsSection vocab={hardVocab} value={hardConditions} onChange={changeHardConditions} />
          </div>

          {/* 供应商要求卡（合并自原「描述需求」）：聚焦对供应商的要求，项目上下文 AI 已从项目文件注入 */}
          <div className="rounded-[20px] p-6 space-y-5"
            style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="flex h-7 w-7 items-center justify-center rounded-[9px]" style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), 1px 1px 2px oklch(0.55 0.03 258 / 0.06)' }}>
                  <FileText size={13} className="text-[var(--accent)]" />
                </span>
                <span className="text-sm font-bold text-[var(--foreground)]">补充说明</span>
                <span className="text-[10px] text-[var(--muted-foreground)]">仅入文书，不影响智能推荐</span>
              </div>
              <button onClick={generateRequirement} disabled={reqGenerating} className="neu-btn-xs is-info gap-1.5">
                <Sparkles size={11} />{reqGenerating ? 'AI 生成中…' : (reqSpecial || reqOther) ? '重新生成' : 'AI 按项目文件生成'}
              </button>
            </div>

            <div className="wb-section-rule" />

              {/* 业绩要求（文书） */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[var(--foreground)]">业绩要求</label>
                <AutoTextarea
                  value={reqSpecial}
                  onChange={e => setReqSpecial(e.target.value)}
                  placeholder={'示例：1. 近三年具有至少 3 个同类型钻机供货业绩\n2. 有水利/地勘行业供货案例优先'}
                />
              </div>

              {/* 其他（商务条款，文书） */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[var(--foreground)]">其他 <span className="font-normal text-[var(--muted-foreground)]">（服务响应、交付周期、质保等）</span></label>
                <AutoTextarea
                  value={reqOther}
                  onChange={e => setReqOther(e.target.value)}
                  placeholder="如有其他补充要求，请在此填写…"
                  minRows={1}
                />
              </div>
          </div>

          {error && <div className="rounded-xl px-4 py-3 text-sm font-semibold text-[var(--danger)]" style={{ background: 'color-mix(in oklch, var(--danger) 8%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.3)' }}>{error}</div>}

          {/* 底部操作：直接智能推荐 */}
          <div className="flex items-center justify-end gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--muted-foreground)]">
              <span>推荐</span>
              <NeuSelect value={maxCount} onChange={e => setMaxCount(Number(e.target.value))} className="!w-[60px] !h-7">
                {[1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
              </NeuSelect>
              <span>家供应商</span>
            </div>
            <button onClick={run} disabled={loading || selectedTags.length === 0} title={selectedTags.length === 0 ? '请先选择业务标签（必选）' : undefined} className="neu-btn-primary gap-2">
              <Wand2 size={14} />{loading ? '智能匹配中…' : '开始智能推荐'}
            </button>
          </div>

          </>) : (<>

          {/* 手动选择卡（2026-11-18）：搜索库内全部供应商，自行加入候选名单 */}
          <div className="rounded-[20px] p-5 space-y-4"
            style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-[var(--foreground)]">手动选择供应商</span>
              <span className="text-[10px] text-[var(--muted-foreground)]">搜索库内已入库供应商，加入候选名单</span>
            </div>
            <div className="flex gap-2">
              <div className="flex-1 relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
                <input
                  value={manualSearch}
                  onChange={e => { setManualSearch(e.target.value); if (!e.target.value.trim()) { setManualSuppliers([]); setManualTotal(0); } }}
                  onKeyDown={e => { if (e.key === 'Enter' && !(e.nativeEvent as KeyboardEvent).isComposing) handleManualSearch(); }}
                  onCompositionStart={() => { manualComposingRef.current = true; }}
                  onCompositionEnd={e => { manualComposingRef.current = false; void handleManualSearch(e.currentTarget.value); }}
                  placeholder="输入关键词即自动搜索——供应商名称、标签或经营范围"
                  className="workbench-input w-full !pl-9 !pr-8 text-sm"
                />
                {manualSearch && (
                  <button type="button" onClick={() => { setManualSearch(''); setManualSuppliers([]); setManualTotal(0); }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--muted-foreground)]/50 transition hover:text-[var(--muted-foreground)]">
                    <X size={14} />
                  </button>
                )}
              </div>
              <button onClick={() => handleManualSearch()} disabled={manualLoading} className="neu-btn-soft text-sm gap-1.5">
                <Search size={14} />{manualLoading ? '搜索中…' : '搜索'}
              </button>
            </div>
            {manualLoading ? (
              <div className="py-8 text-center text-sm text-[var(--muted-foreground)]"><Loader2 size={16} className="inline animate-spin mr-1.5" />正在搜索供应商库…</div>
            ) : manualSearch.trim() && manualSuppliers.length > 0 ? (
              <>
                <div className="space-y-1.5 max-h-[340px] overflow-y-auto">
                  {manualSuppliers.map(s => {
                    const inList = shortlist.has(s.id);
                    return (
                      <div key={s.id} className={`flex items-center justify-between rounded-[14px] p-3 ${inList ? 'ring-2 ring-[var(--success)]/20' : ''}`} style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-[var(--foreground)]">{s.name}</span>
                            {(s as any).enterpriseType && <span className="neu-tab-count">{normalizeEnterpriseType((s as any).enterpriseType)}</span>}
                            {inList && <span className="text-[10px] font-bold text-[var(--success)]">✓ 已加入</span>}
                          </div>
                          {(s as any).tags?.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1">
                              {(s as any).tags.slice(0, 5).map((tg: string) => (
                                <span key={tg} className="inline-flex items-center rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-strong)]" style={{ background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>{tg}</span>
                              ))}
                            </div>
                          )}
                        </div>
                        <button onClick={() => toggleManualSupplier(s)} className={`neu-btn-xs flex-shrink-0 ${inList ? 'is-danger' : 'is-success'}`}>
                          {inList ? <><X size={12} />移除</> : <><Plus size={12} />加入</>}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            ) : manualSearch.trim() ? (
              <div className="py-8 text-center text-sm text-[var(--muted-foreground)]">未搜索到匹配的供应商，请调整关键词</div>
            ) : null}
          </div>

          {/* 手动模式底部操作 */}
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-semibold text-[var(--muted-foreground)]">已选 {shortlist.size} 家供应商</span>
            <button onClick={() => setStep(3)} disabled={shortlist.size === 0} title={shortlist.size === 0 ? '请先加入候选供应商' : undefined} className="neu-btn-primary gap-2">
              下一步：确认通知 <ChevronRight size={14} />
            </button>
          </div>

          </>)}
        </div>
      )}

      {/* 步骤 2：审核候选 */}
      {step === 2 && (
        <div className="space-y-5">
          {loading && (
            <div className="rounded-[20px] py-16 text-center" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
              <RefreshCw size={22} className="animate-spin mx-auto mb-4 text-[var(--accent)]" />
              <p className="text-sm font-bold text-[var(--foreground)]">AI 正在分析采购需求</p>
              <p className="mt-2 text-xs text-[var(--muted-foreground)] max-w-sm mx-auto leading-relaxed">需求关键词提取 → 候选池粗筛 → 资质与能力评分 → 综合排序</p>
            </div>
          )}

          {result && !loading && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
              <div className="lg:col-span-2 space-y-4">
                {error && <div className="rounded-xl px-4 py-3 text-sm font-semibold text-[var(--danger)]" style={{ background: 'color-mix(in oklch, var(--danger) 8%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.3)' }}>{error}</div>}

                {/* 智能分析摘要 */}
                <div className="rounded-[20px] p-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                  <div className="flex items-center gap-2 mb-3">
                    <FileSearch size={15} className="text-[var(--accent)]" />
                    <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">智能分析摘要</h2>
                    {result.engine && (
                      <span className="ml-auto rounded-[4px] px-1.5 py-0.5 text-[9px] font-bold"
                        style={{ color: result.engine === 'deepseek' ? 'var(--accent)' : 'var(--warning)', background: `color-mix(in oklch, ${result.engine === 'deepseek' ? 'var(--accent)' : 'var(--warning)'} 14%, transparent)` }}
                        title={result.engine === 'deepseek' ? '由 AI 按语义匹配供应商' : 'AI 服务不可用，已改用关键词匹配（精度较低）'}>
                        {result.engine === 'deepseek' ? 'AI 匹配' : '规则匹配（AI 不可用）'}
                      </span>
                    )}
                  </div>
                  {/* 筛选条件回显（2026-11-04）：第一步锁定后随结果完整展示——标签/行业/资质/业绩/评价+补充说明文字 */}
                  {(selectedTags.length > 0 || activeHardConditions || reqSpecial.trim() || reqOther.trim()) && (
                    <div className="mb-2.5 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      {selectedTags.map(t => (
                        <span key={t} className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-strong)]"
                          style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)' }}>{t}</span>
                      ))}
                      {(activeHardConditions?.industries || []).map(i => (
                        <span key={i} className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--muted-foreground)]"
                          style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>行业·{i}</span>
                      ))}
                      {(activeHardConditions?.qualifications || []).map(q => {
                        const label = hardVocab?.qualifications.find(d => d.key === q.key)?.label || q.key;
                        return (
                          <span key={q.key} className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{ color: q.required ? 'var(--foreground)' : 'var(--muted-foreground)', background: `color-mix(in oklch, var(${q.required ? '--accent' : '--muted-foreground'}) ${q.required ? 12 : 8}%, transparent)` }}>
                            {label}·{q.required ? '必须' : '优先'}
                          </span>
                        );
                      })}
                      {activeHardConditions?.performance && (activeHardConditions.performance.years || activeHardConditions.performance.minCount || activeHardConditions.performance.keywords?.length) && (
                        <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--muted-foreground)]"
                          style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>
                          业绩·{activeHardConditions.performance.years ? `近${activeHardConditions.performance.years}年` : ''}{activeHardConditions.performance.minCount ? `≥${activeHardConditions.performance.minCount}项` : ''}{activeHardConditions.performance.keywords?.length ? `（${activeHardConditions.performance.keywords.join('、')}）` : ''}
                        </span>
                      )}
                      {activeHardConditions?.minGrade && (
                        <span className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--muted-foreground)]"
                          style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>评价·不低于{activeHardConditions.minGrade}级</span>
                      )}
                    </div>
                    {reqSpecial.trim() && (
                      <div className="flex items-start gap-1.5 text-[11px] leading-4">
                        <span className="shrink-0 font-bold text-[var(--muted-foreground)]">业绩要求</span>
                        <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]" title={reqSpecial.trim()}>{reqSpecial.trim().replace(/\n+/g, '；')}</span>
                      </div>
                    )}
                    {reqOther.trim() && (
                      <div className="flex items-start gap-1.5 text-[11px] leading-4">
                        <span className="shrink-0 font-bold text-[var(--muted-foreground)]">其他</span>
                        <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]" title={reqOther.trim()}>{reqOther.trim().replace(/\n+/g, '；')}</span>
                      </div>
                    )}
                    </div>
                  )}
                  <p className="text-sm text-[var(--muted-foreground)] leading-relaxed">{result.summary}</p>
                  <div className="flex gap-5 mt-3 text-xs">
                    <span className="tabular-nums">候选池 <strong className="text-[var(--foreground)]">{result.candidatePool}</strong></span>
                    <span className="tabular-nums">推荐 <strong className="text-[var(--foreground)]">{result.recommendations.length}</strong></span>
                    {result.filteredOut && result.filteredOut.length > 0 && (
                      <button type="button" onClick={() => setShowFilteredOut(v => !v)}
                        className="font-semibold text-[var(--warning)] hover:underline"
                        title="被条件筛选剔除的供应商（必须级不满足）——可复核是否误杀">
                        硬性条件剔除 {result.filteredOutTotal ?? result.filteredOut.length} 家{showFilteredOut ? '（收起）' : '（查看）'}
                      </button>
                    )}
                  </div>
                  {showFilteredOut && result.filteredOut && (
                    <div className="mt-2 max-h-40 overflow-y-auto rounded-xl p-2 text-xs leading-5"
                      style={{ background: 'color-mix(in oklch, var(--warning) 6%, transparent)', boxShadow: 'inset 0 1px 2px oklch(0.5 0.04 258 / 0.05)' }}>
                      {result.filteredOut.map(f => (
                        <div key={f.supplierId} className="flex justify-between gap-3">
                          <span className="shrink-0 font-semibold text-[var(--foreground)]">{f.name}</span>
                          <span className="text-right text-[var(--muted-foreground)]">{f.failedCondition}</span>
                        </div>
                      ))}
                      {(result.filteredOutTotal ?? result.filteredOut.length) > result.filteredOut.length && (
                        <div className="pt-1 text-[10px] text-[var(--muted-foreground)]">仅显示前 {result.filteredOut.length} 家，共剔除 {result.filteredOutTotal} 家</div>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 text-[10px] font-semibold text-[var(--muted-foreground)]">
                  <button onClick={() => handleBatchAdd()} className="neu-btn-xs gap-1"><ListPlus size={12} />全部加入</button>
                  <span className="text-[var(--muted-foreground)]/40">|</span>
                  <button onClick={() => setShowCompare(true)} className="neu-btn-xs gap-1"><Columns3 size={12} />对比</button>
                  <span className="text-[var(--muted-foreground)]/40">|</span>
                  <button onClick={() => { setAddMoreCount(1); setAddMoreOpen(true); }} disabled={addMoreLoading} className="neu-btn-xs gap-1">
                    <Plus size={12} />{addMoreLoading ? '增选中…' : '增选'}
                  </button>
                  <span className="text-[var(--muted-foreground)]/40">|</span>
                  <button onClick={() => setShowManualAdd(v => !v)} className={`neu-btn-xs gap-1 ${showManualAdd ? 'is-active' : ''}`}>
                    <Search size={12} />手动补充
                  </button>
                </div>

                {/* 手动补充搜索面板 */}
                {showManualAdd && (
                  <div className="rounded-[16px] p-4 space-y-3" style={{ background: 'oklch(1 0 0 / 0.58)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                    <div className="flex gap-2">
                      <div className="flex-1 relative">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
                        <input value={manualSearch} onChange={e => { setManualSearch(e.target.value); if (!e.target.value.trim()) { setManualSuppliers([]); setManualTotal(0); } }}
                          onKeyDown={e => { if (e.key === 'Enter' && !(e.nativeEvent as KeyboardEvent).isComposing) handleManualSearch(); }}
                          placeholder="搜索供应商名称、标签或经营范围…" className="workbench-input w-full !pl-9 !pr-8 text-sm" />
                        {manualSearch && (
                          <button type="button" onClick={() => { setManualSearch(''); setManualSuppliers([]); setManualTotal(0); }}
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--muted-foreground)]/50 transition hover:text-[var(--muted-foreground)]">
                            <X size={14} />
                          </button>
                        )}
                      </div>
                      <button onClick={() => handleManualSearch()} disabled={manualLoading} className="neu-btn-soft text-sm gap-1.5">
                        <Search size={14} />{manualLoading ? '搜索中…' : '搜索'}
                      </button>
                    </div>
                    {manualSearch.trim() && manualSuppliers.length > 0 && (
                      <div className="space-y-1.5 max-h-[300px] overflow-y-auto">
                        {manualSuppliers.map(s => {
                          const inList = shortlist.has(s.id);
                          return (
                            <div key={s.id} className={`flex items-center justify-between rounded-[14px] p-3 ${inList ? 'ring-2 ring-[var(--success)]/20' : ''}`} style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm font-bold text-[var(--foreground)]">{s.name}</span>
                                  {(s as any).enterpriseType && <span className="neu-tab-count">{normalizeEnterpriseType((s as any).enterpriseType)}</span>}
                                  {inList && <span className="text-[10px] font-bold text-[var(--success)]">✓ 已加入</span>}
                                </div>
                                {(s as any).tags?.length > 0 && (
                                  <div className="flex flex-wrap gap-1 mt-1">
                                    {(s as any).tags.slice(0, 5).map((tg: string) => (
                                      <span key={tg} className="inline-flex items-center rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-strong)]" style={{ background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>{tg}</span>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <button onClick={() => toggleManualSupplier(s)} className={`neu-btn-xs flex-shrink-0 ${inList ? 'is-danger' : 'is-success'}`}>
                                {inList ? <><X size={12} />移除</> : <><Plus size={12} />加入</>}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* 推荐列表（去重：同一 supplierId 只渲染一次） */}
                {(() => {
                  const seen = new Set<string>();
                  const deduped = result.recommendations.filter(r => seen.has(r.supplierId) ? false : (seen.add(r.supplierId), true));
                  return deduped.map((r, idx) => {
                    const inList = shortlist.has(r.supplierId);
                    const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
                  return (
                    <div key={r.supplierId} className={`rounded-[18px] p-4 transition-shadow duration-200 ${inList ? 'ring-2 ring-[var(--success)]/20' : ''}`}
                      style={{ background: 'oklch(1 0 0 / 0.58)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <div className="flex items-start gap-3">
                        <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[10px] text-[12px] font-extrabold text-white tabular-nums"
                          style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))', boxShadow: '0 2px 6px oklch(0.5 0.12 258 / 0.3)' }}>
                          {idx + 1}
                        </span>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap mb-1.5">
                            <span className="text-sm font-bold text-[var(--foreground)] cursor-pointer hover:text-[var(--accent)] transition" onClick={() => openSupplierDetail(r)}>{r.name}</span>
                            {r.enterpriseType && <span className="neu-tab-count">{normalizeEnterpriseType(r.enterpriseType)}</span>}
                            {addMoreIds.has(r.supplierId) && (
                              <span className="inline-flex items-center rounded-[4px] px-1.5 py-0.5 text-[9px] font-bold text-[var(--warning)]"
                                style={{ background: 'color-mix(in oklch, var(--warning) 12%, transparent)' }}>增选</span>
                            )}
                            {r.evaluation && (
                              <span className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10px] font-extrabold text-white tabular-nums"
                                style={{ background: r.evaluation.level === 'A' ? 'var(--success)' : r.evaluation.level === 'B' ? 'var(--accent)' : r.evaluation.level === 'C' ? 'var(--warning)' : r.evaluation.level === 'D' ? '#ca8a04' : 'var(--danger)' }}>
                                {r.evaluation.level}
                              </span>
                            )}
                            {inList && <span className="text-[10px] font-bold text-[var(--success)]">✓ 已入选</span>}
                          </div>
                          {r.tags && r.tags.length > 0 && (
                            <div className="flex flex-wrap gap-1 mb-2">
                              {r.tags.slice(0, 6).map(tg => (
                                <span key={tg} className="inline-flex items-center rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-strong)]"
                                  style={{ background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>{tg}</span>
                              ))}
                            </div>
                          )}
                          <div className="flex items-center gap-2 mb-2">
                            <div className="flex-1 h-1.5 rounded-full overflow-hidden max-w-[200px]" style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>
                              <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${r.matchScore}%`, background: scoreVar(r.matchScore) }} />
                            </div>
                            <strong className="text-xs tabular-nums font-extrabold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</strong>
                            <span className="rounded-[4px] px-1.5 py-0.5 text-[9px] font-bold" style={{ color: scoreVar(r.matchScore), background: `color-mix(in oklch, ${scoreVar(r.matchScore)} 14%, transparent)` }}>{scoreLabel(r.matchScore)}</span>
                          </div>
                          <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">{r.reason}</p>
                          {contact && <p className="mt-1.5 text-[10px] text-[var(--muted-foreground)]">联系人：{contact.name}{contact.phone ? ` · ${contact.phone}` : ''}{r.legalPerson ? ` · 法人：${r.legalPerson}` : ''}
                            <span className={`ml-2 inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[9px] font-semibold tabular-nums ${r.activeProjects >= 5 ? 'text-[var(--danger)]' : r.activeProjects > 0 ? 'text-[var(--muted-foreground)]' : 'text-[var(--success)]'}`}
                              style={{ background: r.activeProjects >= 5 ? 'color-mix(in oklch, var(--danger) 10%, transparent)' : r.activeProjects > 0 ? 'color-mix(in oklch, var(--foreground) 5%, transparent)' : 'color-mix(in oklch, var(--success) 8%, transparent)' }}>
                              {r.activeProjects >= 5 ? '繁忙' : r.activeProjects > 0 ? '正常' : '空闲'} {r.activeProjects}
                            </span>
                          </p>}
                        </div>
                        <div className="flex flex-col gap-1.5 flex-shrink-0 self-center">
                          <button onClick={() => openSupplierDetail(r)} className="neu-btn-xs w-14 justify-center">详情</button>
                          <button onClick={() => toggleShortlistAndSave(r)} className={`neu-btn-xs w-14 justify-center ${inList ? 'is-success' : ''}`}>
                            {inList ? <><X size={12} />移除</> : <><Plus size={12} />加入</>}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                });
                })()}
              </div>

              {/* 候选名单 sidebar —— 始终显示 */}
              <div className="lg:col-span-1 lg:sticky lg:top-20">{shortlistPanel}</div>
            </div>
          )}

          {/* 空态：两栏布局，右侧始终显示候选名单 */}
          {!result && !loading && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
              <div className="lg:col-span-2">
                <div className="rounded-[20px] py-16 text-center" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                    <Wand2 size={28} className="mx-auto mb-4 text-[var(--muted-foreground)]/30" />
                    <p className="text-sm text-[var(--muted-foreground)]">返回上一步调整需求后重新执行智能推荐</p>
                  </div>
              </div>
              {/* 候选名单 sidebar —— 始终显示 */}
              <div className="lg:col-span-1 lg:sticky lg:top-20">{shortlistPanel}</div>
            </div>
          )}

          {/* 增选数量确认弹窗 */}
          {addMoreOpen && (
            <Modal open onClose={() => setAddMoreOpen(false)} title="增选供应商" size="sm">
              <div className="space-y-4">
                <p className="text-sm text-[var(--muted-foreground)]">按原有业务标签和需求，排除已入围供应商，追加推荐供应商。</p>
                <div className="flex items-center gap-3">
                  <span className="text-sm font-semibold text-[var(--foreground)]">增选数量</span>
                  <div className="neu-tab-bar inline-flex">
                    {[1, 2, 3].map(n => (
                      <button key={n} type="button" onClick={() => setAddMoreCount(n)}
                        className={`neu-tab px-4 py-1.5 text-xs font-bold ${addMoreCount === n ? 'is-active' : ''}`}>
                        {n} 家
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button onClick={() => setAddMoreOpen(false)} className="neu-btn-soft">取消</button>
                  <button onClick={handleAddMore} disabled={addMoreLoading} className="neu-btn-soft gap-1.5">
                    <Wand2 size={13} />{addMoreLoading ? '匹配中…' : '确定增选'}
                  </button>
                </div>
              </div>
            </Modal>
          )}

        </div>
      )}

      {/* 步骤 3：确认通知 */}
      {step === 3 && (
        <div className="space-y-5">
          <div className="rounded-[20px] p-6 space-y-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">确认通知</h2>
                <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                  <strong className="tabular-nums text-[var(--foreground)]">{shortlist.size}</strong> 家候选供应商
                  {shortlist.size > 0 && <span className="ml-2">平均匹配度 <strong className="text-[var(--foreground)]">{Math.round([...shortlist.values()].reduce((s, v) => s + v.item.matchScore, 0) / shortlist.size)}</strong></span>}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => exportShortlistToExcel([...shortlist.values()], selectedProject?.name, { lines: buildExportHeader().split('\n').filter(Boolean) })} className="neu-btn-xs gap-1">
                  <FileSpreadsheet size={11} />导出 Excel
                </button>
                <button onClick={copyList} className="neu-btn-xs gap-1">
                  <Copy size={11} />复制名单
                </button>
              </div>
            </div>

            {/* 候选供应商表（2026-10-27）：名称 + 联系人成表展示 */}
            <div className="neu-table-card !p-0 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="neu-table w-full min-w-[720px]">
                  <thead>
                    <tr>
                      <th style={{ width: 48 }}>#</th>
                      <th>供应商名称</th>
                      <th style={{ width: 130 }}>联系人</th>
                      <th style={{ width: 150 }}>联系电话</th>
                      <th style={{ width: 90 }}>匹配度</th>
                      <th style={{ width: 100 }}>短信预览</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...shortlist.entries()].map(([sid, { item: r }], idx) => {
                      const isExpanded = notifyActiveSupplier === sid;
                      return (
                        <Fragment key={sid}>
                          <tr
                            className="row-clickable"
                            data-selected={isExpanded ? 'true' : undefined}
                            onClick={() => setNotifyActiveSupplier(prev => (prev === sid ? '' : sid))}
                          >
                            <td className="tabular-nums font-semibold text-[var(--muted-foreground)]">{idx + 1}</td>
                            <td className="font-semibold text-[var(--foreground)]">{r.name}</td>
                            <td>
                              {r.contacts?.length
                                ? r.contacts.map((c, i) => (
                                    <div key={i} className="flex items-center gap-1.5 leading-relaxed">
                                      {c.isPrimary && (
                                        <span className="rounded-[4px] px-1 text-[9px] font-bold text-white" style={{ background: 'var(--accent)' }}>主</span>
                                      )}
                                      <span>{c.name}</span>
                                    </div>
                                  ))
                                : <span className="text-[var(--muted-foreground)]">—</span>}
                            </td>
                            <td className="tabular-nums">
                              {r.contacts?.length
                                ? r.contacts.map((c, i) => <div key={i} className="leading-relaxed">{c.phone}</div>)
                                : <span className="text-[var(--muted-foreground)]">—</span>}
                            </td>
                            <td className="tabular-nums font-bold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</td>
                            <td>
                              <button
                                type="button"
                                onClick={e => { e.stopPropagation(); setNotifyActiveSupplier(prev => (prev === sid ? '' : sid)); }}
                                className="neu-btn-xs"
                              >
                                {isExpanded ? '收起' : '预览'}
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr>
                              <td colSpan={6} className="!p-0">
                                <div className="px-4 py-3" style={{ background: 'oklch(1 0 0 / 0.45)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                                  {renderSupplierMessage(r.name, sid)}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="wb-section-rule" />

            {/* 通知设置（2026-10-27）：渠道默认站内+短信（电话已下线）+ 短信关键词设计 */}
            <div className="space-y-4">
              {/* 渠道行 */}
              <div className="flex items-center gap-3 flex-wrap rounded-xl p-3" style={{ background: 'color-mix(in oklch, var(--accent) 5%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6)' }}>
                <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--foreground)] flex-shrink-0">
                  <Send size={12} className="text-[var(--accent)]" />
                  通知渠道
                </span>
                <div className="flex gap-1 rounded-[8px] p-0.5" style={{ background: 'oklch(1 0 0 / 0.45)' }}>
                  {[
                    { key: 'in_app', label: '站内', icon: <MessageSquare size={13} /> },
                    { key: 'sms', label: '短信', icon: <Bell size={13} /> },
                  ].map(ch => {
                    const active = notifyChannels.includes(ch.key);
                    return (
                      <button key={ch.key}
                        onClick={() => setNotifyChannels(prev => active ? prev.filter(c => c !== ch.key) : [...prev, ch.key])}
                        className={`neu-tab flex-row items-center gap-1.5 py-1.5 px-3 ${active ? 'is-active' : ''}`}>
                        {ch.icon}<span className="text-[11px] font-semibold">{ch.label}</span>
                      </button>
                    );
                  })}
                </div>
                {notifyLinksLoading && <span className="text-[11px] italic text-[var(--muted-foreground)]">回执链接生成中…</span>}
                <span className="flex-1" />
                <button onClick={() => { void ensureRsvpTokens([...shortlist.entries()], true).then(r => { if (Object.keys(r).length) toast.success('确认链接已重新生成，未回复供应商换新链接，已回复者保持原链接'); }); }} disabled={notifyLinksLoading || shortlist.size === 0} className="neu-btn-xs gap-1">
                  <RefreshCw size={10} className={notifyLinksLoading ? 'animate-spin' : ''} />重新生成回执链接
                </button>
              </div>

              {/* 短信内容 · 关键词设计（固定语句外仅这些变量可改） */}
              <div className="space-y-3 rounded-[14px] p-4" style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 1px 3px oklch(0.55 0.03 258 / 0.06), -1px -1px 2px oklch(1 0 0 / 0.7)' }}>
                <div className="flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
                  <MessageSquare size={11} /><span>短信内容</span>
                </div>
                {renderInviteTemplate()}
                {renderKeywordInputs()}
                <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                  <div className="flex items-center gap-2.5">
                    <span className="w-[76px] shrink-0 text-[11px] font-bold text-[var(--muted-foreground)]">供应商名称</span>
                    <span className="text-[11px] italic text-[var(--muted-foreground)]">按供应商自动填充（见上表）</span>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="w-[76px] shrink-0 text-[11px] font-bold text-[var(--muted-foreground)]">确认链接</span>
                    <span className="text-[11px] italic text-[var(--muted-foreground)]">逐家回执链接自动生成（24 小时有效）</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className={`flex items-center ${isDirect ? 'justify-end' : 'justify-between'}`}>
            {/* 直采删「上一步：选取供应商」（2026-11-26 用户裁定）——第一步不可回访是
                既定口径，此按钮是唯一漏网回1入口；非直采保留回「审核候选」 */}
            {!isDirect && (
            <button onClick={() => setStep(2)} className="neu-btn-soft gap-2">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：审核候选
            </button>
            )}
            <div className="flex items-center gap-2">
              <button onClick={handleNotify} disabled={notifySending || notified || notifyPerSupplier.size === 0}
                className={`neu-btn-soft gap-2 ${notified ? 'is-success' : ''}`}>
                {notifySending ? <><RefreshCw size={14} className="animate-spin" />发送中…</>
                  : notified ? <><Check size={14} />已通知 {shortlist.size} 家</>
                  : <><Bell size={14} />一键通知 {shortlist.size} 家供应商</>}
              </button>
              <button onClick={() => setStep(neg ? attachStep : baseConfirmStep)} disabled={!notified} className="neu-btn-soft gap-2" title={!notified ? '请先完成一键通知' : undefined}>
                下一步：{neg ? '附件选择' : '供应商确认'}<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 步骤 5（谈判采购）：附件选择 */}
      {step === attachStep && (
        <div className="space-y-5">
          {/* 卡片 1：项目时间确认 */}
          <div className="rounded-[20px] p-6 space-y-4"
            style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center gap-2">
              <Calendar size={15} className="text-[var(--accent)]" />
              <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">项目时间确认</h2>
            </div>
            <p className="text-xs text-[var(--muted-foreground)]">请确认以下项目时间信息无误，确认后将随附件一并发送给候选供应商。</p>
            <div className="space-y-3">
              {/* 采购文件获取时间 — 区间（起止单控件：日期+时刻合一） */}
              <div className="rounded-xl p-3.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6)' }}>
                <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--muted-foreground)] mb-2">采购文件获取时间</div>
                <div className="flex flex-wrap items-center gap-2">
                  <DatetimeInput value={acquireFrom} onChange={v => setAcquireFrom(v)}
                    className="workbench-input !h-8 text-xs" />
                  <span className="text-[11px] font-semibold text-[var(--muted-foreground)]">至</span>
                  <DatetimeInput value={acquireTo} onChange={v => setAcquireTo(v)}
                    className="workbench-input !h-8 text-xs" />
                </div>
              </div>
              {/* 开标时间 — 单点（日期+时刻合一） */}
              <div className="rounded-xl p-3.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6)', maxWidth: 420 }}>
                <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--muted-foreground)] mb-2">开标时间</div>
                <div className="flex flex-wrap items-center gap-2">
                  <DatetimeInput value={bidAt} onChange={v => setBidAt(v)}
                    className="workbench-input !h-8 text-xs" />
                </div>
              </div>
            </div>
            <button
              onClick={() => { setTimeConfirmed(true); toast.success('项目时间已确认'); }}
              disabled={!acquireFrom && !bidAt}
              className={`neu-btn-soft gap-2 ${timeConfirmed ? 'is-success' : ''}`}>
              {timeConfirmed ? <><Check size={13} /> 已确认</> : <><ShieldCheck size={13} /> 确认项目时间无误</>}
            </button>
          </div>

          {/* 卡片 2+3 双栏：引用采购文件 | 上传附件 */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
            {/* 引用采购文件 */}
            <div className="rounded-[20px] p-6 space-y-4"
              style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
              <div className="flex items-center gap-2">
                <FileText size={15} className="text-[var(--accent)]" />
                <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">引用采购文件</h2>
                {refFileKeys.size > 0 && <span className="text-[11px] tabular-nums font-bold text-[var(--accent)] ml-auto">已选 {refFileKeys.size}</span>}
              </div>
              <p className="text-xs text-[var(--muted-foreground)]">从采购文件步骤中勾选文件引用，无需重复上传。</p>
              {projectTenderFiles.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--muted-foreground)]">该项目采购文件步骤暂无文件</div>
              ) : (
                <div className="space-y-1.5 max-h-[300px] overflow-y-auto">
                  {projectTenderFiles.map(f => (
                    <label key={f.objectKey}
                      className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 cursor-pointer transition ${refFileKeys.has(f.objectKey) ? 'ring-1 ring-[var(--accent)]/30' : ''}`}
                      style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                      <input type="checkbox" checked={refFileKeys.has(f.objectKey)}
                        onChange={() => { refFilesTouchedRef.current = true; setRefFileKeys(prev => { const n = new Set(prev); n.has(f.objectKey) ? n.delete(f.objectKey) : n.add(f.objectKey); return n; }); }}
                        className="w-3.5 h-3.5 accent-[var(--accent)] rounded shrink-0" />
                      <span className="flex-1 min-w-0 truncate text-xs font-semibold text-[var(--foreground)]">{f.fileName}</span>
                      <span className="text-[10px] text-[var(--muted-foreground)] shrink-0 tabular-nums">{(f.fileSize / 1024).toFixed(0)} KB</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {/* 上传附件 */}
            <div className="rounded-[20px] p-6 space-y-4"
              style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
              <div className="flex items-center gap-2">
                <Upload size={15} className="text-[var(--accent)]" />
                <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">上传附件</h2>
                <button type="button" onClick={() => setInvitationOpen(true)} disabled={!projectId && !(project as any)?.id}
                  className="neu-btn-xs is-danger gap-1.5 font-bold" title={projectId || project?.id ? `AI 起草${invitationLetterLabel(project?.procurementMethod)}并导出 Word，自动加入附件——建议先生成` : '请先选择项目'}>
                  <FileSignature size={13} />
                  {invitationLetterLabel(project?.procurementMethod)}
                </button>
                {attachFiles.length > 0 && <span className="text-[11px] tabular-nums font-bold text-[var(--accent)] ml-auto">{attachFiles.length} 个</span>}
              </div>
              <p className="text-xs text-[var(--muted-foreground)]">上传谈判所需文件，与引用文件一并交付供应商。</p>
              <label className="neu-drop-zone w-full cursor-pointer">
                {attachUploading ? <Loader2 size={22} className="animate-spin" /> : <Upload size={22} />}
                <span className="text-xs font-semibold">{attachUploading ? (attachUpPct != null ? `上传中 ${attachUpPct}%…` : '上传中…') : '点击上传（PDF / Word / 图片 / 压缩包）'}</span>
                <input type="file" multiple accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.zip,.rar" className="hidden"
                  onChange={e => { handleAttachUpload(e.target.files); e.target.value = ''; }} />
              </label>
              {attachFiles.length > 0 && (
                <div className="space-y-1.5 max-h-[300px] overflow-y-auto">
                  {attachFiles.map(f => (
                    <div key={f.id} className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs"
                      style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                      <span className="min-w-0 flex-1 truncate text-[var(--foreground)] font-semibold">{f.name}</span>
                      <span className="text-[var(--muted-foreground)] tabular-nums shrink-0">{(f.size / 1024).toFixed(0)} KB</span>
                      <button onClick={() => setAttachFiles(prev => prev.filter(x => x.id !== f.id))}
                        className="neu-btn-xs is-danger shrink-0 !h-5 !w-5 !p-0 justify-center"><X size={11} /></button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 卡片 4：采购文件下载方式 */}
          <div className="rounded-[20px] p-6 space-y-4"
            style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.92) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center gap-2">
              <ShieldCheck size={15} className="text-[var(--accent)]" />
              <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">采购文件下载方式</h2>
            </div>
            <p className="text-xs text-[var(--muted-foreground)]">设置候选供应商获取采购文件的下载方式。</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {([
                { value: 'free', label: '免费下载', desc: '供应商可直接下载采购文件' },
                { value: 'encrypted', label: '解密下载', desc: '供应商需输入密码才可下载' },
              ] as const).map((m) => (
                <label key={m.value} className={`flex items-start gap-2 rounded-lg px-3 py-2.5 cursor-pointer transition ${downloadMode === m.value ? 'ring-1 ring-[var(--accent)]/40' : ''}`}
                  style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                  <input type="radio" name="attachDownloadMode" checked={downloadMode === m.value}
                    onChange={() => {
                      setDownloadMode(m.value);
                      if (m.value === 'encrypted' && !downloadPassword) {
                        setDownloadPassword(String(Math.floor(100000 + Math.random() * 900000)));
                      }
                    }}
                    className="accent-[var(--accent)] mt-0.5 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--foreground)]">{m.label}</div>
                    <div className="text-[10px] text-[var(--muted-foreground)] leading-tight mt-0.5">{m.desc}</div>
                  </div>
                </label>
              ))}
              {/* 付费下载暂不支持（2026-11-05 用户裁定）：后端同步拒绝 paid 配置 */}
              <label className="flex items-start gap-2 rounded-lg px-3 py-2.5 cursor-not-allowed opacity-55"
                style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                <input type="radio" name="attachDownloadMode" disabled className="accent-[var(--accent)] mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--muted-foreground)]">付费下载</div>
                  <div className="text-[10px] text-[var(--muted-foreground)] leading-tight mt-0.5">暂不支持</div>
                </div>
              </label>
            </div>
            {downloadMode === 'encrypted' && (
              <div className="flex items-center gap-2 rounded-lg px-3 py-2.5" style={{ background: 'color-mix(in oklch, var(--accent-soft, color-mix(in oklch, var(--accent) 12%, transparent)) 30%, transparent)' }}>
                <span className="text-[11px] font-bold text-[var(--foreground)] shrink-0">下载密码：</span>
                <code className="text-xs font-mono tabular-nums tracking-[0.15em] text-[var(--accent-strong)]">{downloadPassword}</code>
                <button type="button" onClick={() => setDownloadPassword(String(Math.floor(100000 + Math.random() * 900000)))} className="neu-btn-xs ml-auto">刷新</button>
              </div>
            )}
          </div>

          {/* 汇总提示 */}
          {(refFileKeys.size > 0 || attachFiles.length > 0) && (
            <div className="flex items-center gap-2 rounded-xl px-4 py-3 text-xs"
              style={{ background: 'color-mix(in oklch, var(--accent) 6%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.4)' }}>
              <Check size={13} className="text-[var(--accent)] shrink-0" />
              <span className="text-[var(--muted-foreground)]">已选 <strong className="text-[var(--foreground)]">{refFileKeys.size + attachFiles.length}</strong> 个附件（引用 {refFileKeys.size} + 上传 {attachFiles.length}），确认后将一并交付给候选供应商。</span>
            </div>
          )}

          <div className="flex items-center justify-between">
            <button onClick={() => setStep(3)} className="neu-btn-soft gap-2">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：确认通知
            </button>
            <div className="flex items-center gap-2">
              <button onClick={handleConfirmConfig} disabled={configSending || configSent || !timeConfirmed}
                className={`neu-btn-primary !h-9 !text-xs gap-2 ${configSent ? 'is-success' : ''}`}
                title={!timeConfirmed ? '请先确认项目时间' : undefined}>
                {configSent ? <><Check size={13} /> 已下发</> : configSending ? <><Loader2 size={13} className="animate-spin" /> 下发中…</> : <><Send size={13} /> 确认配置</>}
              </button>
              <button onClick={() => setStep(baseConfirmStep)} disabled={!timeConfirmed || !configSent} className="neu-btn-soft gap-2" title={!timeConfirmed ? '请先确认项目时间' : !configSent ? '请先点击确认配置' : undefined}>
                下一步：供应商确认<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 步骤 {neg ? 6 : 5}：供应商确认 */}
      {step === baseConfirmStep && (
        <div className="space-y-5">
          {completed ? (
            <div className="rounded-[20px] py-16 text-center" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-[16px]" style={{ background: 'color-mix(in oklch, var(--success) 12%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                <Check size={28} className="text-[var(--success)]" />
              </div>
              <h3 className="mt-5 text-lg font-bold text-[var(--foreground)]">本批次选取已完成</h3>
              <p className="mt-2 text-sm tabular-nums text-[var(--muted-foreground)]">
                已记录 <strong className="text-[var(--success)]">{confirmedCount}</strong> 家确认 · <strong className="text-[var(--danger)]">{declinedCount}</strong> 家未参加 · <strong className="text-[var(--foreground)]">{pendingCount}</strong> 家待确认
              </p>
              <div className="flex justify-center gap-3 mt-6">
                <button onClick={() => router.push('/supplier/repository')} className="neu-btn-soft gap-2 is-porcelain">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>返回供应商库
                </button>
                <button onClick={reset} className="neu-btn-soft">开始新一批</button>
              </div>
            </div>
          ) : notified ? (
            <>
              <div className="rounded-[20px] p-6 space-y-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                <div className="flex items-center gap-4">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[13px]" style={{ background: 'color-mix(in oklch, var(--success) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                    <ShieldCheck size={22} className="text-[var(--success)]" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-bold text-[var(--foreground)]">通知已发送，等待供应商确认</h3>
                    <p className="text-[11px] text-[var(--muted-foreground)] mt-1 leading-relaxed">
                      已向 {shortlist.size} 家候选供应商发出邀请通知{notifyNotFound > 0 && `，${notifyNotFound} 家未找到关联账户，需另行联系`}
                    </p>
                    <div className="mt-3 flex items-center gap-x-4 gap-y-2 flex-wrap">
                      {/* 回执同源口径（2026-10-23 用户口径）：与「标记本阶段完成」核验数一致——
                          全部受邀回执按供应商去重（已回复优先/最新优先），不再用名单内手动计数 */}
                      <div className="flex items-center gap-2">
                        <div className="flex h-1.5 w-32 rounded-full overflow-hidden" style={{ background: 'color-mix(in oklch, var(--muted-foreground) 12%, transparent)' }}>
                          {(rsvpList?.total ?? 0) > 0 && (rsvpList?.counts.ACCEPTED ?? 0) > 0 && (
                            <div className="h-full transition-[width] duration-500" style={{ width: `${(rsvpList!.counts.ACCEPTED / rsvpList!.total) * 100}%`, background: 'var(--success)' }} />
                          )}
                          {(rsvpList?.total ?? 0) > 0 && (rsvpList?.counts.DECLINED ?? 0) > 0 && (
                            <div className="h-full transition-[width] duration-500" style={{ width: `${(rsvpList!.counts.DECLINED / rsvpList!.total) * 100}%`, background: 'var(--danger)' }} />
                          )}
                        </div>
                        <span className="text-[11px] tabular-nums font-bold text-[var(--foreground)]">{rsvpList?.counts.ACCEPTED ?? 0}/{rsvpList?.total ?? 0}</span>
                      </div>
                      <div className="flex items-center gap-3 text-[11px] tabular-nums">
                        <span className="font-bold text-[var(--success)]">{rsvpList?.counts.ACCEPTED ?? 0} 已确认</span>
                        <span className="text-[var(--muted-foreground)]">{rsvpList?.counts.PENDING ?? 0} 待确认</span>
                        {(rsvpList?.counts.DECLINED ?? 0) > 0 && <span className="font-bold text-[var(--danger)]">{rsvpList!.counts.DECLINED} 未参加</span>}
                      </div>
                    </div>
                  </div>
                  {/* 核定最少供应商数量：回执确认达到该值即可在项目详情标记阶段完成（详情页按钮读取同一设置）；
                      直接采购固定 1/1（2026-11-18 用户裁定）——不显示可调输入 */}
                  {!isDirect && (
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[11px] font-bold text-[var(--foreground)] whitespace-nowrap">核定最少供应商数量</span>
                    <input type="number" min={1} max={50} value={confirmThreshold}
                      onChange={(e) => {
                        const v = Math.min(Math.max(Number(e.target.value) || 3, 1), 50);
                        setConfirmThreshold(v);
                        writeConfirmThreshold(v);
                      }}
                      className="neu-input !h-8 w-14 text-center text-sm tabular-nums"
                      title="供应商回执确认参加达到该数量后，可在项目详情页标记「供应商邀请」阶段完成" />
                  </div>
                  )}
                </div>

                {/* 逐供应商确认列表 */}
                <div className="space-y-1.5">
                  {[...shortlist.entries()].map(([sid, { item: r }], idx) => (
                    renderSupplierRow(sid, r, idx, confirmations.get(sid) || 'pending', '正选', undefined, true)
                  ))}
                </div>

              </div>

              <div className="flex items-center justify-between">
                <button onClick={() => setStep(neg ? attachStep : 3)} className="neu-btn-soft gap-2">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：{neg ? '附件选择' : '确认通知'}
                </button>
                <div className="flex items-center gap-2">
                  {isRerun ? (
                    <button onClick={() => setStep(firstRerunPickStep)} className="neu-btn-soft gap-2">
                      下一步：补选候选<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                    </button>
                  ) : !(isDirect && [...shortlist.keys()].every((sid) => confirmations.get(sid) === 'confirmed')) ? (
                    /* 直采单一供应商已确认 → 补选无意义，不再显示（2026-11-26 用户裁定） */
                    <button onClick={openRerun} className="neu-btn-soft gap-2">
                      <Plus size={14} />补选
                    </button>
                  ) : null}
                </div>
              </div>
            </>
          ) : (
            <div className="rounded-[20px] py-16 text-center" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
              <Bell size={28} className="mx-auto mb-4 text-[var(--muted-foreground)]/30" />
              <p className="text-sm text-[var(--muted-foreground)]">请先返回上一步发送通知</p>
              <button onClick={() => setStep(3)} className="neu-btn-soft mt-4">返回确认通知</button>
            </div>
          )}
        </div>
      )}

      {/* 历史补选轮次（只读回顾） */}
      {isRerun && currentRerunRound >= 0 && currentRerunRound < rerunRound && (
        <div className="space-y-5">
          {(() => {
            const h = rerunHistory[currentRerunRound];
            if (!h) return null;
            if (isAnyRerunPick) return (
              <div className="rounded-[18px] p-4 space-y-3" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Award size={14} className="text-[var(--accent)]" />
                    <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">补选名单（第{currentRerunRound + 1}轮）</h2>
                  </div>
                  <span className="tabular-nums text-[11px] font-bold text-[var(--foreground)]">{h.shortlist.size}</span>
                </div>
                <div className="space-y-1.5">
                  {[...h.shortlist.entries()].map(([sid, { item: r }], idx) => {
                    const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
                    return (
                      <div key={sid} className="rounded-[12px] p-2.5 flex items-center gap-2 transition-shadow"
                        style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), 1px 1px 2px oklch(0.55 0.03 258 / 0.05)' }}>
                        <span className="flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[6px] text-[9px] font-extrabold text-white tabular-nums"
                          style={{ background: 'linear-gradient(135deg, oklch(0.55 0.14 150), oklch(0.48 0.12 150))' }}>{idx + 1}</span>
                        <div className="flex-1 min-w-0">
                          <span className="text-[12px] font-bold text-[var(--foreground)] truncate">{r.name}</span>
                          <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums">
                            <span className="font-bold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</span>
                            {contact && <span className="text-[var(--muted-foreground)] truncate">{contact.name}</span>}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
            if (isAnyRerunNotify) return (
              <div className="rounded-[20px] p-5 space-y-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">补选通知（第{currentRerunRound + 1}轮）</h2>
                    <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                      <strong className="tabular-nums text-[var(--foreground)]">{h.shortlist.size}</strong> 家补选供应商
                      {h.shortlist.size > 0 && <span className="ml-2">平均匹配度 <strong className="text-[var(--foreground)]">{Math.round([...h.shortlist.values()].reduce((s, v) => s + v.item.matchScore, 0) / h.shortlist.size)}</strong></span>}
                    </p>
                  </div>
                </div>

                {/* 候选标签云 */}
                <div className="flex flex-wrap gap-1.5">
                  {[...h.shortlist.entries()].map(([sid, { item: r }], idx) => (
                    <span key={sid} className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold text-[var(--foreground)]"
                      style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                      <span className="flex h-[18px] w-[18px] items-center justify-center rounded-[5px] text-[9px] font-extrabold text-white tabular-nums"
                        style={{ background: 'linear-gradient(135deg, oklch(0.55 0.14 150), oklch(0.48 0.12 150))' }}>{idx + 1}</span>
                      {r.name}
                      <span className="text-[10px] font-bold tabular-nums" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</span>
                    </span>
                  ))}
                </div>

                <div className="wb-section-rule" />

                {/* 逐供应商通知（只读回顾） */}
                <div className="space-y-2">
                  {[...h.shortlist.entries()].map(([sid, { item: r }], idx) => {
                    const msg = h.notifyPerSupplier?.get(sid);
                    const hasContent = !!msg?.body?.trim();
                    const isExpanded = notifyActiveSupplier === sid;
                    return (
                      <div key={sid}>
                        <div className={`rounded-[14px] px-3 py-2 flex items-center gap-2.5 transition-all ${hasContent ? '' : 'opacity-50'} ${isExpanded ? 'rounded-b-none' : ''}`}
                          style={{ background: hasContent ? (isExpanded ? 'oklch(1 0 0 / 0.7)' : 'oklch(1 0 0 / 0.48)') : 'oklch(1 0 0 / 0.48)', boxShadow: `inset 0 1px 0 oklch(1 0 0 / ${hasContent ? '0.7' : '0.5'}), 1px 1px 3px oklch(0.55 0.03 258 / 0.06), -1px -1px 2px oklch(1 0 0 / 0.7)` }}>
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-[9px] font-extrabold text-white tabular-nums"
                            style={{ background: 'linear-gradient(135deg, oklch(0.55 0.14 150), oklch(0.48 0.12 150))' }}>{idx + 1}</span>
                          <span className="text-[11px] font-bold text-[var(--foreground)] truncate flex-1 min-w-0">{r.name}</span>
                          <span className="text-[10px] tabular-nums font-semibold shrink-0" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</span>
                          {hasContent && (
                            <button onClick={() => setNotifyActiveSupplier(prev => prev === sid ? '' : sid)}
                              className="neu-btn-xs is-success shrink-0 gap-1">
                              {isExpanded ? '收起' : '查看'}
                            </button>
                          )}
                        </div>
                        {hasContent && isExpanded && (
                          <div className="rounded-b-[14px] p-4 space-y-3 border-t" style={{ background: 'oklch(1 0 0 / 0.58)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 2px 3px 6px oklch(0.55 0.03 258 / 0.06), -1px -1px 3px oklch(1 0 0 / 0.75)', borderColor: 'oklch(0.6 0.04 258 / 0.1)' }}>
                            <input value={msg!.title} readOnly className="workbench-input w-full text-xs !h-8" />
                            <textarea value={msg!.body} readOnly rows={10} className="neu-input w-full resize-y text-xs leading-relaxed !min-h-[200px]" />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
            if (isAnyRerunConfirm) return (
              <div className="rounded-[20px] p-6 space-y-4" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)] mb-2">第{currentRerunRound + 1}轮确认</h2>
                <div className="space-y-1.5">
                  {[...h.shortlist.entries()].map(([sid, { item: r }], idx) => (
                    renderSupplierRow(sid, r, idx, h.confirmations.get(sid) || 'pending', '补选', undefined, true)
                  ))}
                </div>
              </div>
            );
            return null;
          })()}
          <div className="flex items-center justify-between">
            <button onClick={() => setStep(step - 1)} className="neu-btn-soft gap-2">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：{steps[step - 2]?.label || ''}
            </button>
            <button onClick={() => setStep(step + 1)} className="neu-btn-soft gap-2" disabled={currentRerunRound >= rerunRound - 1 && step >= finalConfirmStep}>
              下一步：{steps[step]?.label || ''}<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
            </button>
          </div>
        </div>
      )}

      {/* 补选候选步骤 */}
      {step === rerunPickStep && isRerun && currentRerunRound === rerunRound && (
        <div className="space-y-5">
          {rerunLoading && (
            <div className="rounded-[20px] py-16 text-center" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
              <RefreshCw size={22} className="animate-spin mx-auto mb-4 text-[var(--accent)]" />
              <p className="text-sm font-bold text-[var(--foreground)]">AI 正在分析补选需求</p>
            </div>
          )}

          {rerunMode === 'ai' && rerunResult && !rerunLoading && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
              <div className="lg:col-span-2 space-y-4">
                {/* 智能分析摘要 */}
                <div className="rounded-[20px] p-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                  <div className="flex items-center gap-2 mb-3">
                    <FileSearch size={15} className="text-[var(--accent)]" />
                    <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">补选推荐</h2>
                  </div>
                  <p className="text-sm text-[var(--muted-foreground)] leading-relaxed">{rerunResult.summary}</p>
                  <div className="flex gap-5 mt-3 text-xs">
                    <span className="tabular-nums">候选池 <strong className="text-[var(--foreground)]">{rerunResult.candidatePool}</strong></span>
                    <span className="tabular-nums">推荐 <strong className="text-[var(--foreground)]">{rerunResult.recommendations.length}</strong></span>
                  </div>
                  <div className="flex items-center gap-2 mt-3">
                    <button onClick={() => { const toAdd = rerunResult.recommendations; setRerunShortlist(prev => { const nm = new Map(prev); for (const r of toAdd) nm.set(r.supplierId, { item: r, note: '' }); return nm; }); }} className="neu-btn-xs gap-1"><ListPlus size={12} />全部加入</button>
                    <span className="text-[var(--muted-foreground)]/40">|</span>
                    <button onClick={() => setShowCompare(true)} className="neu-btn-xs gap-1"><Columns3 size={12} />对比</button>
                    <span className="text-[var(--muted-foreground)]/40">|</span>
                    <button onClick={() => setShowRerunManualAdd(v => !v)} className={`neu-btn-xs gap-1 ${showRerunManualAdd ? 'is-active' : ''}`}>
                      <Search size={12} />手动补充
                    </button>
                  </div>

                  {/* 手动补充搜索面板 */}
                  {showRerunManualAdd && (
                    <div className="rounded-[16px] p-4 space-y-3 mt-3" style={{ background: 'oklch(1 0 0 / 0.58)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <div className="flex gap-2">
                        <div className="flex-1 relative">
                          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
                          <input value={rerunManualSearch} onChange={e => { setRerunManualSearch(e.target.value); if (!e.target.value.trim()) { setRerunManualSuppliers([]); } }}
                            onKeyDown={e => { if (e.key === 'Enter') handleRerunManualSearch(); }}
                            placeholder="搜索供应商名称、标签或经营范围…" className="workbench-input w-full !pl-9 !pr-8 text-sm" />
                          {rerunManualSearch && (
                            <button type="button" onClick={() => { setRerunManualSearch(''); setRerunManualSuppliers([]); }}
                              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--muted-foreground)]/50 transition hover:text-[var(--muted-foreground)]">
                              <X size={14} />
                            </button>
                          )}
                        </div>
                        <button onClick={handleRerunManualSearch} disabled={rerunManualLoading} className="neu-btn-soft text-sm gap-1.5">
                          <Search size={14} />{rerunManualLoading ? '搜索中…' : '搜索'}
                        </button>
                      </div>
                      {rerunManualSearch.trim() && rerunManualSuppliers.length > 0 && (
                        <div className="space-y-1.5 max-h-[300px] overflow-y-auto">
                          {rerunManualSuppliers.map(s => {
                            const inRerun = rerunShortlist.has(s.id);
                            const inOriginal = shortlist.has(s.id);
                            if (inOriginal) return null;
                            return (
                              <div key={s.id} className={`flex items-center justify-between rounded-[14px] p-3 ${inRerun ? 'ring-2 ring-[var(--success)]/20' : ''}`} style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                                <div className="min-w-0 flex-1">
                                  <span className="text-sm font-bold text-[var(--foreground)]">{s.name}</span>
                                  {(s as any).enterpriseType && <span className="neu-tab-count ml-2">{normalizeEnterpriseType((s as any).enterpriseType)}</span>}
                                  {inRerun && <span className="text-[10px] font-bold text-[var(--success)] ml-2">✓ 已加入</span>}
                                </div>
                                <button onClick={() => toggleRerunManual(s)} className={`neu-btn-xs flex-shrink-0 ${inRerun ? 'is-danger' : 'is-success'}`}>
                                  {inRerun ? <><X size={12} />移除</> : <><Plus size={12} />加入</>}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                {/* 推荐列表 */}
                {rerunResult.recommendations.map((r, idx) => {
                  const inList = rerunShortlist.has(r.supplierId);
                  const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
                  return (
                    <div key={r.supplierId} className={`rounded-[18px] p-4 transition-shadow duration-200 ${inList ? 'ring-2 ring-[var(--success)]/20' : ''}`}
                      style={{ background: 'oklch(1 0 0 / 0.58)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.65), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <div className="flex items-start gap-3">
                        <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[10px] text-[12px] font-extrabold text-white tabular-nums"
                          style={{ background: 'linear-gradient(135deg, oklch(0.52 0.16 258), oklch(0.45 0.14 258))', boxShadow: '0 2px 6px oklch(0.5 0.12 258 / 0.3)' }}>{idx + 1}</span>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap mb-1.5">
                            <span className="text-sm font-bold text-[var(--foreground)] cursor-pointer hover:text-[var(--accent)] transition" onClick={() => openSupplierDetail(r)}>{r.name}</span>
                            {r.enterpriseType && <span className="neu-tab-count">{normalizeEnterpriseType(r.enterpriseType)}</span>}
                            {(r as any).evaluation && (
                              <span className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10px] font-extrabold text-white tabular-nums"
                                style={{ background: (r as any).evaluation.level === 'A' ? 'var(--success)' : (r as any).evaluation.level === 'B' ? 'var(--accent)' : (r as any).evaluation.level === 'C' ? 'var(--warning)' : (r as any).evaluation.level === 'D' ? '#ca8a04' : 'var(--danger)' }}>
                                {(r as any).evaluation.level}
                              </span>
                            )}
                            {inList && <span className="text-[10px] font-bold text-[var(--success)]">✓ 已入选</span>}
                          </div>
                          {r.tags && r.tags.length > 0 && (
                            <div className="flex flex-wrap gap-1 mb-2">
                              {r.tags.slice(0, 6).map((tg: string) => (
                                <span key={tg} className="inline-flex items-center rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-strong)]"
                                  style={{ background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>{tg}</span>
                              ))}
                            </div>
                          )}
                          <div className="flex items-center gap-2 mb-2">
                            <div className="flex-1 h-1.5 rounded-full overflow-hidden max-w-[200px]" style={{ background: 'color-mix(in oklch, var(--muted-foreground) 10%, transparent)' }}>
                              <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${r.matchScore}%`, background: scoreVar(r.matchScore) }} />
                            </div>
                            <strong className="text-xs tabular-nums font-extrabold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</strong>
                            <span className="rounded-[4px] px-1.5 py-0.5 text-[9px] font-bold" style={{ color: scoreVar(r.matchScore), background: `color-mix(in oklch, ${scoreVar(r.matchScore)} 14%, transparent)` }}>{scoreLabel(r.matchScore)}</span>
                          </div>
                          <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">{r.reason}</p>
                          {contact && <p className="mt-1.5 text-[10px] text-[var(--muted-foreground)]">联系人：{contact.name}{contact.phone ? ` · ${contact.phone}` : ''}{r.legalPerson ? ` · 法人：${r.legalPerson}` : ''}
                            <span className={`ml-2 inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[9px] font-semibold tabular-nums ${r.activeProjects >= 5 ? 'text-[var(--danger)]' : r.activeProjects > 0 ? 'text-[var(--muted-foreground)]' : 'text-[var(--success)]'}`}
                              style={{ background: r.activeProjects >= 5 ? 'color-mix(in oklch, var(--danger) 10%, transparent)' : r.activeProjects > 0 ? 'color-mix(in oklch, var(--foreground) 5%, transparent)' : 'color-mix(in oklch, var(--success) 8%, transparent)' }}>
                              {r.activeProjects >= 5 ? '繁忙' : r.activeProjects > 0 ? '正常' : '空闲'} {r.activeProjects}
                            </span>
                          </p>}
                        </div>
                        <div className="flex flex-col gap-1.5 flex-shrink-0 self-center">
                          <button onClick={() => openSupplierDetail(r)} className="neu-btn-xs w-14 justify-center">详情</button>
                          <button onClick={() => toggleRerunShortlist(r)} className={`neu-btn-xs w-14 justify-center ${inList ? 'is-success' : ''}`}>
                            {inList ? <><X size={12} />移除</> : <><Plus size={12} />加入</>}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {/* 补选名单 sidebar */}
              <div className="lg:col-span-1 lg:sticky lg:top-20">
                <div className="rounded-[18px] p-4 space-y-3" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2"><Award size={14} className="text-[var(--accent)]" /><h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">补选名单</h2></div>
                    <span className="tabular-nums text-[11px] font-bold text-[var(--foreground)]">{rerunShortlist.size}</span>
                  </div>
                  {rerunShortlist.size === 0 ? (
                    <div className="py-10 text-center"><Zap size={24} className="mx-auto mb-3 text-[var(--muted-foreground)]/25" /><p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">点击推荐结果中的<br /><span className="font-bold text-[var(--accent)]">「加入」</span> 构建补选名单</p></div>
                  ) : (
                    <div className="space-y-1.5">
                      {[...rerunShortlist.entries()].map(([sid, { item: r }], idx) => {
                        const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
                        return (
                          <div key={sid} className="rounded-[12px] p-2.5 flex items-center gap-2 transition-shadow"
                            style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), 1px 1px 2px oklch(0.55 0.03 258 / 0.05)' }}>
                            <div className="flex flex-col gap-0.5 shrink-0">
                              <button onClick={() => moveRerunShortlistItem(idx, idx - 1)} disabled={idx === 0} className="p-0.5 text-[var(--muted-foreground)]/30 hover:text-[var(--muted-foreground)] disabled:opacity-15"><ChevronUp size={12} /></button>
                              <button onClick={() => moveRerunShortlistItem(idx, idx + 1)} disabled={idx === rerunShortlist.size - 1} className="p-0.5 text-[var(--muted-foreground)]/30 hover:text-[var(--muted-foreground)] disabled:opacity-15"><ChevronDown size={12} /></button>
                            </div>
                            <span className="flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[6px] text-[9px] font-extrabold text-white tabular-nums"
                              style={{ background: 'linear-gradient(135deg, oklch(0.55 0.14 150), oklch(0.48 0.12 150))' }}>{idx + 1}</span>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[12px] font-bold text-[var(--foreground)] truncate">{r.name}</span>
                                <button onClick={() => {
                                  setRerunShortlist(prev => { const n = new Map(prev); for (const [k, v] of n) { if (v.item.name === r.name) { n.delete(k); break; } } return n; });
                                }} className="shrink-0 text-[var(--muted-foreground)]/20 hover:text-[var(--danger)] transition"><X size={11} /></button>
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums">
                                <span className="font-bold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</span>
                                {contact && <span className="text-[var(--muted-foreground)] truncate">{contact.name}</span>}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <div className="flex gap-1.5 pt-1">
                        {rerunShortlist.size >= 2 && (
                          <button onClick={() => setShowCompare(true)} className="neu-btn-xs w-0 flex-1 justify-center gap-1.5"><Columns3 size={11} />横向对比</button>
                        )}
                        <button onClick={() => setRerunShortlist(new Map())} className="neu-btn-xs is-danger w-0 flex-1 justify-center gap-1"><X size={11} />清空</button>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-3 border-t border-[oklch(0.6_0.04_258_/_0.12)]">
                    <button onClick={() => { setIsRerun(false); setStep(baseConfirmStep); }} className="neu-btn-soft gap-2">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：第{rerunRound}轮确认
                    </button>
                    {rerunShortlist.size > 0 && (
                      <button onClick={() => setStep(rerunNotifyStep)} className="neu-btn-soft gap-2">
                        下一步：补选通知<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 手动选取模式 */}
          {rerunMode === 'manual' && !rerunLoading && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
              <div className="lg:col-span-2 space-y-4">
                <div className="rounded-[20px] p-5 space-y-4" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                  <div className="flex gap-2">
                    <div className="flex-1 relative">
                      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
                      <input value={rerunManualSearch} onChange={e => { setRerunManualSearch(e.target.value); if (!e.target.value.trim()) { setRerunManualSuppliers([]); } }}
                        onKeyDown={e => { if (e.key === 'Enter') handleRerunManualSearch(); }}
                        placeholder="搜索供应商名称、标签或经营范围…" className="workbench-input w-full !pl-9 !pr-8 text-sm" />
                        {rerunManualSearch && (
                          <button type="button" onClick={() => { setRerunManualSearch(''); setRerunManualSuppliers([]); }}
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--muted-foreground)]/50 transition hover:text-[var(--muted-foreground)]">
                            <X size={14} />
                          </button>
                        )}
                    </div>
                    <button onClick={handleRerunManualSearch} disabled={rerunManualLoading} className="neu-btn-soft text-sm gap-1.5">
                      <Search size={14} />{rerunManualLoading ? '搜索中…' : '搜索'}
                    </button>
                  </div>
                </div>
                {rerunManualSuppliers.map(s => {
                  const inRerun = rerunShortlist.has(s.id);
                  const inOriginal = shortlist.has(s.id);
                  const origStatus = confirmations.get(s.id) || 'pending';
                  if (inOriginal) {
                    return (
                      <div key={s.id} className="flex items-center justify-between rounded-[14px] p-3" style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                        <span className="text-sm font-bold">{s.name}</span>
                        <span className="text-[11px] font-semibold" style={{ color: origStatus === 'confirmed' ? 'var(--success)' : origStatus === 'declined' ? 'var(--danger)' : 'var(--muted-foreground)' }}>
                          {origStatus === 'confirmed' ? '已确认参加' : origStatus === 'declined' ? '已拒绝参加' : '待确认'}
                        </span>
                      </div>
                    );
                  }
                  return (
                    <div key={s.id} className={`flex items-center justify-between rounded-[14px] p-3 ${inRerun ? 'ring-2 ring-[var(--success)]/20' : ''}`} style={{ background: 'oklch(1 0 0 / 0.5)' }}>
                      <span className="text-sm font-bold">{s.name}</span>
                      <button onClick={() => toggleRerunManual(s)} className={`neu-btn-xs ${inRerun ? 'is-danger' : 'is-success'}`}>
                        {inRerun ? <><X size={12} />移除</> : <><Plus size={12} />加入</>}
                      </button>
                    </div>
                  );
                })}
              </div>
              {/* 补选名单 sidebar (手动) */}
              <div className="lg:col-span-1 lg:sticky lg:top-20">
                <div className="rounded-[18px] p-4 space-y-3" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2"><Award size={14} className="text-[var(--accent)]" /><h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">补选名单</h2></div>
                    <span className="tabular-nums text-[11px] font-bold text-[var(--foreground)]">{rerunShortlist.size}</span>
                  </div>
                  {rerunShortlist.size === 0 ? (
                    <div className="py-10 text-center"><Zap size={24} className="mx-auto mb-3 text-[var(--muted-foreground)]/25" /><p className="text-[11px] text-[var(--muted-foreground)]">搜索并加入供应商</p></div>
                  ) : (
                    <div className="space-y-1.5">
                      {[...rerunShortlist.entries()].map(([sid, { item: r }], idx) => {
                        const contact = r.contacts?.find(c => c.isPrimary) || r.contacts?.[0];
                        return (
                          <div key={sid} className="rounded-[12px] p-2.5 flex items-center gap-2 transition-shadow"
                            style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5), 1px 1px 2px oklch(0.55 0.03 258 / 0.05)' }}>
                            <div className="flex flex-col gap-0.5 shrink-0">
                              <button onClick={() => moveRerunShortlistItem(idx, idx - 1)} disabled={idx === 0} className="p-0.5 text-[var(--muted-foreground)]/30 hover:text-[var(--muted-foreground)] disabled:opacity-15"><ChevronUp size={12} /></button>
                              <button onClick={() => moveRerunShortlistItem(idx, idx + 1)} disabled={idx === rerunShortlist.size - 1} className="p-0.5 text-[var(--muted-foreground)]/30 hover:text-[var(--muted-foreground)] disabled:opacity-15"><ChevronDown size={12} /></button>
                            </div>
                            <span className="flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[6px] text-[9px] font-extrabold text-white tabular-nums"
                              style={{ background: 'linear-gradient(135deg, oklch(0.55 0.14 150), oklch(0.48 0.12 150))' }}>{idx + 1}</span>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[12px] font-bold text-[var(--foreground)] truncate">{r.name}</span>
                                <button onClick={() => {
                                  setRerunShortlist(prev => { const n = new Map(prev); for (const [k, v] of n) { if (v.item.name === r.name) { n.delete(k); break; } } return n; });
                                }} className="shrink-0 text-[var(--muted-foreground)]/20 hover:text-[var(--danger)] transition"><X size={11} /></button>
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums">
                                <span className="font-bold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</span>
                                {contact && <span className="text-[var(--muted-foreground)] truncate">{contact.name}</span>}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <div className="flex gap-1.5 pt-1">
                        {rerunShortlist.size >= 2 && (
                          <button onClick={() => setShowCompare(true)} className="neu-btn-xs w-0 flex-1 justify-center gap-1.5"><Columns3 size={11} />横向对比</button>
                        )}
                        <button onClick={() => setRerunShortlist(new Map())} className="neu-btn-xs is-danger w-0 flex-1 justify-center gap-1"><X size={11} />清空</button>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-3 border-t border-[oklch(0.6_0.04_258_/_0.12)]">
                    <button onClick={() => { setIsRerun(false); setStep(baseConfirmStep); }} className="neu-btn-soft gap-2">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：第{rerunRound}轮确认
                    </button>
                    {rerunShortlist.size > 0 && (
                      <button onClick={() => setStep(rerunNotifyStep)} className="neu-btn-soft gap-2">
                        下一步：补选通知<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 补选通知步骤 */}
      {step === rerunNotifyStep && isRerun && currentRerunRound === rerunRound && (
        <div className="space-y-5">
          <div className="rounded-[20px] p-6 space-y-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88) 0%, oklch(0.985 0.005 258 / 0.58) 40%, oklch(1 0 0 / 0.14) 75%)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.75), 2px 3px 8px oklch(0.55 0.03 258 / 0.1), -2px -2px 8px oklch(1 0 0 / 0.88)' }}>
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-[12px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">补选确认通知</h2>
                <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                  <strong className="tabular-nums text-[var(--foreground)]">{rerunShortlist.size}</strong> 家补选供应商
                  {rerunShortlist.size > 0 && <span className="ml-2">平均匹配度 <strong className="text-[var(--foreground)]">{Math.round([...rerunShortlist.values()].reduce((s, v) => s + v.item.matchScore, 0) / rerunShortlist.size)}</strong></span>}
                </p>
              </div>
            </div>

            {/* 补选供应商表（2026-10-27）：名称 + 联系人成表展示 */}
            <div className="neu-table-card !p-0 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="neu-table w-full min-w-[720px]">
                  <thead>
                    <tr>
                      <th style={{ width: 48 }}>#</th>
                      <th>供应商名称</th>
                      <th style={{ width: 130 }}>联系人</th>
                      <th style={{ width: 150 }}>联系电话</th>
                      <th style={{ width: 90 }}>匹配度</th>
                      <th style={{ width: 100 }}>短信预览</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...rerunShortlist.entries()].map(([sid, { item: r }], idx) => {
                      const isExpanded = notifyActiveSupplier === sid;
                      return (
                        <Fragment key={sid}>
                          <tr
                            className="row-clickable"
                            data-selected={isExpanded ? 'true' : undefined}
                            onClick={() => setNotifyActiveSupplier(prev => (prev === sid ? '' : sid))}
                          >
                            <td className="tabular-nums font-semibold text-[var(--muted-foreground)]">{idx + 1}</td>
                            <td className="font-semibold text-[var(--foreground)]">{r.name}</td>
                            <td>
                              {r.contacts?.length
                                ? r.contacts.map((c, i) => (
                                    <div key={i} className="flex items-center gap-1.5 leading-relaxed">
                                      {c.isPrimary && (
                                        <span className="rounded-[4px] px-1 text-[9px] font-bold text-white" style={{ background: 'var(--accent)' }}>主</span>
                                      )}
                                      <span>{c.name}</span>
                                    </div>
                                  ))
                                : <span className="text-[var(--muted-foreground)]">—</span>}
                            </td>
                            <td className="tabular-nums">
                              {r.contacts?.length
                                ? r.contacts.map((c, i) => <div key={i} className="leading-relaxed">{c.phone}</div>)
                                : <span className="text-[var(--muted-foreground)]">—</span>}
                            </td>
                            <td className="tabular-nums font-bold" style={{ color: scoreVar(r.matchScore) }}>{r.matchScore}</td>
                            <td>
                              <button
                                type="button"
                                onClick={e => { e.stopPropagation(); setNotifyActiveSupplier(prev => (prev === sid ? '' : sid)); }}
                                className="neu-btn-xs"
                              >
                                {isExpanded ? '收起' : '预览'}
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr>
                              <td colSpan={6} className="!p-0">
                                <div className="px-4 py-3" style={{ background: 'oklch(1 0 0 / 0.45)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                                  {renderSupplierMessage(r.name, sid)}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="wb-section-rule" />

            {/* 渠道行（与正选共用渠道与关键词设置；电话渠道 2026-10-27 已下线） */}
            <div className="flex items-center gap-3 flex-wrap rounded-xl p-3" style={{ background: 'color-mix(in oklch, var(--accent) 5%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6)' }}>
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--foreground)] flex-shrink-0">
                <Send size={12} className="text-[var(--accent)]" />
                通知渠道
              </span>
              <div className="flex gap-1 rounded-[8px] p-0.5" style={{ background: 'oklch(1 0 0 / 0.45)' }}>
                {[
                  { key: 'in_app', label: '站内', icon: <MessageSquare size={13} /> },
                  { key: 'sms', label: '短信', icon: <Bell size={13} /> },
                ].map(ch => {
                  const active = notifyChannels.includes(ch.key);
                  return (
                    <button key={ch.key}
                      onClick={() => setNotifyChannels(prev => active ? prev.filter(c => c !== ch.key) : [...prev, ch.key])}
                      className={`neu-tab flex-row items-center gap-1.5 py-1.5 px-3 ${active ? 'is-active' : ''}`}>
                      {ch.icon}<span className="text-[11px] font-semibold">{ch.label}</span>
                    </button>
                  );
                })}
              </div>
              {notifyLinksLoading && <span className="text-[11px] italic text-[var(--muted-foreground)]">回执链接生成中…</span>}
              <span className="flex-1" />
              <button onClick={() => { void ensureRsvpTokens([...rerunShortlist.entries()], true).then(r => { if (Object.keys(r).length) toast.success('确认链接已重新生成，未回复供应商换新链接，已回复者保持原链接'); }); }} disabled={notifyLinksLoading || rerunShortlist.size === 0} className="neu-btn-xs gap-1">
                <RefreshCw size={10} className={notifyLinksLoading ? 'animate-spin' : ''} />重新生成回执链接
              </button>
            </div>

            {/* 短信内容预览 + 关键词就地可改（2026-10-29：此前只读展示，handleRerunNotify 硬校验
                四项关键词而本步无输入框——与专家抽取候补确认同病，校验失败即死局） */}
            <div className="space-y-3 rounded-[14px] p-4" style={{ background: 'oklch(1 0 0 / 0.5)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 1px 3px oklch(0.55 0.03 258 / 0.06), -1px -1px 2px oklch(1 0 0 / 0.7)' }}>
              <div className="flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
                <MessageSquare size={11} /><span>短信内容（关键词与正选步骤共用）</span>
              </div>
              {renderInviteTemplate()}
              {renderKeywordInputs()}
            </div>

          </div>

          <div className="flex items-center justify-between">
            <button onClick={() => setStep(rerunPickStep)} className="neu-btn-soft gap-2">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：补选候选
            </button>
            <div className="flex items-center gap-2">
              <button onClick={handleRerunNotify} disabled={rerunNotifySending || rerunNotifyPerSupplier.size === 0}
                className="neu-btn-soft gap-2">
                <Bell size={14} />{rerunNotifySending ? '发送中…' : `一键通知 ${rerunShortlist.size} 家`}
              </button>
              <button onClick={() => setStep(finalConfirmStep)} disabled={!rerunNotified} className="neu-btn-soft gap-2" title={!rerunNotified ? '请先一键通知供应商' : undefined}>
                下一步：供应商确认<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6"/></svg>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 最终供应商确认步骤（正选 + 补选） */}
      {step === finalConfirmStep && isRerun && rerunNotified && currentRerunRound === rerunRound && (
        <div className="space-y-5">
          <div className="rounded-[20px] p-6 space-y-5" style={{ background: 'linear-gradient(105deg, oklch(1 0 0 / 0.88), oklch(1 0 0 / 0.18))', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 6px oklch(0.55 0.03 258 / 0.1), -2px -2px 6px oklch(1 0 0 / 0.82)' }}>
            <div className="flex items-center gap-4">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[13px]" style={{ background: 'color-mix(in oklch, var(--success) 14%, transparent)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
                <ShieldCheck size={22} className="text-[var(--success)]" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-bold text-[var(--foreground)]">全部供应商确认状态</h3>
                <p className="text-[11px] text-[var(--muted-foreground)] mt-1 leading-relaxed">
                  共计 {shortlist.size + previousRerunShortlist.size + rerunShortlist.size} 家 · 正选 {shortlist.size} · 补选 {previousRerunShortlist.size + rerunShortlist.size}{rerunHistory.length > 0 ? `（${rerunHistory.length + 1} 轮）` : ''}
                </p>
                <div className="mt-3 flex items-center gap-x-4 gap-y-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <div className="flex h-1.5 w-32 rounded-full overflow-hidden" style={{ background: 'color-mix(in oklch, var(--muted-foreground) 12%, transparent)' }}>
                      {allConfirmationStats.total > 0 && allConfirmationStats.confirmed > 0 && (
                        <div className="h-full transition-[width] duration-500" style={{ width: `${allConfirmationStats.confirmed / allConfirmationStats.total * 100}%`, background: 'var(--success)' }} />
                      )}
                      {allConfirmationStats.total > 0 && allConfirmationStats.declined > 0 && (
                        <div className="h-full transition-[width] duration-500" style={{ width: `${allConfirmationStats.declined / allConfirmationStats.total * 100}%`, background: 'var(--danger)' }} />
                      )}
                    </div>
                    <span className="text-[11px] tabular-nums font-bold text-[var(--foreground)]">{allConfirmationStats.confirmed}/{allConfirmationStats.total}</span>
                  </div>
                  <div className="flex items-center gap-3 text-[11px] tabular-nums">
                    <span className="font-bold text-[var(--success)]">{allConfirmationStats.confirmed} 已确认</span>
                    <span className="text-[var(--muted-foreground)]">{allConfirmationStats.pending} 待确认</span>
                    {allConfirmationStats.declined > 0 && <span className="font-bold text-[var(--danger)]">{allConfirmationStats.declined} 未参加</span>}
                  </div>
                </div>
              </div>
              {/* 核定最少供应商数量：正选+补选合计确认达到该值即可在项目详情标记阶段完成；
                  直接采购固定 1/1（2026-11-18）——不显示可调输入 */}
              {!isDirect && (
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-[11px] font-bold text-[var(--foreground)] whitespace-nowrap">核定最少供应商数量</span>
                <input type="number" min={1} max={50} value={confirmThreshold}
                  onChange={(e) => {
                    const v = Math.min(Math.max(Number(e.target.value) || 3, 1), 50);
                    setConfirmThreshold(v);
                    writeConfirmThreshold(v);
                  }}
                  className="neu-input !h-8 w-14 text-center text-sm tabular-nums"
                  title="全部供应商（正选+补选）确认参加达到该数量后，可在项目详情页标记「供应商邀请」阶段完成" />
              </div>
              )}
            </div>

            {/* 正选供应商 */}
            <div className="space-y-1.5">
              <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)] mb-1">正选供应商</div>
              {[...shortlist.entries()].map(([sid, { item: r }]) =>
                renderSupplierRow(sid, r, [...allShortlist.keys()].indexOf(sid), allSupplierStatuses.get(sid) || 'pending', '正选', undefined, true)
              )}
            </div>

            {/* 历史轮次补选 */}
            {rerunHistory.length > 0 && rerunHistory.map((h, roundIdx) => (
              <div key={roundIdx} className="space-y-1.5">
                <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)] mb-1">补选供应商（第{roundIdx + 1}轮）</div>
                {[...h.shortlist.entries()].map(([sid, { item: r }]) =>
                  renderSupplierRow(sid, r, [...allShortlist.keys()].indexOf(sid), allSupplierStatuses.get(sid) || 'pending', '补选', undefined, true)
                )}
              </div>
            ))}

            {/* 当前轮次补选 */}
            {rerunShortlist.size > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)] mb-1">补选供应商（第{rerunHistory.length + 1}轮）</div>
                {[...rerunShortlist.entries()].map(([sid, { item: r }]) =>
                  renderSupplierRow(sid, r, [...allShortlist.keys()].indexOf(sid), allSupplierStatuses.get(sid) || 'pending', '补选', undefined, true)
                )}
              </div>
            )}

            {/* 底部操作按钮 */}
            <div className="flex items-center justify-between pt-2">
              <button onClick={() => setStep(rerunNotifyStep)} className="neu-btn-soft gap-2">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>上一步：补选通知
              </button>
              <button onClick={continueRerun} className="neu-btn-soft gap-2">
                <Plus size={14} />继续补选
              </button>
            </div>

          </div>
        </div>
      )}

      {/* 补选弹窗（Modal 表单范式，2026-09-18） */}
      {showRerunDialog && (
        <Modal
          open
          onClose={() => setShowRerunDialog(false)}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]"><ListPlus size={14} strokeWidth={1.9} className="text-[var(--accent)]" /></span>
              补选
            </span>
          }
          description={<span>当前已选 <span className="font-mono font-semibold text-[color:var(--foreground)]">{shortlist.size}</span> 家供应商（含 {confirmedCount} 家已确认），补选不会清除已有名单。</span>}
          size="sm"
        >
          <div className="space-y-2.5">
            <button type="button" onClick={() => confirmRerun('ai')} className="neu-card group flex w-full items-center gap-3 rounded-[16px] px-4 py-3.5 text-left">
              <span className="neu-icon-well flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px]">
                <Sparkles size={17} strokeWidth={1.9} className="text-[var(--accent)]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">智能选取</span>
                <span className="mt-0.5 block text-[11px] leading-4 text-[var(--muted-foreground)]">沿用当前业务标签和采购需求，重新推荐</span>
              </span>
            </button>
            <button type="button" onClick={() => confirmRerun('manual')} className="neu-card group flex w-full items-center gap-3 rounded-[16px] px-4 py-3.5 text-left">
              <span className="neu-icon-well flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px]">
                <Search size={17} strokeWidth={1.9} className="text-[var(--accent)]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold tracking-[-0.02em] text-[var(--foreground)]">人工选取</span>
                <span className="mt-0.5 block text-[11px] leading-4 text-[var(--muted-foreground)]">直接搜索供应商名称，逐家加入候选名单</span>
              </span>
            </button>
          </div>
        </Modal>
      )}
      {detailSupplier && (
        <Modal
          open
          onClose={() => setDetailSupplier(null)}
          title={
            <span className="flex items-center gap-2">
              <span className="neu-icon-well inline-flex h-7 w-7 items-center justify-center rounded-[9px]"><Building2 size={14} strokeWidth={1.9} className="text-[var(--accent)]" /></span>
              供应商详情
            </span>
          }
          description={<span>左侧档案 / 右侧资格符合性分析</span>}
          size="2xl"
          className="!max-w-[1100px]"
        >
          <div className="mb-4 truncate text-sm font-bold text-[var(--foreground)]">{detailSupplier.name}</div>
          {detailLoading ? (
              <div className="py-12 flex items-center justify-center"><RefreshCw size={22} className="animate-spin text-[var(--accent)]" /></div>
            ) : detailData ? (
              <div className="flex-1 min-h-0 grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,400px)] gap-5 overflow-hidden">
                {/* 左栏：供应商档案 */}
                <div className="min-h-0 space-y-4 overflow-y-auto pr-1">
                  {/* 基本信息（全字段） */}
                  <div className="rounded-[16px] p-4 space-y-2.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                    <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">基本信息</h4>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-[11px]">
                      {[
                        ['供应商编号', detailData.supplierNo],
                        ['统一社会信用代码', detailData.creditCode],
                        ['主体编码', detailData.subjectCode],
                        ['企业类型', detailData.enterpriseType ? normalizeEnterpriseType(detailData.enterpriseType) : null],
                        ['法人姓名', detailData.legalPerson],
                        ['法人联系电话', detailData.legalPersonPhone],
                        ['注册资金', detailData.registeredCapital],
                        ['社保参保人数', detailData.socialInsuranceHeadcount != null ? String(detailData.socialInsuranceHeadcount) : null], // 2026-12-10 与供应商详情对齐
                        ['所属的国民经济行业', detailData.industry],
                        ['所属行政区域', detailData.region],
                        ['国别', detailData.country],
                        ['机构代码', detailData.organizationCode],
                        ['公司邮箱', detailData.companyEmail],
                        ['公司官网地址', detailData.companyWebsite],
                        ['注册地址', detailData.registeredAddress],
                        ['详细地址', detailData.detailedAddress],
                        ['入库时间', detailData.createdAt?.slice(0, 10)],
                      ].filter(([, v]) => v !== null && v !== undefined && v !== '').map(([label, value]) => (
                        <div key={label as string}>
                          <span className="text-[var(--muted-foreground)]">{label}</span>
                          <p className="flex items-center gap-1 font-semibold text-[var(--foreground)]">
                            <span className="break-all">{String(value)}</span>
                            {label === '法人联系电话' ? (
                              // 接口返回掩码，复制时走 reveal 端点取明文（留审计）
                              <CopyIconButton label="法人联系电话" getText={async () => (await revealSupplierField(detailSupplier.supplierId, { entity: 'supplier', field: 'legalPersonPhone' })).value} />
                            ) : ARCHIVE_COPY_LABELS.has(label as string) ? (
                              <CopyIconButton value={String(value)} label={label as string} />
                            ) : null}
                          </p>
                        </div>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {detailData.status && (
                        <span className="inline-flex items-center rounded-[6px] px-2.5 py-1 text-[10px] font-bold"
                          style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)', color: 'var(--accent)' }}>
                          状态：{SUPPLIER_STATUS_LABEL[String(detailData.status)] ?? String(detailData.status)}
                        </span>
                      )}
                      {detailData.industry && (
                        <span className="inline-flex items-center rounded-[6px] px-2.5 py-1 text-[10px] font-bold" style={{ background: 'color-mix(in oklch, var(--muted-foreground) 8%, transparent)', color: 'var(--muted-foreground)' }}>行业：{detailData.industry}</span>
                      )}
                      {detailData.isTemporary && (
                        <span className="inline-flex items-center rounded-[6px] px-2.5 py-1 text-[10px] font-bold" style={{ background: 'color-mix(in oklch, var(--warning) 12%, transparent)', color: 'var(--warning)' }}>
                          临时供应商{detailData.temporaryExpiresAt ? ` · ${detailData.temporaryExpiresAt.slice(0, 10)} 到期` : ''}
                        </span>
                      )}
                      {detailData.tags?.map((t: string) => (
                        <span key={t} className="inline-flex items-center rounded-[6px] px-2.5 py-1 text-[10px] font-semibold" style={{ background: 'color-mix(in oklch, var(--accent) 7%, transparent)', color: 'var(--accent)' }}>{t}</span>
                      ))}
                    </div>
                  </div>

                  {/* 经营范围（全文） */}
                  {detailData.businessScope && (
                    <div className="rounded-[16px] p-4 space-y-1.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">经营范围</h4>
                      <p className="text-[11px] leading-relaxed text-[var(--foreground)] max-h-[110px] overflow-y-auto whitespace-pre-wrap">{detailData.businessScope}</p>
                    </div>
                  )}

                  {/* 联系人（全部） */}
                  {detailData.contacts?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-2.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">联系人（{detailData.contacts.length}）</h4>
                      <div className="space-y-1.5">
                        {detailData.contacts.map((c: any, i: number) => (
                          <div key={i} className="flex items-center gap-2 text-[11px] flex-wrap">
                            <User size={12} className="text-[var(--muted-foreground)] shrink-0" />
                            <span className="font-semibold text-[var(--foreground)]">{c.name}</span>
                            {c.personnelType && <span className="text-[var(--muted-foreground)]">· {c.personnelType}</span>}
                            {c.position && <span className="text-[var(--muted-foreground)]">· {c.position}</span>}
                            {c.phone && <span className="text-[var(--muted-foreground)]">· {c.phone}</span>}
                            {c.email && <span className="text-[var(--muted-foreground)]">· {c.email}</span>}
                            {c.certTitle && <span className="text-[var(--accent)]">· {c.certTitle}</span>}
                            {c.isPrimary && <span className="ml-0.5 text-[10px] font-bold text-[var(--accent)]">主联系人</span>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* 资质证书（全部，证书文件可点开） */}
                  {detailData.qualifications?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-2.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">资质证书（{detailData.qualifications.length}）· 点击文件名查看原件</h4>
                      <div className="space-y-2">
                        {detailData.qualifications.map((q: any, i: number) => {
                          const expired = q.validTo && new Date(q.validTo) < new Date();
                          const files = [
                            ...(q.fileUrl ? [{ url: q.fileUrl, name: q.name }] : []),
                            ...(Array.isArray(q.attachments) ? q.attachments : []),
                          ];
                          return (
                            <div key={i} className="rounded-[10px] px-3 py-2" style={{ background: 'oklch(1 0 0 / 0.4)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.45)' }}>
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="min-w-0 flex-1 truncate text-[var(--foreground)] font-semibold">
                                  {q.name}{q.type && q.type !== q.name ? `（${q.type}）` : ''}
                                </span>
                                <span className={`shrink-0 tabular-nums ${expired ? 'text-[var(--danger)] font-bold' : 'text-[var(--muted-foreground)]'}`}>
                                  {q.validTo ? `有效期至 ${q.validTo.slice(0, 10)}${expired ? '（已过期）' : ''}` : q.validFrom ? '长期有效' : ''}
                                </span>
                              </div>
                              {files.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 mt-1.5">
                                  {files.map((f: any, j: number) => (
                                    <button key={j} type="button" onClick={() => window.open(f.url, '_blank')}
                                      className="inline-flex max-w-full items-center gap-1 rounded-[6px] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)] transition hover:brightness-95"
                                      style={{ background: 'color-mix(in oklch, var(--accent) 8%, transparent)' }}
                                      title={f.name}>
                                      <FileText size={10} className="shrink-0" />
                                      <span className="truncate">{f.name || '证书文件'}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {/* 业绩记录（同资格分析的 P 清单数据源） */}
                  {detailData.performances?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-2.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">业绩记录（{detailData.performances.length}）</h4>
                      <div className="space-y-2">
                        {detailData.performances.map((p: any, i: number) => (
                          <div key={i} className="rounded-[10px] px-3 py-2" style={{ background: 'oklch(1 0 0 / 0.4)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.45)' }}>
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="min-w-0 flex-1 truncate text-[var(--foreground)] font-semibold" title={p.projectName}>{p.projectName}</span>
                              <span className="shrink-0 tabular-nums text-[var(--muted-foreground)]">{p.signDate ? p.signDate.slice(0, 10) : ''}</span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-[var(--muted-foreground)]">
                              {p.clientName && <span>业主：{p.clientName}</span>}
                              {p.contractAmount && <span className="font-semibold text-[var(--foreground)]">合同额 {p.contractAmount}</span>}
                              {p.recordType === 'reward' && <span className="text-[var(--success)] font-semibold">奖励</span>}
                              {p.recordType === 'punishment' && <span className="text-[var(--danger)] font-semibold">惩戒</span>}
                            </div>
                            {p.description && <p className="mt-1 text-[10px] leading-relaxed text-[var(--muted-foreground)]/85 line-clamp-2">{p.description}</p>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* 业绩记录（证明文件可点开） */}
                  {detailData.performances?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-2" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">业绩与奖惩（{detailData.performances.length}）· 点击文件名查看证明</h4>
                      {detailData.performances.map((p: any, i: number) => {
                        const proofs = Array.isArray(p.proofFiles) ? p.proofFiles : [];
                        return (
                          <div key={i} className="rounded-[10px] px-3 py-2" style={{ background: 'oklch(1 0 0 / 0.4)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.45)' }}>
                            <div className="flex items-center gap-2 text-[11px] flex-wrap">
                              <span className={`inline-flex items-center rounded-[5px] px-1.5 py-px text-[9px] font-bold shrink-0 ${p.recordType === 'punishment' ? 'text-[var(--danger)]' : p.recordType === 'reward' ? 'text-[var(--success)]' : 'text-[var(--accent)]'}`}
                                style={{ background: p.recordType === 'punishment' ? 'color-mix(in oklch, var(--danger) 10%, transparent)' : p.recordType === 'reward' ? 'color-mix(in oklch, var(--success) 10%, transparent)' : 'color-mix(in oklch, var(--accent) 10%, transparent)' }}>
                                {p.recordType === 'reward' ? '奖励' : p.recordType === 'punishment' ? '惩戒' : '业绩'}
                              </span>
                              <span className="font-semibold text-[var(--foreground)]">{p.projectName}</span>
                              {p.clientName && <span className="text-[var(--muted-foreground)]">· 业主 {p.clientName}</span>}
                              {p.contractAmount && <span className="text-[var(--muted-foreground)]">· {p.contractAmount}</span>}
                              {p.signDate && <span className="text-[var(--muted-foreground)] tabular-nums">· {p.signDate.slice(0, 10)}</span>}
                            </div>
                            {proofs.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 mt-1.5">
                                {proofs.map((f: any, j: number) => (
                                  <button key={j} type="button" onClick={() => window.open(f.url, '_blank')}
                                    className="inline-flex max-w-full items-center gap-1 rounded-[6px] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)] transition hover:brightness-95"
                                    style={{ background: 'color-mix(in oklch, var(--accent) 8%, transparent)' }}
                                    title={f.name}>
                                    <FileText size={10} className="shrink-0" />
                                    <span className="truncate">{f.name || '证明文件'}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* 银行账户 */}
                  {detailData.bankAccounts?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-2" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">银行账户（{detailData.bankAccounts.length}）</h4>
                      {detailData.bankAccounts.map((b: any, i: number) => (
                        <div key={i} className="text-[11px] text-[var(--foreground)]">
                          <span className="font-semibold">{b.accountName}</span>
                          <span className="text-[var(--muted-foreground)]"> · {b.bankName}{b.bankBranch ? b.bankBranch : ''} · {b.accountNo}</span>
                          {b.isDefault && <span className="ml-1 text-[10px] font-bold text-[var(--accent)]">默认</span>}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 历史评价 */}
                  {detailData.evaluations?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-2" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">历史评价（近 {detailData.evaluations.length} 条）</h4>
                      {detailData.evaluations.map((e: any, i: number) => (
                        <div key={i} className="flex items-start gap-2 text-[11px]">
                          <span className="inline-flex items-center rounded-[5px] px-1.5 py-px text-[9px] font-bold text-[var(--accent)] shrink-0 mt-0.5" style={{ background: 'color-mix(in oklch, var(--accent) 10%, transparent)' }}>{e.finalGrade ?? '—'}</span>
                          <div className="min-w-0">
                            <span className="text-[var(--foreground)]">{e.comment || '（无评语）'}</span>
                            {e.createdAt && <span className="ml-1.5 text-[var(--muted-foreground)] tabular-nums">{e.createdAt.slice(0, 10)}</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 资料变更记录 */}
                  {detailData.changeRecords?.length > 0 && (
                    <div className="rounded-[16px] p-4 space-y-1.5" style={{ background: 'oklch(1 0 0 / 0.48)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.6), 1px 2px 4px oklch(0.55 0.03 258 / 0.08), -1px -1px 3px oklch(1 0 0 / 0.75)' }}>
                      <h4 className="text-[10px] font-extrabold uppercase tracking-[0.1em] text-[var(--muted-foreground)]">资料变更记录（近 {detailData.changeRecords.length} 条）</h4>
                      {detailData.changeRecords.map((c: any, i: number) => (
                        <div key={i} className="text-[11px] text-[var(--muted-foreground)]">
                          {/* 聚合字段（业绩/银行账户/标签）摘要化（2026-12-02）——原样渲染是压缩 JSON 串 */}
                          <span className="font-semibold text-[var(--foreground)]">{c.fieldLabel || '资料信息'}</span>：{summarizeChangeValue(c.fieldName, c.oldValue)} → {summarizeChangeValue(c.fieldName, c.newValue, c.oldValue)}
                          <span className="ml-1.5">{c.status === 'APPROVED' ? '已通过' : c.status === 'REJECTED' ? '已拒绝' : '待审核'}</span>
                          {c.createdAt && <span className="tabular-nums"> · {c.createdAt.slice(0, 10)}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 右栏：资格符合性分析（打开详情即自动分析） */}
                <div className="min-h-0">
                  <QualificationAnalysisPanel
                    supplierId={detailSupplier.supplierId}
                    supplierName={detailSupplier.name}
                    projectId={projectId || (project as any)?.id || ''}
                    requirementText={
                      (hardConditions.qualifications?.length
                        ? `资质要求：${hardConditions.qualifications.map((q) => `${hardVocab?.qualifications.find((d) => d.key === q.key)?.label || q.key}${q.required ? '（必须）' : '（优先）'}`).join('、')}`
                        : undefined)
                      || buildRequirement() || undefined
                    }
                  />
                </div>
              </div>
          ) : (
            <div className="py-10 text-center text-sm text-[var(--muted-foreground)]">无法加载供应商详情</div>
          )}
        </Modal>
      )}

      <SelectionHistoryDialog
        isOpen={showHistory}
        onApply={handleApplyHistory}
        onApplyShortlist={handleApplyHistoryShortlist}
        onClose={() => setShowHistory(false)}
      />

      <ComparePanel
        isOpen={showCompare}
        candidates={[...shortlist.values()].map((v) => v.item)}
        onClose={() => setShowCompare(false)}
      />

      {/* 采购邀请书（附件步骤）：AI 起草 → 导出 Word → 自动加入附件清单 */}
      <InvitationLetterModal
        open={invitationOpen}
        projectId={projectId || (project as any)?.id || ''}
        pmiId={project?.id}
        procurementMethod={project?.procurementMethod}
        times={{
          acquireStart: acquireFrom ? `${acquireFrom}:00` : undefined,
          acquireEnd: acquireTo ? `${acquireTo}:00` : undefined,
          bidAt: bidAt ? `${bidAt}:00` : undefined,
        }}
        onClose={() => setInvitationOpen(false)}
        onExported={(f) => {
          setAttachFiles(prev => (prev.some(x => x.id === f.id) ? prev : [...prev, f]));
          onAttachmentUploaded?.();
        }}
      />
      {dialog}

      {/* 经办人代回应/代变更弹窗（2026-10-21 回执锁定口径）：必填理由落库并展示；
          确认→拒绝由后端联动通知供应商本人并计入其邀请回执经历 */}
      <Modal
        open={!!proxyMark}
        onClose={() => { if (!proxySubmitting) setProxyMark(null); }}
        closeOnBackdrop={!proxySubmitting}
        closeOnEsc={!proxySubmitting}
        size="md"
        title={
          <span className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] border text-[var(--warning)]"
              style={{ borderColor: 'color-mix(in oklch, var(--warning) 25%, transparent)', background: 'color-mix(in oklch, var(--warning) 10%, transparent)' }}>
              <User size={20} strokeWidth={1.9} />
            </span>
            {proxyMark?.current === 'pending' ? '经办人代回应' : '经办人代为变更回执'}
          </span>
        }
        description={proxyMark ? `${proxyMark.name} · 当前${proxyMark.current === 'pending' ? '待回执' : proxyMark.current === 'confirmed' ? '已确认参加' : '已拒绝参加'}` : undefined}
        footer={
          <>
            <button onClick={() => setProxyMark(null)} disabled={proxySubmitting} className="neu-btn-soft !h-9 !text-[13px] disabled:opacity-40">取消</button>
            <button onClick={() => void submitProxyMark()} disabled={proxySubmitting} className="neu-btn-primary !h-9 !text-[13px] disabled:opacity-50">
              {proxySubmitting && <Loader2 size={14} className="animate-spin" />}
              {proxyMark?.target === 'ACCEPTED' ? '确认代为确认参加' : '确认代为拒绝'}
            </button>
          </>
        }
      >
        {proxyMark && (
          <div className="space-y-4">
            {/* 状态流向预览（防误触：明确从什么变成什么） */}
            <div className="flex items-center gap-3 rounded-[12px] px-4 py-3"
              style={{ background: 'oklch(1 0 0 / 0.45)', boxShadow: 'inset 0 1px 0 oklch(1 0 0 / 0.5)' }}>
              <span className="text-[12px] font-semibold"
                style={{ color: proxyMark.current === 'confirmed' ? 'var(--success)' : proxyMark.current === 'declined' ? 'var(--danger)' : 'var(--muted-foreground)' }}>
                {proxyMark.current === 'pending' ? '待回执' : proxyMark.current === 'confirmed' ? '已确认参加' : '已拒绝参加'}
              </span>
              <span className="text-[var(--muted-foreground)]">→</span>
              <span className="text-[12px] font-bold" style={{ color: proxyMark.target === 'ACCEPTED' ? 'var(--success)' : 'var(--danger)' }}>
                {proxyMark.target === 'ACCEPTED' ? '确认参加' : '拒绝参加'}
              </span>
            </div>
            {proxyMark.current === 'confirmed' && proxyMark.target === 'DECLINED' && (
              <div className="rounded-[12px] px-4 py-3 text-[11px] leading-5"
                style={{ background: 'color-mix(in oklch, var(--warning) 9%, transparent)', color: 'var(--foreground)' }}>
                该供应商已回执「确认参加」。代为变更为「拒绝」后：系统将<b>站内信通知供应商本人</b>（含理由与操作人），
                并<b>计入该供应商的邀请回执经历</b>（供应商详情可查）。请确认已与供应商充分沟通。
              </div>
            )}
            <div>
              <label className="text-[11px] font-bold text-[var(--foreground)] mb-1.5 block">
                代回应理由 <span className="text-[var(--danger)]">*</span>
                <span className="ml-1.5 font-normal text-[var(--muted-foreground)]">必填，至少 5 个字，提交后展示并留痕</span>
              </label>
              <textarea
                value={proxyReason}
                onChange={(e) => setProxyReason(e.target.value)}
                rows={3}
                maxLength={500}
                disabled={proxySubmitting}
                placeholder={proxyMark.target === 'ACCEPTED' ? '如：电话核实供应商联系人，对方口头确认参加本次采购…' : '如：电话核实档期冲突无法参与 / 核实资质不符，取消邀请…'}
                className="neu-input w-full resize-none text-[13px]"
              />
              <div className="mt-1 text-right text-[10px] tabular-nums text-[var(--muted-foreground)]">{proxyReason.trim().length} / 500</div>
            </div>
          </div>
        )}
      </Modal>

    </div>
  );
}

export default function SupplierSelectionPageWrapper() {
  return <SupplierSelectionPage />;
}
