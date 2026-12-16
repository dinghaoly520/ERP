/**
 * 投标相关页面的说明性语句精简（2026-12-02 用户裁定「全修」，本地票 136l）。
 * 136a 验收时扫出同一类毛病：一句话里叠了几截解释，或同一件事说了两遍。改法是用户看过的那张表
 * （`docs/bugs/2026-12-01-复激活/evidence/136a/README.md` 第七节）。
 * 有分支的那一条（提交前检查未通过的提示）抽成纯函数按行为测；其余是写死的句子——页面带路由和接口，
 * 跑不了行为测试，用「读源码、按代码行断言」守着：新说法在、接在哪一处也对，旧的解释性分句不在。
 * 2026-12-02 评审后补：句子「长什么样」与「挂在哪、紧挨着谁」一起钉——只钉句子的话，挪了位置、
 * 换了挂载条件用例都不会红；检查表与两张名单分处三地，另有一条互相对账的用例。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { preflightFailTitle } from '../submit-preflight-copy';
import { stripComments } from './helpers/strip-comments';

const SUBMIT_PAGE = '../../app/(main)/bids/[id]/submit/page.tsx';
const DETAIL_PAGE = '../../app/(main)/bids/[id]/page.tsx';
const QUOTE_PAGE = '../../app/(main)/bids/[id]/round-quote/page.tsx';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** 去掉注释（共用的那一份）、连续空白并成一个空格——注释里留着一句旧说法不算数，断言不受缩进影响 */
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, ' ');

const submit = flatOf(read(SUBMIT_PAGE));
const detail = flatOf(read(DETAIL_PAGE));
const quote = flatOf(read(QUOTE_PAGE));

/** 检查表里靠重新填写能解决的必填项（与提交页检查表静态项一致，下面有断言）——文件名按方式取词：招标=标书、其余=响应文件 */
const FIXABLE = new Set(['投标报价', '交货工期', '完整标书文件', '拆分标书文件', '完整响应文件', '拆分响应文件', '投标保证金凭证']);

/**
 * 从提交页源码里读出静态检查表项：每一项的名字、是不是必填、是不是可修复。
 * 动态附加唱标项（label: f.label）运行时展开且统一 fixable: true，不计入静态字面量集合。
 */
const readChecklist = (raw: string) => {
  const body = raw.slice(raw.indexOf('const preflightItems = (() => {'), raw.indexOf('const canConfirm = '));
  const required = new Set<string>();
  const optional = new Set<string>();
  const fixableRequired = new Set<string>();
  for (const chunk of body.split('label:').slice(1)) {
    const expr = chunk.slice(0, chunk.indexOf(', detail:')).replace(/===\s*"[^"]*"/g, '');
    const flagAt = chunk.indexOf('required:');
    assert.ok(flagAt >= 0, `检查表这一项没写是不是必填：${chunk.slice(0, 40)}`);
    const isReq = /required:\s*true/.test(chunk.slice(flagAt, flagAt + 'required: true'.length));
    const fixAt = chunk.indexOf('fixable:');
    assert.ok(fixAt >= 0, `检查表这一项没写 fixable：${chunk.slice(0, 60)}`);
    const isFixable = /fixable:\s*true/.test(chunk.slice(fixAt, fixAt + 'fixable: true'.length));
    const target = isReq ? required : optional;
    for (const m of expr.matchAll(/"([^"]+)"/g)) {
      target.add(m[1]);
      if (isReq && isFixable) fixableRequired.add(m[1]);
    }
  }
  return { required, optional, fixableRequired };
};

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

test('提交前检查未通过：名单外的项与有现成原因的项同时出现——名单外那句跟在点名后面，不插到原因前面', () => {
  assert.equal(
    preflightFailTitle({ failedLabels: ['新加的一项', '投标截止'], fixableLabels: FIXABLE, hasOptionalFailed: false }),
    '以下必填项未通过：新加的一项、投标截止；「新加的一项」无法通过重新填写解决；投标截止时间已过，重新填写无法解决。',
  );
  assert.equal(
    preflightFailTitle({ failedLabels: ['投标截止', '新加的一项'], fixableLabels: FIXABLE, hasOptionalFailed: false }),
    '以下必填项未通过：投标截止、新加的一项；「新加的一项」无法通过重新填写解决；投标截止时间已过，重新填写无法解决。',
  );
});

