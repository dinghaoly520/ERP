// 136n 收尾走查（第三版，照 walk2 改）：四个门户起在隔离工作区里（备用端口），接口一律落到本脚本里的桩上。
// 不登录、不写库、不带真实令牌、不读密钥：
//  - 页面闸在服务端要验的那几个接口（/api/auth/me 等，下面叫「框架接口」）由桩回应答，账号是走查用的假账号；
//  - 其余读取按场景回 500（制造错误态）或空数据；点按钮以后按场景改成不再失败，看页面有没有重新读、错误态有没有走；
//  - 非 GET 一律拦下记账（桩不会转发任何请求，真实接口一个包都收不到）；浏览器也拦住一切发往真实端口的请求。
// 用法：node /tmp/136nf/walk3.cjs --round before|after [--only 门户,门户] [--ids 编号,编号] [--shots] [--merge（只重跑几个场景时并回原有事实）]
//   round=before：改之前的源码——用 WALK_APPS 指到 git archive 导出的基点版本（/tmp/136nf/base-wt/water-erp/apps），不动任何检出
//   round=after：隔离工作区里改完以后的源码
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createRequire } = require('module');
const pwReq = createRequire('/home/asus/桌面/ERP/water-erp/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json');
const { chromium } = pwReq('playwright');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const ROUND = arg('round');
const ONLY = (arg('only', '') || '').split(',').filter(Boolean);
const IDS = (arg('ids', '') || '').split(',').filter(Boolean);
const SHOTS = flag('shots');
// --merge：只重跑几个场景时用（必须同时给 --ids）——这一轮原有的事实文件先改名留底，跑完把新事实并回去（同一编号的换掉，别的不动）
const MERGE = flag('merge');
if (MERGE && !IDS.length) { console.error('--merge 只许配合 --ids 用（整轮重跑不需要并）'); process.exit(2); }
const DEBUG = !!process.env.WALK_DEBUG;
if (!['before', 'after'].includes(ROUND)) { console.error('--round 只认 before / after'); process.exit(2); }

// WALK_APPS：换一份门户源码来跑（例如 git archive 导出的基点版本——那一轮就不用动任何检出）；不给就是隔离工作区里的
const APPS = process.env.WALK_APPS || '/home/asus/桌面/ERP/.worktrees/136n-followup/water-erp/apps';
const DIR = { public: 'public-portal', web: 'web', mobile: 'mobile-portal', supplier: 'supplier-portal-next' };
const PORT = { public: 3102, web: 3105, mobile: 3111, supplier: 3104 };
const STUB_PORT = 4137;
const OUT = `/tmp/136nf/logs/walk3-${ROUND}`;
const SHOT_DIR = `/tmp/136nf/shots-${ROUND}`;
const COOKIE = { web: ['token_web', 'placeholder'], supplier: ['token_supplier', 'placeholder'] };

// ── 走查用的假账号（/api/auth/me 的应答，形状与接口的 me() 一致；姓名、账号都是编的）──────────
const base = { email: null, phone: null, officeLocation: null, companyId: 'co-walk', company: '走查公司', avatar: null, isActive: true, isFrozen: false, isTempExpert: false, createdAt: '2026-01-01T00:00:00.000Z', department: null };
const USERS = {
  staff: { ...base, id: 'walk-staff', username: 'Swhi-CGZX-05', displayName: '走查·采购中心员工', role: 'staff' },
  leader: { ...base, id: 'walk-leader', username: 'Swhi-CGZX-01', displayName: '走查·采购中心领导', role: 'leader' },
  admin: { ...base, id: 'walk-admin', username: 'Swhi-CGZX-admin', displayName: '走查·管理员', role: 'admin' },
  host: { ...base, id: 'walk-host', username: 'walk-host', displayName: '走查·主持人', role: 'bid_host' },
  expert: { ...base, id: 'walk-expert', username: 'walk-expert', displayName: '走查·评标专家', role: 'bid_expert' },
  mobile: { ...base, id: 'walk-mobile', username: '<白名单手机号>', displayName: '走查·系统管理员', role: 'admin' },
  supplier: { ...base, id: 'walk-supplier-user', username: 'WALK00000000000000', displayName: '走查供应商', role: 'supplier', company: '走查供应商' },
};

