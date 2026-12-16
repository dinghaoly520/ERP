import { hasMeaningfulScoringSnapshot } from '@water-erp/shared';
import { ensureScoringSnapshotV2 } from '@/lib/tender-write/scoring-snapshot';
import type {
  ReadyTenderDraft,
  TenderSectionConfig,
  TenderSectionKey,
  TenderSectionProgress,
} from '@/lib/types/tender-write';

/** 章节进度（字段已填判定与章节编辑器同口径）。
 *  overrides：按权威数据覆盖字段判定——live 场景（项目弹窗）评分标准直连 BidScoreItem、草稿
 *  scoringItems 永不被写，挂载方按 scoringMount 传 scoringFilled=true（与字段卡芯片「live 恒绿」
 *  同口径；实际完整性由评分编辑器闸 + 服务端导出闸兜底）。不传则按草稿快照判定（全局台 /
 *  前置闸 tenderSectionPrereq）。 */
export function buildTenderSectionProgress(
  sections: TenderSectionConfig[],
  draft: ReadyTenderDraft,
  activeSectionKey: TenderSectionKey,
  overrides?: { scoringFilled?: boolean },
): TenderSectionProgress[] {
  return sections.map((section) => {
    const filledFields = section.fields.filter((field) => {
      const value = draft[field.key as keyof ReadyTenderDraft];

      // 响应保证金选择"不收取"时，所有响应保证金相关字段一律视为已填写
      // （select/composite/toggle 字段会在下方分支被短路，必须在此提前返回）
      if (
        [
          'responseDepositAmount',
          'responseDepositForm',
          'responseDepositBankInfo',
          'responseDepositOtherForm',
          'responseDepositOtherRequirement',
          'responseDepositNonRefundType',
          'responseDepositNonRefundContent',
        ].includes(field.key)
      ) {
        const depositType = draft['responseDepositType' as keyof ReadyTenderDraft] as string;
        if (depositType === 'none') {
          return true;
        }
      }

      // 履约保证金选择"不收取"时，所有履约保证金相关字段一律视为已填写
      if (
        [
          'performanceDepositAmount',
          'performanceDepositForm',
          'performanceDepositOtherForm',
          'performanceDepositBankName',
          'performanceDepositAccountNo',
        ].includes(field.key)
      ) {
        const depositType = draft['performanceDepositType' as keyof ReadyTenderDraft] as string;
        if (depositType === 'none') {
          return true;
        }
      }

      // 综合评分法评审/评标标准（2026-12-01 一体化）：v2 快照任一评分项名称非空即已填写
      // （与导出预检 hasMeaningfulScoringSnapshot 同口径；旧四列草稿经懒迁移归一后判定）；
      // live 挂载方传 overrides.scoringFilled 时以其为准（终审 3-1）
      if (field.scoring) {
        const { snapshot } = ensureScoringSnapshotV2((draft as { scoringItems?: unknown }).scoringItems);
        return overrides?.scoringFilled ?? hasMeaningfulScoringSnapshot(snapshot);
      }

      if (field.select) {
        return field.select.options.some(opt => opt.value === value);
      }

      if (field.quotationType) {
        const typeKey = 'quotationLetterType';
        const typeValue = draft[typeKey as keyof ReadyTenderDraft] as string;
        // 2026-09-09 拍板：优先表格（与 tender-section-editor.tsx 同口径）——
        // 显式选择按存值；未选择时无文字存量 → 表格模式
        const effectiveType =
          typeValue === 'table' || typeValue === 'text'
            ? typeValue
            : (typeof value === 'string' && value.trim() ? 'text' : 'table');
        if (effectiveType === 'text') {
          return typeof value === 'string' && value.trim().length > 0;
        }
        if (effectiveType === 'table') {
          const tableData = draft['quotationLetterTable' as keyof ReadyTenderDraft] as { cells: { content: string }[][] } | undefined;
          if (!tableData || !tableData.cells) return false;
          return tableData.cells.some(row => row.some(cell => cell.content?.trim().length > 0));
        }
        return false;
      }

      if (field.composite) {
        const typeValue = draft[field.composite.typeKey as keyof ReadyTenderDraft] as string;

        if (!typeValue) {
          return false;
        }

        // For contractSubcontracting: if type is "none" (不允许), field is considered filled
        if (field.key === 'contractSubcontracting') {
          if (typeValue === 'none') {
            return true;
          }
          if (typeValue === 'allow') {
            return typeof value === 'string' && value.trim().length > 0;
          }
          return false;
        }

        // For consortiumForm: if type is "reject" (不接受), field is considered filled
        if (field.key === 'consortiumForm') {
          if (typeValue === 'reject') {
            return true;
          }
          // If type is "accept", need to check if content is filled
          if (typeValue === 'accept') {
            return typeof value === 'string' && value.trim().length > 0;
          }
          return false;
        }

        // For submissionRequirements: if type is "none" (无), field is considered filled
        if (field.key === 'submissionRequirements') {
          if (typeValue === 'none') {
            return true;
          }
          // If type is "have", need to check if content is filled
          if (typeValue === 'have') {
            return typeof value === 'string' && value.trim().length > 0;
          }
          return false;
        }

        // For responseDepositType composite: if type is "none", field is considered filled
        if (field.composite.typeKey === 'responseDepositType' && typeValue === 'none') {
          return true;
        }
        // responseDepositOtherRequirementType 分支已删（2026-10-29 裁定：字段去「无/有」
        // 选择器改纯输入框，typeKey 不复存在）——该字段走通用「值非空=已填」（默认 "/"）
      }

      // For response deposit related fields - only check after type is explicitly selected
      if (['responseDepositAmount', 'responseDepositForm', 'responseDepositBankInfo',
           'responseDepositOtherForm', 'responseDepositOtherRequirement',
           'responseDepositNonRefundType', 'responseDepositNonRefundContent'].includes(field.key)) {
        const depositType = draft['responseDepositType' as keyof ReadyTenderDraft] as string;

        // If deposit type is not selected yet (empty), these fields are not filled
        if (!depositType) {
          return false;
        }

        if (depositType === 'none') {
          return true; // Consider as filled when not collecting response deposit
        }
        // For bank info - only required when form is cash
        if (field.key === 'responseDepositBankInfo') {
          const formType = draft['responseDepositForm' as keyof ReadyTenderDraft] as string;
          if (!formType) {
            return false; // Form not selected yet
          }
          if (formType !== 'cash') {
            return true;
          }
        }
        // For other form - only required when form is other
        if (field.key === 'responseDepositOtherForm') {
          const formType = draft['responseDepositForm' as keyof ReadyTenderDraft] as string;
          if (!formType) {
            return false; // Form not selected yet
          }
          if (formType !== 'other') {
            return true;
          }
        }
        // responseDepositOtherRequirement 的 type 前置判定已删（2026-10-29，同上）：
        // 纯输入框默认 "/" → 通用「值非空=已填」
        // For non-refund content - only required when type is have and collecting deposit
        if (field.key === 'responseDepositNonRefundContent') {
          const nonRefundType = draft['responseDepositNonRefundType' as keyof ReadyTenderDraft] as string;
          if (!nonRefundType) {
            return false; // Non-refund type not selected yet
          }
          if (nonRefundType !== 'have') {
            return true;
          }
        }
      }

      // For performance deposit related fields - only check after type is explicitly selected
      if (['performanceDepositAmount', 'performanceDepositForm', 'performanceDepositOtherForm', 'performanceDepositBankName', 'performanceDepositAccountNo'].includes(field.key)) {
        // 开户银行／账号只在形式含「现金」时才要填，否则视为已填
        if (['performanceDepositBankName', 'performanceDepositAccountNo'].includes(field.key)) {
          const formType = draft['performanceDepositForm' as keyof ReadyTenderDraft] as string;
          if (!String(formType ?? '').split(',').includes('cash')) return true;
        }
        const depositType = draft['performanceDepositType' as keyof ReadyTenderDraft] as string;

        // If deposit type is not selected yet (empty), these fields are not filled
        if (!depositType) {
          return false;
        }

        if (depositType === 'none') {
          return true; // Consider as filled when not collecting performance deposit
        }
        // For other form - only required when form is other
        if (field.key === 'performanceDepositOtherForm') {
          const formType = draft['performanceDepositForm' as keyof ReadyTenderDraft] as string;
          if (!formType) {
            return false; // Form not selected yet
          }
          if (formType !== 'other') {
            return true;
          }
        }
      }

      // For toggle fields with typeKey (like siteSurvey)
      if (field.toggle && field.typeKey) {
        const typeValue = draft[field.typeKey as keyof ReadyTenderDraft] as string;
        // If type is not selected yet (empty), field is not filled
        if (!typeValue || typeValue === '') {
          return false;
        }
        // If type is 'yes' or 'no', the field is considered filled (user made a choice)
        return true;
      }

      // For toggle fields without typeKey (like siteSurvey)
      if (field.toggle) {
        // Check if this field has a typeKey
        const hasTypeKey = 'typeKey' in field && field.typeKey;
        if (!hasTypeKey) {
          // Check if value matches yesValue or noValue
          const toggleConfig = field.toggle as { yesLabel: string; noLabel: string; yesValue: string; noValue?: string };
          const isYes = value === toggleConfig.yesValue;
          const isNo = toggleConfig.noValue !== undefined && value === toggleConfig.noValue;
          return isYes || isNo;
        }
      }

      // For copyCount - it has a default value that gets auto-filled
      if (field.key === 'copyCount') {
        const copyCount = draft['copyCount' as keyof ReadyTenderDraft] as string;
        // If maxPrice is set, copyCount is auto-calculated
        const maxPrice = draft['maxPrice' as keyof ReadyTenderDraft] as string;
        if (maxPrice && maxPrice.trim()) {
          return true; // Auto-calculated based on maxPrice
        }
        return copyCount && copyCount.trim().length > 0;
      }

      return typeof value === 'string' && value.trim().length > 0;
    }).length;
    const totalFields = section.fields.length;
    const missingFields = totalFields - filledFields;
    const isActive = section.key === activeSectionKey;

    return {
      key: section.key,
      title: section.title,
      description: section.description,
      totalFields,
      filledFields,
      missingFields,
      state: isActive
        ? missingFields === 0
          ? 'active-complete'
          : 'active-missing'
        : missingFields === totalFields
          ? 'idle'
          : missingFields === 0
            ? 'completed'
            : 'missing',
    };
  });
}

