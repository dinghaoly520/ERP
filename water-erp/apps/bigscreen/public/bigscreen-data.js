/* 大屏真实数据模块（:3010）
 * <script type="module"> 加载后浏览器自执行（底部 mount 守卫）；
 * 纯函数同时被 src/lib/bigscreen-data.test.ts 直接 import（node:test）。
 * 数据形状：GET /api/bigscreen/overview（bigscreen.service 同源）。金额一律元。 */

// ═══ 常量 ═══

/** PMI 采购流程九阶段 canon 顺序（标签键与 @water-erp/shared PMI_STAGE_LABEL 同源） */
export const PMI_STAGE_ORDER = [
  'PROCUREMENT_DEMAND',
  'INITIATION',
  'TENDER_DOCUMENT',
  'SUPPLIER_INVITATION',
  'PUBLIC_ANNOUNCEMENT',
  'EXPERT_SELECTION',
  'BID_EVALUATION',
  'AWARD_DECISION',
  'CONTRACT',
];

/** 方式分布横条色板（沿用原静态页六色） */
export const METHOD_COLORS = ['#38bdf8', '#22d3ee', '#34d399', '#facc15', '#fb923c', '#a78bfa'];
/** 部门/结果环形图色板（沿用原静态页五色） */
export const ZONE_COLORS = ['#38bdf8', '#fbbf24', '#a78bfa', '#34d399', '#f472b6'];

// ═══ 格式化（元 → 屏幕） ═══

/** 元 → 亿（两位小数字符串），如 197271840 → '1.97' */
export const formatYi = (v) => (Number(v || 0) / 1e8).toFixed(2);
/** 元 → 万（整数串），如 197271840 → '19727' */
export const formatWan = (v) => String(Math.round(Number(v || 0) / 1e4));
/** 元 → 自适应单位文字：≥1亿 'X.XX亿'；≥1万 'X万'（非整万一位小数）；否则 'X元' */
export function moneyText(v) {
  const n = Number(v || 0);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (n >= 1e4) return (n % 1e4 === 0 ? (n / 1e4).toFixed(0) : (n / 1e4).toFixed(1)) + '万';
  return Math.round(n) + '元';
}

// ═══ 数值轴 ═══

