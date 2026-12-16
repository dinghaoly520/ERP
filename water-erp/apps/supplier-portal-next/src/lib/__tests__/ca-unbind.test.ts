/**
 * 「证书与U盾」页取消 CA 证书绑定（2026-12-16）。
 *
 * 取消绑定是两步接口：先验登录密码拿到一次性凭据，再带着凭据去取消。两步串成一个函数
 * （`unbindCaBinding`），接口层由调用方传入，按行为测；绑定向导面板上的按钮、确认一步的后果说明、
 * 成功后怎么显示，用读源码守着（面板带接口与本机 U 盾，这里起不了）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { REPLACE_LEAD_IN, REPLACE_NEXT, UNBIND_CONSEQUENCE, unbindCaBinding, type CaUnbindApi } from '../ca-unbind';
import { stripComments } from './helpers/strip-comments';

/** 去掉注释：共用的那一份，紧凑输出——这个文件按代码片段数、不报行号 */
const codeOf = (src: string) => stripComments(src, { keepLines: false });
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** 源码里有没有这个文字的按钮：按钮里可以带图标，文字前后可以有空白 */
const hasButton = (code: string, label: string) =>
  new RegExp(`(?:^|[^\\u4e00-\\u9fff])${label}\\s*</button>`).test(code);
/** 这个文字的按钮有几个 */
const buttonCount = (code: string, label: string) =>
  (code.match(new RegExp(`(?:^|[^\\u4e00-\\u9fff])${label}\\s*</button>`, 'g')) ?? []).length;

/** 技术细节：地址、端口、字段名——这些不该出现在给使用者看的句子里 */
const TECHNICAL = /wss|ws:\/\/|https?:\/\/|localhost|\d{4,5}\b|端口|修订|revision|provider|credential/i;

/** 假接口：记下每次调用；哪一步要失败在这里指定 */
function makeApi(fail: { reauth?: Error; revoke?: Error } = {}) {
  const calls: Array<[string, unknown]> = [];
  const api: CaUnbindApi = {
    caReauth: async (data) => {
      calls.push(['验密码', data]);
      if (fail.reauth) throw fail.reauth;
      return { credentialProofId: 'proof-1' };
    },
    caRevokeCert: async (...args) => {
      calls.push(['取消绑定', args]);
      if (fail.revoke) throw fail.revoke;
      return undefined;
    },
  };
  return { api, calls };
}

const ARGS = { bindingId: 'bind-1', password: 'pw' };

test('先验密码、再取消绑定，两步带的是同一条绑定', async () => {
  // 会挂的改动：验密码时不告诉服务端是「取消绑定」、或不带目标绑定——拿到的凭据不能用来取消这一条
  const { api, calls } = makeApi();

  await unbindCaBinding(api, ARGS);

  assert.deepEqual(calls, [
    ['验密码', { password: 'pw', action: 'revoke', targetBindingId: 'bind-1', expectedActiveBindingId: 'bind-1' }],
    ['取消绑定', ['bind-1', 'proof-1']],
  ]);
});

test('密码没通过：不发起取消绑定，错误原样抛出', async () => {
  // 会挂的改动：验密码失败后还往下走——取消绑定那一步拿着空凭据去请求，页面显示的就不是「密码错误」
  const wrong = new Error('密码错误');
  const { api, calls } = makeApi({ reauth: wrong });

  await assert.rejects(unbindCaBinding(api, ARGS), (e) => e === wrong);

  assert.deepEqual(calls.map(([name]) => name), ['验密码']);
});

test('取消绑定那一步没成功：错误原样抛出（页面照接口给的话显示，比如有在途业务）', async () => {
  const pending = new Error('已投递且尚未开标的标书 1 份，须等开标结束后再取消绑定');
  const { api, calls } = makeApi({ revoke: pending });

  await assert.rejects(unbindCaBinding(api, ARGS), (e) => e === pending);

  assert.deepEqual(calls.map(([name]) => name), ['验密码', '取消绑定']);
});

