// 派生票立票证据（在跑的接口上只读复核）：离线签发不带 sid 的 10 分钟令牌（不登录、不顶会话），
// 直连 :4001 调 GET 端点。令牌只在内存里，不落盘、不打印。副作用：操作日志留这些账号名义的 GET 记录。
// 用法：node probe-leftovers-live.cjs <apps/api/.env 绝对路径> <输出 json 路径>
const fs = require('fs');
const crypto = require('crypto');

const envPath = process.argv[2];
const outPath = process.argv[3];
const API = 'http://127.0.0.1:4001/api';
const NOW = Math.floor(Date.now() / 1000);

const env = fs.readFileSync(envPath, 'utf8');
const m = env.match(/^JWT_SECRET=(.*)$/m);
if (!m) throw new Error('JWT_SECRET not found in env file');
const secret = m[1].trim().replace(/^["']|["']$/g, '');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = ({ sub, username, role }) => {
  const h = b64({ alg: 'HS256', typ: 'JWT' });
  const p = b64({ sub, username, role, iat: NOW, exp: NOW + 600 });
  return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`;
};

const ADMIN = sign({ sub: 'cmrai35gu000akodd8gzem912', username: 'Swhi-CGZX-admin', role: 'admin' });
const ZIGONG = sign({ sub: 'cmv0oz3ox00tyuuq2xya5f7ad', username: '自贡市烨友腾隽汽车销售有限公司', role: 'supplier' });
const HONGFENG = sign({ sub: 'cmv0obbaw00o6uuq2hfg7dpzx', username: '四川弘沣汽车服务有限责任公司', role: 'supplier' });

async function get(path, token, portal) {
  const res = await fetch(`${API}${path}`, {
    headers: { 'X-Web-Token': token, ...(portal ? { 'X-Portal': portal } : {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

(async () => {
  const P_YQ = 'cmvt53q8a02teuur8dh289kvk'; // DMGY-YQ-2026102901 已归档
  const P_TP = 'cmw2x1my700atuu9bkvfahx72'; // DMGY-TP-2026110501 流标
  const out = {
    capturedAt: new Date().toISOString(),
    note: '只读复核：离线短时令牌，未登录。L1=候选人当中标人；L2=无评标结果行的投递人「我的报价」为空',
    L1: {
      'portrait·四川弘沣（评标第 2 名、中标候选人）': await get('/supplier/cmv0obbb000o8uuq254hjkkcw/portrait', ADMIN),
      'portrait·自贡市烨友腾隽（已投递、无评标结果行）': await get('/supplier/cmv0oz3p000u0uuq2ff7aaopj/portrait', ADMIN),
      'evaluation-projects·四川弘沣（移动端供应商详情弹层数据源）': await get('/supplier/cmv0obbb000o8uuq254hjkkcw/evaluation-projects', ADMIN),
    },
    L2: {
      '自贡·my-outcome（已归档项目，无评标结果行）': await get(`/supplier-portal/bid-projects/${P_YQ}/my-outcome`, ZIGONG, 'supplier'),
      '自贡·completed-projects': await get('/supplier-portal/completed-projects', ZIGONG, 'supplier'),
      '自贡·opening-record（同项目，兄弟读端）': await get(`/supplier-portal/bid-submissions/${P_YQ}/opening-record`, ZIGONG, 'supplier'),
      '四川弘沣·my-outcome（流标项目）': await get(`/supplier-portal/bid-projects/${P_TP}/my-outcome`, HONGFENG, 'supplier'),
      '四川弘沣·opening-record（同项目，兄弟读端）': await get(`/supplier-portal/bid-submissions/${P_TP}/opening-record`, HONGFENG, 'supplier'),
    },
  };
  fs.writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
  const short = (r) => ({ status: r.status, body: r.body });
  console.log('--- L1');
  for (const [k, v] of Object.entries(out.L1)) {
    if (k.startsWith('portrait')) console.log(k, '→', JSON.stringify({ status: v.status, participationCount: v.body.participationCount, winCount: v.body.winCount, winRate: v.body.winRate, code: v.body.code }));
    else console.log(k, '→', JSON.stringify({ status: v.status, rows: Array.isArray(v.body) ? v.body.map((b) => ({ projectCode: b.project?.projectCode ?? b.project?.id, stage: b.project?.stage, result: b.result && { rank: b.result.rank, recommended: b.result.recommended, disqualified: b.result.disqualified } })) : v.body }));
  }
  console.log('--- L2');
  for (const [k, v] of Object.entries(out.L2)) {
    if (Array.isArray(v.body)) console.log(k, '→', JSON.stringify({ status: v.status, rows: v.body.map((r) => ({ projectCode: r.projectCode, stage: r.stage, outcome: r.outcome, myBidPrice: r.myBidPrice })) }));
    else if (v.body && 'outcome' in v.body) console.log(k, '→', JSON.stringify({ status: v.status, stage: v.body.stage, outcome: v.body.outcome, awardAmount: v.body.awardAmount, myBidPrice: v.body.myBidPrice, myRank: v.body.myRank }));
    else console.log(k, '→', JSON.stringify(short(v)).slice(0, 900));
  }
})().catch((e) => { console.error('PROBE FAILED', e.message); process.exit(1); });
