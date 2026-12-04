// 136f 走查桩（2026-12-03）——只装在无头浏览器的验收标签页里，源码存在该标签页的 sessionStorage['lg136f.harness']，
// 每次整页导航用初始化脚本装上：
//   (() => { try { (0, eval)(sessionStorage.getItem('lg136f.harness') || ''); } catch (e) { console.warn('harness load failed', e); } })();
// 作用：
//  · 除「删除草稿」以外，所有非 GET 的 /api 请求一律在浏览器里拦下（回 503，记到 window.__lgBlocked），不发往服务器；
//  · 「删除草稿」的 DELETE /api/supplier-portal/bid-submissions/<项目>/draft 在浏览器里直接回 200（记到 window.__lgAnswered），
//    不发往服务器——所以删除草稿动的是浏览器里的表单和本地草稿，服务器上的草稿行原样不动；
//  · 读投递记录按 sessionStorage['lg136f.submission'] 回三种：none（没有）/ emptyDraft（三项文字全空的草稿行）/
//    textDraft（带文字的草稿行，更新时间一小时前）；
//  · 读项目时把阶段改成 SUBMIT、截止时间改成三天后（真实项目已在评标阶段，进不了提交页）；
//    sessionStorage['lg136f.failProjectOnce'] = '1' 时下一次读项目回 500 一次（演「数据加载失败 → 刷新」）。
// 登录、退出登录不走这个桩（整页导航到普通地址即是没装桩的新文档）。
// 源码里不能有反斜杠（嵌进模板字面量会被吃掉，正则写成 includes）。
(() => {
  const W = window;
  if (W.__lgOrigFetch) return;
  const orig = W.fetch.bind(W);
  W.__lgOrigFetch = orig;
  W.__lgBlocked = [];
  W.__lgAnswered = [];
  W.__lgRewritten = [];
  const P = 'cmvulgs7o01geuudiz5c3s1xt';
  const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const mode = () => sessionStorage.getItem('lg136f.submission') || 'none';
  W.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || (typeof input !== 'string' && input && input.method) || 'GET').toUpperCase();
    if (!url.includes('/api/')) return orig(input, init);
    const path = new URL(url, location.origin).pathname;
    if (method !== 'GET') {
      if (method === 'DELETE' && path === '/api/supplier-portal/bid-submissions/' + P + '/draft') {
        W.__lgAnswered.push({ method, path, at: Date.now() });
        return json({ ok: true }, 200);
      }
      W.__lgBlocked.push({ method, path, at: Date.now() });
      return json({ statusCode: 503, code: 'HARNESS_BLOCKED', error: 'Service Unavailable', message: '验收脚本拦下的请求，没有发往服务器' }, 503);
    }
    if (path === '/api/supplier-portal/bid-submissions/' + P) {
      const m = mode();
      W.__lgRewritten.push({ what: 'submission', mode: m, at: Date.now() });
      if (m === 'none') return json(null, 200);
      const text = m === 'textDraft'
        ? { bidPrice: '88.66', deliveryPeriod: '45日历天', qualityCommitment: '满足招标文件要求' }
        : { bidPrice: '', deliveryPeriod: '', qualityCommitment: '' };
      return json(Object.assign({ id: 'sub-136f', projectId: P, status: 'draft', updatedAt: new Date(Date.now() - 3600e3).toISOString() }, text), 200);
    }
    if (path === '/api/supplier-portal/bid-projects/' + P) {
      if (sessionStorage.getItem('lg136f.failProjectOnce') === '1') {
        sessionStorage.removeItem('lg136f.failProjectOnce');
        W.__lgRewritten.push({ what: 'project-fail-once', at: Date.now() });
        return json({ statusCode: 500, code: 'HARNESS_FAIL_ONCE', error: 'Internal Server Error', message: '验收脚本让这一次读取失败' }, 500);
      }
      const res = await orig(input, init);
      const body = await res.json();
      body.stage = 'SUBMIT';
      body.deadline = new Date(Date.now() + 3 * 86400e3).toISOString();
      W.__lgRewritten.push({ what: 'project', at: Date.now() });
      return json(body, res.status);
    }
    return orig(input, init);
  };
})();
