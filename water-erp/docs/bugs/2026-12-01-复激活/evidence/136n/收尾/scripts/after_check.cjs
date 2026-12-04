// 136n 收尾合回本地 main 以后的核对：主检出正在跑的四个门户（:3002 信息门户、:3005 采购管理工作台、:3011 移动驾驶舱、:3004 供应商门户）里，
// 这一批改的四个页面是不是已经是改完的样子。不登录、不读密钥、不连数据库：接口全部在浏览器侧拦下
// （工作台与供应商门户的页面闸只认 cookie 在不在，给占位 cookie；移动驾驶舱的页面闸只解 JWT 载荷看用户名，给一枚不签名的假令牌），
// 拦下的请求一个都不会到真实接口；除当前门户自己的静态资源外，别的端口一律不碰。
// 场景与走查的 F1–F4 同口径（走查是在隔离工作区的备用端口上跑的；这一步看的是合回以后主检出上的同一份代码）。
// 用法：node /tmp/136nf/after_check.cjs
const fs = require('fs');
const { createRequire } = require('module');
const pwReq = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = pwReq('playwright');

const OUT = '/tmp/136nf/logs/after-check';
const SHOT_DIR = '/tmp/136nf/shots-after-check';
const MSG = '走查：这一条读取被故意改成失败';
const base = { email: null, phone: null, officeLocation: null, companyId: 'co-walk', company: '走查公司', avatar: null, isActive: true, isFrozen: false, isTempExpert: false, createdAt: '2026-01-01T00:00:00.000Z', department: null };
const USERS = {
  admin: { ...base, id: 'walk-admin', username: 'Swhi-CGZX-admin', displayName: '走查·管理员', role: 'admin' },
  supplier: { ...base, id: 'walk-supplier-user', username: 'WALK00000000000000', displayName: '走查供应商', role: 'supplier', company: '走查供应商' },
};
const STAGES = ['TENDER_DOCUMENT', 'BID_EVALUATION', 'AWARD_DECISION'];
const HALL_PROJECT = { id: 'walk-project-id', projectCode: 'WALK-BID-2026120301', name: '走查开评标项目', stage: 'OPENING' };
const ANN = (type, n, title) => ({ id: `walk-ann-${type}-${n}`, type, title, publishDate: '2026-12-03T02:00:00.000Z', createdAt: '2026-12-03T02:00:00.000Z', isTop: false, summary: '', content: '<p>走查用公告正文。</p>', relatedProjectCode: `WALK-${n}`, companyName: '走查公司', aiSummary: '', metadata: {}, viewCount: 0 });
const ANN_PAGE = (items) => ({ items, total: items.length });
// fail：进页面时回 500 的路径（failAll=true 时框架接口以外的读取都回 500）；ok：一直回给定应答的路径；
// marker：错误态里的一句话；after：点了以后这些路径不再失败、回给定的应答（其余照旧失败）
const SCENARIOS = [
  { id: 'P1', portal: 'public', base: 'http://localhost:3002', path: '/', cookie: null, user: null, failAll: true, marker: '公告加载失败', after: { '/announcements/public\\?type=BID_NOTICE': ANN_PAGE([ANN('BID_NOTICE', 1, '走查采购项目一 采购公告')]), '/announcements/public': ANN_PAGE([]) }, viewport: { width: 1440, height: 900 } },
  { id: 'W1', portal: 'web', base: 'http://localhost:3005', path: '/admin/compliance-rules', cookie: ['token_web', 'placeholder'], user: 'admin', failAll: true, marker: MSG, after: { '/stage-compliance/stages$': STAGES, '/stage-compliance/rules': { source: 'builtin', rows: [] } }, viewport: { width: 1440, height: 900 } },
  { id: 'M1', portal: 'mobile', base: 'http://localhost:3011', path: '/', cookie: ['token_web', 'JWT'], user: 'mobile', failAll: true, marker: MSG, after: {}, viewport: { width: 390, height: 844 }, mobile: true },
  { id: 'S1', portal: 'supplier', base: 'http://localhost:3004', path: '/my-bids/walk-project-id/opening-hall', cookie: ['token_supplier', 'placeholder'], user: 'supplier', failAll: false, fail: ['\\/supplier-portal\\/profile$'], ok: { '/supplier-portal/bid-projects/walk-project-id$': HALL_PROJECT, '/supplier-portal/status$': { status: 'APPROVED', supplierId: 'walk-supplier-id', companyName: '走查供应商' } }, marker: '大厅交流暂不可用', after: null, viewport: { width: 1440, height: 900 } },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeJwt = (payload) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.walk-not-a-signature`;
};
// 移动驾驶舱页面闸只解载荷看用户名在不在白名单里（不验签）；这里用系统管理员那一个测试账号的用户名——不登录、不发短信
const MOBILE_USER = process.env.WALK_MOBILE_USER;
if (!MOBILE_USER) { console.error('缺 WALK_MOBILE_USER（移动驾驶舱页面闸白名单里的用户名）'); process.exit(2); }
USERS.mobile = { ...base, id: 'walk-mobile', username: MOBILE_USER, displayName: '走查·系统管理员', role: 'admin' };

(async () => {
  fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
  const facts = [];
  try {
    for (const sc of SCENARIOS) {
      const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: sc.viewport, ...(sc.mobile ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
      const st = { after: false, calls: [], writes: [] };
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
        if (req.method() !== 'GET' && req.method() !== 'HEAD') { st.writes.push(`${req.method()} ${u.pathname}`); return json(200, { ok: true }); }
        let how; let body;
        if (u.pathname === '/api/auth/me') { how = 'framework'; body = USERS[sc.user] || null; }
        else if (/^\/api\/(user-settings|auth\/heartbeat|auth\/contact-check|time$|notifications)/.test(u.pathname)) { how = 'framework'; body = u.pathname.endsWith('/time') ? { now: Date.now() } : (u.pathname.includes('heartbeat') ? { ok: true } : u.pathname.includes('notifications') ? { items: [], unreadCount: 0, total: 0 } : {}); }
        else {
          const failHit = (sc.fail || []).some((re) => new RegExp(re).test(q));
          const failing = sc.failAll || failHit;
          const okHit = Object.entries(sc.ok || {}).find(([re]) => new RegExp(re).test(q));
          if (okHit && !failHit) { how = 'ok'; body = okHit[1]; }
          else if (!failing) { how = 'ok'; body = []; }
          else if (!st.after || sc.after === null) how = 'fail';
          else {
            const rc = Object.entries(sc.after).find(([re]) => new RegExp(re).test(q));
            if (rc) { how = 'ok'; body = rc[1]; } else { how = 'ok'; body = []; }
          }
        }
        st.calls.push({ m: 'GET', p: q, how, at: st.after ? 'after' : 'load' });
        if (how === 'fail') return json(500, { statusCode: 500, code: 'WALK_STUB_FAIL', error: MSG, timestamp: new Date().toISOString(), path: u.pathname });
        return json(200, body);
      });
      if (sc.cookie) await ctx.addCookies([{ name: sc.cookie[0], value: sc.cookie[1] === 'JWT' ? fakeJwt({ username: MOBILE_USER, role: 'admin', sub: 'walk-mobile' }) : sc.cookie[1], domain: 'localhost', path: '/' }]);
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 120)));
      const fact = { id: sc.id, url: sc.base + sc.path };
      const has = (re) => page.evaluate((s) => new RegExp(s).test((document.body && document.body.innerText) || ''), re).catch(() => false);
      await page.goto(sc.base + sc.path, { waitUntil: 'domcontentloaded', timeout: 180000 });
      fact.finalUrl = page.url().replace(/^http:\/\/localhost:\d+/, '');
      const t0 = Date.now(); let shown = false;
      while (Date.now() - t0 < 60000) { if (await has(sc.marker)) { shown = true; break; } await sleep(400); }
      await sleep(1500);
      fact.markerShown = shown;
      fact.bodyHas = await page.evaluate(() => { const t = (document.body && document.body.innerText) || ''; return { 暂无公告: t.includes('暂无公告'), 公告加载失败: t.includes('公告加载失败'), 会话加载失败: t.includes('会话加载失败'), 大厅交流暂不可用: t.includes('大厅交流暂不可用'), 服务器错误: t.includes('服务器错误，请稍后重试') }; }).catch(() => null);
      fact.buttons = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetWidth || b.offsetHeight).map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()).filter((t) => /^(刷新|重试|重新加载)$/.test(t)));
      fact.oldLabelButtons = await page.locator('button', { hasText: /^\s*(重试|重新加载)\s*$/ }).count();
      // 挑离 marker 那句话最近的一个「刷新」
      const handle = await page.evaluateHandle((mk) => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const btns = [...document.querySelectorAll('button')].filter((b) => /^\s*刷新\s*$/.test(norm(b.textContent)) && (b.offsetWidth || b.offsetHeight));
        const r = new RegExp(mk);
        for (const b of btns) { let el = b.parentElement || b; while (el && el !== document.body) { if (r.test(el.innerText || '') && btns.filter((x) => el.contains(x)).length === 1) return b; el = el.parentElement; } }
        return btns[0] || null;
      }, sc.marker);
      const el = handle.asElement();
      fact.shot = `${SHOT_DIR}/${sc.id}.png`; await page.screenshot({ path: fact.shot });
      const before = st.calls.length;
      const failedPaths = [...new Set(st.calls.filter((c) => c.how === 'fail').map((c) => c.p))];
      if (el) {
        st.after = true;
        await el.evaluate((b) => b.click());
        await sleep(1000);
        fact.toastAfter = await page.evaluate(() => { const t = (document.body && document.body.innerText) || ''; return { 旧提示: t.includes('加载供应商信息失败，会话暂不可用'), 新提示: t.includes('供应商身份信息加载失败，大厅交流暂不可用') }; }).catch(() => null);
        fact.shotEarly = `${SHOT_DIR}/${sc.id}-early-after.png`; await page.screenshot({ path: fact.shotEarly });
        await sleep(5000);
        const afterCalls = st.calls.slice(before);
        const again = new Set(afterCalls.map((c) => c.p));
        const afterOk = new Set(afterCalls.filter((c) => c.how !== 'fail').map((c) => c.p));
        fact.clicked = '刷新';
        fact.rerequested = failedPaths.filter((p) => again.has(p));
        fact.recovered = failedPaths.filter((p) => afterOk.has(p));
        fact.stillFailing = failedPaths.filter((p) => again.has(p) && !afterOk.has(p));
        fact.callsAfter = [...new Set(afterCalls.map((c) => c.p.replace(/\?.*$/, '')))];
      } else fact.clicked = null;
      fact.markerAfter = await has(sc.marker);
      fact.bodyHasAfter = await page.evaluate(() => { const t = (document.body && document.body.innerText) || ''; return { 公告加载失败: t.includes('公告加载失败'), 暂无公告: t.includes('暂无公告'), 该阶段无规则: t.includes('该阶段无规则'), 大厅公聊: t.includes('大厅公聊'), 大厅交流暂不可用: t.includes('大厅交流暂不可用'), 走查采购项目一: t.includes('走查采购项目一 采购公告') }; }).catch(() => null);
      fact.errors = errors;
      fact.shotAfter = `${SHOT_DIR}/${sc.id}-after.png`; await page.screenshot({ path: fact.shotAfter });
      fact.writesBlocked = st.writes;
      facts.push(fact);
      console.log(`${sc.id} ${sc.path} → ${fact.finalUrl} | 错误态出现=${shown} | 点前页面上有=${JSON.stringify(fact.bodyHas)} | 三种叫法的按钮：${fact.buttons.join(' / ') || '（没有）'} | 旧叫法的按钮：${fact.oldLabelButtons} 个 | 点了：${fact.clicked ?? '没点'}${fact.rerequested ? ` | 重新读 ${fact.recovered.length}/${fact.rerequested.length} 条（仍失败 ${fact.stillFailing.length}）| 点后有=${JSON.stringify(fact.bodyHasAfter)}${fact.toastAfter ? ` | 点后提示=${JSON.stringify(fact.toastAfter)}` : ''}` : ''} | 错误那句还在=${fact.markerAfter} | 页面报错=${errors.length} | 被拦下的写请求=${st.writes.length}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    fs.writeFileSync(`${OUT}/facts.json`, JSON.stringify(facts, null, 2));
  }
})().catch((e) => { console.error('核对脚本失败：' + String(e.message).slice(0, 400)); process.exit(1); });
