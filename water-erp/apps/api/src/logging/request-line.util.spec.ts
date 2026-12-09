import { formatRequestLine } from './request-line.util';

describe('请求完成行排版（设计稿 6.1）', () => {
  it('成功：→ 动作 方法 路径 状态 耗时', () => {
    expect(formatRequestLine({ method: 'POST', path: '/api/ocr/intake', query: null, statusCode: 200, durationMs: 1430, action: '证件识别' }))
      .toBe('→ 证件识别 POST /api/ocr/intake 200 1430ms');
  });

  it('没有动作名时省略动作段；查询串跟在路径后', () => {
    expect(formatRequestLine({ method: 'GET', path: '/api/x', query: 'page=2', statusCode: 200, durationMs: 3, action: null }))
      .toBe('→ GET /api/x?page=2 200 3ms');
  });

  it('4xx：带错误码、原因、参数摘要', () => {
    expect(formatRequestLine({
      method: 'POST', path: '/api/auth/login', query: null, statusCode: 401, durationMs: 6, action: '用户登录',
      errorCode: 'UNAUTHORIZED', message: '用户名或密码错误', paramsPreview: '{"username":"a","password":"***"}',
    })).toBe('→ 用户登录 POST /api/auth/login 401 6ms [UNAUTHORIZED] 用户名或密码错误 参数={"username":"a","password":"***"}');
  });

  it('净化：控制字符替换、换行也换成 ?（一行只记一个请求）；路径与查询串合计超 500 字截断', () => {
    expect(formatRequestLine({ method: 'GET', path: '/api/x\u001b[31m', query: 'a\n1\u0000', statusCode: 200, durationMs: 1, action: null }))
      .toBe('→ GET /api/x?[31m?a?1? 200 1ms');
    const long = formatRequestLine({ method: 'GET', path: '/api/x', query: 'k=' + 'v'.repeat(600), statusCode: 200, durationMs: 1, action: null });
    expect(long.startsWith('→ GET /api/x?k=vvvv')).toBe(true);
    expect(long).toContain('…[截断]');
    expect(long.length).toBeLessThan(540);
  });

  it('原因里的换行与控制字符也被替换（原因可能嵌入调用方传入的内容）', () => {
    expect(formatRequestLine({
      method: 'GET', path: '/api/x', query: null, statusCode: 400, durationMs: 1, action: null, errorCode: 'BAD_FIELD',
      message: '不支持的字段: a\n2026-11-26 10:00:00.000  INFO api 伪造行\u001b[0m',
    })).toBe('→ GET /api/x 400 1ms [BAD_FIELD] 不支持的字段: a?2026-11-26 10:00:00.000  INFO api 伪造行?[0m');
  });

  it('项目段（2026-12-08）：放在动作之后、方法之前；没有动作名时紧跟箭头', () => {
    const project = '项目 DMGY-TP-2026103006 · 1030谈判采购003';
    expect(formatRequestLine({ method: 'POST', path: '/api/project-management/cmvukm6km01b0uudiosouybmt/analyze', query: null, statusCode: 201, durationMs: 7, action: 'AI 分析项目', project }))
      .toBe('→ AI 分析项目〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST /api/project-management/cmvukm6km01b0uudiosouybmt/analyze 201 7ms');
    expect(formatRequestLine({ method: 'GET', path: '/api/x', query: null, statusCode: 200, durationMs: 5, action: null, project: '项目 四川水发科创中心三方满意度调研服务项目' }))
      .toBe('→ 〔项目 四川水发科创中心三方满意度调研服务项目〕 GET /api/x 200 5ms');
  });
});