// ── 点了按钮以后「读取恢复」时桩给的数据（按页面读到的字段拼的空数据；都是编的）──────────────
const M = '走查：这一条读取被故意改成失败'; // 桩的失败说明（页面原样显示接口的中文说明时会用到）
const HEALTH = {
  checkedAt: '2026-12-03T04:00:00.000Z',
  components: {
    db: { ok: true, latencyMs: 1, error: null, activeConns: 1, maxConns: 10, sizeBytes: 1024, product: '走查数据库', versionRaw: '1' },
    redis: { ok: true, latencyMs: 1, error: null, usedMemoryBytes: 1024, clients: 1, uptimeSec: 1 },
    minio: { ok: true, latencyMs: 1, error: null },
    ocr: { ok: true, upCount: 1, total: 1, replicas: [{ url: 'http://walk.invalid', ok: true, latencyMs: 1 }] },
  },
  api24h: { total: 0, errors: 0, errorRate: 0, p95ms: 0, series: [] },
  topErrors: [], topSlow: [],
  queues: { tenderProcessing: null, bidderProcessing: null },
  worker: { alive: false, count: 0, lastBeatAgoSec: null },
};
const EXPERT = {
  id: 'walk-expert-id', username: 'walk-expert', displayName: '走查专家', email: null, expertNo: 'WALK-001', department: null,
  createdAt: '2026-01-01T00:00:00.000Z', isActive: true, busyState: '空闲',
  expertProfile: { specialty: '走查专业', title: '走查职称', qualifications: null, employer: null, phone: null, idNumber: null, availability: null, entryStatus: 'ACTIVE', notes: null, education: null, ethnicity: null, licenseNo: null, regionCode: null, expertLevel: null, verifiedAt: null, aiEvaluation: null, aiEvaluatedAt: null },
  assignments: [], statistics: { totalProjects: 0, completedProjects: 0, signedInProjects: 0, evalAvg: 0, evalCount: 0 },
};
const PORTRAIT = { userId: 'walk-expert-id', displayName: '走查专家', participationCount: 0, completedCount: 0, completionRate: 0, gradeCounts: null, meanDeviation: null, deviationSamples: 0, evalCount: 0, recentLevels: [], isStandingExpert: false };
const STATS = {
  totalExperts: 0, available: 0, occupied: 0, disabled: 0, busy: { idle: 0, assigned: 0, evaluating: 0, alternate: 0 },
  specialtyDistribution: [], titleDistribution: [],
  evaluationStats: { levelCounts: { A: 0, B: 0, C: 0, D: 0, E: 0 }, excellentRatio: 0, total: 0 },
  recentEvals: [], recentAssigns7d: 0, recentExtractions30d: 0, monthlyEvalTrend: { labels: [], counts: [] },
};
const OPLOG = { items: [], total: 0 };
const LIST = { data: [], pagination: { page: 1, pageSize: 15, total: 0, totalPages: 0 }, abnormalTotal: 0 };
const SUP_LIST = { items: [], total: 0, page: 1, pageSize: 15, totalPages: 0 };
const PROG_STATS = { totalActive: 0, stageDistribution: [], projects: [], monthlyAdded: 0, monthlyCompleted: 0, recentlyActive: 0, avgDaysPerStage: 0, totalCompleted: 0, lastMonthCompleted: 0, lastMonthAdded: 0 };
const BID_PROJECT = {
  id: 'walk-project-id', projectCode: 'WALK-BID-2026120301', name: '走查开评标项目', stage: 'EVALUATING',
  suppliers: [], experts: [], scoreItems: [], expertDisputes: [], bidRounds: [],
  evaluationMethod: 'COMPREHENSIVE', roundMode: null, evaluationDeadline: null, ceilingPrice: null, minBidders: 3,
  leaderCoSigned: false, priceFormulaConfig: null, riskNote: null,
  assignedHostUser: { id: 'walk-host', displayName: '走查·主持人' },
};
const ROOMCODE = { roomCode: null, roomCodeAt: null, stage: 'EVALUATING' };
const SIGN = { packet: null, experts: [], canGenerate: false, resultsGenerated: false };
const SUPPLIER = {
  id: 'walk-supplier-id', name: '走查供应商', companyName: '走查供应商', supplierNo: 'WALK-S-001', companyNo: 'WALK-S-001',
  creditCode: 'WALK00000000000000', organizationCode: 'WALK00000000000000', status: 'APPROVED', enterpriseType: '有限公司', industry: '走查行业',
  region: null, country: null, legalPerson: null, legalPersonIdCard: null, legalPersonPhone: null, registeredCapital: null, establishedDate: null,
  registeredAddress: null, detailedAddress: null, companyEmail: null, companyWebsite: null, companyProfile: null, businessScope: null, logoUrl: null,
  entryAt: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', rejectReason: null, returnReason: null, reviewStage: null,
  contacts: [], bankAccounts: [], performances: [],
  user: { id: 'walk-supplier-user', username: 'WALK00000000000000', isActive: true, isFrozen: false, role: 'supplier', displayName: '走查供应商' },
};
const PARTICIPATION = { kpi: { intentTotal: 0, rsvpAcceptedTotal: 0, submittedTotal: 0, noShowTotal: 0, noShowActiveCount: 0, blacklistThreshold: 3 }, incidents: [], intents: [], blacklist: null };
const EXPERT_ROW = { id: 'walk-expert-id', displayName: '走查专家', email: null, isActive: true, company: '走查公司', department: null, expertProfile: { specialty: '走查专业', title: '走查职称', entryStatus: 'ACTIVE' }, bidExperts: [], _count: { expertEvaluations: 0 }, latestEval: null, avgGrade: null };
const VERIFY = {
  projectId: 'walk-project-id', mode: 'host',
  experts: [{ id: 'walk-expert-row', expertName: '走查专家', major: '走查专业', expertRole: 'REGULAR', isLead: false, isPurchaserRepresentative: false, signedIn: false, signInIp: null, signedInAt: null, method: null, occlusion: null, photoAssetId: null, manualReason: null, confirmedByName: null, anomaly: null, identityVerified: false, identityVerifiedByName: null, identityDocType: null, onlineDevice: null, tabletPaired: null, pairingPhoto: null, signInDevice: null, transferPhotoPending: false, transferPhotoExempted: false, transferPhotoExemptByName: null }],
};

