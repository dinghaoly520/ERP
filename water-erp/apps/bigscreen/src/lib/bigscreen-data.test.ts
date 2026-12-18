import test from "node:test";
import assert from "node:assert/strict";
// public/ 静态资源是普通 JS（allowJs 解析、无类型声明）——与 api-forward.test.ts 的 .ts import 同一处理
import {
  PMI_STAGE_ORDER,
  formatYi,
  formatWan,
  moneyText,
  mmdd,
  niceAxisMax,
  catmullRomPath,
  trendGeometry,
  donutSegments,
  groupTopNPlusOther,
  stageBridgePct,
  momTrend,
  kpiCards,
  aiTerminalLines,
  tickerItems,
  isValidOverviewPayload,
} from "../../public/bigscreen-data.js";

// allowJs 对无 JSDoc 的 .js 导出推断为 any——断言里要按属性取值的先钉形状
type TrendGeom = {
  n: number;
  xs: number[];
  nice: number;
  ptsB: number[][];
  ptsG: number[][];
  pathB: string;
  pathG: string;
  labels: string[];
};
const trendGeom = (m: any): TrendGeom | null => (trendGeometry as any)(m) as TrendGeom | null;
const donutSegs = (items: any): { dash: string; rest: string; offset: string; pct: number }[] =>
  donutSegments(items) as { dash: string; rest: string; offset: string; pct: number }[];

const kpi = (over: Record<string, any> = {}) => ({
  rounds: { total: 167, awarded: 154, pending: 8, cancelled: 5, budgetTotal: 197_271_840, awardTotal: 156_995_453 },
  savings: { amount: 27_971_389, ratePct: 15.1 },
  pmi: { active: 7, archived: 0, terminated: 5 },
  announcements: { total: 13, published: 9 },
  bids: { total: 10, inProgress: 4, aborted: 6 },
  supplier: { total: 502, approved: 501, pending: 5 },
  expert: { total: 180, available: 175, availableRate: 97.2 },
  ...over,
});

const overview = (over: Record<string, any> = {}) => ({
  kpi: kpi(),
  monthly: [
    { month: "2026-02", budget: 3_428_730, award: 3_213_148 },
    { month: "2026-03", budget: 18_045_194, award: 16_553_110 },
  ],
  methods: [
    { name: "谈判采购", count: 59, budget: 1, award: 1 },
    { name: "竞价采购", count: 32, budget: 1, award: 1 },
    { name: "邀请招标", count: 23, budget: 1, award: 1 },
    { name: "询比采购", count: 21, budget: 1, award: 1 },
    { name: "直接采购", count: 12, budget: 1, award: 1 },
    { name: "续约", count: 17, budget: 1, award: 1 },
    { name: "直接委托", count: 2, budget: 1, award: 1 },
  ],
  departments: [
    { name: "数字信息化院", count: 26, award: 53_155_664 },
    { name: "工程设计院", count: 25, award: 19_272_980 },
  ],
  resultStatus: [
    { key: "AWARDED", label: "已成交", count: 154 },
    { key: "PENDING", label: "待处理", count: 8 },
    { key: "CANCELLED", label: "已取消", count: 5 },
  ],
  stages: {
    total: 7,
    items: [
      { key: "TENDER_DOCUMENT", label: "采购文件", count: 5 },
      { key: "SUPPLIER_INVITATION", label: "供应商邀请", count: 1 },
      { key: "EXPERT_SELECTION", label: "专家抽取", count: 1 },
    ],
  },
  bids: [{ name: "便携式钻机采购", stageLabel: "加密投递", openDate: "2026-12-31" }],
  announcements: [{ title: "公开招标公告 — 便携式钻机采购", publishDate: "2026-12-07", typeLabel: "采购公告" }],
  awardedRecent: [{ date: "2026-11-13", supplierName: "四川星海数创科技有限公司", amount: 9_580_000 }],
  ...over,
});

test("formatYi / formatWan / moneyText / mmdd", () => {
  assert.equal(formatYi(197_271_840), "1.97");
  assert.equal(formatYi(0), "0.00");
  assert.equal(formatWan(197_271_840), "19727");
  assert.equal(moneyText(9_580_000), "958万");
  assert.equal(moneyText(96_600), "9.7万");
  assert.equal(moneyText(156_995_453), "1.57亿");
  assert.equal(moneyText(0), "0元");
  // mmdd：短串/空值防御，不产残串
  assert.equal(mmdd("2026-11-13"), "11/13");
  assert.equal(mmdd(""), "");
  assert.equal(mmdd(null), "");
  assert.equal(mmdd(undefined), "");
});

