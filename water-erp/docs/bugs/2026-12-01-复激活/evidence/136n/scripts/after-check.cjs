// 136n 合回主检出以后的核对：主检出正在跑的两个门户（:3002 信息门户、:3005 采购管理工作台）里，
// 读取失败后的按钮是不是已经叫「刷新」、点了会不会重新读。
// 不登录、不读密钥、不连数据库：接口全部在浏览器侧拦下（工作台的页面闸只认 cookie 在不在），拦下的请求一个都不会到真实接口。
// 用法：node /tmp/136n/after-check.cjs
const fs = require('fs');
const { createRequire } = require('module');
const pwReq = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = pwReq('playwright');

const OUT = '/tmp/136n/logs/after-check';
const SHOT_DIR = '/tmp/136n/shots-after';
const MSG = '走查：这一条读取被故意改成失败';
const USERS = {
  admin: { id: 'walk-admin', username: 'Swhi-CGZX-admin', displayName: '走查·管理员', role: 'admin', email: null, phone: null, officeLocation: null, companyId: 'co-walk', company: '走查公司', avatar: null, isActive: true, isFrozen: false, isTempExpert: false, createdAt: '2026-01-01T00:00:00.000Z', department: null },
};
// fail：进页面时回 500 的路径正则（其余非框架接口回空数组）；ok：一直回给定应答的路径
const SCENARIOS = [
  { id: 'A-P1', base: 'http://localhost:3002', path: '/announcements', cookie: null, user: null, failAll: true, marker: '公告加载失败', after: [] },
  { id: 'A-W1', base: 'http://localhost:3005', path: '/admin/compliance-rules', cookie: ['token_web', 'placeholder'], user: 'admin', failAll: true, ok: { '/stage-compliance/stages$': ['WALK_STAGE'] }, marker: MSG, after: { '/stage-compliance/rules': { source: 'builtin', rows: [] } } },
  { id: 'A-W4', base: 'http://localhost:3005', path: '/expert/ranking', cookie: ['token_web', 'placeholder'], user: 'admin', failAll: true, marker: '排名数据加载失败', after: [] },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
  const facts = [];
  try {
    for (const sc of SCENARIOS) {
      const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
      const st = { after: false, calls: [] };
      // 接口全拦：只放行当前门户页面自己的静态资源，不许碰别的端口、真实接口或实时连接
      await ctx.route(/\/socket\.io/, (route) => route.abort());
      if (ctx.routeWebSocket) await ctx.routeWebSocket(/socket\.io/, (ws) => { try { ws.close(); } catch {} });
      await ctx.route(/^http:\/\/(localhost|127\.0\.0\.1):(300\d|301\d|4001)\//, (route) => {
        const req = route.request(); const u = new URL(req.url());
        if (u.port !== String(new URL(sc.base).port)) return route.abort(); // 不许跳到别的真实门户或直接连后端
        if (!u.pathname.startsWith('/api/')) return route.continue();
        if (u.pathname.startsWith('/api/socket.io')) return route.abort();
        const q = u.pathname + u.search;
        const json = (code, body) => route.fulfill({ status: code, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
        if (req.method() !== 'GET' && req.method() !== 'HEAD') { st.calls.push({ m: req.method(), p: u.pathname, how: 'write-blocked' }); return json(200, { ok: true }); }
        let how; let body;
        if (u.pathname === '/api/auth/me') { how = 'me'; body = USERS[sc.user]; }
        else if (/^\/api\/(user-settings|auth\/heartbeat|auth\/contact-check|time$)/.test(u.pathname)) { how = 'framework'; body = u.pathname.endsWith('/time') ? { now: Date.now() } : (u.pathname.includes('heartbeat') ? { ok: true } : u.pathname.includes('contact-check') ? { needContact: false } : {}); }
        else {
          const okHit = Object.entries(sc.ok || {}).find(([re]) => new RegExp(re).test(q));
          if (okHit) { how = 'ok'; body = okHit[1]; }
          else if (!sc.failAll && !st.after) { how = 'ok'; body = []; }
          else if (!st.after) how = 'fail';
          else {
            const rc = typeof sc.after === 'object' && !Array.isArray(sc.after) ? Object.entries(sc.after).find(([re]) => new RegExp(re).test(q)) : null;
            if (rc) { how = 'ok'; body = rc[1]; } else { how = 'ok'; body = []; }
          }
        }
        st.calls.push({ m: 'GET', p: q, how, at: st.after ? 'after' : 'load' });
        if (how === 'fail') return json(500, { statusCode: 500, code: 'WALK_STUB_FAIL', error: MSG, timestamp: new Date().toISOString(), path: u.pathname });
        return json(200, body);
      });
      if (sc.cookie) await ctx.addCookies([{ name: sc.cookie[0], value: sc.cookie[1], domain: 'localhost', path: '/' }]);
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 120)));
      const fact = { id: sc.id, url: sc.base + sc.path };
      await page.goto(sc.base + sc.path, { waitUntil: 'domcontentloaded', timeout: 180000 });
      const has = (re) => page.evaluate((s) => new RegExp(s).test(document.body.innerText || ''), re).catch(() => false);
      const t0 = Date.now(); let shown = false;
      while (Date.now() - t0 < 60000) { if (await has(sc.marker)) { shown = true; break; } await sleep(400); }
      fact.markerShown = shown;
      fact.buttons = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetWidth || b.offsetHeight).map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()).filter((t) => /^(刷新|重试|重新加载)$/.test(t)));
      const label = page.locator('button', { hasText: /^\s*刷新\s*$/ }).first();
      const old = await page.locator('button', { hasText: /^\s*(重试|重新加载)\s*$/ }).count();
      fact.oldLabelButtons = old;
      fact.shot = `${SHOT_DIR}/${sc.id}.png`; await page.screenshot({ path: fact.shot });
      const before = st.calls.length;
      const failedPaths = [...new Set(st.calls.filter((c) => c.how === 'fail').map((c) => c.p))];
      st.after = true;
      await label.click({ timeout: 15000 });
      await sleep(5000);
      const afterCalls = st.calls.slice(before);
      fact.clicked = '刷新';
      fact.rerequested = failedPaths.filter((p) => afterCalls.some((c) => c.p === p));
      fact.markerAfter = await has(sc.marker);
      fact.errorsAfter = errors;
      fact.shotAfter = `${SHOT_DIR}/${sc.id}-after.png`; await page.screenshot({ path: fact.shotAfter });
      fact.writes = st.calls.filter((c) => c.how === 'write-blocked').map((c) => `${c.m} ${c.p}`);
      facts.push(fact);
      console.log(`${sc.id} ${sc.path} | 错误态出现=${shown} | 三种叫法的按钮：${fact.buttons.join(' / ') || '（没有）'} | 旧叫法的按钮：${old} 个 | 点了「刷新」重新读 ${fact.rerequested.length}/${failedPaths.length} 条 | 错误态还在=${fact.markerAfter} | 页面报错=${errors.length} | 拦下的写请求=${fact.writes.length}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    fs.writeFileSync(`${OUT}/facts.json`, JSON.stringify(facts, null, 2));
  }
})().catch((e) => { console.error('核对脚本失败：' + String(e.message).slice(0, 400)); process.exit(1); });
