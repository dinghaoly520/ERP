/**
 * 文件缓存路径 / 文件名 / 归档文本 工具（纯函数，无 Nest 依赖）。
 *
 * 从 project-management.service.ts 抽离（2026-08 审计 P1：拆上帝服务）。
 *  - getUploadDir / get*CachePath           本地文件缓存目录与路径（/tmp 与 uploads/project-management）
 *  - sanitizeFileName / normalizeUploadedFileName  上传文件名清理与 latin1→utf8 修复
 *  - buildStageAnalysisFingerprint          阶段分析缓存指纹
 *  - isLabelLine / normalizeStageMatchText   归档/需求文本标签判定与阶段名归一
 *
 * 全部零依赖（node:path / node:fs 基础 API），无 prisma/AI/storage。
 */
import { mkdir } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';

  /** 采购文件文本缓存路径（纯函数，只算路径、不建目录）。只删不写的调用方用它——删除不必顺手把目录建出来 */
  export function tenderTextCachePathFor(projectId: string): string {
    // /tmp 始终可写，避免 uploads/project-management 目录不存在
    return join('/tmp', 'project-management-cache', `tender-text-${projectId}.txt`);
  }

  /** 采购文件文本缓存路径。先建目录再返回：调用方拿到就要读写文件 */
  export function getTenderTextCachePath(projectId: string): string {
    mkdir('/tmp/project-management-cache', { recursive: true }).catch(() => {});
    return tenderTextCachePathFor(projectId);
  }
  /**
   * 判定 TENDER_DOCUMENT 阶段附件是否为「采购文件」主文件（开标时间/概况/获取时间的提取来源）。
   * 正向：文件名含 采购文件/招标文件（系统各采购方式生成的文件名均为「××采购文件.docx」）。
   * 排除词用精确组合而非裸词——裸词「合同|需求|立项」会误伤项目名（实测
   * 「SWHI-JJ-2026092601-合同及编-竞价采购文件-20260926.docx」被「合同」二字排除，
   * 导致上传时不提取开标时间、AI 提取按钮误报「未上传采购文件」）。
   * project-detail-panel.tsx 的前端预检保持同款正则（后端判定为准，预检仅快速反馈）。
   */
  export function isTenderMainFile(fileName: string): boolean {
    // 谈判文件=谈判采购导出命名（tender-write.service 统一命名 typeLabel），2026-11-12 前漏网致上传后字段提取整段跳过
    return /采购文件|招标文件|谈判文件/.test(fileName)
      && !/审批表|公告|通知书|采购合同|合同书|合同文本|合同协议|需求书|需求文件|需求说明|需求清单|立项申请|立项报告|立项书/.test(fileName);
  }

  export function isLabelLine(line: string) {
    return [
      '需求申请人',
      '需求部门',
      '申请采购事项名称',
      '采购方式',
      '采购类别',
      '采购组织形式',
      '是否属于年度预算',
      '申请立项事由',
      '对供方的主要要求',
      '所属项目/合同及编号',
    ].includes(line);
  }

  export function normalizeStageMatchText(stageMatch: string) {
    return stageMatch
      .replace(/INITIATION/g, '项目立项')
      .replace(/TENDER_DOCUMENT/g, '采购文件')
      .replace(/PUBLIC_ANNOUNCEMENT/g, '采购公示')
      .replace(/EXPERT_SELECTION/g, '专家抽取')
      .replace(/BID_EVALUATION/g, '评标过程')
      .replace(/AWARD_DECISION/g, '定标')
      .replace(/CONTRACT/g, '合同');
  }

  export function getUploadDir() {
    return resolve(process.cwd(), 'uploads', 'project-management');
  }

  export function getProjectSummaryCachePath(projectId: string) {
    return resolve(
      process.cwd(),
      'uploads',
      'project-management',
      `summary-${projectId}.json`,
    );
  }

  export function getStageAnalysisCachePath(projectId: string, stageKey: string) {
    return resolve(
      process.cwd(),
      'uploads',
      'project-management',
      `analysis-${projectId}-${stageKey.toLowerCase()}.json`,
    );
  }

  export function getStepAnalysisCachePath(projectId: string, stageKey: string) {
    return resolve(
      process.cwd(),
      'uploads',
      'project-management',
      `step-${projectId}-${stageKey.toLowerCase()}.json`,
    );
  }

  /* ── 分析缓存共享键（2026-11-25 跨账号/跨设备一致性裁定）────────────────────
   * 缓存权威从 API 本地文件迁到 SystemConfig 键值表（DB 共享——多机/多实例/多账号
   * 同读同写一份）；键含轮次——旧文件缓存无轮次维度，多轮项目同 stageKey 两轮行
   * 互踩、指纹永不稳定、每次打开都重生成。上方 *CachePath 仅作 round-1 存量回落读。 */
  export function pmStageAnalysisCacheKey(projectId: string, stageKey: string, round?: number | null): string {
    return `pm-stage-analysis:${projectId}:${stageKey.toLowerCase()}:r${round ?? 1}`;
  }

  export function pmStepAnalysisCacheKey(projectId: string, stageKey: string, round?: number | null): string {
    return `pm-step-analysis:${projectId}:${stageKey.toLowerCase()}:r${round ?? 1}`;
  }

  export function pmSummaryCacheKey(projectId: string): string {
    return `pm-summary:${projectId}`;
  }

  export function buildStageAnalysisFingerprint(
    stageKey: string,
    attachments: Array<{
      objectKey: string;
      createdAt?: Date | null;
      fileSize: number;
    }>,
  ) {
    const fileSignature = attachments
      .map((attachment) =>
        [attachment.objectKey, attachment.fileSize].join('@'),
      )
      .sort()
      .join('|');

    return `${stageKey}:${fileSignature}`;
  }

  /**
   * 落盘用的文件名：主体只留字母数字/中文/下划线/连字符，扩展名只取开头连续的 1–8 位字母数字。
   *
   * 扩展名必须收口（2026-11-25 审查）：落盘文件名会拼进对象键
   * （project-management/<时间戳>-<前缀>-<落盘文件名>），而「引用采购文件」的源键闸只认
   * `[A-Za-z0-9一-龥/_\-.%]`。此前扩展名是原样拼的，这个不变式只是靠上传入口先过了
   * 扩展名白名单才碰巧成立——「用文本替换附件」这条无白名单的入口能造出
   * `…采购文件.docx（终版）` 这样的键，之后被引用时会静默过不了闸（公告发出、没有招标文件）。
   */
  export function sanitizeFileName(fileName: string) {
    const normalizedFileName = normalizeUploadedFileName(fileName);
    const base = basename(normalizedFileName, extname(normalizedFileName));
    // 取扩展名开头的 1–8 位字母数字：`.docx（终版）`、`.docx `、`.doc(1)` 都回到真实扩展名；
    // 连续字母数字超过 8 位的不算扩展名、一点字母数字都没有的也不算，一律落 .bin
    const extension = extname(normalizedFileName).match(/^\.([A-Za-z0-9]{1,8})(?![A-Za-z0-9])/);
    const safeBase = base.replace(/[^a-zA-Z0-9一-龥_-]+/g, '-');
    return `${safeBase}${extension ? `.${extension[1]}` : '.bin'}`;
  }

  export function normalizeUploadedFileName(fileName: string) {
    if (/[\x00-\x7f]*[一-龥]/.test(fileName)) {
      return fileName;
    }

    const decoded = Buffer.from(fileName, 'latin1').toString('utf8');
    return decoded.includes('�') ? fileName : decoded;
  }

