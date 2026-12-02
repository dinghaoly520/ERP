/**
 * 投标相关页面的说明性语句精简（2026-12-02 用户裁定「全修」，本地票 136l）。
 * 136a 验收时扫出同一类毛病：一句话里叠了几截解释，或同一件事说了两遍。改法是用户看过的那张表
 * （`docs/bugs/2026-12-01-复激活/evidence/136a/README.md` 第七节）。
 * 有分支的那一条（提交前检查未通过的提示）抽成纯函数按行为测；其余是写死的句子——页面带路由和接口，
 * 跑不了行为测试，用「读源码、按代码行断言」守着：新说法在、接在哪一处也对，旧的解释性分句不在。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { preflightFailTitle } from '../submit-preflight-copy';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** 去掉注释：块注释（含 JSX 注释）与整行的 // 注释——注释里留着一句旧说法不算数 */
const stripComments = (src: string) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');
/** 连续空白并成一个空格——断言不受缩进影响 */
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, ' ');

const submit = flatOf(read('../../app/(main)/bids/[id]/submit/page.tsx'));
const detail = flatOf(read('../../app/(main)/bids/[id]/page.tsx'));
const quote = flatOf(read('../../app/(main)/bids/[id]/round-quote/page.tsx'));

/** 检查表里靠重新填写能解决的必填项（与提交页里那份名单一致，下面有断言） */
const FIXABLE = new Set(['投标报价', '交货工期', '完整标书文件', '拆分标书文件', '投标保证金凭证']);

// ── 提交前检查未通过的提示：有分支，按行为测 ──

test('提交前检查未通过：都是能靠重新填写解决的——只点名是哪几项', () => {
  assert.equal(
    preflightFailTitle({ failedLabels: ['交货工期', '完整标书文件'], fixableLabels: FIXABLE, hasOptionalFailed: false }),
    '以下必填项未通过：交货工期、完整标书文件。',
  );
});

test('提交前检查未通过：有没通过的选填项——照旧说明橙色行不拦截', () => {
  assert.equal(
    preflightFailTitle({ failedLabels: ['交货工期'], fixableLabels: FIXABLE, hasOptionalFailed: true }),
    '以下必填项未通过：交货工期；橙色行为选填项，不拦截提交。',
  );
});

test('提交前检查未通过：截止已过——点名是哪一项、为什么，不说「请完善」', () => {
  assert.equal(
    preflightFailTitle({ failedLabels: ['投标截止', '交货工期'], fixableLabels: FIXABLE, hasOptionalFailed: false }),
    '以下必填项未通过：投标截止、交货工期；投标截止时间已过，重新填写无法解决。',
  );
});

test('提交前检查未通过：资质未通过与截止已过同时出现——两样原因都点名，顺序跟着检查表', () => {
  assert.equal(
    preflightFailTitle({ failedLabels: ['供应商资质', '投标截止'], fixableLabels: FIXABLE, hasOptionalFailed: true }),
    '以下必填项未通过：供应商资质、投标截止；供应商资质未通过审核、投标截止时间已过，重新填写无法解决；橙色行为选填项，不拦截提交。',
  );
});

test('提交前检查未通过：名单外的必填项算不可修复，照实说是哪一项', () => {
  assert.equal(
    preflightFailTitle({ failedLabels: ['新加的一项'], fixableLabels: FIXABLE, hasOptionalFailed: false }),
    '以下必填项未通过：新加的一项；「新加的一项」无法通过重新填写解决。',
  );
});

// ── 页面接线：读源码、按代码行断言 ──

test('提交页·提交前检查：没通过出红条（取自纯函数、入参接线固定），通过出绿条；两条的说法与顺序按代码行断言', () => {
  // 两头各带一个锚点：前面紧挨着检查表的收尾（</div>），后面紧挨着弹窗的收尾（</SpDialog>）——
  // 红条绿条是弹窗里检查表下面的一块，整段挪到页面上别处就不算
  assert.ok(
    submit.includes(
      '</div> {!canConfirm'
      + ' ? <BAlert type="error" className="mt-4" title={preflightFailTitle({ failedLabels: failedRequiredLabels, fixableLabels: PREFLIGHT_FIXABLE, hasOptionalFailed: preflightItems.some((i) => !i.ok && !i.required) })} />'
      + ' : <BAlert type="success" className="mt-4" title="检查通过。确认后需输入 U盾 PIN，期间请勿关闭页面" /> }'
      + ' </SpDialog>',
    ),
    '红条取自 preflightFailTitle（没通过的必填项、能修复的名单、有没有没通过的选填项都如实传入）；绿条去掉了「随后开始双层加密与盾签名」',
  );
  // 绿条那一行行尾有一条 copy-lint-allow 注释（提示条的 title 是页面上看得见的正文，被当成悬浮提示是误报）——
  // 上面钉串里「/> }」中间那个空格就是它被剥掉以后留下的；注释没了，那条规则会重新报这一行。
  // 这一条对着没剥注释的原文断言
  assert.ok(
    read('../../app/(main)/bids/[id]/submit/page.tsx').includes(
      'title="检查通过。确认后需输入 U盾 PIN，期间请勿关闭页面" /> /* copy-lint-allow: BAlert 的 title 是提示条正文、页面上直接看得见，不是悬浮提示 */}',
    ),
    '绿条那一行带着文案闸的豁免注释，理由写的是它为什么不算悬浮提示',
  );
  // 「能修复」的名单：截止与资质不在里面，所以会被当作不可修复点名
  assert.ok(
    submit.includes('const PREFLIGHT_FIXABLE = new Set(["投标报价", "交货工期", "完整标书文件", "拆分标书文件", "投标保证金凭证"]);'),
    '能修复的名单按代码行断言',
  );
  for (const old of ['存在未通过的必填项', '请完善后重新提交', '请检查以上必填项', '随后开始双层加密与盾签名']) {
    assert.ok(!submit.includes(old), `旧说法不得回来：${old}`);
  }
});

