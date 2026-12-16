import type {
  CompetitiveNegotiationAnswers,
  InquiryPurchaseAnswers,
  SingleSourceAnswers,
  InternalBiddingAnswers,
  TableData,
} from './tender-write.types';
import { draftScoringToSnapshot, scoringSnapshotToDocxRows } from '@water-erp/shared';

/** 保证金形式多选（2026-11-24 用户裁定）：值为逗号串（存量单值兼容）——拆分为成员集 */
const selectedDepositForms = (value?: string | null): string[] =>
  (value || '').split(',').map(s => s.trim()).filter(Boolean);

export const COMPETITIVE_NEGOTIATION_TEMPLATE_FILE =
  '模板文件/谈判采购文件模板.docx';
export const SINGLE_SOURCE_TEMPLATE_FILE = '模板文件/直接采购模板.docx';
export const INQUIRY_PURCHASE_TEMPLATE_FILE = '模板文件/询比采购文件模板.docx';
export const INTERNAL_BIDDING_TEMPLATE_FILE =
  '模板文件/竞价采购文件模板.docx';
export const INVITED_BIDDING_TEMPLATE_FILE = '模板文件/邀请招标文件模板.docx';
// 公开招标（2026-11-20）：克隆邀请招标文件模板、招标人口吻（占位符与邀请招标完全一致）
export const PUBLIC_BIDDING_TEMPLATE_FILE = '模板文件/公开招标文件模板.docx';


// Chinese number mapping for date formatting
const CHINESE_NUMBERS = [
  '〇',
  '一',
  '二',
  '三',
  '四',
  '五',
  '六',
  '七',
  '八',
  '九',
];
const CHINESE_TENS = ['', '十', '二十', '三十'];

// Chinese digits for amount conversion
const CHINESE_DIGITS = [
  '零',
  '壹',
  '贰',
  '叁',
  '肆',
  '伍',
  '陆',
  '柒',
  '捌',
  '玖',
];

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

// Convert number to Chinese uppercase (for amount)
// - 小数点后全零则忽略，不读角分
// - 不加"整"
function numberToChineseUppercase(amountStr: string): string {
  if (!amountStr || !amountStr.trim()) {
    return '';
  }

  const amount = parseFloat(amountStr);
  if (isNaN(amount)) {
    return amountStr;
  }

  // Handle negative numbers
  if (amount < 0) {
    return '负' + numberToChineseUppercase(Math.abs(amount).toString());
  }

  // Handle zero
  if (amount === 0) {
    return '零元';
  }

  const parts = amountStr.split('.');
  const integerPart = parseInt(parts[0], 10);
  const decimalPart = parts[1] ? parts[1].padEnd(2, '0').substring(0, 2) : '';

  let result = '';

  // Convert integer part
  if (integerPart > 0) {
    result = convertIntegerToChinese(integerPart) + '元';
  }

  // Only read decimal part when it has non-zero digits
  if (decimalPart) {
    const jiao = parseInt(decimalPart[0], 10);
    const fen = parseInt(decimalPart[1], 10);

    if (jiao > 0 || fen > 0) {
      if (jiao > 0) {
        result += CHINESE_DIGITS[jiao] + '角';
      }
      if (fen > 0) {
        result += CHINESE_DIGITS[fen] + '分';
      }
    }
  }

  return result;
}

function convertIntegerToChinese(num: number): string {
  if (num === 0) return '';

  const units = ['', '万', '亿'];
  let result = '';
  let unitIndex = 0;

  while (num > 0) {
    const section = num % 10000;
    if (section > 0) {
      result = convertSectionToChinese(section) + units[unitIndex] + result;
    }
    num = Math.floor(num / 10000);
    unitIndex++;
  }

  return result;
}

function convertSectionToChinese(section: number): string {
  const units = ['', '拾', '佰', '仟'];
  let result = '';
  let zeroFlag = false;

  for (let i = 3; i >= 0; i--) {
    const divisor = Math.pow(10, i);
    const digit = Math.floor(section / divisor) % 10;

    if (digit === 0) {
      // 前导零不置 flag（82 → 「捌拾贰」而非「零捌拾贰」）；节中零仍补（1002 → 「壹仟零贰」）
      if (result) zeroFlag = true;
    } else {
      if (zeroFlag) {
        result += '零';
        zeroFlag = false;
      }
      result += CHINESE_DIGITS[digit] + units[i];
    }
    section = section % divisor;
  }

  return result;
}

function formatDateToChinese(dateString: string | undefined | null): string {
  if (!dateString || !dateString.trim()) {
    return '';
  }

  // Handle YYYY-MM format (cover date, month only)
  if (/^\d{4}-\d{2}$/.test(dateString)) {
    const [yearStr, monthStr] = dateString.split('-');
    const month = parseInt(monthStr, 10);

    const chineseYear = yearStr
      .split('')
      .map((d) => CHINESE_NUMBERS[parseInt(d, 10)])
      .join('');
    const chineseMonth = numberToChinese(month);

    return `${chineseYear}年${chineseMonth}月`;
  }

  // Try to parse the date
  let date: Date;

  // Handle different date formats
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    // Format: YYYY-MM-DD
    date = new Date(dateString);
  } else if (/^\d{4}\.\d{2}\.\d{2}$/.test(dateString)) {
    // Format: YYYY.MM.DD
    const parts = dateString.split('.');
    date = new Date(`${parts[0]}-${parts[1]}-${parts[2]}`);
  } else if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(dateString)) {
    // Already in Chinese format, return as is
    return dateString;
  } else {
    // Try generic parsing
    date = new Date(dateString);
  }

  // Check if date is valid
  if (isNaN(date.getTime())) {
    return dateString; // Return original if parsing failed
  }

  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();

  // Convert year to Chinese (e.g., 2026 -> 二0二六)
  const yearStr = year.toString();
  const chineseYear = yearStr
    .split('')
    .map((d) => CHINESE_NUMBERS[parseInt(d, 10)])
    .join('');

  // Convert month and day
  const chineseMonth = numberToChinese(month);
  const chineseDay = numberToChinese(day);

  return `${chineseYear}年${chineseMonth}月${chineseDay}日`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Convert plain text to Word XML paragraphs with proper formatting
 * - 两端对齐 (justified alignment)
 * - 首行缩进2字符 (first line indent 2 characters, ~480 twips for 仿宋)
 * - Uses 仿宋 font for consistency with template
 * - Automatically splits numbered points (1. 2. 3.) into separate paragraphs
 * - Supports hierarchical numbering (1. → ①②③)
 *
 * Hierarchy rules:
 * - First level: 1. 2. 3. (Arabic numerals with period)
 * - Second level: ①②③ (Circled numbers) under each first-level point
 */
/**
 * Convert plain text to Word XML paragraphs for 报价表 text mode.
 * Formatting: 仿宋小四(12pt), 1.5倍行距, 首行缩进2字符, 两端对齐.
 * Only used for 报价表 — other fields use replacePlaceholderPreservingFormat.
 */
function textToFormattedParagraphs(text: string): string {
  if (!text || !text.trim()) {
    return '';
  }

  const lines = text.split('\n').filter((line) => line.trim());

  return lines
    .map((line) => {
      const escapedLine = escapeXml(line);

      return (
        `<w:p>` +
        `<w:pPr>` +
        `<w:spacing w:line="360" w:lineRule="auto"/>` +
        `<w:ind w:firstLineChars="200" w:firstLine="480"/>` +
        `<w:jc w:val="both"/>` +
        `</w:pPr>` +
        `<w:r>` +
        `<w:rPr>` +
        `<w:rFonts w:ascii="仿宋" w:eastAsia="仿宋" w:hAnsi="仿宋" w:cs="仿宋"/>` +
        `<w:sz w:val="24"/>` +
        `<w:szCs w:val="24"/>` +
        `</w:rPr>` +
        `<w:t xml:space="preserve">${escapedLine}</w:t>` +
        `</w:r>` +
        `</w:p>`
      );
    })
    .join('');
}

/**
 * Insert newline before hierarchical numbered markers in plain text.
 * Hierarchy: 1. 2. 3. → ①②③④⑤⑥⑦⑧⑨⑩ → (1)(2)(3)
 * Used for 商务要求、技术要求、特定资格要求、项目概况及采购内容 fields
 * so that both preview and exported DOCX render proper line breaks.
 */
