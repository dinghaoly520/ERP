// 136o：补抽弹窗内联阴影 → globals.css 类 的等价性核对（无头 Chrome + 工作区 dev 服务实际下发的 CSS）
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = require('playwright');

const BASE = process.argv[2] || 'http://localhost:3105';
const OUT = '/tmp/136o';
const log = (...a) => console.log(...a);

// 两种样式：原内联写法（逐字取自整改前的 re-extract-modal.tsx）与新类名
const STYLES = [
  {
    name: '内凹盒（席位原专家 / 历轮候选）',
    inline: 'background: oklch(0.975 0.012 258 / 0.5); box-shadow: inset 2px 2px 6px oklch(0.5 0.04 258 / 0.1), inset -1px -1px 3px oklch(1 0 0 / 0.55);',
    cls: 'bc-reextract-carved',
    utils: 'flex items-center gap-3 rounded-[12px] px-4 py-3',
    inner: '<span class="text-sm font-bold text-[var(--foreground)]">张三</span><span class="ml-2 text-[11px] text-[var(--muted-foreground)]">无法到场 · 确认补抽后自动登记婉拒并释放席位</span>',
  },
  {
    name: '凸起卡（本轮候选）',
    inline: 'background: oklch(1 0 0 / 0.55); box-shadow: inset 0 1px 0 oklch(1 0 0 / 0.7), 2px 2px 5px oklch(0.55 0.03 258 / 0.1);',
    cls: 'bc-reextract-candidate',
    utils: 'rounded-[14px] px-4 py-3.5',
    inner: '<div class="flex items-center gap-2"><span class="text-sm font-bold text-[var(--foreground)]">李四</span><span class="text-[11px] text-[var(--muted-foreground)]">教授级高工</span></div><div class="mt-2 text-[11px] leading-5 text-[var(--muted-foreground)]">确认后将短信通知（含 15 分钟确认链接），并发送站内信。</div>',
  },
];

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

// 1) 取登录页 HTML 里实际引用的样式表
await page.goto(`${BASE}/login`, { waitUntil: 'load' });
const cssRefs = await page.evaluate(() => ({
  links: [...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.href),
  inlineStyles: [...document.querySelectorAll('style')].map((s) => s.textContent || ''),
}));
let css = '';
for (const href of cssRefs.links) {
  const res = await page.request.get(href);
  if (!res.ok()) throw new Error(`样式表取不到：${href} ${res.status()}`);
  css += `\n/* ==== ${href} ==== */\n` + (await res.text());
}
css += cssRefs.inlineStyles.join('\n');
writeFileSync(`${OUT}/served-css.css`, css);
log('样式表引用：', cssRefs.links);
log('页面内 <style> 段数：', cssRefs.inlineStyles.length, '；下发的 CSS 合计', css.length, '字符');

