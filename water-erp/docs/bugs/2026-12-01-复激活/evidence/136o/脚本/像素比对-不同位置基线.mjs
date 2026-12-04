// 136o 像素对照：位置本身会不会让同一份样式的两张截图不一样（给像素比较定基线）
import { createRequire } from 'node:module';
const require = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = require('playwright');
const BASE = 'http://localhost:3105';
const STYLES = [
  { name: 'carved', inline: 'background: oklch(0.975 0.012 258 / 0.5); box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);', cls: 'bc-reextract-carved', utils: 'flex items-center gap-3 rounded-[12px] px-4 py-3', inner: '<span class="text-sm font-bold text-[var(--foreground)]">张三</span><span class="ml-2 text-[11px] text-[var(--muted-foreground)]">无法到场 · 确认补抽后自动登记婉拒并释放席位</span>' },
  { name: 'candidate', inline: 'background: oklch(1 0 0 / 0.55); box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);', cls: 'bc-reextract-candidate', utils: 'rounded-[14px] px-4 py-3.5', inner: '<div class="flex items-center gap-2"><span class="text-sm font-bold text-[var(--foreground)]">李四</span><span class="text-[11px] text-[var(--muted-foreground)]">教授级高工</span></div><div class="mt-2 text-[11px] leading-5 text-[var(--muted-foreground)]">确认后将短信通知（含 15 分钟确认链接），并发送站内信。</div>' },
];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 1400 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
await page.goto(`${BASE}/login`, { waitUntil: 'load' });
const refs = await page.evaluate(() => ({ links: [...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.href), inline: [...document.querySelectorAll('style')].map((s) => s.textContent || '') }));
const shell = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${refs.links.map((h) => `<link rel="stylesheet" href="${h}">`).join('')}${refs.inline.map((s) => `<style>${s}</style>`).join('')}</head><body></body></html>`;
await page.route(/\/__probe$/, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: shell }));
await page.goto(`${BASE}/__probe`, { waitUntil: 'load' });
await page.waitForFunction(() => [...document.styleSheets].every((s) => { try { return s.cssRules.length > 0; } catch { return false; } }));
await page.evaluate(async (styles) => {
  await document.fonts.ready;
  const modal = document.createElement('div');
  modal.className = 'wb-modal-shell';
  modal.style.cssText = 'width:640px;margin:40px auto;';
  const content = document.createElement('div');
  content.className = 'space-y-4';
  modal.appendChild(content);
  for (const st of styles) {
    const group = document.createElement('section');
    group.dataset.name = st.name;
    // A=内联 B=内联（换个位置） C=类 D=类（换个位置）
    for (const [kind, useInline] of [['A', true], ['B', true], ['C', false], ['D', false]]) {
      const el = document.createElement('div');
      el.className = st.utils + (useInline ? '' : ' ' + st.cls);
      if (useInline) el.setAttribute('style', st.inline);
      el.dataset.kind = kind;
      el.innerHTML = st.inner;
      group.appendChild(el);
    }
    content.appendChild(group);
  }
  document.body.appendChild(modal);
}, STYLES);
await page.waitForTimeout(1500);
const shots = {};
for (const st of STYLES) {
  const group = page.locator('section').filter({ has: page.locator(`[data-kind="C"].${st.cls}`) });
  for (const kind of ['A', 'B', 'C', 'D']) {
    shots[`${st.name}-${kind}`] = await group.locator(`[data-kind="${kind}"]`).screenshot();
  }
  shots[`${st.name}-A2`] = await group.locator('[data-kind="A"]').screenshot(); // 同一元素再截一次
}
// 像素比较：设备像素 RGBA
const decode = async (buf) => {
  const pg = await ctx.newPage();
  const b64 = buf.toString('base64');
  const dims = await pg.evaluate(async (b64) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    return { w: c.width, h: c.height, d: Array.from(d) };
  }, b64);
  await pg.close();
  return dims;
};
const cmp = (x, y) => {
  if (x.w !== y.w || x.h !== y.h) return { sameSize: false, sizes: [x.w, x.h, y.w, y.h] };
  let n = 0, max = 0; const rows = new Map();
  for (let i = 0; i < x.d.length; i += 4) {
    const dd = Math.max(Math.abs(x.d[i] - y.d[i]), Math.abs(x.d[i + 1] - y.d[i + 1]), Math.abs(x.d[i + 2] - y.d[i + 2]), Math.abs(x.d[i + 3] - y.d[i + 3]));
    if (dd) { n++; if (dd > max) max = dd; const r = Math.floor((i / 4) / x.w); rows.set(r, (rows.get(r) || 0) + 1); }
  }
  return { sameSize: true, pixels: x.w * x.h, differing: n, maxChannelDiff: max, rowsWithDiff: rows.size, sampleRows: [...rows.entries()].slice(0, 6) };
};
const decoded = {};
for (const [k, v] of Object.entries(shots)) decoded[k] = await decode(v);
const table = [];
for (const st of STYLES) {
  const n = st.name;
  table.push({ pair: `${n} A–A2 同一元素两次（时间基线）`, ...cmp(decoded[`${n}-A`], decoded[`${n}-A2`]) });
  table.push({ pair: `${n} A–B 同为内联、不同位置（位置基线）`, ...cmp(decoded[`${n}-A`], decoded[`${n}-B`]) });
  table.push({ pair: `${n} C–D 同为类、不同位置（位置基线）`, ...cmp(decoded[`${n}-C`], decoded[`${n}-D`]) });
  table.push({ pair: `${n} A–C 内联 vs 类（要回答的）`, ...cmp(decoded[`${n}-A`], decoded[`${n}-C`]) });
  table.push({ pair: `${n} B–D 内联 vs 类（另一对）`, ...cmp(decoded[`${n}-B`], decoded[`${n}-D`]) });
}
for (const r of table) console.log(JSON.stringify(r));
await browser.close();
