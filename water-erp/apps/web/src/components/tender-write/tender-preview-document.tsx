import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import type {
  CompetitiveNegotiationDraft,
  InquiryPurchaseDraft,
  ReadyTenderDocumentType,
  ReadyTenderDraft,
  SingleSourceDraft,
  InternalBiddingDraft,
  TenderSectionKey,
  TenderFieldKey,
} from '../../lib/types/tender-write';
import type { TableData, TableCell } from './quotation-table-editor';
import { createDefaultQuotationTable } from './quotation-table-editor';
import { hasMeaningfulScoringSnapshot, scoringScoredTotal, scoringSnapshotToDocxRows } from '@water-erp/shared';
import { ensureScoringSnapshotV2 } from '@/lib/tender-write/scoring-snapshot';
import { numberToChineseAmount } from '@/lib/tender-write/announcement-templates';
import { useCompanyInfo } from '@/lib/api/company-info';

/** 保证金形式多选（2026-11-24 用户裁定）：值存逗号串——拆成员集判勾选（存量单值兼容） */
const depositFormsOf = (value?: string): string[] => (value || '').split(',').map(s => s.trim()).filter(Boolean);

const CHINESE_NUMBERS = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const CHINESE_TENS = ['', '十', '二十', '三十'];

/** 平台主公司名——当前用户公司未知时的预览兜底（与导出端模板原值口径一致） */
const OWNER_COMPANY_FALLBACK = '四川水发勘测设计研究有限公司';

/**
 * 当前用户公司名 Context（2026-10-09）：模板固定「四川水发勘测设计研究有限公司」
 * 改为按登录账号公司展示。子组件统一用 <OwnerCompanyName /> 渲染，避免逐层穿透 props；
 * Provider 由主入口 TenderPreviewDocument 挂 companyName 提供。
 */
const OwnerCompanyContext = createContext(OWNER_COMPANY_FALLBACK);

function OwnerCompanyName() {
  const company = useContext(OwnerCompanyContext);
  return <>{company}</>;
}

/**
 * 公司信息联动（2026-10-10）：开标/递交/谈判地点与采购人通讯地址——本公司维护值
 * （公司信息管理页）优先，未维护沿用模板默认串；导出端 applyTenantTokens 同口径替换。
 * 自包含取数（模块级单例请求），不改各预览子组件签名。
 */
function CompanyOpeningAddress({ fallback }: { fallback: string }) {
  const ci = useCompanyInfo();
  return <>{ci?.bidOpeningAddress || fallback}</>;
}

function CompanyPurchaserAddress({ fallback }: { fallback: string }) {
  const ci = useCompanyInfo();
  return <>{ci?.purchaserAddress || fallback}</>;
}

/** 子组件内直接取当前用户公司名（监督部门兜底「{公司}纪检监察部」等拼值用） */
function useOwnerCompany() {
  return useContext(OwnerCompanyContext);
}

function numberToChinese(num: number): string {
  if (num < 10) {
    return CHINESE_NUMBERS[num];
  }
  const tens = Math.floor(num / 10);
  const ones = num % 10;
  if (ones === 0) {
    return CHINESE_TENS[tens];
  }
  return CHINESE_TENS[tens] + CHINESE_NUMBERS[ones];
}

function formatDateToChinese(dateString: string): string {
  if (!dateString || !dateString.trim()) {
    return dateString;
  }

  // Handle YYYY-MM format (cover date, month only)
  if (/^\d{4}-\d{2}$/.test(dateString)) {
    const [yearStr, monthStr] = dateString.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);

    const chineseYear = yearStr.split('').map(d => CHINESE_NUMBERS[parseInt(d, 10)]).join('');
    const chineseMonth = numberToChinese(month);

    return `${chineseYear}年${chineseMonth}月`;
  }

  let date: Date;

  if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    date = new Date(dateString);
  } else if (/^\d{4}\.\d{2}\.\d{2}$/.test(dateString)) {
    const parts = dateString.split('.');
    date = new Date(`${parts[0]}-${parts[1]}-${parts[2]}`);
  } else if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(dateString)) {
    return dateString;
  } else {
    date = new Date(dateString);
  }

  if (isNaN(date.getTime())) {
    return dateString;
  }

  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();

  const yearStr = year.toString();
  const chineseYear = yearStr.split('').map(d => CHINESE_NUMBERS[parseInt(d, 10)]).join('');
  const chineseMonth = numberToChinese(month);
  const chineseDay = numberToChinese(day);

  return `${chineseYear}年${chineseMonth}月${chineseDay}日`;
}

function normalizeSubmissionRequirements(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  return /^5[.．]\s*提交成果要求[:：]/.test(trimmed)
    ? trimmed
    : `5.提交成果要求：${trimmed}`;
}

/** 值尾去句号（2026-11-12）：引导语同行型字段模板自带收尾句号——值本身带句号时
 * 拼接出「。。」双句号，渲染前剥掉值尾句号由模板统一收尾。 */
function stripTrailingPeriod(value: string): string {
  return value.trim().replace(/。+$/, '');
}


/** 报价表模式（与后端 resolveQuotationMode 同口径）。显式选择按存值；
 * 未设置一律默认表格（2026-11-12 用户裁定「优先默认使用表格」——存量真文字草稿
 * 已在恢复时经 sanitize 归一化，此处为最后防线；无表数据时展示默认空表）。 */
function isQuotationTableMode(draft: ReadyTenderDraft): boolean {
  const t = (draft as { quotationLetterType?: string }).quotationLetterType;
  return t !== 'text';
}