test('接口包装：向 …/profile/cert/:id/revoke 提交，请求体只有凭据证明', () => {
  // 会挂的改动：路径写错（成了 404）；或把密码也放进这一步的请求体
  const code = codeOf(read('../api/supplier.ts'));
  const start = code.indexOf('caRevokeCert(');

  assert.ok(start >= 0, 'supplier.ts 里应有 caRevokeCert');
  // 这个方法到下一个方法之间的代码
  const end = code.indexOf('caCapabilities(', start);
  const member = code.slice(start, end > start ? end : start + 600);

  assert.match(member, /\/supplier-portal\/profile\/cert\/\$\{encodeURIComponent\(bindingId\)\}\/revoke/);
  assert.match(member, /\{ credentialProofId \}/);
  assert.doesNotMatch(member, /password/);
});

test('确认一步的后果说明：说清不能做什么、怎么恢复，不带技术细节', () => {
  assert.equal(
    UNBIND_CONSEQUENCE,
    '取消绑定后，不能使用 CA 证书登录供应商门户，也不能参与双信封投标；重新绑定后恢复。',
  );
  assert.doesNotMatch(UNBIND_CONSEQUENCE, TECHNICAL);
});

test('绑定面板：已绑定时同时有「更换证书（换绑）」和「取消绑定」', () => {
  // 会挂的改动：面板上只留换绑——手里没有另一张证书的人解不掉绑定
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));

  assert.ok(hasButton(code, '更换证书（换绑）'));
  assert.ok(hasButton(code, '取消绑定'));
});

test('绑定面板：确认一步说后果、验登录密码，走的是取消绑定那个函数；按钮是「确认取消绑定」', () => {
  // 会挂的改动：确认一步接回换绑的流程；或自己另写一遍两步接口（动作、目标绑定容易走样）
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));

  assert.ok(code.includes('UNBIND_CONSEQUENCE'));
  assert.ok(hasButton(code, '确认取消绑定'));
  assert.equal(count(code, 'unbindCaBinding(supplierApi,'), 1);
});

/** 向导源码里「取消绑定」那一段（从提交函数起，到「重试」的处理函数前） */
function unbindSubmitSource(code: string) {
  const start = code.indexOf('const submitUnbind = useCallback(async () => {');
  const end = code.indexOf('const retry = useCallback(() => {', start);
  assert.ok(start >= 0 && end > start, '应在向导里找到取消绑定那一段');
  return code.slice(start, end);
}

test('绑定面板：取消绑定发出去以后，面板上不再有能点的按钮（连点两下只发一次）', () => {
  // 会挂的改动：提交期间仍停在确认一步——第二下再验一次密码、再发一次取消，后一次被接口拒绝，
  // 面板显示「没有取消成功」而绑定其实已经取消
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const submit = unbindSubmitSource(code);
  const leaveConfirm = submit.indexOf("setStep('revoking')");
  const send = submit.indexOf('await unbindCaBinding(');

  assert.ok(leaveConfirm >= 0, '提交前应先离开确认一步');
  assert.ok(leaveConfirm < send, '先离开确认一步，再发请求');
  // 页面还没来得及重画时又被叫了一次（按住回车、程序连点两下）：同样只发一次
  const lock = submit.indexOf('revokingRef.current = true');
  assert.ok(lock >= 0 && lock < send, '发请求前先上锁');
  assert.match(submit, /\|\| revokingRef\.current\) return;/);
  // 换绑、取消绑定两个入口在提交期间也不出
  assert.ok(code.includes("step === 'unbind' || step === 'revoking'"), '两个入口在确认中、提交中都不出');
});

test('绑定面板：取消成功后出现「开始绑定」（想重新绑定不用刷新页面）', () => {
  // 会挂的改动：「开始绑定」只在刚进页面那一步出——取消成功后页面上没有重新绑定的入口
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));

  assert.ok(code.includes("(step === 'idle' || step === 'unbound') && ("), '未绑定、取消成功两种状态都要出「开始绑定」');
  assert.ok(code.includes('已取消绑定'));
});

