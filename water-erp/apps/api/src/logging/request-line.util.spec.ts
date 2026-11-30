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
});
