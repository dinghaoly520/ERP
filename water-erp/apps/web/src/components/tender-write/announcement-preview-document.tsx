import { Fragment, useLayoutEffect, useRef, useState } from "react";
import type {
  AnnouncementCategory,
  InvitedBiddingAnnouncementDraft,
  SingleSourceAnnouncementDraft,
  FailedBidAnnouncementDraft,
  WinningBidAnnouncementDraft,
  ChangeAddendumAnnouncementDraft,
  AnnouncementDraft,
  AnnouncementFieldKey,
} from "../../lib/types/announcement";
import type { TenderDocumentType } from "../../lib/types/tender-write";
import { isTextAmount, numberToChineseAmount } from "../../lib/tender-write/announcement-templates";
import { useCompanyInfo } from "@/lib/api/company-info";

/**
 * 公司信息联动（2026-10-10）：开标地点与监督块的公司维护值（公司信息管理页维护）
 * 优先于模板默认串展示——公告表单未填/未预填时预览即体现本公司口径，
 * 导出端 applyTenantTokens 同口径替换。
 */
function useCompanyDefaults() {
  const ci = useCompanyInfo();
  return {
    openingAddress: ci?.bidOpeningAddress ?? null,
    supervisionAddress: ci?.supervisionAddress ?? null,
    supervisionContact: ci?.supervisionContact ?? null,
    supervisionPhone: ci?.supervisionPhone ?? null,
    supervisionDept: ci?.supervisionDept ?? null,
  };
}

/** 平台主公司名——当前用户公司未知时的预览兜底（与导出端模板原值口径一致） */
const OWNER_COMPANY_FALLBACK = "四川水发勘测设计研究有限公司";

const CHINESE_NUMBERS = ["〇", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const CHINESE_TENS = ["", "十", "二十", "三十"];

function numberToChinese(num: number): string {
  if (num < 10) return CHINESE_NUMBERS[num];
  const tens = Math.floor(num / 10);
  const ones = num % 10;
  if (ones === 0) return CHINESE_TENS[tens];
  return CHINESE_TENS[tens] + CHINESE_NUMBERS[ones];
}

function formatDateToChinese(dateString: string): string {
  if (!dateString?.trim()) return dateString;

  if (/^\d{4}-\d{2}$/.test(dateString)) {
    const [yearStr, monthStr] = dateString.split("-");
    const month = parseInt(monthStr, 10);
    return `${yearStr}年${month}月`;
  }

  // Handle datetime-local format: "2026-05-05T10:30" → "2026年5月5日10:30"
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateString)) {
    const [datePart, timePart] = dateString.split("T");
    const [yearStr, monthStr, dayStr] = datePart.split("-");
    const month = parseInt(monthStr, 10);
    const day = parseInt(dayStr, 10);
    return `${yearStr}年${month}月${day}日${timePart}`;
  }

  let date: Date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    date = new Date(dateString);
  } else if (/^\d{4}\.\d{2}\.\d{2}$/.test(dateString)) {
    const parts = dateString.split(".");
    date = new Date(`${parts[0]}-${parts[1]}-${parts[2]}`);
  } else if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(dateString)) {
    return dateString;
  } else {
    date = new Date(dateString);
  }

  if (isNaN(date.getTime())) return dateString;

  const yearStr = date.getFullYear().toString();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return `${yearStr}年${month}月${day}日`;
}

/** 公示期限天数标签（起止区间推算）：「N日」；起止任一缺失/不可解析返回 ''（预览落占位符）。
 *  与导出端 formatPublicityPeriodRange 同口径（2026-12-04 用户裁定：格式「X 至 Y（N日）」，不再硬编码） */
function publicityDaysLabel(start?: string, end?: string): string {
  const s = start ? new Date(start).getTime() : NaN;
  const e = end ? new Date(end).getTime() : NaN;
  if (!isFinite(s) || !isFinite(e)) return "";
  return `${Math.max(1, Math.round((e - s) / 86400000))}日`;
}

function formatMultilineText(text: string): string {
  if (!text || !text.trim()) return text;
  let result = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  result = result.replace(/(\(\d+\))/g, '\n$1');
  result = result.replace(/(\d+\.\s)/g, '\n$1');
  result = result.replace(/([①②③④⑤⑥⑦⑧⑨⑩]+)/g, '\n  $1');
  result = result.replace(/^\n/, '');
  result = result.replace(/\n+/g, '\n');
  return result.trim();
}

