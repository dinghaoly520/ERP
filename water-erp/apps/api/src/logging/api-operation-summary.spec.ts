import * as fs from 'fs';
import * as path from 'path';
import { stripComments } from '../../test/helpers/strip-comments';

/**
 * `@ApiOperation` 的摘要会原样进操作日志的「动作」列与控制台的请求完成行（logging/action-labels.ts），
 * 看的人是管理员与业务人员——摘要里不写工单号、章节号、端口号、实现词和已停用的旧词
 * （2026-12-16 术语终审）。口径见 docs/术语基线-平台口径与法规用语对照表.md 第 3.6 节与第 7 节。
 */

/** 没有豁免目录（供应商模块两个目录 2026-12-16 下午已清完，守卫随之覆盖） */
const PENDING_DIRS: string[] = [];

const PORT_RE = /:30\d\d/;
/** 工单与章节：A-105、TAB-SYNC-01、R9、D2、P3、P7、P1-3、P1-E、A3:、A.2d、§4.6 */
const TICKET_RE = /\b[A-Z]+-\d+|\b[DRP]\d+\b|\bP\d+-[A-Z]\b|\b[A-Z]\d+[:：]|\b[A-Z]\.\d+[a-z]?\b|§/;
/** 标准或办法的条文号：7.2.2.5、4.1.5.1 */
const CLAUSE_RE = /\b\d+\.\d+\.\d+\b/;
/** 已停用的旧词；「口令」只指评标室口令 */
const OLD_WORD_RE = /评审专家|截标|投标文件|采购管理端|开评标端/;
/** 实现词：中间件、算法与协议名、参数名、阶段与状态的枚举值 */
const IMPL_WORD_RE = /Redis|哈希|幂等|\bspec\b|TTL|\btoken\b|sha256|canonical|webSessionId|\bSCM\d+/i;
const ENUM_RE = /\b(DOWNLOAD|SUBMIT|OPENING|EVALUATING|ARCHIVED|ABORTED|PENDING|FAILED|UNKNOWN|BIDDER|PLATFORM|RESET_PENDING|VERIFY_LOCKED|SIGNED|REVOKED)\b/;
/** 摘要里不出现英文（2026-12-16 用户裁定「用户可见文案不允许出现英文字符串」）：只放行格式名、产品名这类按术语基线保留的词；
 *  严重程度「D 级」这类等级字母连同「级」一起放行 */
const ALLOWED_ASCII = new Set(['AI', 'CA', 'PDF', 'CSV', 'Word', 'Excel', 'JSON', 'HTML', 'OCR', 'IP', 'MB', 'ASIP', 'zip', 'txt', 'json', 'pdf', 'jpg', 'png', 'DOCX']);
function englishTokens(text: string): string[] {
  return (text.replace(/[A-D] 级/g, '').match(/[A-Za-z][A-Za-z0-9_.\-/:?=]*/g) ?? []).filter((t) => !ALLOWED_ASCII.has(t));
}

interface SummaryAt { file: string; line: number; summary: string }

/** 取出每个 `@ApiOperation({ summary: '…' })` 的摘要与所在行（单行、多行写法都认） */
function collectSummaries(root: string): SummaryAt[] {
  const out: SummaryAt[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.controller.ts') || entry.name.endsWith('.spec.ts')) continue;
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (PENDING_DIRS.some((d) => rel.startsWith(d))) continue;
      // 去注释后再扫：注释里的工单号不算（报出来的行号与原文件对得上）
      const src = stripComments(fs.readFileSync(full, 'utf8'));
      for (const m of src.matchAll(/@ApiOperation\(\s*\{[\s\S]*?\}\s*\)/g)) {
        const sm = /\bsummary\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/.exec(m[0]);
        if (!sm) continue;
        out.push({ file: rel, line: src.slice(0, m.index).split('\n').length, summary: sm[2] });
      }
    }
  };
  walk(root);
  return out;
}

function violationsOf(summary: string): string[] {
  const hits: string[] = [];
  if (PORT_RE.test(summary)) hits.push('端口号');
  if (TICKET_RE.test(summary)) hits.push('工单号或章节号');
  if (CLAUSE_RE.test(summary)) hits.push('条文号');
  if (OLD_WORD_RE.test(summary)) hits.push('旧词');
  if (/口令/.test(summary.replace(/评标室口令/g, ''))) hits.push('口令（指登录凭据）');
  if (IMPL_WORD_RE.test(summary)) hits.push('实现词');
  if (ENUM_RE.test(summary)) hits.push('枚举值');
  if (englishTokens(summary).length > 0) hits.push(`英文字符串（${englishTokens(summary).join('、')}）`);
  return hits;
}

/** `description` 只进接口文档、不进操作日志：只禁端口号与工单号（参数说明里的英文字段名不在本次范围） */
function descriptionViolationsOf(description: string): string[] {
  const hits: string[] = [];
  if (PORT_RE.test(description)) hits.push('端口号');
  if (/:\d{4,5}\b/.test(description)) hits.push('端口号');
  if (TICKET_RE.test(description)) hits.push('工单号或章节号');
  return hits;
}