test('绑定面板：取消绑定没成功时，显示的话与验密码那一步同一套（会话被顶下线时不说「请重试」）', () => {
  // 会挂的改动：取消绑定的失败分支自己另写一遍取话逻辑，或退回成一律「请重试」
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const submit = unbindSubmitSource(code);

  assert.match(submit, /setError\(reauthFailureText\(e, '/);
});

test('绑定面板：失败提示与上面的已绑定框之间留出间距（取消绑定被在途业务拦住时最常见）', () => {
  // 会挂的改动：失败提示去掉上边距——红框压住绿色已绑定框的下沿
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));

  assert.match(code, /bg-\[var\(--danger-soft\)\] mt-3 /);
});

test('绑定面板：取消成功后按未绑定显示并通知页面刷新；「重试」仍然只有一个', () => {
  // 会挂的改动：成功后面板还停在「已绑定」；或失败一步多出第二个「重试」按钮（登记在册的是一处）
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));

  assert.ok(count(code, 'setBound(null)') >= 1, '取消成功后应把面板置为未绑定');
  assert.ok(count(code, 'onBound?.()') >= 2, '绑定成功、取消成功都要通知页面重新取绑定状态');
  assert.equal(buttonCount(code, '重试'), 1);
});

// ── 换证书：点「更换证书（换绑）」先取消绑定、再绑定新证书（2026-12-16 晚，用户选定，设计 §5.7） ──


/** 这个文字的按钮标签上写了什么（<button 与标签收尾之间的属性；属性里有箭头函数，按花括号配对找收尾） */
function buttonTag(code: string, label: string) {
  const at = new RegExp(`(?:^|[^\\u4e00-\\u9fff])${label}\\s*</button>`).exec(code);
  assert.ok(at, `应有「${label}」按钮`);
  const open = code.lastIndexOf('<button', at.index);
  assert.ok(open >= 0, `「${label}」前面应有按钮标签`);
  let depth = 0;
  for (let i = open + '<button'.length; i < at.index; i++) {
    const ch = code[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === '>' && depth === 0) return code.slice(open + '<button'.length, i);
  }
  assert.fail(`「${label}」的按钮标签没有收尾`);
}

/** 向导里某一步的界面代码：从这一步开头（`from`）到 `until` 之前 */
function stepSource(code: string, from: string, until: string) {
  const start = code.indexOf(from);
  const end = code.indexOf(until, start);
  assert.ok(start >= 0 && end > start, `应在向导里找到从「${from}」到「${until}」这一段`);
  return code.slice(start, end);
}

/** 已绑定面板上那一排按钮（两个入口收起的那一段） */
function boundPanelButtons(code: string) {
  const start = code.indexOf('{!unbinding && (');
  const end = code.indexOf("step === 'unbound' && (", start);
  assert.ok(start >= 0 && end > start, '应在向导里找到已绑定面板上的按钮那一排');
  return code.slice(start, end);
}

test('换证书：点「更换证书（换绑）」先进取消绑定的确认一步，不再直接去验密码绑新证', () => {
  // 会挂的改动：换绑按钮接回绑定的流程（验一次密码、输 PIN 就把证书换掉）——用户以为会先让自己取消绑定
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const row = boundPanelButtons(code);

  assert.match(buttonTag(row, '更换证书（换绑）'), /onClick=\{\(\) => startUnbind\('replace'\)\}/);
  assert.match(buttonTag(row, '取消绑定'), /onClick=\{\(\) => startUnbind\('unbind'\)\}/);
  // 已绑定的时候，面板上没有直接进绑定流程的按钮
  assert.ok(!row.includes('onClick={start}'), '已绑定面板上不该有直接去绑定的按钮');
});