function PreviewValue({
  value,
  placeholder,
  multiline = false,
  fieldKey,
  onValueChange,
}: {
  value: string;
  placeholder: string;
  multiline?: boolean;
  fieldKey?: AnnouncementFieldKey;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  const isEmpty = typeof value !== "string" || !value.trim();
  const elementRef = useRef<HTMLSpanElement | null>(null);
  const isComposingRef = useRef(false);
  const isFocusedRef = useRef(false);
  /** 本元素最近上送的值（onInput/compositionEnd/onBlur）——用于区分「自己输入的回声」
   *  与「外部变更」（字段表单/条目选择器/自动填充改 draft）：回声不动 DOM 保光标/IME，
   *  外部变更强制同步（2026-11-23 修复：聚焦冻结态曾对外部更新免疫——预览正文停留旧值，
   *  而字段表单已是新值，两侧分叉） */
  const lastEmittedRef = useRef<string | null>(null);
  const [frozen, setFrozen] = useState<string | null>(null);

  const displayValue = multiline ? formatMultilineText(value) : value;
  const childrenText = frozen !== null ? frozen : (isEmpty ? placeholder : displayValue);

  // When empty and not editing: render no children — let CSS ::before handle the placeholder
  const shouldRenderChildren = !isEmpty || frozen !== null;

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    // 自己输入的回声（聚焦中且 prop 值即最近上送值）——不动 DOM，保光标/输入法组合
    if (isFocusedRef.current && value === lastEmittedRef.current) return;
    if (isFocusedRef.current) {
      // 聚焦中但值来自外部（表单/选择器/自动填充）：冻结值跟随新值，React 子文本同步
      setFrozen(value);
    } else if (frozen !== null && frozen !== value) {
      // 冻结残留（blur 丢失等）：解除，令子文本回到 prop 值
      setFrozen(null);
    }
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
  }, [isEmpty, displayValue, value, frozen]);

  const extractText = (el: HTMLElement): string => {
    return (el.innerText || '').replace(/\r\n/g, '\n');
  };

  if (onValueChange && fieldKey) {
    return (
      <span
        ref={elementRef}
        id={`announcement-preview-field-${fieldKey}`}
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
          const text = extractText(e.currentTarget);
          lastEmittedRef.current = text;
          onValueChange(fieldKey, text);
        }}
        onInput={(e) => {
          if (!isComposingRef.current) {
            const text = extractText(e.currentTarget);
            lastEmittedRef.current = text;
            onValueChange(fieldKey, text);
          }
        }}
        onBlur={(e) => {
          isFocusedRef.current = false;
          const rawValue = extractText(e.currentTarget);
          lastEmittedRef.current = rawValue;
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
        className={`tender-preview-editable outline-none rounded-[4px] px-1 -mx-1 hover:bg-[rgba(96,139,239,0.08)] focus:bg-[rgba(96,139,239,0.12)] transition-colors cursor-text ${multiline ? 'whitespace-pre-wrap block' : ''} ${isEmpty && frozen === null ? 'tender-preview-placeholder min-w-[4rem] inline-block' : 'text-blue-600'}`}
      >
        {shouldRenderChildren ? childrenText : null}
      </span>
    );
  }

  if (isEmpty) {
    return (
      <span
        id={fieldKey ? `announcement-preview-field-${fieldKey}` : undefined}
        className="tender-preview-placeholder rounded-[10px] px-2 py-1 transition-all duration-200"
      >
        {placeholder}
      </span>
    );
  }

  return (
    <span
      id={fieldKey ? `announcement-preview-field-${fieldKey}` : undefined}
      className={`text-blue-600 ${multiline ? "whitespace-pre-wrap" : ""}`}
    >
      {displayValue}
    </span>
  );
}

// ─── 邀请招标/竞价采购公告预览 ───

