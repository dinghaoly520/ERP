/**
 * toApiError 契约测试（零依赖，Node ≥18 原生 Response/assert）。
 * 跑法：node test.cjs（CI/本地均可，改 src 后先 npm run build 再跑）。
 *
 * 契约：message 取值优先级 body.error（后端规范体中文消息）→ fallback（调用方
 * 语境中文）→ `请求失败 (status)`；原始错误体整包挂 ApiError.data 供排查。
 * 2026-09-30 起因：web 门户 lib/api 多处把响应体原文塞进 Error message，
 * 用户看到裸 JSON（P2022 事件）——收敛为共享 toApiError 统一提取人类可读消息。
 *
 * userFacingMessage 契约测试（2026-11-30 报错直出用户检查清单 5.4 第 3 条）：页面上显示的
 * 失败说明只取接口给的（ApiError），其余异常的消息含中文才保留，否则回调用方的中文兜底。
 */
const assert = require('node:assert/strict');
const { ApiError, toApiError, userFacingMessage } = require('./dist/index.js');

async function main() {
  assert.equal(typeof toApiError, 'function', 'toApiError 必须从包导出');

  // 1. 后端规范体：.error 中文消息 + code + 完整体挂 data
  const normalized = new Response(
    JSON.stringify({
      statusCode: 500,
      code: 'P2022',
      error: '数据操作失败，请稍后重试。',
      timestamp: '2026-09-30T01:37:54.009Z',
      path: '/api/dashboard',
    }),
    { status: 500, headers: { 'content-type': 'application/json' } },
  );
  const err1 = await toApiError(normalized);
  assert.ok(err1 instanceof ApiError);
  assert.equal(err1.status, 500);
  assert.equal(err1.code, 'P2022');
  assert.equal(err1.message, '数据操作失败，请稍后重试。');
  assert.equal(err1.data.path, '/api/dashboard');

  // 2. .error 缺失时回落 fallback（.error 恒优先于 fallback）
  const noErrorField = new Response(JSON.stringify({ statusCode: 500, code: 'X' }), { status: 500 });
  const err2 = await toApiError(noErrorField.clone(), '加载仪表盘数据失败');
  assert.equal(err2.message, '加载仪表盘数据失败');
  const err2b = await toApiError(noErrorField, '加载仪表盘数据失败');
  assert.equal(err2b.message, '加载仪表盘数据失败'); // body 只能读一次，clone 分开验
  const withBoth = new Response(JSON.stringify({ error: '服务端业务错误' }), { status: 409 });
  const err2c = await toApiError(withBoth, '加载失败');
  assert.equal(err2c.message, '服务端业务错误');

  // 3. 无 fallback 的通用兜底
  const bare = new Response(JSON.stringify({ code: 'Y' }), { status: 503 });
  assert.equal((await toApiError(bare)).message, '请求失败 (503)');

  // 4. 非 JSON 响应体（网关纯文本等）
  const plainText = new Response('Bad Gateway', { status: 502 });
  assert.equal((await toApiError(plainText.clone(), '导出失败，请稍后重试。')).message, '导出失败，请稍后重试。');
  assert.equal((await toApiError(plainText)).message, '请求失败 (502)');

  // 5. Nest 旧格式 body.message（ValidationPipe 数组取首条；.error 恒优先）
  const validation = new Response(
    JSON.stringify({ statusCode: 400, message: ['title 不能为空', 'x'], error: 'Bad Request' }),
    { status: 400 },
  );
  assert.equal((await toApiError(validation.clone(), '保存失败')).message, 'Bad Request'); // .error 优先
  const legacy = new Response(JSON.stringify({ statusCode: 400, message: ['title 不能为空'] }), { status: 400 });
  assert.equal((await toApiError(legacy.clone(), '保存失败')).message, 'title 不能为空');
  const legacyStr = new Response(JSON.stringify({ message: '参数错误' }), { status: 400 });
  assert.equal((await toApiError(legacyStr)).message, '参数错误');

  console.log('toApiError: 9 cases passed');

  await testUpload();
  testUserFacingMessage();
}

/** userFacingMessage：页面提示里显示的失败说明。
 *  浏览器原生报错（断网的 Failed to fetch、被取消的 The user aborted a request、解析失败的
 *  Unexpected token…、代码缺陷的 Cannot read properties of undefined）不得原样到用户眼前。 */