function renderPreviewTable(tableData: TableData) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]" style={{ tableLayout: 'fixed' }}>
        <tbody>
          {Array.from({ length: tableData.rows }).map((_, rowIndex) => (
            <tr key={rowIndex}>
              {Array.from({ length: tableData.cols }).map((_, colIndex) => {
                const cell = tableData.cells[rowIndex]?.[colIndex];
                if (!cell || cell.hidden) return null;
                return (
                  <td
                    key={colIndex}
                    rowSpan={cell.rowSpan}
                    colSpan={cell.colSpan}
                    className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-1.5 text-sm"
                    style={{ textAlign: cell.align }}
                  >
                    {cell.content || ' '}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PreviewValue({
  value,
  placeholder,
  multiline = false,
  inline = false,
  fieldKey,
  onValueChange,
}: {
  value: string;
  placeholder: string;
  multiline?: boolean;
  /** 行内形态（2026-11-12 用户裁定）：引导语同行型字段（如「2.本项目特定资格要求：值」）
   * 用 inline——multiline 可编辑态默认 block 会把值拆到引导语下一行。 */
  inline?: boolean;
  fieldKey?: TenderFieldKey;
  onValueChange?: (fieldKey: TenderFieldKey, value: string) => void;
}) {
  const isEmpty = typeof value !== 'string' || !value.trim();
  const elementRef = useRef<HTMLSpanElement | null>(null);
  const isComposingRef = useRef(false);
  const isFocusedRef = useRef(false);
  const [frozen, setFrozen] = useState<string | null>(null);

  const formatNumberedText = (text: string): string => {
    if (!text || !text.trim()) return text;
    let result = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    result = result.replace(/(\(\d+\))/g, '\n$1');
    result = result.replace(/(\d+\.\s)/g, '\n$1');
    result = result.replace(/([①②③④⑤⑥⑦⑧⑨⑩]+)/g, '\n  $1');
    result = result.replace(/^\n/, '');
    result = result.replace(/\n+/g, '\n');
    return result.trim();
  };

  const displayValue = multiline ? formatNumberedText(value) : value;

  // Frozen children during editing, formatted value otherwise
  const childrenText = frozen !== null ? frozen : (isEmpty ? placeholder : displayValue);

  // When empty and not editing: render no children — let CSS ::before handle the placeholder
  const shouldRenderChildren = !isEmpty || frozen !== null;

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    if (isFocusedRef.current) return;
    const nextText = isEmpty ? '' : displayValue;
    if (element.textContent !== nextText) {
      element.innerHTML = '';
      if (!nextText) return;
      for (const part of nextText.split('\n')) {
        element.appendChild(document.createTextNode(part));
        element.appendChild(document.createElement('br'));
      }
      const lastChild = element.lastChild;
      if (lastChild?.nodeName === 'BR') {
        element.removeChild(lastChild);
      }
    }
  }, [isEmpty, displayValue]);

  const extractText = (el: HTMLElement): string => {
    return (el.innerText || '').replace(/\r\n/g, '\n');
  };

  if (onValueChange && fieldKey) {
    return (
      <span
        ref={elementRef}
        id={`preview-field-${fieldKey}`}
        contentEditable
        suppressContentEditableWarning
        data-empty={isEmpty}
        data-placeholder={placeholder}
        onFocus={() => {
          isFocusedRef.current = true;
          setFrozen(value);
        }}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          isComposingRef.current = false;
          onValueChange(fieldKey, extractText(e.currentTarget));
        }}
        onInput={(e) => {
          if (!isComposingRef.current) {
            onValueChange(fieldKey, extractText(e.currentTarget));
          }
        }}
        onBlur={(e) => {
          isFocusedRef.current = false;
          const rawValue = extractText(e.currentTarget);
          setFrozen(null);
          onValueChange(fieldKey, rawValue);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && multiline) {
            e.preventDefault();
            const selection = window.getSelection();
            if (!selection || selection.rangeCount === 0) return;
            const range = selection.getRangeAt(0);
            range.deleteContents();
            const br = document.createElement('br');
            range.insertNode(br);
            range.setStartAfter(br);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
          }
        }}
        className={`tender-preview-editable outline-none rounded-[4px] px-1 -mx-1 hover:bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] focus:bg-[color-mix(in_oklch,var(--accent)_14%,transparent)] transition-colors cursor-text ${multiline ? (inline ? 'whitespace-pre-wrap inline' : 'whitespace-pre-wrap block') : ''} ${isEmpty && frozen === null ? 'tender-preview-placeholder min-w-[4rem] inline-block' : 'text-[color:var(--accent-strong)]'}`}
      >
        {shouldRenderChildren ? childrenText : null}
      </span>
    );
  }

  if (isEmpty) {
    return (
      <span id={fieldKey ? `preview-field-${fieldKey}` : undefined} className="tender-preview-placeholder rounded-[10px] px-2 py-1 transition-all duration-200">
        {placeholder}
      </span>
    );
  }

  return <span id={fieldKey ? `preview-field-${fieldKey}` : undefined} className={`text-blue-600 ${multiline ? 'whitespace-pre-wrap' : ''}`}>{displayValue}</span>;
}

function PreviewSection({
  sectionKey,
  title,
  chapterLabel,
  activeSectionKey,
  children,
  onSectionClick,
}: {
  sectionKey: TenderSectionKey;
  title: string;
  chapterLabel: string;
  activeSectionKey: TenderSectionKey;
  children: React.ReactNode;
  onSectionClick?: (key: TenderSectionKey) => void;
}) {
  const isActive = sectionKey === activeSectionKey;

  return (
    <section
      id={`preview-${sectionKey}`}
      data-section-key={sectionKey}
      onClick={() => onSectionClick?.(sectionKey)}
      className={[
        'scroll-mt-6 transition-all duration-300 cursor-pointer',
        isActive
          ? 'rounded-[10px] bg-[color-mix(in_oklch,var(--accent)_8%,transparent)] px-3 py-3'
          : 'border-b border-[oklch(0.6_0.04_258_/_0.08)] px-0 pb-3 hover:bg-[oklch(1_0_0_/_0.2)]',
      ].join(' ')}
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-[9px] font-semibold uppercase tracking-[0.14em] text-[var(--muted-foreground)]">
            {chapterLabel}
          </div>
          <h3 className="mt-1.5 text-xs font-semibold tracking-[-0.01em] text-[color:var(--foreground)]">
            {title}
          </h3>
        </div>
        {isActive ? (
          <span className="rounded-[6px] bg-[color-mix(in_oklch,var(--accent)_10%,transparent)] px-2.5 py-1 text-[10px] font-semibold text-[color:var(--accent)]">
            当前编辑
          </span>
        ) : null}
      </div>
      <div className="mt-4 space-y-4 text-sm leading-8 text-[color:var(--foreground)] tender-preview-typography">
        {children}
      </div>
    </section>
  );
}

export function TenderPreviewDocument({
  documentType,
  draft,
  activeSectionKey,
  onSectionClick,
  onValueChange,
  companyName,
  projectCode,
}: {
  documentType: ReadyTenderDocumentType;
  draft: ReadyTenderDraft;
  activeSectionKey: TenderSectionKey;
  onSectionClick?: (key: TenderSectionKey) => void;
  onValueChange?: (fieldKey: TenderFieldKey, value: string) => void;
  /** 当前用户公司名（2026-10-09）：预览固定公司名按登录账号公司展示 */
  companyName?: string;
  /** 项目编号（2026-11-12）：封面项目名称下方裸编号——与导出模板封面同口径；独立页无项目不传即不显示 */
  projectCode?: string;
}) {
  const content = (() => {
    if (documentType === 'SINGLE_SOURCE') {
      return (
        <SingleSourcePreview
          draft={draft as SingleSourceDraft}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
          onValueChange={onValueChange}
          projectCode={projectCode}
        />
      );
    }

    if (documentType === 'INQUIRY_PURCHASE') {
      return (
        <InquiryPurchasePreview
          draft={draft as InquiryPurchaseDraft}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
          onValueChange={onValueChange}
          projectCode={projectCode}
        />
      );
    }

    if (documentType === 'INTERNAL_BIDDING' || documentType === 'INVITED_BIDDING' || documentType === 'PUBLIC_BIDDING') {
      return (
        <InternalBiddingPreview
          variant={documentType === 'INTERNAL_BIDDING' ? 'internal' : documentType === 'INVITED_BIDDING' ? 'invited' : 'public'}
          draft={draft as InternalBiddingDraft}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
          onValueChange={onValueChange}
          projectCode={projectCode}
        />
      );
    }

    return (
      <CompetitiveNegotiationPreview
        draft={draft as CompetitiveNegotiationDraft}
        activeSectionKey={activeSectionKey}
        onSectionClick={onSectionClick}
        onValueChange={onValueChange}
        projectCode={projectCode}
      />
    );
  })();

  return (
    <OwnerCompanyContext.Provider value={companyName?.trim() || OWNER_COMPANY_FALLBACK}>
      {content}
    </OwnerCompanyContext.Provider>
  );
}

function CompetitiveNegotiationPreview({
  draft,
  activeSectionKey,
  onSectionClick,
  onValueChange,
  projectCode,
}: {
  draft: CompetitiveNegotiationDraft;
  activeSectionKey: TenderSectionKey;
  onSectionClick?: (key: TenderSectionKey) => void;
  onValueChange?: (fieldKey: TenderFieldKey, value: string) => void;
  /** 项目编号：封面名称下方裸编号（透传自主组件） */
  projectCode?: string;
}) {
  // Helper to create PreviewValue with onValueChange
  const PV = (value: string, placeholder: string, fieldKey: TenderFieldKey, multiline = false) => (
    <PreviewValue
      value={value}
      placeholder={placeholder}
      fieldKey={fieldKey}
      multiline={multiline}
      onValueChange={onValueChange}
    />
  );

  const submissionRequirementsType = (draft as Record<string, string>).submissionRequirementsType;
  // 评分标准预览与导出 docx 评分表同口径（一体化 spec §3.4）：草稿归一为 v2 快照后经
  // scoringSnapshotToDocxRows 渲染四列——类目前缀/通过制/得分点圈号逐条；旧四列草稿读时迁移
  const scoringSnapshot = ensureScoringSnapshotV2(draft.scoringItems).snapshot;
  const scoringRows = scoringSnapshotToDocxRows(scoringSnapshot);
  const scoringTotalValue = scoringScoredTotal(scoringSnapshot);

  return (
    <div className="pb-4">
      <div className="mx-auto max-w-[72ch] space-y-5">
        {/* 封面 */}
        <PreviewSection
          sectionKey="cover"
          chapterLabel="封面"
          title="谈判采购文件"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="py-8 text-center">
            <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
              <PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} />
            </div>
            {projectCode && (
              <div className="mt-1.5 text-sm font-medium tabular-nums tracking-[0.02em] text-[color:var(--accent-strong)]">
                {projectCode}
              </div>
            )}
            <div className="mt-4 text-sm font-semibold tracking-[0.04em] text-[var(--muted-foreground)]">
              谈判采购文件
            </div>
            <div className="mt-6 text-sm text-[color:var(--foreground)]">
              采 购 人：<OwnerCompanyName />
            </div>
            <div className="mt-2 text-sm text-[color:var(--foreground)]">
              日　　期：<PreviewValue value={formatDateToChinese(draft.coverDate)} placeholder="{{封面时间}}" fieldKey="coverDate" onValueChange={onValueChange} />
            </div>
          </div>
        </PreviewSection>

        {/* 第一章 采购邀请 */}
        <PreviewSection
          sectionKey="invitation"
          chapterLabel="第一章"
          title="采购邀请"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、项目基本情况
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>1.项目名称：<PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} /></p>
              <p>2.项目概况和采购内容：<PreviewValue value={draft.projectOverview} placeholder="{{项目概况和采购内容}}" fieldKey="projectOverview" onValueChange={onValueChange} /></p>
              <p>3.项目最高限价（含税）：最高限价<PreviewValue value={draft.maxPrice} placeholder="{{最高限价}}" fieldKey="maxPrice" onValueChange={onValueChange} />元。</p>
              <p>4.合同履行期限：双方履行完合同约定的义务后，本合同终止。</p>
              {draft.submissionRequirementsType !== 'none' && (
                <PreviewValue value={normalizeSubmissionRequirements(draft.submissionRequirements)} placeholder="{{提交成果要求}}" multiline fieldKey="submissionRequirements" onValueChange={onValueChange} />
              )}
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、供应商的资格要求（须同时满足）
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>1.供应商基本资格要求：</p>
              <p className="ml-4">1.1提供有效营业执照或事业单位法人证书；</p>
              <p className="ml-4">1.2未被市场监督管理机关在"国家企业信用信息公示系统"网站（www.gsxt.gov.cn）列入严重违法失信名单；</p>
              <p className="ml-4">1.3未被最高人民法院在"信用中国"网站（www.creditchina.gov.cn）列入严重失信名单；</p>
              <p className="ml-4">1.4符合法律、行政法规规定的其他条件。</p>
              <p className="mt-2">2.本项目特定资格要求：<PreviewValue value={stripTrailingPeriod(draft.qualificationRequirements)} placeholder="{{特定资格要求}}" multiline inline fieldKey="qualificationRequirements" onValueChange={onValueChange} />。</p>
              <p className="mt-2">3.本项目不接受被邀请的供应商以联合体形式参加谈判。</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、采购文件获取
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              {/* 「时　　间」条目已删（2026-11-20 用户裁定）：不再填写文件获取时间；
                  方式为该节唯一条目，不编号（同日二次裁定） */}
              <p>方　　式：访问https://ssyc.scsfjt.com四川水发集团“蜀水云采·智慧水发”的供应商门户进行注册、查询项目并在公示期间下载采购文件。</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              四、提交及开启响应文件
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              {/* 时间行随模板改「开启时间：」（2026-12-16 最终版，填的仍是开标时间）；地点行模板仍是「地　　点：」 */}
              <p>开启时间：<PreviewValue value={draft.responseDeadline} placeholder="{{开标时间}}" fieldKey="responseDeadline" onValueChange={onValueChange} />。</p>
              <p className="mt-2">地　　点：<PreviewValue value={draft.bidOpeningPlace} placeholder="{{开标地点}}" fieldKey="bidOpeningPlace" onValueChange={onValueChange} />。</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              五、监督举报
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>监督部门：<PreviewValue value={draft.supervisionDepartment} placeholder="{{监督部门}}" fieldKey="supervisionDepartment" onValueChange={onValueChange} /></p>
              <p>地　　址：<PreviewValue value={draft.supervisionAddress} placeholder="{{监督地址}}" fieldKey="supervisionAddress" onValueChange={onValueChange} /></p>
              <p>联 系 人：<PreviewValue value={draft.supervisionContact} placeholder="{{监督人}}" fieldKey="supervisionContact" onValueChange={onValueChange} /></p>
              <p>电　　话：<PreviewValue value={draft.supervisionPhone} placeholder="{{监督电话}}" fieldKey="supervisionPhone" onValueChange={onValueChange} /></p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              六、联系人及联系电话
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>采 购 人：<OwnerCompanyName /></p>
              <p>地　　址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} /></p>
              <p>联 系 人：<PreviewValue value={draft.contactName} placeholder="{{联系人}}" fieldKey="contactName" onValueChange={onValueChange} /></p>
              <p>电　　话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} /></p>
              <p>邮　　箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} /></p>
            </div>
          </div>
        </PreviewSection>

        {/* 第二章 供应商须知 */}
        <PreviewSection
          sectionKey="supplier"
          chapterLabel="第二章"
          title="供应商须知"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-center font-semibold text-[color:var(--foreground)]">
              供应商须知前附表
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]">
                <tbody>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[15%]">
                      条款号
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[25%]">
                      条目
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm">
                      内容
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">7.2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">报价</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      最高限价：<PreviewValue value={draft.maxPrice} placeholder="{{最高限价}}" fieldKey="maxPrice" onValueChange={onValueChange} />元（含税）。超过最高限价的报价为无效报价。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">8</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">响应有效期</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      自响应文件提交截止日期起算90日历天。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">11.2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">响应文件份数</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      纸质版正本一份，副本4份，1份电子文档（U盘，电子文档为响应文件正本PDF扫描件）
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">15</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">确定成交供应商</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      经多轮报价，最低价成交，成交候选人并列的，按照以下方式确定成交供应商：再次报价，直到确定最低报价的供应商为止。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">18.3</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">合同分包</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否允许分包：
                      {!draft.contractSubcontractingType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{合同分包}}"}</span>
                      ) : draft.contractSubcontractingType === 'none' ? (
                        <span>☑不允许 ☐允许，具体要求：/；分包应征得采购人同意</span>
                      ) : (
                        <span>☐不允许 ☑允许，具体要求：<PreviewValue value={draft.contractSubcontracting} placeholder="{{合同分包}}" fieldKey="contractSubcontracting" onValueChange={onValueChange} />；分包应征得采购人同意</span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">20.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">询问</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      询问的送达形式：书面报告。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm" colSpan={2}>是否组织现场踏勘</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      <PreviewValue value={draft.siteSurvey} placeholder="{{是否组织现场踏勘}}" fieldKey="siteSurvey" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm" colSpan={2}>联系方式</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      接受询问和异议的联系方式：
                      <br />联系部门：<OwnerCompanyName />采购中心
                      <br />联 系 人：<PreviewValue value={draft.contactName} placeholder="{{联系人}}" fieldKey="contactName" onValueChange={onValueChange} />
                      <br />联系电话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} />
                      <br />通讯地址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} />
                      <br />电子邮箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} />
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              3. 采购文件构成
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>3.1 采购文件包括以下部分：</p>
              <p className="ml-4">第一章 采购邀请</p>
              <p className="ml-4">第二章 供应商须知</p>
              <p className="ml-4">第三章 评审程序和评定成交的标准</p>
              <p className="ml-4">第四章 采购需求</p>
              <p className="ml-4">第五章 响应文件格式</p>
            </div>
          </div>
        </PreviewSection>

        {/* 第三章 评审程序和评定成交的标准（2026-11-24 用户裁定：谈判评审办法固定综合评分法 + 必填评分标准） */}
        <PreviewSection
          sectionKey="evaluation"
          chapterLabel="第三章"
          title="评审程序和评定成交的标准"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-sm leading-7 text-[color:var(--foreground)]">
              <p>5.1 谈判小组将按照综合评分法评审标准，对质量和服务均能满足谈判采购文件实质性响应要求的供应商进行评审，按评审后得分由高到低的顺序推荐成交候选人；得分相同的，按最后报价由低到高的顺序排列；得分且报价相同的，由谈判小组投票确定排序。评分标准见本章节《综合评分法评审标准》，采购文件中没有规定的评审标准不得作为评审的依据。</p>
              <p className="mt-4 text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">综合评分法评审标准</p>
            </div>
            {(() => {
              if (scoringRows.length === 0) {
                return (
                  <p className="mt-3 ml-4">
                    <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)]">评分标准待填写（在左侧「评审程序和评定成交的标准」中填写）</span>
                  </p>
                );
              }
              return (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full border-collapse border border-[oklch(0.55 0.05 258/0.2)]">
                    <tbody>
                      <tr className="bg-[oklch(0.55 0.05 258/0.06)] font-semibold text-sm">
                        <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[8%]">序号</td>
                        <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[18%]">评分因素</td>
                        <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[10%]">分值</td>
                        <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">评分标准</td>
                        <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[16%]">说明</td>
                      </tr>
                      {scoringRows.map((item, i) => (
                        <tr key={i} className="text-sm">
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">{i + 1}</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">{item.factor}</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center tabular-nums">{item.score}</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 whitespace-pre-wrap">{item.criteria}</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2">{item.note}</td>
                        </tr>
                      ))}
                      <tr className="bg-[oklch(0.55 0.05 258/0.04)] text-sm font-semibold">
                        <td colSpan={2} className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">合计</td>
                        <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center tabular-nums">{scoringTotalValue ?? "—"}</td>
                        <td colSpan={2} className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2" />
                      </tr>
                    </tbody>
                  </table>
                </div>
              );
            })()}
          </div>
        </PreviewSection>

        {/* 第四章 采购需求（2026-11-24 顺带修正：原标「第三章」与采购文件构成清单第四章口径不符） */}
        <PreviewSection
          sectionKey="requirements"
          chapterLabel="第四章"
          title="采购需求"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、采购标的概述
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.projectOverview}
                placeholder="{{项目概述及采购内容}}"
                multiline
                fieldKey="projectOverview"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、商务要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.businessRequirements}
                placeholder="{{商务要求}}"
                multiline
                fieldKey="businessRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、技术要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.technicalRequirements}
                placeholder="{{技术要求}}"
                multiline
                fieldKey="technicalRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
        </PreviewSection>

        {/* 第五章 响应文件格式 */}
        <PreviewSection
          sectionKey="quotation"
          chapterLabel="第五章"
          title="响应文件格式"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              6. 报价表
            </div>
            <div className="mt-3 text-sm leading-7 text-[color:var(--foreground)]">
              {isQuotationTableMode(draft) ? (
                (() => {
                  const draftWithTable = draft as { quotationLetterTable?: TableData };
                  const tableData = draftWithTable.quotationLetterTable ?? createDefaultQuotationTable();
                  if (tableData && tableData.rows > 0) {
                    return renderPreviewTable(tableData);
                  }
                  return null;
                })()
              ) : (
                (typeof draft.quotationLetter === 'string' && draft.quotationLetter.trim()) ? (
                  <PreviewValue
                    value={draft.quotationLetter}
                    placeholder="{{报价表}}"
                    multiline
                    fieldKey="quotationLetter"
                    onValueChange={onValueChange}
                  />
                ) : (
                  <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)] transition-all duration-200">
                    {"{{报价表}}"}
                  </span>
                )
              )}
            </div>
          </div>
        </PreviewSection>
      </div>
    </div>
  );
}

