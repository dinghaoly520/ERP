import { useState, useRef, useEffect, useMemo } from 'react';
import { DatetimeInput } from '@/components/workbench/datetime-input';
import { ScoreStandardEditor, ScoreStandardLocalEditor } from '@/components/projects/score-standard/score-standard-editor';
import type {
  ReadyTenderDraft,
  ReadyTenderDocumentType,
  TableData as TableDataType,
  TenderFieldKey,
  TenderSectionConfig,
} from '@/lib/types/tender-write';
import type { ProjectManagementItem } from '@/lib/types/project-management';
import { TenderFieldActions } from './tender-field-actions';
import { TenderFieldSampleDialog } from './tender-field-sample-drawer';
import { PurchaserPickerDialog } from './purchaser-picker-dialog';
import { CompanyEntryPickerDialog } from './company-entry-picker-dialog';
import { OpeningLocationInput } from '@/components/opening-location-input';
import {
  QuotationTableEditor,
  createDefaultQuotationTable,
  createEmptyTableData,
  parseTableFromHtml,
  parseQuotationTextToTable,
  type TableData,
} from './quotation-table-editor';
import {
  createFieldSample,
  toggleFieldSampleFavorite,
  generateFieldContent,
} from '@/lib/api/tender-sample';
import { getCompanyInfoOnce } from '@/lib/api/company-info';
import { SupplierNameInput } from './supplier-name-input';
import { QUOTATION_TEXT_AI_PROMPT } from '@/lib/tender-write/templates';
import {
  serializeTableToText,
  tableHasDataRows,
} from '@/lib/tender-write/quotation-table-text';
import { ensureScoringSnapshotV2 } from '@/lib/tender-write/scoring-snapshot';
import { hasMeaningfulScoringSnapshot, type LegacyScoringItemRow, type ScoringStandardSnapshot } from '@water-erp/shared';
import { userFacingMessage } from '@water-erp/client';

/** 评分标准一体化挂载形态（2026-12-01）：live=项目弹窗（权威 BidScoreItem 直连，documentType 供
 *  AI 生成上下文）；local=全局台草稿。缺省与 local 同款（旧四列编辑器已退役）。 */
export type TenderScoringMount =
  | { kind: 'live'; project: ProjectManagementItem; round: number; documentType: string }
  | { kind: 'local' };

// 后端瞬时不可达（watch 重编译/守护恢复窗口）：代理层已快重试，此处再做耐心重试
// （3 次 × 10s）桥接恢复窗口——2026-10-29 用户裁定，不允许「后端服务未启动」直抛用户
const isTransportError = (e: unknown) => {
  const err = e as { status?: number; code?: string };
  return err?.status === 502 || err?.code === 'PROXY_ERROR';
};

async function generateFieldContentWithRetry(payload: {
  fieldKey: string;
  fieldLabel: string;
  currentValue: string;
  aiPrompt?: string;
  context: Record<string, string>;
}): Promise<{ content: string }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await generateFieldContent(payload);
    } catch (e) {
      if (!isTransportError(e)) throw e;
      if (attempt >= 3) {
        throw new Error('服务暂不可达，可能正在自动恢复，请稍后重试');
      }
      console.warn(`[AI 生成] 后端暂不可达，10s 后自动重试（第 ${attempt + 1}/3 次）`);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
  }
}