test('提交页·截止提示条：只在可投递时出，只留时间，去掉「请在截止前完成提交」', () => {
  assert.ok(
    submit.includes(
      '{canSubmit && !isSubmitted && ('
      + ' <BAlert type="warning" className="mb-5" title={`投标截止：${project.deadline ? dayjs(project.deadline).format("YYYY年MM月DD日 HH:mm") : "--"}`} />'
      + ' )}',
    ),
    '出现条件不变；时间与格式都不变，只去掉后面那半句',
  );
  assert.ok(!submit.includes('请在截止前完成提交'));
});

test('提交页·「正式提交标书」的悬浮提示：只说提交时要输 PIN', () => {
  assert.ok(
    submit.includes('disabled={!sccaCtx} onClick={() => setSubmitDialogVisible(true)} title="提交时需输入 U盾 PIN"'),
    '这句挂在那颗提交按钮上（与它的禁用条件、点击处理同一颗）',
  );
  assert.ok(!submit.includes('标书文件由贵司 U盾双层加密，开标时由贵司解密'));
});

test('提交页·拆分文件的提示：只说取第一个、多份要合并', () => {
  assert.ok(
    submit.includes('? " · 每类仅取第一个文件，多份请合并" : " · 每类仅取第一个文件"}'),
    '选后、选前两种说法按代码行断言',
  );
  assert.ok(!submit.includes('参与评审与密封'));
  assert.ok(!submit.includes('每类仅第一个文件参检'));
});

test('详情页·投递回执核验的说明：已签署、未签署各一句，去掉「供完整性核验」「任何改动都会导致验签失败」「供核对」', () => {
  assert.ok(
    detail.includes(
      '{submission.receiptSignature ? "以下为投递回执的存档原文（已由贵司 U盾签名）：" : "以下为按平台记录重建的回执内容（尚未签署）："}',
    ),
    '已签署说存档原文，未签署说重建的内容——两句与先后顺序按代码行断言',
  );
  for (const old of ['任何改动都会导致验签失败', '供完整性核验', '，供核对']) {
    assert.ok(!detail.includes(old), `旧说法不得回来：${old}`);
  }
});

test('详情页·回执获取失败：未绑定时说原因，去掉「此操作无法通过重试解决」，下一步由跟在后面的按钮说', () => {
  assert.ok(
    detail.includes(
      'payloadFailed === "unbound" ? ( <div className="!whitespace-normal"> <div>回执获取失败：尚未绑定 U盾 数字证书。</div>',
    ),
    '这句挂在「未绑定」那个分支上',
  );
  assert.ok(
    detail.includes('<SpButton variant="primary" icon={KeyRound} onClick={() => router.push("/profile/ukey")}> 去绑定 U盾 </SpButton>'),
    '「去绑定 U盾」按钮还在',
  );
  assert.ok(!detail.includes('此操作无法通过重试解决'));
});

test('多轮报价页：「提交后不可修改」只在确认弹窗里说一次，页内那条警示条删掉；截止那条不受影响', () => {
  assert.ok(quote.includes('message: `请确认您的报价金额：'), '确认弹窗还在');
  assert.ok(quote.includes('提交后不可修改，请确保价格准确无误。'), '确认弹窗里的提醒一字未改');
  assert.ok(!quote.includes('请仔细核对金额后再提交'));
  assert.ok(
    quote.includes('{deadlinePassed && ( <div className="rq-alert rq-alert--warning mb-4"> <AlertTriangle size={16} className="shrink-0" /> <span className="text-sm">本轮报价已截止（'),
    '截止那条警示条按代码行断言',
  );
});