test('提交前检查未通过：按 failedItems 逐项 fixable 判定，动态附加项（即使与法定项同名）不误报不可修复', () => {
  assert.equal(
    preflightFailTitle({
      failedItems: [
        { label: '项目经理', fixable: true },
        { label: '投标截止', fixable: true },
      ],
      hasOptionalFailed: false,
    }),
    '以下必填项未通过：项目经理、投标截止。',
  );
  assert.equal(
    preflightFailTitle({
      failedItems: [
        { label: '项目经理', fixable: true },
        { label: '投标截止', fixable: false },
      ],
      hasOptionalFailed: true,
    }),
    '以下必填项未通过：项目经理、投标截止；投标截止时间已过，重新填写无法解决；橙色行为选填项，不拦截提交。',
  );
});

// ── 页面接线：读源码、按代码行断言 ──

test('提交页·提交前检查：没通过出红条（取自纯函数、入参接线固定），通过出绿条；两条的说法与顺序按代码行断言', () => {
  // 两头各带一个锚点：前面紧挨着检查表的收尾（</div>），后面紧挨着弹窗的收尾（</SpDialog>）——
  // 红条绿条是弹窗里检查表下面的一块，整段挪到页面上别处就不算
  assert.ok(
    submit.includes(
      '</div> {!canConfirm'
      + ' ? <BAlert type="error" className="mt-4" title={preflightFailTitle({ failedItems: failedRequiredItems, hasOptionalFailed: preflightItems.some((i) => !i.ok && !i.required) })} />'
      + ' : <BAlert type="success" className="mt-4" title="检查通过。确认后需输入 U盾 PIN，期间请勿关闭页面" /> }'
      + ' </SpDialog>',
    ),
    '红条取自 preflightFailTitle（没通过的必填项逐项带 fixable 标记、有没有没通过的选填项都如实传入）；绿条去掉了「随后开始双层加密与盾签名」',
  );
  // 绿条那一行行尾有一条 copy-lint-allow 注释（提示条的 title 是页面上看得见的正文，被当成悬浮提示是误报）——
  // 上面钉串里「/> }」中间那个空格就是它被剥掉以后留下的；注释没了，那条规则会重新报这一行。
  // 这一条对着没剥注释的原文断言
  assert.ok(
    read(SUBMIT_PAGE).includes(
      'title="检查通过。确认后需输入 U盾 PIN，期间请勿关闭页面" /> /* copy-lint-allow: BAlert 的 title 是提示条正文、页面上直接看得见，不是悬浮提示 */}',
    ),
    '绿条那一行带着文案闸的豁免注释，理由写的是它为什么不算悬浮提示',
  );
  // 红条点名的是哪几项：只取「必填、且没通过」的行，保留 label 与 fixable——选填的橙色行不会被点成必填
  assert.ok(
    submit.includes('const failedRequiredItems = preflightItems .filter((i) => i.required && !i.ok) .map(({ label, fixable }) => ({ label, fixable }));'),
    '没通过的必填项怎么算出来的，按代码行断言',
  );

  for (const old of ['存在未通过的必填项', '请完善后重新提交', '请检查以上必填项', '随后开始双层加密与盾签名']) {
    assert.ok(!submit.includes(old), `旧说法不得回来：${old}`);
  }
});