// ── 场景 ────────────────────────────────────────────────────────
// as：/api/auth/me 回哪个假账号；failAll（默认 true）：框架接口以外的读取都回 500；fail：只有这些路径回 500（failAll=false 时用）；
// ok：{ 路径正则: 应答 }，这些路径不失败、回给定的应答（进页面时与点了以后都算）；
// marker：错误态里的一句话（等它出现、挑离它最近的那个按钮）；pick：按钮文字的正则（给「加载失败 · 刷新」这种文字不只是一个词的按钮用）；within：只在某个容器里找按钮（弹窗用 '[role="dialog"]'）；
// steps：进页面以后、点按钮以前要做的事：['click', 选择器或按钮文字]、['wait', 毫秒]、['fail']（从这一步起读取都回 500，连 ok 也不算）、['marker', 正则]（等一句话）；
// 点了按钮以后：recover = { 路径正则: 应答 }——只有这些路径不再失败、回给定的应答，别的失败照旧；
//   没写 recover 的场景：失败过的读取一律回空数组（空数组合法的页面）；recoverAll:false：点了照旧失败（页面要的数据形状复杂，桩给不出合法的——只看「点了会重新读」）。
// authFail：/api/auth/me 对浏览器发来的那一次回 500（页面闸在服务端读的那一次不算，它失败了页面根本进不来）；hold：那一次失败延迟多少毫秒才回（看「…中」的忙碌文字）；
// reload：点了会整页重新载入；full：截图截整页；dump：记下页面文字（看某一块到底显示了什么）。
const S = (id, portal, urlPath, o) => ({ id, portal, path: urlPath, failAll: true, ...o });
// 点了以后桩给的数据（都是编的）
const ANN = (type, n, title) => ({ id: `walk-ann-${type}-${n}`, type, title, publishDate: '2026-12-03T02:00:00.000Z', createdAt: '2026-12-03T02:00:00.000Z', isTop: false, summary: '', content: '<p>走查用公告正文。</p>', relatedProjectCode: `WALK-${n}`, companyName: '走查公司', aiSummary: '', metadata: {}, viewCount: 0 });
const ANN_PAGE = (items) => ({ items, total: items.length });
const ANN_RECOVER = { // 先写的先配：带类型的在前，其余类型给空页
  '/announcements/public\\?type=BID_NOTICE': ANN_PAGE([ANN('BID_NOTICE', 1, '走查采购项目一 采购公告'), ANN('BID_NOTICE', 2, '走查采购项目二 采购公告')]),
  '/announcements/public\\?type=WIN_BID_NOTICE': ANN_PAGE([ANN('WIN_BID_NOTICE', 3, '走查采购项目一 中标公告')]),
  '/announcements/public': ANN_PAGE([]),
};
const STAGES = ['TENDER_DOCUMENT', 'BID_EVALUATION', 'AWARD_DECISION'];
const RULES = { source: 'builtin', rows: [] };
const HALL_PROJECT = { id: 'walk-project-id', projectCode: 'WALK-BID-2026120301', name: '走查开评标项目', stage: 'OPENING' };
const SUPPLIER_PROFILE = { id: 'walk-supplier-id', name: '走查供应商', companyName: '走查供应商', status: 'APPROVED' };
const SUPPLIER_OK = {
  '/supplier-portal/bid-projects/walk-project-id$': HALL_PROJECT,
  '/supplier-portal/status$': { status: 'APPROVED', supplierId: 'walk-supplier-id', companyName: '走查供应商' },
};
const PROFILE_DOWN = { // 开标大厅：项目读得到、只有供应商身份那一条读不到
  as: 'supplier', failAll: false, fail: ['\\/supplier-portal\\/profile$'], ok: SUPPLIER_OK, pick: '^刷新$',
  failMsg: '服务暂时不可用，请稍后再试',
};
const SCENARIOS = [
  // F1 信息门户首页：公告读取全失败。改之前显成空态「暂无公告」（那一块没有按钮）；改以后显出错块「公告加载失败」＋「刷新」，点了重新取回公告
  S('F1', 'public', '/', { marker: '公告加载失败|暂无公告', full: true, dump: true, recover: ANN_RECOVER }),
  // F2 合规规则页：阶段列表自己没取到。改之前点「刷新」没有反应；改以后先把阶段列表取回来、接着读规则
  S('F2', 'web', '/admin/compliance-rules', { as: 'admin', marker: M, recover: { '/stage-compliance/stages$': STAGES, '/stage-compliance/rules': RULES } }),
  // F3 移动驾驶舱首页：主数据读取失败出横幅。改之前点「刷新」主数据不重读、横幅不走；改以后重读
  S('F3', 'mobile', '/', { marker: M }),
  // F4 开标大厅：读不到供应商身份，点「刷新」还是读不到——看出错块上的字与点完弹出的那句
  S('F4', 'supplier', '/my-bids/walk-project-id/opening-hall', { ...PROFILE_DOWN, marker: '会话加载失败|大厅交流暂不可用', recoverAll: false, dumpAfter: true, earlyShot: true }),
  // F5 开标大厅：读不到供应商身份，点「刷新」读到了——出错块收走，交流面板出来
  S('F5', 'supplier', '/my-bids/walk-project-id/opening-hall', { ...PROFILE_DOWN, marker: '会话加载失败|大厅交流暂不可用', recover: { '/supplier-portal/profile$': SUPPLIER_PROFILE }, dumpAfter: true }),
  // F6 开标大厅：读不到供应商身份，点「刷新」、身份那一条慢慢回——看点下去到回之前右侧那一句（「…中」）
  S('F6', 'supplier', '/my-bids/walk-project-id/opening-hall', { ...PROFILE_DOWN, marker: '会话加载失败|大厅交流暂不可用', recoverAll: false, holdPaths: ['\\/supplier-portal\\/profile$'], hold: 6000 }),
];