function SingleSourcePreview({
  draft,
  activeSectionKey,
  onSectionClick,
  onValueChange,
  projectCode,
}: {
  draft: SingleSourceDraft;
  activeSectionKey: TenderSectionKey;
  onSectionClick?: (key: TenderSectionKey) => void;
  onValueChange?: (fieldKey: TenderFieldKey, value: string) => void;
  /** 项目编号：封面名称下方裸编号（透传自主组件） */
  projectCode?: string;
}) {
  return (
    <div className="pb-4">
      <div className="mx-auto max-w-[72ch] space-y-5">
        {/* 封面 */}
        <PreviewSection
          sectionKey="cover"
          chapterLabel="封面"
          title="直接采购文件"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="py-8 text-center">
            <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
              <PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} />
            </div>
            {projectCode && (
              <div className="mt-1.5 text-sm font-medium tabular-nums tracking-[0.02em] text-[color:var(--accent-strong)]">
                {projectCode}
              </div>
            )}
            <div className="mt-4 text-sm font-semibold tracking-[0.04em] text-[var(--muted-foreground)]">
              直接采购文件
            </div>
            <div className="mt-6 text-sm text-[color:var(--foreground)]">
              采 购 人：<OwnerCompanyName />
            </div>
            <div className="mt-2 text-sm text-[color:var(--foreground)]">
              日　　期：<PreviewValue value={formatDateToChinese(draft.coverDate)} placeholder="{{封面时间}}" fieldKey="coverDate" onValueChange={onValueChange} />
            </div>
          </div>
        </PreviewSection>

        {/* 第一部分 直接采购邀请书（2026-12-16 随模板改词 ZJ-06：原「直接采购邀请函」） */}
        <PreviewSection
          sectionKey="invitation"
          chapterLabel="第一部分"
          title="直接采购邀请书"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <p className="text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue value={draft.supplierName} placeholder="{{供应商名称}}" fieldKey="supplierName" onValueChange={onValueChange} />：
            </p>
            <p className="mt-3 indent-8 text-sm leading-7 text-[color:var(--foreground)]">
              根据单位内部采购管理制度规定，该项目符合直接采购的适用条件。现正式向贵单位发出直接采购邀请，具体事宜如下：
            </p>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、采购项目基本信息
            </div>
            {/* 采购项目基本信息表格 */}
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]">
                <tbody>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[30%]">
                      项目内容
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center font-semibold text-sm">
                      详细说明
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center text-sm">
                      项目名称
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">
                      <PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center text-sm">
                      采购内容
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">
                      详见第三部分
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center text-sm">
                      项目预算
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">
                      最高限价 <PreviewValue value={draft.projectBudget} placeholder="{{项目预算价格}}" fieldKey="projectBudget" onValueChange={onValueChange} /> 元（含税）
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center text-sm">
                      项目完成期限
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">
                      <PreviewValue value={draft.projectDuration} placeholder="{{项目完成期限}}" fieldKey="projectDuration" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  {/* 「采购文件获取时间」行已删（2026-11-20 用户裁定）：不再填写该条目 */}
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center text-sm">
                      采购文件领取地点
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">
                      <CompanyOpeningAddress fallback="四川省成都市双流区正兴街道红莲街三段383号四川省水利发展集团有限公司B座3楼" />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center text-sm">
                      采购文件售价
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">
                      人民币 <PreviewValue value={draft.documentPrice} placeholder="{{采购文件售价}}" fieldKey="documentPrice" onValueChange={onValueChange} /> 元/份
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、响应文件递交及商谈的时间及地点：
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>
                1．商谈时间：<PreviewValue value={draft.submissionAndNegotiationTime} placeholder="{{开标时间}}" fieldKey="submissionAndNegotiationTime" onValueChange={onValueChange} />。
              </p>
              <p>
                2．递交和商谈地点： <PreviewValue value={draft.bidOpeningPlace} placeholder="{{开标地点}}" fieldKey="bidOpeningPlace" onValueChange={onValueChange} />。响应文件必须在递交截止时间前送达商谈地点。逾期送达的响应文件不予接收。
              </p>
              <p>3．届时请参加报价的法定代表人或授权代表出席。</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、联系方式
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>采 购 人：<OwnerCompanyName /></p>
              <p>地　　址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} /></p>
              <p>
                联 系 人：<PreviewValue value={draft.contactName} placeholder="{{联系人}}" fieldKey="contactName" onValueChange={onValueChange} />
              </p>
              <p>
                邮　　箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} />
              </p>
              <p>
                电　　话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} />
              </p>
            </div>
          </div>
        </PreviewSection>

        {/* 第二部分 供应商须知 */}
        <PreviewSection
          sectionKey="terms"
          chapterLabel="第二部分"
          title="供应商须知"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-center font-semibold text-[color:var(--foreground)]">
              供应商须知前附表
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]">
                <tbody>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[10%]">
                      序号
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[25%]">
                      条款名称
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm">
                      说明与要求
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">项目名称</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      <PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">采购人</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm"><OwnerCompanyName /></td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">3</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">最高限价</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      最高限价：<PreviewValue value={draft.projectBudget} placeholder="{{项目预算价格}}" fieldKey="projectBudget" onValueChange={onValueChange} />元（含税）。超过最高限价的报价为无效报价。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">5</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">供应商询问</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      联系人：<PreviewValue value={draft.contactName} placeholder="{{联系人}}" fieldKey="contactName" onValueChange={onValueChange} />
                      <br />
                      联系电话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} />
                      <br />
                      地址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} />。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">6</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">商谈时间</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      <PreviewValue value={draft.submissionAndNegotiationTime} placeholder="{{开标时间}}" fieldKey="submissionAndNegotiationTime" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">7</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">商谈地点</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      <PreviewValue value={draft.bidOpeningPlace} placeholder="{{开标地点}}" fieldKey="bidOpeningPlace" onValueChange={onValueChange} />。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">8</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">响应文件份数</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      文件要求：供应商的《响应文件》须 1 份正本和 2 份副本，且需提供响应的电子文档，每套响应文件须清楚地标明"正本"或"副本"并分别胶装装订成册。如不胶装装订，其《响应文件》将被拒绝。若正本和副本不符，以正本为准。
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              响应文件构成
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>供应商编写的响应文件应包括下列内容：</p>
              <p className="mt-2">①报价函及报价函附录</p>
              <p>②营业执照</p>
              <p>③法定代表人身份证明</p>
              <p>④法定代表人授权委托书</p>
              {(draft as Record<string, string>).serviceContentType === 'yes' ? (
                <p>⑤服务内容</p>
              ) : (draft as Record<string, string>).serviceContentType === undefined || (draft as Record<string, string>).serviceContentType === '' ? (
                <p>
                  <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">
                    {"{{服务内容}}"}
                  </span>
                </p>
              ) : null}
            </div>
          </div>
        </PreviewSection>

        {/* 第三部分 采购内容及要求 */}
        <PreviewSection
          sectionKey="procurement"
          chapterLabel="第三部分"
          title="采购内容及要求"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、采购内容
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.procurementContent}
                placeholder="{{采购内容}}"
                multiline
                fieldKey="procurementContent"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、采购要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.procurementRequirements}
                placeholder="{{采购要求}}"
                multiline
                fieldKey="procurementRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
        </PreviewSection>

        {/* 第五部分 响应文件格式 */}
        <PreviewSection
          sectionKey="response"
          chapterLabel="第五部分"
          title="响应文件格式"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、报价函及报价函附录
            </div>
            <div className="mt-3 text-sm leading-7 text-[color:var(--foreground)]">
              {isQuotationTableMode(draft) ? (
                (() => {
                  const draftWithTable = draft as { quotationLetterTable?: TableData };
                  const tableData = draftWithTable.quotationLetterTable ?? createDefaultQuotationTable();
                  if (tableData && tableData.rows > 0) {
                    return renderPreviewTable(tableData);
                  }
                  return null;
                })()
              ) : (
                (typeof draft.quotationLetter === 'string' && draft.quotationLetter.trim()) ? (
                  <PreviewValue
                    value={draft.quotationLetter}
                    placeholder="{{报价表}}"
                    multiline
                    fieldKey="quotationLetter"
                    onValueChange={onValueChange}
                  />
                ) : (
                  <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)] transition-all duration-200">
                    {"{{报价表}}"}
                  </span>
                )
              )}
            </div>
          </div>
        </PreviewSection>
      </div>
    </div>
  );
}

