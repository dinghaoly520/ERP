import { runInThisContext } from 'node:vm';
import { roleLabelZh, portalLabelZh } from './labels';
import { formatLogTimestamp, identityLabel, logContextParts, sanitizeLogText, singleLineLogText, truncateLogText } from './log-format.util';

// 时间断言落在 Asia/Shanghai 上，与机器时区无关（CI 是 UTC）。jest 沙箱里的 process.env 是副本，
// 直接赋值不生效；要在真实进程里改，Date 的时区才会跟着变。用完复原，免得串给同一进程里后跑的 spec。
const ORIGINAL_TZ = runInThisContext('process.env.TZ') as string | undefined;
runInThisContext('process.env.TZ = "Asia/Shanghai"');
afterAll(() => { runInThisContext(ORIGINAL_TZ === undefined ? 'delete process.env.TZ' : `process.env.TZ = ${JSON.stringify(ORIGINAL_TZ)}`); });

describe('中文标签（设计稿附录 A）', () => {
  it('角色与门户用中文，未收录的原样返回', () => {
    expect(roleLabelZh('staff')).toBe('员工');
    expect(roleLabelZh('bid_host')).toBe('开标主持');
    expect(roleLabelZh('anonymous')).toBe('匿名');
    expect(roleLabelZh('mall')).toBe('mall');
    expect(roleLabelZh(null)).toBe('');
    expect(portalLabelZh('web')).toBe('采购管理工作台');
    expect(portalLabelZh('bid')).toBe('开评标管理端');
    expect(portalLabelZh('assistant')).toBe('水叮当助手');
    expect(portalLabelZh('nope')).toBe('nope');
    expect(portalLabelZh(null)).toBeNull();
  });

  it('来源是移动驾驶舱时，门户显示移动驾驶舱', () => {
    expect(portalLabelZh('web', 'mobile-3011')).toBe('移动驾驶舱');
  });
});

// 行里的上下文段 = 各片段首尾相接（不着色时的样子）
const formatLogContextTag = (ctx: Parameters<typeof logContextParts>[0]) => logContextParts(ctx).map((p) => p.text).join('');