function testUserFacingMessage() {
  assert.equal(typeof userFacingMessage, 'function', 'userFacingMessage 必须从包导出');
  const F = '保存失败，请稍后重试';
  const cases = [
    ['接口错误对象：原样显示接口给的说明', new ApiError(409, 'BID_IN_PROGRESS', '项目已进入投标阶段，不能删除'), '项目已进入投标阶段，不能删除'],
    ['接口错误对象：断网时客户端自造的中文说明', new ApiError(0, 'NETWORK_ERROR', '网络异常或请求超时，请检查网络'), '网络异常或请求超时，请检查网络'],
    ['接口错误对象：说明为空时用兜底', new ApiError(500, 'X', '   '), F],
    ['自己抛的中文业务提示：保留', new Error('请先选择至少一家供应商'), '请先选择至少一家供应商'],
    ['中文提示两头的空白去掉', new Error('  文件超过大小限制  '), '文件超过大小限制'],
    ['断网的浏览器原生报错：用兜底', new TypeError('Failed to fetch'), F],
    ['请求被取消的浏览器原生报错：用兜底', new DOMException('The user aborted a request.', 'AbortError'), F],
    ['解析失败的浏览器原生报错：用兜底', new SyntaxError('Unexpected token < in JSON at position 0'), F],
    ['代码缺陷的报错：用兜底', new TypeError("Cannot read properties of undefined (reading 'map')"), F],
    ['空消息：用兜底', new Error(''), F],
    ['抛出的是中文字符串：保留', '请先登录', '请先登录'],
    ['抛出的是英文字符串：用兜底', 'something broke', F],
    ['不是 Error 对象、但带中文说明的（别处转交的失败结果）：与旧写法一致，照常显示', { message: '投标文件尚未密封' }, '投标文件尚未密封'],
    ['不是 Error 对象、带的是英文说明：用兜底', { message: 'quota exceeded' }, F],
    ['抛出的是对象、空值：用兜底', { code: 'X' }, F],
    ['抛出 null：用兜底', null, F],
    ['没有参数：用兜底', undefined, F],
  ];
  for (const [name, error, expected] of cases) {
    assert.equal(userFacingMessage(error, F), expected, name);
  }
  console.log(`userFacingMessage: ${cases.length} cases passed`);
}

/** upload() 契约（2026-11-06 上传进度条）：XHR stub 注入 globalThis——进度回调/头注入/
 *  非 2xx ApiError 归一/abort AbortError/空响应 undefined。 */
class FakeXHR {
  static last = null;
  constructor() { this.status = 0; this.responseText = ''; this.upload = {}; this.headers = {}; this._sendImpl = FakeXHR.sendImpl; }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(body) { this.body = body; FakeXHR.last = this; this._sendImpl(this); }
  abort() { this._aborted = true; }
  // 默认 send 行为：进度回调 → 200 JSON
  static sendImpl = (xhr) => queueMicrotask(() => {
    if (xhr._aborted) { xhr.onerror(new DOMException('Aborted', 'AbortError')); return; }
    xhr.upload.onprogress && xhr.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 });
    xhr.status = 200;
    xhr.responseText = JSON.stringify({ ok: 1 });
    xhr.onload();
  });
}

async function testUpload() {
  const assert2 = require('node:assert/strict');
  const prevXHR = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXHR;
  try {
    const { createApiClient } = require('./dist/index.js');
    const client = createApiClient({ portal: 'web', baseUrl: '' });

    // 3a. 进度回调透传 + 2xx JSON 解析 + 头注入（X-Portal）
    let seen = null;
    const res = await client.upload('/x', new FormData(), { onProgress: (l, t) => (seen = [l, t]) });
    assert2.deepEqual(seen, [50, 100]);
    assert2.deepEqual(res, { ok: 1 });
    assert2.equal(FakeXHR.last.method, 'POST');
    assert2.equal(FakeXHR.last.headers['X-Portal'], 'web');

    // 3b. 非 2xx → ApiError（body.error 优先为 message，code 透传）
    const realSend = FakeXHR.sendImpl;
    FakeXHR.sendImpl = (xhr) => queueMicrotask(() => {
      xhr.status = 413;
      xhr.responseText = JSON.stringify({ code: 'FILE_TOO_LARGE', error: '文件超过大小限制' });
      xhr.onload();
    });
    await assert2.rejects(
      () => client.upload('/x', new FormData()),
      (e) => e.name === 'ApiError' && e.code === 'FILE_TOO_LARGE' && e.message === '文件超过大小限制' && e.status === 413,
    );
    FakeXHR.sendImpl = realSend;

    // 3c. 空 body 2xx → undefined（与 fetchApi 判空同语义）
    FakeXHR.sendImpl = (xhr) => queueMicrotask(() => { xhr.status = 204; xhr.responseText = ''; xhr.onload(); });
    assert2.equal(await client.upload('/x', new FormData()), undefined);
    FakeXHR.sendImpl = realSend;

    // 3d. signal 已 abort → AbortError 语义
    const ctl = new AbortController();
    ctl.abort();
    await assert2.rejects(
      () => client.upload('/x', new FormData(), { signal: ctl.signal }),
      (e) => e.name === 'AbortError',
    );

    // 3e. 网络层错误 → NETWORK_ERROR 中文
    FakeXHR.sendImpl = (xhr) => queueMicrotask(() => xhr.onerror(new Error('boom')));
    await assert2.rejects(
      () => client.upload('/x', new FormData()),
      (e) => e.code === 'NETWORK_ERROR' && e.message.includes('网络异常'),
    );
    FakeXHR.sendImpl = realSend;

    // 3f. 在途取消（2026-11-06 稳健审计）：send 已发出后取消（浏览器 abort() 只发 abort
    //     事件、不触发 onload/onerror 的路径）——abort 监听器就地 settle，promise 不悬死
    FakeXHR.sendImpl = () => { /* 挂起：永不 onload/onerror */ };
    {
      const ctl = new AbortController();
      const p = client.upload('/x', new FormData(), { signal: ctl.signal });
      assert2.equal(FakeXHR.last instanceof FakeXHR, true); // send 已同步发出（在途）
      ctl.abort(); // 在途取消
      const err = await p.then(() => null, (e) => e);
      assert2.equal(err && err.name, 'AbortError');
    }
    FakeXHR.sendImpl = realSend;

    console.log('upload: 6 cases passed');
  } finally {
    globalThis.XMLHttpRequest = prevXHR;
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