function InquiryPurchasePreview({
  draft,
  activeSectionKey,
  onSectionClick,
  onValueChange,
  projectCode,
}: {
  draft: InquiryPurchaseDraft;
  activeSectionKey: TenderSectionKey;
  onSectionClick?: (key: TenderSectionKey) => void;
  onValueChange?: (fieldKey: TenderFieldKey, value: string) => void;
  /** 项目编号：封面名称下方裸编号（透传自主组件） */
  projectCode?: string;
}) {
  // 询比 v2（2026-10-29 模板）：与竞价预览同构的五章制；术语恒为询比口径。
  // 2026-12-16 随模板改词同步（文书落地-采购文件.md XB-23／XB-22／XB-02）：第四节「提交及开启响应文件」、
  // 时间行「开启时间」（模板最终版；地点行模板仍是「地　　点：」）、16.1「确定成交供应商」与「评审小组」。
  const T = { docTitle: '询比采购文件', party: '供应商', file: '响应文件', chapter: '采购邀请', buyer: '采购人', section4: '四、提交及开启响应文件', openTime: '开启时间' };
  // 评分标准预览与导出 docx 评分表同口径（一体化 spec §3.4）：草稿归一为 v2 快照后渲染四列
  const scoringSnapshot = ensureScoringSnapshotV2(draft.scoringItems).snapshot;
  const validScoringRows = scoringSnapshotToDocxRows(scoringSnapshot);
  const scoringTotalValue = scoringScoredTotal(scoringSnapshot);

  return (
    <div className="pb-4">
      <div className="mx-auto max-w-[72ch] space-y-5">
        {/* 封面 */}
        <PreviewSection
          sectionKey="cover"
          chapterLabel="封面"
          title={T.docTitle}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="py-8 text-center">
            <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
              <PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} />
            </div>
            {projectCode && (
              <div className="mt-1.5 text-sm font-medium tabular-nums tracking-[0.02em] text-[color:var(--accent-strong)]">
                {projectCode}
              </div>
            )}
            <div className="mt-4 text-sm font-semibold tracking-[0.04em] text-[var(--muted-foreground)]">
              {T.docTitle}
            </div>
            <div className="mt-6 text-sm text-[color:var(--foreground)]">
              {T.buyer}：<OwnerCompanyName />
            </div>
            <div className="mt-2 text-sm text-[color:var(--foreground)]">
              日　　期：<PreviewValue value={formatDateToChinese(draft.coverDate)} placeholder="{{封面时间}}" fieldKey="coverDate" onValueChange={onValueChange} />
            </div>
          </div>
        </PreviewSection>

        {/* 第一章 采购邀请 */}
        <PreviewSection
          sectionKey="invitation"
          chapterLabel="第一章"
          title={T.chapter}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、项目基本情况
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>1.项目名称：<PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} /></p>
              <p>2.项目概况和采购内容：<PreviewValue value={draft.projectOverview} placeholder="{{项目概况和采购内容}}" fieldKey="projectOverview" onValueChange={onValueChange} /></p>
              <p>3.项目最高限价（含税）：最高限价<PreviewValue value={draft.maxPrice} placeholder="{{最高限价}}" fieldKey="maxPrice" onValueChange={onValueChange} />元。</p>
              <p>4.合同履行期限：双方履行完合同约定的义务后，本合同终止。</p>
              {draft.submissionRequirementsType !== 'none' && (
                <PreviewValue value={normalizeSubmissionRequirements(draft.submissionRequirements)} placeholder="{{提交成果要求}}" multiline fieldKey="submissionRequirements" onValueChange={onValueChange} />
              )}
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、{T.party}的资格要求（须同时满足）
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>1.{T.party}基本资格要求：</p>
              <p className="ml-4">1.1 提供有效营业执照或事业单位法人证书；</p>
              <p className="ml-4">1.2 未被市场监督管理机关在"国家企业信用信息公示系统"网站（www.gsxt.gov.cn）列入严重违法失信名单；</p>
              <p className="ml-4">1.3 未被最高人民法院在"信用中国"网站（www.creditchina.gov.cn）列入严重失信名单；</p>
              <p className="ml-4">1.4 符合法律、行政法规规定的其他条件。</p>
              <p className="mt-2">2.本项目特定资格要求：<PreviewValue value={stripTrailingPeriod(draft.qualificationRequirements)} placeholder="{{特定资格要求}}" multiline inline fieldKey="qualificationRequirements" onValueChange={onValueChange} />。</p>
              <p className="mt-2">3.本项目{!draft.consortiumFormType ? '☐' : (draft.consortiumFormType === 'accept' ? '☑' : '☐')}接受/{!draft.consortiumFormType ? '☐' : (draft.consortiumFormType === 'reject' ? '☑' : '☐')}不接受被邀请的{T.party}以联合体形式参加响应。
              {!draft.consortiumFormType ? (
                <span><br />联合体还应满足下列要求：<span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{联合体形式}}"}</span>。</span>
              ) : draft.consortiumFormType === 'accept' ? (
                <span><br />联合体还应满足下列要求：<PreviewValue value={draft.consortiumForm} placeholder="{{联合体形式要求}}" fieldKey="consortiumForm" onValueChange={onValueChange} />。</span>
              ) : (
                <span><br />联合体还应满足下列要求：/。</span>
              )}
            </p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、{T.file}获取
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              {/* 「时　　间」条目已删（2026-11-20 用户裁定）：不再填写文件获取时间，其余条目重排号 */}
              <p>1.地　　点：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} /></p>
              <p>2.方　　式：访问https://ssyc.scsfjt.com四川水发集团“蜀水云采·智慧水发”的供应商门户进行注册、查询项目并在公示期间下载采购文件。</p>
              <p>3.售　　价：<PreviewValue value={draft.documentPrice} placeholder="{{采购文件售价}}" fieldKey="documentPrice" onValueChange={onValueChange} />元/份</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              {T.section4}
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>{T.openTime}：<PreviewValue value={draft.responseSubmissionTime} placeholder="{{开标时间}}" fieldKey="responseSubmissionTime" onValueChange={onValueChange} />。</p>
              <p className="mt-2">地　　点：<PreviewValue value={draft.bidOpeningPlace} placeholder="{{开标地点}}" fieldKey="bidOpeningPlace" onValueChange={onValueChange} />。</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              五、发布公告的媒介
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <OwnerCompanyName />官网(https://www.scswhi.com.cn/)。
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              六、监督举报
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>监督部门：<PreviewValue value={draft.supervisionDepartment} placeholder="{{监督部门}}" fieldKey="supervisionDepartment" onValueChange={onValueChange} /></p>
              <p>地　　址：<PreviewValue value={draft.supervisionAddress} placeholder="{{监督地址}}" fieldKey="supervisionAddress" onValueChange={onValueChange} /></p>
              <p>联 系 人：<PreviewValue value={draft.supervisionContact} placeholder="{{监督人}}" fieldKey="supervisionContact" onValueChange={onValueChange} /></p>
              <p>电　　话：<PreviewValue value={draft.supervisionPhone} placeholder="{{监督电话}}" fieldKey="supervisionPhone" onValueChange={onValueChange} /></p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              七、联系人及联系电话
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>{T.buyer}：<OwnerCompanyName /></p>
              <p>地　　址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} /></p>
              <p>联 系 人：<PreviewValue value={draft.contactName} placeholder="{{联系人}}" fieldKey="contactName" onValueChange={onValueChange} /></p>
              <p>电　　话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} /></p>
              <p>邮　　箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} /></p>
            </div>
          </div>
        </PreviewSection>

        {/* 第二章 供应商须知 */}
        <PreviewSection
          sectionKey="supplier"
          chapterLabel="第二章"
          title={`${T.party}须知`}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-center font-semibold text-[color:var(--foreground)]">
              {T.party}须知前附表
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]">
                <tbody>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[15%]">
                      条款号
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[25%]">
                      条目
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm">
                      内容
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">7.2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">报价</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      最高限价：<PreviewValue value={draft.maxPrice} placeholder="{{最高限价}}" fieldKey="maxPrice" onValueChange={onValueChange} />元（含税）。超过最高限价的报价为无效报价。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">8.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.file}保证金</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否收取{T.file}保证金：
                      {!draft.responseDepositType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{{T.file}保证金}}"}</span>
                      ) : draft.responseDepositType === 'none' ? (
                        <span>☑不收取</span>
                      ) : (
                        <span>
                          ☐不收取
                          <br />☑收取，具体要求：
                          <br />（1）{T.file}保证金的金额：<PreviewValue value={draft.responseDepositAmount} placeholder="{{{T.file}保证金金额}}" fieldKey="responseDepositAmount" onValueChange={onValueChange} />元（小写），<PreviewValue value={numberToChineseAmount(draft.responseDepositAmount)} placeholder="{{{T.file}保证金金额大写}}" />元（大写）。
                          <br />（2）{T.file}保证金的形式：
                          <br />{depositFormsOf(draft.responseDepositForm).includes('cash') ? '☑' : '☐'}现金（电汇、银行转账、汇票、支票）
                          <br />采用现金形式的，收取{T.file}保证金的账号名称、开户银行及账号：
                          {!draft.responseDepositForm || depositFormsOf(draft.responseDepositForm).includes('cash') ? (
                            <PreviewValue value={draft.responseDepositBankInfo} placeholder="{{账号信息}}" fieldKey="responseDepositBankInfo" onValueChange={onValueChange} />
                          ) : (
                            <PreviewValue value="/" placeholder="{{账号信息}}" />
                          )}。
                          <br />{depositFormsOf(draft.responseDepositForm).includes('bank_guarantee') ? '☑' : '☐'}银行保函
                          <br />{depositFormsOf(draft.responseDepositForm).includes('guarantee_institution') ? '☑' : '☐'}担保机构保函
                          <br />{depositFormsOf(draft.responseDepositForm).includes('insurance') ? '☑' : '☐'}保险公司保证保险
                          <br />{depositFormsOf(draft.responseDepositForm).includes('other') ? '☑' : '☐'}其他：
                          {!draft.responseDepositForm || depositFormsOf(draft.responseDepositForm).includes('other') ? (
                            <PreviewValue value={draft.responseDepositOtherForm} placeholder="{{其他形式}}" fieldKey="responseDepositOtherForm" onValueChange={onValueChange} />
                          ) : (
                            <PreviewValue value="/" placeholder="{{其他形式}}" />
                          )}
                          <br />（3）其他要求：
                          <PreviewValue value={draft.responseDepositOtherRequirement || '/'} placeholder="{{其他要求}}" fieldKey="responseDepositOtherRequirement" onValueChange={onValueChange} />
                          <br />（4）{T.file}保证金不予退还其他情形：
                          {!draft.responseDepositNonRefundType ? (
                            <>☐无 ☐有，具体情形：<span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{不予退还情形}}"}</span>。</>
                          ) : draft.responseDepositNonRefundType === 'none' ? (
                            <>☑无 ☐有，具体情形：<PreviewValue value="/" placeholder="{{不予退还情形}}" />。</>
                          ) : (
                            <>☐无 ☑有，具体情形：<PreviewValue value={draft.responseDepositNonRefundContent} placeholder="{{不予退还情形}}" fieldKey="responseDepositNonRefundContent" onValueChange={onValueChange} />。</>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">9</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.file}有效期</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      自{T.file}提交截止日期起算90日历天。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">12.2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.file}份数</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      纸质版正本一份，副本<PreviewValue value={draft.copyCount} placeholder="{{副本份数}}" fieldKey="copyCount" onValueChange={onValueChange} />份，1份电子文档（U盘，电子文档为{T.file}正本PDF扫描件）
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">16.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">确定成交供应商</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      按评审得分由高到低顺序确定；得分相同的，按报价由低到高顺序确定；得分且报价相同的，由评审小组推荐成交候选人。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">19.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">履约保证金</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否收取履约保证金：
                      {!draft.performanceDepositType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{履约保证金}}"}</span>
                      ) : draft.performanceDepositType === 'none' ? (
                        <span>☑不收取</span>
                      ) : (
                        <span>
                          ☐不收取
                          <br />☑收取，具体要求：
                          <br />（1）履约保证金的金额：<PreviewValue value={draft.performanceDepositAmount} placeholder="{{履约保证金金额}}" fieldKey="performanceDepositAmount" onValueChange={onValueChange} />
                          <br />（2）履约保证金的形式：
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('cash') ? '☑' : '☐'}现金（电汇、银行转账、汇票、支票）
                          {/* 履约保证金开户银行／账号（2026-12-16 占位符化）：形式含现金才显示 */}
                          {(!draft.performanceDepositForm || depositFormsOf(draft.performanceDepositForm).includes('cash')) && (
                            <>
                              <br />采用现金形式的，收取履约保证金的账号：
                              <br />开户银行 <PreviewValue value={draft.performanceDepositBankName} placeholder="{{履约保证金开户银行}}" fieldKey="performanceDepositBankName" onValueChange={onValueChange} />
                              <br />账号 <PreviewValue value={draft.performanceDepositAccountNo} placeholder="{{履约保证金账号}}" fieldKey="performanceDepositAccountNo" onValueChange={onValueChange} />
                            </>
                          )}
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('bank_guarantee') ? '☑' : '☐'}银行保函
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('guarantee_institution') ? '☑' : '☐'}担保机构保函
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('insurance') ? '☑' : '☐'}保险公司保证保险
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('other') ? '☑' : '☐'}其他：
                          {!draft.performanceDepositForm || depositFormsOf(draft.performanceDepositForm).includes('other') ? (
                            <PreviewValue value={draft.performanceDepositOtherForm} placeholder="{{其他形式}}" fieldKey="performanceDepositOtherForm" onValueChange={onValueChange} />
                          ) : (
                            <PreviewValue value="/" placeholder="{{其他形式}}" />
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">19.5</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">合同分包</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否允许分包：
                      {!draft.contractSubcontractingType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{合同分包}}"}</span>
                      ) : draft.contractSubcontractingType === 'none' ? (
                        <span>☑不允许 ☐允许，具体要求：/；分包应征得{T.buyer}同意</span>
                      ) : (
                        <span>☐不允许 ☑允许，具体要求：<PreviewValue value={draft.contractSubcontracting} placeholder="{{合同分包}}" fieldKey="contractSubcontracting" onValueChange={onValueChange} />；分包应征得{T.buyer}同意</span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">20.1.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">询问</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      询问的送达形式：邮箱方式。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm" colSpan={2}>是否组织现场踏勘</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      <PreviewValue value={draft.siteSurvey} placeholder="{{是否组织现场踏勘}}" fieldKey="siteSurvey" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm" colSpan={2}>联系方式</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      接受询问和异议的联系方式：
                      <br />联系部门：<OwnerCompanyName />采购中心
                      <br />联系电话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} />
                      <br />通讯地址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} />
                      <br />电子邮箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} />
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </PreviewSection>

        {/* 第三章 评审程序和评定成交的标准 */}
        <PreviewSection
          sectionKey="evaluation"
          chapterLabel="第三章"
          title="评审程序和评定成交的标准"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-sm leading-7 text-[color:var(--foreground)]">
              <p>8.1本项目采用的评审办法为：</p>
              <p className="ml-4 mt-2">☑综合评分法，见《综合评分法评审标准》，采购文件中没有规定的评审标准不得作为评审的依据。</p>
              <p className="mt-4 text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">六、综合评分法评审标准</p>
            </div>
            {hasMeaningfulScoringSnapshot(scoringSnapshot) ? (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]">
                  <tbody>
                    <tr className="bg-[oklch(0.55_0.05_258_/_0.06)] font-semibold text-sm">
                      <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center w-[8%]">序号</td>
                      <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center w-[18%]">评分因素</td>
                      <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center w-[10%]">分值</td>
                      <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center">评分标准</td>
                      <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center w-[16%]">说明</td>
                    </tr>
                    {validScoringRows.map((item, i) => (
                      <tr key={i} className="text-sm">
                        <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center">{i + 1}</td>
                        <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center">{item.factor}</td>
                        <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center tabular-nums">{item.score}</td>
                        <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 whitespace-pre-wrap">{item.criteria}</td>
                        <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2">{item.note}</td>
                      </tr>
                    ))}
                    <tr className="bg-[oklch(0.55_0.05_258_/_0.04)] text-sm font-semibold">
                      <td colSpan={2} className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center">合计</td>
                      <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2 text-center tabular-nums">{scoringTotalValue ?? "—"}</td>
                      <td colSpan={2} className="border border-[oklch(0.55_0.05_258_/_0.2)] px-2 py-2" />
                    </tr>
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mt-3 ml-4">
                <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)]">评分标准待填写（在左侧「评审程序和评定成交的标准」中填写）</span>
              </p>
            )}
          </div>
        </PreviewSection>

        {/* 第四章 采购需求 */}
        <PreviewSection
          sectionKey="requirements"
          chapterLabel="第四章"
          title="采购需求"
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、采购项目概述
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.projectOverview}
                placeholder="{{项目概况和采购内容}}"
                multiline
                fieldKey="projectOverview"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、商务要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.businessRequirements}
                placeholder="{{商务要求}}"
                multiline
                fieldKey="businessRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、技术要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.technicalRequirements}
                placeholder="{{技术要求}}"
                multiline
                fieldKey="technicalRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
        </PreviewSection>

        {/* 第五章 响应文件格式 */}
        <PreviewSection
          sectionKey="quotation"
          chapterLabel="第五章"
          title={`${T.file}格式`}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              7. 报价表
            </div>
            <div className="mt-3 text-sm leading-7 text-[color:var(--foreground)]">
              {isQuotationTableMode(draft) ? (
                (() => {
                  const draftWithTable = draft as { quotationLetterTable?: TableData };
                  const tableData = draftWithTable.quotationLetterTable ?? createDefaultQuotationTable();
                  if (tableData && tableData.rows > 0) {
                    return renderPreviewTable(tableData);
                  }
                  return null;
                })()
              ) : (
                (typeof draft.quotationLetter === 'string' && draft.quotationLetter.trim()) ? (
                  <PreviewValue
                    value={draft.quotationLetter}
                    placeholder="{{报价表}}"
                    multiline
                    fieldKey="quotationLetter"
                    onValueChange={onValueChange}
                  />
                ) : (
                  <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)] transition-all duration-200">
                    {"{{报价表}}"}
                  </span>
                )
              )}
            </div>
          </div>
        </PreviewSection>
      </div>
    </div>
  );
}

