/**
 * 历史数据导入（2026-11-30）：文件夹扫描件 → 采购方式阶段 的自动归集与垃圾文件过滤。
 * 纯函数、前后端零依赖——匹配对象是「相对路径全文（小写）」，子目录名与文件名同权参与
 * （实操中历史归档的目录名「3-招标文件/」比文件名更可靠）。
 * 未命中或命中方式不具备的阶段 → null（进待归集池，用户拖拽归位）。
 */

/** 有序规则：先命中先归位。顺序即优先级——「招标公告」必须先于「招标文件」、
 * 「中标/成交」先于「评标」、备案表最前（直接采购尾段专属）。 */
const STAGE_RULES: ReadonlyArray<{ stageKey: string; keywords: string[] }> = [
  { stageKey: 'DIRECT_PURCHASE_FILING', keywords: ['备案表', '备案'] },
  { stageKey: 'PUBLIC_ANNOUNCEMENT', keywords: ['公告', '公示'] },
  { stageKey: 'AWARD_DECISION', keywords: ['中标', '成交', '定标', '评审结果'] },
  { stageKey: 'CONTRACT', keywords: ['合同', '协议'] },
  { stageKey: 'EXPERT_SELECTION', keywords: ['专家', '评审组', '评标委员会', '评委', '抽取'] },
  { stageKey: 'BID_EVALUATION', keywords: ['开标', '评标', '唱标', '投标', '报价', '澄清', '答疑', '评分', '评审报告'] },
  { stageKey: 'SUPPLIER_INVITATION', keywords: ['邀请'] },
  { stageKey: 'TENDER_DOCUMENT', keywords: ['招标文件', '谈判文件', '询比文件', '竞价文件', '采购文件', '标书'] },
  { stageKey: 'INITIATION', keywords: ['立项', '审批', '请示', '批复'] },
  { stageKey: 'PROCUREMENT_DEMAND', keywords: ['需求', '技术要求', '任务书'] },
];

/** 垃圾文件判定：隐藏段（. 开头目录/文件）、macOS 资源叉、Office 临时锁、系统缩略库。 */
const JUNK_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

/** 可上传扩展名（2026-11-30）：镜像后端 upload/attachment-rules.ts 的 10 扩展白名单——
 *  文件夹扫描时白名单外文件计入「不支持的格式」不进清单（上传端会拒收）。 */
export const SUPPORTED_EXTENSIONS = ['png', 'jpg', 'jpeg', 'doc', 'docx', 'xls', 'xlsx', 'pdf', 'zip', 'rar'] as const;

export function isSupportedExtension(fileName: string): boolean {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0) return false;
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(fileName.slice(idx + 1).toLowerCase());
}

export function isJunkPath(relativePath: string): boolean {
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  return segments.some((seg) => {
    const lower = seg.toLowerCase();
    if (lower.startsWith('.')) return true;
    if (JUNK_NAMES.has(lower)) return true;
    if (lower.startsWith('~$')) return true;
    if (lower === '__macosx') return true;
    return false;
  });
}

/**
 * 按「文件相对路径 → 阶段」归集；methodStages 为当前采购方式的阶段 key 列表
 * （PROCUREMENT_METHOD_STAGES[method].map(s=>s.key)），命中的阶段不在方式内则视为
 * 未命中（继续尝试后续规则），全部未命中返回 null。
 */
export function classifyFileStage(relativePath: string, methodStages: string[]): string | null {
  const hay = relativePath.toLowerCase();
  for (const rule of STAGE_RULES) {
    if (!methodStages.includes(rule.stageKey)) continue;
    if (rule.keywords.some((kw) => hay.includes(kw))) return rule.stageKey;
  }
  return null;
}