function InvitedOrInternalBiddingAnnouncementPreview({
  draft,
  tenderType,
  companyName,
  onValueChange,
}: {
  draft: InvitedBiddingAnnouncementDraft;
  tenderType: TenderDocumentType;
  companyName?: string;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  const PV = (value: string, placeholder: string, fieldKey: AnnouncementFieldKey, multiline = false) => (
    <PreviewValue value={value} placeholder={placeholder} fieldKey={fieldKey} multiline={multiline} onValueChange={onValueChange} />
  );

  // 当前用户公司（2026-10-09）：模板固定公司名改为按登录账号公司展示；未知时按平台主公司兜底
  const company = companyName?.trim() || OWNER_COMPANY_FALLBACK;
  const cd = useCompanyDefaults();

  // 文案对齐导出模板（2026-11-12 起；2026-12-16 随十份公告模板改词同步）：谈判、询比、竞价三份
  // 采购公告模板的标题分别是「谈判采购公告」「询比采购公告」「竞价采购公告」，引导句一律
  // 「现公告如下」，谈判写「采用谈判采购方式」（2026-12-14 文书裁定，见 文书落地-公告与通知书.md）；
  // 公开招标（2026-11-20 用户裁定）：法定口吻——招标公告/招标人/进行招标
  const isPublic = tenderType === "PUBLIC_BIDDING";
  const isLegalTender = isPublic || tenderType === "INVITED_BIDDING";
  const docLabel =
    tenderType === "INQUIRY_PURCHASE"
      ? "询比采购公告"
      : tenderType === "INVITED_BIDDING"
        ? "邀请招标公告"
        : isPublic
          ? "招标公告"
          : tenderType === "COMPETITIVE_NEGOTIATION"
            ? "谈判采购公告"
            : "竞价采购公告";

  return (
    <div className="mx-auto max-w-[72ch] space-y-5">
      {/* 标题 */}
      <div className="text-center">
        <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
          {PV(draft.projectName, "{{项目名称}}", "projectName")}
        </div>
        <div className="mt-2 text-lg font-semibold tracking-[0.06em] text-[rgba(80,102,146,0.92)]">
          {docLabel}
        </div>
      </div>

      <div className="text-[0.92rem] leading-8 text-[color:var(--foreground)]">
        <p className="indent-8">
          {/* 导语句式与各 docx 模板对齐（2026-11-23；2026-12-14 文书口径）：询比/竞价=拟采用…欢迎具备承担能力的
              供应商参加，现公告如下；谈判=采用谈判采购方式…现公告如下；公开=招标口吻 */}
          {(() => {
            // 询比（INQUIRY）与竞价（else 分支）为公告制充实句式；邀请/谈判/公开维持各自句式
            const enriched = !isPublic && tenderType !== "INVITED_BIDDING" && tenderType !== "COMPETITIVE_NEGOTIATION";
            const method = tenderType === "INQUIRY_PURCHASE"
              ? "询比采购"
              : tenderType === "INVITED_BIDDING"
                ? "邀请招标"
                : isPublic
                  ? "公开招标"
                  : tenderType === "COMPETITIVE_NEGOTIATION"
                    ? "谈判采购"
                    : "竞价采购";
            return (
              <>
                {company}{enriched ? "拟" : ""}采用{method}方式对
                {PV(draft.projectName, "{{项目名称}}", "projectName")}
                {isPublic ? "进行招标，现公告如下：" : enriched ? "进行采购，欢迎具备承担能力的供应商参加，现公告如下：" : "进行采购，现公告如下："}
              </>
            );
          })()}
        </p>
      </div>

      {/* 一、项目信息 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          一、项目信息
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>{isPublic ? "招 标 人" : "采 购 人"}：{company}</p>
          <p>
            项目名称：{PV(draft.projectName, "{{项目名称}}", "projectName")}
          </p>
        </div>
      </div>

      {/* 二、采购的货物或者服务的要求（公开招标：招标内容及要求） */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          {isPublic ? "二、招标内容及要求" : "二、采购的货物或者服务的要求"}
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>
            {isPublic ? "1、招标内容包括：" : "1、采购内容包括："}{PV(draft.projectOverview, "{{项目概况和采购内容}}", "projectOverview", true)}
          </p>
          {/* 金额文字模式（2026-12-02 用户裁定；2026-12-14 招标文书口径「最高投标限价」）：小写填文字（如「详见采购文件」）时整句直显，
              不再套「人民币大写整（¥小写）（含税价）」句式——与导出端整段替换同口径 */}
          {isTextAmount(draft.maxPriceNumeric) ? (
            <p>
              2、{isLegalTender ? "最高投标限价" : "最高限价"}：{PV(draft.maxPriceNumeric, isLegalTender ? "{{最高投标限价（小写）}}" : "{{最高限价（小写）}}", "maxPriceNumeric")}。
            </p>
          ) : (
            <p>
              2、{isLegalTender ? "最高投标限价" : "最高限价"}：人民币
              {PV(draft.maxPriceChinese, isLegalTender ? "{{最高投标限价（大写）}}" : "{{最高限价（大写）}}", "maxPriceChinese")}整（¥
              {PV(draft.maxPriceNumeric, isLegalTender ? "{{最高投标限价（小写）}}" : "{{最高限价（小写）}}", "maxPriceNumeric")}）（含税价）。
            </p>
          )}
          {isPublic && (
            <p>
              3、资格审查方式：{PV((draft as Record<string, string>).qualificationReviewMethod, "{{资格审查方式}}", "qualificationReviewMethod")}
            </p>
          )}
          {(draft as Record<string, string>).scheduleRequirementsType === "have" && (
            <p>
              {isPublic ? "4" : "3"}、工期及进度要求：{PV(draft.scheduleRequirements, "{{工期及进度要求}}", "scheduleRequirements", true)}
            </p>
          )}
        </div>
      </div>

      {/* 三、供应商资格条件及采购文件获取（公开招标：三、资格条件 + 四、招标文件获取） */}
      {isPublic ? (
        <>
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
              三、资格条件
            </div>
            <div className="mt-2 text-[0.92rem] leading-8">
              {PV((draft as Record<string, string>).qualificationConditions, "{{资格条件}}", "qualificationConditions", true)}
            </div>
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
              四、招标文件获取
            </div>
            <div className="mt-2 text-[0.92rem] leading-8">
              {PV((draft as Record<string, string>).documentAcquisition, "{{招标文件获取}}", "documentAcquisition", true)}
            </div>
          </div>
        </>
      ) : (
        <div>
          <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
            三、供应商资格条件及采购文件获取
          </div>
          <div className="mt-2 text-[0.92rem] leading-8">
            {PV(draft.registrationMethod, "{{供应商资格条件及采购文件获取}}", "registrationMethod", true)}
          </div>
        </div>
      )}

      {/* 公示期（公开招标顺延为五） */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          {isPublic ? "五、公示期" : "四、公示期"}
        </div>
        <div className="mt-2 text-[0.92rem] leading-8">
          本公告有效期从
          {PV(formatDateToChinese(draft.announcementStart), "{{公示期（起）}}", "announcementStart")}至
          {PV(formatDateToChinese(draft.announcementEnd), "{{公示期（止）}}", "announcementEnd")}。
        </div>
      </div>

      {/* 开标/开启时间及地点（公开招标顺延为六；非招标与中标、流标公告同口径写「开启时间」——填的是开标时间，
          不写「提交响应文件截止时间」，免与平台「截止＝开标前 10 分钟」字面差 10 分钟） */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          {isPublic ? "六、开标时间及地点" : isLegalTender ? "五、开标时间及地点" : "五、开启时间及地点"}
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>
            {isLegalTender ? "开标时间" : "开启时间"}：{PV(formatDateToChinese(draft.bidOpeningTime), isLegalTender ? "{{开标时间}}" : "{{开启时间}}", "bidOpeningTime")}。
          </p>
          <p>{isLegalTender ? "开标地点" : "开启地点"}：{PV(draft.openingLocation, isLegalTender ? "{{开标地点}}" : "{{开启地点}}", "openingLocation")}</p>
        </div>
      </div>

      {/* 联系方式（公开招标顺延为七） */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          {isPublic ? "七、联系方式" : "六、联系方式"}
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>{isPublic ? "招标人" : "采购人"}：{company}</p>
          <p>联系人：{PV(draft.contactName, "{{联系人}}", "contactName")}</p>
          <p>联系电话：{PV(draft.contactPhone, "{{联系电话}}", "contactPhone")}</p>
          <p>电子邮箱：{PV(draft.contactEmail, "{{联系邮箱}}", "contactEmail")}</p>
        </div>
      </div>

      {/* 监督举报（公开招标顺延为八） */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          {isPublic ? "八、监督举报" : "七、监督举报"}
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>监督部门：{PV(draft.supervisionDepartment || cd?.supervisionDept || '', "{{监督部门}}", "supervisionDepartment")}</p>
          <p>地址：{PV(draft.supervisionAddress || cd?.supervisionAddress || '', "{{监督地址}}", "supervisionAddress")}</p>
          <p>联系人：{PV(draft.supervisionContact || cd?.supervisionContact || '', "{{监督人}}", "supervisionContact")}</p>
          <p>监督电话：{PV(draft.supervisionPhone || cd?.supervisionPhone || '', "{{监督电话}}", "supervisionPhone")}</p>
        </div>
      </div>

      {/* 落款 */}
      <div className="flex flex-col items-end pt-4 text-[0.92rem] leading-8">
        <div>{company}</div>
        <div>{PV(formatDateToChinese(draft.signatureDate), "{{落款日期}}", "signatureDate")}</div>
      </div>
    </div>
  );
}

// ─── 直接采购公告预览 ───

function SingleSourceAnnouncementPreview({
  draft,
  companyName,
  onValueChange,
}: {
  draft: SingleSourceAnnouncementDraft;
  companyName?: string;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  const PV = (value: string, placeholder: string, fieldKey: AnnouncementFieldKey, multiline = false) => (
    <PreviewValue value={value} placeholder={placeholder} fieldKey={fieldKey} multiline={multiline} onValueChange={onValueChange} />
  );

  const company = companyName?.trim() || OWNER_COMPANY_FALLBACK;
  const cd = useCompanyDefaults();

  return (
    <div className="mx-auto max-w-[72ch] space-y-5">
      {/* 标题 */}
      <div className="text-center">
        <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
          {PV(draft.projectName, "{{项目名称}}", "projectName")}直接采购公告
        </div>
      </div>

      {/* 一、项目信息 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          一、项目信息
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>采购人： {company}</p>
          <p>项目名称：{PV(draft.projectName, "{{项目名称}}", "projectName")}</p>
        </div>
      </div>

      {/* 二、项目概况 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          二、项目概况
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>{PV(draft.projectOverview, "{{项目概况和采购内容}}", "projectOverview", true)}</p>
          {/* 金额文字模式（2026-12-02）：同采购公告——文字直显，不套大写句式 */}
          {isTextAmount(draft.maxPriceNumeric) ? (
            <p>
              拟采购货物预算金额：{PV(draft.maxPriceNumeric, "{{预算金额（小写）}}", "maxPriceNumeric")}。
            </p>
          ) : (
            <p>
              拟采购货物预算金额：人民币
              {PV(draft.maxPriceChinese, "{{预算金额（大写）}}", "maxPriceChinese")}整（¥
              {PV(draft.maxPriceNumeric, "{{预算金额（小写）}}", "maxPriceNumeric")}）（含税价）。
            </p>
          )}
        </div>
      </div>

      {/* 三、论证意见 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          三、论证意见
        </div>
        <div className="mt-2 text-[0.92rem] leading-8">
          {PV(draft.argumentOpinion, "{{论证意见}}", "argumentOpinion", true)}
        </div>
      </div>

      {/* 四、拟定供应商信息 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          四、拟定供应商信息
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>拟定供应商名称：{PV(draft.supplierName, "{{供应商名称}}", "supplierName")}</p>
          <p>拟定供应商地址：{PV(draft.supplierAddress, "{{供应商地址}}", "supplierAddress")}</p>
        </div>
      </div>

      {/* 五、公示期限 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          五、公示期限
        </div>
        <div className="mt-2 text-[0.92rem] leading-8">
          {PV(formatDateToChinese(draft.announcementStart), "{{公示期限（起）}}", "announcementStart")}至
          {PV(formatDateToChinese(draft.announcementEnd), "{{公示期限（止）}}", "announcementEnd")}（
          {PV(draft.announcementDays, "{{天数}}", "announcementDays")}个工作日）任何供应商、单位或个人对采用单一来源采购方式公示有异议的，请于公示期间以书面形式向采购人反映。
        </div>
      </div>

      {/* 六、采购时间及地点 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          六、采购时间及地点
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>
            采购时间：{PV(formatDateToChinese(draft.procurementTime), "{{采购时间}}", "procurementTime")}
          </p>
          <p>采购地点：{PV(draft.openingLocation, "{{采购地点}}", "openingLocation")}</p>
        </div>
      </div>

      {/* 七、监督举报 */}
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.14em] text-[rgba(95,126,188,0.7)]">
          七、监督举报
        </div>
        <div className="mt-2 space-y-1 text-[0.92rem] leading-8">
          <p>{PV(draft.supervisionDepartment || cd?.supervisionDept || '', "{{监督部门}}", "supervisionDepartment")}</p>
          <p>地址：{PV(draft.supervisionAddress || cd?.supervisionAddress || '', "{{监督地址}}", "supervisionAddress")}</p>
          <p>联系人：{PV(draft.supervisionContact || cd?.supervisionContact || '', "{{监督人}}", "supervisionContact")}</p>
          <p>监督电话：{PV(draft.supervisionPhone || cd?.supervisionPhone || '', "{{监督电话}}", "supervisionPhone")}</p>
        </div>
      </div>

      {/* 落款 */}
      <div className="flex flex-col items-end pt-4 text-[0.92rem] leading-8">
        <div>{company}</div>
        <div>{PV(formatDateToChinese(draft.signatureDate), "{{落款日期}}", "signatureDate")}</div>
      </div>
    </div>
  );
}

// ─── 流标公告预览 ───

function FailedBidAnnouncementPreview({
  draft,
  tenderType,
  companyName,
  onValueChange,
}: {
  draft: FailedBidAnnouncementDraft;
  tenderType?: TenderDocumentType;
  companyName?: string;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  const PV = (value: string, placeholder: string, fieldKey: AnnouncementFieldKey, multiline = false) => (
    <PreviewValue value={value} placeholder={placeholder} fieldKey={fieldKey} multiline={multiline} onValueChange={onValueChange} />
  );

  const company = companyName?.trim() || OWNER_COMPANY_FALLBACK;
  const cd = useCompanyDefaults();
  const isNonTender = !!tenderType && tenderType !== "PUBLIC_BIDDING" && tenderType !== "INVITED_BIDDING";
  // 直接采购与谈判采购区隔（2026-12-16，术语基线第 8 节）：出「商谈时间／商谈地点」，不出「开启」
  const isSingleSource = tenderType === "SINGLE_SOURCE";
  const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";
  const openPlaceLabel = isSingleSource ? "商谈地点" : isNonTender ? "开启地点" : "开标地点";

  return (
    <div className="mx-auto max-w-[72ch] space-y-5">
      {/* 标题 */}
      <div className="text-center">
        <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
          {PV(draft.projectName, "{{项目名称}}", "projectName")}流标公告
        </div>
      </div>

      <div className="space-y-4 text-[0.92rem] leading-8">
        {/* 一 */}
        <p>
          一、项目名称：{PV(draft.projectName, "{{项目名称}}", "projectName")}
        </p>

        {/* 二 */}
        <div>
          <p>二、项目简要说明：</p>
          <p>{PV(draft.projectBriefDescription, "{{项目简要说明}}", "projectBriefDescription", true)}</p>
        </div>

        {/* 三 */}
        <div>
          <p>
            三、{openTimeLabel}：{PV(formatDateToChinese(draft.bidOpeningTime), openTimeLabel === "开标时间" ? "{{开标时间}}" : `{{${openTimeLabel}}}`, "bidOpeningTime")}
          </p>
          <p>
            {"    "}{openPlaceLabel}：{PV(draft.openingLocation, openPlaceLabel === "开标地点" ? "{{开标地点}}" : `{{${openPlaceLabel}}}`, "openingLocation")}
          </p>
        </div>

        {/* 四 */}
        <div>
          <p>四、项目终止（重新采购）原因</p>
          <p>{PV(draft.resultInfo, "{{项目终止（重新采购）原因}}", "resultInfo", true)}</p>
        </div>

        {/* 五、公示期（2026-12-04 用户裁定）：正文取起止区间「X 至 Y（N日）」——不再硬编码「1日」，与导出端同口径 */}
        <p>
          五、公示期：
          {PV(formatDateToChinese(draft.announcementStart), "{{公示期（起）}}", "announcementStart")}至
          {PV(formatDateToChinese(draft.announcementEnd), "{{公示期（止）}}", "announcementEnd")}（
          <PreviewValue value={publicityDaysLabel(draft.announcementStart, draft.announcementEnd)} placeholder="{{公示天数}}" />）
        </p>

        {/* 六 */}
        <div>
          <p>六、监督举报</p>
          <p>{PV(draft.supervisionDepartment || cd?.supervisionDept || '', "{{监督部门}}", "supervisionDepartment")}</p>
          <p>地址：{PV(draft.supervisionAddress || cd?.supervisionAddress || '', "{{监督地址}}", "supervisionAddress")}</p>
          <p>联系人：{PV(draft.supervisionContact || cd?.supervisionContact || '', "{{监督人}}", "supervisionContact")}</p>
          <p>监督电话：{PV(draft.supervisionPhone || cd?.supervisionPhone || '', "{{监督电话}}", "supervisionPhone")}</p>
        </div>
      </div>

      {/* 落款 */}
      <div className="flex flex-col items-end pt-4 text-[0.92rem] leading-8">
        <div>{company}</div>
        <div>{PV(formatDateToChinese(draft.signatureDate), "{{落款日期}}", "signatureDate")}</div>
      </div>
    </div>
  );
}

// ─── 中标公告预览 ───

function WinningBidAnnouncementPreview({
  draft,
  tenderType,
  companyName,
  onValueChange,
}: {
  draft: WinningBidAnnouncementDraft;
  tenderType?: TenderDocumentType;
  companyName?: string;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  const PV = (value: string, placeholder: string, fieldKey: AnnouncementFieldKey, multiline = false) => (
    <PreviewValue value={value} placeholder={placeholder} fieldKey={fieldKey} multiline={multiline} onValueChange={onValueChange} />
  );

  const company = companyName?.trim() || OWNER_COMPANY_FALLBACK;
  const cd = useCompanyDefaults();
  const isLegalTender = tenderType === "PUBLIC_BIDDING" || tenderType === "INVITED_BIDDING";
  const isNonTender = !!tenderType && !isLegalTender;
  const limitLabel = isLegalTender ? "最高投标限价" : "最高限价";
  const partyLabel = isNonTender ? "供应商" : "投标人";
  // 直接采购（2026-12-16，术语基线第 8 节）：第四节出「商谈时间／商谈地点」；第五节表头与引导句仍随非招标分支
  const isSingleSource = tenderType === "SINGLE_SOURCE";
  const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";
  const openPlaceLabel = isSingleSource ? "商谈地点" : isNonTender ? "开启地点" : "开标地点";
  // 第八节异议句的「响应方／发起方」（2026-12-16 终审，术语基线第 2 节）：招标→投标人／招标人，
  // 非招标（含直接采购）→供应商／采购人；未带方式维持模板通用词
  const objectionParty = isLegalTender ? "投标人或者其他利害关系人" : isNonTender ? "供应商或者其他利害关系人" : "投标人（供应商）或者其他利害关系人";
  const objectionTarget = isLegalTender ? "向招标人提出" : isNonTender ? "向采购人提出" : "向招标人（采购人）提出";
  // 异议期限（2026-12-16 裁定）：非招标写「知道公示内容之日起 2 日内且在公示期内」（与采购文件的 2 日同口径）；招标维持法定「公示期内」
  const objectionPeriod = isNonTender ? "应当在知道公示内容之日起 2 日内且在公示期内" : "应当在公示期内";

  // Build dynamic bidder rows from draft
  const rankLabels = ["第一名", "第二名", "第三名", "第四名", "第五名", "第六名", "第七名", "第八名", "第九名", "第十名"];
  const bidderRows: Array<{ name: string; price: string; label: string }> = [];
  const draftAny = draft as Record<string, string>;
  for (let i = 1; i <= 20; i++) {
    const name = draftAny[`bidder${i}Name`] ?? "";
    const price = draftAny[`bidder${i}Price`] ?? "";
    if (name.trim() || price.trim()) {
      bidderRows.push({ name, price, label: rankLabels[i - 1] ?? `第${i}名` });
    }
  }

  const hasBidders = bidderRows.length > 0;
  const remark = (draft as Record<string, string>).bidder1Remark ?? "";
  // 公示列值标签（2026-12-08 用户裁定）：折扣比例/综合评分模式下预览占位符随列名——
  // {{报价N}} → {{折扣比例N}} / {{综合评分N}}（导出侧未填「请填写××N」同口径）
  const priceMode = (draft as Record<string, string>).bidderPriceMode ?? "";
  const valueLabel = priceMode === "discount" ? "折扣比例" : priceMode === "score" ? "综合评分" : "报价";

  // 中标行集合（2026-12-08 多家中标）：勾选「中标」的行；无任何勾选回退第一名（存量草稿零变化）
  const winnerEntries: Array<{ name: string; price: string }> = [];
  for (let i = 1; i <= 20; i++) {
    const name = draftAny[`bidder${i}Name`] ?? "";
    const price = draftAny[`bidder${i}Price`] ?? "";
    if ((name.trim() || price.trim()) && draftAny[`bidder${i}Winner`] === "1") {
      winnerEntries.push({ name, price });
    }
  }
  if (winnerEntries.length === 0 && draft.bidder1Name.trim()) {
    winnerEntries.push({ name: draft.bidder1Name, price: draft.bidder1Price });
  }
  const multiWinner = winnerEntries.length >= 2;

  return (
    <div className="mx-auto max-w-[72ch] space-y-5">
      {/* 标题 */}
      <div className="text-center">
        <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
          {PV(draft.projectName, "{{项目名称}}", "projectName")}
        </div>
        <div className="mt-2 text-lg font-semibold tracking-[0.06em] text-[rgba(80,102,146,0.92)]">
          中标公告
        </div>
      </div>

      <div className="space-y-4 text-[0.92rem] leading-8">
        {/* 一 */}
        <p>
          一、项目名称：{PV(draft.projectName, "{{项目名称}}", "projectName")}
        </p>

        {/* 二 */}
        <div>
          <p>二、项目简要说明：</p>
          <p>{PV(draft.projectBriefDescription, "{{项目简要说明}}", "projectBriefDescription", true)}</p>
        </div>

        {/* 三（金额文字模式 2026-12-02；2026-12-14 招标口径「最高投标限价」）：小写填文字时直显，不套大写句式——与导出端同口径 */}
        <p>
          三、{limitLabel}：
          <br />
          {isTextAmount(draft.maxPrice)
            ? <>{limitLabel}：{PV(draft.maxPrice, `{{${limitLabel}（小写）}}`, "maxPrice")}。</>
            : <>{limitLabel}：人民币{PV((draft as Record<string, string>).maxPriceChinese ?? "", `{{${limitLabel}（大写）}}`, "maxPriceChinese" as AnnouncementFieldKey)}（¥
              {PV(draft.maxPrice, `{{${limitLabel}（小写）}}`, "maxPrice")}）（含税价）。</>}
        </p>

        {/* 四 */}
        <div>
          <p>
            四、{openTimeLabel}：{PV(formatDateToChinese(draft.bidOpeningTime), openTimeLabel === "开标时间" ? "{{开标时间}}" : `{{${openTimeLabel}}}`, "bidOpeningTime")}
          </p>
          <p>{openPlaceLabel}：{PV(draft.openingLocation, openPlaceLabel === "开标地点" ? "{{开标地点}}" : `{{${openPlaceLabel}}}`, "openingLocation")}</p>
        </div>

        {/* 五、评审排序 */}
        <div>
          <p>五、评审排序</p>
          <p>
            {PV(draft.projectName, "{{项目名称}}", "projectName")}
            {isLegalTender ? "已按法定招标程序完成开标、评标、定标" : isNonTender ? "已按采购文件规定完成评审及定标" : "已按规定程序完成评标及定标"}，现将评审排序情况公告如下：
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full border-collapse border border-[rgba(200,210,230,0.6)]">
              <thead>
                <tr className="bg-[rgba(240,245,255,0.5)]">
                  <th className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                    评审排序
                  </th>
                  <th className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                    {isLegalTender ? "投标人名称" : isNonTender ? "供应商名称" : "投标人（供应商）名称"}
                  </th>
                  <th className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                    {(draft as Record<string, string>).bidderPriceMode === "discount" ? "折扣比例" : (draft as Record<string, string>).bidderPriceMode === "score" ? "综合评分" : isNonTender ? "响应报价（元）" : "投标报价（元）"}
                  </th>
                  <th className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                    备注
                  </th>
                </tr>
              </thead>
              <tbody>
                {(hasBidders ? bidderRows : [
                  { name: "", price: "", label: "第一名" },
                  { name: "", price: "", label: "第二名" },
                  { name: "", price: "", label: "第三名" },
                ]).map((bidder, idx, arr) => (
                  <tr key={bidder.label}>
                    <td className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                      {bidder.label}
                    </td>
                    <td className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                      {PV(
                        bidder.name,
                        `{{${partyLabel}${idx + 1}}}`,
                        `bidder${idx + 1}Name` as AnnouncementFieldKey,
                      )}
                    </td>
                    <td className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm">
                      {PV(
                        bidder.price,
                        `{{${valueLabel}${idx + 1}}}`,
                        `bidder${idx + 1}Price` as AnnouncementFieldKey,
                      )}
                    </td>
                    {/* Merged remark cell — only render on first row */}
                    {idx === 0 && (
                      <td
                        className="border border-[rgba(200,210,230,0.6)] px-3 py-2 text-center text-sm align-middle"
                        rowSpan={arr.length}
                      >
                        {PV(remark, "{{备注}}", "bidder1Remark")}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* 六、中标结果（2026-12-08；2026-12-14 合并去重「中标候选人公示／中标结果公示」）：始终显示——
            导出模板第六点是固定段落（占位符未填时原样保留），预览不得因第一名为空而隐藏；未填按占位符展示，与一~五同口径。
            折扣比例模式（同日用户裁定）：句式改「中标折扣为×××。」直出，不做大写包裹。
            多家中标（同日裁定）：中标行集合（勾选行，无勾选回退第一名）列举——各家金额/折扣
            直出；单家句式与存量完全一致 */}
        <div className="mt-4">
          <p>六、中标结果</p>
          {multiWinner ? (
            <p>
              {PV(draft.projectName, "{{项目名称}}", "projectName")}的中标人为
              {winnerEntries.map((w) => w.name.trim()).join("、")}
              ，{(draft as Record<string, string>).bidderPriceMode === "score"
                ? <>中标综合得分分别为{winnerEntries.map((w) => w.price.trim()).join("、")}。</>
                : (draft as Record<string, string>).bidderPriceMode === "discount"
                ? <>中标折扣分别为{winnerEntries.map((w) => w.price.trim()).join("、")}。</>
                : <>中标金额分别为{winnerEntries.map((w, i) =>
                    isTextAmount(w.price)
                      ? w.price.trim()
                      : <Fragment key={i}>人民币{numberToChineseAmount(w.price) || w.price.trim()}（¥{w.price.trim()}）</Fragment>,
                  ).reduce<React.ReactNode[]>((acc, node, i) => (i === 0 ? [node] : [...acc, "、", node]), [])}{winnerEntries.every((w) => isTextAmount(w.price)) ? "" : "（含税价）"}。</>}
            </p>
          ) : (
            <p>
              {PV(draft.projectName, "{{项目名称}}", "projectName")}的中标人为
              {PV(draft.bidder1Name, `{{${partyLabel}1}}`, "bidder1Name")}
              ，{(draft as Record<string, string>).bidderPriceMode === "score"
                ? <>中标综合得分为{PV(draft.bidder1Price, `{{${valueLabel}1}}`, "bidder1Price")}。</>
                : (draft as Record<string, string>).bidderPriceMode === "discount"
                ? <>中标折扣为{PV(draft.bidder1Price, `{{${valueLabel}1}}`, "bidder1Price")}。</>
                : isTextAmount(draft.bidder1Price)
                  ? <>中标金额为{PV(draft.bidder1Price, `{{${valueLabel}1}}`, "bidder1Price")}。</>
                  : <>中标金额为人民币{numberToChineseAmount(draft.bidder1Price) || draft.bidder1Price}（¥
              {PV(draft.bidder1Price, `{{${valueLabel}1}}`, "bidder1Price")}）（含税价）。</>}
            </p>
          )}
        </div>

        {/* 七、公示期（2026-12-04 用户裁定）：正文取起止区间「X 至 Y（N日）」——不再硬编码「1日」，与导出端同口径 */}
        <p>
          七、公示期：
          {PV(formatDateToChinese(draft.announcementStart), "{{公示期（起）}}", "announcementStart")}至
          {PV(formatDateToChinese(draft.announcementEnd), "{{公示期（止）}}", "announcementEnd")}（
          <PreviewValue value={publicityDaysLabel(draft.announcementStart, draft.announcementEnd)} placeholder="{{公示天数}}" />）
        </p>

        {/* 八、提出异议的渠道、方式及监督举报（2026-12-14 文书裁定：补异议渠道说明，与导出模板对齐；
            2026-12-16 终审：异议句的「响应方／发起方」按方式取词——招标「投标人／招标人」、非招标含直接采购「供应商／采购人」） */}
        <div>
          <p>八、提出异议的渠道、方式及监督举报</p>
          <p>{objectionParty}对公示内容有异议的，{objectionPeriod}通过本平台或书面形式{objectionTarget}。受理单位：{company}</p>
          <p>地址：{PV(draft.supervisionAddress || cd?.supervisionAddress || '', "{{监督地址}}", "supervisionAddress")}</p>
          <p>联系人：{PV(draft.supervisionContact || cd?.supervisionContact || '', "{{监督人}}", "supervisionContact")}</p>
          <p>监督电话：{PV(draft.supervisionPhone || cd?.supervisionPhone || '', "{{监督电话}}", "supervisionPhone")}</p>
        </div>
      </div>

      {/* 落款 */}
      <div className="flex flex-col items-end pt-4 text-[0.92rem] leading-8">
        <div>{company}</div>
        <div>{PV(formatDateToChinese(draft.signatureDate), "{{落款日期}}", "signatureDate")}</div>
      </div>
    </div>
  );
}

// ─── 变更/补遗公告预览（2026-12-07 补齐——此前主入口对两类 return null，制作界面预览区空白）───
// 版式照导出模板逐节镜像（模板文件/变更公告模板.docx、补遗公告模板.docx 同构，仅节标签不同）；
// 轮次/理由/内容由变更弹窗经 initialDraftPatch 注入；监督块经 applyTenantTokens 统一替换
// （模板含「监督部门」行——与中标公告 2026-12-04 删行口径不同，勿对齐）。

/** 两类各自的标题保留栏目名，正文节标签统一用法定词「澄清或修改」（2026-12-14 文书裁定） */
const CHANGE_ADDENDUM_LABELS = {
  change_notice: { docTitle: "变更公告", roundLabel: "澄清或修改轮次", reasonLabel: "澄清或修改事由", contentLabel: "澄清或修改内容" },
  addendum: { docTitle: "补遗公告", roundLabel: "澄清或修改轮次", reasonLabel: "澄清或修改事由", contentLabel: "澄清或修改内容" },
} as const;

function ChangeAddendumAnnouncementPreview({
  category,
  draft,
  tenderType,
  companyName,
  onValueChange,
}: {
  category: "change_notice" | "addendum";
  draft: ChangeAddendumAnnouncementDraft;
  tenderType?: TenderDocumentType;
  companyName?: string;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  const PV = (value: string, placeholder: string, fieldKey: AnnouncementFieldKey, multiline = false) => (
    <PreviewValue value={value} placeholder={placeholder} fieldKey={fieldKey} multiline={multiline} onValueChange={onValueChange} />
  );

  const labels = CHANGE_ADDENDUM_LABELS[category];
  const company = companyName?.trim() || OWNER_COMPANY_FALLBACK;
  const cd = useCompanyDefaults();
  // 第四节时间行按方式取词（2026-12-16 终审，术语基线第 8 节；与导出端、流标公告预览同口径）：
  // 谈判/询比/竞价「开启时间」、直接采购「商谈时间」、招标两份与未带方式「开标时间」
  const isLegalTender = tenderType === "PUBLIC_BIDDING" || tenderType === "INVITED_BIDDING";
  const isNonTender = !!tenderType && !isLegalTender;
  const isSingleSource = tenderType === "SINGLE_SOURCE";
  const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";

  return (
    <div className="mx-auto max-w-[72ch] space-y-5">
      {/* 标题（模板：{{项目名称}}{文种}（第{{轮次}}轮）） */}
      <div className="text-center">
        <div className="text-xl font-semibold tracking-[-0.03em] text-[color:var(--foreground)]">
          {PV(draft.projectName, "{{项目名称}}", "projectName")}
          {labels.docTitle}（第{PV(draft.changeRound, `{{${labels.roundLabel}}}`, "changeRound")}轮）
        </div>
      </div>

      <div className="space-y-4 text-[0.92rem] leading-8">
        <p>一、项目名称：{PV(draft.projectName, "{{项目名称}}", "projectName")}</p>
        <p>二、项目编号：{PV(draft.projectCode, "{{项目编号}}", "projectCode")}</p>
        <p>三、{labels.roundLabel}：第{PV(draft.changeRound, `{{${labels.roundLabel}}}`, "changeRound")}轮</p>
        {/* 四、开标时间（2026-12-08 用户裁定：变更/补遗公告必须载明——与 docx 模板节序一致；
            2026-12-16 节名按方式取词：非招标「开启时间」、直接采购「商谈时间」） */}
        <p>四、{openTimeLabel}：{PV(formatDateToChinese(draft.bidOpeningTime), openTimeLabel === "开标时间" ? "{{开标时间}}" : `{{${openTimeLabel}}}`, "bidOpeningTime")}</p>
        <p>五、{labels.reasonLabel}：{PV(draft.changeReason, `{{${labels.reasonLabel}}}`, "changeReason", true)}</p>
        <div>
          <p>六、{labels.contentLabel}：</p>
          <p>{PV(draft.changeContent, `{{${labels.contentLabel}}}`, "changeContent", true)}</p>
        </div>
        {/* 七、公示期（导出 formatPublicityPeriodRange：「X 至 Y（N日）」，未填兜底法定 3 日） */}
        <p>
          七、公示期：
          {PV(formatDateToChinese(draft.announcementStart), "{{公示期（起）}}", "announcementStart")}至
          {PV(formatDateToChinese(draft.announcementEnd), "{{公示期（止）}}", "announcementEnd")}（
          <PreviewValue value={publicityDaysLabel(draft.announcementStart, draft.announcementEnd)} placeholder="{{公示天数}}" />）
        </p>
        {/* 八、监督举报 */}
        <div>
          <p>八、监督举报</p>
          <p>监督部门：{PV(draft.supervisionDepartment || cd?.supervisionDept || '', "{{监督部门}}", "supervisionDepartment")}</p>
          <p>地址：{PV(draft.supervisionAddress || cd?.supervisionAddress || '', "{{监督地址}}", "supervisionAddress")}</p>
          <p>联系人：{PV(draft.supervisionContact || cd?.supervisionContact || '', "{{监督人}}", "supervisionContact")}</p>
          <p>监督电话：{PV(draft.supervisionPhone || cd?.supervisionPhone || '', "{{监督电话}}", "supervisionPhone")}</p>
        </div>
      </div>

      {/* 落款（{{采购人名称}} 导出经 applyTenantTokens 取登录人公司；预览同流标公告口径） */}
      <div className="flex flex-col items-end pt-4 text-[0.92rem] leading-8">
        <div>{company}</div>
        <div>{PV(formatDateToChinese(draft.signatureDate), "{{落款日期}}", "signatureDate")}</div>
      </div>
    </div>
  );
}

// ─── 主入口 ───

export function AnnouncementPreviewDocument({
  tenderType,
  category,
  draft,
  companyName,
  onValueChange,
}: {
  tenderType: TenderDocumentType;
  category: AnnouncementCategory;
  draft: AnnouncementDraft;
  /** 当前用户公司名（2026-10-09）：预览固定公司名按登录账号公司展示 */
  companyName?: string;
  onValueChange?: (fieldKey: AnnouncementFieldKey, value: string) => void;
}) {
  if (category === "procurement_document") {
    if (tenderType === "SINGLE_SOURCE") {
      return (
        <SingleSourceAnnouncementPreview
          draft={draft as SingleSourceAnnouncementDraft}
          companyName={companyName}
          onValueChange={onValueChange}
        />
      );
    }
    return (
      <InvitedOrInternalBiddingAnnouncementPreview
        draft={draft as InvitedBiddingAnnouncementDraft}
        tenderType={tenderType}
        companyName={companyName}
        onValueChange={onValueChange}
      />
    );
  }

  if (category === "failed_bid") {
    return (
      <FailedBidAnnouncementPreview
        draft={draft as FailedBidAnnouncementDraft}
        tenderType={tenderType}
        companyName={companyName}
        onValueChange={onValueChange}
      />
    );
  }

  if (category === "winning_bid") {
    return (
      <WinningBidAnnouncementPreview
        draft={draft as WinningBidAnnouncementDraft}
        tenderType={tenderType}
        companyName={companyName}
        onValueChange={onValueChange}
      />
    );
  }

  if (category === "change_notice" || category === "addendum") {
    return (
      <ChangeAddendumAnnouncementPreview
        category={category}
        draft={draft as ChangeAddendumAnnouncementDraft}
        tenderType={tenderType}
        companyName={companyName}
        onValueChange={onValueChange}
      />
    );
  }

  return null;
}