function InternalBiddingPreview({
  draft,
  activeSectionKey,
  onSectionClick,
  onValueChange,
  projectCode,
  variant = 'internal',
}: {
  draft: InternalBiddingDraft;
  activeSectionKey: TenderSectionKey;
  onSectionClick?: (key: TenderSectionKey) => void;
  onValueChange?: (fieldKey: TenderFieldKey, value: string) => void;
  /** 术语口径：竞价采购（默认）/ 邀请招标 / 公开招标（2026-11-20） */
  variant?: 'internal' | 'invited' | 'public';
  /** 项目编号：封面名称下方裸编号（透传自主组件） */
  projectCode?: string;
}) {
  // 术语映射：竞价采购 / 邀请招标 / 公开招标（法定口吻——与 docx 模板同步）。
  // 2026-12-16 随六份采购文件模板改词同步（文书落地-采购文件.md 与最终版 0dfad316d）：邀请招标
  // 第一章名改「投标邀请书」（YQ-35）、第五节改「五、邀请方式」；招标两份限价用「最高投标限价」
  // （YQ-37／GK-32）；竞价第三章是「评审」口径（JJ-05）；时间行按方式取词——竞价「开启时间」、
  // 招标两份「开标时间」（地点行模板三份都仍是「地　　点：」，不切换）。
  // 2026-12-16 终审：一、2 项目概况行按方式取词——招标两份模板 #58 是「项目概况和招标内容」，
  // 竞价模板是「项目概况和采购内容」（占位符 {{项目概况和采购内容}} 名不动）。
  // 2026-12-16 裁定：招标两份前附表 20.1.1 的「询问」（政采词）改「疑问」，竞价（采购系词）不动。
  const T = variant === 'invited'
    ? { docTitle: '邀请招标文件', party: '投标人', file: '投标文件', chapter: '投标邀请书', buyer: '招标人', priceLabel: '最高投标限价', chapter3: '评标程序和评标标准', mediaTitle: '五、邀请方式', openTime: '开标时间', section4: '四、投标文件提交、开标', overviewLabel: '招标内容', inquiry: '疑问' }
    : variant === 'public'
      ? { docTitle: '招标文件', party: '投标人', file: '投标文件', chapter: '招标公告', buyer: '招标人', priceLabel: '最高投标限价', chapter3: '评标程序和评标标准', mediaTitle: '五、发布公告的媒介', openTime: '开标时间', section4: '四、投标文件提交、开标', overviewLabel: '招标内容', inquiry: '疑问' }
      : { docTitle: '竞价采购文件', party: '供应商', file: '响应文件', chapter: '采购邀请', buyer: '采购人', priceLabel: '最高限价', chapter3: '评审程序和评定成交的标准', mediaTitle: '五、发布公告的媒介', openTime: '开启时间', section4: '四、提交及开启响应文件', overviewLabel: '采购内容', inquiry: '询问' };
  // 评分标准预览与导出 docx 评分表同口径（一体化 spec §3.4）：草稿归一为 v2 快照后渲染四列；
  // 竞价（internal）不评分、评分表不渲染，快照恒空无碍
  const scoringSnapshot = ensureScoringSnapshotV2(draft.scoringItems).snapshot;
  const scoringRows = scoringSnapshotToDocxRows(scoringSnapshot);
  const scoringTotalValue = scoringScoredTotal(scoringSnapshot);

  return (
    <div className="pb-4">
      <div className="mx-auto max-w-[72ch] space-y-5">
        {/* 封面 */}
        <PreviewSection
          sectionKey="cover"
          chapterLabel="封面"
          title={T.docTitle}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="py-8 text-center">
            <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
              <PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} />
            </div>
            {projectCode && (
              <div className="mt-1.5 text-sm font-medium tabular-nums tracking-[0.02em] text-[color:var(--accent-strong)]">
                {projectCode}
              </div>
            )}
            <div className="mt-4 text-sm font-semibold tracking-[0.04em] text-[var(--muted-foreground)]">
              {T.docTitle}
            </div>
            <div className="mt-6 text-sm text-[color:var(--foreground)]">
              {T.buyer}：<OwnerCompanyName />
            </div>
            <div className="mt-2 text-sm text-[color:var(--foreground)]">
              日　　期：<PreviewValue value={formatDateToChinese(draft.coverDate)} placeholder="{{封面时间}}" fieldKey="coverDate" onValueChange={onValueChange} />
            </div>
          </div>
        </PreviewSection>

        {/* 第一章 邀请/采购邀请 */}
        <PreviewSection
          sectionKey="invitation"
          chapterLabel="第一章"
          title={T.chapter}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、项目基本情况
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>1.项目名称：<PreviewValue value={draft.projectName} placeholder="{{项目名称}}" fieldKey="projectName" onValueChange={onValueChange} /></p>
              <p>2.项目概况和{T.overviewLabel}：<PreviewValue value={draft.projectOverview} placeholder="{{项目概况和采购内容}}" fieldKey="projectOverview" onValueChange={onValueChange} /></p>
              <p>3.项目最高限价（含税）：{T.priceLabel}<PreviewValue value={draft.maxPrice} placeholder="{{最高限价}}" fieldKey="maxPrice" onValueChange={onValueChange} />元。</p>
              <p>4.合同履行期限：双方履行完合同约定的义务后，本合同终止。</p>
              {draft.submissionRequirementsType !== 'none' && (
                <PreviewValue value={normalizeSubmissionRequirements(draft.submissionRequirements)} placeholder="{{提交成果要求}}" multiline fieldKey="submissionRequirements" onValueChange={onValueChange} />
              )}
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、{T.party}的资格要求（须同时满足）
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>1.{T.party}基本资格要求：</p>
              <p className="ml-4">1.1 提供有效营业执照或事业单位法人证书；</p>
              <p className="ml-4">1.2 未被市场监督管理机关在"国家企业信用信息公示系统"网站（www.gsxt.gov.cn）列入严重违法失信名单；</p>
              <p className="ml-4">1.3 未被最高人民法院在"信用中国"网站（www.creditchina.gov.cn）列入严重失信名单；</p>
              <p className="ml-4">1.4 符合法律、行政法规规定的其他条件。</p>
              <p className="mt-2">2.本项目特定资格要求：<PreviewValue value={stripTrailingPeriod(draft.qualificationRequirements)} placeholder="{{特定资格要求}}" multiline inline fieldKey="qualificationRequirements" onValueChange={onValueChange} />。</p>
              <p className="mt-2">3.本项目{!draft.consortiumFormType ? '☐' : (draft.consortiumFormType === 'accept' ? '☑' : '☐')}接受/{!draft.consortiumFormType ? '☐' : (draft.consortiumFormType === 'reject' ? '☑' : '☐')}不接受{variant === 'public' ? `${T.party}以联合体形式参加投标` : `被邀请的${T.party}以联合体形式参加响应`}。
              {!draft.consortiumFormType ? (
                <span><br />联合体还应满足下列要求：<span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{联合体形式}}"}</span>。</span>
              ) : draft.consortiumFormType === 'accept' ? (
                <span><br />联合体还应满足下列要求：<PreviewValue value={draft.consortiumForm} placeholder="{{联合体形式要求}}" fieldKey="consortiumForm" onValueChange={onValueChange} />。</span>
              ) : (
                <span><br />联合体还应满足下列要求：/。</span>
              )}
            </p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、{T.file}获取
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              {/* 「时　　间」条目已删（2026-11-20 用户裁定）：不再填写文件获取时间，其余条目重排号 */}
              <p>1.地　　点：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} /></p>
              <p>2.方　　式：访问https://ssyc.scsfjt.com四川水发集团“蜀水云采·智慧水发”的供应商门户进行注册、查询项目并{variant === 'public' ? '在招标公告公示期间下载招标文件' : variant === 'invited' ? '在招标文件获取期间下载招标文件' : '在公示期间下载采购文件'}。</p>
              <p>3.售　　价：<PreviewValue value={draft.documentPrice} placeholder="{{采购文件售价}}" fieldKey="documentPrice" onValueChange={onValueChange} />元/份</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              {T.section4}
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>{T.openTime}：<PreviewValue value={draft.responseSubmissionTime} placeholder="{{开标时间}}" fieldKey="responseSubmissionTime" onValueChange={onValueChange} />。</p>
              <p className="mt-2">地　　点：<PreviewValue value={draft.bidOpeningPlace} placeholder="{{开标地点}}" fieldKey="bidOpeningPlace" onValueChange={onValueChange} />。</p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              {T.mediaTitle}
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              {variant === 'invited'
                ? <>本项目采用邀请招标方式，由<OwnerCompanyName />以投标邀请书方式定向邀请特定投标人参加投标，不对外公开发布招标公告。</>
                : <><OwnerCompanyName />官网(https://www.scswhi.com.cn/)。</>}
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              六、监督举报
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>监督部门：<PreviewValue value={draft.supervisionDepartment} placeholder="{{监督部门}}" fieldKey="supervisionDepartment" onValueChange={onValueChange} /></p>
              <p>地　　址：<PreviewValue value={draft.supervisionAddress} placeholder="{{监督地址}}" fieldKey="supervisionAddress" onValueChange={onValueChange} /></p>
              <p>联 系 人：<PreviewValue value={draft.supervisionContact} placeholder="{{监督人}}" fieldKey="supervisionContact" onValueChange={onValueChange} /></p>
              <p>电　　话：<PreviewValue value={draft.supervisionPhone} placeholder="{{监督电话}}" fieldKey="supervisionPhone" onValueChange={onValueChange} /></p>
            </div>
          </div>
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              七、联系人及联系电话
            </div>
            <div className="mt-3 space-y-2 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <p>{T.buyer}：<OwnerCompanyName /></p>
              <p>地　　址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} /></p>
              <p>联 系 人：<PreviewValue value={draft.contactName} placeholder="{{联系人}}" fieldKey="contactName" onValueChange={onValueChange} /></p>
              <p>电　　话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} /></p>
              <p>邮　　箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} /></p>
            </div>
          </div>
        </PreviewSection>

        {/* 第二章 供应商须知 */}
        <PreviewSection
          sectionKey="supplier"
          chapterLabel="第二章"
          title={`${T.party}须知`}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-center font-semibold text-[color:var(--foreground)]">
              {T.party}须知前附表
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse border border-[oklch(0.55_0.05_258_/_0.2)]">
                <tbody>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[15%]">
                      条款号
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm w-[25%]">
                      条目
                    </td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] bg-[oklch(0.55_0.05_258_/_0.06)] px-3 py-2 text-center font-semibold text-sm">
                      内容
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">7.2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">报价</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      {T.priceLabel}：<PreviewValue value={draft.maxPrice} placeholder="{{最高限价}}" fieldKey="maxPrice" onValueChange={onValueChange} />元（含税）。超过{T.priceLabel}的报价为无效报价。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">8.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.file}保证金</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否收取{T.file}保证金：
                      {!draft.responseDepositType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{{T.file}保证金}}"}</span>
                      ) : draft.responseDepositType === 'none' ? (
                        <span>☑不收取</span>
                      ) : (
                        <span>
                          ☐不收取
                          <br />☑收取，具体要求：
                          <br />（1）{T.file}保证金的金额：<PreviewValue value={draft.responseDepositAmount} placeholder="{{{T.file}保证金金额}}" fieldKey="responseDepositAmount" onValueChange={onValueChange} />元（小写），<PreviewValue value={draft.responseDepositAmount} placeholder="{{{T.file}保证金金额大写}}" />元（大写）。
                          <br />（2）{T.file}保证金的形式：
                          <br />{depositFormsOf(draft.responseDepositForm).includes('cash') ? '☑' : '☐'}现金（电汇、银行转账、汇票、支票）
                          <br />采用现金形式的，收取{T.file}保证金的账号名称、开户银行及账号：
                          {/* 2026-10-29 裁定：非现金形式渲染不可编辑「/」（与导出 deposit6 同口径）；形式未选保持占位符 */}
                          {!draft.responseDepositForm || depositFormsOf(draft.responseDepositForm).includes('cash') ? (
                            <PreviewValue value={draft.responseDepositBankInfo} placeholder="{{账号信息}}" fieldKey="responseDepositBankInfo" onValueChange={onValueChange} />
                          ) : (
                            <PreviewValue value="/" placeholder="{{账号信息}}" />
                          )}。
                          <br />{depositFormsOf(draft.responseDepositForm).includes('bank_guarantee') ? '☑' : '☐'}银行保函
                          <br />{depositFormsOf(draft.responseDepositForm).includes('guarantee_institution') ? '☑' : '☐'}担保机构保函
                          <br />{depositFormsOf(draft.responseDepositForm).includes('insurance') ? '☑' : '☐'}保险公司保证保险
                          <br />{depositFormsOf(draft.responseDepositForm).includes('other') ? '☑' : '☐'}其他：
                          {/* 2026-10-29 裁定：非「其他」形式渲染不可编辑「/」（与导出 deposit11 同口径） */}
                          {!draft.responseDepositForm || depositFormsOf(draft.responseDepositForm).includes('other') ? (
                            <PreviewValue value={draft.responseDepositOtherForm} placeholder="{{其他形式}}" fieldKey="responseDepositOtherForm" onValueChange={onValueChange} />
                          ) : (
                            <PreviewValue value="/" placeholder="{{其他形式}}" />
                          )}
                          <br />（3）其他要求：
                          {/* 2026-10-29 裁定：纯输入框默认 "/"；空值兜底「/」（与导出 deposit12 同口径），保持可编辑 */}
                          <PreviewValue value={draft.responseDepositOtherRequirement || '/'} placeholder="{{其他要求}}" fieldKey="responseDepositOtherRequirement" onValueChange={onValueChange} />
                          <br />（4）{T.file}保证金不予退还其他情形：
                          {/* 2026-10-29 排查补齐：导出模板 8.7.5 有此行（deposit13/14/15），预览此前整行缺失；
                              选「无」→ 不可编辑「/」（与导出 deposit15 同口径）；未选保持占位符 */}
                          {!draft.responseDepositNonRefundType ? (
                            <>☐无 ☐有，具体情形：<span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{不予退还情形}}"}</span>。</>
                          ) : draft.responseDepositNonRefundType === 'none' ? (
                            <>☑无 ☐有，具体情形：<PreviewValue value="/" placeholder="{{不予退还情形}}" />。</>
                          ) : (
                            <>☐无 ☑有，具体情形：<PreviewValue value={draft.responseDepositNonRefundContent} placeholder="{{不予退还情形}}" fieldKey="responseDepositNonRefundContent" onValueChange={onValueChange} />。</>
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">9</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.file}有效期</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      自{T.file}提交截止日期起算90日历天。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">12.2</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.file}份数</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      纸质版正本一份，副本<PreviewValue value={draft.copyCount} placeholder="{{副本份数}}" fieldKey="copyCount" onValueChange={onValueChange} />份，1份电子文档（U盘，电子文档为{T.file}正本PDF扫描件）
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">16.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{variant === 'internal' ? '确定成交供应商' : '确定中标人'}</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      {variant === 'internal'
                        ? '最低价成交；如果两家供应商报价相同且为最低价，则业绩数量丰富者成交；若业绩数量亦相同的，则由价格和业绩相同的供应商启动二次报价，但其第二次报价不得高于第一次报价。'
                        : '最低价中标，如果两家投标人报价相同，且为最低价，则业绩数量多者中标，若业绩数量亦相同的，则由价格和业绩相同投标人启动二次报价。'}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">19.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">履约保证金</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否收取履约保证金：
                      {!draft.performanceDepositType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{履约保证金}}"}</span>
                      ) : draft.performanceDepositType === 'none' ? (
                        <span>☑不收取</span>
                      ) : (
                        <span>
                          ☐不收取
                          <br />☑收取，具体要求：
                          <br />（1）履约保证金的金额：<PreviewValue value={draft.performanceDepositAmount} placeholder="{{履约保证金金额}}" fieldKey="performanceDepositAmount" onValueChange={onValueChange} />
                          <br />（2）履约保证金的形式：
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('cash') ? '☑' : '☐'}现金（电汇、银行转账、汇票、支票）
                          {/* 履约保证金开户银行／账号（2026-12-16 占位符化）：形式含现金才显示 */}
                          {(!draft.performanceDepositForm || depositFormsOf(draft.performanceDepositForm).includes('cash')) && (
                            <>
                              <br />采用现金形式的，收取履约保证金的账号：
                              <br />开户银行 <PreviewValue value={draft.performanceDepositBankName} placeholder="{{履约保证金开户银行}}" fieldKey="performanceDepositBankName" onValueChange={onValueChange} />
                              <br />账号 <PreviewValue value={draft.performanceDepositAccountNo} placeholder="{{履约保证金账号}}" fieldKey="performanceDepositAccountNo" onValueChange={onValueChange} />
                            </>
                          )}
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('bank_guarantee') ? '☑' : '☐'}银行保函
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('guarantee_institution') ? '☑' : '☐'}担保机构保函
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('insurance') ? '☑' : '☐'}保险公司保证保险
                          <br />{depositFormsOf(draft.performanceDepositForm).includes('other') ? '☑' : '☐'}其他：
                          {/* 2026-10-29 裁定：履约同口径——非「其他」形式渲染不可编辑「/」（与导出 perf9 同口径） */}
                          {!draft.performanceDepositForm || depositFormsOf(draft.performanceDepositForm).includes('other') ? (
                            <PreviewValue value={draft.performanceDepositOtherForm} placeholder="{{其他形式}}" fieldKey="performanceDepositOtherForm" onValueChange={onValueChange} />
                          ) : (
                            <PreviewValue value="/" placeholder="{{其他形式}}" />
                          )}
                        </span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">19.5</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">合同分包</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      本项目是否允许分包：
                      {!draft.contractSubcontractingType ? (
                        <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{合同分包}}"}</span>
                      ) : draft.contractSubcontractingType === 'none' ? (
                        <span>☑不允许 ☐允许，具体要求：/；分包应征得{T.buyer}同意</span>
                      ) : (
                        <span>☐不允许 ☑允许，具体要求：<PreviewValue value={draft.contractSubcontracting} placeholder="{{合同分包}}" fieldKey="contractSubcontracting" onValueChange={onValueChange} />；分包应征得{T.buyer}同意</span>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">20.1.1</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm">{T.inquiry}</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      {T.inquiry}的送达形式：邮箱方式。
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm" colSpan={2}>是否组织现场踏勘</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      <PreviewValue value={draft.siteSurvey} placeholder="{{是否组织现场踏勘}}" fieldKey="siteSurvey" onValueChange={onValueChange} />
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-center text-sm" colSpan={2}>联系方式</td>
                    <td className="border border-[oklch(0.55_0.05_258_/_0.2)] px-3 py-2 text-sm">
                      接受{T.inquiry}和异议的联系方式：
                      <br />联系部门：<OwnerCompanyName />采购中心
                      <br />联系电话：<PreviewValue value={draft.contactPhone} placeholder="{{联系电话}}" fieldKey="contactPhone" onValueChange={onValueChange} />
                      <br />通讯地址：<PreviewValue value={draft.contactAddress} placeholder="{{联系人地址}}" fieldKey="contactAddress" onValueChange={onValueChange} />
                      <br />电子邮箱：<PreviewValue value={draft.contactEmail} placeholder="{{联系邮箱}}" fieldKey="contactEmail" onValueChange={onValueChange} />
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </PreviewSection>

        {/* 第三章 评标程序和评标标准（招标）／评审程序和评定成交的标准（竞价） */}
        <PreviewSection
          sectionKey="evaluation"
          chapterLabel="第三章"
          title={T.chapter3}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-sm leading-7 text-[color:var(--foreground)]">
              <p>{variant === 'internal' ? '8.1本项目采用的评审办法为：' : '8.1 本项目采用的评标办法为：'}</p>
              {variant === 'internal' ? (
                !draft.evaluationMethod ? (
                  <p className="ml-4 mt-2">
                    <span className="rounded-[6px] bg-[rgba(234,188,110,0.12)] px-1 text-[rgba(178,124,42,1)]">{"{{评标方法}}"}</span>
                  </p>
                ) : (
                  <>
                    <p className="ml-4 mt-2">
                      {draft.evaluationMethod === '综合评分法' ? '☑' : '☐'}综合评分法
                    </p>
                    <p className="ml-4 mt-1">
                      {draft.evaluationMethod === '最低评标价法' ? '☑' : '☐'}经评审的最低价法
                    </p>
                  </>
                )
              ) : (
                // 邀请/公开招标（2026-11-24 用户裁定）：评标方法固定综合评分法 + 必填评分标准
                <>
                  <p className="ml-4 mt-2">☑综合评分法</p>
                  <p className="ml-4 mt-1">☐最低评标价法</p>
                  <p className="mt-4 text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">六、综合评分法评标标准</p>
                </>
              )}
            </div>
            {variant !== 'internal' && (
              (() => {
                if (scoringRows.length === 0) {
                  return (
                    <p className="mt-3 ml-4">
                      <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)]">评分标准待填写（在左侧「{T.chapter3}」中填写）</span>
                    </p>
                  );
                }
                return (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full border-collapse border border-[oklch(0.55_0.05 258/0.2)]">
                      <tbody>
                        <tr className="bg-[oklch(0.55 0.05 258/0.06)] font-semibold text-sm">
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[8%]">序号</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[18%]">评分因素</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[10%]">分值</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">评分标准</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center w-[16%]">说明</td>
                        </tr>
                        {scoringRows.map((item, i) => (
                          <tr key={i} className="text-sm">
                            <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">{i + 1}</td>
                            <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">{item.factor}</td>
                            <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center tabular-nums">{item.score}</td>
                            <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 whitespace-pre-wrap">{item.criteria}</td>
                            <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2">{item.note}</td>
                          </tr>
                        ))}
                        <tr className="bg-[oklch(0.55 0.05 258/0.04)] text-sm font-semibold">
                          <td colSpan={2} className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center">合计</td>
                          <td className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2 text-center tabular-nums">{scoringTotalValue ?? "—"}</td>
                          <td colSpan={2} className="border border-[oklch(0.55 0.05 258/0.2)] px-2 py-2" />
                        </tr>
                      </tbody>
                    </table>
                  </div>
                );
              })()
            )}
          </div>
        </PreviewSection>

        {/* 第四章 采购需求 */}
        <PreviewSection
          sectionKey="requirements"
          chapterLabel="第四章"
          title={variant === 'internal' ? '采购需求' : '招标需求'}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              一、采购项目概述
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.projectOverview}
                placeholder="{{项目概述及采购内容}}"
                multiline
                fieldKey="projectOverview"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              二、商务要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.businessRequirements}
                placeholder="{{商务要求}}"
                multiline
                fieldKey="businessRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
          <div className="mt-4 pt-3">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              三、技术要求
            </div>
            <div className="mt-3 pl-1 text-sm leading-7 text-[color:var(--foreground)]">
              <PreviewValue
                value={draft.technicalRequirements}
                placeholder="{{技术要求}}"
                multiline
                fieldKey="technicalRequirements"
                onValueChange={onValueChange}
              />
            </div>
          </div>
        </PreviewSection>

        {/* 第五章 响应文件格式 */}
        <PreviewSection
          sectionKey="quotation"
          chapterLabel="第五章"
          title={`${T.file}格式`}
          activeSectionKey={activeSectionKey}
          onSectionClick={onSectionClick}
        >
          <div className="tender-preview-subsection">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[color:var(--muted-foreground)]">
              6. 报价表
            </div>
            <div className="mt-3 text-sm leading-7 text-[color:var(--foreground)]">
              {isQuotationTableMode(draft) ? (
                (() => {
                  const draftWithTable = draft as { quotationLetterTable?: TableData };
                  const tableData = draftWithTable.quotationLetterTable ?? createDefaultQuotationTable();
                  if (tableData && tableData.rows > 0) {
                    return renderPreviewTable(tableData);
                  }
                  return null;
                })()
              ) : (
                (typeof draft.quotationLetter === 'string' && draft.quotationLetter.trim()) ? (
                  <PreviewValue
                    value={draft.quotationLetter}
                    placeholder="{{报价表}}"
                    multiline
                    fieldKey="quotationLetter"
                    onValueChange={onValueChange}
                  />
                ) : (
                  <span className="rounded-[10px] bg-[rgba(234,188,110,0.12)] px-2 py-1 text-[rgba(178,124,42,1)] transition-all duration-200">
                    {"{{报价表}}"}
                  </span>
                )
              )}
            </div>
          </div>
        </PreviewSection>
      </div>
    </div>
  );
}