test("niceAxisMax：向上取整到 1/2/2.5/5×10ⁿ", () => {
  assert.equal(niceAxisMax(45_655_685), 50_000_000);
  assert.equal(niceAxisMax(2_001), 2500);
  assert.equal(niceAxisMax(1_000), 1000);
  assert.equal(niceAxisMax(0), 1);
});

test("catmullRomPath 输出以 M 开头、点数守恒", () => {
  const d = catmullRomPath([
    [34, 36],
    [68, 42],
    [101, 56],
  ]);
  assert.ok(d.startsWith("M34,36"));
  assert.equal(d.split("C").length, 3); // n-1 段
  assert.equal(catmullRomPath([[10, 10]]), "");
});

test("trendGeometry：单点居中、多等分、月份标签", () => {
  const one = trendGeom([{ month: "2026-02", budget: 100, award: 50 }])!;
  assert.equal(one.n, 1);
  assert.equal(one.xs[0], 218.5);
  assert.deepEqual(one.labels, ["26-02"]);
  // 单月补重合点：曲线/面积不空
  assert.ok(one.pathB.startsWith("M218.5,"));
  assert.ok(one.pathG.length > 10);

  const g = trendGeom(overview().monthly)!;
  assert.equal(g.n, 2);
  assert.equal(g.xs[0], 34);
  assert.equal(g.xs[1], 403);
  assert.equal(g.nice, 20_000_000); // max 1804.5万 → 2000 万
  // 预算线在成交线上方（值大 → y 小）
  assert.ok(g.ptsB[0][1] < g.ptsG[0][1]);
  assert.ok(g.pathB.startsWith("M34,"));

  assert.equal(trendGeometry([]), null);
});

test("donutSegments：合计=环长、offset 累进", () => {
  const segs = donutSegs([
    { name: "已成交", count: 154 },
    { name: "待处理", count: 8 },
    { name: "已取消", count: 5 },
  ]);
  assert.equal(segs.length, 3);
  assert.equal(segs[0].offset, "0.0");
  const dashes = segs.reduce((s: number, x: { dash: string }) => s + parseFloat(x.dash), 0);
  assert.ok(Math.abs(dashes - (2 * Math.PI * 38)) < 0.2);
  // 各段起点接续上一段终点（offset₁ ≈ −dash₀）
  assert.ok(Math.abs(parseFloat(segs[1].offset) + parseFloat(segs[0].dash)) < 0.2);
  // 全 0 兜底不除零
  assert.equal(donutSegments([{ name: "x", count: 0 }]).length, 1);
});

test("groupTopNPlusOther：截断合并、≤N+1 直通", () => {
  const items = overview().methods; // 7 组
  const g6 = groupTopNPlusOther(items, 5);
  assert.equal(g6.length, 6);
  assert.equal(g6[5].name, "其他");
  // 按数量降序第 5 名是续约 17（直接采购 12 被截出）：其他 = 直接采购 12 + 直接委托 2
  assert.equal(g6[5].count, 14);
  assert.ok(g6[5].budget >= 2);
  // 4 组 topN=4 → 直通 4 行（不加「其他」）
  const four = groupTopNPlusOther(items.slice(0, 4), 4);
  assert.equal(four.length, 4);
  assert.ok(four.every((x) => x.name !== "其他"));
});

test("stageBridgePct：九阶段加权位置", () => {
  const pct = stageBridgePct([
    { key: "TENDER_DOCUMENT", count: 5 }, // 第 3 阶段
    { key: "SUPPLIER_INVITATION", count: 1 }, // 第 4
    { key: "EXPERT_SELECTION", count: 1 }, // 第 6
  ]);
  // (3*5 + 4*1 + 6*1) / (7*9) = 25/63 = 39.7%
  assert.equal(pct, 39.7);
  assert.equal(stageBridgePct([]), 0);
});

test("momTrend：环比方向与兜底", () => {
  assert.deepEqual(momTrend([{ month: "a", award: 100 }, { month: "b", award: 50 }]), { dir: "down", pct: 50 });
  assert.deepEqual(momTrend([{ month: "a", award: 100 }, { month: "b", award: 150 }]), { dir: "up", pct: 50 });
  assert.deepEqual(momTrend([{ month: "a", award: 100 }, { month: "b", award: 100 }]), { dir: "flat", pct: 0 });
  assert.equal(momTrend([{ month: "a", award: 100 }]), null);
  assert.equal(momTrend([{ month: "a", award: 0 }, { month: "b", award: 5 }]), null);
});