function formatHierarchicalText(text: string): string {
  if (!text || !text.trim()) return text;

  // Normalize line endings
  let result = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Break before parenthesized numbers: (1) (2) (3)
  result = result.replace(/(\(\d+\))/g, '\n$1');

  // Break before first-level numbers: 1. 2. 3. (digit + period + space)
  result = result.replace(/(\d+\.\s)/g, '\n$1');

  // 句内粘连编号项断行（2026-11-23 用户裁定：「资格条件：1.持有…；2.未被…」挤在一句）：
  // 前一字符为中文/句读收尾（非数字/小数点/拉丁——URL、小数天然不命中）且 N. 后非数字
  // （小数防误伤）时断行；「第3、4名」类列举（前字符=第）不断
  result = result.replace(/([㐀-鿿；。：，、））"?])(\d+)([.．])(?!\d)/g, (whole, prev: string, n: string, sep: string) =>
    prev && !/[第\d.．]/.test(prev) ? `${prev}\n${n}${sep}` : whole,
  );

  // 句末短标签断行（2026-11-23）：「……注册。资格条件：」——句号后跟 2~6 汉字标签+冒号
  // 时断行，标签独立成行（报名方式/资格条件分立）
  result = result.replace(/。([㐀-鿿]{2,6}：)/g, '。\n$1');

  // Break before circled numbers (①②③④⑤⑥⑦⑧⑨⑩)
  result = result.replace(/([①②③④⑤⑥⑦⑧⑨⑩]+)/g, '\n$1');

  // 下一级序号归一（2026-11-23 用户裁定）：行首句点式「N.」→「N）」——公文层级 一、/N、 → 1）。
  // 「N、」是节标签样式（1、采购内容包括：/3、工期及进度要求：）不归一；
  // 小数防误伤（N. 后紧跟数字不命中）；「N）」幂等
  result = result.replace(/(^|\n)\s*(\d+)[.．](?!\d)\s*/g, '$1$2）');

  // Clean up
  result = result.replace(/^\n/, '');
  result = result.replace(/\n+/g, '\n');

  return result.trim();
}

/**
 * 大写金额去尾「整」：询比/竞价/邀请招标/直接采购公告模板的金额占位符后自带「整」字
 * （「人民币{{最高限价1}}整」），调用方传入的大写值若也带「整」会拼出「元整整」
 * （实测「捌拾柒万叁仟元整整」）——归一为不带「整」，由模板补。
 */
function stripTrailingZheng(v?: string | null): string | undefined {
  const t = v?.trim();
  return t ? t.replace(/整$/, '') : (v ?? undefined);
}

/**
 * 金额文字模式判定（2026-12-02 用户裁定）：公告金额字段支持填文字（如「详见采购文件」）。
 * 纯数字（整数/小数）维持「人民币{{大写}}整（¥{{小写}}）（含税价）」句式；含任何非数字
 * 字符即文字模式，整句直显原文。与前端 isTextAmount（announcement-templates.ts）同口径，
 * 双端判定勿单边改。
 */
function isTextAmount(v?: string | null): boolean {
  const t = (v ?? '').trim();
  return t !== '' && !/^\d+(\.\d+)?$/.test(t);
}

function normalizeSubmissionRequirements(value: string): string {
  // DTO 字段可缺省（直调测试/导入场景）——空值直接归一为空串，不在此抛 500
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';

  return /^5[.．]\s*提交成果要求[:：]/.test(trimmed)
    ? trimmed
    : `5.提交成果要求：${trimmed}`;
}

function buildReplacement(
  label: string,
  value: string | undefined | null,
  allowEmpty: boolean = false,
): { replacementText: string; highlight: boolean } {
  // 如果允许为空且值为空字符串，返回空字符串
  if (allowEmpty && value === '') {
    return { replacementText: '', highlight: false };
  }
  if (!value) {
    return { replacementText: `请填写${label}`, highlight: true };
  }
  const trimmed = value.trim();
  return trimmed
    ? { replacementText: trimmed, highlight: false }
    : { replacementText: `请填写${label}`, highlight: true };
}

/**
 * Convert TableData to Word XML table
 * Uses 仿宋 for Chinese characters as default (consistent with template)
 * Table width is set to auto-fit to window
 */
/** 报价函模式解析（与前端预览 isQuotationTableMode 同口径）——显式选择按存值；
 * 未设置一律默认表格（2026-11-12 用户裁定「优先默认使用表格」；存量真文字草稿
 * 已在前端恢复时经 sanitize 归一化补齐显式模式，服务器草稿均有显式存值）。 */
function resolveQuotationMode(answers: {
  quotationLetterType?: string;
  quotationLetter?: string;
}): 'text' | 'table' {
  return answers.quotationLetterType === 'text' ? 'text' : 'table';
}

/** 表格模式下无表数据时的兜底空表（与前端 createDefaultQuotationTable 同构）。 */
function defaultQuotationTable(): TableData {
  const headers = ['名称', '规格型号', '单位', '数量', '单价（元）', '合价（元）'];
  const cells = [
    headers.map((h) => ({ content: h, rowSpan: 1, colSpan: 1, align: 'center' as const })),
    ...Array.from({ length: 3 }, () =>
      headers.map((_, i) => ({ content: '', rowSpan: 1, colSpan: 1, align: (i <= 3 ? 'center' : 'right') as 'center' | 'right' })),
    ),
  ];
  return { rows: cells.length, cols: headers.length, cells };
}

/** 报价函文本模式 → Word XML（2026-09-11）：含 Tab 的行是表格样内容，渲染为带边框真表格
 *  （列数取各行最大列数，短行补空 tc——空单元格同样有边框，与表格模式同口径）；
 *  其余行保持格式化段落。AI 生成的报价函即 Tab 分隔清单，此前导出为纯文本无边框。 */
function quotationTextToXml(text: string): string {
  const lines = (text ?? '').split('\n').filter((l) => l.trim());
  if (lines.length === 0) return '';

  const isTabLine = (l: string) => l.includes('\t');
  const tabLines = lines.filter(isTabLine);
  if (tabLines.length === 0) return textToFormattedParagraphs(text);

  const cols = Math.max(...tabLines.map((l) => l.split('\t').length));
  const cells = tabLines.map((l) => {
    const parts = l.split('\t');
    // 短行补空单元格：网格对齐，空格子输出空 tc 保边框
    return Array.from({ length: cols }, (_, i) => ({
      content: (parts[i] ?? '').trim(),
      rowSpan: 1,
      colSpan: 1,
      align: 'center' as const,
    }));
  });
  const tableXml = tableDataToWordXml({ rows: cells.length, cols, cells });

  const plainLines = lines.filter((l) => !isTabLine(l));
  const plainXml = plainLines.length > 0
    ? textToFormattedParagraphs(plainLines.join('\n'))
    : '';
  return plainXml + tableXml;
}

function tableDataToWordXml(table: TableData): string {
  const rows: string[] = [];

  // ── 网格完整性（2026-09-09 修复：空单元格/合并单元格导出后线条缺失）──
  // <w:tbl> 每行 <w:tc> 数须与 tblGrid 严格对齐：① rowSpan>1 覆盖的下方单元格仍须输出
  // <w:tc><w:vmerge/></w:tc> 续格（跳过→列数不足→Word 修复表格→边框缺失/错位）；② 模型缺失
  // 单元格输出空 <w:tc> 保网格；③ 仅 colSpan 覆盖的同行格不输出（gridSpan 占位，维持原逻辑）。
  // 预计算：锚点 (r,c) rowSpan>1 时其下方 (r+1..r+rowSpan-1, c..c+colSpan-1) 均为续格，gridSpan 取锚点 colSpan。
  const vmergeContinue = new Map<string, number>(); // "r,c" → 锚点 colSpan
  for (let r = 0; r < table.rows; r++) {
    for (let c = 0; c < table.cols; c++) {
      const anchor = table.cells[r]?.[c];
      if (!anchor || anchor.hidden || anchor.rowSpan <= 1) continue;
      for (let rr = r + 1; rr < Math.min(r + anchor.rowSpan, table.rows); rr++) {
        for (let cc = c; cc < Math.min(c + anchor.colSpan, table.cols); cc++) {
          vmergeContinue.set(`${rr},${cc}`, anchor.colSpan);
        }
      }
    }
  }

  const emptyCellXml = (gridSpan: number, vmerge: boolean) =>
    `<w:tc>` +
    `<w:tcPr>` +
    (vmerge ? '<w:vmerge/>' : '') +
    (gridSpan > 1 ? `<w:gridSpan w:val="${gridSpan}"/>` : '') +
    `<w:tcW w:w="0" w:type="auto"/>` +
    `</w:tcPr>` +
    `<w:p/>` +
    `</w:tc>`;

  for (let r = 0; r < table.rows; r++) {
    const cells: string[] = [];
    for (let c = 0; c < table.cols; c++) {
      // 纵向合并续格：输出 vmerge 续 tc（跳过模型中可能存在的 hidden 标记）
      const contSpan = vmergeContinue.get(`${r},${c}`);
      if (contSpan !== undefined) {
        cells.push(emptyCellXml(contSpan, true));
        // 横向被该续格覆盖的后续列一并消费
        c += contSpan - 1;
        continue;
      }
      const cell = table.cells[r]?.[c];
      if (!cell) {
        // 未填写的空单元格：输出空 tc，保住网格与边框
        cells.push(emptyCellXml(1, false));
        continue;
      }
      if (cell.hidden) continue; // 横向合并覆盖 → 不输出

      const alignValue =
        cell.align === 'center'
          ? 'center'
          : cell.align === 'right'
            ? 'right'
            : 'left';

      cells.push(
        `<w:tc>` +
          `<w:tcPr>` +
          (cell.rowSpan > 1 ? '<w:vmerge w:val="restart"/>' : '') +
          (cell.colSpan > 1 ? `<w:gridSpan w:val="${cell.colSpan}"/>` : '') +
          `<w:tcW w:w="0" w:type="auto"/>` +
          `<w:vAlign w:val="${alignValue}"/>` +
          `</w:tcPr>` +
          `<w:p><w:r><w:rPr><w:rFonts w:ascii="仿宋" w:eastAsia="仿宋" w:hAnsi="仿宋" w:cs="仿宋"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve">${escapeXml(cell.content ?? '')}</w:t></w:r></w:p>` +
          `</w:tc>`,
      );
    }
    // 整行被隐藏/缺失时兜底输出完整空行，避免出现 <w:tr> 无 <w:tc> 的非法结构
    if (cells.length === 0) {
      for (let c = 0; c < table.cols; c++) cells.push(emptyCellXml(1, false));
    }
    rows.push(`<w:tr>${cells.join('')}</w:tr>`);
  }

  // Calculate approximate column width for auto distribution
  // Use auto width so columns adjust to content and window
  const gridColWidth = Math.floor(9288 / table.cols); // 9288 twips ≈ full page width

  // Create table with borders and auto-fit to window
  return (
    `<w:tbl>` +
    `<w:tblPr>` +
    `<w:tblW w:w="0" w:type="auto"/>` +
    `<w:tblLayout w:type="autofit"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>` +
    `<w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>` +
    `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>` +
    `</w:tblBorders>` +
    `</w:tblPr>` +
    `<w:tblGrid>` +
    Array.from(
      { length: table.cols },
      () => `<w:gridCol w:w="${gridColWidth}"/>`,
    ).join('') +
    `</w:tblGrid>` +
    rows.join('') +
    `</w:tbl>`
  );
}

export type TemplateReplacement = {
  targetText: string;
  replacementText: string;
  highlight: boolean;
  isTable?: boolean;
  tableXml?: string;
  isFormattedText?: boolean; // 标记为需要格式化的文本（报价函等）
  formattedTextXml?: string; // 格式化后的文本XML
  isHierarchicalText?: boolean; // 标记含分级编号的文本（商务要求、技术要求等），导出时 \n 转为换行
  shouldDeleteLine?: boolean; // 标记需要删除整行（如服务内容选择"不包含"）
  // 整段落文本替换（2026-12-02 金额文字模式）：金额句「人民币{{大写}}整（¥{{小写}}）（含税价）」
  // 的大写/括号/含税价等外文字在模板字面量里，占位符替换够不着——文字模式下计划侧给出整句
  // （如「2、最高限价：详见采购文件。」），渲染时把含 {{targetText}} 的整段重建为该句
  replaceWholeParagraph?: boolean;
  /** 按「段落拼接纯文本」定位整段重建（2026-12-08 折扣比例表头）：表头单元格文字被
   *  <w:br/> 拆成多个 run（如「投标报价」+换行+「（元）」），既非占位符也非单 run
   *  字面量——现有机制都够不着。此旗按段落 <w:t> 拼接文本精确匹配后整段重建为单文本
   *  （保留段落属性与首个 run 字体）。 */
  matchLiteralParagraph?: boolean;
  /** 按「段落内字面子串」跨 run 替换，保留段落格式与同行占位符（2026-12-14 文书口径）：
   *  单模板共用时按采购方式切换固定前缀（如招标「最高投标限价：人民币」、非招标「开启时间：」「开启地点：」）。 */
  matchLiteralSubstring?: boolean;
  shouldDeleteComprehensiveScoringTable?: boolean;
  // 综合评分法评审标准表注入（询比 v2：评审方法固定综合评分法）——
  // 克隆模板空行生成数据行并写合计，空数组/缺省=不注入
  scoringRows?: Array<{
    factor: string;
    score: string;
    criteria: string;
    note: string;
  }>;
};


// ── 时间类字段兜底引擎（2026-09-08）：前端 AI 生成/手动填写遗漏时，后端按业务规则推导，
// 消除「请填写XX时间」占位——所有采购方式的 plan builder 统一经过 applyTimeFallbacks ──

/** 加 N 个工作日（跳过周六日） */
function addWorkdays(from: Date, days: number): Date {
  const d = new Date(from);
  let added = 0;
  while (added < days) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return d;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
/** Date → 'YYYY年MM月DD日HH:MM'（与前端 aiPrompt 输出格式一致） */
function fmtZh(dt: Date, hh: number, mm: number): string {
  const d = new Date(dt);
  d.setHours(hh, mm, 0, 0);
  return `${d.getFullYear()}年${pad2(d.getMonth() + 1)}月${pad2(d.getDate())}日${pad2(hh)}:${pad2(mm)}`;
}

/** 时间类字段兜底（各字段空值才推导，已有值不覆盖） */
function applyTimeFallbacks<T extends Record<string, any>>(answers: T): T {
  const out = { ...answers } as Record<string, any>;
  const today = new Date();
  const empty = (k: string) => !String(out[k] ?? '').trim();

  // 封面时间：空 → 当前年月
  if (empty('coverDate')) out.coverDate = `${today.getFullYear()}年${pad2(today.getMonth() + 1)}月`;

  // 「文件获取时间」字段已删（2026-11-20 用户裁定，模板占位符同日移除）——开标类兜底
  // 锚点沿用原获取期缺省末端（今天+5工作日），再+3工作日
  const acquireEnd = addWorkdays(today, 5);

  // 响应/递交/开标类截止时间：空 → 锚点+3工作日 14:00（单一直接来源为 09:00）
  if (empty('responseDeadline')) out.responseDeadline = fmtZh(addWorkdays(acquireEnd, 3), 14, 0);
  if (empty('responseSubmissionTime')) out.responseSubmissionTime = fmtZh(addWorkdays(acquireEnd, 3), 14, 0);
  if (empty('submissionAndNegotiationTime')) out.submissionAndNegotiationTime = fmtZh(addWorkdays(acquireEnd, 3), 9, 0);
  if (empty('bidOpeningTime')) out.bidOpeningTime = fmtZh(addWorkdays(acquireEnd, 3), 14, 0);
  return out as T;
}

export function buildCompetitiveNegotiationReplacementPlan(
  answers: CompetitiveNegotiationAnswers,
): TemplateReplacement[] {
  answers = applyTimeFallbacks(answers);
  // 综合评分法评分行（2026-11-24 用户裁定：谈判也固定综合评分法）——
  // 2026-12-01 一体化：草稿/PMI 权威快照统一经 shared 归一后渲染（旧四列懒迁移、
  // v2 直用、畸形拒识；类目前缀/通过制/得分点圈号同口径），空快照不注入
  const negScoringRows = scoringSnapshotToDocxRows(
    draftScoringToSnapshot((answers as Record<string, unknown>).scoringItems),
  );
  // Handle quotation letter - could be text or table
  // 2026-09-09 拍板：优先表格——未显式选择且无文字存量时默认表格模式
  const isQuotationText = resolveQuotationMode(answers) !== 'table';
  let quotationReplacement: TemplateReplacement;
  if (!isQuotationText && (answers.quotationLetterTable || defaultQuotationTable())) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isTable: true,
      tableXml: tableDataToWordXml(answers.quotationLetterTable || defaultQuotationTable()),
    };
  } else if (answers.quotationLetter && answers.quotationLetter.trim()) {
    // 文本模式的报价函，使用格式化段落
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isFormattedText: true,
      formattedTextXml: quotationTextToXml(answers.quotationLetter),
    };
  } else {
    quotationReplacement = {
      targetText: '报价表',
      ...buildReplacement('报价表', answers.quotationLetter),
    };
  }

  // Handle submission requirements - empty if type is "none"
  const submissionRequirementsValue =
    answers.submissionRequirementsType === 'none'
      ? ''
      : normalizeSubmissionRequirements(answers.submissionRequirements);

  // Handle contract subcontracting - checkbox format
  // ☐ = empty checkbox, ☑ = checked checkbox
  const contractSubcontracting1 =
    answers.contractSubcontractingType === 'none' ? '☑' : '☐';
  const contractSubcontracting2 =
    answers.contractSubcontractingType === 'allow' ? '☑' : '☐';
  const contractSubcontracting3 =
    answers.contractSubcontractingType === 'allow'
      ? answers.contractSubcontracting
      : '/';

  // 项目概况和采购内容、提交成果要求、商务要求、技术要求：内容替换，保留模板格式
  const projectOverviewReplacement: TemplateReplacement = {
    targetText: '项目概况和采购内容',
    ...buildReplacement('项目概况和采购内容', answers.projectOverview),
    isHierarchicalText: true,
  };

  const projectOverviewAliasReplacement: TemplateReplacement = {
    targetText: '项目概述及采购内容',
    ...buildReplacement('项目概述及采购内容', answers.projectOverview),
    isHierarchicalText: true,
  };

  const submissionRequirementsReplacement: TemplateReplacement = {
    targetText: '提交成果要求',
    ...buildReplacement('提交成果要求', submissionRequirementsValue, true),
    shouldDeleteLine: answers.submissionRequirementsType === 'none',
  };

  const businessRequirementsReplacement: TemplateReplacement = {
    targetText: '商务要求',
    ...buildReplacement('商务要求', answers.businessRequirements),
    isHierarchicalText: true,
  };

  const technicalRequirementsReplacement: TemplateReplacement = {
    targetText: '技术要求',
    ...buildReplacement('技术要求', answers.technicalRequirements),
    isHierarchicalText: true,
  };

  return [

    // 综合评分法评标标准（2026-11-24 用户裁定）：谈判评审办法固定综合评分法——
    // scoringRows 非空时注入 docx 第三章「综合评分法评审标准」表
    ...(negScoringRows.length
      ? [{ targetText: '综合评分法评审标准', replacementText: '', highlight: false, scoringRows: negScoringRows } as TemplateReplacement]
      : []),    {
      targetText: '项目名称',
      ...buildReplacement('项目名称', answers.projectName),
    },
    {
      targetText: '封面时间',
      ...buildReplacement('封面时间', formatDateToChinese(answers.coverDate)),
    },
    {
      ...projectOverviewReplacement,
    },
    {
      ...projectOverviewAliasReplacement,
    },
    {
      targetText: '采购内容',
      ...buildReplacement('采购内容', answers.procurementContent),
      isHierarchicalText: true,
    },
    {
      targetText: '最高限价',
      ...buildReplacement('最高限价', answers.maxPrice),
    },
    {
      ...submissionRequirementsReplacement,
    },
    {
      targetText: '特定资格要求',
      ...buildReplacement('特定资格要求', answers.qualificationRequirements),
      isHierarchicalText: true,
    },
    {
      // 模板时间行已改「开启时间：{{开标时间}}」（2026-12-16，与中标、流标公告同口径）——
      // 占位符名不动，未填提示随节名出「请填写开启时间」
      targetText: '开标时间',
      ...buildReplacement('开启时间', answers.responseDeadline),
    },
    // 开启地点/联系人地址（2026-10-09 占位符化）：留空即空（2026-10-10 用户裁定：未维护不编造）
    { targetText: '开标地点', ...buildReplacement('开启地点', answers.bidOpeningPlace ?? '', true) },
    { targetText: '联系人地址', ...buildReplacement('联系人地址', answers.contactAddress ?? '', true) },
    {
      targetText: '联系人',
      ...buildReplacement('联系人', answers.contactName),
    },
    {
      targetText: '联系电话',
      ...buildReplacement('联系电话', answers.contactPhone),
    },
    {
      targetText: '联系邮箱',
      ...buildReplacement('联系邮箱', answers.contactEmail),
    },
    {
      targetText: '合同分包1',
      replacementText: contractSubcontracting1,
      highlight: false,
    },
    {
      targetText: '合同分包2',
      replacementText: contractSubcontracting2,
      highlight: false,
    },
    {
      targetText: '合同分包3',
      replacementText: contractSubcontracting3,
      highlight: false,
    },
    {
      targetText: '是否组织现场踏勘',
      ...buildReplacement('是否组织现场踏勘', answers.siteSurvey),
    },
    businessRequirementsReplacement,
    technicalRequirementsReplacement,
    quotationReplacement,
  ];
}

export function buildSingleSourceReplacementPlan(
  answers: SingleSourceAnswers,
): TemplateReplacement[] {
  answers = applyTimeFallbacks(answers);
  // Handle quotation letter - could be text or table
  // 2026-09-09 拍板：优先表格——未显式选择且无文字存量时默认表格模式
  const isQuotationText = resolveQuotationMode(answers) !== 'table';
  let quotationReplacement: TemplateReplacement;
  if (!isQuotationText && (answers.quotationLetterTable || defaultQuotationTable())) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isTable: true,
      tableXml: tableDataToWordXml(answers.quotationLetterTable || defaultQuotationTable()),
    };
  } else if (answers.quotationLetter && answers.quotationLetter.trim()) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isFormattedText: true,
      formattedTextXml: quotationTextToXml(answers.quotationLetter),
    };
  } else {
    quotationReplacement = {
      targetText: '报价表',
      ...buildReplacement('报价表', answers.quotationLetter),
    };
  }

  // 采购要求：内容替换，保留模板格式；空值时按采购内容生成通用要求要点（不再留「请填写采购要求」占位）
  const fallbackRequirements = [
    '1、供应商须按采购内容完整供货，产品质量符合国家现行标准及行业规范，并随货提供合格证明文件。',
    '2、供货周期：合同签订后按合同约定时间完成供货，供应商负责运输、安装调试及操作培训。',
    '3、验收方式：货到后由采购人按采购内容组织验收，验收合格后方可办理结算。',
    '4、质保要求：整机质保期不低于12个月，质保期内出现质量问题的，供应商负责免费维修或更换。',
  ].join('\n');
  const procurementRequirementsReplacement: TemplateReplacement = {
    targetText: '采购要求',
    ...buildReplacement('采购要求', answers.procurementRequirements?.trim() || fallbackRequirements),
    isHierarchicalText: true,
  };

  return [
    {
      targetText: '项目名称',
      ...buildReplacement('项目名称', answers.projectName),
    },
    {
      targetText: '封面时间',
      ...buildReplacement('封面时间', formatDateToChinese(answers.coverDate)),
    },
    {
      targetText: '供应商名称',
      ...buildReplacement('供应商名称', answers.supplierName),
    },
    {
      targetText: '项目预算价格',
      ...buildReplacement('项目预算价格', answers.projectBudget),
    },
    {
      targetText: '项目完成期限',
      ...buildReplacement('项目完成期限', answers.projectDuration),
    },
    {
      targetText: '采购文件售价',
      // 电子采购文件免费提供：售价缺失时兜底 0，不再留「请填写采购文件售价」占位
      ...buildReplacement('采购文件售价', answers.documentPrice || '0'),
    },
    {
      // 模板时间行最终版为「1．商谈时间：{{开标时间}}。」（2026-12-14 ZJ-12 先改「递交截止及商谈时间」，
      // 2026-12-16 最终版 0dfad316d 改「商谈时间」，基线第 8 节直接采购与谈判采购区隔）——
      // 占位符名不动，未填提示出「请填写商谈时间」
      targetText: '开标时间',
      ...buildReplacement(
        '商谈时间',
        answers.submissionAndNegotiationTime,
      ),
    },
    {
      targetText: '联系人',
      ...buildReplacement('联系人', answers.contactName),
    },
    {
      targetText: '联系邮箱',
      ...buildReplacement('联系邮箱', answers.contactEmail),
    },
    {
      targetText: '联系电话',
      ...buildReplacement('联系电话', answers.contactPhone),
    },
    // 商谈地点/联系人地址（占位符化）：留空即空（模板「递交和商谈地点」「商谈地点」）
    { targetText: '开标地点', ...buildReplacement('商谈地点', answers.bidOpeningPlace ?? '', true) },
    { targetText: '联系人地址', ...buildReplacement('联系人地址', answers.contactAddress ?? '', true) },
    // 服务内容: 选择"不包含"时导出为空字符串并删除该行
    {
      targetText: '服务内容',
      ...buildReplacement(
        '服务内容',
        answers.serviceContent === '' ? '' : answers.serviceContent,
        true,
      ),
      shouldDeleteLine: answers.serviceContent === '',
    },
    {
      targetText: '采购内容',
      ...buildReplacement('采购内容', answers.procurementContent),
      isHierarchicalText: true,
    },
    procurementRequirementsReplacement,
    quotationReplacement,
  ];
}

