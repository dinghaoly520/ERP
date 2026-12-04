// 136n 走查（第二版）：五个门户起在隔离工作区里（备用端口），接口一律落到本脚本里的桩上。
// 不登录、不写库、不带真实令牌、不读密钥：
//  - 页面闸在服务端要验的那几个接口（/api/auth/me 等，下面叫「框架接口」）由桩回应答，账号是走查用的假账号；
//  - 其余读取按场景回 500（制造错误态）或空数据；点按钮以后按场景改成不再失败，看页面有没有重新读、错误态有没有走；
//  - 非 GET 一律拦下记账（桩不会转发任何请求，真实接口一个包都收不到）；浏览器也拦住一切发往真实端口的请求。
// 用法：node /tmp/136n/walk2.cjs --round before|pre [--only 门户,门户] [--ids 编号,编号] [--shots] [--merge（只重跑几个场景时并回原有事实）]
//   round=before：隔离工作区的五个门户源码临时换回改之前的（在跑这条命令以前用 git checkout 换好，跑完换回来）
//   round=pre：隔离工作区里改完以后的源码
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
if (!['before', 'pre'].includes(ROUND)) { console.error('--round 只认 before / pre'); process.exit(2); }

const APPS = '/home/asus/桌面/ERP/.worktrees/136n-portals/water-erp/apps';
const DIR = { public: 'public-portal', web: 'web', expert: 'expert-portal', bid: 'bid-portal', mobile: 'mobile-portal' };
const PORT = { public: 3102, web: 3105, expert: 3106, bid: 3107, mobile: 3111 };
const STUB_PORT = 4137;
const OUT = `/tmp/136n/logs/walk2-${ROUND}`;
const SHOT_DIR = `/tmp/136n/shots2-${ROUND}`;
const COOKIE = { web: ['token_web', 'placeholder'], expert: ['token_expert', 'placeholder'], bid: ['token_bid', 'placeholder'] };