describe('行格式', () => {
  it('时间：YYYY-MM-DD HH:mm:ss.SSS，进程本地时区', () => {
    expect(formatLogTimestamp(Date.UTC(2026, 10, 26, 2, 29, 8, 412))).toBe('2026-11-26 10:29:08.412');
  });

  it('控制字符被替换为 ?，换行与制表符保留', () => {
    expect(sanitizeLogText('a\u001b[31mred\u001b[0m\r\nb\tc\u0000')).toBe('a?[31mred?[0m?\nb\tc?');
  });

  it('truncateLogText：超长截断并加标记', () => {
    expect(truncateLogText('abc', 3)).toBe('abc');
    expect(truncateLogText('abcdef', 3)).toBe('abc…[截断]');
  });

  it('身份：姓名(账号·角色)；姓名与账号相同或没有姓名时只显示账号·角色；无身份匿名', () => {
    expect(identityLabel({ userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '王强' })).toBe('王强(Swhi-CGZX-05·员工)');
    expect(identityLabel({ userId: 'u2', username: '杨睿', role: 'bid_expert', displayName: '杨睿' })).toBe('杨睿·评标专家');
    expect(identityLabel({ userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff' })).toBe('Swhi-CGZX-05·员工');
    expect(identityLabel({ userId: 'u1', username: 'a', role: 'mall' })).toBe('a·mall');
    expect(identityLabel(undefined)).toBe('匿名');
  });

  it('身份里的控制字符被替换为 ?（账号与姓名是用户可填的内容，防伪造日志行）', () => {
    expect(identityLabel({ userId: 'u1', username: '甲\n2026-11-26 10:00:00.000  INFO api 伪造行', role: 'staff', displayName: '乙\u001b[31m' }))
      .toBe('乙??31m(甲?2026-11-26?10:00:00.000??INFO?api?伪造行·员工)');
  });

  it('身份值里的结构字符（空格与 [ ] @ ( )）换成 ?，防伪装 [req=]/门户/IP 段', () => {
    expect(identityLabel({ userId: 'u1', displayName: '王强 [req=deadbeef] 10.60.3.17', username: 'u1', role: 'staff' }))
      .toBe('王强??req=deadbeef??10.60.3.17(u1·员工)');
    expect(identityLabel({ userId: 'u1', username: 'a@b c', role: 'staff' })).toBe('a?b?c·员工');
  });

  it('上下文段：[req=请求号] 身份[@门户] [IP]；WS 用连接号；没有上下文是空串', () => {
    const who = { userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '王强' };
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, identity: who, portal: 'web', ip: '10.60.3.17' }))
      .toBe('[req=7f3a9c12] 王强(Swhi-CGZX-05·员工)@采购管理工作台 10.60.3.17');
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, portal: 'public', ip: '10.60.3.17' }))
      .toBe('[req=7f3a9c12] 匿名@信息门户 10.60.3.17');
    expect(formatLogContextTag({ requestId: 'ab12cd34', kind: 'ws', startedAt: 0, portal: 'web', source: 'mobile-3011' }))
      .toBe('[ws=ab12cd34] 匿名@移动驾驶舱');
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0 })).toBe('[req=7f3a9c12] 匿名');
    expect(formatLogContextTag(undefined)).toBe('');
  });

  it('上下文段拆成可着色的片段（2026-12-02）：请求号、门户、IP 是次要信息，身份是读者要找的「谁」；各片段首尾相接就是上下文段', () => {
    const who = { userId: 'u1', username: 'Swhi-CGZX-05', role: 'staff', displayName: '王强' };
    const ctx = { requestId: '7f3a9c12', kind: 'http' as const, startedAt: 0, identity: who, portal: 'web', ip: '10.60.3.17' };
    expect(logContextParts(ctx)).toEqual([
      { secondary: true, text: '[req=7f3a9c12]' },
      { secondary: false, text: ' 王强(Swhi-CGZX-05·员工)' },
      { secondary: true, text: '@采购管理工作台' },
      { secondary: true, text: ' 10.60.3.17' },
    ]);
    expect(formatLogContextTag(ctx)).toBe('[req=7f3a9c12] 王强(Swhi-CGZX-05·员工)@采购管理工作台 10.60.3.17');
    // 没有门户与 IP 时只剩请求号与身份两段；WS 连接号同样处理
    expect(logContextParts({ requestId: 'ab12cd34', kind: 'ws', startedAt: 0 })).toEqual([
      { secondary: true, text: '[ws=ab12cd34]' },
      { secondary: false, text: ' 匿名' },
    ]);
    expect(logContextParts(undefined)).toEqual([]);
  });

  it('上下文段里的门户与 IP 有长度上限（来自请求头，匿名可控）：门户 32 字、IP 64 字', () => {
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, portal: 'p'.repeat(40), ip: 'i'.repeat(80) }))
      .toBe(`[req=7f3a9c12] 匿名@${'p'.repeat(32)}…[截断] ${'i'.repeat(64)}…[截断]`);
  });

  it('门户与 IP 段里的结构字符也换成 ?（2026-12-02）：两者取自匿名请求头，不设防就能在行里塞出一个假的 [req=…]', () => {
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, portal: 'web] [req=deadbeef] 匿名@x', ip: '10.0.0.1 [req=deadbeef]' }))
      .toBe('[req=7f3a9c12] 匿名@web???req=deadbeef??匿名?x 10.0.0.1??req=deadbeef?');
    // 合法值原样：已知门户出中文名，IPv6（含区域标识）不带这些字符
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, portal: 'web' })).toBe('[req=7f3a9c12] 匿名@采购管理工作台');
    expect(formatLogContextTag({ requestId: '7f3a9c12', kind: 'http', startedAt: 0, ip: 'fe80::1%eth0' })).toBe('[req=7f3a9c12] 匿名 fe80::1%eth0');
  });

  it('singleLineLogText：控制字符与换行都换成 ?（只能占一行的片段用）', () => {
    expect(singleLineLogText('a\nb\u001b')).toBe('a?b?');
  });
});