export function buildInquiryPurchaseReplacementPlan(
  answers: InquiryPurchaseAnswers,
): TemplateReplacement[] {
  answers = applyTimeFallbacks(answers);
  // Handle quotation letter - could be text or table
  // 2026-09-09 拍板：优先表格——未显式选择且无文字存量时默认表格模式
  const isQuotationText = resolveQuotationMode(answers) !== 'table';
  let quotationReplacement: TemplateReplacement;
  if (!isQuotationText && (answers.quotationLetterTable || defaultQuotationTable())) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isTable: true,
      tableXml: tableDataToWordXml(answers.quotationLetterTable || defaultQuotationTable()),
    };
  } else if (answers.quotationLetter && answers.quotationLetter.trim()) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isFormattedText: true,
      formattedTextXml: quotationTextToXml(answers.quotationLetter),
    };
  } else {
    quotationReplacement = {
      targetText: '报价表',
      ...buildReplacement('报价表', answers.quotationLetter),
    };
  }

  // Handle consortium form - checkbox format
  // ☐ = empty checkbox, ☑ = checked checkbox
  const consortiumForm1 = answers.consortiumFormType === 'accept' ? '☑' : '☐';
  const consortiumForm2 = answers.consortiumFormType === 'reject' ? '☑' : '☐';
  const consortiumFormValue =
    answers.consortiumFormType === 'accept' ? answers.consortiumForm : '/';

  // Handle contract subcontracting - checkbox format
  const contractSubcontracting1 =
    answers.contractSubcontractingType === 'none' ? '☑' : '☐';
  const contractSubcontracting2 =
    answers.contractSubcontractingType === 'allow' ? '☑' : '☐';
  const contractSubcontracting3 =
    answers.contractSubcontractingType === 'allow'
      ? answers.contractSubcontracting
      : '/';

  // Handle response deposit
  const isCollectingDeposit = answers.responseDepositType === 'collect';
  const deposit1 = isCollectingDeposit ? '☐' : '☑';
  const deposit2 = isCollectingDeposit ? '☑' : '☐';
  const deposit3 = isCollectingDeposit ? answers.responseDepositAmount : '';
  const deposit4 = isCollectingDeposit
    ? numberToChineseUppercase(answers.responseDepositAmount)
    : '';

  // Deposit form checkboxes
  const deposit5 = selectedDepositForms(answers.responseDepositForm).includes('cash') ? '☑' : '☐';
  const deposit6 =
    selectedDepositForms(answers.responseDepositForm).includes('cash')
      ? answers.responseDepositBankInfo
      : '/';
  const deposit7 = selectedDepositForms(answers.responseDepositForm).includes('bank_guarantee') ? '☑' : '☐';
  const deposit8 =
    selectedDepositForms(answers.responseDepositForm).includes('guarantee_institution') ? '☑' : '☐';
  const deposit9 = selectedDepositForms(answers.responseDepositForm).includes('insurance') ? '☑' : '☐';
  const deposit10 = selectedDepositForms(answers.responseDepositForm).includes('other') ? '☑' : '☐';
  const deposit11 =
    selectedDepositForms(answers.responseDepositForm).includes('other')
      ? answers.responseDepositOtherForm
      : '/';

  // Other requirement（2026-10-29 裁定：前端去「无/有」选择器、纯输入框默认 "/"）——
  // 值非空用值，否则 "/"（与竞价同口径）
  const deposit12 = answers.responseDepositOtherRequirement?.trim()
    ? answers.responseDepositOtherRequirement
    : '/';

  // Non-refund situation
  const deposit13 =
    !isCollectingDeposit || answers.responseDepositNonRefundType === 'none'
      ? '☑'
      : '☐';
  const deposit14 =
    isCollectingDeposit && answers.responseDepositNonRefundType === 'have'
      ? '☑'
      : '☐';
  const deposit15 =
    isCollectingDeposit && answers.responseDepositNonRefundType === 'have'
      ? answers.responseDepositNonRefundContent
      : '/';

  // Handle performance deposit
  const isCollectingPerformanceDeposit =
    answers.performanceDepositType === 'collect';
  const perf1 = isCollectingPerformanceDeposit ? '☐' : '☑';
  const perf2 = isCollectingPerformanceDeposit ? '☑' : '☐';
  const perf3 = isCollectingPerformanceDeposit
    ? answers.performanceDepositAmount
    : '';

  // Performance deposit form checkboxes
  const perf4 = selectedDepositForms(answers.performanceDepositForm).includes('cash') ? '☑' : '☐';
  const perf5 = selectedDepositForms(answers.performanceDepositForm).includes('bank_guarantee') ? '☑' : '☐';
  const perf6 =
    selectedDepositForms(answers.performanceDepositForm).includes('guarantee_institution') ? '☑' : '☐';
  const perf7 = selectedDepositForms(answers.performanceDepositForm).includes('insurance') ? '☑' : '☐';
  const perf8 = selectedDepositForms(answers.performanceDepositForm).includes('other') ? '☑' : '☐';
  const perf9 =
    selectedDepositForms(answers.performanceDepositForm).includes('other')
      ? answers.performanceDepositOtherForm
      : '/';

  // Handle submission requirements - empty if type is "none"
  const submissionRequirementsValue =
    answers.submissionRequirementsType === 'none'
      ? ''
      : normalizeSubmissionRequirements(answers.submissionRequirements);
  const submissionRequirementsReplacement: TemplateReplacement = {
    targetText: '提交成果要求',
    ...buildReplacement('提交成果要求', submissionRequirementsValue, true),
    shouldDeleteLine: answers.submissionRequirementsType === 'none',
  };

  const projectOverviewReplacement: TemplateReplacement = {
    targetText: '项目概况和采购内容',
    ...buildReplacement('项目概况和采购内容', answers.projectOverview),
    isHierarchicalText: true,
  };

  const qualificationRequirementsReplacement: TemplateReplacement = {
    targetText: '特定资质要求',
    ...buildReplacement('特定资质要求', answers.qualificationRequirements),
    isHierarchicalText: true,
  };

  const businessRequirementsReplacement: TemplateReplacement = {
    targetText: '商务要求',
    ...buildReplacement('商务要求', answers.businessRequirements),
    isHierarchicalText: true,
  };

  const technicalRequirementsReplacement: TemplateReplacement = {
    targetText: '技术要求',
    ...buildReplacement('技术要求', answers.technicalRequirements),
    isHierarchicalText: true,
  };

  // 综合评分法评审标准（2026-10-29 模板 v2：评审方法固定综合评分法）——
  // 评分行注入 docx「六、综合评分法评审标准」表；空行不注入（表格原样，前端闸门负责拦截）
  // 2026-12-01 一体化：草稿/PMI 权威快照统一经 shared 归一后渲染（旧四列懒迁移、
  // v2 直用、畸形拒识——DTO 对 answers 内部字段零校验，畸形行跳过而非 500）
  const scoringRows = scoringSnapshotToDocxRows(
    draftScoringToSnapshot((answers as Record<string, unknown>).scoringItems),
  );
  const scoringReplacement: TemplateReplacement = {
    targetText: '综合评分法评审标准',
    replacementText: '',
    highlight: false,
    ...(scoringRows.length ? { scoringRows } : {}),
  };

  return [
    {
      targetText: '项目名称',
      ...buildReplacement('项目名称', answers.projectName),
    },
    {
      targetText: '封面时间',
      ...buildReplacement('封面时间', formatDateToChinese(answers.coverDate)),
    },
    projectOverviewReplacement,
    {
      targetText: '最高限价',
      ...buildReplacement('最高限价', answers.maxPrice),
    },
    submissionRequirementsReplacement,
    qualificationRequirementsReplacement,
    {
      targetText: '特定资格要求',
      ...buildReplacement('特定资格要求', answers.qualificationRequirements),
      isHierarchicalText: true,
    },
    {
      targetText: '联合体形式1',
      replacementText: consortiumForm1,
      highlight: false,
    },
    {
      targetText: '联合体形式2',
      replacementText: consortiumForm2,
      highlight: false,
    },
    {
      targetText: '联合体形式要求',
      replacementText: consortiumFormValue,
      highlight: false,
    },
    {
      targetText: '采购文件售价',
      // 电子采购文件免费提供：售价缺失时兜底 0（与竞价同口径）
      ...buildReplacement('采购文件售价', answers.documentPrice || '0'),
    },
    {
      // 开启时间（与竞价同口径：datetime 选择，存中文格式；模板时间行已改「开启时间：」）——
      // 占位符名不动，未填提示出「请填写开启时间」
      targetText: '开标时间',
      ...buildReplacement('开启时间', answers.responseSubmissionTime),
    },
    { targetText: '开标地点', ...buildReplacement('开启地点', answers.bidOpeningPlace ?? '', true) },
    { targetText: '联系人地址', ...buildReplacement('联系人地址', answers.contactAddress ?? '', true) },
    {
      targetText: '联系人',
      ...buildReplacement('联系人', answers.contactName),
    },
    {
      targetText: '联系电话',
      ...buildReplacement('联系电话', answers.contactPhone),
    },
    {
      targetText: '联系邮箱',
      ...buildReplacement('联系邮箱', answers.contactEmail),
    },
    // Response deposit placeholders
    { targetText: '响应保证金1', replacementText: deposit1, highlight: false },
    { targetText: '响应保证金2', replacementText: deposit2, highlight: false },
    { targetText: '响应保证金3', replacementText: deposit3, highlight: false },
    { targetText: '响应保证金4', replacementText: deposit4, highlight: false },
    { targetText: '响应保证金5', replacementText: deposit5, highlight: false },
    { targetText: '响应保证金6', replacementText: deposit6, highlight: false },
    { targetText: '响应保证金7', replacementText: deposit7, highlight: false },
    { targetText: '响应保证金8', replacementText: deposit8, highlight: false },
    { targetText: '响应保证金9', replacementText: deposit9, highlight: false },
    {
      targetText: '响应保证金10',
      replacementText: deposit10,
      highlight: false,
    },
    {
      targetText: '响应保证金11',
      replacementText: deposit11,
      highlight: false,
    },
    {
      targetText: '响应保证金12',
      replacementText: deposit12,
      highlight: false,
    },
    {
      targetText: '响应保证金13',
      replacementText: deposit13,
      highlight: false,
    },
    {
      targetText: '响应保证金14',
      replacementText: deposit14,
      highlight: false,
    },
    {
      targetText: '响应保证金15',
      replacementText: deposit15,
      highlight: false,
    },
    // Performance deposit placeholders
    { targetText: '履约保证金1', replacementText: perf1, highlight: false },
    { targetText: '履约保证金2', replacementText: perf2, highlight: false },
    { targetText: '履约保证金3', replacementText: perf3, highlight: false },
    { targetText: '履约保证金4', replacementText: perf4, highlight: false },
    { targetText: '履约保证金5', replacementText: perf5, highlight: false },
    { targetText: '履约保证金6', replacementText: perf6, highlight: false },
    { targetText: '履约保证金7', replacementText: perf7, highlight: false },
    { targetText: '履约保证金8', replacementText: perf8, highlight: false },
    { targetText: '履约保证金9', replacementText: perf9, highlight: false },
    // 履约保证金开户银行／账号（2026-12-16 占位符化）：现金形式才填，留空即空（与联系人地址同款）
    { targetText: '履约保证金开户银行', ...buildReplacement('履约保证金开户银行', answers.performanceDepositBankName ?? '', true) },
    { targetText: '履约保证金账号', ...buildReplacement('履约保证金账号', answers.performanceDepositAccountNo ?? '', true) },
    // 合同分包
    {
      targetText: '合同分包1',
      replacementText: contractSubcontracting1,
      highlight: false,
    },
    {
      targetText: '合同分包2',
      replacementText: contractSubcontracting2,
      highlight: false,
    },
    {
      targetText: '合同分包3',
      replacementText: contractSubcontracting3,
      highlight: false,
    },
    {
      targetText: '是否组织现场踏勘',
      ...buildReplacement('是否组织现场踏勘', answers.siteSurvey),
    },
    {
      targetText: '副本份数',
      ...buildReplacement('副本份数', answers.copyCount),
    },
    scoringReplacement,
    businessRequirementsReplacement,
    technicalRequirementsReplacement,
    quotationReplacement,
  ];
}

export function buildInternalBiddingReplacementPlan(
  answers: InternalBiddingAnswers,
  // 竞价／邀请招标／公开招标共用本计划（2026-12-16）：时间／地点行的未填提示按方式出词——
  // 竞价模板已改「开启时间／开启地点」，招标两份仍是「开标时间／开标地点」。缺省沿用招标口径
  // （直调测试与存量调用不带方式，行为不变）
  opts: { tenderType?: string } = {},
): TemplateReplacement[] {
  const isOpening = opts.tenderType === 'INTERNAL_BIDDING';
  const openTimeLabel = isOpening ? '开启时间' : '开标时间';
  const openPlaceLabel = isOpening ? '开启地点' : '开标地点';
  answers = applyTimeFallbacks(answers);
  // 综合评分法评分行——2026-12-01 一体化：草稿/PMI 权威快照统一经 shared 归一后渲染
  // （旧四列懒迁移、v2 直用、畸形拒识跳过而非 500——与询比同口径）；竞价无快照即空、不注入
  const internalScoringRows = scoringSnapshotToDocxRows(
    draftScoringToSnapshot((answers as Record<string, unknown>).scoringItems),
  );
  // Handle quotation letter - could be text or table
  // 2026-09-09 拍板：优先表格——未显式选择且无文字存量时默认表格模式
  const isQuotationText = resolveQuotationMode(answers) !== 'table';
  let quotationReplacement: TemplateReplacement;
  if (!isQuotationText && (answers.quotationLetterTable || defaultQuotationTable())) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isTable: true,
      tableXml: tableDataToWordXml(answers.quotationLetterTable || defaultQuotationTable()),
    };
  } else if (answers.quotationLetter && answers.quotationLetter.trim()) {
    quotationReplacement = {
      targetText: '报价表',
      replacementText: '',
      highlight: false,
      isFormattedText: true,
      formattedTextXml: quotationTextToXml(answers.quotationLetter),
    };
  } else {
    quotationReplacement = {
      targetText: '报价表',
      ...buildReplacement('报价表', answers.quotationLetter),
    };
  }

  // Handle consortium form - checkbox format
  // ☐ = empty checkbox, ☑ = checked checkbox
  const consortiumForm1 = answers.consortiumFormType === 'accept' ? '☑' : '☐';
  const consortiumForm2 = answers.consortiumFormType === 'reject' ? '☑' : '☐';
  const consortiumFormValue =
    answers.consortiumFormType === 'accept' ? answers.consortiumForm : '/';

  // Handle contract subcontracting - checkbox format
  const contractSubcontracting1 =
    answers.contractSubcontractingType === 'none' ? '☑' : '☐';
  const contractSubcontracting2 =
    answers.contractSubcontractingType === 'allow' ? '☑' : '☐';
  const contractSubcontracting3 =
    answers.contractSubcontractingType === 'allow'
      ? answers.contractSubcontracting
      : '/';

  // Handle response deposit
  const isCollectingDeposit = answers.responseDepositType === 'collect';
  const deposit1 = isCollectingDeposit ? '☐' : '☑';
  const deposit2 = isCollectingDeposit ? '☑' : '☐';
  const deposit3 = isCollectingDeposit ? answers.responseDepositAmount : '';
  const deposit4 = isCollectingDeposit
    ? numberToChineseUppercase(answers.responseDepositAmount)
    : '';

  // Deposit form checkboxes
  const deposit5 = selectedDepositForms(answers.responseDepositForm).includes('cash') ? '☑' : '☐';
  const deposit6 =
    selectedDepositForms(answers.responseDepositForm).includes('cash')
      ? answers.responseDepositBankInfo
      : '/';
  const deposit7 = selectedDepositForms(answers.responseDepositForm).includes('bank_guarantee') ? '☑' : '☐';
  const deposit8 =
    selectedDepositForms(answers.responseDepositForm).includes('guarantee_institution') ? '☑' : '☐';
  const deposit9 = selectedDepositForms(answers.responseDepositForm).includes('insurance') ? '☑' : '☐';
  const deposit10 = selectedDepositForms(answers.responseDepositForm).includes('other') ? '☑' : '☐';
  const deposit11 =
    selectedDepositForms(answers.responseDepositForm).includes('other')
      ? answers.responseDepositOtherForm
      : '/';

  // Other requirement（2026-10-29 裁定：前端去「无/有」选择器、纯输入框默认 "/"）——
  // 值非空用值，否则 "/"；responseDepositOtherRequirementType 不再消费（存量草稿兼容保留字段）
  const deposit12 = answers.responseDepositOtherRequirement?.trim()
    ? answers.responseDepositOtherRequirement
    : '/';

  // Non-refund situation
  // If not collecting deposit: deposit13=☑, deposit14=☐, deposit15=/
  // If collecting and no non-refund: deposit13=☑, deposit14=☐, deposit15=/
  // If collecting and has non-refund: deposit13=☐, deposit14=☑, deposit15=content
  const deposit13 =
    !isCollectingDeposit || answers.responseDepositNonRefundType === 'none'
      ? '☑'
      : '☐';
  const deposit14 =
    isCollectingDeposit && answers.responseDepositNonRefundType === 'have'
      ? '☑'
      : '☐';
  const deposit15 =
    isCollectingDeposit && answers.responseDepositNonRefundType === 'have'
      ? answers.responseDepositNonRefundContent
      : '/';

  // Handle performance deposit
  const isCollectingPerformanceDeposit =
    answers.performanceDepositType === 'collect';
  const perf1 = isCollectingPerformanceDeposit ? '☐' : '☑';
  const perf2 = isCollectingPerformanceDeposit ? '☑' : '☐';
  const perf3 = isCollectingPerformanceDeposit
    ? answers.performanceDepositAmount
    : '';

  // Performance deposit form checkboxes
  const perf4 = selectedDepositForms(answers.performanceDepositForm).includes('cash') ? '☑' : '☐';
  const perf5 = selectedDepositForms(answers.performanceDepositForm).includes('bank_guarantee') ? '☑' : '☐';
  const perf6 =
    selectedDepositForms(answers.performanceDepositForm).includes('guarantee_institution') ? '☑' : '☐';
  const perf7 = selectedDepositForms(answers.performanceDepositForm).includes('insurance') ? '☑' : '☐';
  const perf8 = selectedDepositForms(answers.performanceDepositForm).includes('other') ? '☑' : '☐';
  const perf9 =
    selectedDepositForms(answers.performanceDepositForm).includes('other')
      ? answers.performanceDepositOtherForm
      : '/';

  // Handle evaluation method
  const evalMethod1 = answers.evaluationMethod === '综合评分法' ? '☑' : '☐';
  const evalMethod2 = answers.evaluationMethod === '最低评标价法' ? '☑' : '☐';

  // Handle submission requirements - empty if type is "none"
  const submissionRequirementsValue =
    answers.submissionRequirementsType === 'none'
      ? ''
      : normalizeSubmissionRequirements(answers.submissionRequirements);
  const submissionRequirementsReplacement: TemplateReplacement = {
    targetText: '提交成果要求',
    ...buildReplacement('提交成果要求', submissionRequirementsValue, true),
    shouldDeleteLine: answers.submissionRequirementsType === 'none',
  };

  const projectOverviewReplacement: TemplateReplacement = {
    targetText: '项目概况和采购内容',
    ...buildReplacement('项目概况和采购内容', answers.projectOverview),
    isHierarchicalText: true,
  };

  const procurementContentReplacement: TemplateReplacement = {
    targetText: '采购内容',
    ...buildReplacement('采购内容', answers.procurementContent),
    isHierarchicalText: true,
  };

  const qualificationRequirementsReplacement: TemplateReplacement = {
    targetText: '特定资质要求',
    ...buildReplacement('特定资质要求', answers.qualificationRequirements),
    isHierarchicalText: true,
  };

  const businessRequirementsReplacement: TemplateReplacement = {
    targetText: '商务要求',
    ...buildReplacement('商务要求', answers.businessRequirements),
    isHierarchicalText: true,
  };

  const technicalRequirementsReplacement: TemplateReplacement = {
    targetText: '技术要求',
    ...buildReplacement('技术要求', answers.technicalRequirements),
    isHierarchicalText: true,
  };

  return [
    {
      targetText: '项目名称',
      ...buildReplacement('项目名称', answers.projectName),
    },
    {
      targetText: '封面时间',
      ...buildReplacement('封面时间', formatDateToChinese(answers.coverDate)),
    },
    projectOverviewReplacement,
    {
      targetText: '项目概述及采购内容',
      ...buildReplacement('项目概述及采购内容', answers.projectOverview),
      isHierarchicalText: true,
    },
    procurementContentReplacement,
    {
      targetText: '最高限价',
      ...buildReplacement('最高限价', answers.maxPrice),
    },
    submissionRequirementsReplacement,
    qualificationRequirementsReplacement,
    {
      targetText: '特定资格要求',
      ...buildReplacement('特定资格要求', answers.qualificationRequirements),
      isHierarchicalText: true,
    },
    {
      targetText: '联合体形式1',
      replacementText: consortiumForm1,
      highlight: false,
    },
    {
      targetText: '联合体形式2',
      replacementText: consortiumForm2,
      highlight: false,
    },
    {
      targetText: '联合体形式要求',
      replacementText: consortiumFormValue,
      highlight: false,
    },
    {
      targetText: '采购文件售价',
      // 电子采购文件免费提供：售价缺失时兜底 0，不再留「请填写采购文件售价」占位
      ...buildReplacement('采购文件售价', answers.documentPrice || '0'),
    },
    {
      // 占位符名不动（{{开标时间}}）；未填提示按方式出词——竞价「开启时间」、招标「开标时间」
      targetText: '开标时间',
      ...buildReplacement(openTimeLabel, answers.responseSubmissionTime),
    },
    // 地点/联系人地址（占位符化）：留空即空（竞价／邀请招标／公开招标共用本计划）
    { targetText: '开标地点', ...buildReplacement(openPlaceLabel, answers.bidOpeningPlace ?? '', true) },
    { targetText: '联系人地址', ...buildReplacement('联系人地址', answers.contactAddress ?? '', true) },
    {
      targetText: '联系人',
      ...buildReplacement('联系人', answers.contactName),
    },
    {
      targetText: '联系电话',
      ...buildReplacement('联系电话', answers.contactPhone),
    },
    {
      targetText: '联系邮箱',
      ...buildReplacement('联系邮箱', answers.contactEmail),
    },
    // Response deposit placeholders
    { targetText: '响应保证金1', replacementText: deposit1, highlight: false },
    { targetText: '响应保证金2', replacementText: deposit2, highlight: false },
    { targetText: '响应保证金3', replacementText: deposit3, highlight: false },
    { targetText: '响应保证金4', replacementText: deposit4, highlight: false },
    { targetText: '响应保证金5', replacementText: deposit5, highlight: false },
    { targetText: '响应保证金6', replacementText: deposit6, highlight: false },
    { targetText: '响应保证金7', replacementText: deposit7, highlight: false },
    { targetText: '响应保证金8', replacementText: deposit8, highlight: false },
    { targetText: '响应保证金9', replacementText: deposit9, highlight: false },
    {
      targetText: '响应保证金10',
      replacementText: deposit10,
      highlight: false,
    },
    {
      targetText: '响应保证金11',
      replacementText: deposit11,
      highlight: false,
    },
    {
      targetText: '响应保证金12',
      replacementText: deposit12,
      highlight: false,
    },
    {
      targetText: '响应保证金13',
      replacementText: deposit13,
      highlight: false,
    },
    {
      targetText: '响应保证金14',
      replacementText: deposit14,
      highlight: false,
    },
    {
      targetText: '响应保证金15',
      replacementText: deposit15,
      highlight: false,
    },
    // Performance deposit placeholders
    { targetText: '履约保证金1', replacementText: perf1, highlight: false },
    { targetText: '履约保证金2', replacementText: perf2, highlight: false },
    { targetText: '履约保证金3', replacementText: perf3, highlight: false },
    { targetText: '履约保证金4', replacementText: perf4, highlight: false },
    { targetText: '履约保证金5', replacementText: perf5, highlight: false },
    { targetText: '履约保证金6', replacementText: perf6, highlight: false },
    { targetText: '履约保证金7', replacementText: perf7, highlight: false },
    { targetText: '履约保证金8', replacementText: perf8, highlight: false },
    { targetText: '履约保证金9', replacementText: perf9, highlight: false },
    // 履约保证金开户银行／账号（2026-12-16 占位符化）：现金形式才填，留空即空（与联系人地址同款）
    { targetText: '履约保证金开户银行', ...buildReplacement('履约保证金开户银行', answers.performanceDepositBankName ?? '', true) },
    { targetText: '履约保证金账号', ...buildReplacement('履约保证金账号', answers.performanceDepositAccountNo ?? '', true) },
    // Evaluation method placeholders
    { targetText: '评标方法1', replacementText: evalMethod1, highlight: false },
    { targetText: '评标方法2', replacementText: evalMethod2, highlight: false },
    // 综合评分法评标标准（2026-11-24 用户裁定：邀请/公开招标评标方法固定综合评分法）——
    // 评分行注入 docx「六、综合评分法评标标准」表（fillScoringStandardTable 标题正则兼容
    // 评审/评标两形态）；竞价（INTERNAL_BIDDING）无 scoringItems → 空不注入、表格原样
    ...(internalScoringRows.length
      ? [{ targetText: '综合评分法评审标准', replacementText: '', highlight: false, scoringRows: internalScoringRows } as TemplateReplacement]
      : []),
    {
      targetText: '评标委员会人数',
      ...buildReplacement('评标委员会人数', answers.evaluationCommitteeCount ?? ''),
    },
    {
      targetText: '合同分包1',
      replacementText: contractSubcontracting1,
      highlight: false,
    },
    {
      targetText: '合同分包2',
      replacementText: contractSubcontracting2,
      highlight: false,
    },
    {
      targetText: '合同分包3',
      replacementText: contractSubcontracting3,
      highlight: false,
    },
    {
      targetText: '是否组织现场踏勘',
      ...buildReplacement('是否组织现场踏勘', answers.siteSurvey),
    },
    {
      targetText: '副本份数',
      ...buildReplacement('副本份数', answers.copyCount),
    },
    {
      targetText: '综合评分法评标标准',
      replacementText: '',
      highlight: false,
      shouldDeleteComprehensiveScoringTable:
        answers.evaluationMethod === '最低评标价法',
    },
    businessRequirementsReplacement,
    technicalRequirementsReplacement,
    quotationReplacement,
  ];
}