test('提交页·检查表与两张名单对得上：必填项要么靠重新填写能解决、要么有现成的原因；选填项不进能修复的名单', () => {
  // 检查表自带 fixable 标记，静态必填项中 fixable=true 的集合须与 FIXABLE 一致，fixable=false 的项在原因表里都有现成原因
  const raw = read(SUBMIT_PAGE);
  const { required, optional, fixableRequired } = readChecklist(raw);
  // 解析读空了，下面每一条都会空过——先钉住它确实读到了检查表
  assert.ok(
    required.has('供应商资质') && required.has('投标截止') && optional.has('质量承诺'),
    '检查表读得出来',
  );
  assert.deepEqual(fixableRequired, FIXABLE, '页面检查表里标为 fixable 的静态必填项与 FIXABLE 一致');
  for (const label of required) {
    if (fixableRequired.has(label)) continue;
    // 有现成原因的项不会落到「照实说是哪一项」那一句
    const title = preflightFailTitle({ failedItems: [{ label, fixable: false }], hasOptionalFailed: false });
    assert.ok(!title.includes(`「${label}」`), `必填项「${label}」靠重新填写解决不了，就得有现成的原因——没有的话红条只会干巴巴地说它「无法通过重新填写解决」`);
  }
  for (const label of fixableRequired) {
    const title = preflightFailTitle({ failedItems: [{ label, fixable: true }], hasOptionalFailed: false });
    assert.ok(!title.includes('重新填写无法解决'), `「${label}」靠重新填写能解决，不该再给它配一条「重新填写无法解决」的原因`);
  }
});

test('提交页·截止提示条：在页面顶部几条提示的中间，只在可投递时出，只留时间，去掉「请在截止前完成提交」', () => {
  assert.ok(
    submit.includes(
      '{!canSubmit && !isSubmitted && ('
      + ' <BAlert type="error" className="mb-5" title={!isApproved ? "供应商账号尚未通过审核，无法投标" : cannotSubmitTitle(project, nowMs)} />'
      + ' )}'
      + ' {canSubmit && !isSubmitted && ('
      + ' <BAlert type="warning" className="mb-5" title={`投标截止：${project.deadline ? dayjs(project.deadline).format("YYYY年MM月DD日 HH:mm") : "--"}`} />'
      + ' )}'
      + ' {showRecovery && (',
    ),
    '夹在「不能投递」那条与「检测到本地草稿」那条之间——出现条件不变；时间与格式都不变，只去掉后面那半句',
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

test('提交页·拆分文件的提示：只说取第一个、选了文件才说多份要合并', () => {
  assert.ok(
    submit.includes('{splitCats[cat].file ? " · 每类仅取第一个文件，多份请合并" : " · 每类仅取第一个文件"}'),
    '选后、选前两种说法按代码行断言——「多份请合并」挂在「这一类已经选了文件」上',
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

test('详情页·回执获取失败：未绑定时说原因，「去绑定 U盾」紧跟在这句下面；去掉「此操作无法通过重试解决」', () => {
  assert.ok(
    detail.includes(
      'payloadFailed === "unbound" ? ( <div className="!whitespace-normal"> <div>回执获取失败：尚未绑定 U盾 数字证书。</div>'
      + ' <div className="mt-2"> <SpButton variant="primary" icon={KeyRound} onClick={() => router.push("/profile/ukey")}> 去绑定 U盾 </SpButton> </div> </div> )'
      + ' : payloadFailed === "retry" ? "回执获取失败，请重新展开重试" : "展开后获取投递回执的存档信息"}',
    ),
    '原因那句与按钮同在「未绑定」分支里、按钮紧随其后；「请重试」分支与默认分支都不带按钮',
  );
  assert.ok(!detail.includes('此操作无法通过重试解决'));
});

test('多轮报价页：「提交后不可修改」整句留在确认弹窗里、整页只说这一次，页内那条警示条删掉；截止那条一字没动', () => {
  assert.ok(
    quote.includes('const confirmed = await confirm({ message: `请确认您的报价金额：\\n\\n¥${formatPrice(price)}\\n\\n提交后不可修改，请确保价格准确无误。`, })'),
    '确认弹窗按代码行断言：仍是 confirm 弹窗、金额在前、提醒整句在同一条消息里',
  );
  assert.equal(quote.split('提交后不可修改').length - 1, 1, '整页只出现这一次');
  assert.ok(!quote.includes('请仔细核对金额后再提交'));
  assert.ok(
    quote.includes('{deadlinePassed && ( <div className="rq-alert rq-alert--warning mb-4"> <AlertTriangle size={16} className="shrink-0" /> <span className="text-sm">本轮报价已截止（{formatTime(currentOpenRound?.deadline ?? null)}），无法再提交，等待主持人封轮/公布。</span> </div> )}'),
    '截止那条警示条整句按代码行断言——本票没动它',
  );
});
