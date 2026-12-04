// 136g 走查桩（2026-12-04）——只装在无头浏览器的验收标签页里，源码存在该标签页的 sessionStorage['lg136g.harness']，
// 每次整页导航用初始化脚本装上：
//   (() => { try { (0, eval)(sessionStorage.getItem('lg136g.harness') || ''); } catch (e) { console.warn('harness load failed', e); } })();
// 作用：
//  · 所有非 GET 的 /api 请求一律在浏览器里拦下（回 503，记到 window.__lgBlocked），不发往服务器；
//  · 读项目（任意项目）：把阶段改成 SUBMIT、截止时间改成三天后（真实项目都已过投标期，进不了提交页）；
//    按需让某一个项目的下一次读取失败一次（出错块）、或者延迟若干毫秒返回（演「加载途中切页」）；
//  · 读投递记录（任意项目）回 null（真实投递都已提交，回 null 才是可填的表单）。
// 配置在 sessionStorage['lg136g.cfg']：{ fail: { <项目>: 次数 }, delay: { <项目>: 毫秒 } }（都用一次就撤）。
// 每次改写的请求记在 window.__lgSeen。
// 源码里不用反斜杠。
(() => {
  const W = window;
  if (W.__lggOrigFetch) return;
  const orig = W.fetch.bind(W);
  W.__lggOrigFetch = orig;
  W.__lggBlocked = [];
  W.__lggSeen = [];
  const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const readCfg = () => { try { return JSON.parse(sessionStorage.getItem('lg136g.cfg') || '{}'); } catch (e) { return {}; } };
  const writeCfg = (c) => sessionStorage.setItem('lg136g.cfg', JSON.stringify(c));
  W.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || (typeof input !== 'string' && input && input.method) || 'GET').toUpperCase();
    if (!url.includes('/api/')) return orig(input, init);
    const path = new URL(url, location.origin).pathname;
    if (method !== 'GET') {
      W.__lggBlocked.push({ method, path, at: Date.now() });
      return json({ statusCode: 503, code: 'HARNESS_BLOCKED', error: 'Service Unavailable', message: '验收脚本拦下的请求，没有发往服务器' }, 503);
    }
    const isId = (s) => /^[a-z0-9]+$/.test(s);
    let m = path.startsWith('/api/supplier-portal/bid-projects/') ? path.slice('/api/supplier-portal/bid-projects/'.length) : '';
    if (m && isId(m)) {
      const id = m;
      const c = readCfg();
      if (c.fail && c.fail[id] > 0) {
        c.fail[id] -= 1;
        writeCfg(c);
        W.__lggSeen.push({ kind: 'project-fail', id, at: Date.now(), path: location.pathname });
        return json({ statusCode: 500, code: 'HARNESS_FAIL_ONCE', error: 'Internal Server Error', message: '验收脚本让这一次读取失败' }, 500);
      }
      const res = await orig(input, init);
      const body = await res.json();
      if (body) {
        body.stage = 'SUBMIT';
        body.deadline = new Date(Date.now() + 3 * 86400e3).toISOString();
      }
      let delay = 0;
      if (c.delay && c.delay[id]) {
        delay = c.delay[id];
        delete c.delay[id];
        writeCfg(c);
        W.__lggSeen.push({ kind: 'project-delay-start', id, ms: delay, at: Date.now(), path: location.pathname });
        await sleep(delay);
      }
      W.__lggSeen.push({ kind: 'project', id, delay, at: Date.now(), path: location.pathname });
      return json(body, res.status);
    }
    m = path.startsWith('/api/supplier-portal/bid-submissions/') ? path.slice('/api/supplier-portal/bid-submissions/'.length) : '';
    if (m && isId(m)) {
      W.__lggSeen.push({ kind: 'submission-null', id: m, at: Date.now(), path: location.pathname });
      return json(null, 200);
    }
    return orig(input, init);
  };
})();