// ── 综合评分法评审标准表注入（询比 v2，2026-10-29）─────────────────────────
// 手法与 deleteComprehensiveScoringTable / adjustWinningBidTableRows 同源：
// 跨 run 拼接定位标题段 → 定位其后 <w:tbl> → 以模板自带空行为样板克隆数据行，
// 完整保留模板列宽（841/1460/912/3973/1228）、边框与字体（Times New Roman/宋体）。

const SCORING_ROW_RPR =
  '<w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="宋体" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:color w:val="000000" w:themeColor="text1"/></w:rPr>';

function scoringRunXml(text: string): string {
  if (!text) return '';
  const segments = text.split('\n').map((s) => s.trimEnd());
  const body = segments
    .map((seg) => `<w:t xml:space="preserve">${escapeXml(seg)}</w:t>`)
    .join('<w:br/>');
  return `<w:r>${SCORING_ROW_RPR}${body}</w:r>`;
}

/**
 * 向行 XML 的第 i 个段落 </w:p> 前插入文本 run。
 * cells[i] 为 null 表示跳过该段落（如合计行首格已有「合计」run）；空串=不插 run。
 */
function injectRunsIntoRow(rowXml: string, cells: Array<string | null>): string {
  let out = rowXml;
  let searchFrom = 0;
  for (const cell of cells) {
    const pEnd = out.indexOf('</w:p>', searchFrom);
    if (pEnd === -1) break;
    if (cell === null) {
      searchFrom = pEnd + 6;
      continue;
    }
    const run = scoringRunXml(cell);
    out = out.substring(0, pEnd) + run + out.substring(pEnd);
    searchFrom = pEnd + run.length + 6;
  }
  return out;
}

function fillScoringStandardTable(
  xml: string,
  rows: Array<{ factor: string; score: string; criteria: string; note: string }>,
): string {
  if (!rows.length) return xml;

  // 1. 跨 run 定位标题段（「六、」与正文常分属不同 run，raw grep 不可靠）
  const pStarts: number[] = [];
  const psRe = /<w:p\b/g;
  let pm: RegExpExecArray | null;
  while ((pm = psRe.exec(xml)) !== null) pStarts.push(pm.index);
  let headingEnd = -1;
  for (const pStart of pStarts) {
    const pEnd = xml.indexOf('</w:p>', pStart);
    if (pEnd === -1) break;
    const plain = [
      ...xml.substring(pStart, pEnd + 6).matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g),
    ]
      .map((x) => x[1])
      .join('');
    // 锚定整段（可带「六、」等编号前缀）——防正文引用（见《综合评分法评审标准》）误命中
    if (/^(?:[一二三四五六七八九十\d]+[、.．]?\s*)?综合评分法评[审标]标准\s*$/.test(plain)) {
      headingEnd = pEnd + 6;
      break;
    }
  }
  if (headingEnd < 0) return xml;

  // 2. 标题后、第四章前的评分表
  const tableStart = xml.indexOf('<w:tbl', headingEnd);
  const ch4 = xml.indexOf('第四章', headingEnd);
  if (tableStart === -1 || (ch4 !== -1 && ch4 < tableStart)) return xml;
  const tableEnd = xml.indexOf('</w:tbl>', tableStart);
  if (tableEnd === -1) return xml;
  const tbl = xml.substring(tableStart, tableEnd + 8);

  // 3. 行拆分：首行=表头；含「合计」行应为末行；中间无文本、无 gridSpan 的 5 格行=空行样板
  const rowRe = /<w:tr[ >][\s\S]*?<\/w:tr>/g;
  const rowMatches = [...tbl.matchAll(rowRe)];
  if (rowMatches.length < 3) return xml;
  const rowXmls = rowMatches.map((m) => m[0]);
  const plainOfRow = (r: string) =>
    [...r.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((x) => x[1]).join('');
  const totalIdx = rowXmls.findIndex((r) => plainOfRow(r).includes('合计'));
  if (totalIdx !== rowXmls.length - 1) return xml;
  let templateIdx = -1;
  for (let i = 1; i < rowXmls.length - 1; i++) {
    if (
      !plainOfRow(rowXmls[i]).trim() &&
      (rowXmls[i].match(/<w:tc>/g) ?? []).length === 5
    ) {
      templateIdx = i;
      break;
    }
  }
  if (templateIdx === -1) return xml;

  // 4. 生成数据行（序号自动 1..N）+ 合计（可解析分值求和，两位小数）
  const dataRows = rows.map((r, i) =>
    injectRunsIntoRow(rowXmls[templateIdx], [
      String(i + 1),
      r.factor,
      r.score,
      r.criteria,
      r.note,
    ]),
  );
  const sum = rows.reduce((acc, r) => {
    const n = parseFloat(r.score);
    return Number.isNaN(n) ? acc : acc + n;
  }, 0);
  const hasSum = rows.some((r) => !Number.isNaN(parseFloat(r.score)));
  const sumText = hasSum
    ? Number.isInteger(sum)
      ? String(sum)
      : String(Math.round(sum * 100) / 100)
    : '';
  const totalRow = sumText
    ? injectRunsIntoRow(rowXmls[totalIdx], [null, sumText, null])
    : rowXmls[totalIdx];

  // 5. 重组：tblPr/tblGrid + 表头 + 数据行 + 合计（模板空行全部丢弃）
  const prefix = tbl.substring(0, rowMatches[0].index);
  const suffix = tbl.substring(
    rowMatches[rowMatches.length - 1].index +
      rowMatches[rowMatches.length - 1][0].length,
  );
  const newTbl = prefix + rowXmls[0] + dataRows.join('') + totalRow + suffix;
  return xml.substring(0, tableStart) + newTbl + xml.substring(tableEnd + 8);
}

function deleteComprehensiveScoringTable(xml: string): string {
  // 遍历所有段落，提取纯文本（合并跨 <w:r>/<w:t> 的文本片段），
  // 定位含「六、综合评分法评标标准」或「六、综合评分法评审标准」的标题段落。
  // 「六、」和「综合评分法评[审标]标准」在模板中常在不同 run 里，
  // 直接 regex 匹配 raw XML 会失败。
  let headingStart = -1;
  let headingEnd = -1;

  const pStarts: number[] = [];
  const psRe = /<w:p\b/g;
  let psMatch: RegExpExecArray | null;
  while ((psMatch = psRe.exec(xml)) !== null) {
    pStarts.push(psMatch.index);
  }

  const pEnds: number[] = [];
  const peRe = /<\/w:p>/g;
  let peMatch: RegExpExecArray | null;
  while ((peMatch = peRe.exec(xml)) !== null) {
    pEnds.push(peMatch.index + 6);
  }

  for (let i = 0; i < Math.min(pStarts.length, pEnds.length); i++) {
    const pStart = pStarts[i];
    const pEnd = pEnds[i];
    const pXml = xml.substring(pStart, pEnd);
    const texts = [
      ...pXml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g),
    ].map((m) => m[1]);
    const plain = texts.join('').trim();
    if (/六、\s*综合评分法评[审标]标准/.test(plain)) {
      headingStart = pStart;
      headingEnd = pEnd;
      break;
    }
  }

  if (headingStart < 0 || headingEnd < 0) {
    return xml;
  }

  const tableStart = xml.indexOf('<w:tbl', headingEnd);
  if (tableStart === -1) {
    return xml;
  }

  const chapterFourStart = xml.indexOf('第四章', headingEnd);
  if (chapterFourStart !== -1 && chapterFourStart < tableStart) {
    return xml;
  }

  const tableEnd = xml.indexOf('</w:tbl>', tableStart);
  if (tableEnd === -1) {
    return xml;
  }

  return xml.substring(0, headingStart) + xml.substring(tableEnd + 8);
}

export function normalizeCompetitiveNegotiationTemplateXml(xml: string) {
  return xml
    .replaceAll('{{封面日期)}}', '{{封面日期}}')
    .replaceAll('{{付款进程)}}', '{{付款进程}}');
}

export function highlightUnresolvedPlaceholders(xml: string) {
  return xml.replace(
    /<w:r>([\s\S]*?)<w:t([^>]*)>(\{\{[^<]+?\}\})<\/w:t>([\s\S]*?)<\/w:r>/g,
    (match, before, textAttrs, placeholder, after) => {
      if (/w:color w:val="FF0000"/.test(match)) {
        return match;
      }

      if (/<w:rPr>/.test(match)) {
        return match.replace('<w:rPr>', '<w:rPr><w:color w:val="FF0000"/>');
      }

      return `<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr>${before}<w:t${textAttrs}>${placeholder}</w:t>${after}</w:r>`;
    },
  );
}

/**
 * Merge adjacent <w:t> tags within the same <w:r> to handle split placeholders
 * Optimized to avoid catastrophic backtracking on large XML files
 * NOTE: This function is currently disabled because it causes XML structure issues
 * with templates that have complex formatting. Keeping the function for reference.
 */
function mergeAdjacentTextTags(xml: string): string {
  // Disabled - return original XML
  // The mergeSplitPlaceholders function handles the placeholder merging correctly
  // without needing to merge adjacent text tags
  return xml;
}

/**
 * Merge split placeholders across multiple <w:r> elements
 * Handles cases like: {{</w:t></w:r>...<w:t>项目名称</w:t></w:r>...<w:t>}}
 * IMPORTANT: This function should be called BEFORE mergeAdjacentTextTags
 *
 * Key insight: When placeholders are split across runs, each <w:r> has identical <w:rPr>
 * (font properties). We need to preserve the font from the first run.
 */
/** 拆分占位符合并（跨 run 的 {{xx}} 归整为单 run 完整占位符）——导出供
 *  tender-write.service 的中标公告扩行等结构操作在渲染前使用：扩行按占位符定位
 *  <w:tr>，必须先合并才能找到（2026-12-08 八家只出三家的根因）。 */
