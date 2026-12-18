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
  const ptsB = xs.map((x, i) => [x, yOf(arr[i].budget)]);
  const ptsG = xs.map((x, i) => [x, yOf(arr[i].award)]);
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
      + (latestAnn ? ` · 最新公告 ${num('info', String(latestAnn.publishDate).slice(5).replace('-', '/'))}` : ''),
  });

  return lines;
}

// ═══ 跑马灯素材（最近成交 4 + 进行中投标项目 2 + 最新公告 4） ═══

export function tickerItems(o) {
  const items = [];
  for (const a of (o.awardedRecent || []).slice(0, 4)) {
    items.push({
      dot: 'success',
      html: `<b>成交</b> ${escHtml(a.supplierName)} · ${String(a.date).slice(5).replace('-', '/')} · ${escHtml(moneyText(a.amount))}`,
    });
  }
  for (const b of (o.bids || []).slice(0, 2)) {
    const open = b.openDate ? ` · ${String(b.openDate).slice(5).replace('-', '/')} 开标` : '';
    items.push({ dot: 'live', html: `<b>${escHtml(b.name)}</b> · ${escHtml(b.stageLabel)}${escHtml(open)}` });
  }
  for (const a of (o.announcements || []).slice(0, 4)) {
    items.push({
      dot: 'info',
      html: `<b>${escHtml(a.typeLabel)}</b> · ${escHtml(a.title)} · ${String(a.publishDate).slice(5).replace('-', '/')}`,
    });
  }
  return items;
}