// Year-Month selector for coverDate field with custom dropdown panels
function CoverDateSelector({
  value,
  onChange,
  onFocus,
  onBlur,
}: {
  value: string;
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}) {
  const currentYear = new Date().getFullYear();
  const currentMonth = new Date().getMonth() + 1;
  // Only show current year and ±1 year (3 years total)
  const years = [currentYear - 1, currentYear, currentYear + 1];

  // Parse current value (format: YYYY-MM), default to current year/month
  let selectedYear = currentYear.toString();
  let selectedMonth = currentMonth.toString();
  if (value && /^\d{4}-\d{2}$/.test(value)) {
    selectedYear = value.split('-')[0];
    selectedMonth = value.split('-')[1].replace(/^0/, '');
  }

  const [yearDropdownOpen, setYearDropdownOpen] = useState(false);
  const [monthDropdownOpen, setMonthDropdownOpen] = useState(false);
  const yearDropdownRef = useRef<HTMLDivElement>(null);
  const monthDropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (yearDropdownRef.current && !yearDropdownRef.current.contains(event.target as Node)) {
        setYearDropdownOpen(false);
      }
      if (monthDropdownRef.current && !monthDropdownRef.current.contains(event.target as Node)) {
        setMonthDropdownOpen(false);
        onBlur?.();
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onBlur]);

  const handleYearSelect = (year: number) => {
    const formattedMonth = selectedMonth.padStart(2, '0');
    onChange(`${year}-${formattedMonth}`);
    setYearDropdownOpen(false);
  };

  const handleMonthSelect = (month: number) => {
    const formattedMonth = month.toString().padStart(2, '0');
    onChange(`${selectedYear}-${formattedMonth}`);
    setMonthDropdownOpen(false);
  };

  // Month grid: 2 rows, 6 columns
  const monthRows = [
    [1, 2, 3, 4, 5, 6],
    [7, 8, 9, 10, 11, 12],
  ];

  return (
    <div className="flex gap-2">
      {/* Year dropdown */}
      <div ref={yearDropdownRef} className="relative">
        <button
          type="button"
          onClick={() => {
            setYearDropdownOpen(!yearDropdownOpen);
            onFocus?.();
          }}
          className="w-28 shrink-0 rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] hover:border-[oklch(0.6_0.04_258_/_0.35)] flex items-center justify-between"
        >
          <span>{selectedYear}年</span>
          <svg
            className={`w-4 h-4 transition-transform duration-200 ${yearDropdownOpen ? 'rotate-180' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
        {yearDropdownOpen && (
          <div className="absolute top-full left-0 mt-2 z-50 rounded-[16px] tender-popup p-2 min-w-[100px]">
            {years.map((year) => (
              <button
                key={year}
                type="button"
                onClick={() => handleYearSelect(year)}
                className={[
                  'w-full h-10 rounded-[12px] text-sm font-medium transition-all duration-200 flex items-center justify-center',
                  selectedYear === year.toString()
                    ? 'bg-[rgba(107,149,240,0.16)] text-[rgba(87,126,214,1)]'
                    : 'hover:bg-[rgba(59,89,143,0.08)] text-[color:var(--foreground)]',
                ].join(' ')}
              >
                {year}年
              </button>
            ))}
          </div>
        )}
      </div>
      {/* Month dropdown */}
      <div ref={monthDropdownRef} className="relative">
        <button
          type="button"
          onClick={() => {
            setMonthDropdownOpen(!monthDropdownOpen);
            onFocus?.();
          }}
          className="w-28 shrink-0 rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] hover:border-[oklch(0.6_0.04_258_/_0.35)] flex items-center justify-between"
        >
          <span>{selectedMonth}月</span>
          <svg
            className={`w-4 h-4 transition-transform duration-200 ${monthDropdownOpen ? 'rotate-180' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
        {monthDropdownOpen && (
          <div className="absolute top-full left-0 mt-2 z-50 rounded-[16px] tender-popup p-3 min-w-[180px]">
            {monthRows.map((row, rowIndex) => (
              <div key={rowIndex} className="flex gap-2 mb-2 last:mb-0">
                {row.map((month) => (
                  <button
                    key={month}
                    type="button"
                    onClick={() => handleMonthSelect(month)}
                    className={[
                      'w-8 h-8 rounded-[12px] text-sm font-medium transition-all duration-200 flex items-center justify-center',
                      selectedMonth === month.toString()
                        ? 'bg-[rgba(107,149,240,0.16)] text-[rgba(87,126,214,1)]'
                        : 'hover:bg-[rgba(59,89,143,0.08)] text-[color:var(--foreground)]',
                    ].join(' ')}
                  >
                    {month}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Format text for textarea display with hierarchical numbered points
function formatTextareaDisplay(text: string): string {
  if (!text || !text.trim()) return text;

  let result = text;

  // First, handle first-level points (1. 2. 3.)
  result = result.replace(/(\d+\.\s)/g, '\n$1');

  // Then, handle second-level circled numbers (①②③④⑤⑥⑦⑧⑨⑩)
  result = result.replace(/([①②③④⑤⑥⑦⑧⑨⑩]+)/g, '\n  $1');

  // Clean up: remove leading newline if the text starts with a numbered point
  result = result.replace(/^\n/, '');

  // Remove multiple consecutive newlines (replace with single newline)
  result = result.replace(/\n+/g, '\n');

  return result.trim();
}

// Convert Chinese datetime format to ISO for datetime-local input display
// "2026年7月1日14:00" → "2026-07-01T14:00"
// Also handles legacy ISO date: "2026-12-31" → "2026-12-31T00:00"
function chineseDatetimeToISO(chinese: string): string {
  if (!chinese) return '';
  const m = chinese.match(/(\d{4})年(\d{1,2})月(\d{1,2})日(\d{1,2}):(\d{2})/);
  if (m) {
    const [, y, mo, d, h, min] = m;
    return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${h.padStart(2, '0')}:${min}`;
  }
  // Fallback: legacy ISO date from old type="date" input
  const isoDate = chinese.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDate) {
    const [, y, mo, d] = isoDate;
    return `${y}-${mo}-${d}T00:00`;
  }
  return '';
}

// Convert ISO datetime-local value to Chinese format for storage
// "2026-07-01T14:00" → "2026年7月1日14:00"
function isoDatetimeToChinese(iso: string): string {
  if (!iso) return '';
  const m = iso.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return iso; // Already Chinese format or plain text, pass through
  const [, y, mo, d, h, min] = m;
  return `${parseInt(y, 10)}年${parseInt(mo, 10)}月${parseInt(d, 10)}日${h}:${min}`;
}

// 中文时间区间取值控件随「文件获取时间」字段删除一并退役（2026-11-20 用户裁定）

export function TenderSectionEditor({
  section,
  draft,
  onChange,
  onTableChange,
  onScoringItemsChange,
  onFieldFocus,
  onSampleOpen,
  onOpenSupplierSelect,
  fieldLabelMap,
  scoringMount,
  documentType,
}: {
  section: TenderSectionConfig;
  /** 全部章节的字段键→标签映射（评分标准 AI 生成上下文用跨章节中文名） */
  fieldLabelMap?: Record<string, string>;
  draft: ReadyTenderDraft;
  onChange: (key: TenderFieldKey, value: string) => void;
  onTableChange?: (tableData: TableDataType | undefined) => void;
  /** 评分标准回写草稿（local）：形状参数直存——v2 快照为现行形状；写入闸按 isScoringRequiredType 在上层放行 */
  onScoringItemsChange?: (items: ScoringStandardSnapshot | LegacyScoringItemRow[] | undefined) => void;
  onFieldFocus?: (fieldKey: TenderFieldKey) => void;
  onSampleOpen?: (fieldKey: TenderFieldKey, fieldLabel: string) => void;
  onOpenSupplierSelect?: () => void;
  /** 评分标准一体化挂载形态：live=项目弹窗（五类目编辑器直连权威）；local=全局台草稿；
   *  缺省与 local 同款。见 TenderScoringMount。 */
  scoringMount?: TenderScoringMount;
  /** 当前文书类型（local 分支 AI 生成上下文的 documentType；live 自带）。未传则 local 不显示「AI 生成标准」入口 */
  documentType?: ReadyTenderDocumentType;
}) {
  const [sampleDrawerState, setSampleDrawerState] = useState<{
    isOpen: boolean;
    fieldKey: TenderFieldKey;
    fieldLabel: string;
  } | null>(null);

  const [favoriteStates, setFavoriteStates] = useState<
    Record<string, boolean>
  >({});

  const [generatingStates, setGeneratingStates] = useState<
    Record<string, boolean>
  >({});

  const [contactPickerOpen, setContactPickerOpen] = useState(false);
  // 监督人多选（2026-10-09）：采购文件监督举报块的「监督人」字段——本公司联系人多选
  const [supervisorPickerOpen, setSupervisorPickerOpen] = useState(false);
  // 开标地点（2026-10-10 多条目版）：公司信息维护条目单选
  const [placePickerOpen, setPlacePickerOpen] = useState(false);

  const [activeFieldKey, setActiveFieldKey] = useState<TenderFieldKey | null>(null);
  const [recentFieldKey, setRecentFieldKey] = useState<TenderFieldKey | null>(null);

  const dateInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const recentFieldTimeoutRef = useRef<number | null>(null);

  // 报价表兜底对象引用稳定化（2026-11-05 核查修复）：表格模式的默认表兜底与旧草稿
  // JSON 兼容解析若每次渲染都新建对象，会被表格编辑器的「外部整体替换」检测（撤回栈）
  // 误判——没动过表格也持续灌入同内容快照，撤回按钮无操作即亮起、点击空转。
  // useMemo 保证来源（类型/JSON 串/已存储表）不变即复用同一引用。
  const quotationTypeRaw = draft['quotationLetterType' as keyof typeof draft] as string | undefined;
  const quotationValueRaw = draft['quotationLetter' as keyof typeof draft] as string | undefined;
  const quotationStoredTable = (draft as { quotationLetterTable?: TableDataType }).quotationLetterTable;
  const quotationFallbackTable = useMemo<TableData | null>(() => {
    if (quotationStoredTable) return null; // 已有存储表——不走兜底
    const typeValue =
      quotationTypeRaw === 'table' || quotationTypeRaw === 'text'
        ? quotationTypeRaw
        : quotationValueRaw?.trim()
          ? 'text'
          : 'table';
    if (typeValue !== 'table') return null;
    if (quotationValueRaw?.trim()) {
      try {
        return JSON.parse(quotationValueRaw) as TableData;
      } catch {
        // 非法 JSON → 落到默认表
      }
    }
    return createDefaultQuotationTable();
  }, [quotationStoredTable, quotationTypeRaw, quotationValueRaw]);

  const [aiError, setAiError] = useState<string | null>(null);

  const handleSampleOpenLocal = (
    fieldKey: TenderFieldKey,
    fieldLabel: string,
  ) => {
    if (onSampleOpen) {
      onSampleOpen(fieldKey, fieldLabel);
    } else {
      setSampleDrawerState({ isOpen: true, fieldKey, fieldLabel });
    }
  };

  const handleSampleClose = () => {
    setSampleDrawerState(null);
  };

  const handleSampleSelect = (content: string) => {
    if (sampleDrawerState) {
      onChange(sampleDrawerState.fieldKey, content);
    }
  };

  const handleFavoriteToggle = async (
    fieldKey: TenderFieldKey,
    currentValue: string,
  ) => {
    if (!currentValue.trim()) return;

    const isCurrentlyFavorite = favoriteStates[fieldKey] ?? false;

    try {
      if (isCurrentlyFavorite) {
        // 取消收藏：需要找到对应的样本并取消收藏
        // 这里简化处理，直接更新状态
        setFavoriteStates((prev) => ({ ...prev, [fieldKey]: false }));
      } else {
        // 添加收藏：创建新样本并标记为收藏
        await createFieldSample({
          fieldKey,
          content: currentValue,
          isFavorite: true,
          sourceType: 'manual',
        });
        setFavoriteStates((prev) => ({ ...prev, [fieldKey]: true }));
      }
    } catch (error) {
      console.error('Failed to toggle favorite:', error);
    }
  };

  const handleAiGenerate = async (
    fieldKey: TenderFieldKey,
    fieldLabel: string,
    currentValue: string,
    aiPrompt?: string,
  ) => {
    // 供应商名称不允许 AI 生成（2026-10-16 用户裁定）：按钮已隐藏，此处兜底拦漏网调用
    if (fieldKey === 'supplierName') return;
    setGeneratingStates((prev) => ({ ...prev, [fieldKey]: true }));
    setAiError(null);

    try {
      // 构建上下文：所有已填写字段的内容
      const context: Record<string, string> = {};
      for (const [key, value] of Object.entries(draft)) {
        // Skip non-string values (like tables) and empty values
        if (typeof value === 'string' && value.trim() && key !== fieldKey) {
          // 使用字段的 label 作为上下文键名
          const fieldConfig = section.fields.find((f) => f.key === key);
          const label = fieldConfig?.label ?? key;
          context[label] = value;
        }
      }

      // 传输层耐心重试（3 次 × 10s）统一走模块级助手——与评分标准 AI 生成同一条路径
      const result = await generateFieldContentWithRetry({
        fieldKey,
        fieldLabel,
        currentValue,
        aiPrompt,
        context,
      });

      console.log('AI generation result:', result);

      if (!result.content) {
        // 联系电话/邮箱为事实摘取字段（2026-11-16）：资料中未拾取到 → 空是正常结果，给出手填指引
        throw new Error(
          fieldKey === 'contactPhone' || fieldKey === 'contactEmail'
            ? `资料中未找到${fieldLabel}，请手动填写`
            : 'AI返回的内容为空',
        );
      }

      // 报价表/报价函在文字模式下走本通路：AI 产物直接写回文字
      // （2026-11-04 用户裁定——文字模式优化文字本身、保持叙述性表达，
      // 不再解析成表格并切换模式；表格模式的 AI 见 handleQuotationTableAiGenerate）
      onChange(fieldKey, result.content);

      // 自动保存生成的样本（AI 原始文本，便于回看）
      await createFieldSample({
        fieldKey,
        content: result.content,
        sourceType: 'ai_generated',
        context: { generatedAt: new Date().toISOString(), prompt: aiPrompt },
      });
    } catch (error) {
      console.error('Failed to generate content:', error);
      setAiError(userFacingMessage(error, 'AI生成失败，请稍后重试'));
      // Auto-hide error after 5 seconds
      setTimeout(() => setAiError(null), 5000);
    } finally {
      setGeneratingStates((prev) => ({ ...prev, [fieldKey]: false }));
    }
  };

  // ── 报价表「设计表格」模式 AI 优化/生成（2026-11-04 用户裁定）──
  // 与文字模式分流：当前表格序列化为 Tab 文本送模型（表格版提示词），返回行解析回表格；
  // 不切模式、不动 quotationLetterType——整体换表经编辑器外部变更检测入撤回栈（可撤回）
  const handleQuotationTableAiGenerate = async (
    fieldLabel: string,
    aiPrompt: string | undefined,
    currentTable: TableDataType | null,
  ) => {
    setGeneratingStates((prev) => ({ ...prev, quotationLetter: true }));
    setAiError(null);
    try {
      const context: Record<string, string> = {};
      for (const [key, v] of Object.entries(draft)) {
        if (typeof v === 'string' && v.trim() && key !== 'quotationLetter') {
          const cfg = section?.fields.find((f) => String(f.key) === key);
          context[cfg?.label ?? fieldLabelMap?.[key] ?? key] = v;
        }
      }
      const result = await generateFieldContentWithRetry({
        fieldKey: 'quotationLetter',
        fieldLabel,
        currentValue: currentTable ? serializeTableToText(currentTable) : '',
        aiPrompt,
        context,
      });
      const parsed = parseQuotationTextToTable(result.content ?? '');
      if (!parsed) throw new Error('AI 返回内容无法解析为表格行，请重试或手工编辑表格');
      onTableChange?.(parsed);
      await createFieldSample({
        fieldKey: 'quotationLetter',
        content: result.content,
        sourceType: 'ai_generated',
        context: { generatedAt: new Date().toISOString(), prompt: aiPrompt },
      });
    } catch (error) {
      console.error('Failed to generate quotation table:', error);
      setAiError(userFacingMessage(error, 'AI生成失败，请稍后重试'));
      setTimeout(() => setAiError(null), 5000);
    } finally {
      setGeneratingStates((prev) => ({ ...prev, quotationLetter: false }));
    }
  };

  const handleContactSelect = (contact: { name: string; email: string; phone: string; address?: string }) => {
    onChange('contactName', contact.name);
    onChange('contactEmail', contact.email);
    onChange('contactPhone', contact.phone);
    // 条目地址非空才写（2026-10-27：选择器一直展示地址却没带出——根因是 onSelect 未传出；
    // 无地址条目不清用户已填地址）
    if (contact.address?.trim()) {
      onChange('contactAddress', contact.address);
    }
  };

  // 开标地点条目选择（2026-10-10）：整地址写入「开标地点」
  const handlePlaceSelect = (address: string) => {
    onChange('bidOpeningPlace', address);
  };

  // 监督人条目选择（2026-10-13）：从公司维护的监督举报条目中选择——监督人即条目标识，
  // 选中整块关联填入监督四字段（部门/地址/监督人/电话）
  const handleSupervisionSelect = (profile: {
    department: string;
    address: string;
    contact: string;
    phone: string;
  }) => {
    onChange('supervisionDepartment', profile.department);
    onChange('supervisionAddress', profile.address);
    onChange('supervisionContact', profile.contact);
    onChange('supervisionPhone', profile.phone);
  };

  // 保存人工输入的样本
  const saveManualSample = async (fieldKey: TenderFieldKey, content: string) => {
    if (!content.trim()) return;
    try {
      await createFieldSample({
        fieldKey,
        content,
        sourceType: 'manual',
      });
    } catch (error) {
      // 静默失败，不影响用户体验
      console.error('Failed to save manual sample:', error);
    }
  };

  // 联系人手输联动（2026-10-21 改源）：命中**公司信息管理·采购人条目**（与「联系人」
  // 选择器 PurchaserPickerDialog 同源）→ 邮箱/电话为空时自动带出；独立联系人库已下线
  const handleContactNameChange = async (value: string) => {
    onChange('contactName', value);

    if (value.trim()) {
      try {
        const ci = await getCompanyInfoOnce();
        const hit = ci?.purchasers?.find((p) => p.name === value.trim());
        if (hit) {
          // Only fill if email/phone are empty
          if (!draft.contactEmail?.trim() && hit.email) {
            onChange('contactEmail', hit.email);
          }
          if (!draft.contactPhone?.trim() && hit.phone) {
            onChange('contactPhone', hit.phone);
          }
        }
      } catch {
        // Silently ignore errors
      }
    }
  };

  // Auto-fill copyCount and evaluationCommitteeCount based on maxPrice
  const handleMaxPriceChange = (value: string) => {
    onChange('maxPrice', value);

    // Auto-calculate copy count and evaluation committee count based on max price
    const maxPriceNum = parseFloat(value.replace(/[^\d.]/g, ''));
    if (!isNaN(maxPriceNum)) {
      const copyCount = maxPriceNum < 1000000 ? '4' : '6';
      const evaluationCommitteeCount = maxPriceNum < 1000000 ? '5' : '7';
      onChange('copyCount', copyCount);
      onChange('evaluationCommitteeCount', evaluationCommitteeCount);
    }
  };

  // Check if current section has contact fields
  const hasContactFields = section.fields.some(
    (f) => f.key === 'contactName' || f.key === 'contactEmail' || f.key === 'contactPhone',
  );

  // Handle date input - listen for change and track for double-click
  const lastDateValueRef = useRef<Record<string, { value: string; time: number }>>({});

  const handleDateChange = (fieldKey: TenderFieldKey, value: string) => {
    const now = Date.now();
    const lastChange = lastDateValueRef.current[fieldKey];

    // Check if this is a double-click (same value selected within 300ms)
    if (lastChange && lastChange.value === value && now - lastChange.time < 300) {
      // Double-click: close the date picker by blurring the input
      const input = dateInputRefs.current[fieldKey];
      if (input) {
        input.blur();
      }
      // Clear the ref to prevent triple-click issues
      lastDateValueRef.current[fieldKey] = { value, time: 0 };
    } else {
      // Single click: just record the change
      lastDateValueRef.current[fieldKey] = { value, time: now };
    }

    onChange(fieldKey, value);
  };

  const markFieldEdited = (fieldKey: TenderFieldKey) => {
    setRecentFieldKey(fieldKey);
    if (recentFieldTimeoutRef.current) {
      window.clearTimeout(recentFieldTimeoutRef.current);
    }
    recentFieldTimeoutRef.current = window.setTimeout(() => {
      setRecentFieldKey((current) => (current === fieldKey ? null : current));
    }, 1800);
  };

  useEffect(() => {
    return () => {
      if (recentFieldTimeoutRef.current) {
        window.clearTimeout(recentFieldTimeoutRef.current);
      }
    };
  }, []);

  const getFieldCardClassName = (fieldKey: TenderFieldKey, filled: boolean) =>
    [
      'tender-field-card',
      filled ? 'tender-field-card--filled' : '',
      activeFieldKey === fieldKey ? 'tender-field-card--active' : '',
      recentFieldKey === fieldKey ? 'tender-field-card--recent' : '',
    ]
      .filter(Boolean)
      .join(' ');

  const renderFieldHelper = ({
    fieldLabel,
    placeholder,
    aiPrompt,
    hasValue,
    isGenerating,
  }: {
    fieldLabel: string;
    placeholder: string;
    aiPrompt?: string;
    hasValue: boolean;
    isGenerating: boolean;
  }) => {
    if (isGenerating) {
      return 'AI 正在生成内容，请稍候。';
    }
    return '';
  };

  return (
    <>
      {/* AI Error Alert */}
      {aiError && (
        <div className="mb-4 rounded-[12px] border border-[color-mix(in_oklch,var(--danger)_22%,transparent)] bg-[color-mix(in_oklch,var(--danger)_8%,transparent)] px-4 py-3 text-sm text-[color:var(--danger)]">
          {aiError}
        </div>
      )}
      <section className="tender-section-enter" style={{ borderTop: "1px solid oklch(0.6 0.04 258 / 0.16)", paddingTop: "1rem" }}>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
          {section.fields.map((field) => {
            // Skip response deposit detail fields if not collecting (only for InternalBiddingDraft)
            const draftAny = draft as Record<string, string>;
            if (
              draftAny.responseDepositType !== 'collect' &&
              ['responseDepositAmount', 'responseDepositForm', 'responseDepositBankInfo', 'responseDepositOtherForm', 'responseDepositOtherRequirement', 'responseDepositNonRefundType', 'responseDepositNonRefundContent'].includes(field.key)
            ) {
              return null;
            }

            // Skip bank info field if not cash form
            if (
              draftAny.responseDepositForm !== 'cash' &&
              field.key === 'responseDepositBankInfo'
            ) {
              return null;
            }

            // Skip other form field if not other
            if (
              draftAny.responseDepositForm !== 'other' &&
              field.key === 'responseDepositOtherForm'
            ) {
              return null;
            }

            // 其他要求（2026-10-29 裁定）：去「无/有」选择器改纯输入框——
            // 不再按 responseDepositOtherRequirementType 隐藏（原逻辑整行永不显示=死字段），
            // 随「收取」常显，默认值 "/" 由初始草稿带入

            // Skip non-refund content field if type is none or not collecting
            if (
              (draftAny.responseDepositNonRefundType !== 'have' || draftAny.responseDepositType !== 'collect') &&
              field.key === 'responseDepositNonRefundContent'
            ) {
              return null;
            }

            // Skip non-refund type field if not collecting
            if (
              draftAny.responseDepositType !== 'collect' &&
              field.key === 'responseDepositNonRefundType'
            ) {
              return null;
            }

            // Skip performance deposit detail fields if not collecting
            if (
              draftAny.performanceDepositType !== 'collect' &&
              ['performanceDepositAmount', 'performanceDepositForm', 'performanceDepositOtherForm', 'performanceDepositBankName', 'performanceDepositAccountNo'].includes(field.key)
            ) {
              return null;
            }

            // 履约保证金开户银行／账号：只在形式含「现金」时出现（多选逗号串）
            if (
              ['performanceDepositBankName', 'performanceDepositAccountNo'].includes(field.key) &&
              !String(draftAny.performanceDepositForm ?? '').split(',').includes('cash')
            ) {
              return null;
            }

            // Skip other form field for performance deposit if not other
            if (
              draftAny.performanceDepositForm !== 'other' &&
              field.key === 'performanceDepositOtherForm'
            ) {
              return null;
            }

            // 值归一为字符串：scoringItems 等非字符串草稿键（数组/未初始化）不得
            // 依赖 `as string` 强转——undefined/array 在下方 .trim() 直接崩渲染
            const rawDraftValue = draft[field.key as keyof ReadyTenderDraft];
            const value = typeof rawDraftValue === 'string' ? rawDraftValue : '';
            const hasValue = value.trim().length > 0;
            const isFavorite = favoriteStates[field.key] ?? false;
            const isGenerating = generatingStates[field.key] ?? false;
            const helperText = renderFieldHelper({
              fieldLabel: field.label,
              placeholder: field.placeholder,
              aiPrompt: field.aiPrompt,
              hasValue,
              isGenerating,
            });
            const commonClassName =
              'tender-field-input';

            // Handle composite field (like quotationLetter with type selector)
            if (field.composite) {
              const typeValue = draft[field.composite.typeKey as keyof ReadyTenderDraft] as string;
              // "datetime" = explicit datetime-type field (datetime-local input)
              // "date" = legacy date-only composite (plain date input)
              // "month" = month-only composite (month input)
              const isDateType = typeValue === 'date' || typeValue === 'month' || typeValue === 'datetime';
              const isDatetimeType = typeValue === 'datetime';
              // Compute HTML input type and display value for datetime-local
              const inputType = isDatetimeType ? 'datetime-local' : (isDateType ? typeValue : 'text');
              const displayValue = isDatetimeType ? chineseDatetimeToISO(value) : value;
              // For contractSubcontracting: hide input when type is "none" (不允许)
              // For consortiumForm: hide input when type is "reject" (不接受)
              // For submissionRequirements: hide input when type is "none" (无)
              const isNoneType = typeValue === 'none';
              const isRejectType = typeValue === 'reject';
              const shouldHideInput = (field.key === 'contractSubcontracting' && isNoneType) || (field.key === 'consortiumForm' && isRejectType) || (field.key === 'submissionRequirements' && isNoneType);

              // For composite fields with "none" type, consider as filled when type is selected
              // For contractSubcontracting and submissionRequirements, selecting "none" means completed
              const isCompletedByNoneType = (field.key === 'contractSubcontracting' || field.key === 'submissionRequirements') && isNoneType;
              const effectiveHasValue = hasValue || isCompletedByNoneType;

              // Hide field actions for submissionRequirements when type is "none"
              const shouldHideActions = field.key === 'submissionRequirements' && isNoneType;

              return (
                <label key={field.key} className={getFieldCardClassName(field.key, effectiveHasValue)}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                        {field.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {!shouldHideActions && (
                        <TenderFieldActions
                          fieldKey={field.key}
                          currentValue={value}
                          isFavorite={isFavorite}
                          isGenerating={isGenerating}
                          fieldTypeValue={typeValue}
                          onSampleOpen={() =>
                            handleSampleOpenLocal(field.key, field.label)
                          }
                          onFavoriteToggle={() =>
                            handleFavoriteToggle(field.key, value)
                          }
                          onAiGenerate={() =>
                            handleAiGenerate(
                              field.key,
                              field.label,
                              value,
                              field.aiPrompt,
                            )
                          }
                        />
                      )}
                      <span
                        className={[
                          'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                          typeValue
                            ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                            : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                        ].join(' ')}
                      >
                        {typeValue ? '已选择' : '待选择'}
                      </span>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <div className="flex items-center">
                      <select
                        value={typeValue || ""}
                        onChange={(event) => onChange(field.composite!.typeKey, event.target.value)}
                        className="w-32 shrink-0 rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] hover:border-[oklch(0.6_0.04_258_/_0.35)]"
                      >
                        <option value="" disabled>
                          请选择
                        </option>
                        {field.composite.typeOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    {!typeValue ? (
                      <div className="flex-1 flex items-center">
                        <div className="tender-field-static w-full">
                          请先选择
                        </div>
                      </div>
                    ) : shouldHideInput ? (
                      <div className="flex-1 flex items-center">
                        <div className="tender-field-static w-full">
                          无需填写
                        </div>
                      </div>
                    ) : field.multiline ? (
                      <textarea
                        value={formatTextareaDisplay(value)}
                        onChange={(event) => {
                          const normalizedValue = event.target.value.replace(/\n+/g, '\n');
                          onChange(field.key, normalizedValue);
                          markFieldEdited(field.key);
                        }}
                        onBlur={(event) => {
                          const content = event.target.value;
                          if (content.trim()) {
                            saveManualSample(field.key, content);
                          }
                          setActiveFieldKey((current) => (current === field.key ? null : current));
                        }}
                        onFocus={() => {
                          onFieldFocus?.(field.key);
                          setActiveFieldKey(field.key);
                        }}
                        placeholder={field.placeholder}
                        className={`${commonClassName} tender-field-input--textarea min-h-[168px] flex-1`}
                      />
                    ) : (
                      <div className="h-[48px] flex-1">
                        <input
                          ref={(el) => {
                            if (isDateType && el) {
                              dateInputRefs.current[field.key] = el;
                            }
                          }}
                          type={inputType}
                          value={displayValue}
                          onChange={(event) => {
                            if (isDateType) {
                              const raw = event.target.value;
                              const stored = isDatetimeType ? isoDatetimeToChinese(raw) : raw;
                              handleDateChange(field.key, stored);
                            } else {
                              onChange(field.key, event.target.value);
                              markFieldEdited(field.key);
                            }
                          }}
                          onKeyDown={(event) => {
                            // Press Tab to fill "另行通知" for fields with that placeholder
                            if (event.key === 'Tab' && field.placeholder === '另行通知' && !value.trim()) {
                              event.preventDefault();
                              onChange(field.key, '另行通知');
                              markFieldEdited(field.key);
                            }
                          }}
                          onFocus={() => {
                            onFieldFocus?.(field.key);
                            setActiveFieldKey(field.key);
                          }}
                          onBlur={() => setActiveFieldKey((current) => (current === field.key ? null : current))}
                          placeholder={isDatetimeType ? '选择日期时间' : isDateType ? '选择日期' : field.placeholder}
                          className={`${commonClassName} h-full w-full`}
                        />
                      </div>
                    )}
                  </div>
                </label>
              );
            }

            // Handle toggle field (yes/no selection)
            if (field.toggle) {
              const typeFieldKey = field.typeKey;
              const typeValue = typeFieldKey ? (draft as Record<string, string>)[typeFieldKey] : undefined;

              // 只有当 typeKey 存在时，才使用 typeValue 来判断选中状态
              // 如果没有 typeKey，则使用原来的逻辑（通过 value 判断）
              let isYes: boolean;
              let isNo: boolean;

              if (typeFieldKey) {
                // 有 typeKey 时，完全依赖 typeValue 来判断
                isYes = typeValue === 'yes';
                isNo = typeValue === 'no';
              } else {
                // 没有 typeKey 时，使用原来的逻辑
                isYes = value === field.toggle.yesValue;
                isNo = field.toggle.noValue !== undefined && value === field.toggle.noValue;
              }

              const hasSelected = isYes || isNo;

              return (
                <div key={field.key} className={getFieldCardClassName(field.key, hasSelected)}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                        {field.label}
                      </span>
                    </div>
                    <span
                      className={[
                        'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                        hasSelected
                          ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                          : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                      ].join(' ')}
                    >
                      {hasSelected ? '已选择' : '待选择'}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (typeFieldKey) {
                          onChange(typeFieldKey, 'yes');
                        }
                        onChange(field.key, field.toggle!.yesValue);
                      }}
                      className={[
                        'tender-segment-button',
                        isYes ? 'tender-segment-button--active' : '',
                      ].join(' ')}
                    >
                      {field.toggle.yesLabel}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (typeFieldKey) {
                          onChange(typeFieldKey, 'no');
                        }
                        onChange(field.key, field.toggle!.noValue || '');
                      }}
                      className={[
                        'tender-segment-button',
                        isNo ? 'tender-segment-button--active' : '',
                      ].join(' ')}
                    >
                      {field.toggle.noLabel}
                    </button>
                  </div>
                </div>
              );
            }

            // Handle select field (multiple choice)
            if (field.select) {
              // 多选（2026-11-24 用户裁定：保证金形式）：chip toggle，值存逗号串（存量单值兼容）
              if (field.select.multiSelect) {
                const selected = (value || '').split(',').map(s => s.trim()).filter(Boolean);
                const toggle = (optValue: string) => {
                  const next = selected.includes(optValue)
                    ? selected.filter(v => v !== optValue)
                    : [...selected, optValue];
                  onChange(field.key, next.join(','));
                };
                return (
                  <div key={field.key} className={getFieldCardClassName(field.key, selected.length > 0)}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                          {field.label}
                        </span>
                      </div>
                      <span
                        className={[
                          'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                          selected.length > 0
                            ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                            : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                        ].join(' ')}
                      >
                        {selected.length > 0 ? `已选择 ${selected.length} 项` : '待选择'}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {field.select.options.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => toggle(opt.value)}
                          className={[
                            'tender-segment-button',
                            selected.includes(opt.value) ? 'tender-segment-button--active' : '',
                          ].join(' ')}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              }
              const selectedOption = field.select.options.find(opt => opt.value === value);

              return (
                <div key={field.key} className={getFieldCardClassName(field.key, Boolean(selectedOption))}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                        {field.label}
                      </span>
                    </div>
                    <span
                      className={[
                        'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                        selectedOption
                          ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                          : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                      ].join(' ')}
                    >
                      {selectedOption ? '已选择' : '待选择'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {field.select.options.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => onChange(field.key, opt.value)}
                        className={[
                          'tender-segment-button',
                          value === opt.value ? 'tender-segment-button--active' : '',
                        ].join(' ')}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            }

            // 综合评分法评审/评标标准（2026-12-01 一体化）：live（项目弹窗）直连权威 BidScoreItem，
            // local（全局台；scoringMount 缺省亦走此路）受控于草稿快照——旧四列草稿经
            // ensureScoringSnapshotV2 读时归一，首次回写即落定为 v2
            if (field.scoring) {
              const live = scoringMount?.kind === 'live' ? scoringMount : null;
              const { snapshot } = ensureScoringSnapshotV2((draft as { scoringItems?: unknown }).scoringItems);
              // 已填写口径：live 权威直连，无草稿形态可言（进度置已填，实际闸在编辑器内）；local 按快照
              const scoringValid = live ? true : hasMeaningfulScoringSnapshot(snapshot);
              // AI 生成上下文与 03 面板同款形状——采购需求取草稿商务/技术要求两字段拼接
              // （SingleSource 草稿无此二键，按可选读取）
              const aiContextFor = (docType: string) => ({
                documentType: docType,
                projectName: draft.projectName,
                procurementDemand: [
                  (draft as { businessRequirements?: string }).businessRequirements,
                  (draft as { technicalRequirements?: string }).technicalRequirements,
                ]
                  .filter(Boolean)
                  .join('\n'),
              });
              return (
                <div key={field.key} className={getFieldCardClassName(field.key, scoringValid)}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                        {field.label}
                      </span>
                    </div>
                    <span
                      className={[
                        'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                        scoringValid
                          ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                          : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                      ].join(' ')}
                    >
                      {scoringValid ? '已填写' : '待填写'}
                    </span>
                  </div>
                  {live ? (
                    // live（项目弹窗）：五类目评分标准编辑器直连 BidScoreItem；embedded 变体不渲染大卡头，
                    // 上方字段卡片头即标题。hideClauseLinks（2026-12-04 用户裁定）：编写域不显示
                    // 「关联条款」——条款公告发布后经 AI 提取才存在，映射归评标前准备（项目管理评分面板）
                    <ScoreStandardEditor
                      variant="embedded"
                      project={live.project}
                      round={live.round}
                      aiContext={aiContextFor(live.documentType)}
                      // 2026-12-07 用户裁定（终版，推翻同日早间「编写域不读文件」）：
                      // 「AI生成评分标准」/「AI 补充建议」融合为一个入口——编写内容为主，
                      // 该轮 03「采购文件」附件存在则读文件综合生成（无文件仅按编写内容）。
                      // 候选取法与项目详情·评分标准面板同源
                      tenderCandidates={live.project.stages.find(
                        (s) => s.stageKey === 'TENDER_DOCUMENT' && (s.round ?? 1) === live.round,
                      )?.attachments ?? []}
                      hideClauseLinks
                    />
                  ) : (
                    // local（全局台）：受控于草稿快照，增删改/AI 采纳经 onScoringItemsChange 回写草稿；
                    // 未传 documentType 则不显示「AI 生成标准」入口（挂载方按四评分必填类型门控）
                    <ScoreStandardLocalEditor
                      variant="embedded"
                      value={snapshot}
                      onChange={(next) => onScoringItemsChange?.(next)}
                      aiContext={documentType ? aiContextFor(documentType) : undefined}
                    />
                  )}
                  <p className="px-1 text-[11px] leading-relaxed text-[color:var(--muted-foreground)]">
                    评审方法已固定为综合评分法；评分标准将写入采购文件第三章「六、综合评分法评审标准」表。
                  </p>
                </div>
              );
            }

            // Handle quotationType field (text/table selection)
            if (field.quotationType) {
              const typeKey = 'quotationLetterType' as TenderFieldKey;
              // 报价表优先表格（2026-11-12 用户裁定「优先默认使用表格」）——显式选择按存值；
              // 未设置一律默认表格（存量真文字草稿已在恢复时经 sanitize 归一化，此处为最后防线）
              const rawType = draft[typeKey as keyof ReadyTenderDraft] as string;
              const typeValue = rawType === 'text' ? 'text' : 'table';
              const isText = typeValue === 'text';
              const isTable = typeValue === 'table';

              // Get table data from quotationLetterTable field or parse from JSON string
              let tableData: TableData | null = null;
              if (isTable) {
                // First try to get from quotationLetterTable field
                const draftWithTable = draft as { quotationLetterTable?: TableDataType };
                if (draftWithTable.quotationLetterTable) {
                  tableData = draftWithTable.quotationLetterTable;
                } else if (quotationFallbackTable) {
                  // 旧草稿兼容（表以 JSON 存于 quotationLetter 字段）——兜底对象经
                  // 组件顶部 useMemo 稳定引用，防编辑器撤回栈误判（见那里注释）
                  tableData = quotationFallbackTable;
                }
              }
              if (isTable && !tableData) {
                tableData = quotationFallbackTable ?? createDefaultQuotationTable();
              }

              return (
                <div key={field.key} className={getFieldCardClassName(field.key, (isText && value.trim().length > 0) || isTable)}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                        {field.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <TenderFieldActions
                        fieldKey={field.key}
                        currentValue={
                          isText
                            ? value
                            : // 表格模式：按数据行内容定「生成/优化」文案（表头行不算已填）
                              tableData && tableHasDataRows(tableData)
                              ? serializeTableToText(tableData)
                              : ''
                        }
                        isFavorite={isFavorite}
                        isGenerating={isGenerating}
                        fieldTypeValue={isTable ? 'table' : 'text'}
                        onSampleOpen={() =>
                          handleSampleOpenLocal(field.key, field.label)
                        }
                        onFavoriteToggle={() => {
                          if (isText) {
                            handleFavoriteToggle(field.key, value);
                          } else if (tableData) {
                            // For table type, serialize to JSON string
                            handleFavoriteToggle(field.key, JSON.stringify(tableData));
                          }
                        }}
                        onAiGenerate={() => {
                          // 2026-11-04 用户裁定：AI 按钮按当前模式分流——
                          // 文字模式优化叙述性文字（不转表格）；表格模式优化/生成表格内容
                          if (isText) {
                            handleAiGenerate(field.key, field.label, value, QUOTATION_TEXT_AI_PROMPT);
                          } else {
                            void handleQuotationTableAiGenerate(field.label, field.aiPrompt, tableData);
                          }
                        }}
                      />
                      <span
                        className={[
                          'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                          (isText && value.trim()) || (isTable && tableData)
                            ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                            : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                        ].join(' ')}
                      >
                        {((isText && value.trim()) || (isTable && tableData)) ? '已填写' : '待填写'}
                      </span>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    {field.quotationType.options.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          onChange(typeKey, opt.value);
                          // Initialize empty table when switching to table mode
                          if (opt.value === 'table' && onTableChange) {
                            const draftWithTable = draft as { quotationLetterTable?: TableDataType };
                            if (!draftWithTable.quotationLetterTable) {
                              onTableChange(createDefaultQuotationTable());
                            }
                          }
                        }}
                        className={[
                          'tender-segment-button',
                          typeValue === opt.value ? 'tender-segment-button--active' : '',
                        ].join(' ')}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  {isText && (
                    <textarea
                      value={value}
                      onChange={(e) => onChange(field.key, e.target.value)}
                      onBlur={(e) => {
                        // 保存人工输入的样本
                        const content = e.target.value;
                        if (content.trim()) {
                          saveManualSample(field.key, content);
                        }
                      }}
                      onFocus={() => onFieldFocus?.(field.key)}
                      placeholder="请输入报价函内容"
                      className="min-h-[168px] rounded-[18px] border border-[oklch(0.6_0.04_258_/_0.25)] bg-[oklch(1_0_0_/_0.5)] px-4 py-3 text-sm text-[color:var(--foreground)] outline-none transition-all duration-200 focus:border-[rgba(107,149,240,0.34)] focus:bg-[oklch(1_0_0_/_0.7)] focus:shadow-[0_0_0_4px_rgba(113,152,242,0.08)] hover:border-[oklch(0.6_0.04_258_/_0.35)] resize-y"
                    />
                  )}
                  {isTable && tableData && (
                    <QuotationTableEditor
                      value={tableData}
                      onChange={(data) => {
                        if (onTableChange) {
                          onTableChange(data);
                        }
                      }}
                    />
                  )}
                </div>
              );
            }

            return (
              <div key={field.key} className={getFieldCardClassName(field.key, hasValue)}>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.82rem] font-semibold tracking-[-0.02em] text-[color:var(--foreground)]">
                      {field.label}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <TenderFieldActions
                      fieldKey={field.key}
                      currentValue={value}
                      isFavorite={isFavorite}
                      isGenerating={isGenerating}
                      isContactField={field.key === 'contactName'}
                      isSupervisionContactField={field.key === 'supervisionContact'}
                      isPlaceField={field.key === 'bidOpeningPlace'}
                      onSampleOpen={() =>
                        handleSampleOpenLocal(field.key, field.label)
                      }
                      onFavoriteToggle={() =>
                        handleFavoriteToggle(field.key, value)
                      }
                      onAiGenerate={() =>
                        handleAiGenerate(
                          field.key,
                          field.label,
                          value,
                          field.aiPrompt,
                        )
                      }
                      onContactOpen={() => setContactPickerOpen(true)}
                      onSupervisorOpen={() => setSupervisorPickerOpen(true)}
                      onPlaceOpen={() => setPlacePickerOpen(true)}
                      onSupplierSelect={field.key === 'supplierName' && onOpenSupplierSelect ? () => onOpenSupplierSelect() : undefined}
                    />
                    <span
                      className={[
                        'rounded-[5px] px-2.5 py-1 text-[10px] font-semibold transition-all duration-200',
                        hasValue
                          ? 'bg-[rgba(92,181,150,0.1)] text-[rgba(78,150,124,1)]'
                          : 'bg-[rgba(230,129,102,0.1)] text-[rgba(199,108,83,1)]',
                      ].join(' ')}
                    >
                      {hasValue ? '已填写' : '待补充'}
                    </span>
                  </div>
                </div>
                {field.key === 'coverDate' ? (
                  <CoverDateSelector
                    value={value}
                    onChange={(newValue) => onChange(field.key, newValue)}
                    onFocus={() => {
                      onFieldFocus?.(field.key);
                      setActiveFieldKey(field.key);
                    }}
                    onBlur={() => setActiveFieldKey((current) => (current === field.key ? null : current))}
                  />
                ) : field.multiline ? (
                  <div className="relative">
                    <textarea
                      value={formatTextareaDisplay(value)}
                      onChange={(event) => {
                        // Convert display format back to storage format (remove extra newlines)
                        const normalizedValue = event.target.value.replace(/\n+/g, '\n');
                        onChange(field.key, normalizedValue);
                        markFieldEdited(field.key);
                      }}
                      onBlur={(event) => {
                        const content = event.target.value;
                        if (content.trim()) {
                          saveManualSample(field.key, content);
                        }
                        setActiveFieldKey((current) => (current === field.key ? null : current));
                      }}
                      onFocus={() => {
                        onFieldFocus?.(field.key);
                        setActiveFieldKey(field.key);
                      }}
                      placeholder={field.placeholder}
                      className={`${commonClassName} tender-field-input--textarea`}
                    />
                    {/* Only show character count for non-composite multiline fields */}
                    {!field.composite && !field.toggle && (
                      <div className="absolute bottom-2 right-3 text-[10px] text-[color:var(--muted-foreground)]">
                        {value.length} 字
                      </div>
                    )}
                  </div>
                ) : field.key === 'supplierName' ? (
                  <SupplierNameInput
                    value={value}
                    onChange={(v) => {
                      onChange(field.key, v);
                      markFieldEdited(field.key);
                    }}
                    onFocus={() => {
                      onFieldFocus?.(field.key);
                      setActiveFieldKey(field.key);
                    }}
                    onBlur={() => {
                      if (value.trim()) {
                        saveManualSample(field.key, value);
                      }
                      setActiveFieldKey((current) => (current === field.key ? null : current));
                    }}
                    placeholder={field.placeholder}
                    className={commonClassName}
                  />
                ) : field.type === 'datetime' ? (
                  <DatetimeInput
                    value={chineseDatetimeToISO(value)}
                    onChange={(v) => handleDateChange(field.key, isoDatetimeToChinese(v))}
                    className={commonClassName}
                  />
                ) : field.key === 'bidOpeningPlace' ? (
                  /* 开标地点（2026-12-29 监控地点联动）：换成识别输入——精确命中内置监控地点出「视频监控」红标、
                     相似出「采用」、空值出候选；「选择地点」按钮与草稿 onChange/markFieldEdited、失焦存样本、
                     焦点跟踪（onFieldFocus/setActiveFieldKey）四项宿主行为原样保留 */
                  <OpeningLocationInput
                    value={value}
                    onChange={(v) => {
                      onChange(field.key, v);
                      markFieldEdited(field.key);
                    }}
                    onFocus={() => {
                      onFieldFocus?.(field.key);
                      setActiveFieldKey(field.key);
                    }}
                    onBlur={(event) => {
                      if (event.target.value.trim()) {
                        saveManualSample(field.key, event.target.value);
                      }
                      setActiveFieldKey((current) => (current === field.key ? null : current));
                    }}
                    placeholder={field.placeholder}
                    className={commonClassName}
                  />
                ) : (
                  <input
                    ref={(el) => {
                      if ((field.type === 'date' || field.type === 'month') && el) {
                        dateInputRefs.current[field.key] = el;
                      }
                    }}
                    type={(field.type ?? 'text')}
                    value={value}
                    onChange={(event) => {
                      if (field.type === 'date' || field.type === 'month') {
                        handleDateChange(field.key, event.target.value);
                      } else if (field.key === 'contactName') {
                        handleContactNameChange(event.target.value);
                        markFieldEdited(field.key);
                      } else if (field.key === 'maxPrice') {
                        handleMaxPriceChange(event.target.value);
                        markFieldEdited(field.key);
                      } else {
                        onChange(field.key, event.target.value);
                        markFieldEdited(field.key);
                      }
                    }}
                    onKeyDown={(event) => {
                      // Press Tab to fill "另行通知" for fields with that placeholder
                      if (event.key === 'Tab' && field.placeholder === '另行通知' && !value.trim()) {
                        event.preventDefault();
                        onChange(field.key, '另行通知');
                        markFieldEdited(field.key);
                      }
                    }}
                    onBlur={(event) => {
                      const content = event.target.value;
                      if (content.trim() && field.type !== 'date' && field.type !== 'month' && field.type !== 'datetime' && !['contactName', 'contactEmail', 'contactPhone', 'maxPrice'].includes(field.key)) {
                        saveManualSample(field.key, content);
                      }
                      setActiveFieldKey((current) => (current === field.key ? null : current));
                    }}
                    onFocus={() => {
                      onFieldFocus?.(field.key);
                      setActiveFieldKey(field.key);
                    }}
                    placeholder={field.placeholder}
                    className={commonClassName}
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>

      {sampleDrawerState && !onSampleOpen && (
        <TenderFieldSampleDialog
          isOpen={sampleDrawerState.isOpen}
          fieldKey={sampleDrawerState.fieldKey}
          fieldLabel={sampleDrawerState.fieldLabel}
          onSelect={handleSampleSelect}
          onClose={handleSampleClose}
        />
      )}

      {/* 联系人按钮 → 采购人选择器（2026-10-10 多人版）：从公司信息维护的采购人条目中单选，
          选即同时填 联系人/联系电话/联系邮箱；未维护时引导去公司信息管理 */}
      {contactPickerOpen && hasContactFields && (
        <PurchaserPickerDialog
          isOpen={contactPickerOpen}
          onSelect={handleContactSelect}
          onClose={() => setContactPickerOpen(false)}
        />
      )}

      {/* 条目选择（公司信息维护）：开标地点单地址；监督人=监督举报条目（整块关联四字段） */}
      {(placePickerOpen || supervisorPickerOpen) && (
        <CompanyEntryPickerDialog
          isOpen={placePickerOpen || supervisorPickerOpen}
          kind={placePickerOpen ? 'place' : 'supervision'}
          onSelectPlace={handlePlaceSelect}
          onSelectSupervision={handleSupervisionSelect}
          onClose={() => {
            setPlacePickerOpen(false);
            setSupervisorPickerOpen(false);
          }}
        />
      )}

    </>
  );
}