// ── 走查用的假账号（/api/auth/me 的应答，形状与接口的 me() 一致；姓名、账号都是编的）──────────
const base = { email: null, phone: null, officeLocation: null, companyId: 'co-walk', company: '走查公司', avatar: null, isActive: true, isFrozen: false, isTempExpert: false, createdAt: '2026-01-01T00:00:00.000Z', department: null };
const USERS = {
  staff: { ...base, id: 'walk-staff', username: 'Swhi-CGZX-05', displayName: '走查·采购中心员工', role: 'staff' },
  leader: { ...base, id: 'walk-leader', username: 'Swhi-CGZX-01', displayName: '走查·采购中心领导', role: 'leader' },
  admin: { ...base, id: 'walk-admin', username: 'Swhi-CGZX-admin', displayName: '走查·管理员', role: 'admin' },
  host: { ...base, id: 'walk-host', username: 'walk-host', displayName: '走查·主持人', role: 'bid_host' },
  expert: { ...base, id: 'walk-expert', username: 'walk-expert', displayName: '走查·评标专家', role: 'bid_expert' },
  // 归档的那一份把这里的手机号换成了占位：移动驾驶舱的页面闸只认白名单里的账号（管理员和三个手机号，见仓库根 CLAUDE.md），
  // 走查用其中「系统管理员」那一个的号码。这个 cookie 是走查脚本自己拼的假令牌，没有签名，过不了接口。
  mobile: { ...base, id: 'walk-mobile', username: '<白名单里系统管理员的手机号>', displayName: '走查·系统管理员', role: 'admin' },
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
const PROJECT_OK = { '/bid/projects/walk-project-id$': BID_PROJECT };
const SCENARIOS = [
  // 信息门户（匿名）
  S('P1', 'public', '/announcements', { marker: '公告加载失败' }),
  S('P2', 'public', '/', { marker: '公告加载失败', full: true, dump: true }),
  // 采购管理工作台
  S('W1', 'web', '/admin/compliance-rules', { as: 'admin', marker: M, ok: { '/stage-compliance/stages$': ['WALK_STAGE'] }, recover: { '/stage-compliance/rules': { source: 'builtin', rows: [] } } }),
  S('W2', 'web', '/admin/health', { as: 'admin', marker: M, recover: { '/system-config/health$': HEALTH } }),
  S('W2b', 'web', '/admin/health?tab=log', { as: 'admin', failAll: false, fail: ['\\/operation-log'], ok: { '/system-config/health$': HEALTH }, marker: M, recover: { '/operation-log': OPLOG } }),
  S('W3', 'web', '/expert/walk-expert-id', { marker: '专家详情加载失败', recover: { '/expert-admin/walk-expert-id$': EXPERT } }),
  S('W3b', 'web', '/expert/walk-expert-id?tab=portrait', { ok: { '/expert-admin/walk-expert-id$': EXPERT }, marker: '加载画像数据失败', recover: { '/portrait$': PORTRAIT, '/evaluations$': [], '/violations': [] } }),
  S('W3c', 'web', '/expert/walk-expert-id?tab=evaluations', { ok: { '/expert-admin/walk-expert-id$': EXPERT }, marker: '加载失败，(?:请)?点击', recover: { '/evaluations$': [] } }),
  S('W4', 'web', '/expert/ranking', { marker: '排名数据加载失败' }),
  S('W5', 'web', '/expert/repository', { marker: '专家列表加载失败' }),
  S('W6', 'web', '/expert/statistics', { marker: '统计数据加载失败', recover: { '/expert-admin/statistics': STATS } }),
  S('W7', 'web', '/procurements', { as: 'leader', marker: M, recover: { '/procurements/methods': [], '/api/procurements\\?': LIST } }),
  S('W8', 'web', '/supplier/dashboard', { marker: '部分数据加载失败', recoverAll: false }),
  S('W9', 'web', '/supplier/repository', { marker: '加载失败', recover: { '/supplier/list\\?': SUP_LIST } }),
  S('W10', 'web', '/dashboard', { as: 'leader', marker: '加载失败', recoverAll: false }),
  S('W11', 'web', '/profile', { marker: '无法加载账号信息', reload: true, recover: { '/auth/departments': [] } }),
  S('W12', 'web', '/progress', { as: 'leader', marker: M, recover: { '/progress/stats': PROG_STATS } }),
  S('W13', 'web', '/supplier/walk-supplier-id?tab=participation', { ok: { '/api/supplier/walk-supplier-id$': SUPPLIER }, marker: '参与情况加载失败', recover: { '/participation': PARTICIPATION } }),
  S('W14', 'web', '/expert/repository', { ok: { '/api/expert-admin\\?': { items: [EXPERT_ROW], total: 1, page: 1, pageSize: 20 } }, steps: [['click', '履职评价']], marker: M, within: '[role="dialog"]', recover: { '/evaluation-projects': [] } }),
  // 专家门户
  S('E1', 'expert', '/invitation/walk-invite-id', { marker: '失败' }),
  S('E2', 'expert', '/evaluate/walk-project-id', { marker: '加载失败' }),
  S('E3', 'expert', '/tablet/evaluate/walk-project-id', { viewport: 'tablet', marker: '加载失败' }),
  // 外壳进页面后自己还会再试三次（失败后 3、6、9 秒各一次；每次等 3 秒才回），最后一次在 27–30 秒之间——等到 33 秒以后再点，
  // 点的这一次才是唯一一次重新读，点之前的那张截图上按钮也已经是闲着的「刷新」
  S('E4', 'expert', '/', { authFail: true, hold: 3000, steps: [['wait', 33000]], marker: '身份验证失败' }),
  S('E5', 'expert', '/tablet', { viewport: 'tablet', authFail: true, hold: 3000, steps: [['wait', 33000]], marker: '身份验证失败' }),
  // 开评标管理端
  S('B1', 'bid', '/bid', { marker: '开标任务加载失败' }),
  S('B1b', 'bid', '/bid', { failAll: false, ok: { '/bid/projects/dashboard$': { projects: [] } }, recover: { '/bid/projects/dashboard$': { projects: [] } }, steps: [['wait', 3000], ['fail'], ['click', 'button[aria-label="刷新"]'], ['marker', '数据刷新失败']], marker: '数据刷新失败' }),
  S('B3', 'bid', '/bid/archive', { marker: '归档项目加载失败' }),
  S('B6a', 'bid', '/bid/project/walk-project-id?tab=evaluate', { ok: PROJECT_OK, marker: '澄清记录获取失败', recover: { '/clarifications': [] } }),
  // 评标室口令条挂在身份核验矩阵里（要有至少一名专家才出得来）
  S('B6b', 'bid', '/bid/project/walk-project-id?tab=evaluate', { ok: { ...PROJECT_OK, '/expert-verification$': VERIFY }, marker: '加载失败 · ', pick: '加载失败 · ', recover: { '/room-code': ROOMCODE } }),
  S('B7', 'bid', '/bid/project/walk-project-id?tab=signing', { ok: PROJECT_OK, marker: M, recover: { '/sign-packet': SIGN } }),
  S('B8', 'bid', '/bid/project/walk-project-id?tab=evaluate', { ok: { '/bid/projects/walk-project-id$': [] }, marker: '页面加载失败', recoverAll: false }),
  // 移动驾驶舱（页面闸只认令牌里的账号，桩不验签：cookie 里放一个编的令牌，账号是白名单里的那个）
  S('M1', 'mobile', '/chat', { steps: [['click', '历史']], marker: '历史会话加载失败' }),
  S('M2a', 'mobile', '/', { marker: M }),
  S('M2b', 'mobile', '/ledger', { marker: M }),
  S('M2c', 'mobile', '/progress', { marker: M }),
];

// ── 桩接口 ──────────────────────────────────────────────────────
const st = { phase: 'load', rule: { failAll: true, fail: [], ok: [], recover: null, recoverAll: true, user: 'staff', authFail: false, hold: 0 }, calls: [], writes: [], hdr: [] };
const FRAMEWORK = [
  [/^\/api\/auth\/me$/, () => null], // 应答在下面按场景定
  [/^\/api\/auth\/heartbeat/, () => ({ ok: true })],
  [/^\/api\/user-settings/, () => ({})],
  // 联系方式已确认过（contactConfirmedAt 有值）——否则外壳会在登录态出来以后盖一个「确认联系方式」的弹窗，把提示条挡住
  [/^\/api\/(auth|expert\/profile)\/contact-check/, () => ({ needContact: false, phone: '', email: '', displayName: '走查·评标专家', contactConfirmedAt: '2026-01-01T00:00:00.000Z' })],
  [/^\/api\/time$/, () => ({ now: Date.now() })],
];
const failBody = (p) => ({ statusCode: 500, code: 'WALK_STUB_FAIL', error: M, timestamp: new Date().toISOString(), path: p });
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
  const fw = FRAMEWORK.find(([re]) => re.test(u.pathname));
  if (fw) {
    how = 'framework';
    const browser = fromBrowser(req);
    if (DEBUG && /auth\/me$/.test(u.pathname)) st.hdr.push({ phase: st.phase, browser, ua: String(req.headers['user-agent'] || '').slice(0, 60), sfm: req.headers['sec-fetch-mode'] || null, sfs: req.headers['sec-fetch-site'] || null, referer: req.headers['referer'] || null, xp: req.headers['x-portal'] || null, accept: req.headers['accept'] || null });
    if (/auth\/me$/.test(u.pathname)) {
      payload = USERS[st.rule.user];
      // hold：浏览器发来的这一条一律慢这么多毫秒才回（进页面时失败的那几次、点了以后成功的那一次都慢），好看见「…中」的忙碌文字
      if (st.rule.hold && browser) holdMs = st.rule.hold;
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
    for (const portal of ['public', 'web', 'expert', 'bid', 'mobile']) {
      const list = SCENARIOS.filter((sc) => sc.portal === portal && (!ONLY.length || ONLY.includes(portal)) && (!IDS.length || IDS.includes(sc.id)));
      if (!list.length) continue;
      const server = await startPortal(portal);
      servers.push(server);
      for (const sc of list) {
        const userKey = sc.as || (portal === 'web' ? 'staff' : portal === 'bid' ? 'host' : 'expert');
        st.phase = 'load';
        st.rule = { failAll: sc.failAll !== false, fail: (sc.fail || []).map((r) => new RegExp(r)), ok: Object.entries(sc.ok || {}).map(([r, v]) => [new RegExp(r), v]), recover: sc.recover ? Object.entries(sc.recover).map(([r, v]) => [new RegExp(r), v]) : null, recoverAll: sc.recoverAll !== false && !sc.recover, user: portal === 'mobile' ? 'mobile' : userKey, authFail: !!sc.authFail, hold: sc.hold || 0 };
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
            if (sc.hold) { await sleep(700); fact.labelDuringClick = await el.evaluate((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => null); fact.shotDuring = await shot('-during-click'); }
            const waitMs = sc.reload ? 9000 : (sc.hold || 0) + 5000;
            await sleep(waitMs);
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
        log(`${sc.path} → ${fact.finalUrl ?? ''} | 错误态出现=${fact.markerShown} | 点前：${labels || '（没有三种叫法的按钮）'} | 点了：${fact.clickedLabel ?? '没点'}${fact.rerequested ? ` | 重新读了 ${fact.rerequested.length}/${fact.rerequested.length + nNot} 条（不再失败 ${nOk}、仍失败 ${nStill}），错误态还在=${fact.markerAfter}，点后页面报错=${(fact.pageErrorsAfter || []).length}，出错页=${fact.boundaryAfter ? JSON.stringify(fact.boundaryAfter) : '-'}${fact.polledBefore && fact.polledBefore.length ? ` | 点之前就在轮询：${fact.polledBefore.length} 条` : ''}` : ''}${fact.error ? ' | 出错：' + fact.error : ''} | ${fact.ms}ms`);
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