describe('请求完成行着色（2026-12-02）', () => {
  const base = { method: 'GET', path: '/api/x', query: null, statusCode: 200, durationMs: 5, action: '读取' };

  it('color 关闭（默认）：输出与着色前逐字一致，不带转义码', () => {
    expect(formatRequestLine(base)).toBe('→ 读取 GET /api/x 200 5ms');
    expect(formatRequestLine(base, { color: false })).toBe('→ 读取 GET /api/x 200 5ms');
  });

  it('2xx：箭头与状态码绿色（状态码加粗），方法青色，耗时灰色；动作与路径保持终端默认色', () => {
    expect(formatRequestLine({ ...base, query: 'a=1' }, { color: true }))
      .toBe('\u001b[32m→\u001b[0m 读取 \u001b[36mGET\u001b[0m /api/x\u001b[38;5;245m?a=1\u001b[0m \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m');
    // 没有动作名时箭头后直接接方法
    expect(formatRequestLine({ ...base, action: null }, { color: true }))
      .toBe('\u001b[32m→\u001b[0m \u001b[36mGET\u001b[0m /api/x \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m');
  });

  it('3xx 青、4xx 黄、5xx 红：箭头、状态码、错误码同色；原因保持默认色，参数摘要灰色', () => {
    const err = {
      method: 'POST', path: '/api/auth/login', query: null, durationMs: 6, action: '用户登录',
      errorCode: 'UNAUTHORIZED', message: '用户名或密码错误', paramsPreview: '{"a":1}',
    };
    expect(formatRequestLine({ ...err, statusCode: 302 }, { color: true }))
      .toBe('\u001b[36m→\u001b[0m 用户登录 \u001b[36mPOST\u001b[0m /api/auth/login \u001b[36;1m302\u001b[0m \u001b[38;5;245m6ms\u001b[0m');
    expect(formatRequestLine({ ...err, statusCode: 401 }, { color: true }))
      .toBe('\u001b[33m→\u001b[0m 用户登录 \u001b[36mPOST\u001b[0m /api/auth/login \u001b[33;1m401\u001b[0m \u001b[38;5;245m6ms\u001b[0m \u001b[33;1m[UNAUTHORIZED]\u001b[0m 用户名或密码错误 \u001b[38;5;245m参数={"a":1}\u001b[0m');
    expect(formatRequestLine({ ...err, statusCode: 503, errorCode: 'UNAVAILABLE', message: '服务暂不可用', paramsPreview: undefined }, { color: true }))
      .toBe('\u001b[31m→\u001b[0m 用户登录 \u001b[36mPOST\u001b[0m /api/auth/login \u001b[31;1m503\u001b[0m \u001b[38;5;245m6ms\u001b[0m \u001b[31;1m[UNAVAILABLE]\u001b[0m 服务暂不可用');
  });

  it('耗时超过 1000ms 标黄（与操作日志页面同一口径；正常请求的耗时是灰色，慢请求一眼可见）', () => {
    expect(formatRequestLine({ ...base, durationMs: 1000 }, { color: true })).toContain('\u001b[38;5;245m1000ms\u001b[0m');
    expect(formatRequestLine({ ...base, durationMs: 1001 }, { color: true })).toContain('\u001b[33m1001ms\u001b[0m');
  });

  it('着色不放松净化：路径与查询串里的转义码仍换成 ?，只给净化后的段落上色；分段按净化前的边界，不被替换出来的 ? 带偏', () => {
    expect(formatRequestLine({ method: 'GET', path: '/api/x\u001b[31m', query: 'a\u001b[0m1', statusCode: 200, durationMs: 1, action: null }, { color: true }))
      .toBe('\u001b[32m→\u001b[0m \u001b[36mGET\u001b[0m /api/x?[31m\u001b[38;5;245m?a?[0m1\u001b[0m \u001b[32;1m200\u001b[0m \u001b[38;5;245m1ms\u001b[0m');
  });

  it('路径本身超过 500 字时整段都是路径（连同截断标记）：没有查询串段，不着灰色', () => {
    const path = `/api/${'p'.repeat(499)}`; // 503 字
    expect(formatRequestLine({ method: 'GET', path, query: 'k=v', statusCode: 200, durationMs: 1, action: null }, { color: true }))
      .toBe(`\u001b[32m→\u001b[0m \u001b[36mGET\u001b[0m ${path.slice(0, 500)}…[截断] \u001b[32;1m200\u001b[0m \u001b[38;5;245m1ms\u001b[0m`);
  });

  it('着色后合计超 500 字的截断照旧，转义码不计入长度', () => {
    const long = formatRequestLine({ method: 'GET', path: '/api/x', query: 'k=' + 'v'.repeat(600), statusCode: 200, durationMs: 1, action: null }, { color: true });
    expect(long.startsWith('\u001b[32m→\u001b[0m \u001b[36mGET\u001b[0m /api/x')).toBe(true);
    expect(long).toContain('…[截断]');
    // 正文（去掉转义码）与不着色时等长：500 字上限 + 箭头/空格/状态/耗时
    expect(long.replace(/\u001b\[\d+(;\d+)*m/g, '').length).toBeLessThan(540);
  });

  it('项目段不着色，与动作、路径同为终端默认色', () => {
    expect(formatRequestLine({ ...base, project: '项目 DMGY-TP-2026103006 · 1030谈判采购003' }, { color: true }))
      .toBe('\u001b[32m→\u001b[0m 读取〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 \u001b[36mGET\u001b[0m /api/x \u001b[32;1m200\u001b[0m \u001b[38;5;245m5ms\u001b[0m');
  });
});