/**
 * 生成编辑器 HTML 的纯文本行 diff 摘要（旧 docx buffer vs 新 HTML）。
 * 供采购文件"修改历史"弹窗展示：每次保存记录改了什么。
 * 策略：各自提取纯文本行 → 逐行比对（简单 LCS 太重，用集合差 + 顺序敏感的逐行扫描），
 * 输出"删除 N 行 / 新增 N 行 + 前 5 条变更摘录"，截断至 600 字符。
 */
export async function summarizeHtmlDiff(
  oldDocxBuffer: Buffer,
  newHtml: string,
): Promise<string> {
  try {
    // 延迟加载 mammoth，避免 file-utils 引入时强依赖
    const mammoth = (await import('mammoth')) as any;
    const oldResult = await mammoth.extractRawText({ buffer: oldDocxBuffer });
    const oldText: string = oldResult.value || '';

    // 新 HTML → 纯文本（块级标签转行）
    const newText: string = newHtml
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');

    const oldLines = oldText.split('\n').map(s => s.trim()).filter(Boolean);
    const newLines = newText.split('\n').map(s => s.trim()).filter(Boolean);

    const oldSet = new Set(oldLines);
    const newSet = new Set(newLines);
    const removed = oldLines.filter((l, i) => !newSet.has(l) && (i === 0 || l !== oldLines[i - 1]));
    const added = newLines.filter((l, i) => !oldSet.has(l) && (i === 0 || l !== newLines[i - 1]));

    if (removed.length === 0 && added.length === 0) return '无文本内容变更（可能仅格式调整）';

    const parts: string[] = [];
    if (added.length > 0) {
      parts.push(`新增 ${added.length} 处：` + added.slice(0, 5).map(l => `「${l.slice(0, 40)}${l.length > 40 ? '…' : ''}」`).join('、'));
    }
    if (removed.length > 0) {
      parts.push(`删除 ${removed.length} 处：` + removed.slice(0, 5).map(l => `「${l.slice(0, 40)}${l.length > 40 ? '…' : ''}」`).join('、'));
    }
    if (added.length > 5 || removed.length > 5) parts.push('……等');
    return parts.join('；').slice(0, 600);
  } catch {
    return '内容已更新';
  }
}