export function mergeSplitPlaceholders(xml: string): string {
  let result = xml;
  const paragraphPattern = /<w:p[\s\S]*?<\/w:p>/g;
  const paragraphs: { start: number; end: number; replacement: string }[] = [];
  let paragraphMatch;

  while ((paragraphMatch = paragraphPattern.exec(result)) !== null) {
    const paragraph = paragraphMatch[0];
    // 跳过不含 { 的段落。{{ 可能被 Word 拆成 { + { 跨 <w:r>
    if (!paragraph.includes('{')) {
      continue;
    }

    let runs = Array.from(
      paragraph.matchAll(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g),
    ).map((match: RegExpMatchArray) => ({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      xml: match[0],
      text: Array.from(match[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g))
        .map((textMatch: RegExpMatchArray) => textMatch[1])
        .join(''),
    }));

    let changed = false;
    let nextParagraph = paragraph;

    // ── Pre-pass: 合并被 Word 拆开的 { + { → {{ 和 } + } → }} ──
    const preReplacements: { start: number; end: number; xml: string }[] = [];
    for (let i = 0; i < runs.length - 1; i++) {
      if ((runs[i].xml.match(/<w:t[^>]*>/g) ?? []).length !== 1) continue;
      if ((runs[i + 1].xml.match(/<w:t[^>]*>/g) ?? []).length !== 1) continue;

      if (runs[i].text === '{' && runs[i + 1].text === '{') {
        const rPrMatch = runs[i].xml.match(/<w:rPr[^>]*>[\s\S]*?<\/w:rPr>/);
        const rPr = rPrMatch ? rPrMatch[0] : '';
        const merged = rPr
          ? `<w:r>${rPr}<w:t xml:space="preserve">{{</w:t></w:r>`
          : `<w:r><w:t xml:space="preserve">{{</w:t></w:r>`;
        preReplacements.push({ start: runs[i].start, end: runs[i + 1].end, xml: merged });
        i++;
      } else if (runs[i].text === '}' && runs[i + 1].text === '}') {
        const rPrMatch = runs[i].xml.match(/<w:rPr[^>]*>[\s\S]*?<\/w:rPr>/);
        const rPr = rPrMatch ? rPrMatch[0] : '';
        const merged = rPr
          ? `<w:r>${rPr}<w:t xml:space="preserve">}}</w:t></w:r>`
          : `<w:r><w:t xml:space="preserve">}}</w:t></w:r>`;
        preReplacements.push({ start: runs[i].start, end: runs[i + 1].end, xml: merged });
        i++;
      }
    }
    if (preReplacements.length > 0) {
      for (let i = preReplacements.length - 1; i >= 0; i--) {
        const r = preReplacements[i];
        nextParagraph =
          nextParagraph.substring(0, r.start) + r.xml + nextParagraph.substring(r.end);
      }
      changed = true;
      runs = Array.from(
        nextParagraph.matchAll(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g),
      ).map((match: RegExpMatchArray) => ({
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
        xml: match[0],
        text: Array.from(match[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g))
          .map((textMatch: RegExpMatchArray) => textMatch[1])
          .join(''),
      }));
    }

    const runReplacements: { start: number; end: number; xml: string }[] = [];

    for (let runIndex = 0; runIndex < runs.length; runIndex++) {
      if ((runs[runIndex].xml.match(/<w:t[^>]*>/g) ?? []).length !== 1) {
        continue;
      }

      const openOffset = runs[runIndex].text.indexOf('{{');
      if (openOffset === -1) {
        continue;
      }

      let combinedText = '';
      let closingRunIndex = -1;
      let closingOffset = -1;

      for (let searchIndex = runIndex; searchIndex < runs.length; searchIndex++) {
        if ((runs[searchIndex].xml.match(/<w:t[^>]*>/g) ?? []).length !== 1) {
          break;
        }

        const searchText =
          searchIndex === runIndex
            ? runs[searchIndex].text.slice(openOffset + 2)
            : runs[searchIndex].text;
        const previousLength = combinedText.length;
        combinedText += searchText;
        const found = combinedText.indexOf('}}');
        if (found !== -1) {
          closingRunIndex = searchIndex;
          closingOffset = found - previousLength;
          break;
        }
      }

      if (closingRunIndex === -1 || closingRunIndex === runIndex) {
        continue;
      }

      const firstRun = runs[runIndex];
      const closingRun = runs[closingRunIndex];
      const placeholderText = combinedText.slice(0, combinedText.indexOf('}}'));
      const prefixText = firstRun.text.slice(0, openOffset);
      const suffixText = closingRun.text.slice(closingOffset + 2);
      const rPrMatch = firstRun.xml.match(/<w:rPr[^>]*>[\s\S]*?<\/w:rPr>/);
      const rPr = rPrMatch ? rPrMatch[0] : '';
      const mergedText = `${prefixText}{{${placeholderText}}}${suffixText}`;
      const mergedRun = rPr
        ? `<w:r>${rPr}<w:t xml:space="preserve">${mergedText}</w:t></w:r>`
        : `<w:r><w:t xml:space="preserve">${mergedText}</w:t></w:r>`;

      runReplacements.push({
        start: firstRun.start,
        end: closingRun.end,
        xml: mergedRun,
      });
      changed = true;
      runIndex = closingRunIndex;
    }

    for (let i = runReplacements.length - 1; i >= 0; i--) {
      const replacement = runReplacements[i];
      nextParagraph =
        nextParagraph.substring(0, replacement.start) +
        replacement.xml +
        nextParagraph.substring(replacement.end);
    }

    if (changed) {
      paragraphs.push({
        start: paragraphMatch.index,
        end: paragraphMatch.index + paragraph.length,
        replacement: nextParagraph,
      });
    }
  }

  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const paragraph = paragraphs[i];
    result =
      result.substring(0, paragraph.start) +
      paragraph.replacement +
      result.substring(paragraph.end);
  }

  return result;
}

/**
 * Replace a placeholder paragraph with a table
 * Preserves the paragraph's formatting (pPr) and applies it to table rows
 * Only replaces {{target}} format placeholders
 */
function replaceParagraphWithTable(
  xml: string,
  targetText: string,
  tableXml: string,
): string {
  const escapedTarget = escapeXml(targetText);

  // Find all paragraphs and check if they contain the {{targetText}} placeholder
  let result = xml;
  const replacements: { start: number; end: number; pPr: string }[] = [];

  // Find all paragraph end tags
  const endPattern = /<\/w:p>/g;
  let match;

  while ((match = endPattern.exec(result)) !== null) {
    const pEnd = match.index + 6; // Include the </w:p> tag

    // Find the paragraph start by looking backwards for <w:p
    let pStart = -1;
    for (let i = match.index - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:p' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        // Find the end of the start tag
        let tagEnd = i + 4;
        while (tagEnd < result.length && result[tagEnd] !== '>') {
          tagEnd++;
        }
        tagEnd++; // Include the >
        pStart = i;
        break;
      }
    }

    if (pStart >= 0) {
      const paragraph = result.substring(pStart, pEnd);
      // Check if this paragraph contains {{targetText}} placeholder
      const placeholderPattern = new RegExp(`\\{\\{${escapedTarget}\\}\\}`);

      if (placeholderPattern.test(paragraph)) {
        // Extract paragraph properties (pPr) if present
        const pPrMatch = paragraph.match(/<w:pPr[^>]*>[\s\S]*?<\/w:pPr>/);
        const pPr = pPrMatch ? pPrMatch[0] : '';
        replacements.push({ start: pStart, end: pEnd, pPr });
      }
    }
  }

  // Apply replacements from end to start to preserve indices
  for (let i = replacements.length - 1; i >= 0; i--) {
    const { start, end, pPr } = replacements[i];
    // If there were paragraph properties, inject them into the table
    let finalTableXml = tableXml;
    if (pPr) {
      // Add pPr to each <w:p> in the table for consistent formatting
      finalTableXml = tableXml.replace(/<w:p>/g, `<w:p>${pPr}`);
    }
    result = result.substring(0, start) + finalTableXml + result.substring(end);
  }

  return result;
}

export function renderTemplateXml(
  xml: string,
  replacements: TemplateReplacement[],
): string {
  // First merge split placeholders across multiple <w:r> elements
  // This must be done BEFORE mergeAdjacentTextTags to preserve XML structure
  let output = mergeSplitPlaceholders(xml);

  // Then merge adjacent text tags within same <w:r>
  output = mergeAdjacentTextTags(output);

  const replaced = replacements.reduce((result, replacement) => {
    // 综合评分法评审标准表注入（询比 v2）：置于删表分支之前（二者互斥：固定法不删表）
    if (replacement.scoringRows && replacement.scoringRows.length > 0) {
      return fillScoringStandardTable(result, replacement.scoringRows);
    }

    if (replacement.shouldDeleteComprehensiveScoringTable) {
      return deleteComprehensiveScoringTable(result);
    }

    // Handle table replacement differently - replace entire paragraph
    if (replacement.isTable && replacement.tableXml) {
      return replaceParagraphWithTable(
        result,
        replacement.targetText,
        replacement.tableXml,
      );
    }

    // Handle formatted text replacement - replace entire paragraph with formatted paragraphs
    if (replacement.isFormattedText && replacement.formattedTextXml) {
      return replaceParagraphWithFormattedText(
        result,
        replacement.targetText,
        replacement.formattedTextXml,
      );
    }

    // Handle line deletion - when shouldDeleteLine is true and replacement is empty
    if (replacement.shouldDeleteLine && replacement.replacementText === '') {
      return deleteParagraphWithPlaceholder(result, replacement.targetText);
    }

    // 整段落文本替换（2026-12-02 金额文字模式）：详见 TemplateReplacement.replaceWholeParagraph 注释
    if (replacement.matchLiteralParagraph) {
      return replaceParagraphLiteralText(
        result,
        replacement.targetText,
        replacement.replacementText,
      );
    }

    if (replacement.matchLiteralSubstring) {
      return replaceLiteralSubstringInXml(
        result,
        replacement.targetText,
        replacement.replacementText,
      );
    }

    if (replacement.replaceWholeParagraph) {
      return replaceParagraphTextPreservingFormat(
        result,
        replacement.targetText,
        replacement.replacementText,
      );
    }

    // Handle hierarchical text - format numbered markers and convert \n to <w:br/>
    if (replacement.isHierarchicalText) {
      const formattedText = formatHierarchicalText(
        replacement.replacementText,
      );
      return replacePlaceholderPreservingFormat(
        result,
        replacement.targetText,
        formattedText,
        replacement.highlight,
        true,
      );
    }

    // Use replacePlaceholderPreservingFormat to preserve original font
    return replacePlaceholderPreservingFormat(
      result,
      replacement.targetText,
      replacement.replacementText,
      replacement.highlight,
    );
  }, output);

  return wrapCheckboxCharsInSymbolFont(replaced);
}

/**
 * Post-processing: wrap ☑ (U+2611) / ☐ (U+2610) checkbox characters in
 * separate <w:r> runs with Segoe UI Symbol font.  Without this step
 * the checkbox chars inherit the parent run's font (e.g. Times New Roman
 * or Apple Color Emoji) and render as coloured emoji icons instead of
 * clean outlined ballot-box glyphs.
 */
function wrapCheckboxCharsInSymbolFont(xml: string): string {
  const SYMBOL_RPR =
    '<w:rPr><w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol" ' +
    'w:eastAsia="Segoe UI Symbol" w:cs="Segoe UI Symbol"/></w:rPr>';

  const RUN_RE = /<w:r\b[\s\S]*?<\/w:r>/g;
  const CHECK = /[☐☑]/;

  const reps: Array<{ start: number; end: number; rebuilt: string }> = [];

  let m: RegExpExecArray | null;
  while ((m = RUN_RE.exec(xml)) !== null) {
    const run = m[0];
    if (!CHECK.test(run)) continue;
    if (/Segoe UI Symbol/i.test(run)) continue; // already correct

    const rTag = run.match(/^<w:r[^>]*>/)?.[0];
    if (!rTag) continue;

    const origRPr = run.match(/<w:rPr[^>]*>[\s\S]*?<\/w:rPr>/)?.[0] ?? '';

    // 2026-11-26 生产实录修复（SWHI-GK-2026112002）：层级文本替换会把多段 <w:t>+<w:br/>
    // 塞进同一 <w:r>（\n → </w:t><w:br/><w:t>），旧实现只取首个 <w:t> 重建整 run——
    // 首个之后的全部行（含 <w:br/>）被静默丢弃（资格条件 609 字只余首行、发布正文
    // 「三、资格条件」段空心）。改为逐 token（<w:t> 段与 <w:br/>）遍历重建：
    // 普通文本保持原 rPr，☐/☑ 独立符号字体 run。
    const inner = run.slice(rTag.length, run.length - '</w:r>'.length);
    const rPrIdx = origRPr ? inner.indexOf(origRPr) : -1;
    const body = rPrIdx >= 0 ? inner.slice(rPrIdx + origRPr.length) : inner;

    const tokens = body.match(/<w:t[^>]*>[\s\S]*?<\/w:t>|<w:br\b[^<>]*\/?>|[\s\S]/g) ?? [];

    let rebuilt = '';
    let normal = '';
    const flushNormal = () => {
      if (normal) {
        rebuilt += `${rTag}${origRPr}${normal}</w:r>`;
        normal = '';
      }
    };
    for (const tok of tokens) {
      const tm = tok.match(/^<w:t[^>]*>([\s\S]*)<\/w:t>$/);
      if (!tm) {
        normal += tok; // <w:br/> 与杂项保持在普通 run 内
        continue;
      }
      const tOpen = tok.match(/^<w:t[^>]*>/)![0];
      for (const seg of tm[1].split(/([☐☑])/)) {
        if (!seg) continue;
        if (CHECK.test(seg)) {
          flushNormal();
          rebuilt += `<w:r>${SYMBOL_RPR}<w:t xml:space="preserve">${seg}</w:t></w:r>`;
        } else {
          normal += `${tOpen}${seg}</w:t>`;
        }
      }
    }
    flushNormal();
    if (!rebuilt) continue;

    reps.push({ start: m.index, end: m.index + run.length, rebuilt });
  }

  // Apply end → start so earlier indices stay valid
  for (let i = reps.length - 1; i >= 0; i--) {
    const r = reps[i];
    xml = xml.slice(0, r.start) + r.rebuilt + xml.slice(r.end);
  }

  return xml;
}

/**
 * Delete a paragraph containing the target placeholder
 * Used for service content when "不包含" is selected
 */
function deleteParagraphWithPlaceholder(
  xml: string,
  targetText: string,
): string {
  const escapedTarget = escapeXml(targetText);

  // Find all paragraphs and check if they contain the {{targetText}} placeholder
  let result = xml;
  const deletions: { start: number; end: number }[] = [];

  // Find all paragraph end tags
  const endPattern = /<\/w:p>/g;
  let match;

  while ((match = endPattern.exec(result)) !== null) {
    const pEnd = match.index + 6; // Include the </w:p> tag

    // Find the paragraph start by looking backwards for <w:p
    let pStart = -1;
    for (let i = match.index - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:p' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        pStart = i;
        break;
      }
    }

    if (pStart >= 0) {
      const paragraph = result.substring(pStart, pEnd);
      // Check if this paragraph contains {{targetText}} placeholder
      const placeholderPattern = new RegExp(`\\{\\{${escapedTarget}\\}\\}`);

      if (placeholderPattern.test(paragraph)) {
        deletions.push({ start: pStart, end: pEnd });
      }
    }
  }

  // Apply deletions from end to start to preserve indices
  for (let i = deletions.length - 1; i >= 0; i--) {
    const { start, end } = deletions[i];
    result = result.substring(0, start) + result.substring(end);
  }

  return result;
}

/**
 * 整段落文本替换（2026-12-02 金额文字模式）：把含 {{targetText}} 的段落整体重建为
 * replacementText 单段——段落属性（首行缩进/行距/对齐）与占位符 run 的字体
 * （仿宋小四等）原样保留，仅换正文。用于金额句文字直显：句式外文字在模板字面量里，
 * 占位符替换够不着（详见 TemplateReplacement.replaceWholeParagraph 注释）。
 */
function replaceParagraphTextPreservingFormat(
  xml: string,
  targetText: string,
  replacementText: string,
): string {
  const placeholder = `{{${targetText}}}`;
  const escapedReplacement = escapeXml(replacementText);

  let result = xml;
  const swaps: { start: number; end: number; rebuilt: string }[] = [];

  const endPattern = /<\/w:p>/g;
  let match;
  while ((match = endPattern.exec(result)) !== null) {
    const pEnd = match.index + 6; // Include the </w:p> tag
    let pStart = -1;
    for (let i = match.index - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:p' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        pStart = i;
        break;
      }
    }
    if (pStart < 0) continue;
    const paragraph = result.substring(pStart, pEnd);
    const phIdx = paragraph.indexOf(placeholder);
    if (phIdx < 0) continue;

    const openTag = paragraph.match(/^<w:p[^>]*>/)![0];
    // 段落属性块（可选）：紧跟开标签的 <w:pPr>…</w:pPr>
    const afterOpen = paragraph.slice(openTag.length);
    const pPr = afterOpen.startsWith('<w:pPr')
      ? afterOpen.slice(0, afterOpen.indexOf('</w:pPr>') + '</w:pPr>'.length)
      : '';
    // 占位符所在 run 的字体块：向回找包裹 run（区分 <w:r>/<w:r Pr>——后者以 <w:r 开头但非 run）
    let runStart = -1;
    for (let i = phIdx - 1; i >= 0; i--) {
      if (
        paragraph.substring(i, i + 4) === '<w:r' &&
        (paragraph[i + 4] === ' ' || paragraph[i + 4] === '>')
      ) {
        runStart = i;
        break;
      }
    }
    let rPr = '';
    if (runStart >= 0) {
      const runEnd = paragraph.indexOf('</w:r>', phIdx);
      const run = paragraph.substring(runStart, runEnd < 0 ? undefined : runEnd + 6);
      rPr = run.match(/<w:rPr[\s\S]*?<\/w:rPr>/)?.[0] ?? '';
    }

    const rebuilt =
      `${openTag}${pPr}` +
      `<w:r>${rPr}<w:t xml:space="preserve">${escapedReplacement}</w:t></w:r>` +
      `</w:p>`;
    swaps.push({ start: pStart, end: pEnd, rebuilt });
  }

  // Apply swaps from end to start to preserve indices
  for (let i = swaps.length - 1; i >= 0; i--) {
    const s = swaps[i];
    result = result.substring(0, s.start) + s.rebuilt + result.substring(s.end);
  }

  return result;
}

