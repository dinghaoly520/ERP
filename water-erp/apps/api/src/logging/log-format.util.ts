import { truncateString } from '../operation-log/sanitize.util';
import { portalLabelZh, roleLabelZh } from './labels';
import type { LogContext, LogIdentity } from './request-context.storage';

/** 没有身份时的叫法（未登录、令牌没验过的请求） */
const ANONYMOUS_LABEL = '匿名';

/**
 * 除 \t(0x09)、\n(0x0A) 外的 C0 控制字符、DEL(0x7F) 与 C1 控制字符。
 * C1 也要算：请求头里的 0x80–0x9F 字节被 Node 按 Latin-1 解码后就是它们。
 */
const CONTROL_CHARS_EXCEPT_LF_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * 上下文段里门户标签与 IP 的长度上限。这两项取自请求头（X-Portal、X-Forwarded-For），匿名可控，
 * 不设上限时一个约 16KB 的头会跟着行首出现在该请求的每一行日志里。
 * IP 取 64：带括号与端口的 IPv6 是最长的合法形态，不到 50 字，够用。
 * 身份段不设上限——它来自已验签的令牌，供应商账号是公司名，本来就可能较长。
 */
const PORTAL_LABEL_MAX = 32;
const IP_MAX = 64;

/**
 * 日志行首的时间：`YYYY-MM-DD HH:mm:ss.SSS`，取进程本地时区——与运维在机器上 `date`
 * 看到的钟点对得上，排查时不必再心算时差。各段手动补零而不用 toISOString：后者恒为 UTC。
 */
export function formatLogTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return (
    `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

/**
 * 把日志文本里的控制字符换成 `?`。放过换行与制表符：日志正文可以多行、可以缩进。
 * 其余一律换掉——终端转义序列能改颜色、能把字藏起来，回车能把一行盖成另一行，
 * 而进日志的内容很多出自用户或调用方（账号、姓名、路径、查询串），不换掉就能伪造日志行。
 */
export function sanitizeLogText(s: string): string {
  return s.replace(CONTROL_CHARS_EXCEPT_LF_TAB, '?');
}

/**
 * 截断到 `max` 个字符，超长时截断并加「…[截断]」标记。直接转出操作日志的 `truncateString`：
 * 两处用同一个标记，控制台日志与操作日志页面的截断样子一致，也免得各改各的走样。
 */
export { truncateString as truncateLogText };

/**
 * 只能占一行的片段。sanitizeLogText 为多行正文放行了换行，但拼进行首的身份、门户、IP
 * 与请求完成行的各段不能带换行——否则一个字段就能把一行日志拆成两行。
 * 请求完成行（request-line.util）与行首共用本函数，免得两处各写一份、日后走样。
 */
export function singleLineLogText(s: string | null | undefined): string {
  return sanitizeLogText(String(s ?? '')).replace(/\n/g, '?');
}

/** 身份段的值里除了控制字符，还要把能伪造行结构段的字符（空格与 [ ] @ ( )）换成 `?`——姓名是审批过的，但审批挡不住读日志的人被误导 */
function sanitizeIdentityPart(s: string | null | undefined): string {
  return singleLineLogText(s).replace(/[[\]()@\s]/g, '?');
}

/**
 * 身份段：`姓名(账号·角色)`；姓名与账号相同或没有姓名时只显示 `账号·角色`；没有身份是 `匿名`。
 * 账号与姓名是用户可填的内容，控制字符与换行一律换成 `?`，否则一个账号就能伪造出一行日志；
 * 姓名、账号与角色标签里的结构字符（空格与 [ ] @ ( )）也换成 `?`，否则能伪装成 [req=]/门户/IP 段。
 */
export function identityLabel(identity: LogIdentity | undefined): string {
  if (!identity) return ANONYMOUS_LABEL;
  const name = sanitizeIdentityPart(identity.displayName);
  const account = sanitizeIdentityPart(identity.username);
  // 令牌里没有角色时没有角色段：留一个悬空的「·」比缺一段更难读
  const role = roleLabelZh(identity.role);
  const accountWithRole = role ? `${account}·${sanitizeIdentityPart(role)}` : account;
  // 比的是清洗后的值：读者看到的两段相同就不重复显示
  return name && name !== account ? `${name}(${accountWithRole})` : accountWithRole;
}

/**
 * 上下文段：`[req=请求号] 身份[@门户] [IP]`；WS 连接的行首是 `[ws=连接号]`。
 * 门户、IP 哪段没有就省略，超长按上限截断（见 `PORTAL_LABEL_MAX`、`IP_MAX`）；
 * 没有上下文（启动阶段、定时任务）是空串，调用方直接拼接。
 */
export function formatLogContextTag(ctx: LogContext | undefined): string {
  if (!ctx) return '';
  // 门户与 IP 都取自请求头（X-Portal、X-Forwarded-For），内容随调用方：先净化，再按上限截断
  const portal = portalLabelZh(ctx.portal, ctx.source);
  const who = identityLabel(ctx.identity) + (portal ? `@${truncateString(singleLineLogText(portal), PORTAL_LABEL_MAX)}` : '');
  const ip = ctx.ip ? ` ${truncateString(singleLineLogText(ctx.ip), IP_MAX)}` : '';
  const kind = ctx.kind === 'ws' ? 'ws' : 'req';
  return `[${kind}=${ctx.requestId}] ${who}${ip}`;
}