test('换证书：从换绑进来的确认一步，先说为什么要取消绑定，再说后果', () => {
  // 会挂的改动：从换绑进来的确认一步只有「取消绑定后不能……」——没说自己点的是「更换证书」、为什么要取消；
  // 或那句话不看来意一律出——单纯想解绑的人读到「更换证书要先取消当前绑定」莫名其妙
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const confirm = stepSource(code, "{step === 'unbind' && (", "{step === 'revoking' && (");
  const byIntent = confirm.indexOf("intent === 'replace'");
  const leadIn = confirm.indexOf('{REPLACE_LEAD_IN}');
  const consequence = confirm.indexOf('{UNBIND_CONSEQUENCE}');

  assert.ok(byIntent >= 0 && leadIn > byIntent && leadIn - byIntent < 200, '那句话跟着来意出');
  assert.ok(leadIn < consequence, '先说为什么取消，再说后果');
  assert.equal(count(confirm, 'REPLACE_LEAD_IN'), 1, '那句话只在这一处出');
});

test('换证书：为了换证书取消绑定成功后，告诉他接下来怎么做；「开始绑定」就在下面', () => {
  // 会挂的改动：取消成功后面板只有「已取消绑定」——为换证书而来的人不知道现在该点哪里；
  // 或这句话不看来意一律出——单纯解绑的人被催着重新绑定
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const unbound = stepSource(code, "step === 'unbound' && (", "{!loadingBound && !bound && (step === 'idle' || step === 'unbound') && (");

  assert.ok(unbound.includes("intent === 'replace'"), '这句话跟着来意出');
  assert.ok(unbound.indexOf('已取消绑定') < unbound.indexOf('{REPLACE_NEXT}'), '先说结果，再说接下来怎么做');
  // 这一段到「开始绑定」那一段为止：这句话和「开始绑定」之间没有别的按钮、输入框挡着
  const tail = unbound.slice(unbound.indexOf('{REPLACE_NEXT}'));
  assert.ok(tail.length > 0 && !/<button|<input/.test(tail), '这句话后面紧跟着的就是「开始绑定」');
});

test('换证书：为换证书进来被拦下后，「重试」回到的还是带着那句话的确认一步', () => {
  // 会挂的改动：「重试」一律按单纯取消绑定处理——那一句「更换证书要先取消当前绑定」不见了，
  // 或者干脆回到验密码去绑新证（绑定还在，又被同证拦下）
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const retry = stepSource(code, 'const retry = useCallback(() => {', '}, [');

  assert.match(retry, /intent === 'bind'\) start\(\)/);
  assert.match(retry, /startUnbind\(intent\)/);
});

test('换证书：两句话的字面，不带技术细节', () => {
  // 会挂的改动：改了措辞——「为什么要取消」「接下来做什么」两件事说丢一件，或者把字段名、地址写进句子
  assert.equal(REPLACE_LEAD_IN, '更换证书要先取消当前绑定，取消后再绑定新的 CA 证书。');
  assert.equal(REPLACE_NEXT, '可以绑定新的 CA 证书了——请插入要绑定的 U盾，再点「开始绑定」。');
  assert.doesNotMatch(REPLACE_LEAD_IN + REPLACE_NEXT, TECHNICAL);
});

test('换证书：页面只在没绑定的时候出「开始绑定」，绑定那一步恒按「当前没有绑定」提交', () => {
  // 会挂的改动：绑定那一步又带上页面原先看到的旧绑定编号——等于回到一步换绑，换证书的人又能不取消直接换
  const code = codeOf(read('../../components/ca-binding-wizard.tsx'));
  const start = code.indexOf('await supplierApi.caBind({');
  const end = code.indexOf('});', start);
  assert.ok(start >= 0 && end > start, '应在向导里找到提交绑定那一段');
  const bind = code.slice(start, end);

  assert.ok(bind.includes('expectedActiveBindingId: null'));
  assert.ok(!bind.includes('bound?.id'), '不再拿页面原先看到的绑定编号');
  assert.match(buttonTag(code, '开始绑定'), /onClick=\{start\}/);
});