// ── 桩接口 ──────────────────────────────────────────────────────
const st = { phase: 'load', rule: { failAll: true, fail: [], ok: [], recover: null, recoverAll: true, user: 'staff', authFail: false, hold: 0, holdPaths: [], failMsg: M }, calls: [], writes: [], hdr: [] };
const FRAMEWORK = [
  [/^\/api\/auth\/me$/, () => null], // 应答在下面按场景定
  [/^\/api\/auth\/heartbeat/, () => ({ ok: true })],
  [/^\/api\/user-settings/, () => ({})],
  // 联系方式已确认过（contactConfirmedAt 有值）——否则外壳会在登录态出来以后盖一个「确认联系方式」的弹窗，把提示条挡住
  [/^\/api\/(auth|expert\/profile)\/contact-check/, () => ({ needContact: false, phone: '', email: '', displayName: '走查·评标专家', contactConfirmedAt: '2026-01-01T00:00:00.000Z' })],
  [/^\/api\/time$/, () => ({ now: Date.now() })],
];
const failBody = (p) => ({ statusCode: 500, code: 'WALK_STUB_FAIL', error: st.rule.failMsg, timestamp: new Date().toISOString(), path: p });
// 「身份验证失败」场景要的是页面上那一句（外壳在浏览器里读 /api/auth/me 失败）；页面闸在服务端读的那一次不算。
// 分法按实测（2026-12-03，WALK_DEBUG 记下的请求头）：页面闸那一次是 Node 自己发的 fetch——User-Agent 是 node、没有 Referer
// （它也带 Sec-Fetch-Mode: cors，所以不能拿这个头分）；浏览器发来的经门户转发原样带着浏览器的 User-Agent 和 Referer
const fromBrowser = (req) => /Mozilla/.test(String(req.headers['user-agent'] || '')) || !!req.headers.referer;
const stub = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://stub');
  const q = u.pathname + u.search;
  const reply = (code, body) => {
    if (req.method === 'HEAD') { res.writeHead(code); res.end(); return; }
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  req.resume();
  if (req.method === 'OPTIONS') return reply(204, {});
  if (req.method !== 'GET' && req.method !== 'HEAD') { st.writes.push(`${req.method} ${u.pathname}`); return reply(200, { ok: true }); }
  let how; let payload; let holdMs = 0;
  // holdPaths：这几条读取（进页面时与点了以后都算）慢 hold 毫秒才回——用来看「…中」的忙碌文字
  if (st.rule.hold && st.rule.holdPaths.some((re) => re.test(q))) holdMs = st.rule.hold;
  const fw = FRAMEWORK.find(([re]) => re.test(u.pathname));
  if (fw) {
    how = 'framework';
    const browser = fromBrowser(req);
    if (DEBUG && /auth\/me$/.test(u.pathname)) st.hdr.push({ phase: st.phase, browser, ua: String(req.headers['user-agent'] || '').slice(0, 60), sfm: req.headers['sec-fetch-mode'] || null, sfs: req.headers['sec-fetch-site'] || null, referer: req.headers['referer'] || null, xp: req.headers['x-portal'] || null, accept: req.headers['accept'] || null });
    if (/auth\/me$/.test(u.pathname)) {
      payload = USERS[st.rule.user];
      // hold：浏览器发来的这一条一律慢这么多毫秒才回（进页面时失败的那几次、点了以后成功的那一次都慢），好看见「…中」的忙碌文字
      if (st.rule.hold && browser && !holdMs) holdMs = st.rule.hold;
      if (st.rule.authFail && st.phase === 'load' && browser) how = 'fail';
    } else payload = fw[1]();
  } else {
    const r = st.rule;
    const okHit = r.ok.find(([re]) => re.test(q));
    const failing = okHit ? false : (r.failAll || r.fail.some((re) => re.test(q)));
    if (okHit) { how = 'ok'; payload = okHit[1]; }
    else if (!failing || st.phase === 'load') { how = failing ? 'fail' : 'ok'; payload = []; }
    else {
      const rc = r.recover ? r.recover.find(([re]) => re.test(q)) : null;
      if (rc) { how = 'ok'; payload = rc[1]; }
      else if (r.recoverAll) { how = 'ok'; payload = []; }
      else how = 'fail';
    }
  }
  st.calls.push({ t: Date.now(), phase: st.phase, q, how });
  const done = () => (how === 'fail' ? reply(500, failBody(u.pathname)) : reply(200, payload));
  if (holdMs) setTimeout(done, holdMs); else done();
});