/** 向上取整到 1/2/2.5/5×10ⁿ 的「整」刻度上限 */
export function niceAxisMax(maxV) {
  if (!(maxV > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(maxV)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= maxV) return m * p;
  return 10 * p;
}

// ═══ 平滑曲线（Catmull-Rom → 三次贝塞尔；与原静态页 cr() 同算法） ═══

export function catmullRomPath(pts, tension = 0.4) {
  const n = pts.length;
  if (n < 2) return '';
  const cp = (i) => pts[Math.max(0, Math.min(n - 1, i))];
  let d = 'M' + pts[0][0] + ',' + pts[0][1];
  for (let i = 0; i < n - 1; i++) {
    const p0 = cp(i - 1), p1 = cp(i), p2 = cp(i + 1), p3 = cp(i + 2);
    d += ' C'
      + ' ' + (p1[0] + ((p2[0] - p0[0]) * tension) / 2).toFixed(1) + ' ' + (p1[1] + ((p2[1] - p0[1]) * tension) / 2).toFixed(1)
      + ' ' + (p2[0] - ((p3[0] - p1[0]) * tension) / 2).toFixed(1) + ' ' + (p2[1] - ((p3[1] - p1[1]) * tension) / 2).toFixed(1)
      + ' ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
  }
  return d;
}

// ═══ 趋势图几何（svg viewBox 414×148；绘图区 x 34..403、y 12..124，画高 112） ═══

export function trendGeometry(monthly) {
  const arr = monthly || [];
  const X0 = 34, X1 = 403, Y0 = 124, PLOT_H = 112;
  const n = arr.length;
  if (!n) return null;
  const xs = n === 1 ? [(X0 + X1) / 2] : Array.from({ length: n }, (_, i) => X0 + (i * (X1 - X0)) / (n - 1));
  const maxV = Math.max(...arr.map((m) => Math.max(Number(m.budget) || 0, Number(m.award) || 0)), 0);
  const nice = niceAxisMax(maxV);
  const yOf = (v) => Y0 - ((Number(v) || 0) / nice) * PLOT_H;
  // 单月数据补一个重合点：平滑曲线/面积闭包需要 ≥2 点，否则 pathB 为空、面积画不出来
  const pad = (p) => (p.length === 1 ? [p[0], p[0]] : p);
  const ptsB = pad(xs.map((x, i) => [x, yOf(arr[i].budget)]));
  const ptsG = pad(xs.map((x, i) => [x, yOf(arr[i].award)]));
  return {
    n, xs, nice, yOf,
    ptsB, ptsG,
    pathB: catmullRomPath(ptsB),
    pathG: catmullRomPath(ptsG),
    labels: arr.map((m) => String(m.month || '').slice(2)), // '2026-02' → '26-02'
  };
}

// ═══ 环形图分段（r=38；与原 zone-ring 的 dasharray/offset 同构） ═══

export function donutSegments(items) {
  const C = 2 * Math.PI * 38;
  const total = (items || []).reduce((s, i) => s + (i.count || 0), 0) || 1;
  let acc = 0;
  return (items || []).map((it) => {
    const frac = (it.count || 0) / total;
    const seg = {
      dash: (frac * C).toFixed(1),
      rest: (C - frac * C).toFixed(1),
      offset: (-acc * C).toFixed(1),
      pct: Math.round(frac * 1000) / 10,
    };
    acc += frac;
    return seg;
  });
}

// ═══ 分组截断：Top N + 其他 ═══

export function groupTopNPlusOther(items, topN) {
  const sorted = [...(items || [])].sort((a, b) => (b.count || 0) - (a.count || 0));
  if (sorted.length <= topN + 1) return sorted;
  const top = sorted.slice(0, topN);
  const rest = sorted.slice(topN);
  const other = { name: '其他', count: rest.reduce((s, i) => s + (i.count || 0), 0) };
  for (const k of ['budget', 'award']) other[k] = rest.reduce((s, i) => s + (i[k] || 0), 0);
  return [...top, other];
}

// ═══ 阶段进度桥（九阶段加权位置） ═══

export function stageBridgePct(stageItems) {
  const arr = stageItems || [];
  const total = arr.reduce((s, i) => s + (i.count || 0), 0);
  if (!total) return 0;
  const wsum = arr.reduce((s, i) => {
    const idx = PMI_STAGE_ORDER.indexOf(i.key);
    return s + (idx >= 0 ? (idx + 1) * (i.count || 0) : 0);
  }, 0);
  return Math.round((wsum / (total * 9)) * 1000) / 10;
}

// ═══ 环比（末月成交对上一月） ═══

export function momTrend(monthly) {
  const arr = monthly || [];
  if (arr.length < 2) return null;
  const cur = Number(arr[arr.length - 1].award) || 0;
  const prev = Number(arr[arr.length - 2].award) || 0;
  if (!(prev > 0)) return null;
  const pct = Math.round(((cur - prev) / prev) * 1000) / 10;
  return { dir: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat', pct: Math.abs(pct) };
}

// ═══ HTML 组装辅助 ═══

const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** YYYY-MM-DD → 'MM/DD'（如 2026-11-13 → '11/13'）；空值/短串返回空串，不产残串 */
export const mmdd = (d) => {
  const s = String(d ?? '');
  return s.length >= 10 ? `${s.slice(5, 7)}/${s.slice(8, 10)}` : '';
};

// ═══ 顶部 KPI 八卡（顺序与 page.html .kpi-row 一致） ═══

export function kpiCards(o) {
  const k = o.kpi;
  return [
    { value: k.rounds.budgetTotal / 1e8, decimals: 2, main: formatYi(k.rounds.budgetTotal), sub: `共 ${k.rounds.total} 轮次` },
    { value: k.rounds.awardTotal / 1e8, decimals: 2, main: formatYi(k.rounds.awardTotal), sub: `已成交 ${k.rounds.awarded} 轮次` },
    { value: k.savings.ratePct, decimals: 1, main: String(k.savings.ratePct), sub: `节约 ¥${formatYi(k.savings.amount)}亿` },
    { value: k.supplier.total, decimals: 0, main: String(k.supplier.total), sub: `已入库 ${k.supplier.approved} 家` },
    { value: k.expert.total, decimals: 0, main: String(k.expert.total), sub: `可用率 ${k.expert.availableRate}%` },
    { value: k.pmi.archived, decimals: 0, main: String(k.pmi.archived), sub: `另有已终止 ${k.pmi.terminated} 个` },
    { value: k.pmi.active, decimals: 0, main: String(k.pmi.active), sub: `开评标进行中 ${k.bids.inProgress} 个` },
    { value: k.announcements.total, decimals: 0, main: String(k.announcements.total), sub: `已发布 ${k.announcements.published} 条` },
  ];
}

// ═══ AI 终端五行（全 0/算不出的行整行省略） ═══

export function aiTerminalLines(o) {
  const k = o.kpi;
  const num = (cls, v) => `<span class="ai-num ${cls}">${escHtml(v)}</span>`;
  const lines = [];

  // 实时：系统+台账汇总
  lines.push({
    tag: '实时',
    cls: 'tag-live',
    html:
      `系统运行正常 · 台账 ${num('info', k.rounds.total)} 轮次（已成交 ${num('up', k.rounds.awarded)} · 待处理 ${num('warn', k.rounds.pending)}）`
      + ` · 成交总额 ${num('up', '¥' + formatYi(k.rounds.awardTotal) + '亿')} · 节资率 ${num('up', k.savings.ratePct + '%')}`
      + ` · 供应商 ${num('info', k.supplier.total)} 家（已入库 ${num('up', k.supplier.approved)}）`
      + ` · 专家 ${num('info', k.expert.total)} 人（可用率 ${num('up', k.expert.availableRate + '%')}）`,
  });

  // 异常：真实待办（全 0 → 不显示）
  const abnormal = [];
  if (k.rounds.pending > 0) abnormal.push(`待处理轮次 ${num('down', k.rounds.pending)} 项`);
  if (k.supplier.pending > 0) abnormal.push(`待审供应商 ${num('warn', k.supplier.pending)} 家`);
  if (k.bids.aborted > 0) abnormal.push(`流标投标项目 ${num('down', k.bids.aborted)} 个`);
  if (abnormal.length) {
    lines.push({ tag: '异常', cls: 'tag-alert', html: abnormal.join(' · ') });
  }

  // 趋势：真实环比（不足两月或持平 → 不显示）
  const mom = momTrend(o.monthly);
  if (mom && mom.dir !== 'flat') {
    lines.push({
      tag: '趋势',
      cls: 'tag-trend',
      html:
        `本月成交额环比 ${num(mom.dir === 'up' ? 'up' : 'down', (mom.dir === 'up' ? '↑' : '↓') + mom.pct + '%')}`
        + ` · 近 12 个月成交总额 ${num('up', '¥' + formatYi(k.rounds.awardTotal) + '亿')}`
        + ` · 节资率 ${num('up', k.savings.ratePct + '%')}（节约 ${num('up', '¥' + formatYi(k.savings.amount) + '亿')}）`,
    });
  }

  // 建议：真实待办规则化（无待办 → 不显示）
  const advice = [];
  if (k.rounds.pending > 0) advice.push(`催办 ${num('down', k.rounds.pending)} 项待处理轮次`);
  if (k.supplier.pending > 0) advice.push(`审核 ${num('info', k.supplier.pending)} 家待审供应商`);
  if (advice.length) {
    lines.push({ tag: '建议', cls: 'tag-action', html: advice.join(' · ') });
  }

  // 数据：开评标状态 + 最新公告
  const latestAnn = (o.announcements || [])[0];
  lines.push({
    tag: '数据',
    cls: 'tag-info',
    html:
      `投标项目 ${num('info', k.bids.total)} 个（进行中 ${num('up', k.bids.inProgress)} · 已流标 ${num('down', k.bids.aborted)}）`
      + ` · 在办采购项目 ${num('info', k.pmi.active)} 个`
      + (latestAnn ? ` · 最新公告 ${num('info', mmdd(latestAnn.publishDate))}` : ''),
  });

  return lines;
}

// ═══ 跑马灯素材（最近成交 4 + 进行中投标项目 2 + 最新公告 4） ═══

export function tickerItems(o) {
  const items = [];
  for (const a of (o.awardedRecent || []).slice(0, 4)) {
    items.push({
      dot: 'success',
      html: `<b>成交</b> ${escHtml(a.supplierName)}${mmdd(a.date) ? ` · ${mmdd(a.date)}` : ''} · ${escHtml(moneyText(a.amount))}`,
    });
  }
  for (const b of (o.bids || []).slice(0, 2)) {
    const open = mmdd(b.openDate) ? ` · ${mmdd(b.openDate)} 开标` : '';
    items.push({ dot: 'live', html: `<b>${escHtml(b.name)}</b> · ${escHtml(b.stageLabel)}${escHtml(open)}` });
  }
  for (const a of (o.announcements || []).slice(0, 4)) {
    items.push({
      dot: 'info',
      html: `<b>${escHtml(a.typeLabel)}</b> · ${escHtml(a.title)}${mmdd(a.publishDate) ? ` · ${mmdd(a.publishDate)}` : ''}`,
    });
  }
  return items;
}

// ═══ 响应形状闸（稳健：字段缺失按「数据未连接」降级，不渲染 NaN/undefined） ═══

export function isValidOverviewPayload(o) {
  return Boolean(
    o && o.kpi && o.kpi.rounds && o.kpi.savings && o.kpi.pmi && o.kpi.announcements &&
    o.kpi.bids && o.kpi.supplier && o.kpi.expert && o.stages &&
    Array.isArray(o.monthly) && Array.isArray(o.methods) && Array.isArray(o.departments) &&
    Array.isArray(o.resultStatus) && Array.isArray(o.bids) &&
    Array.isArray(o.announcements) && Array.isArray(o.awardedRecent),
  );
}
// ═══════════════════ 浏览器端装配（node:test 导入时无 document → 不执行） ═══════════════════

const $ = (id) => document.getElementById(id);
const countUpText = (el, to, dur, decimals = 0) => {
  const start = performance.now();
  const fmt = (v) => (decimals > 0 ? v.toFixed(decimals) : Math.round(v).toLocaleString('zh-CN'));
  const step = (ts) => {
    const p = Math.min((ts - start) / dur, 1);
    const e = 1 - Math.pow(1 - p, 3);
    el.textContent = fmt(to * e);
    if (p < 1) requestAnimationFrame(step);
    else el.textContent = fmt(to);
  };
  requestAnimationFrame(step);
};

// ── KPI 八卡 ──
function renderKpi(o, first) {
  const cards = [...document.querySelectorAll('.kpi-row .kpi')];
  const defs = kpiCards(o);
  cards.forEach((card, i) => {
    const d = defs[i];
    if (!d) return;
    const val = card.querySelector('.val span');
    if (val) {
      if (first) countUpText(val, d.value, 1800, d.decimals);
      else val.textContent = d.main;
    }
    const sub = card.querySelector('.up');
    if (sub) sub.textContent = d.sub;
  });
}

// ── 趋势图 ──
let trendTip = null;
function renderTrend(o) {
  const svg = $('trendSvg');
  const dyn = $('trendDyn');
  if (!svg || !dyn) return;
  const geom = trendGeometry(o.monthly || []);
  if (!geom) {
    dyn.innerHTML = '<text x="207" y="70" fill="#5a7d96" font-size="12" text-anchor="middle">暂无数据</text>';
    return;
  }
  const { xs, nice, n, yOf } = geom;

  // 底色条（隔列）
  const slot = n > 1 ? xs[1] - xs[0] : 34;
  const bw = Math.min(34, slot);
  let bands = '';
  for (let i = 0; i < n; i += 2) {
    bands += `<rect x="${(xs[i] - bw / 2).toFixed(1)}" y="12" width="${bw.toFixed(1)}" height="112" fill="rgba(56,189,248,.025)"/>`;
  }

  // 横线 + Y 轴标签（5 条均分；0 刻度不写「万」）
  const stepV = nice / 4;
  const fmtAxis = (v) => (v <= 0 ? '0' : String(Math.round(v / 1e4)) + '万');
  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const yy = 12 + i * 28;
    grid += `<line class="hline" x1="28" x2="412" y1="${yy}" y2="${yy}"/>`;
    grid += `<text class="label" x="2" y="${yy + 4}">${escHtml(fmtAxis(nice - i * stepV))}</text>`;
  }

  // X 轴月份标签
  const xLabels = geom.labels
    .map((t, i) => `<text x="${xs[i].toFixed(1)}" y="140">${escHtml(t)}</text>`)
    .join('');

  // 差额柱（预算−成交，真实值；柱内百分比=当月差额占当月预算）
  let diffs = '';
  for (let i = 0; i < n; i++) {
    const yb = geom.ptsB[i][1];
    const yg = geom.ptsG[i][1];
    const h = Math.max(yg - yb, 0);
    if (h <= 1) continue;
    const b = Number(o.monthly[i].budget) || 0;
    const a = Number(o.monthly[i].award) || 0;
    const pct = b > 0 ? Math.round(((b - a) / b) * 100) : 0;
    diffs += `<rect x="${(xs[i] - 6).toFixed(1)}" y="${yb.toFixed(1)}" width="12" height="${h.toFixed(1)}" rx="2" fill="url(#diffGrad)" opacity="0.6">`
      + `<animate attributeName="opacity" values="0.4;0.7;0.4" dur="3s" repeatCount="indefinite" begin="${(i * 0.25).toFixed(2)}s"/></rect>`
      + `<text x="${xs[i].toFixed(1)}" y="${((yb + yg) / 2 + 3).toFixed(1)}" fill="#fbbf24" font-size="8" font-weight="700" text-anchor="middle">${pct}%</text>`;
  }

  // 垂直参考虚线（预算节点 → 底）
  const drops = xs
    .map((x, i) => `<line x1="${x.toFixed(1)}" y1="${geom.ptsB[i][1].toFixed(1)}" x2="${x.toFixed(1)}" y2="124"/>`)
    .join('');

  // 粒子流（预算 5 粒 + 成交 4 粒，沿平滑曲线）
  let particles = '';
  for (let i = 0; i < 5; i++) {
    const r = i < 2 ? 3.5 : i < 4 ? 2.5 : 2;
    const fill = i < 2 ? '#fff' : i < 4 ? '#7dd3fc' : '#bae6fd';
    particles += `<circle cx="0" cy="0" r="${r}" fill="${fill}"><animateMotion dur="${(4 + i * 1.2).toFixed(1)}s" repeatCount="indefinite" begin="${(i * 1.5).toFixed(1)}s" path="${geom.pathB}"/><animate attributeName="opacity" values="0;0.9;0" dur="2.5s" repeatCount="indefinite"/></circle>`;
  }
  for (let i = 0; i < 4; i++) {
    const r = i < 2 ? 2.5 : 2;
    const fill = i < 2 ? '#34d399' : '#a7f3d0';
    particles += `<circle cx="0" cy="0" r="${r}" fill="${fill}"><animateMotion dur="${(5 + i * 1.5).toFixed(1)}s" repeatCount="indefinite" begin="${(2 + i * 2)}s" path="${geom.pathG}"/><animate attributeName="opacity" values="0;0.85;0" dur="3s" repeatCount="indefinite"/></circle>`;
  }

  // 节点（预算蓝/成交绿两组，呼吸动效沿原节奏）
  const mkNodes = (pts, color, glow) =>
    pts
      .map(
        (p, i) =>
          `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="5" fill="${color}" filter="url(#${glow})" opacity="0.8">`
          + `<animate attributeName="r" values="5;7;5" dur="3s" repeatCount="indefinite" begin="${(i * 0.25).toFixed(2)}s"/>`
          + `<animate attributeName="opacity" values="0.6;1;0.6" dur="3s" repeatCount="indefinite" begin="${(i * 0.25).toFixed(2)}s"/></circle>`
          + `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2" fill="#fff"/>`,
      )
      .join('');

  const areaB = `${geom.pathB} L${xs[n - 1].toFixed(1)},124 L${xs[0].toFixed(1)},124Z`;
  const areaG = `${geom.pathG} L${xs[n - 1].toFixed(1)},124 L${xs[0].toFixed(1)},124Z`;

  dyn.innerHTML = `
    ${bands}
    ${grid}
    <path fill="url(#areaB)" d="${areaB}"/>
    <path fill="url(#areaG)" d="${areaG}"/>
    <path fill="none" stroke="url(#lineB)" stroke-width="2" d="${geom.pathB}"/>
    <path fill="none" stroke="url(#lineG)" stroke-width="2" d="${geom.pathG}"/>
    <g>${diffs}</g>
    <g stroke="rgba(160,200,230,.12)" stroke-width="0.5" stroke-dasharray="2 4">${drops}</g>
    <g>${particles}</g>
    <path fill="url(#shimmerGrad)" opacity="0.35" d="${areaB}"><animateTransform attributeName="transform" type="translate" values="-420,0;420,0" dur="6s" repeatCount="indefinite"/></path>
    <g class="trend-node-group">${mkNodes(geom.ptsB, '#38bdf8', 'nodeGlowB')}</g>
    <g class="trend-node-group">${mkNodes(geom.ptsG, '#34d399', 'nodeGlowG')}</g>
    <g fill="#8aabc0" font-size="9" text-anchor="middle">${xLabels}</g>
    <line id="trendCursor" x1="0" y1="12" x2="0" y2="110" stroke="rgba(255,255,255,.2)" stroke-dasharray="4 6" stroke-width="1" style="display:none"/>
  `;

  // 悬浮提示 + 游标（60 秒刷新会重画：先清上一轮的悬浮列）
  if (!trendTip) {
    trendTip = document.createElement('div');
    trendTip.style.cssText =
      'position:absolute;background:rgba(4,28,64,.92);border:1px solid rgba(56,189,248,.35);border-radius:5px;padding:8px 12px;font-size:10px;color:#c8e0f0;pointer-events:none;z-index:20;display:none;white-space:nowrap;line-height:1.6';
    svg.parentElement.appendChild(trendTip);
  }
  svg.querySelectorAll('rect[data-month-hover]').forEach((r) => r.remove());
  const cursor = svg.querySelector('#trendCursor');
  for (let i = 0; i < n; i++) {
    const hb = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    hb.setAttribute('data-month-hover', '1');
    hb.setAttribute('x', (xs[i] - 16).toFixed(1));
    hb.setAttribute('y', '10');
    hb.setAttribute('width', '32');
    hb.setAttribute('height', '110');
    hb.setAttribute('fill', 'transparent');
    hb.setAttribute('cursor', 'crosshair');
    const m = o.monthly[i];
    const b = Number(m.budget) || 0;
    const a = Number(m.award) || 0;
    hb.addEventListener('mouseenter', () => {
      trendTip.innerHTML =
        `<b style="color:#38bdf8">预算</b> ${formatWan(b)}万<br><b style="color:#34d399">成交</b> ${formatWan(a)}万<br><b style="color:#fbbf24">差额</b> ${formatWan(b - a)}万`;
      trendTip.style.display = 'block';
      cursor.setAttribute('x1', String(xs[i]));
      cursor.setAttribute('x2', String(xs[i]));
      cursor.style.display = '';
    });
    hb.addEventListener('mouseleave', () => {
      trendTip.style.display = 'none';
      cursor.style.display = 'none';
    });
    hb.addEventListener('mousemove', (e) => {
      const r = svg.getBoundingClientRect();
      trendTip.style.left = e.clientX - r.left + 16 + 'px';
      trendTip.style.top = e.clientY - r.top - 42 + 'px';
    });
    svg.appendChild(hb);
  }
}

// ── 方式分布（横条 + 底部金额框随轮播） ──
let methodTimer = null;
function renderMethods(o) {
  const items = groupTopNPlusOther(o.methods || [], 5);
  const total = items.reduce((s, i) => s + i.count, 0) || 1;
  const host = $('procBarsHost');
  if (host) {
    host.innerHTML = items
      .map((it, i) => {
        const c = METHOD_COLORS[i % METHOD_COLORS.length];
        const pct = Math.round((it.count / total) * 100);
        return `<div class="proc-bar"><span style="color:${c}">${escHtml(it.name)}</span><div class="proc-bar-fill" style="background:${c};--pct:${pct}"><em>${it.count} 轮次</em></div><b>${pct}%</b></div>`;
      })
      .join('');
  }
  const foot = $('procFoot');
  if (foot) foot.textContent = `总计 ${o.kpi.rounds.total} 轮次 · 覆盖 ${(o.methods || []).length} 种采购方式`;

  // 轮播高亮：底部金额框展示当前方式的预算/成交（真实值）
  const bars = [...document.querySelectorAll('#donutPanel .proc-bar-fill')];
  const budgetVal = $('procBudgetVal');
  const contractVal = $('procContractVal');
  const glow = $('procBudgetGlow');
  clearInterval(methodTimer);
  if (!bars.length || !budgetVal) return;
  let idx = 0;
  const step = () => {
    bars.forEach((b) => {
      b.style.opacity = '0.72';
      b.style.filter = 'brightness(1)';
    });
    const bar = bars[idx % bars.length];
    const it = items[idx % items.length];
    const c = METHOD_COLORS[idx % items.length % METHOD_COLORS.length];
    if (bar) {
      bar.style.opacity = '1';
      bar.style.filter = 'brightness(1.25) drop-shadow(0 0 6px currentColor)';
    }
    budgetVal.textContent = '¥' + moneyText(it.budget || 0);
    contractVal.textContent = '¥' + moneyText(it.award || 0);
    budgetVal.style.color = c;
    contractVal.style.color = c;
    if (glow) glow.style.boxShadow = `inset 0 0 20px ${c}22, 0 0 12px ${c}14`;
    budgetVal.classList.add('bump');
    contractVal.classList.add('bump');
    setTimeout(() => {
      budgetVal.classList.remove('bump');
      contractVal.classList.remove('bump');
    }, 200);
    idx = (idx + 1) % items.length;
  };
  step();
  methodTimer = setInterval(step, 1800);
}

// ── 环形面板（部门分布 / 结果状态分布） ──
const donutPanels = [];
let donutLoopOn = false;
function collectDonutSync() {
  donutPanels.length = 0;
  for (const sel of ['#notice', '#archive']) {
    const p = document.querySelector(sel);
    if (!p) continue;
    const rings = p.querySelectorAll('.zone-ring');
    if (rings.length) donutPanels.push({ rings, n: rings.length, last: -1 });
  }
}
function startDonutSyncLoop() {
  if (donutLoopOn) return;
  donutLoopOn = true;
  requestAnimationFrame(function sync(ts) {
    const a = ((ts % 6000) / 6000) * 360;
    donutPanels.forEach((d) => {
      const segAngle = 360 / d.n;
      const seg = Math.floor(((a + segAngle / 2) % 360) / segAngle);
      if (seg !== d.last) {
        d.rings.forEach((r) => r.classList.remove('seg-hi'));
        if (d.rings[seg]) d.rings[seg].classList.add('seg-hi');
        d.last = seg;
      }
    });
    requestAnimationFrame(sync);
  });
}
function renderZone(sectionId, title, items, centerValue, first) {
  const section = document.getElementById(sectionId);
  if (!section) return;
  const titleEl = section.querySelector('.panel-title');
  if (titleEl && titleEl.childNodes[0]) titleEl.childNodes[0].nodeValue = title;
  const svg = section.querySelector('.zone-donut svg');
  const ctr = section.querySelector('.zone-ctr b');
  const list = section.querySelector('.zone-list');

  if (!items.length) {
    const C = 2 * Math.PI * 38;
    if (svg) {
      svg.innerHTML = `<circle class="zone-ring" cx="55" cy="55" r="38" fill="none" stroke="#1e3a5f" stroke-width="14" stroke-dasharray="${C.toFixed(1)} 0" stroke-dashoffset="0"/>`;
    }
    if (ctr) ctr.textContent = '0';
    if (list) list.innerHTML = '<div class="zone-lg"><span>暂无数据</span></div>';
    collectDonutSync();
    return;
  }

  const segs = donutSegments(items);
  if (svg) {
    svg.innerHTML = items
      .map((it, i) => {
        const c = ZONE_COLORS[i % ZONE_COLORS.length];
        return `<circle class="zone-ring" cx="55" cy="55" r="38" fill="none" stroke="${c}" stroke-width="14" stroke-dasharray="${segs[i].dash} ${segs[i].rest}" stroke-dashoffset="${segs[i].offset}"/>`;
      })
      .join('');
  }
  if (ctr) {
    if (first) countUpText(ctr, centerValue, 800);
    else ctr.textContent = String(centerValue);
  }
  if (list) {
    list.innerHTML = items
      .map((it, i) => {
        const c = ZONE_COLORS[i % ZONE_COLORS.length];
        return `<div class="zone-lg"><i style="background:${c};box-shadow:0 0 4px ${c}"></i><span>${escHtml(it.name)}</span><b style="color:${c}">${it.count}</b></div>`;
      })
      .join('');
    // 悬停高亮同步（事件委托——legend 行由本函数渲染）
    list.onmouseover = (e) => {
      const lg = e.target.closest('.zone-lg');
      if (!lg) return;
      const i = [...list.children].indexOf(lg);
      const ring = section.querySelectorAll('.zone-ring')[i];
      if (ring) {
        ring.style.opacity = '1';
        ring.style.filter = 'brightness(1.3) drop-shadow(0 0 6px rgba(150,220,255,.30))';
      }
    };
    list.onmouseout = (e) => {
      const lg = e.target.closest('.zone-lg');
      if (!lg) return;
      const i = [...list.children].indexOf(lg);
      const ring = section.querySelectorAll('.zone-ring')[i];
      if (ring) {
        ring.style.opacity = '0.72';
        ring.style.filter = 'brightness(0.9)';
      }
    };
  }
  collectDonutSync();
  startDonutSyncLoop();
}

// ── 项目阶段分布（九格 + 进度桥） ──
function renderStage(o) {
  const sec = document.getElementById('stage');
  if (!sec) return;
  const counts = new Map((o.stages.items || []).map((i) => [i.key, i.count]));
  const cards = [...sec.querySelectorAll('.s-card')];
  const total = o.stages.total || 0;
  PMI_STAGE_ORDER.forEach((key, idx) => {
    const cnt = counts.get(key) ?? 0;
    const card = cards[idx];
    if (!card) return;
    const pct = total > 0 ? Math.round((cnt / total) * 100) : 0;
    const numEl = card.querySelector('.sc-num');
    if (numEl) numEl.innerHTML = `${cnt}<span>个</span>`;
    const bar = card.querySelector('.sc-bar i');
    if (bar) bar.style.setProperty('--w', pct + '%');
    const pctEl = card.querySelector('.sc-pct');
    if (pctEl) pctEl.textContent = pct + '%';
  });
  const unit = sec.querySelector('.panel-title .unit');
  if (unit) unit.textContent = `（${total} 个项目 · 采购流程 9 阶段）`;
  const pct = stageBridgePct(o.stages.items || []);
  const fill = $('stageBridgeFill');
  const dot = $('stageBridgeDot');
  if (fill) fill.style.setProperty('--p', pct + '%');
  if (dot) dot.style.left = pct + '%';
}

// ── 开评标动态（原合同履约位） ──
let bidCycleTimer = null;
let bidPulseTimer = null;
function renderBidActivity(o) {
  const k = o.kpi.bids;
  const titleEl = $('coTitle');
  if (titleEl) titleEl.textContent = `（${k.total} 个投标项目）`;
  const total = k.total || 1;
  const defs = [
    { key: 'total', cls: 'co-col-info', n: k.total, span: '投标项目', color: '#38bdf8' },
    { key: 'progress', cls: 'co-col-ok', n: k.inProgress, span: '进行中', color: '#34d399' },
    { key: 'aborted', cls: 'co-col-danger', n: k.aborted, span: '已流标', color: '#f87171' },
  ];
  const cols = $('coCols');
  if (cols) {
    cols.innerHTML = defs
      .map((d) => `<div class="co-col ${d.cls}" data-key="${d.key}"><b>${d.n} 个</b><span>${d.span}</span></div>`)
      .join('');
  }
  const bar = $('coBar');
  if (bar) {
    bar.innerHTML = defs
      .map((d) => {
        const pct = Math.round((d.n / total) * 100);
        return `<i style="--w:${pct}%;width:${pct}%;background:${d.color}" data-key="${d.key}"></i>`;
      })
      .join('');
  }

  // 列/条点击高亮 + 悬停联动（data-key 对齐）
  const hiCol = (key) => {
    document.querySelectorAll('#coCols .co-col').forEach((c) => c.classList.remove('co-hi'));
    document.querySelectorAll('#coBar i').forEach((s) => {
      s.style.filter = '';
      s.style.boxShadow = '';
    });
    if (!key) return;
    const col = document.querySelector(`#coCols .co-col[data-key="${key}"]`);
    const seg = document.querySelector(`#coBar i[data-key="${key}"]`);
    if (col) col.classList.add('co-hi');
    if (seg) {
      seg.style.filter = 'brightness(1.6)';
      seg.style.boxShadow = '0 0 12px currentColor';
    }
  };
  document.querySelectorAll('#coCols .co-col').forEach((col) => {
    col.addEventListener('click', () => hiCol(col.classList.contains('co-hi') ? null : col.getAttribute('data-key')));
    col.addEventListener('mouseenter', () => {
      const seg = document.querySelector(`#coBar i[data-key="${col.getAttribute('data-key')}"]`);
      if (seg && !col.classList.contains('co-hi')) {
        seg.style.filter = 'brightness(1.5)';
        seg.style.boxShadow = '0 0 8px currentColor';
      }
    });
    col.addEventListener('mouseleave', () => {
      const seg = document.querySelector(`#coBar i[data-key="${col.getAttribute('data-key')}"]`);
      if (seg && !col.classList.contains('co-hi')) {
        seg.style.filter = '';
        seg.style.boxShadow = '';
      }
    });
  });
  document.querySelectorAll('#coBar i').forEach((seg) => {
    seg.addEventListener('click', () => {
      const key = seg.getAttribute('data-key');
      const on = document.querySelector(`#coCols .co-col.co-hi[data-key="${key}"]`);
      hiCol(on ? null : key);
    });
    seg.addEventListener('mouseenter', () => {
      const col = document.querySelector(`#coCols .co-col[data-key="${seg.getAttribute('data-key')}"]`);
      if (col && !col.classList.contains('co-hi')) {
        col.style.transform = 'translateY(-3px)';
        col.style.borderColor = 'rgba(80,230,255,.45)';
      }
    });
    seg.addEventListener('mouseleave', () => {
      const col = document.querySelector(`#coCols .co-col[data-key="${seg.getAttribute('data-key')}"]`);
      if (col && !col.classList.contains('co-hi')) {
        col.style.transform = '';
        col.style.borderColor = '';
      }
    });
  });

  // 流标列周期脉冲（沿用原 danger pulse）
  clearInterval(bidPulseTimer);
  const dangerCol = document.querySelector('#coCols .co-col-danger');
  if (dangerCol) {
    bidPulseTimer = setInterval(() => {
      dangerCol.classList.add('pulse');
      setTimeout(() => dangerCol.classList.remove('pulse'), 2200);
    }, 8000);
  }

  // 循环行：真实投标项目（5 秒轮播，点击进下一行）
  clearInterval(bidCycleTimer);
  const detail = $('coDetail');
  if (!detail) return;
  const rows = (o.bids || []).map(
    (b) => `<b>${escHtml(b.name)}</b> · ${escHtml(b.stageLabel)}${mmdd(b.openDate) ? ` · ${mmdd(b.openDate)} 开标` : ''}`,
  );
  let i = 0;
  const renderRow = () => {
    detail.innerHTML = rows.length ? rows[i % rows.length] : '暂无进行中的投标项目';
    i++;
  };
  renderRow();
  detail.style.cursor = 'pointer';
  detail.title = '点击查看下一项';
  detail.onclick = renderRow;
  bidCycleTimer = setInterval(renderRow, 5000);
}

// ── AI 终端 + 跑马灯 ──
function renderAiTerminal(o) {
  const term = $('aiTerminal');
  if (!term) return;
  term.innerHTML = aiTerminalLines(o)
    .map((l) => `<div class="ai-term-line"><span class="ai-tag ${l.cls}">${escHtml(l.tag)}</span>${l.html}</div>`)
    .join('');
}
function renderTicker(o) {
  const track = $('aiTickerTrack');
  if (!track) return;
  const items = tickerItems(o);
  const one = items
    .map((it) => `<span class="ai-ticker-item"><span class="ai-ticker-dot ${it.dot}"></span>${it.html}</span>`)
    .join('<span class="ai-ticker-sep"></span>');
  if (!one) {
    track.innerHTML = '';
    return;
  }
  // 首尾重复闭环（track 平移动画按 -50% 无缝循环）
  track.innerHTML = one + '<span class="ai-ticker-sep"></span>' + one + '<span class="ai-ticker-sep"></span>';
}

// ── 徽章 + 总渲染 + 加载 ──
function setBadge(ok) {
  const badge = document.querySelector('.t-badge');
  const label = document.querySelector('.t-sync');
  if (!badge || !label) return;
  badge.classList.toggle('offline', !ok);
  label.textContent = ok ? '数据同步' : '连接中断';
}
function renderOverview(o, first) {
  renderKpi(o, first);
  renderTrend(o);
  renderMethods(o);
  renderZone('notice', '采购部门分布', groupTopNPlusOther(o.departments || [], 4), o.kpi.rounds.total, first);
  renderZone(
    'archive',
    '采购结果分布',
    (o.resultStatus || []).map((r) => ({ name: r.label, count: r.count })),
    o.kpi.rounds.total,
    first,
  );
  renderStage(o);
  renderBidActivity(o);
  renderAiTerminal(o);
  renderTicker(o);
}
let overviewInflight = false;
async function loadOverview(first) {
  // 在途去重：60 秒自刷撞上慢响应会叠加渲染竞态（后到先至互相覆盖）
  if (overviewInflight) return;
  overviewInflight = true;
  try {
    const res = await fetch('/api/bigscreen/overview');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const o = await res.json();
    if (!isValidOverviewPayload(o)) throw new Error('大屏数据不完整');
    renderOverview(o, first);
    setBadge(true);
  } catch (e) {
    setBadge(false);
  } finally {
    overviewInflight = false;
  }
}
if (typeof document !== 'undefined') {
  // 入口：首渲染带计数动画；其后每 60 秒静默刷新（不重播入场）
  loadOverview(true);
  setInterval(() => loadOverview(false), 60000);
}
