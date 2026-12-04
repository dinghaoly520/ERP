// 136n 收尾合回以后的补充核对：主检出正跑的信息门户（:3002）首页，切到没有公告的分类，
// 空态卡片照常出来、出错块不出现（W1 改的是「空态那一支要求没有出错」——没出错时它还得是原样）。
// 不登录、不带令牌；浏览器里的 /api 读取只记不发以外的处理（这页有服务端预取的数据，进页面不会再取），
// 非 GET 一律就地应答；除本门户外别的端口一律不碰。
// 用法：node /tmp/136nf/after_check_home.cjs
const fs = require('fs');
const { createRequire } = require('module');
const pwReq = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = pwReq('playwright');

const SHOT_DIR = '/tmp/136nf/shots-after-check';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
  const st = { api: [], writes: [] };
  try {
    const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } });
    await ctx.route(/\/socket\.io/, (route) => route.abort());
    if (ctx.routeWebSocket) await ctx.routeWebSocket(/socket\.io/, (ws) => { try { ws.close(); } catch {} });
    await ctx.route(/^http:\/\/(localhost|127\.0\.0\.1):\d+\//, (route) => {
      const req = route.request(); const u = new URL(req.url());
      if (u.port !== '3002') return route.abort();
      if (!u.pathname.startsWith('/api/')) return route.continue();
      if (req.method() !== 'GET' && req.method() !== 'HEAD') { st.writes.push(`${req.method()} ${u.pathname}`); return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); }
      st.api.push(`${u.pathname}${u.search}`);
      return route.continue(); // 匿名公开读取（公告公开列表）；不拦，原样放行，记一笔
    });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 120)));
    await page.goto('http://localhost:3002/', { waitUntil: 'domcontentloaded', timeout: 180000 });
    const text = () => page.evaluate(() => (document.body && document.body.innerText) || '');
    const tab = (name) => page.locator('button, a, [role="tab"]', { hasText: new RegExp(`^\\s*${name}`) }).first();
    // 截图前把分类标签那一行滚到视口上部，下面正好是内容区
    const shot = async (name) => { await tab('资格预审').evaluate((e) => e.scrollIntoView({ block: 'start', inline: 'nearest' })); await page.evaluate(() => window.scrollBy(0, -140)); await sleep(400); const p = `${SHOT_DIR}/${name}.png`; await page.screenshot({ path: p }); return p; };
    const out = {};
    // 等公告区的分类标签出来
    await tab('资格预审').waitFor({ state: 'visible', timeout: 60000 });
    await sleep(1500);
    let t = await text();
    out.load = { 暂无公告: t.includes('暂无公告'), 公告加载失败: t.includes('公告加载失败'), 空态卡片: t.includes('该分类下没有已发布的公告') };
    out.shotLoad = await shot('P1b-load');
    // 切到没有公告的分类
    await tab('资格预审').click();
    await sleep(1200);
    t = await text();
    out.emptyTab = { '「资格预审」暂无公告': t.includes('「资格预审」暂无公告'), 空态卡片: t.includes('该分类下没有已发布的公告'), 公告加载失败: t.includes('公告加载失败') };
    out.shotEmpty = await shot('P1b-empty-tab');
    // 再切到有公告的分类
    await tab('采购公告').click();
    await sleep(1200);
    t = await text();
    out.listTab = { 空态卡片: t.includes('该分类下没有已发布的公告'), 暂无公告: t.includes('「采购公告」暂无公告'), 公告加载失败: t.includes('公告加载失败'), 刷新按钮: await page.locator('button', { hasText: /^\s*刷新\s*$/ }).count() };
    out.shotList = await shot('P1b-list-tab');
    out.api = st.api; out.writes = st.writes; out.errors = errors;
    fs.writeFileSync('/tmp/136nf/logs/after-check/home-facts.json', JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out));
  } finally { await browser.close(); }
})().catch((e) => { console.error('核对脚本失败：' + String(e.message).slice(0, 400)); process.exit(1); });