// ── 门户的开发服务器（一个一个起，跑完就停）────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const portOpen = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(1500, () => done(false)); s.on('connect', () => done(true)); s.on('error', () => done(false));
});
async function startPortal(portal) {
  fs.mkdirSync(OUT, { recursive: true });
  const log = fs.createWriteStream(path.join(OUT, `${portal}.server.log`), { flags: 'w' });
  const child = spawn(process.execPath, [path.join(APPS, DIR[portal], 'node_modules/next/dist/bin/next'), 'dev', '-p', String(PORT[portal]), '-H', '127.0.0.1'], {
    cwd: path.join(APPS, DIR[portal]),
    env: { ...process.env, API_ORIGIN: `http://127.0.0.1:${STUB_PORT}`, NODE_OPTIONS: '--max-old-space-size=8192 --enable-source-maps', LOG_COLOR: 'off' },
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  let exited = false; child.on('exit', () => { exited = true; });
  const t0 = Date.now();
  while (!(await portOpen(PORT[portal]))) {
    if (exited || Date.now() - t0 > 180000) { log.end(); throw new Error(`${portal} 的开发服务器 180 秒内没有监听 ${PORT[portal]}（${exited ? '进程已退出' : '超时'}），看 ${OUT}/${portal}.server.log`); }
    await sleep(500);
  }
  return {
    pid: child.pid,
    async stop() {
      const kill = (sig) => { try { process.kill(-child.pid, sig); } catch {} };
      kill('SIGTERM');
      for (let i = 0; i < 20 && (await portOpen(PORT[portal])); i++) await sleep(500);
      if (await portOpen(PORT[portal])) { kill('SIGKILL'); await sleep(1500); }
      log.end();
      if (await portOpen(PORT[portal])) throw new Error(`${portal}：停掉开发服务器以后 ${PORT[portal]} 还在监听`);
    },
  };
}

// ── 浏览器 ──────────────────────────────────────────────────────
const fakeJwt = (payload) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.walk-not-a-signature`;
};
const BOUNDARY_TEXTS = ['页面出现错误', '页面加载失败', '页面内容没能显示出来', 'Unhandled Runtime Error', 'Application error'];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });
  await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--lang=zh-CN'] });
  const servers = [];
  const killAll = async () => { for (const s of servers.reverse()) { try { await s.stop(); } catch (e) { console.error('停服务器出错：' + e.message); } } };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { killAll().finally(() => process.exit(130)); });
  if (MERGE) {
    for (const [from, to] of [['facts.jsonl', 'facts.prev.jsonl'], ['summary.json', 'summary.prev.json']]) {
      const f = path.join(OUT, from);
      if (fs.existsSync(f)) { fs.copyFileSync(f, path.join(OUT, to)); fs.rmSync(f); }
    }
  }
  const out = fs.createWriteStream(path.join(OUT, 'facts.jsonl'), { flags: 'w' });
  const summary = { round: ROUND, ports: PORT, stubPort: STUB_PORT, startedAt: new Date().toISOString(), scenarios: [] };
  const strip = (s) => (s || '').replace(/^http:\/\/localhost:\d+/, '');
  try {
    for (const portal of ['public', 'web', 'mobile', 'supplier']) {
      const list = SCENARIOS.filter((sc) => sc.portal === portal && (!ONLY.length || ONLY.includes(portal)) && (!IDS.length || IDS.includes(sc.id)));
      if (!list.length) continue;
      const server = await startPortal(portal);
      servers.push(server);
      for (const sc of list) {
        const userKey = sc.as || (portal === 'web' ? 'staff' : portal === 'supplier' ? 'supplier' : 'expert');
        st.phase = 'load';
        st.rule = { failAll: sc.failAll !== false, fail: (sc.fail || []).map((r) => new RegExp(r)), ok: Object.entries(sc.ok || {}).map(([r, v]) => [new RegExp(r), v]), recover: sc.recover ? Object.entries(sc.recover).map(([r, v]) => [new RegExp(r), v]) : null, recoverAll: sc.recoverAll !== false && !sc.recover, user: portal === 'mobile' ? 'mobile' : userKey, authFail: !!sc.authFail, hold: sc.hold || 0, holdPaths: (sc.holdPaths || []).map((r) => new RegExp(r)), failMsg: sc.failMsg || M };
        st.calls = []; st.writes = []; st.hdr = [];
        const mobile = portal === 'mobile';
        const vp = sc.viewport === 'tablet' ? { width: 1024, height: 768 } : mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
        const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: vp, ...(mobile || sc.viewport === 'tablet' ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
        // 走查浏览器不许碰真实端口：页面闸万一没过，门户会把浏览器 302 到真实门户（:3006 等）——拦下
        await ctx.route(/^http:\/\/(localhost|127\.0\.0\.1):(300\d|301\d|4001)\//, (r) => r.abort());
        await ctx.route(/\/socket\.io/, (r) => r.abort());
        if (ctx.routeWebSocket) await ctx.routeWebSocket(/socket\.io/, (ws) => { try { ws.close(); } catch {} });
        const ck = COOKIE[portal];
        const cookies = mobile
          ? [{ name: 'token_web', value: fakeJwt({ username: USERS.mobile.username, role: 'admin', sub: USERS.mobile.id }), domain: 'localhost', path: '/' }]
          : ck ? [{ name: ck[0], value: ck[1], domain: 'localhost', path: '/' }] : [];
        if (cookies.length) await ctx.addCookies(cookies);
        const page = await ctx.newPage();
        const pageErrors = []; // { at, msg }——at 是相对进入页面的毫秒数，用来分「点之前」「点之后」
        const t0 = Date.now();
        page.on('pageerror', (e) => pageErrors.push({ at: Date.now() - t0, msg: String(e.message).slice(0, 120) }));
        let navigations = 0; page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations += 1; });
        const hasText = async (re, maxMs = 30000) => {
          const t = Date.now(); const r = new RegExp(re);
          while (Date.now() - t < maxMs) {
            const ok = await page.evaluate((src) => new RegExp(src).test(document.body ? document.body.innerText || '' : ''), re).catch(() => false);
            if (ok) return true;
            await sleep(400);
          }
          return false;
        };
        const testText = async (src) => (src ? page.evaluate((s) => new RegExp(s).test((document.body && document.body.innerText) || ''), src).catch(() => null) : null);
        const collect = () => page.evaluate(() => {
          const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
          const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
          const ctxOf = (el) => { let p = el.parentElement; for (let i = 0; i < 6 && p; i++, p = p.parentElement) { const t = norm(p.innerText); if (t.length > 12 && t.length < 300) return t.slice(0, 160); } return norm((el.parentElement || el).innerText).slice(0, 160); };
          return [...document.querySelectorAll('button')].filter(vis).map((el) => ({
            text: norm(el.textContent).slice(0, 24), aria: norm(el.getAttribute('aria-label')), title: norm(el.getAttribute('title')), ctx: ctxOf(el),
          })).filter((b) => /^\s*(刷新|重试|重新加载)\s*$/.test(b.text) || /刷新|重试|重新加载/.test(b.aria) || /刷新|重新加载|重试/.test(b.title) || /刷新|重试|重新加载/.test(b.text));
        });
        // 出错页：门户自己的边界页文字，或开发服务器盖在页面上的报错层（它在 nextjs-portal 的影子根里；这个元素平时就在，只看它存不存在不算）
        const boundaryShown = () => page.evaluate((texts) => {
          const body = (document.body && document.body.innerText) || '';
          const portal = document.querySelector('nextjs-portal');
          const overlay = portal && portal.shadowRoot ? (portal.shadowRoot.textContent || '') : '';
          return { body: texts.filter((t) => body.includes(t)), overlay: texts.filter((t) => overlay.includes(t)), overlayChars: overlay.length };
        }, BOUNDARY_TEXTS).catch(() => null);
        const fact = { id: sc.id, portal, path: sc.path, round: ROUND, port: PORT[portal] };
        const log = (s) => console.log(`${sc.id} ${s}`);
        const shot = async (name, full) => { if (!SHOTS) return null; const f = path.join(SHOT_DIR, `${ROUND}-${sc.id}${name}.png`); await page.screenshot({ path: f, ...(full ? { fullPage: true } : {}) }).catch(() => {}); return f; };
        try {
          await page.goto(`http://localhost:${PORT[portal]}${sc.path}`, { waitUntil: 'domcontentloaded', timeout: 180000 });
          fact.finalUrl = strip(page.url());
          // 有前置步骤的场景：错误态要等步骤做完才出得来，进页面时不多等
          let ready = sc.marker && !(sc.steps && sc.steps.length) ? await hasText(sc.marker, 40000) : true;
          await sleep(2000);
          for (const step of sc.steps || []) {
            if (step[0] === 'wait') await sleep(step[1]);
            else if (step[0] === 'click') {
              const target = step[1].includes('>') || step[1].includes('[') || step[1].includes('"') ? page.locator(step[1]).first() : page.getByRole('button', { name: step[1] }).first();
              await target.click({ timeout: 15000 });
            } else if (step[0] === 'fail') { st.rule.failAll = true; st.rule.ok = []; }
            else if (step[0] === 'marker') ready = (await hasText(step[1], 20000)) && ready;
            await sleep(800);
          }
          if (sc.steps && sc.steps.length) ready = await hasText(sc.marker || '', 20000);
          await sleep(600);
          fact.markerBefore = await testText(sc.marker);
          fact.bodyHas = await page.evaluate(() => (document.body && document.body.innerText) || '').then((t) => ({ 暂无公告: t.includes('暂无公告'), 公告加载失败: t.includes('公告加载失败'), 会话加载失败: t.includes('会话加载失败'), 大厅交流暂不可用: t.includes('大厅交流暂不可用'), 加载供应商信息中: t.includes('加载供应商信息中'), 正在加载大厅交流: t.includes('正在加载大厅交流') })).catch(() => null);
          fact.buttonsBefore = await collect();
          fact.shot = await shot('', sc.full);
          if (sc.dump) fact.text = (await page.evaluate(() => (document.body && document.body.innerText) || '').catch(() => '')).replace(/\s+/g, ' ').slice(0, 2500);
          // 挑按钮：先按 pick 的正则筛（没写就只认文字恰好是三种叫法之一的）；再挑离 marker 那句话最近的一个；分不出来就取页面上第一个不在导航栏里的
          const handle = await page.evaluateHandle(({ mk, pick, within }) => {
            const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
            const re = pick ? new RegExp(pick) : /^\s*(刷新|重试|重新加载)\s*$/;
            const scope = within ? [...document.querySelectorAll(within)] : [document];
            const btns = scope.flatMap((root) => [...root.querySelectorAll('button')]).filter((b) => re.test(norm(b.textContent)) && (b.offsetWidth || b.offsetHeight || b.getClientRects().length));
            if (!btns.length) return null;
            if (mk) {
              const r = new RegExp(mk);
              for (const b of btns) { let el = b.parentElement || b; while (el && el !== document.body) { if (r.test(el.innerText || '') && btns.filter((x) => el.contains(x)).length === 1) return b; el = el.parentElement; } }
            }
            return btns.find((b) => !b.closest('nav, aside, header')) || btns[0];
          }, { mk: sc.marker || '', pick: sc.pick || '', within: sc.within || '' });
          const el = handle.asElement();
          const loadCalls = st.calls.length;
          const failed = [...new Set(st.calls.filter((c) => c.how === 'fail').map((c) => c.q))];
          const polled = [...new Set(st.calls.filter((c) => c.how !== 'framework').map((c) => c.q).filter((q, _, arr) => st.calls.filter((c) => c.q === q).length >= 2))];
          const errMark = pageErrors.length;
          if (el) {
            fact.clickedLabel = await el.evaluate((b) => (b.textContent || '').replace(/\s+/g, ' ').trim());
            const box = await el.boundingBox();
            fact.clickedVisible = !!box && box.width > 0 && box.height > 0;
            st.phase = 'after';
            await el.evaluate((b) => b.click());
            await sleep(sc.hold ? 700 : 1000);
            fact.bodyHasEarly = await page.evaluate(() => (document.body && document.body.innerText) || '').then((t) => ({ 会话加载失败: t.includes('会话加载失败'), 大厅交流暂不可用: t.includes('大厅交流暂不可用'), 加载供应商信息中: t.includes('加载供应商信息中'), 正在加载大厅交流: t.includes('正在加载大厅交流'), 旧提示: t.includes('加载供应商信息失败，会话暂不可用'), 新提示: t.includes('供应商身份信息加载失败，大厅交流暂不可用'), 接口失败说明: t.includes('服务暂时不可用，请稍后再试') })).catch(() => null);
            if (sc.hold) fact.labelDuringClick = await el.evaluate((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => null);
            if (sc.hold || sc.earlyShot) fact.shotEarlyAfter = await shot('-early-after-click');
            const waitMs = sc.reload ? 9000 : (sc.hold || 0) + 5000;
            if (sc.hold) {
              // 慢的那一条大约在点了以后 hold 毫秒才回；提示条只在失败之后显示几秒——那之后每 250 毫秒看一眼，看到就记下并截图
              const toastHas = () => page.evaluate(() => { const t = (document.body && document.body.innerText) || ''; return { 旧提示: t.includes('加载供应商信息失败，会话暂不可用'), 新提示: t.includes('供应商身份信息加载失败，大厅交流暂不可用'), 接口失败说明: t.includes('服务暂时不可用，请稍后再试') }; }).catch(() => null);
              await sleep(Math.max(0, sc.hold - 700 + 300));
              for (let k = 0; k < 12; k++) {
                fact.toastLate = await toastHas();
                if (fact.toastLate && Object.values(fact.toastLate).some(Boolean)) break;
                await sleep(250);
              }
              fact.shotLateAfter = await shot('-late-after-click');
              await sleep(2000);
            } else await sleep(waitMs);
            const after = st.calls.slice(loadCalls);
            const again = new Set(after.filter((c) => c.phase === 'after').map((c) => c.q));
            const afterOk = new Set(after.filter((c) => c.phase === 'after' && c.how !== 'fail').map((c) => c.q));
            fact.rerequested = failed.filter((q) => again.has(q));
            fact.recovered = failed.filter((q) => afterOk.has(q));
            fact.stillFailingAfter = failed.filter((q) => again.has(q) && !afterOk.has(q));
            fact.notRerequested = failed.filter((q) => !again.has(q)).slice(0, 10);
            fact.polledBefore = polled.slice(0, 10);
            fact.callsAfterClick = [...new Set(after.filter((c) => c.how !== 'framework').map((c) => c.q.replace(/\?.*$/, '')))].slice(0, 20);
            fact.afterUrl = strip(page.url());
            fact.markerAfter = await testText(sc.marker);
            if (sc.dumpAfter) fact.textAfter = (await page.evaluate(() => (document.body && document.body.innerText) || '').catch(() => '')).replace(/\s+/g, ' ').slice(0, 2500);
            fact.bodyHasAfter = await page.evaluate(() => (document.body && document.body.innerText) || '').then((t) => ({ 公告加载失败: t.includes('公告加载失败'), 暂无公告: t.includes('暂无公告'), 会话加载失败: t.includes('会话加载失败'), 大厅交流暂不可用: t.includes('大厅交流暂不可用'), 该阶段无规则: t.includes('该阶段无规则') })).catch(() => null);
            fact.buttonsAfter = await collect().catch(() => null);
            fact.pageErrorsBefore = pageErrors.slice(0, errMark).slice(0, 3);
            fact.pageErrorsAfter = pageErrors.slice(errMark).slice(0, 3);
            fact.boundaryAfter = await boundaryShown();
            fact.navigations = navigations;
            fact.shotAfter = await shot('-after-click', sc.full);
          } else fact.clickedLabel = null;
          fact.markerShown = ready;
          fact.apiPaths = [...new Set(st.calls.map((c) => c.q.replace(/\?.*$/, '')))].slice(0, 40);
          if (DEBUG && st.hdr.length) fact.frameworkHeaders = st.hdr.slice(0, 12);
        } catch (e) {
          fact.error = String(e.message).slice(0, 240);
        }
        fact.writesBlocked = st.writes.slice(0, 20); fact.pageErrors = pageErrors.slice(0, 3).map((e) => e.msg); fact.ms = Date.now() - t0;
        out.write(JSON.stringify(fact) + '\n');
        const nOk = (fact.recovered || []).length; const nStill = (fact.stillFailingAfter || []).length; const nNot = (fact.notRerequested || []).length;
        const bAfter = fact.boundaryAfter;
        const inBoundary = !!(bAfter && (bAfter.body.length || bAfter.overlay.length));
        summary.scenarios.push({ id: sc.id, portal, label: fact.clickedLabel ?? null, shown: !!fact.markerShown, reread: nOk + nStill, recovered: nOk, stillFailing: nStill, not: nNot, markerAfter: fact.markerAfter ?? null, errorsAfter: (fact.pageErrorsAfter || []).length, boundaryAfter: inBoundary, error: fact.error || null });
        const labels = (fact.buttonsBefore || []).map((b) => b.text || b.aria || b.title).join(' / ');
        log(`${sc.path} → ${fact.finalUrl ?? ''} | 点前页面上有=${JSON.stringify(fact.bodyHas ?? {})} | 点后（早）=${JSON.stringify(fact.bodyHasEarly ?? {})} | 点后有=${JSON.stringify(fact.bodyHasAfter ?? {})} | 错误态出现=${fact.markerShown} | 点前：${labels || '（没有三种叫法的按钮）'} | 点了：${fact.clickedLabel ?? '没点'}${fact.rerequested ? ` | 重新读了 ${fact.rerequested.length}/${fact.rerequested.length + nNot} 条（不再失败 ${nOk}、仍失败 ${nStill}），${fact.toastLate ? ` | 慢的那一条回后=${JSON.stringify(fact.toastLate)}` : ''} | 错误态还在=${fact.markerAfter}，点后页面报错=${(fact.pageErrorsAfter || []).length}，出错页=${fact.boundaryAfter ? JSON.stringify(fact.boundaryAfter) : '-'}${fact.polledBefore && fact.polledBefore.length ? ` | 点之前就在轮询：${fact.polledBefore.length} 条` : ''}` : ''}${fact.error ? ' | 出错：' + fact.error : ''} | ${fact.ms}ms`);
        await ctx.close();
      }
      await server.stop();
      servers.pop();
    }
  } finally {
    await killAll();
    await browser.close();
    await new Promise((resolve) => stub.close(resolve));
    out.end();
    summary.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
    if (MERGE) {
      const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);
      const byId = new Map(read(path.join(OUT, 'facts.prev.jsonl')).map((d) => [d.id, d]));
      const fresh = read(path.join(OUT, 'facts.jsonl'));
      for (const d of fresh) byId.set(d.id, d);
      fs.writeFileSync(path.join(OUT, 'facts.jsonl'), [...byId.values()].map((d) => JSON.stringify(d)).join('\n') + '\n');
      const prevS = path.join(OUT, 'summary.prev.json');
      if (fs.existsSync(prevS)) {
        const ps = JSON.parse(fs.readFileSync(prevS, 'utf8'));
        const cs = JSON.parse(fs.readFileSync(path.join(OUT, 'summary.json'), 'utf8'));
        const m = new Map(ps.scenarios.map((x) => [x.id, x]));
        for (const x of cs.scenarios) m.set(x.id, { ...x, rerunAt: cs.finishedAt });
        ps.scenarios = [...m.values()];
        ps.merged = { ids: cs.scenarios.map((x) => x.id), finishedAt: cs.finishedAt };
        fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(ps, null, 2));
      }
      console.log(`并入这一轮原有的事实：换了 ${fresh.map((d) => d.id).join('、')}；现在共 ${byId.size} 个场景`);
    }
  }
  console.log(`完成：${OUT}`);
})().catch((e) => { console.error('走查脚本失败：' + String(e.message).slice(0, 400)); process.exit(1); });
