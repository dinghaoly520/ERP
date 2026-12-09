// 136q 修复后的浏览器实演（最终代码上拍的；用法：OUT_DIR=<输出目录> ACC_NAME=<账号> ACC_PASS=<口令> node 走查脚本.cjs）：真实页面量颜色 + 截图；够不着的（要 U 盾才走得到的弹窗）用同一条源码的类名做样张。
// 页面里的非 GET /api 一律拦下（登录、登出除外，这两条是本脚本自己发的）。
const { createRequire } = require('module');
const fs = require('fs');
const path = require('path');
const req = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = req('playwright');

const OUT = process.env.OUT_DIR || '/tmp/136q-accept/out';
const BASE = 'http://localhost:3004';
const ACCOUNT = process.env.ACC_NAME;
const PASSWORD = process.env.ACC_PASS;
if (!ACCOUNT || !PASSWORD) { console.error('缺账号环境变量'); process.exit(2); }
const PROJECT = 'cmvulgs7o01geuudiz5c3s1xt';      // 1030谈判采购003（评标中，有本司投递）
const ABORTED = 'cmw2x1my700atuu9bkvfahx72';      // 1105谈判采购001（已流标，有本司投递）

const HARNESS = `(() => {
  const W = window;
  if (W.__evOrigFetch) return;
  const orig = W.fetch.bind(W);
  W.__evOrigFetch = orig; W.__evBlocked = [];
  W.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || (typeof input !== 'string' && input && input.method) || 'GET').toUpperCase();
    if (!url.includes('/api/')) return orig(input, init);
    const p = new URL(url, location.origin).pathname;
    if (method !== 'GET' && !/\\/api\\/auth\\/log(in|out)$/.test(p)) {
      W.__evBlocked.push({ method, path: p, at: Date.now() });
      try { const all = JSON.parse(sessionStorage.getItem('__evBlockedAll') || '[]'); all.push({ method, path: p, at: new Date().toISOString().slice(11, 19) }); sessionStorage.setItem('__evBlockedAll', JSON.stringify(all)); } catch {}
      return new Response(JSON.stringify({ statusCode: 503, code: 'HARNESS_BLOCKED', message: '走查脚本拦下的请求，没有发往服务器' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    }
    return orig(input, init);
  };
})();`;