function collectDescriptions(root: string): SummaryAt[] {
  const out: SummaryAt[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.controller.ts') || entry.name.endsWith('.spec.ts')) continue;
      const src = stripComments(fs.readFileSync(full, 'utf8'));
      for (const m of src.matchAll(/@ApiOperation\(\s*\{[\s\S]*?\}\s*\)/g)) {
        const dm = /\bdescription\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/.exec(m[0]);
        if (!dm) continue;
        out.push({ file: path.relative(root, full), line: src.slice(0, m.index).split('\n').length, summary: dm[2] });
      }
    }
  };
  walk(root);
  return out;
}

describe('@ApiOperation 摘要的写法（进操作日志「动作」列与控制台请求完成行）', () => {
  const root = path.resolve(__dirname, '..');
  const all = collectSummaries(root);

  it('扫描口径有效：控制器数量与摘要条数都在量级上（空集恒真视为失效）', () => {
    expect(new Set(all.map((s) => s.file)).size).toBeGreaterThan(30);
    expect(all.length).toBeGreaterThan(300);
  });

  it('不含英文字符串（格式名与产品名除外）', () => {
    const bad = all
      .map((s) => ({ ...s, hits: englishTokens(s.summary) }))
      .filter((s) => s.hits.length > 0)
      .map((s) => `${s.file}:${s.line} [${s.hits.join('、')}] ${s.summary}`);
    expect(bad).toEqual([]);
    // 判定自身：角色键、参数名、状态值都算；格式名与等级字母不算
    expect(englishTokens('归档卷台账（非 admin 仅本人项目）')).toEqual(['admin']);
    expect(englishTokens('公司隔离，admin 可 ?companyId= 切公司')).toEqual(['admin', 'companyId=']);
    expect(englishTokens('启动评标 (OPENING→EVALUATING)')).toEqual(['OPENING', 'EVALUATING']);
    expect(englishTokens('导出归档包（JSON 或 CSV）；图片或 PDF ≤10MB；专家告警（连续 D 级）；AI 提取；CA 证书')).toEqual([]);
  });

  it('description 不含端口号与工单号（参数说明里的英文字段名不在本次范围）', () => {
    const bad = collectDescriptions(root)
      .map((s) => ({ ...s, hits: descriptionViolationsOf(s.summary) }))
      .filter((s) => s.hits.length > 0)
      .map((s) => `${s.file}:${s.line} [${s.hits.join('、')}] ${s.summary.slice(0, 80)}`);
    expect(bad).toEqual([]);
    expect(descriptionViolationsOf('登录与 :3006 功能同正式专家（CTS A-218 口径）').length).toBeGreaterThan(0);
    expect(descriptionViolationsOf('与专家门户登录同一流程；按采购方式取词')).toEqual([]);
  });

  it('不含端口号、工单号与章节号、实现词、已停用的旧词', () => {
    const bad = all
      .map((s) => ({ ...s, hits: violationsOf(s.summary) }))
      .filter((s) => s.hits.length > 0)
      .map((s) => `${s.file}:${s.line} [${s.hits.join('、')}] ${s.summary}`);
    expect(bad).toEqual([]);
  });

  it('判定规则自身：每条禁令都有阳性与阴性样本', () => {
    const bad = (t: string) => violationsOf(t).length > 0;
    // 端口号
    expect(bad('评标室口令查询（开评标管理端:3007 主持人展示）')).toBe(true);
    expect(bad('评标室口令查询（开评标管理端主持人展示）')).toBe(false);
    // 工单与章节号的各种形态
    for (const t of ['A-105: 保证金到账台账列表', 'R9（2026-09-20 spec §4.6）：手动确认签到', 'P3：主持人核验登记', 'P1-3', 'P1-E：采纳率', 'D1: 档案清单对标', 'CTS A-218/222 专家库状态', '严版（TAB-SYNC-01）：豁免', '开标记录签字状态（P1-3）', '解密失败归因裁决（§5.5）', '取消文件级已归档标记（A.2d 重新归档）']) {
      expect(bad(t)).toBe(true);
    }
    expect(bad('保证金逐家退还清单')).toBe(false);
    // 条文号
    expect(bad('采购公告要素完整性预检（GB/T 43711 7.2.2.5）')).toBe(true);
    expect(bad('采购公告要素完整性预检')).toBe(false);
    // 旧词
    for (const t of ['评审专家列表', '截标后解密', '投标文件下载', '进入采购管理端查看', '开评标端解外层', '初始口令=身份证号']) expect(bad(t)).toBe(true);
    expect(bad('评标专家列表')).toBe(false);
    expect(bad('评标室口令生成/轮换')).toBe(false); // 「口令」只指评标室口令
    // 实现词与枚举值
    for (const t of ['配对码签发（Redis 原子）', '归档哈希链', '应用模板（幂等）', '2026-09-20 spec §4', 'TTL 120s', '换新 token', 'sha256 比对', 'canonical + SM2', '阳光采购中标结果（SCM0005）', '启动评标 (OPENING→EVALUATING)', '只动 PENDING 行']) expect(bad(t)).toBe(true);
    expect(bad('启动评标（开标后）；可自定义评标时长')).toBe(false);
  });

  it('没有豁免目录：供应商模块两个目录的摘要已清完，守卫全覆盖', () => {
    expect(PENDING_DIRS).toEqual([]);
    expect(all.some((s) => s.file.startsWith('supplier/') || s.file.startsWith('supplier-portal/'))).toBe(true);
  });
});