/** 按段落拼接纯文本定位整段重建（matchLiteralParagraph，2026-12-08 折扣比例表头）：
 *  表头单元格文字被 <w:br/> 拆成多个 run（「投标人报价」+换行+「（元）」），占位符与
 *  单 run 字面量机制都够不着——按段落 <w:t> 拼接文本精确匹配，整段重建为单文本
 *  （保留段落属性与首个含 <w:t> 的 run 字体；<w:br/> 随旧 runs 一并丢弃）。 */
function replaceParagraphLiteralText(
  xml: string,
  paragraphText: string,
  replacementText: string,
): string {
  const escapedReplacement = escapeXml(replacementText);
  let result = xml;
  const swaps: { start: number; end: number; rebuilt: string }[] = [];

  const endPattern = /<\/w:p>/g;
  let match;
  while ((match = endPattern.exec(result)) !== null) {
    const pEnd = match.index + 6;
    let pStart = -1;
    for (let i = match.index - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:p' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        pStart = i;
        break;
      }
    }
    if (pStart < 0) continue;
    const paragraph = result.substring(pStart, pEnd);
    const joined = (paragraph.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? [])
      .map((t) => t.replace(/<w:t[^>]*>/, '').replace(/<\/w:t>/, ''))
      .join('');
    if (joined !== paragraphText) continue;

    const openTag = paragraph.match(/^<w:p[^>]*>/)![0];
    const afterOpen = paragraph.slice(openTag.length);
    const pPr = afterOpen.startsWith('<w:pPr')
      ? afterOpen.slice(0, afterOpen.indexOf('</w:pPr>') + '</w:pPr>'.length)
      : '';
    // 首个含 <w:t> 的 run 的字体块（跨 run+br 拆分段落无单一「目标 run」，取首个即可）
    const firstTextRun = paragraph.match(/<w:r[^>]*>(?:(?!<\/w:r>)[\s\S])*?<w:t[\s\S]*?<\/w:r>/);
    const rPr = firstTextRun?.[0].match(/<w:rPr[\s\S]*?<\/w:rPr>/)?.[0] ?? '';

    const rebuilt =
      `${openTag}${pPr}` +
      `<w:r>${rPr}<w:t xml:space="preserve">${escapedReplacement}</w:t></w:r>` +
      `</w:p>`;
    swaps.push({ start: pStart, end: pEnd, rebuilt });
  }

  for (let i = swaps.length - 1; i >= 0; i--) {
    const s = swaps[i];
    result = result.substring(0, s.start) + s.rebuilt + result.substring(s.end);
  }
  return result;
}

/** 按段落内字面子串跨 <w:t> 替换，保留段落属性、每个 run 的字体以及同段占位符（2026-12-14）。 */
function replaceLiteralSubstringInXml(
  xml: string,
  oldText: string,
  newText: string,
): string {
  if (!oldText || oldText === newText) return xml;
  const escapedOld = escapeXml(oldText);
  const escapedNew = escapeXml(newText);
  let result = xml;
  const swaps: { start: number; end: number; rebuilt: string }[] = [];

  const endPattern = /<\/w:p>/g;
  let match;
  while ((match = endPattern.exec(result)) !== null) {
    const pEnd = match.index + 6;
    let pStart = -1;
    for (let i = match.index - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:p' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        pStart = i;
        break;
      }
    }
    if (pStart < 0) continue;
    const paragraph = result.substring(pStart, pEnd);
    const tMatches = [...paragraph.matchAll(/<w:t([^>]*)>([^<]*)<\/w:t>/g)];
    if (tMatches.length === 0) continue;
    const rawTexts = tMatches.map((m) => m[2]);
    const full = rawTexts.join('');
    const idx = full.indexOf(escapedOld);
    if (idx < 0) continue;

    const end = idx + escapedOld.length;
    let pos = 0;
    let first = true;
    const edits: Array<{ start: number; end: number; replacement: string }> = [];
    for (let i = 0; i < tMatches.length; i++) {
      const m = tMatches[i];
      const text = rawTexts[i];
      const begin = pos;
      const finish = pos + text.length;
      pos = finish;
      if (finish <= idx || begin >= end) continue;
      const low = Math.max(idx, begin) - begin;
      const high = Math.min(end, finish) - begin;
      const updated = first
        ? text.slice(0, low) + escapedNew + text.slice(high)
        : text.slice(0, low) + text.slice(high);
      first = false;
      const attrs = m[1].includes('xml:space=') ? m[1] : `${m[1]} xml:space="preserve"`;
      edits.push({
        start: m.index!,
        end: m.index! + m[0].length,
        replacement: `<w:t${attrs}>${updated}</w:t>`,
      });
    }
    let rebuilt = paragraph;
    for (let i = edits.length - 1; i >= 0; i--) {
      rebuilt = rebuilt.slice(0, edits[i].start) + edits[i].replacement + rebuilt.slice(edits[i].end);
    }
    swaps.push({ start: pStart, end: pEnd, rebuilt });
  }

  for (let i = swaps.length - 1; i >= 0; i--) {
    const s = swaps[i];
    result = result.substring(0, s.start) + s.rebuilt + result.substring(s.end);
  }
  return result;
}

/**
 * Replace a placeholder paragraph with formatted text (multiple paragraphs)
 * Used for quotation letter text mode - applies 两端对齐 and 首行缩进
 */
function replaceParagraphWithFormattedText(
  xml: string,
  targetText: string,
  formattedTextXml: string,
): string {
  const escapedTarget = escapeXml(targetText);

  // Find all paragraphs and check if they contain the {{targetText}} placeholder
  let result = xml;
  const replacements: { start: number; end: number }[] = [];

  // Find all paragraph end tags
  const endPattern = /<\/w:p>/g;
  let match;

  while ((match = endPattern.exec(result)) !== null) {
    const pEnd = match.index + 6; // Include the </w:p> tag

    // Find the paragraph start by looking backwards for <w:p
    let pStart = -1;
    for (let i = match.index - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:p' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        pStart = i;
        break;
      }
    }

    if (pStart >= 0) {
      const paragraph = result.substring(pStart, pEnd);
      // Check if this paragraph contains {{targetText}} placeholder
      const placeholderPattern = new RegExp(`\\{\\{${escapedTarget}\\}\\}`);

      if (placeholderPattern.test(paragraph)) {
        replacements.push({ start: pStart, end: pEnd });
      }
    }
  }

  // Apply replacements from end to start to preserve indices
  for (let i = replacements.length - 1; i >= 0; i--) {
    const { start, end } = replacements[i];
    result =
      result.substring(0, start) + formattedTextXml + result.substring(end);
  }

  return result;
}

/**
 * Replace placeholder preserving the original font format from the template
 * Finds the <w:rPr> in the containing <w:r> and preserves it
 */
function replacePlaceholderPreservingFormat(
  xml: string,
  targetText: string,
  replacementText: string,
  highlight: boolean,
  convertLineBreaks: boolean = false,
): string {
  const escapedTarget = escapeXml(targetText);
  const escapedReplacement = escapeXml(replacementText);

  let result = xml;

  // STEP 1: Handle complete placeholders FIRST (where {{target}} is the entire <w:t> content).
  // This must run before the embedded regex so that convertLineBreaks (\n → <w:br/>) is applied.
  // The embedded regex also matches complete placeholders, so if it ran first, this code path
  // would never execute and line breaks would never be converted to Word <w:br/> elements.
  const completePlaceholderRegex = new RegExp(
    `<w:t[^>]*>\\{\\{${escapedTarget}\\}\\}</w:t>`,
    'g',
  );

  const matches: {
    start: number;
    end: number;
    rStart: number;
    rEnd: number;
    rPr: string;
  }[] = [];

  let match;
  while ((match = completePlaceholderRegex.exec(result)) !== null) {
    const tStart = match.index;
    const tEnd = match.index + match[0].length;

    // Find the containing <w:r> element
    let rStart = -1;
    for (let i = tStart - 1; i >= 0; i--) {
      if (
        result.substring(i, i + 4) === '<w:r' &&
        (result[i + 4] === ' ' || result[i + 4] === '>')
      ) {
        rStart = i;
        break;
      }
    }

    if (rStart === -1) continue;

    // Find the end of this <w:r>
    const rEnd = result.indexOf('</w:r>', tEnd) + 6;
    if (rEnd <= tEnd) continue;

    // Extract rPr from the containing <w:r>
    const runContent = result.substring(rStart, rEnd);
    const rPrMatch = runContent.match(/<w:rPr[^>]*>[\s\S]*?<\/w:rPr>/);
    const rPr = rPrMatch ? rPrMatch[0] : '';

    matches.push({ start: tStart, end: tEnd, rStart, rEnd, rPr });
  }

  // Also find any remaining placeholders that might be in merged format
  // (after mergeSplitPlaceholders, they should be in single <w:t> but let's be safe)
  if (matches.length === 0) {
    // Try finding the placeholder text directly in the merged format
    const mergedPlaceholderRegex = new RegExp(
      `<w:r>.*?<w:t[^>]*>\\{\\{${escapedTarget}\\}\\}</w:t>.*?</w:r>`,
      'g',
    );

    while ((match = mergedPlaceholderRegex.exec(result)) !== null) {
      const rStart = match.index;
      const rEnd = match.index + match[0].length;

      // Extract the placeholder position within the run
      const runContent = match[0];
      const tMatch = runContent.match(/<w:t[^>]*>([^<]*)<\/w:t>/);
      if (!tMatch) continue;

      const rPrMatch = runContent.match(/<w:rPr[^>]*>[\s\S]*?<\/w:rPr>/);
      const rPr = rPrMatch ? rPrMatch[0] : '';

      // Calculate actual positions
      const placeholderTextStart = rStart + runContent.indexOf(tMatch[1]);
      const placeholderTextEnd = placeholderTextStart + tMatch[1].length;

      matches.push({
        start: placeholderTextStart,
        end: placeholderTextEnd,
        rStart,
        rEnd,
        rPr,
      });
    }
  }

  // Process from end to start to preserve indices
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];

    // Build new <w:r> with preserved rPr
    let newRPr = m.rPr;
    if (highlight) {
      // Add red color to rPr
      if (newRPr) {
        // Insert color into existing rPr
        newRPr = newRPr.replace(
          '</w:rPr>',
          '<w:color w:val="FF0000"/></w:rPr>',
        );
      } else {
        newRPr = '<w:rPr><w:color w:val="FF0000"/></w:rPr>';
      }
    }

    // For hierarchical text, convert \n to Word line breaks (<w:br/>)
    const finalReplacement = convertLineBreaks
      ? escapedReplacement.replace(
          /\n/g,
          '</w:t><w:br/><w:t xml:space="preserve">',
        )
      : escapedReplacement;

    // Create new run with preserved format
    const newRun = newRPr
      ? `<w:r>${newRPr}<w:t xml:space="preserve">${finalReplacement}</w:t></w:r>`
      : `<w:r><w:t xml:space="preserve">${finalReplacement}</w:t></w:r>`;

    // Replace the entire <w:r> element
    result = result.substring(0, m.rStart) + newRun + result.substring(m.rEnd);
  }

  // STEP 2: Handle remaining embedded placeholders (where {{target}} is part of larger text)
  const embeddedPlaceholderRegex = new RegExp(
    `(<w:t[^>]*>[^<]*)\\{\\{${escapedTarget}\\}\\}([^<]*</w:t>)`,
    'g',
  );

  if (convertLineBreaks) {
    result = result.replace(embeddedPlaceholderRegex, (_match, before, after) => {
      const replacement = escapedReplacement.replace(
        /\n/g,
        '</w:t><w:br/><w:t xml:space="preserve">',
      );
      return `${before}${replacement}${after}`;
    });
  } else {
    result = result.replace(
      embeddedPlaceholderRegex,
      `$1${escapedReplacement}$2`,
    );
  }

  return result;
}

// ─── Announcement Templates ───

export const INVITED_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE =
  '模板文件/邀请招标公告模板.docx';
// 公开招标（2026-11-20）：克隆邀请招标公告模板、招标人口吻；替换计划复用
// buildInvitedBiddingAnnouncementPlan（占位符一致，谈判/询比同款先例）
export const PUBLIC_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE =
  '模板文件/公开招标公告模板.docx';
// 2026-10-09：模板文件已规范命名（旧「竞价采购公告.docx」「询比采购公示.docx」删除、
// 内容同款带「模板」后缀的新文件在库）——常量对齐，否则导出公告 404
export const INTERNAL_BIDDING_ANNOUNCEMENT_TEMPLATE_FILE =
  '模板文件/竞价采购公告模板.docx';
export const INQUIRY_PURCHASE_ANNOUNCEMENT_TEMPLATE_FILE =
  '模板文件/询比采购公告模板.docx';
export const SINGLE_SOURCE_ANNOUNCEMENT_TEMPLATE_FILE =
  '模板文件/直接采购公告模板.docx';
export const FAILED_BID_ANNOUNCEMENT_TEMPLATE_FILE = '模板文件/流标公示模板.docx';
export const WINNING_BID_ANNOUNCEMENT_TEMPLATE_FILE = '模板文件/中标公告模板.docx';
export const CHANGE_NOTICE_ANNOUNCEMENT_TEMPLATE_FILE = '模板文件/变更公告模板.docx';
export const COMPETITIVE_NEGOTIATION_ANNOUNCEMENT_TEMPLATE_FILE = '模板文件/谈判采购公告模板.docx';
export const ADDENDUM_ANNOUNCEMENT_TEMPLATE_FILE = '模板文件/补遗公告模板.docx';
export const NOTIFICATION_LETTER_TEMPLATE_FILE = '模板文件/中标通知书模板.docx';
export const DIRECT_FILING_TEMPLATE_FILE = '模板文件/直接采购备案表模板.docx';

export type AnnouncementCategory =
  | 'procurement_document'
  | 'failed_bid'
  | 'winning_bid'
  | 'change_notice' // 变更公告（2026-11-11 变更体系，推 SCM0003）
  | 'addendum'; // 补遗公告（与变更共用轮次留痕）

export type AnnouncementDraft = {
  projectName?: string;
  projectOverview?: string;
  maxPriceChinese?: string;
  maxPriceNumeric?: string;
  scheduleRequirements?: string;
  registrationMethod?: string;
  // 公开招标公告（2026-11-20 模板适配）：三个新占位符——仅公开招标模板含
  // {{资格审查方式}}/{{资格条件}}/{{招标文件获取}}，其余方式模板无此目标文本
  // （多出的计划项不命中即无操作，共享计划引擎可安全扩展）
  qualificationReviewMethod?: string;
  qualificationConditions?: string;
  documentAcquisition?: string;
  announcementStart?: string;
  announcementEnd?: string;
  announcementDays?: string;
  bidOpeningTime?: string;
  /** 开标/采购地点（2026-11-12 用户裁定：公告改为可输入，与采购文件编写一致）；
   *  空时回退 applyTenantTokens 公司维护值安全网（旧模板固定串口径） */
  openingLocation?: string;
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  signatureDate?: string;
  /** 变更/补遗公告域（2026-11-11 变更体系）——由变更弹窗注入 */
  changeRound?: string;
  changeReason?: string;
  changeContent?: string;
  argumentOpinion?: string;
  supplierName?: string;
  supplierAddress?: string;
  procurementTime?: string;
  projectBriefDescription?: string;
  resultInfo?: string;
  maxPrice?: string;
  bidder1Name?: string;
  bidder1Price?: string;
  bidder1Remark?: string;
  /** 第五点公示列类型（2026-12-08 用户裁定）：''=投标人报价（元，默认）| 'discount'=折扣比例
   *  ——表头文字、第六点句式（中标折扣为×××。不做大写包裹）随模式切换 */
  bidderPriceMode?: string;
  bidder2Name?: string;
  bidder2Price?: string;
  bidder2Remark?: string;
  bidder3Name?: string;
  bidder3Price?: string;
  bidder3Remark?: string;
  [key: string]: string | undefined;
};

/** 公示期限区间正文（2026-11-06 起止选择）：「X年X月X日 至 X年X月X日（N日）」；起止任一缺失返回 ''。
 *  天数单位用「日」（2026-12-04 用户裁定，格式 xx至xx（N日））——与流标/中标模板原「N日」口径一致 */
function formatPublicityPeriodRange(answers: AnnouncementDraft): string {
  const start = answers.announcementStart?.trim();
  const end = answers.announcementEnd?.trim();
  if (!start || !end) return '';
  const days = Math.max(1, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000));
  return `${formatAnnouncementDateToChinese(start)} 至 ${formatAnnouncementDateToChinese(end)}（${days}日）`;
}