// 2) 同源空白壳：只挂这些样式表，不放 React——同一元素「旧内联 / 新类 / 去样式对照」并排
const shell = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${
  cssRefs.links.map((h) => `<link rel="stylesheet" href="${h}">`).join('')
}${
  cssRefs.inlineStyles.map((s) => `<style>${s}</style>`).join('')
}</head><body></body></html>`;
await page.route(/\/__probe$/, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: shell }));
await page.goto(`${BASE}/__probe`, { waitUntil: 'load' });
await page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return s.cssRules.length > 0; } catch { return false; } }), null, { timeout: 30000 });
await page.waitForFunction((names) => [...document.styleSheets].some((s) => { try { return [...s.cssRules].some((r) => r.selectorText === '.' + names[0]); } catch { return false; } }), STYLES.map((x) => x.cls), { timeout: 30000 });
const servedRuleText = await page.evaluate((names) => names.map((n) => {
  const hits = [];
  for (const sheet of document.styleSheets) {
    let rules; try { rules = sheet.cssRules; } catch { continue; }
    const walk = (list) => { for (const r of list) { if (r.cssRules && r.type !== 1) walk(r.cssRules); if (r.selectorText && r.selectorText.split(',').map((s) => s.trim()).includes('.' + n)) hits.push(r.style.cssText); } };
    walk(rules);
  }
  return hits;
}), STYLES.map((s) => s.cls));
log('样式表里实际命中的规则：', JSON.stringify(servedRuleText, null, 1));

// 3) 造元素：模态壳 → space-y-4 → 三份（inline / cls / ctrl）
await page.evaluate((styles) => {
  const body = document.body;
  const modal = document.createElement('div');
  modal.className = 'wb-modal-shell';
  modal.style.cssText = 'width:640px;margin:40px auto;';
  const content = document.createElement('div');
  content.className = 'space-y-4';
  modal.appendChild(content);
  for (const st of styles) {
    const group = document.createElement('section');
    group.dataset.name = st.name;
    for (const kind of ['inline', 'cls', 'ctrl']) {
      const el = document.createElement('div');
      el.className = st.utils + (kind === 'cls' ? ' ' + st.cls : '');
      if (kind === 'inline') el.setAttribute('style', st.inline);
      el.dataset.kind = kind;
      el.innerHTML = st.inner;
      group.appendChild(el);
    }
    content.appendChild(group);
  }
  body.appendChild(modal);
}, STYLES);

const result = await page.evaluate((styles) => {
  const out = { selfCheck: {}, items: [] };
  // 颜色归一：交给浏览器（color-mix 读回 oklab 四个数），按数值比，带自检与反例
  const probe = document.createElement('span');
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const normNum = (c) => {
    probe.style.backgroundColor = 'color-mix(in oklab, ' + c + ' 100%, transparent)';
    const t = getComputedStyle(probe).backgroundColor;
    const m = t.match(/oklab\(([-\d.e]+) ([-\d.e]+) ([-\d.e]+)(?: \/ ([\d.e]+))?\)/);
    if (!m) throw new Error('读回的不是 oklab：' + t + ' ← ' + c);
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const dist = (c1, c2) => {
    const A = normNum(c1), B = normNum(c2);
    const d = Math.max(...A.slice(0, 3).map((v, i) => Math.abs(v - B[i])));
    return { maxAbs: d, alphaDiff: Math.abs(A[3] - B[3]) };
  };
  const same = (c1, c2, tol) => { const d = dist(c1, c2); return d.maxAbs <= tol && d.alphaDiff <= tol; };
  const TOL = 1e-3;
  out.selfCheck = {
    tolerance: TOL,
    white_oklch_vs_lab: dist('oklch(1 0 0 / 0.55)', 'lab(100% 0 0 / 0.55)'),
    tinted_oklch_vs_lab: dist('oklch(0.55 0.03 258 / 0.1)', 'lab(47.6955% -1.49864 -10.9385 / 0.1)'),
    neg_hue_258_vs_250: dist('oklch(0.55 0.03 258 / 0.1)', 'oklch(0.55 0.03 250 / 0.1)'),
    neg_alpha_01_vs_012: dist('oklch(0.55 0.03 258 / 0.1)', 'oklch(0.55 0.03 258 / 0.12)'),
    neg_L_05_vs_0505: dist('oklch(0.5 0.04 258 / 0.1)', 'oklch(0.505 0.04 258 / 0.1)'),
    readback: { white: normNum('oklch(1 0 0 / 0.55)'), tinted: normNum('oklch(0.55 0.03 258 / 0.1)'), box: normNum('oklch(0.975 0.012 258 / 0.5)') },
  };
  // box-shadow 按层解析：每层「长度串」原样比，颜色按数值比
  const splitLayers = (shadow) => {
    if (shadow === 'none') return [];
    const layers = []; let depth = 0, cur = '';
    for (const ch of shadow) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { layers.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) layers.push(cur.trim());
    return layers;
  };
  const parseLayer = (layer) => {
    const colors = layer.match(/(?:oklch|lab|oklab|color|rgba?)\(.*?\)(?:\s*\/\s*[\d.e]+)?/g) || [];
    const color = colors[0];
    const lens = layer.replace(color, '').trim().replace(/\s+/g, ' ');
    return { lens, color };
  };
  const shadowInfo = (a, b) => {
    const la = splitLayers(a), lb = splitLayers(b);
    if (la.length !== lb.length) return { same: false, reason: '层数不同' };
    let worst = 0, worstAlpha = 0; const detail = [];
    for (let i = 0; i < la.length; i++) {
      const pa = parseLayer(la[i]), pb = parseLayer(lb[i]);
      if (pa.lens !== pb.lens) return { same: false, reason: `第 ${i + 1} 层长度不同：${pa.lens} vs ${pb.lens}` };
      const d = dist(pa.color, pb.color);
      worst = Math.max(worst, d.maxAbs); worstAlpha = Math.max(worstAlpha, d.alphaDiff);
      detail.push({ layer: pa.lens, inline: pa.color, cls: pb.color, ...d });
    }
    return { same: worst <= TOL && worstAlpha <= TOL, worst, worstAlpha, detail };
  };
  for (const st of styles) {
    const group = [...document.querySelectorAll('section')].find((s) => s.dataset.name === st.name);
    const [inlineEl, clsEl, ctrlEl] = ['inline', 'cls', 'ctrl'].map((k) => group.querySelector(`[data-kind="${k}"]`));
    const cs = (el) => getComputedStyle(el);
    const a = cs(inlineEl), b = cs(clsEl), c = cs(ctrlEl);
    const diffs = [];
    let count = 0;
    const shadow = shadowInfo(a.boxShadow, b.boxShadow);
    const bg = dist(a.backgroundColor, b.backgroundColor);
    for (let i = 0; i < a.length; i++) {
      const prop = a[i];
      count++;
      const va = a.getPropertyValue(prop), vb = b.getPropertyValue(prop);
      if (prop === 'background-color') { if (!(bg.maxAbs <= TOL && bg.alphaDiff <= TOL)) diffs.push({ prop, inline: va, cls: vb, ...bg }); continue; }
      if (prop === 'box-shadow') { if (!shadow.same) diffs.push({ prop, inline: va, cls: vb, ...shadow }); continue; }
      if (va !== vb) diffs.push({ prop, inline: va, cls: vb });
    }
    out.items.push({
      name: st.name,
      compared: count,
      diffs,
      raw: {
        inline: { bg: a.backgroundColor, shadow: a.boxShadow },
        cls: { bg: b.backgroundColor, shadow: b.boxShadow },
        ctrl: { bg: c.backgroundColor, shadow: c.boxShadow },
      },
      normalized: {
        bg: bg,
        shadow: shadow,
        sameBg: bg.maxAbs <= TOL && bg.alphaDiff <= TOL,
        sameShadow: shadow.same,
        ctrlDiffers: c.backgroundColor !== b.backgroundColor && c.boxShadow !== b.boxShadow,
      },
      rects: { inline: inlineEl.getBoundingClientRect().toJSON(), cls: clsEl.getBoundingClientRect().toJSON(), ctrl: ctrlEl.getBoundingClientRect().toJSON() },
    });
  }
  return out;
}, STYLES);
writeFileSync(`${OUT}/compare-result.json`, JSON.stringify(result, null, 2));
log(JSON.stringify({ selfCheck: result.selfCheck }, null, 1));
for (const it of result.items) {
  log(`\n【${it.name}】比较 ${it.compared} 项计算属性，不同 ${it.diffs.length} 项`);
  log('  内联(原):', it.raw.inline.bg, '||', it.raw.inline.shadow);
  log('  类(新)  :', it.raw.cls.bg, '||', it.raw.cls.shadow);
  log('  对照    :', it.raw.ctrl.bg, '||', it.raw.ctrl.shadow);
  log('  归一后  :', it.normalized.sameBg ? '底色相同' : '底色不同', JSON.stringify(it.normalized.bg), '；', it.normalized.sameShadow ? '阴影相同' : '阴影不同', JSON.stringify(it.normalized.shadow), '；对照可分辨:', it.normalized.ctrlDiffers);
  if (it.diffs.length) log('  差异:', JSON.stringify(it.diffs, null, 1));
  const r = it.rects;
  log('  尺寸 inline/cls/ctrl:', `${r.inline.width}x${r.inline.height}`, `${r.cls.width}x${r.cls.height}`, `${r.ctrl.width}x${r.ctrl.height}`);
}

// 4) 像素：旧内联与新类各截一张，逐字节比
const { writeFileSync: wf } = await import('node:fs');
for (const st of STYLES) {
  const group = page.locator('section', { hasText: '' }).filter({ has: page.locator(`[data-kind="cls"].${st.cls}`) });
  for (const kind of ['inline', 'cls']) {
    const file = `${OUT}/shot-${st.cls}-${kind}.png`;
    await group.locator(`[data-kind="${kind}"]`).screenshot({ path: file });
  }
}
// 两份截图并排各截整组，另存一张对照图
await page.screenshot({ path: `${OUT}/shot-overview.png`, fullPage: true });
log('\n控制台报错：', consoleErrors.length, consoleErrors.slice(0, 3));
await browser.close();