// 22 处小字：同一条源码的类名 + 示例文字（要 U 盾才走得到的界面，页面上够不着）
const WEAK = [
  ['bids/[id]/submit/page.tsx:962', 'p', 'mt-2 text-xs text-[var(--fg-2)]', 'PIN 仅用于本次盾签名，不缓存'],
  ['profile/ukey/page.tsx:68', 'div', 'text-[11px] text-[var(--fg-2)]', '四川某某工程建设有限公司（使用单位示例）'],
  ['profile/ukey/page.tsx:72', 'span', 'text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--fg-2)]', '证书序列号'],
  ['ca-clarification-sign-dialog.tsx:119', 'div', 'mt-3 flex items-center gap-2 text-xs text-[var(--fg-2)]', '正在调用 U 盾签名，请稍候…（示例）'],
  ['ca-receipt-sign-button.tsx:93', 'div', 'mt-3 flex items-center gap-2 text-xs text-[var(--fg-2)]', '正在调用 U 盾签名，请稍候…（示例）'],
  ['ca-opening-decrypt-card.tsx:187', 'p', 'mt-1 text-xs text-[var(--fg-2)]', '大文件约需 1 分钟，请勿关闭页面'],
  ['ca-opening-decrypt-card.tsx:201', 'div', 'mt-3 flex items-center gap-2 text-xs text-[var(--fg-2)]', '正在解密，请稍候…（示例）'],
  ['ca-bid-reupload-card.tsx:256', 'p', 'mt-1 text-xs text-[var(--fg-2)]', '文件须与投递时一致，报价不变'],
  ['ca-bid-reupload-card.tsx:266', 'p', 'mt-1 text-xs text-[var(--fg-2)]', '投标文件.pdf（2048KB）（示例）'],
  ['ca-bid-reupload-card.tsx:277', 'div', 'mt-3 flex items-center gap-2 text-xs text-[var(--fg-2)]', '正在上传，请稍候…（示例）'],
  ['profile/ca-selftest-dialog.tsx:136', 'div', 'truncate text-xs text-[var(--fg-2)]', '未检测到 U 盾，请插入后重试（示例）'],
  ['profile/ca-selftest-dialog.tsx:138', 'span', 'text-xs text-[var(--fg-2)]', '待测'],
  ['ca-opening-confirm-button.tsx:79', 'p', 'mt-1 text-xs text-[var(--fg-2)]', '签名后不可撤销'],
  ['ca-opening-confirm-button.tsx:93', 'div', 'mt-3 flex items-center gap-2 text-xs text-[var(--fg-2)]', '正在调用 U 盾签名，请稍候…（示例）'],
  ['ca-login-card.tsx:140', 'div', 'text-[11px] text-[var(--fg-2)]', '使用四川CA办理的 U 盾登录'],
  ['ca-login-card.tsx:178', 'button', 'mt-3 text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]', '取消'],
  ['ca-login-card.tsx:235', 'button', 'text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]', '返回'],
  ['ca-binding-wizard.tsx:172', 'div', 'text-[11px] text-[var(--fg-2)]', '使用四川CA签发的 U 盾（含签名证书和加密证书）——绑定后可用 CA 证书登录'],
  ['ca-binding-wizard.tsx:176', 'div', 'py-2 text-sm text-[var(--fg-2)]', '查询绑定状态…'],
  ['ca-binding-wizard.tsx:244', 'span', 'flex items-center gap-1.5 text-xs text-[var(--fg-2)]', 'A1B2C3D4E5F60001…'],
  ['ca-binding-wizard.tsx:251', 'button', 'mt-3 text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]', '取消'],
  ['ca-binding-wizard.tsx:303', 'button', 'text-xs text-[var(--fg-2)] transition-colors hover:text-[var(--fg)]', '返回'],
];
const ANN_VARIANTS = ['primary', 'success', 'warning', 'info', 'light-success', 'light-warning', 'light-info'];
const HALL_PROBES = [
  ['解密成功（行内底色·成功）', 'hall-tag hall-tag--sm', 'var(--success)'],
  ['解密失败（行内底色·危险）', 'hall-tag hall-tag--sm', 'var(--danger)'],
  ['待解密（行内底色·警告）', 'hall-tag hall-tag--sm', 'var(--warning)'],
  ['签名', 'hall-tag hall-tag--sm hall-tag--success gap-1'],
  ['与投递一致', 'hall-tag hall-tag--sm hall-tag--success ml-1.5'],
  ['唱标 ≠ 投递 ¥123.45 万元', 'hall-tag hall-tag--sm hall-tag--warning-plain ml-1.5'],
  ['本司', 'hall-tag hall-tag--sm hall-tag--info self-tag'],
];

const result = { scenes: {}, blocked: null, errors: [], clips: {}, dpr: 2 };
const measureSrc = fs.readFileSync(path.join(__dirname, '页面内量色脚本.js'), 'utf8');

