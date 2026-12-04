// 136o 像素对照（同一元素、同一位置）：先按内联截两张，再换成类截两张，再换回内联截一张
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = require('playwright');
const BASE = 'http://localhost:3105';
const STYLES = [
  { name: 'carved', inline: 'background: oklch(0.975 0.012 258 / 0.5); box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);', cls: 'bc-reextract-carved', utils: 'flex items-center gap-3 rounded-[12px] px-4 py-3', inner: '<span class="text-sm font-bold text-[var(--foreground)]">张三</span><span class="ml-2 text-[11px] text-[var(--muted-foreground)]">无法到场 · 确认补抽后自动登记婉拒并释放席位</span>' },
  { name: 'candidate', inline: 'background: oklch(1 0 0 / 0.55); box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);', cls: 'bc-reextract-candidate', utils: 'rounded-[14px] px-4 py-3.5', inner: '<div class="flex items-center gap-2"><span class="text-sm font-bold text-[var(--foreground)]">李四</span><span class="text-[11px] text-[var(--muted-foreground)]">教授级高工</span></div><div class="mt-2 text-[11px] leading-5 text-[var(--muted-foreground)]">确认后将短信通知（含 15 分钟确认链接），并发送站内信。</div>' },
];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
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
    const el = document.createElement('div');
    el.id = 'el-' + st.name;
    el.dataset.name = st.name;
    el.innerHTML = st.inner;
    content.appendChild(el);
  }
  document.body.appendChild(modal);
  window.__set = (name, mode) => {
    const st = styles.find((s) => s.name === name);
    const el = document.getElementById('el-' + name);
    el.className = st.utils + (mode === 'cls' ? ' ' + st.cls : '');
    if (mode === 'inline') el.setAttribute('style', st.inline); else el.removeAttribute('style');
  };
}, STYLES);
const settle = () => page.waitForTimeout(900);
const out = [];
for (const st of STYLES) {
  const el = page.locator('#el-' + st.name);
  const shots = {};
  const order = [['inline', 1], ['inline', 2], ['cls', 1], ['cls', 2], ['inline', 3]];
  for (const [mode, n] of order) {
    await page.evaluate(([name, m]) => window.__set(name, m), [st.name, mode]);
    await settle();
    const rect = await el.boundingBox();
    const buf = await el.screenshot();
    writeFileSync(`/tmp/136o/samepos-${st.name}-${mode}-${n}.png`, buf);
    shots[`${mode}-${n}`] = { buf, rect };
    if (n === 1) console.log(JSON.stringify({ style: st.name, mode, computed: await el.evaluate((e) => { const c = getComputedStyle(e); return { bg: c.backgroundColor, shadow: c.boxShadow }; }) }));
  }
  for (const a of ['inline-1', 'inline-2', 'cls-1', 'cls-2', 'inline-3']) for (const b of ['inline-1', 'inline-2', 'cls-1', 'cls-2', 'inline-3']) {
    if (a >= b) continue;
    out.push({ style: st.name, a, b, sameRect: JSON.stringify(shots[a].rect) === JSON.stringify(shots[b].rect), pngIdentical: shots[a].buf.equals(shots[b].buf), bytesA: shots[a].buf.length, bytesB: shots[b].buf.length });
  }
}
for (const r of out) console.log(JSON.stringify(r));
await browser.close();