test("kpiCards：主值格式与副行文案", () => {
  const cards = kpiCards(overview());
  assert.equal(cards.length, 8);
  assert.deepEqual(cards[0], { value: 1.9727184, decimals: 2, main: "1.97", sub: "共 167 轮次" });
  assert.equal(cards[1].main, "1.57");
  assert.equal(cards[2].main, "15.1");
  assert.equal(cards[2].sub, "节约 ¥0.28亿");
  assert.equal(cards[3].main, "502");
  assert.equal(cards[4].sub, "可用率 97.2%");
  assert.equal(cards[5].main, "0");
  assert.equal(cards[5].sub, "另有已终止 5 个");
  assert.equal(cards[6].sub, "开评标进行中 4 个");
  assert.equal(cards[7].sub, "已发布 9 条");
});

test("aiTerminalLines：实时/数据必有，异常/建议全 0 省略，趋势不足两月省略", () => {
  const lines = aiTerminalLines(overview());
  const tags = lines.map((l) => l.tag);
  assert.deepEqual(tags, ["实时", "异常", "趋势", "建议", "数据"]);
  assert.ok(lines[0].html.includes("167"));
  assert.ok(lines[0].html.includes("1.57"));
  assert.ok(lines[1].html.includes("8"));
  assert.ok(lines[4].html.includes("10"));

  const quiet = aiTerminalLines(
    overview({
      kpi: kpi({
        rounds: { total: 0, awarded: 0, pending: 0, cancelled: 0, budgetTotal: 0, awardTotal: 0 },
        savings: { amount: 0, ratePct: 0 },
        pmi: { active: 0, archived: 0, terminated: 0 },
        announcements: { total: 0, published: 0 },
        bids: { total: 0, inProgress: 0, aborted: 0 },
        supplier: { total: 0, approved: 0, pending: 0 },
        expert: { total: 0, available: 0, availableRate: 0 },
      }),
      monthly: [],
      announcements: [],
    }),
  );
  assert.deepEqual(
    quiet.map((l) => l.tag),
    ["实时", "数据"], // 异常/趋势/建议全 0 → 整行不显示
  );
  assert.ok(quiet[0].html.includes("系统运行正常"));
});

test("tickerItems：成交 4 + 投标项目 2 + 公告 4，HTML 转义生效", () => {
  const items = tickerItems(
    overview({
      awardedRecent: [
        { date: "2026-11-13", supplierName: "甲<b>公司", amount: 9_580_000 },
        { date: "2026-11-10", supplierName: "乙公司", amount: 94_000 },
      ],
      bids: [{ name: "便携式钻机采购", stageLabel: "加密投递", openDate: "2026-12-31" }],
      announcements: [{ title: "公告<svg>", publishDate: "2026-12-07", typeLabel: "采购公告" }],
    }),
  );
  assert.ok(items.length >= 3);
  assert.ok(items.some((x) => x.dot === "success" && x.html.includes("甲&lt;b&gt;公司")));
  assert.ok(items.some((x) => x.html.includes("958万")));
  assert.ok(items.some((x) => x.html.includes("12/31")));
  assert.ok(items.some((x) => x.dot === "info" && x.html.includes("公告&lt;svg&gt;")));
  // 空数据不炸
  assert.deepEqual(tickerItems(overview({ awardedRecent: [], bids: [], announcements: [] })), []);
});

test("PMI_STAGE_ORDER 九阶段 canon", () => {
  assert.equal(PMI_STAGE_ORDER.length, 9);
  assert.equal(PMI_STAGE_ORDER[0], "PROCUREMENT_DEMAND");
  assert.equal(PMI_STAGE_ORDER[8], "CONTRACT");
});

test("isValidOverviewPayload：完整载荷过闸、缺字段拦下", () => {
  assert.ok(isValidOverviewPayload(overview()));
  // 缺任一关键段 → 拦（渲染 NaN 的源头）
  assert.ok(!isValidOverviewPayload(null));
  assert.ok(!isValidOverviewPayload({ kpi: kpi() }));
  const missingRounds = overview();
  (missingRounds.kpi as Record<string, any>).rounds = undefined;
  assert.ok(!isValidOverviewPayload(missingRounds));
  const missingArrays = overview();
  (missingArrays as Record<string, any>).monthly = undefined;
  assert.ok(!isValidOverviewPayload(missingArrays));
  const notArray = overview();
  (notArray as Record<string, any>).stages = { total: 0, items: [] }; // stages 本就是对象，这里破坏 monthly 数组性
  (notArray as Record<string, any>).awardedRecent = "not-array";
  assert.ok(!isValidOverviewPayload(notArray));
});