async function measure(page, selectorOrJs, arg) {
  return page.evaluate(({ selectorOrJs, arg }) => {
    const cm = window.__cm;
    let els;
    if (selectorOrJs === '__weak') els = [...document.querySelectorAll('[data-weak-sample]')];
    else if (selectorOrJs === '__all') els = [...document.querySelectorAll(arg)];
    else if (selectorOrJs === '__text') els = [...document.querySelectorAll('div,span,p,button')].filter((e) => e.children.length <= 3 && (e.textContent || '').includes(arg) && e.getBoundingClientRect().width > 0);
    else els = [...document.querySelectorAll(selectorOrJs)];
    return els.filter((e) => e.getBoundingClientRect().width > 0).map((e) => { const m = cm.measure(e); m.text = (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40); return m; });
  }, { selectorOrJs, arg });
}
async function clipShot(page, box, name, pad = 14) {
  const vp = page.viewportSize();
  const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
  const clip = { x, y, width: Math.min(vp.width - x, box.width + pad * 2), height: Math.min(vp.height - y, box.height + pad * 2) };
  await page.screenshot({ path: path.join(OUT, name), clip });
  result.clips[name] = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scrollY: await page.evaluate(() => window.scrollY) };
  return name;
}
async function boxOf(page, selector) { return page.locator(selector).first().boundingBox(); }
async function scene(name, fn) {
  try { const r = await fn(); result.scenes[name] = r === undefined ? 'ok' : r; console.log('✔', name); }
  catch (e) { result.scenes[name] = { error: String(e && e.message || e).slice(0, 300) }; result.errors.push(name); console.log('✖', name, String(e && e.message || e).slice(0, 200)); }
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await context.addInitScript(HARNESS);
  await context.addInitScript(measureSrc);
  const page = await context.newPage();
  const ready = async (p) => { await p.waitForFunction(() => !!window.__evOrigFetch && !!window.__cm, null, { timeout: 30000 }); };

  // ── 1. 登录页的 CA 登录卡（真实元素）
  await scene('01 登录页 CA 卡', async () => {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForSelector('input[autocomplete="username"]', { timeout: 30000 });
    // 页脚的「CA 证书登录」是个展开开关：点了才把 CA 卡挂出来（卡里只有本机的探测，页面里的非 GET /api 被拦）
    await page.locator('button', { hasText: 'CA 证书登录' }).first().click();
    await page.waitForSelector('[data-testid="ca-login-card"]', { timeout: 15000 });
    await page.waitForTimeout(2500);
    const card = page.locator('[data-testid="ca-login-card"]').first();
    await card.scrollIntoViewIfNeeded();
    const m = (await measure(page, '[data-testid="ca-login-card"] [class*="text-[var(--fg-2)]"]'));
    const box = await card.evaluate((e) => { const r = e.parentElement; const b = r.getBoundingClientRect(); const c = e.getBoundingClientRect(); return { x: Math.min(b.x, c.x), y: Math.min(b.y, c.y), width: Math.max(b.width, c.width), height: Math.min(760, Math.max(b.height, c.bottom - Math.min(b.y, c.y))) }; });
    const shot = await clipShot(page, box, '01-login-ca-card.png', 8);
    return { measured: m.map((x) => ({ text: x.text, color: x.color, size: x.size, bgEff: x.bgEff, ratio: x.ratio })), shot };
  });

  // ── 2. 22 处小字的样张（同一条源码的类名）
  await scene('02 小字样张', async () => {
    const box = await page.evaluate((WEAK) => {
      const panel = document.createElement('div');
      panel.id = '__probe';
      panel.style.cssText = 'position:fixed;left:24px;top:24px;z-index:999999;background:#fff;color:#202938;padding:14px 18px;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.18);font-size:14px;line-height:1.5;max-width:760px;';
      panel.innerHTML = '<div style="font-weight:700;font-size:13px;margin-bottom:8px">样张：22 处小字改用次级文字色以后（类名取自同一条源码；这些界面要插 U 盾才走得到）</div>' +
        WEAK.map(([where, tag, cls, text], i) => `<div style="display:flex;align-items:center;gap:14px;padding:3px 0;border-bottom:1px solid #f0f0f0"><span data-weak-idx style="font:10px/1.4 ui-monospace,monospace;color:#b00;width:238px;flex:none">${where}</span><${tag} data-weak-sample class="${cls}" style="border:0;background:none;padding:0;font:inherit;cursor:default;${tag === 'button' ? '' : ''}">${text}</${tag}></div>`).join('');
      document.body.appendChild(panel);
      const b = panel.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: Math.min(b.height, 850) };
    }, WEAK);
    await page.waitForTimeout(300);
    const m = await measure(page, '__weak');
    const rows = m;
    result.weakRows = rows.map((x, i) => ({ where: WEAK[i] && WEAK[i][0], text: x.text, color: x.color, ratio: x.ratio, rect: x.rect, size: x.size }));
    const shot = await clipShot(page, box, '02-weak-text-samples.png', 6);
    await page.evaluate(() => document.getElementById('__probe').remove());
    const bad = rows.filter((x) => x.ratio < 4.5);
    return { count: rows.length, colors: [...new Set(rows.map((x) => x.color))], minRatio: Math.min(...rows.map((x) => x.ratio)), maxRatio: Math.max(...rows.map((x) => x.ratio)), below45: bad.map((x) => [x.text, x.ratio]), shot };
  });

  // ── 登录（走真实表单）
  await page.fill('input[autocomplete="username"]', ACCOUNT);
  await page.fill('input[autocomplete="current-password"]', PASSWORD);
  await Promise.all([
      page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30000 }).catch(() => {}),
      page.locator('button[type="submit"]').first().click(),
    ]);
  await page.waitForTimeout(2500);
  result.afterLogin = page.url();
  console.log('登录后落在', page.url());

  // ── 3. 公告中心（真实标签）+ 样张
  await scene('03 公告中心', async () => {
    await page.goto(`${BASE}/announcements`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForSelector('.ann-tag', { timeout: 30000 });
    await page.waitForTimeout(1200);
    const real = await measure(page, '.ann-tag');
    await page.locator('.ann-tag').first().scrollIntoViewIfNeeded();
    const box = await page.locator('.ann-tag').first().evaluate((e) => { const r = (e.closest('main') || document.body).getBoundingClientRect(); const b = e.getBoundingClientRect(); return { x: Math.max(0, b.x - 200), y: Math.max(0, b.y - 60), width: 900, height: 330 }; });
    const shot = await clipShot(page, box, '03-announcements-list-real.png', 6);
    const probeBox = await page.evaluate((V) => {
      const first = document.querySelector('.ann-tag');
      const panel = document.createElement('div');
      panel.id = '__probe';
      panel.style.cssText = 'position:fixed;left:24px;top:24px;z-index:999999;background:#fff;color:#202938;padding:14px 18px;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.18);display:flex;flex-wrap:wrap;gap:10px;align-items:center;max-width:1000px;';
      V.forEach((v) => { const s = first.cloneNode(true); s.className = `ann-tag ann-tag--sm ann-tag--${v}`; s.textContent = v + '（样张）'; s.setAttribute('data-variant', v); panel.appendChild(s); });
      const lg = first.cloneNode(true); lg.className = 'ann-tag ann-tag--lg ann-tag--primary'; lg.textContent = '大号·采购公告（样张）'; lg.setAttribute('data-variant', 'lg-primary'); panel.appendChild(lg);
      document.body.appendChild(panel);
      const b = panel.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    }, ANN_VARIANTS);
    await page.waitForTimeout(200);
    const probe = (await measure(page, '#__probe .ann-tag')).map((x) => ({ text: x.text, color: x.color, bg: x.bg, ratio: x.ratio, size: x.size }));
    const shot2 = await clipShot(page, probeBox, '04-announcements-list-samples.png', 6);
    await page.evaluate(() => document.getElementById('__probe').remove());
    const uniq = (arr, k) => [...new Set(arr.map((x) => x[k]))];
    return { realCount: real.length, realVariants: uniq(real, 'cls'), realColors: uniq(real, 'color'), realMinRatio: Math.min(...real.map((x) => x.ratio)), real: real.slice(0, 6).map((x) => ({ text: x.text, cls: x.cls, color: x.color, bg: x.bg, ratio: x.ratio })), probe, shot, shot2 };
  });

  // ── 4. 公告详情（大号标签）
  await scene('04 公告详情', async () => {
    await page.goto(`${BASE}/announcements`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForSelector('.ann-tag', { timeout: 30000 });
    const href = await page.evaluate(() => { const rows = [...document.querySelectorAll('a.announcement-row')]; const pick = rows.find((a) => /ann-tag--primary/.test(a.innerHTML)) || rows[0]; return pick ? pick.getAttribute('href') : null; });
    await page.goto(`${BASE}${href}`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForSelector('.ann-tag--lg', { timeout: 30000 });
    await page.waitForTimeout(800);
    const m = await measure(page, '.ann-tag');
    const box = await page.locator('.ann-tag--lg').first().evaluate((e) => { const r = e.closest('.detail-header') || e.parentElement; const b = r.getBoundingClientRect(); return { x: Math.max(0, b.x - 20), y: Math.max(0, b.y - 20), width: Math.min(1000, b.width + 40), height: b.height + 40 }; });
    const shot = await clipShot(page, box, '05-announcement-detail-lg-tag.png', 6);
    return { url: page.url(), measured: m.map((x) => ({ text: x.text, cls: x.cls, color: x.color, bg: x.bg, ratio: x.ratio, size: x.size })), shot };
  });

  // ── 5. 中标通知书（没有真实数据时用样张）
  await scene('05 中标通知书', async () => {
    await page.goto(`${BASE}/award-letters`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForTimeout(2500);
    const real = await measure(page, '.ann-tag');
    const probeBox = await page.evaluate(() => {
      const panel = document.createElement('div');
      panel.id = '__probe';
      panel.style.cssText = 'position:fixed;left:24px;top:24px;z-index:999999;background:#fff;color:#202938;padding:14px 18px;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.18);display:flex;flex-wrap:wrap;gap:10px;align-items:center;';
      [['light-success', '已签收'], ['light-warning', '待签收'], ['light-info', '待推送']].forEach(([v, t]) => { const s = document.createElement('span'); s.className = `ann-tag ann-tag--${v}`; s.textContent = t + '（样张）'; s.setAttribute('data-variant', v); panel.appendChild(s); });
      document.body.appendChild(panel);
      const b = panel.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    });
    await page.waitForTimeout(200);
    const probe = (await measure(page, '#__probe .ann-tag')).map((x) => ({ text: x.text, color: x.color, bg: x.bg, ratio: x.ratio }));
    const shot = await clipShot(page, probeBox, '06-award-letters-samples.png', 6);
    await page.evaluate(() => document.getElementById('__probe').remove());
    return { realCount: real.length, real: real.map((x) => ({ text: x.text, cls: x.cls, color: x.color, ratio: x.ratio })), probe, shot };
  });

  // ── 6. 开标大厅（真实标签 + 样张；非 GET 的 /api 被拦）
  await scene('06 开标大厅', async () => {
    await page.goto(`${BASE}/my-bids/${PROJECT}/opening-hall`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForSelector('.hall-tag', { timeout: 40000 });
    await page.waitForTimeout(2500);
    const real = await measure(page, '.hall-tag');
    // 边框：计算样式 + 样式表里有没有这条规则（开发服务器下发的是不是新样式）+ 每个标签单独截一张小图（量截图像素用）
    const borders = await page.evaluate(() => [...document.querySelectorAll('.hall-tag')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => { const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return { text: (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20), cls: e.className, color: cs.color, bg: cs.backgroundColor, border: cs.borderTopColor, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] }; }));
    const ruleLoaded = await page.evaluate(() => [...document.styleSheets].some((ss) => { try { return [...ss.cssRules].some((r) => r.selectorText === '.hall-tag--success' && /border-color/.test(r.cssText)); } catch { return false; } }));
    const tagShots = {};
    for (const [key, re] of [['same', /^与投递一致$/], ['sign', /签名/], ['ok', /解密成功|供应商已确认/]]) {
      const loc = page.locator('.hall-tag', { hasText: re }).first();
      if (await loc.count()) {
        await loc.scrollIntoViewIfNeeded();
        await page.waitForTimeout(250);
        const b = await loc.boundingBox();
        tagShots[key] = await clipShot(page, { x: b.x, y: b.y, width: b.width, height: b.height }, `07a-hall-tag-${key}.png`, 8);
      }
    }
    await page.locator('.hall-tag').first().scrollIntoViewIfNeeded();
    const box = await page.locator('.hall-tag').first().evaluate((e) => { const r = (e.closest('.hall-card') || e.closest('table') || e.parentElement).getBoundingClientRect(); return { x: Math.max(0, r.x), y: Math.max(0, r.y - 10), width: Math.min(1440 - Math.max(0, r.x), r.width), height: Math.min(880, r.height + 20) }; });
    const shot = await clipShot(page, box, '07-hall-real-tags.png', 4);
    const probeBox = await page.evaluate((P) => {
      const panel = document.createElement('div');
      panel.id = '__probe';
      panel.style.cssText = 'position:fixed;left:24px;top:24px;z-index:999999;background:#fff;color:#202938;padding:14px 18px;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.18);display:flex;flex-wrap:wrap;gap:10px;align-items:center;max-width:1100px;font-size:14px;';
      P.forEach(([t, cls, tone]) => { const s = document.createElement('span'); s.className = cls; s.textContent = t; s.setAttribute('data-probe', t); if (tone) { s.style.background = `color-mix(in oklch, ${tone} 12%, transparent)`; s.style.borderColor = `color-mix(in oklch, ${tone} 30%, transparent)`; } panel.appendChild(s); });
      document.body.appendChild(panel);
      const b = panel.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    }, HALL_PROBES);
    await page.waitForTimeout(200);
    // 页面自己的提示条（走查脚本拦下页面里的写请求、回的是 503，页面会弹「服务器错误」）：等它自己消失再截样张；等不到就在这个无头浏览器里把它藏起来（只影响截图）
    const toastGone = await page.waitForFunction(() => ![...document.querySelectorAll('body *')].some((e) => e.children.length === 0 && /请稍后重试/.test(e.textContent || '') && e.getBoundingClientRect().width > 0), null, { timeout: 15000 }).then(() => true).catch(() => false);
    if (!toastGone) await page.evaluate(() => { for (const e of document.querySelectorAll('body *')) { if (e.children.length === 0 && /请稍后重试/.test(e.textContent || '')) { let box = e; for (let i = 0; i < 6 && box.parentElement; i++) box = box.parentElement; box.style.visibility = 'hidden'; } } });
    result.toastInHall = toastGone ? '自己消失了' : '15 秒内没消失，截图前在这个无头浏览器里藏起来了';
    const probeBorders = await page.evaluate(() => [...document.querySelectorAll('#__probe .hall-tag')].map((e) => ({ text: (e.textContent || '').trim(), border: getComputedStyle(e).borderTopColor, bg: getComputedStyle(e).backgroundColor })));
    const probe = (await measure(page, '#__probe .hall-tag')).map((x, i) => ({ text: x.text, color: x.color, bg: x.bg, ratio: x.ratio, size: x.size, border: probeBorders[i] && probeBorders[i].border, bgComputed: probeBorders[i] && probeBorders[i].bg }));
    const shot2 = await clipShot(page, probeBox, '08-hall-probe-strip.png', 6);
    await page.evaluate(() => document.getElementById('__probe').remove());
    // 边框浓淡两种做法并排（给人看的）：上一行是本票的做法（30%，和旁边的状态标签一致），下一行是备选（100%，修复前边框的浓度）
    const twoBox = await page.evaluate(() => {
      const panel = document.createElement('div');
      panel.id = '__probe';
      panel.style.cssText = 'position:fixed;left:24px;top:24px;z-index:999999;background:#fff;color:#202938;padding:12px 18px 14px;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.18);display:flex;flex-direction:column;gap:8px;align-items:flex-start;font-size:12px;';
      const row = (label, strong) => {
        const wrap = document.createElement('div'); wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;align-items:center;';
        const lab = document.createElement('span'); lab.textContent = label; lab.style.cssText = 'color:#606266;margin-right:8px;font-size:12px;'; wrap.appendChild(lab);
        [['解密成功', 'hall-tag hall-tag--sm', 'inline'], ['签名', 'hall-tag hall-tag--sm hall-tag--success gap-1', 'variant'], ['与投递一致', 'hall-tag hall-tag--sm hall-tag--success ml-1.5', 'variant']].forEach(([t, cls, kind]) => {
          const s = document.createElement('span'); s.className = cls; s.textContent = t; s.setAttribute('data-probe', label.slice(0, 2) + '·' + t);
          if (kind === 'inline') { s.style.background = 'color-mix(in oklch, var(--success) 12%, transparent)'; s.style.borderColor = 'color-mix(in oklch, var(--success) 30%, transparent)'; }
          if (strong) s.style.borderColor = 'var(--success)';
          wrap.appendChild(s);
        });
        return wrap;
      };
      panel.appendChild(row('本票（30%，与旁边的状态标签一致）', false));
      panel.appendChild(row('备选（100%，修复前边框的浓度）', true));
      document.body.appendChild(panel);
      const b = panel.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    });
    await page.waitForTimeout(200);
    const twoBorders = await page.evaluate(() => [...document.querySelectorAll('#__probe .hall-tag')].map((e) => ({ probe: e.getAttribute('data-probe'), border: getComputedStyle(e).borderTopColor })));
    const shot3 = await clipShot(page, twoBox, '08b-hall-border-two-ways.png', 6);
    await page.evaluate(() => document.getElementById('__probe').remove());
    const zoomLoc = page.locator('tr', { hasText: /^投标报价/ }).first();
    let shotZoom = null;
    if (await zoomLoc.count()) {
      await zoomLoc.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      const table = page.locator('table.hall-desc').first();
      const b = await table.boundingBox();
      if (b && b.height < 1400) shotZoom = await clipShot(page, { x: b.x, y: b.y, width: b.width, height: Math.min(b.height, 860) }, '07c-hall-desc-zoom.png', 6);
    }
    return { twoBorders, shot3, realCount: real.length, realMinRatio: Math.min(...real.map((x) => x.ratio)), realMaxRatio: Math.max(...real.map((x) => x.ratio)), real: real.map((x) => ({ text: x.text, cls: x.cls, color: x.color, bg: x.bg, ratio: x.ratio })), borders, ruleLoaded, tagShots, shotZoom, probe, shot, shot2 };
  });

  // ── 7. 项目详情页结果卡：真实的（已流标项目）+ 另外三种结果（浏览器里改写 my-outcome 的返回）
  await scene('07 结果卡', async () => {
    const outcomes = [
      ['AWARDED', { outcome: 'AWARDED', awardAmount: 1234567.89, myRank: 1, disqualified: false }],
      ['PARTICIPATED', { outcome: 'PARTICIPATED', awardAmount: 1234567.89, myRank: 2, disqualified: false }],
      ['INVITED', { outcome: 'INVITED', awardAmount: 1234567.89, myRank: null, disqualified: false }],
      ['ABORTED', { outcome: 'ABORTED' }],
    ];
    const out = { real: null, samples: [] };
    const read = async () => (await measure(page, 'span.rounded-full')).filter((x) => /已中标|已投递|受邀|流标/.test(x.text));
    let realBody = null;
    page.on('response', async (res) => { if (res.url().includes('/my-outcome') && res.request().method() === 'GET') { try { realBody = await res.text(); } catch {} } });
    await page.goto(`${BASE}/bids/${ABORTED}`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForTimeout(4500);
    out.real = { url: page.url(), pill: await read(), raw: (realBody || '').slice(0, 260) };
    const pillLoc = page.locator('span.rounded-full', { hasText: /流标|已投递|受邀|已中标/ }).first();
    if (out.real.pill.length) {
      await pillLoc.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      const box = await pillLoc.evaluate((e) => { const r = (e.closest('.neu-card') || e.parentElement.parentElement).getBoundingClientRect(); return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: Math.min(520, r.height) }; });
      out.real.shot = await clipShot(page, box, '09-detail-outcome-aborted-real.png', 4);
    }
    const wrapped = !!realBody && /^\s*\{\s*"data"\s*:/.test(realBody);
    out.wrapped = wrapped;
    for (const [name, body] of outcomes.slice(0, 3)) {
      await page.route(`**/supplier-portal/bid-projects/${ABORTED}/my-outcome`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(wrapped ? { data: body } : body) }));
      await page.goto(`${BASE}/bids/${ABORTED}`, { waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.waitForTimeout(4500);
      const pill = await read();
      let shot = null;
      if (pill.length) {
        const loc = page.locator('span.rounded-full', { hasText: /已中标|已投递|受邀/ }).first();
        await loc.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        const box = await loc.evaluate((e) => { const r = (e.closest('.neu-card') || e.parentElement.parentElement).getBoundingClientRect(); return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: Math.min(520, r.height) }; });
        shot = await clipShot(page, box, `10-detail-outcome-${name.toLowerCase()}-sample.png`, 4);
      }
      out.samples.push({ name, pill, shot });
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    return out;
  });

  // ── 8. 证书页（真实）+ 自检弹窗（真实）
  await scene('08 证书页与自检弹窗', async () => {
    await page.goto(`${BASE}/profile/ukey`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    await page.waitForTimeout(3000);
    const real = (await measure(page, '[class*="text-[var(--fg-2)]"]')).filter((x) => x.ratio > 0);
    const box = await page.evaluate(() => { const el = [...document.querySelectorAll('[class*="text-[var(--fg-2)]"]')].find((e) => e.textContent.includes('证书序列号')); const r = (el && (el.closest('.neu-card') || el.parentElement.parentElement)) || document.body; const b = r.getBoundingClientRect(); return { x: Math.max(0, b.x), y: Math.max(0, b.y), width: Math.min(1440 - Math.max(0, b.x), b.width), height: Math.min(860, b.height) }; });
    const shot = await clipShot(page, box, '11-ukey-page-real.png', 4);
    // 自检弹窗：点开它（只读的诊断；页面里的非 GET /api 被拦）
    await page.locator('button', { hasText: '连接与加解密自检' }).first().click();
    await page.waitForSelector('[role="dialog"]', { timeout: 15000 });
    await page.waitForTimeout(900);
    const early = await measure(page, '[role="dialog"] [class*="text-[var(--fg-2)]"]');
    await page.waitForTimeout(6000);
    const late = await measure(page, '[role="dialog"] [class*="text-[var(--fg-2)]"]');
    const dbox = await page.locator('[role="dialog"]').first().boundingBox();
    const shot2 = await clipShot(page, dbox, '12-selftest-dialog-real.png', 4);
    return { real: real.map((x) => ({ text: x.text, cls: x.cls, color: x.color, bg: x.bg, bgEff: x.bgEff, ratio: x.ratio, size: x.size })), shot, dialogEarly: early.map((x) => ({ text: x.text, color: x.color, ratio: x.ratio })), dialogLate: late.map((x) => ({ text: x.text.slice(0, 30), color: x.color, bgEff: x.bgEff, ratio: x.ratio, size: x.size })), shot2 };
  });

  result.blocked = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__evBlockedAll') || '[]'));
  // ── 登出（脚本自己发的请求，不点页面上的按钮）
  const out = await context.request.post('http://localhost:4001/api/auth/logout', { headers: { 'X-Portal': 'supplier' } });
  result.logoutStatus = out.status();
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 1));
  console.log('登出状态', result.logoutStatus, '；拦下的请求', JSON.stringify(result.blocked));
  console.log('出错场景', result.errors);
})().catch((e) => { console.error('脚本失败：', e); process.exit(1); });