function formatAnnouncementDateToChinese(dateString: string): string {
  if (!dateString?.trim()) return dateString;
  if (/^\d{4}-\d{2}$/.test(dateString)) {
    const [yearStr, monthStr] = dateString.split('-');
    return `${yearStr}年${parseInt(monthStr, 10)}月`;
  }
  // Handle datetime-local format: "2026-05-05T10:30" → "2026年5月5日10:30"
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateString)) {
    const [datePart, timePart] = dateString.split('T');
    const [yearStr, monthStr, dayStr] = datePart.split('-');
    return `${yearStr}年${parseInt(monthStr, 10)}月${parseInt(dayStr, 10)}日${timePart}`;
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
  if (isNaN(date.getTime())) return dateString;
  const yearStr = date.getFullYear().toString();
  return `${yearStr}年${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * Format bid opening time: if type is "text", pass through as-is (e.g. "另行通知").
 * If type is "datetime" or empty, format as Chinese date with time.
 */
function formatBidOpeningTime(
  timeValue: string | undefined,
  timeType: string | undefined,
): string {
  if (!timeValue?.trim()) return '';
  // If text mode, return the text value directly
  if (timeType === 'text') return timeValue;
  // Otherwise format as date (handles datetime-local format too)
  return formatAnnouncementDateToChinese(timeValue);
}

/** 工期及进度要求值前置节标签行（2026-11-23 修复）：四个公告模板的 {{工期及进度要求}}
 *  均为裸占位段、模板里没有「N、工期及进度要求：」标签——生成 docx 与门户正文该节标题
 *  整体缺失（发布预览实录）。标签行 + 值经 isHierarchicalText 的 \n→<w:br/> 独立成行；
 *  值已带同款前缀（自动填充形态）幂等不重复；选「无」/空值走原删行与「请填写」路径不掺标签。
 *  编号按模板节序：默认 3、（谈判/询比/竞价/邀请——1 采购内容、2 最高限价在前），
 *  公开招标 4、（3 资格审查方式在前）。 */
function withScheduleLabel(answers: AnnouncementDraft, labelNo: string): string | undefined {
  if (answers.scheduleRequirementsType === 'none') return '';
  const v = (answers.scheduleRequirements ?? '').trim();
  if (!v) return answers.scheduleRequirements; // 空 → 「请填写工期及进度要求」高亮，不掺标签
  if (/^\d+、工期及进度要求[:：]/.test(v)) return v;
  return `${labelNo}、工期及进度要求：\n${v}`;
}

/** 公告里「开标时间／开标地点」两行的按方式取词（2026-12-16，术语基线第 8 节）：
 *  招标两份仍是「开标时间／开标地点」；谈判、询比、竞价写「开启时间／开启地点」；
 *  直接采购（SINGLE_SOURCE）与谈判采购区隔，写「商谈时间／商谈地点」。未带方式（undefined）
 *  一律按招标口径。单模板共用的中标公告、流标公告据此切固定前缀与未填提示；采购公告族
 *  （邀请/公开招标、询比、竞价、谈判）只用得到前两档——直接采购公告走冻结的
 *  buildSingleSourceAnnouncementPlan，不在这里取词。 */
function resolveAnnouncementOpeningLabels(
  tenderType?: string,
): { isLegalTender: boolean; isNonTender: boolean; isSingleSource: boolean; openTime: string; openPlace: string } {
  const isLegalTender = tenderType === 'PUBLIC_BIDDING' || tenderType === 'INVITED_BIDDING';
  const isSingleSource = tenderType === 'SINGLE_SOURCE';
  const isNonTender = !!tenderType && !isLegalTender;
  if (isSingleSource) {
    return { isLegalTender, isNonTender, isSingleSource, openTime: '商谈时间', openPlace: '商谈地点' };
  }
  return {
    isLegalTender,
    isNonTender,
    isSingleSource,
    openTime: isNonTender ? '开启时间' : '开标时间',
    openPlace: isNonTender ? '开启地点' : '开标地点',
  };
}

export function buildInvitedBiddingAnnouncementPlan(
  answers: AnnouncementDraft,
  opts: { scheduleLabelNo?: string; tenderType?: string } = {},
): TemplateReplacement[] {
  const isLegalTender =
    opts.tenderType === 'PUBLIC_BIDDING' || opts.tenderType === 'INVITED_BIDDING';
  const isNonTender = !!opts.tenderType && !isLegalTender;
  const maxPriceLabel = isLegalTender ? '最高投标限价' : '最高限价';
  const openTimeLabel = isNonTender ? '开启时间' : '开标时间';
  const openLocationLabel = isNonTender ? '开启地点' : '开标地点';

  return [
    { targetText: '项目名称', ...buildReplacement('项目名称', answers.projectName) },
    { targetText: '项目概况和采购内容', ...buildReplacement('项目概况和采购内容', answers.projectOverview), isHierarchicalText: true },
    // 模板（询比采购公告/竞价采购公告/谈判采购公告/公开招标公告）占位符为编号式：{{最高限价1}}（大写）/ {{最高限价2}}（小写）。
    // 旧版括号式目标（最高限价（大写）等）在模板中不存在 → 占位符原样残留（用户实测反馈）。
    // 金额文字模式（2026-12-02 用户裁定；2026-12-14 招标文书口径用「最高投标限价」）：
    // 小写为非纯数字文字（如「详见采购文件」）时，整段替换为「2、最高[投标]限价：原文。」
    ...(isTextAmount(answers.maxPriceNumeric)
      ? ([{
          targetText: '最高限价1',
          replacementText: `2、${maxPriceLabel}：${(answers.maxPriceNumeric ?? '').trim()}。`,
          highlight: false,
          replaceWholeParagraph: true,
        }] as TemplateReplacement[])
      : [
          { targetText: '最高限价1', ...buildReplacement(`${maxPriceLabel}（大写）`, stripTrailingZheng(answers.maxPriceChinese)) },
          { targetText: '最高限价2', ...buildReplacement(`${maxPriceLabel}（小写）`, answers.maxPriceNumeric) },
        ]),
    // 工期及进度要求：选「无」时导出不再落「无」字（2026-09-21，与预览端对齐——预览对
    // scheduleRequirementsType!=='have' 整行条件渲染省略）；空值+shouldDeleteLine → 整段删除
    // {{工期及进度要求}} 占位段落（同「提交成果要求/服务内容」选无删除行的既有模式）；
    // 2026-11-23 起值前置「N、工期及进度要求：」标签行（模板裸占位段无标签，见 withScheduleLabel）
    {
      targetText: '工期及进度要求',
      ...buildReplacement('工期及进度要求', withScheduleLabel(answers, opts.scheduleLabelNo ?? '3'), true),
      isHierarchicalText: true,
      shouldDeleteLine: answers.scheduleRequirementsType === 'none',
    },
    { targetText: '报名方式及条件', ...buildReplacement('供应商资格条件及采购文件获取', answers.registrationMethod), isHierarchicalText: true },
    // 公开招标公告三占位符（2026-11-20 模板适配）：资格审查方式（短句，非层级）、
    // 资格条件/招标文件获取（多行层级文本）；标签文字同名（如「3、资格审查方式：」）
    // 不受影响——renderTemplateXml 仅匹配 {{…}} 包裹文本
    { targetText: '资格审查方式', ...buildReplacement('资格审查方式', answers.qualificationReviewMethod) },
    { targetText: '资格条件', ...buildReplacement('资格条件', answers.qualificationConditions), isHierarchicalText: true },
    { targetText: '招标文件获取', ...buildReplacement('招标文件获取', answers.documentAcquisition), isHierarchicalText: true },
    // 模板占位符为编号式：{{公示期限1}}（起）/ {{公示期限2}}（止）
    { targetText: '公示期限1', ...buildReplacement('公示期（起）', formatAnnouncementDateToChinese(answers.announcementStart || '')) },
    { targetText: '公示期限2', ...buildReplacement('公示期（止）', formatAnnouncementDateToChinese(answers.announcementEnd || '')) },
    { targetText: '开标时间', ...buildReplacement(openTimeLabel, formatBidOpeningTime(answers.bidOpeningTime, answers.bidOpeningTimeType)) },
    { targetText: '开标地点', ...buildReplacement(openLocationLabel, answers.openingLocation) },
    { targetText: '联系人', ...buildReplacement('联系人', answers.contactName) },
    { targetText: '联系电话', ...buildReplacement('联系电话', answers.contactPhone) },
    { targetText: '联系邮箱', ...buildReplacement('联系邮箱', answers.contactEmail) },
    { targetText: '落款日期', ...buildReplacement('落款日期', formatAnnouncementDateToChinese(answers.signatureDate || '')) },
  ];
}

export function buildInternalBiddingAnnouncementPlan(
  answers: AnnouncementDraft,
  opts: { tenderType?: string } = {},
): TemplateReplacement[] {
  return buildInvitedBiddingAnnouncementPlan(answers, opts);
}

export function buildSingleSourceAnnouncementPlan(
  answers: AnnouncementDraft,
): TemplateReplacement[] {
  return [
    { targetText: '项目名称', ...buildReplacement('项目名称', answers.projectName) },
    { targetText: '项目概况和采购内容', ...buildReplacement('项目概况和采购内容', answers.projectOverview), isHierarchicalText: true },
    // 模板占位符为 {{最高限价1}}（大写）/ {{最高限价2}}（小写）
    // 金额文字模式（2026-12-02）：同采购公告——整段替换为「拟采购货物预算金额：原文。」（直接采购公告模板已冻结）
    ...(isTextAmount(answers.maxPriceNumeric)
      ? ([{
          targetText: '最高限价1',
          replacementText: `拟采购货物预算金额：${(answers.maxPriceNumeric ?? '').trim()}。`,
          highlight: false,
          replaceWholeParagraph: true,
        }] as TemplateReplacement[])
      : [
          { targetText: '最高限价1', ...buildReplacement('预算金额（大写）', stripTrailingZheng(answers.maxPriceChinese)) },
          { targetText: '最高限价2', ...buildReplacement('预算金额（小写）', answers.maxPriceNumeric) },
        ]),
    { targetText: '论证意见', ...buildReplacement('论证意见', answers.argumentOpinion), isHierarchicalText: true },
    { targetText: '供应商名称', ...buildReplacement('供应商名称', answers.supplierName) },
    { targetText: '供应商地址', ...buildReplacement('供应商地址', answers.supplierAddress) },
    // 模板占位符为 {{公示期限1}}（起）/ {{公示期限2}}（止）/ {{公示期限3}}（天数）
    { targetText: '公示期限1', ...buildReplacement('公示期（起）', formatAnnouncementDateToChinese(answers.announcementStart || '')) },
    { targetText: '公示期限2', ...buildReplacement('公示期（止）', formatAnnouncementDateToChinese(answers.announcementEnd || '')) },
    { targetText: '公示期限3', ...buildReplacement('公示天数', answers.announcementDays) },
    { targetText: '采购地点', ...buildReplacement('采购地点', answers.openingLocation) },
    { targetText: '采购时间', ...buildReplacement('采购时间', formatAnnouncementDateToChinese(answers.procurementTime || '')) },
    { targetText: '落款日期', ...buildReplacement('落款日期', formatAnnouncementDateToChinese(answers.signatureDate || '')) },
  ];
}

/** 变更/补遗公告「四、开标时间：」节的按方式取词（2026-12-16，术语基线第 8 节；与流标公告同手法）：
 *  招标两份仍是「开标时间」；谈判、询比、竞价写「开启时间」；直接采购写「商谈时间」。
 *  未带方式（undefined）一律按招标口径——模板固定串不动，只换前缀与未填提示的标签。 */
function changeAddendumOpeningTimeReplacements(
  tenderType?: string,
): { fixed: TemplateReplacement[]; openTime: string } {
  const { isNonTender, openTime } = resolveAnnouncementOpeningLabels(tenderType);
  return {
    fixed: isNonTender
      ? ([{ targetText: '四、开标时间：', replacementText: `四、${openTime}：`, highlight: false, matchLiteralSubstring: true }] as TemplateReplacement[])
      : [],
    openTime,
  };
}

/** 变更公告替换计划（2026-11-11 变更体系）：模板=变更公告模板.docx（克隆流标版式）。
 *  变更内容=字段级「label：from → to」逐行文本（isHierarchicalText 分段渲染）。 */
export function buildChangeNoticeAnnouncementPlan(
  answers: AnnouncementDraft,
  opts: { tenderType?: string } = {},
): TemplateReplacement[] {
  const opening = changeAddendumOpeningTimeReplacements(opts.tenderType);
  return [
    ...opening.fixed,
    { targetText: '项目名称', ...buildReplacement('项目名称', answers.projectName) },
    { targetText: '项目编号', ...buildReplacement('项目编号', answers.projectCode) },
    { targetText: '变更轮次', ...buildReplacement('澄清或修改轮次', answers.changeRound) },
    // 开标时间（2026-12-08 用户裁定：变更/补遗公告必须载明——未调整=当前生效值，调整=新值）
    { targetText: '开标时间', ...buildReplacement(opening.openTime, formatBidOpeningTime(answers.bidOpeningTime, answers.bidOpeningTimeType)) },
    { targetText: '变更理由', ...buildReplacement('澄清或修改事由', answers.changeReason) },
    { targetText: '变更内容', ...buildReplacement('澄清或修改内容', answers.changeContent), isHierarchicalText: true },
    { targetText: '公示期限', replacementText: formatPublicityPeriodRange(answers) || '3日', highlight: false },
    { targetText: '落款日期', ...buildReplacement('落款日期', formatAnnouncementDateToChinese(answers.signatureDate || '')) },
  ];
}

/** 补遗公告替换计划：与变更公告同构（轮次/事由/内容），模板=补遗公告模板.docx。 */
export function buildAddendumAnnouncementPlan(
  answers: AnnouncementDraft,
  opts: { tenderType?: string } = {},
): TemplateReplacement[] {
  const opening = changeAddendumOpeningTimeReplacements(opts.tenderType);
  return [
    ...opening.fixed,
    { targetText: '项目名称', ...buildReplacement('项目名称', answers.projectName) },
    { targetText: '项目编号', ...buildReplacement('项目编号', answers.projectCode) },
    { targetText: '变更轮次', ...buildReplacement('澄清或修改轮次', answers.changeRound) },
    // 开标时间（2026-12-08 用户裁定：变更/补遗公告必须载明——未调整=当前生效值，调整=新值）
    { targetText: '开标时间', ...buildReplacement(opening.openTime, formatBidOpeningTime(answers.bidOpeningTime, answers.bidOpeningTimeType)) },
    { targetText: '变更理由', ...buildReplacement('澄清或修改事由', answers.changeReason) },
    { targetText: '变更内容', ...buildReplacement('澄清或修改内容', answers.changeContent), isHierarchicalText: true },
    { targetText: '公示期限', replacementText: formatPublicityPeriodRange(answers) || '3日', highlight: false },
    { targetText: '落款日期', ...buildReplacement('落款日期', formatAnnouncementDateToChinese(answers.signatureDate || '')) },
  ];
}

export function buildFailedBidAnnouncementPlan(
  answers: AnnouncementDraft,
  opts: { tenderType?: string } = {},
): TemplateReplacement[] {
  const { isNonTender, openTime, openPlace } = resolveAnnouncementOpeningLabels(opts.tenderType);
  return [
    ...(isNonTender
      ? ([
          // 固定前缀：谈判/询比/竞价「开启」、直接采购「商谈」（2026-12-16，基线第 8 节）
          { targetText: '三、开标时间：', replacementText: `三、${openTime}：`, highlight: false, matchLiteralSubstring: true },
          { targetText: '开标地点：', replacementText: `${openPlace}：`, highlight: false, matchLiteralSubstring: true },
        ] as TemplateReplacement[])
      : []),
    { targetText: '项目名称', ...buildReplacement('项目名称', answers.projectName) },
    { targetText: '项目简要说明', ...buildReplacement('项目简要说明', answers.projectBriefDescription), isHierarchicalText: true },
    { targetText: '开标时间', ...buildReplacement(openTime, formatBidOpeningTime(answers.bidOpeningTime, answers.bidOpeningTimeType)) },
    // 开标地点（2026-12-04 用户裁定）：模板固定串已占位符化（{{开标地点}}），取表单值——
    // 与采购公告同口径；未填导出「请填写开标地点／开启地点／商谈地点」高亮
    { targetText: '开标地点', ...buildReplacement(openPlace, answers.openingLocation) },
    { targetText: '流标原因', ...buildReplacement('项目终止（重新采购）原因', answers.resultInfo), isHierarchicalText: true },
    // 公示期（2026-11-06 用户裁定）：模板原硬编码「1日」已占位符化；正文取起止选择器
    // 所选区间（与公开端显示窗口同源），未填兜底法定 3 日
    { targetText: '公示期限', replacementText: formatPublicityPeriodRange(answers) || '3日', highlight: false },
    { targetText: '落款日期', ...buildReplacement('落款日期', formatAnnouncementDateToChinese(answers.signatureDate || '')) },
  ];
}

export function buildWinningBidAnnouncementPlan(
  answers: AnnouncementDraft,
  opts: { tenderType?: string } = {},
): TemplateReplacement[] {
  // 直接采购（SINGLE_SOURCE）：第四节前缀与未填提示出「商谈时间／商谈地点」（基线第 8 节）；
  // 第五节表头「供应商名称」「响应报价（元）」与引导句仍随非招标分支，不另出词
  const { isLegalTender, isNonTender, openTime, openPlace } = resolveAnnouncementOpeningLabels(opts.tenderType);
  const limitLabel = isLegalTender ? '最高投标限价' : '最高限价';
  const partyLabel = isNonTender ? '供应商' : '投标人';

  // Collect dynamic bidders（含中标行标记，2026-12-08 多家中标）
  const bidders: Array<{ name: string; price: string; winner: boolean }> = [];
  for (let i = 1; i <= 20; i++) {
    const name = answers[`bidder${i}Name`] ?? '';
    const price = answers[`bidder${i}Price`] ?? '';
    if (name.trim() || price.trim()) {
      bidders.push({ name, price, winner: answers[`bidder${i}Winner`] === '1' });
    }
  }
  // 中标行集合：勾选「中标」的行；无任何勾选回退第一名（存量草稿零变化）
  const winnerSet = bidders.filter((b) => b.winner);
  const effectiveWinners = winnerSet.length > 0 ? winnerSet : (bidders[0] ? [bidders[0]] : []);
  // 公示列值标签（2026-12-08 用户裁定）：折扣比例/综合评分模式下未填提示随列名——
  // 「请填写折扣比例N」「请填写综合评分N」（targetText 仍对模板 {{报价N}} 占位符）
  const priceLabel = answers.bidderPriceMode === 'discount' ? '折扣比例' : answers.bidderPriceMode === 'score' ? '综合评分' : '报价';

  // Build replacement plan
  const replacements: TemplateReplacement[] = [
    // 单模板按方式切换固定文书词（2026-12-14 文书裁定，置于占位符替换之前防误伤用户输入）
    ...(isLegalTender
      ? ([
          { targetText: '三、最高限价：', replacementText: '三、最高投标限价：', highlight: false, matchLiteralParagraph: true },
          ...(!isTextAmount(answers.maxPrice)
            ? [{ targetText: '最高限价：人民币', replacementText: '最高投标限价：人民币', highlight: false, matchLiteralSubstring: true }]
            : []),
          { targetText: '已按规定程序完成评标及定标', replacementText: '已按法定招标程序完成开标、评标、定标', highlight: false, matchLiteralSubstring: true },
          { targetText: '投标人（供应商）名称', replacementText: '投标人名称', highlight: false, matchLiteralParagraph: true },
          // 第八节异议句（2026-12-16 终审：基线第 2 节「响应方／发起方」按方式取词）——招标：投标人、招标人
          { targetText: '投标人（供应商）或者其他利害关系人', replacementText: '投标人或者其他利害关系人', highlight: false, matchLiteralSubstring: true },
          { targetText: '向招标人（采购人）提出', replacementText: '向招标人提出', highlight: false, matchLiteralSubstring: true },
        ] as TemplateReplacement[])
      : isNonTender
        ? ([
            // 固定前缀按方式取词（2026-12-16）：谈判/询比/竞价「开启」、直接采购「商谈」
            { targetText: '四、开标时间：', replacementText: `四、${openTime}：`, highlight: false, matchLiteralSubstring: true },
            { targetText: '开标地点：', replacementText: `${openPlace}：`, highlight: false, matchLiteralSubstring: true },
            { targetText: '已按规定程序完成评标及定标', replacementText: '已按采购文件规定完成评审及定标', highlight: false, matchLiteralSubstring: true },
            { targetText: '投标人（供应商）名称', replacementText: '供应商名称', highlight: false, matchLiteralParagraph: true },
            // 第八节异议句（2026-12-16 终审）：非招标含直接采购——供应商、采购人
            { targetText: '投标人（供应商）或者其他利害关系人', replacementText: '供应商或者其他利害关系人', highlight: false, matchLiteralSubstring: true },
            // 异议期限（2026-12-16 裁定）：非招标两套期限并存（采购文件「知道之日起 2 日内」、公告「公示期内」）——
            // 公告句写成「知道公示内容之日起 2 日内且在公示期内」，与采购文件同口径；招标维持法定「公示期内」
            { targetText: '应当在公示期内通过本平台或书面形式', replacementText: '应当在知道公示内容之日起 2 日内且在公示期内通过本平台或书面形式', highlight: false, matchLiteralSubstring: true },
            { targetText: '向招标人（采购人）提出', replacementText: '向采购人提出', highlight: false, matchLiteralSubstring: true },
          ] as TemplateReplacement[])
        : []),
    { targetText: '项目名称', ...buildReplacement('项目名称', answers.projectName) },
    { targetText: '项目简要说明', ...buildReplacement('项目简要说明', answers.projectBriefDescription), isHierarchicalText: true },
    // 模板占位符为编号式：{{最高限价1}}（大写）/ {{最高限价2}}（小写）——
    // 金额文字模式（2026-12-02；2026-12-08 补冒号；2026-12-14 招标口径「最高投标限价」）：
    // 整段替换为「最高[投标]限价：原文。」
    ...(isTextAmount(answers.maxPrice)
      ? ([{
          targetText: '最高限价1',
          replacementText: `${limitLabel}：${(answers.maxPrice ?? '').trim()}。`,
          highlight: false,
          replaceWholeParagraph: true,
        }] as TemplateReplacement[])
      : [
          { targetText: '最高限价1', ...buildReplacement(`${limitLabel}（大写）`, stripTrailingZheng(answers.maxPriceChinese)) },
          { targetText: '最高限价2', ...buildReplacement(`${limitLabel}（小写）`, answers.maxPrice) },
        ]),
    { targetText: '开标时间', ...buildReplacement(openTime, formatBidOpeningTime(answers.bidOpeningTime, answers.bidOpeningTimeType)) },
    // 开标地点（2026-12-04 用户裁定）：模板固定串已占位符化（{{开标地点}}），取表单值——
    // 与采购公告同口径；未填导出「请填写开标地点／开启地点／商谈地点」高亮
    { targetText: '开标地点', ...buildReplacement(openPlace, answers.openingLocation) },
    // 第五点公示列表头（2026-12-08 用户裁定，三选一；2026-12-14 模板表头由「投标人报价（元）」改「投标报价（元）」，
    // 非招标默认切「响应报价（元）」）：折扣比例/综合评分模式下替换为所选列名。表头单元格文字被
    // <w:br/> 拆成两个 run，走 matchLiteralParagraph（按段落拼接文本定位整段重建）
    ...((answers.bidderPriceMode === 'discount' || answers.bidderPriceMode === 'score')
      ? ([{
          targetText: '投标报价（元）',
          replacementText: answers.bidderPriceMode === 'score' ? '综合评分' : '折扣比例',
          highlight: false,
          matchLiteralParagraph: true,
        }] as TemplateReplacement[])
      : isNonTender
        ? ([{
            targetText: '投标报价（元）',
            replacementText: '响应报价（元）',
            highlight: false,
            matchLiteralParagraph: true,
          }] as TemplateReplacement[])
        : []),
    // 正文「{{项目名称}}的中标人为{{投标单位1}}，中标金额为人民币{{中标金额1}}（¥{{中标金额2}}）（含税价）」：
    // 第一名报价大小写；金额文字模式（2026-12-02）整段替换（段落内含项目名称/投标单位占位符，
    // 整句以 answers 现值拼装，与逐占位符替换结果一致）。
    // 折扣比例模式（2026-12-08 用户裁定）：第六点改「中标折扣为×××。」直出——折扣值形如 13%、
    // 1%，不做大写包裹（优先于金额文字模式判定，与预览端同口径）
    ...(answers.bidderPriceMode === 'score'
      // 综合评分（2026-12-08 用户裁定三选一，与折扣比例同构）：公示列为评分（值存 bidderNPrice），
      // 第六点「中标综合得分为/分别为×××。」直出、不做大写包裹（金额不披露），整段替换
      ? ([{
          targetText: '中标金额1',
          replacementText: effectiveWinners.length >= 2
            ? `${(answers.projectName ?? '').trim()}的中标人为${effectiveWinners.map((w) => w.name.trim()).join('、')}，中标综合得分分别为${effectiveWinners.map((w) => w.price.trim()).join('、')}。`
            : `${(answers.projectName ?? '').trim()}的中标人为${effectiveWinners[0]?.name.trim() ?? ''}，中标综合得分为${effectiveWinners[0]?.price.trim() ?? ''}。`,
          highlight: false,
          replaceWholeParagraph: true,
        }] as TemplateReplacement[])
      : effectiveWinners.length >= 2
      // 多家中标（2026-12-08 用户裁定：各家金额/折扣）：模板单家句式整段替换为列举句。
      // 数值金额按「人民币大写（¥小写）」逐家；文字金额（按合同约定等）直列；全为文字时不带（含税价）。
      ? ([{
          targetText: '中标金额1',
          replacementText: (() => {
            const proj = (answers.projectName ?? '').trim();
            const names = effectiveWinners.map((w) => w.name.trim()).join('、');
            if (answers.bidderPriceMode === 'discount') {
              return `${proj}的中标人为${names}，中标折扣分别为${effectiveWinners.map((w) => w.price.trim()).join('、')}。`;
            }
            const parts = effectiveWinners.map((w) =>
              isTextAmount(w.price)
                ? w.price.trim()
                : `人民币${numberToChineseUppercase(w.price)}（¥${w.price.trim()}）`,
            );
            const suffix = effectiveWinners.every((w) => isTextAmount(w.price)) ? '' : '（含税价）';
            return `${proj}的中标人为${names}，中标金额分别为${parts.join('、')}${suffix}。`;
          })(),
          highlight: false,
          replaceWholeParagraph: true,
        }] as TemplateReplacement[])
      : bidders.length > 0
        ? answers.bidderPriceMode === 'discount'
          ? ([{
              targetText: '中标金额1',
              replacementText: `${(answers.projectName ?? '').trim()}的中标人为${bidders[0].name.trim()}，中标折扣为${bidders[0].price.trim()}。`,
              highlight: false,
              replaceWholeParagraph: true,
            }] as TemplateReplacement[])
          : isTextAmount(bidders[0].price)
            ? ([{
                targetText: '中标金额1',
                replacementText: `${(answers.projectName ?? '').trim()}的中标人为${bidders[0].name.trim()}，中标金额为${bidders[0].price.trim()}。`,
                highlight: false,
                replaceWholeParagraph: true,
              }] as TemplateReplacement[])
            : [
                { targetText: '中标金额1', ...buildReplacement('中标金额（大写）', numberToChineseUppercase(bidders[0].price)) },
                { targetText: '中标金额2', ...buildReplacement('中标金额（小写）', bidders[0].price) },
              ]
        : []),
    // 公示期（2026-09-07 占位符化；2026-11-06 改起止选择）：正文取公示期起止区间
    // （draft.announcementStart/End，与公开端显示窗口同源），未填兜底法定 3 日
    { targetText: '公示期限', replacementText: formatPublicityPeriodRange(answers) || '3日', highlight: false },
  ];

  // Generate the full bidder table as a replacement
  // The template has 4 table rows: header + 3 data rows
  // We replace the entire bidder data section with dynamic rows
  if (bidders.length > 0) {
    replacements.push(
      { targetText: '投标单位1', ...buildReplacement(`${partyLabel}1`, bidders[0]?.name ?? '') },
      { targetText: '报价1', ...buildReplacement(priceLabel + '1', bidders[0]?.price ?? '') },
      { targetText: '备注', ...buildReplacement('备注', answers.bidder1Remark) },
    );

    // If only 1 bidder, fill row 2 & 3 with the bidder name but mark for deletion if needed
    if (bidders.length >= 2) {
      replacements.push(
        { targetText: '投标单位2', ...buildReplacement(`${partyLabel}2`, bidders[1]?.name ?? '') },
        { targetText: '报价2', ...buildReplacement(priceLabel + '2', bidders[1]?.price ?? '') },
      );
    } else {
      // Clear row 2 & 3 placeholders
      replacements.push(
        { targetText: '投标单位2', replacementText: '', highlight: false },
        { targetText: '报价2', replacementText: '', highlight: false },
      );
    }

    if (bidders.length >= 3) {
      replacements.push(
        { targetText: '投标单位3', ...buildReplacement(`${partyLabel}3`, bidders[2]?.name ?? '') },
        { targetText: '报价3', ...buildReplacement(priceLabel + '3', bidders[2]?.price ?? '') },
      );
    } else {
      replacements.push(
        { targetText: '投标单位3', replacementText: '', highlight: false },
        { targetText: '报价3', replacementText: '', highlight: false },
      );
    }

    // >3 家（2026-12-08 修复配套）：模板表格固定三行，>3 家由 service 的
    // adjustWinningBidTableRows 克隆第三行注入 {{投标单位N}}/{{报价N}}（N≥4）——
    // 此前 plan 只出到第三家，注入行的占位符无替换项，发布正文残留 {{投标单位4}} 等字样
    for (let i = 4; i <= bidders.length; i++) {
      replacements.push(
        { targetText: `投标单位${i}`, ...buildReplacement(`${partyLabel}${i}`, bidders[i - 1]?.name ?? '') },
        { targetText: `报价${i}`, ...buildReplacement(`${priceLabel}${i}`, bidders[i - 1]?.price ?? '') },
      );
    }
  }

  replacements.push(
    { targetText: '落款日期', ...buildReplacement('落款日期', formatAnnouncementDateToChinese(answers.signatureDate || '')) },
  );

  return replacements;
}

// ─── 中标通知书 ───

export type NotificationLetterDraft = {
  projectName?: string;
  winnerName?: string;
  winnerPrice?: string;
  winnerPriceChinese?: string;
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  signatureDate?: string;
};

export function buildNotificationLetterPlan(
  draft: NotificationLetterDraft,
): TemplateReplacement[] {
  // formatAnnouncementDateToChinese already handles Chinese date (pass through), ISO date (convert), and empty
  const chineseDate = formatAnnouncementDateToChinese(draft.signatureDate || '');
  return [
    { targetText: '中标单位名称', ...buildReplacement('中标人名称', draft.winnerName) },
    { targetText: '项目名称', ...buildReplacement('项目名称', draft.projectName) },
    { targetText: '中标金额1', ...buildReplacement('中标金额1', draft.winnerPrice) },
    { targetText: '中标金额2', ...buildReplacement('中标金额2', draft.winnerPriceChinese) },
    { targetText: '联系人', replacementText: draft.contactName?.trim() || ' ', highlight: false },
    { targetText: '联系电话', replacementText: draft.contactPhone?.trim() || ' ', highlight: false },
    { targetText: '联系邮箱', replacementText: draft.contactEmail?.trim() || ' ', highlight: false },
    { targetText: '落款日期', replacementText: chineseDate || ' ', highlight: false },
  ];
}

// ─── 直接采购备案表（集团采购管理办法 附件6，2026-09-28）───

export type DirectFilingDraft = {
  /** 项目编号（统一命名用） */
  projectCode?: string;
  projectName?: string;
  /** 采购人名称 */
  purchaserName?: string;
  /** 备案时间（ISO/中文日期均可，渲染归一为中文日期） */
  filingDate?: string;
  /** 成交金额（元，小写） */
  amount?: string;
  /** 成交金额大写 */
  amountChinese?: string;
  /** 审批资料是否齐全：是/否 */
  approvalsComplete?: string;
  /** 商谈报告：有/无 */
  hasNegotiationReport?: string;
  /** 成交供应商确认单：有/无 */
  hasWinnerConfirmation?: string;
  /** 成交通知书：有/无 */
  hasNotificationLetter?: string;
  /** 合同书：有/无 */
  hasContract?: string;
  /** 备案意见：同意/不同意 */
  filingOpinion?: string;
  /** 签字（经办人） */
  signatory?: string;
  remark?: string;
};

/** 勾选框渲染：'是' → 是☑ 否□；值缺省/非法 → 双空框 */
function toCheckBox(value: string | undefined, yes: string, no: string): string {
  if (value === yes) return `${yes} ☑　${no} □`;
  if (value === no) return `${yes} □　${no} ☑`;
  return `${yes} □　${no} □`;
}

/** 直接采购商谈报告（2026-11-18）：模板 直接采购评审报告模板.docx 十占位——
 *  封面（采购人名称/封面时间）+ 五章（项目概况/供应商名称×2/商谈地点/商谈时间/
 *  商谈小组成员/监督人员/商谈过程/最终报价）；空值置空格防未填红显残留 */
export function buildDirectTalkReportPlan(draft: {
  purchaserName?: string; coverDate?: string; projectOverview?: string; supplierName?: string;
  openingPlace?: string; openingTime?: string; expertMembers?: string; supervisors?: string;
  talkProcess?: string; finalQuote?: string;
}): TemplateReplacement[] {
  return [
    { targetText: '采购人名称', ...buildReplacement('采购人名称', draft.purchaserName) },
    { targetText: '封面时间', replacementText: formatAnnouncementDateToChinese(draft.coverDate || '') || ' ', highlight: false },
    { targetText: '项目概况', ...buildReplacement('项目概况', draft.projectOverview) },
    { targetText: '供应商名称', ...buildReplacement('供应商名称', draft.supplierName) },
    { targetText: '开标地点', ...buildReplacement('商谈地点', draft.openingPlace) },
    { targetText: '开标时间', replacementText: draft.openingTime?.trim() || ' ', highlight: false },
    { targetText: '专家组成员', ...buildReplacement('商谈小组成员', draft.expertMembers) },
    { targetText: '监督人员', ...buildReplacement('监督人员', draft.supervisors) },
    { targetText: '商谈过程', ...buildReplacement('商谈过程', draft.talkProcess), isHierarchicalText: true },
    { targetText: '最终报价', ...buildReplacement('最终报价', draft.finalQuote) },
  ];
}

export function buildDirectFilingPlan(draft: DirectFilingDraft): TemplateReplacement[] {
  const filingDate = formatAnnouncementDateToChinese(draft.filingDate || '');
  const amount = draft.amount?.trim();
  return [
    { targetText: '备案时间', replacementText: filingDate || ' ', highlight: false },
    { targetText: '采购人名称', ...buildReplacement('采购人名称', draft.purchaserName) },
    { targetText: '项目名称', ...buildReplacement('项目名称', draft.projectName) },
    { targetText: '中标金额小写', replacementText: amount ? `${amount}元` : ' ', highlight: false },
    { targetText: '中标金额大写', ...buildReplacement('成交金额大写', draft.amountChinese) },
    { targetText: '审批资料是否齐全', replacementText: toCheckBox(draft.approvalsComplete, '是', '否'), highlight: false },
    { targetText: '商谈报告', replacementText: toCheckBox(draft.hasNegotiationReport, '有', '无'), highlight: false },
    { targetText: '中选供应商确认单', replacementText: toCheckBox(draft.hasWinnerConfirmation, '有', '无'), highlight: false },
    { targetText: '中选通知书', replacementText: toCheckBox(draft.hasNotificationLetter, '有', '无'), highlight: false },
    { targetText: '合同书', replacementText: toCheckBox(draft.hasContract, '有', '无'), highlight: false },
    { targetText: '备案意见', replacementText: toCheckBox(draft.filingOpinion, '同意', '不同意'), highlight: false },
    { targetText: '备案签字', replacementText: draft.signatory?.trim() || ' ', highlight: false },
    { targetText: '备注', replacementText: draft.remark?.trim() || ' ', highlight: false },
  ];
}

/** 封面项目编号行（2026-11-12 用户裁定）：五模板封面 {{项目名称}} 段下方裸编号占位
 *  {{项目编号}}（无「项目编号：」标签）；项目上下文导出填 projectCode，独立页导出置
 *  空串——占位符仍被消费，防未填红显残留。 */
export function buildCoverProjectCodeReplacements(
  projectCode?: string | null,
): Array<{ targetText: string; replacementText: string; highlight: boolean }> {
  // targetText 约定不带花括号（renderTemplateXml 搜索时自动包 {{}}——与 tenant-tokens 同口径）
  return [
    { targetText: '项目编号', replacementText: projectCode?.trim() || '', highlight: false },
  ];
}