/**
 * 章节填写前置闸（询比 v2，2026-10-29 用户裁定）：评分标准章节须待其前所有
 * 章节（含采购需求）字段填完才开放——AI 生成评分标准时前四章内容均可作参考。
 * 字段判定复用 buildTenderSectionProgress 同一口径。
 */
export function tenderSectionPrereq(
  sections: TenderSectionConfig[],
  draft: ReadyTenderDraft,
  unlockKey: TenderSectionKey,
): {
  locked: boolean;
  missing: Array<{ key: TenderSectionKey; title: string; missingFields: number }>;
} {
  const idx = sections.findIndex((s) => s.key === unlockKey);
  if (idx <= 0) return { locked: false, missing: [] };
  const progress = buildTenderSectionProgress(sections, draft, unlockKey);
  const missing = progress
    .slice(0, idx)
    .filter((p) => p.missingFields > 0)
    .map((p) => ({ key: p.key, title: p.title, missingFields: p.missingFields }));
  return { locked: missing.length > 0, missing };
}

export function getAdjacentTenderSectionKey(
  sections: TenderSectionConfig[],
  currentKey: TenderSectionKey,
  direction: -1 | 1,
): TenderSectionKey {
  const currentIndex = sections.findIndex((section) => section.key === currentKey);
  const nextIndex = Math.min(
    sections.length - 1,
    Math.max(0, currentIndex + direction),
  );
  return sections[nextIndex].key;
}
