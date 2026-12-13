/**
 * 表单本地自动保存的落盘判定（提交标书页的文字草稿、注册页草稿共用一个钩子）。
 * 门户没有 DOM 测试基建，钩子本身跑不了行为测试——判定抽成纯函数，这里直接测它；
 * 钩子一侧的接线（副作用里真的用这个判定、只有判「落盘」才写浏览器本地）用读源码守着。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  judgeAutoSave,
  judgeRecoveryPrompt,
  type AutoSaveBaseline,
  type RecoveryPromptBaseline,
} from '../../hooks/use-auto-save';
import { stripComments } from './helpers/strip-comments';

const fresh = (): AutoSaveBaseline => ({ lastJson: null, wasEnabled: false, suppressNext: false });
const promptFresh = (): RecoveryPromptBaseline => ({ jsonAtShown: null });

test('未启用时什么都不判；首次启用把当时的内容记作基线，不落盘', () => {
  const b = fresh();
  assert.equal(judgeAutoSave(b, false, '{"a":1}'), 'off', '未启用');
  assert.equal(judgeAutoSave(b, false, '{"a":2}'), 'off', '未启用期间内容怎么变都不判');
  assert.equal(b.lastJson, null, '未启用时不记内容');
  // 页面读回表单文字之后才启用自动保存：回填的内容是读来的，不算改动
  assert.equal(judgeAutoSave(b, true, '{"a":2}'), 'baseline', '刚启用：记基线');
  assert.equal(b.lastJson, '{"a":2}');
});

test('启用后内容变了才落盘，没变不落盘', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":1}');
  assert.equal(judgeAutoSave(b, true, '{"a":1}'), 'unchanged');
  assert.equal(judgeAutoSave(b, true, '{"a":2}'), 'save', '变了');
  assert.equal(b.lastJson, '{"a":2}');
  assert.equal(judgeAutoSave(b, true, '{"a":1}'), 'save', '改回去也是一次变化');
});

test('停用再启用：以当时的内容为基线，不落盘——「刷新」回填的文字不会被存成本地草稿', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"工期":"","承诺":""}');
  // 「刷新」开头停用自动保存；加载期间表单被投递行上的文字回填
  assert.equal(judgeAutoSave(b, false, '{"工期":"1111","承诺":"cs "}'), 'off');
  assert.equal(judgeAutoSave(b, true, '{"工期":"1111","承诺":"cs "}'), 'baseline', '恢复启用：回填的内容记作基线');
  // 之后用户真改了，照常落盘
  assert.equal(judgeAutoSave(b, true, '{"工期":"1111","承诺":"cs 测"}'), 'save');
});

test('对照：不停用、内容直接变，照常落盘——提交页的「刷新」过去就是这样留下草稿的', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"工期":"","承诺":""}');
  assert.equal(judgeAutoSave(b, true, '{"工期":"1111","承诺":"cs "}'), 'save');
});

test('清除草稿后的第一次变化被吞掉（表单清空的回写不制造幻影草稿），之后照常', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":"旧"}');
  b.suppressNext = true; // clearDraft()
  assert.equal(judgeAutoSave(b, true, '{"a":""}'), 'swallowed');
  assert.equal(b.suppressNext, false, '只吞一次');
  assert.equal(b.lastJson, '{"a":""}');
  assert.equal(judgeAutoSave(b, true, '{"a":"新"}'), 'save');
});

test('清除草稿但表单没被清空（内容没变）：没什么可吞的，标记当场撤掉，紧接着的改动照常落盘', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":""}');
  b.suppressNext = true; // clearDraft()：「丢弃」不清空表单；三项本就为空的草稿点上「删除草稿」也一样
  // 清除的那一次提交里，落盘副作用跟着「清除次数」重跑了一遍
  assert.equal(judgeAutoSave(b, true, '{"a":""}'), 'unchanged', '内容没变就不是「清空的回写」');
  assert.equal(b.suppressNext, false, '标记要当场撤掉——留着就会吞掉用户的下一次改动');
  assert.equal(judgeAutoSave(b, true, '{"a":"改了一处"}'), 'save', '紧接着的第一次改动照常落盘、照常标未保存');
});

test('记基线时把「吞掉下一次」清掉：清除草稿时自动保存还没启用，之后才启用，第一次改动照常落盘', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":"旧"}');
  b.suppressNext = true; // clearDraft() 时自动保存没启用
  assert.equal(judgeAutoSave(b, false, '{"a":""}'), 'off');
  assert.equal(judgeAutoSave(b, true, '{"a":""}'), 'baseline');
  assert.equal(b.suppressNext, false, '基线是启用时的内容，之后的变化都是用户的');
  assert.equal(judgeAutoSave(b, true, '{"a":"新"}'), 'save');
});

// ── 恢复提示还开着：暂停落盘（用户没点「恢复草稿」「丢弃」之前，不自动保存） ──

test('恢复提示还开着（暂停落盘）：内容变了也不存、不动「上一次判过的内容」；提示收起后，这一下才算新改动', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":""}');
  // 用户没点「恢复草稿」「丢弃」，直接开始填——不暂停的话，0.8 秒后旧草稿就被这一下盖掉
  assert.equal(judgeAutoSave(b, true, '{"a":"直接开始填了"}', true), 'paused');
  assert.equal(b.lastJson, '{"a":""}', '暂停期间不动「上一次判过的内容」——动了的话，提示收起后这一下会被当成「内容没变」，找不回来');
  // 页面把提示收起了（等于替用户选了不恢复）
  assert.equal(judgeAutoSave(b, true, '{"a":"直接开始填了"}'), 'save', '紧接着的第一次改动照常落盘、照常标未保存');
  assert.equal(b.lastJson, '{"a":"直接开始填了"}');
});

test('暂停期间内容没变：提示收起之后什么都不存（点了「丢弃」就是这一种），之后有改动照常', () => {
  const b = fresh();
  judgeAutoSave(b, true, '{"a":""}');
  assert.equal(judgeAutoSave(b, true, '{"a":""}', true), 'paused');
  assert.equal(judgeAutoSave(b, true, '{"a":""}'), 'unchanged');
  assert.equal(judgeAutoSave(b, true, '{"a":"改了一处"}'), 'save');
});

test('刚启用就处在暂停中：先把启用时的内容记作基线，再暂停——读来、回填的内容不会被存成草稿', () => {
  const b = fresh();
  assert.equal(judgeAutoSave(b, true, '{"a":"读来回填的"}', true), 'baseline', '先记基线');
  assert.equal(judgeAutoSave(b, true, '{"a":"读来回填的"}', true), 'paused');
  assert.equal(judgeAutoSave(b, true, '{"a":"读来回填的"}'), 'unchanged', '提示收起：内容和基线一样，不存');
  assert.equal(judgeAutoSave(b, true, '{"a":"改了一处"}'), 'save');
});

test('没启用时不管暂停不暂停都不判（停用优先于暂停）', () => {
  const b = fresh();
  assert.equal(judgeAutoSave(b, false, '{"a":"旧"}', true), 'off');
  assert.equal(b.lastJson, null, '未启用时不记内容');
});

test('恢复提示：没开着什么都不记；刚出来记下这时候的内容——读来、回填的不算用户输入', () => {
  const p = promptFresh();
  assert.equal(judgeRecoveryPrompt(p, false, '{"a":1}'), 'closed');
  assert.equal(p.jsonAtShown, null, '提示没开着：不记内容');
  assert.equal(judgeRecoveryPrompt(p, true, '{"a":"读来回填的"}'), 'shown', '提示刚出来');
  assert.equal(p.jsonAtShown, '{"a":"读来回填的"}');
  assert.equal(judgeRecoveryPrompt(p, true, '{"a":"读来回填的"}'), 'keep', '内容没变：提示留着');
});

test('恢复提示：开着的时候内容变了就收起（用户没点「恢复」「丢弃」直接开始填）；收了之后再出来，重新记', () => {
  const p = promptFresh();
  judgeRecoveryPrompt(p, true, '{"a":"读来回填的"}');
  assert.equal(judgeRecoveryPrompt(p, true, '{"a":"用户开始填了"}'), 'dismiss', '内容变了：把提示收起');
  assert.equal(judgeRecoveryPrompt(p, false, '{"a":"用户开始填了"}'), 'closed', '提示收起之后');
  assert.equal(p.jsonAtShown, null, '收起时把记着的内容清掉——不清的话，下次提示一出来、内容对不上就当场被收起');
  assert.equal(judgeRecoveryPrompt(p, true, '{"a":"用户开始填了"}'), 'shown', '提示再出来：按这时候的内容重新记');
  assert.equal(judgeRecoveryPrompt(p, true, '{"a":"用户开始填了"}'), 'keep', '刚出来不会被当场收起');
  assert.equal(judgeRecoveryPrompt(p, true, '{"a":"又填了一点"}'), 'dismiss');
});

const hookSrc = readFileSync(new URL('../../hooks/use-auto-save.ts', import.meta.url), 'utf8');
const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
const registerSrc = readFileSync(new URL('../../components/registration/registration-wizard.tsx', import.meta.url), 'utf8');

/** 去掉注释（共用的那一份）再压平空白——注释里留着一句旧代码不算数，断言不受缩进影响 */
const flat = (src: string) => stripComments(src).replace(/\s+/g, ' ');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** 某个函数的函数体：从函数头后面第一个 `{` 起，按花括号配对到收尾（传进来的代码去过注释、空白已压平） */
function braceBody(code: string, head: string): string {
  const at = code.indexOf(head);
  assert.ok(at > 0, '找不到：' + head);
  const open = code.indexOf('{', at + head.length - 1);
  assert.ok(open >= at + head.length - 1, '找不到 ' + head + ' 后面的花括号');
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '{') {
      depth += 1;
      continue;
    }
    if (code[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  assert.fail('找不到 ' + head + ' 的收尾');
}
/** 某个点击处理函数的函数体——`function 名() { … }` 与 `const 名 = () => { … }` 两种写法都认 */
const handlerBody = (code: string, name: string): string => {
  const head = new RegExp('function ' + name + '\\(\\) \\{|const ' + name + ' = \\(\\) => \\{').exec(code);
  assert.ok(head, '找不到处理函数：' + name);
  return braceBody(code, head[0]);
};
/** 钩子上某个调用在一段代码里的位置（`draft.某方法()`、`draft?.某方法()` 都认）；找不到返回 -1 */
const callAt = (code: string, method: string) => code.search(new RegExp('draft\\??\\.' + method + '\\(\\);'));
/** 标着这个文字的按钮接的是不是这个处理函数（直接传函数、或包一层箭头函数都算接上） */
const buttonBinds = (code: string, handler: string, label: string) =>
  new RegExp('onClick=\\{(?:' + handler + '|\\(\\) => ' + handler + '\\(\\))\\}>\\s*' + label + '\\s*<\\/').test(code);
/** 某个调用括号里的实参原文（传进来的代码去过注释、空白已压平）：从左括号起按括号配对到收尾 */
function callArgs(code: string, call: string): string {
  const at = code.indexOf(call);
  assert.ok(at > 0, '找不到调用：' + call);
  let depth = 0;
  for (let i = at + call.length - 1; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    else if (code[i] === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(at + call.length, i);
    }
  }
  assert.fail('找不到 ' + call + ' 的收尾');
}
/** 实参原文按最外层的逗号拆开（括号里的逗号、箭头函数、对象字面量都不拆） */
function splitArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i += 1) {
    if ('({['.includes(args[i])) depth += 1;
    else if (')]}'.includes(args[i])) depth -= 1;
    else if (args[i] === ',' && depth === 0) {
      out.push(args.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(args.slice(start).trim());
  return out;
}
/** 页面把哪一份「表单内容」交给了自动保存、又交给了「内容一变就收起提示」，「提示开没开」用的是哪个状态 */
function recoveryWiring(code: string, page: string) {
  const [, data, options] = splitArgs(callArgs(code, 'useAutoSave('));
  const pausedWhen = /\bpaused:\s*([A-Za-z_$][\w$]*)/.exec(options)?.[1];
  assert.ok(pausedWhen, page + '：自动保存要传「暂停」，跟着提示开没开走——不传的话，提示还开着就落盘，旧草稿被盖掉');
  // 「暂停」的值整个取到下一个逗号或收尾：只认开头那个名字的话，「提示开没开 || 别的条件」也查不出来——
  // 提示已经收起、别的条件为真时自动保存还停着，这一页再也不存草稿
  const pausedExpr = /\bpaused:\s*([^,}]+)/.exec(options)?.[1]?.trim();
  const [open, seenData, onDismiss] = splitArgs(callArgs(code, 'useDismissRecoveryWhenDataChanges('));
  return { data, pausedWhen, pausedExpr, open, seenData, onDismiss };
}
const hookCode = flat(hookSrc);

test('钩子接线：副作用里用这个判定，只有判「落盘」才标记未保存、才计时写浏览器本地', () => {
  assert.equal(count(hookCode, 'judgeAutoSave('), 2, '定义一次、只调一处');
  const [, enabledArg, jsonArg, pausedArg] = splitArgs(callArgs(hookCode, 'if (judgeAutoSave('));
  assert.equal(enabledArg, 'options.enabled !== false', '「是否启用」传进判定');
  assert.equal(jsonArg, 'json');
  assert.ok(/options\.paused\b/.test(pausedArg ?? ''), '「暂停」这个选项要传进判定（怎么转成布尔随意）');
  const judgeAt = hookSrc.indexOf('judgeAutoSave(baseline.current');
  const onlySave = hookSrc.indexOf('!== "save") return;', judgeAt);
  assert.ok(onlySave > judgeAt, '不判「落盘」就到此为止');
  const markDirty = hookSrc.indexOf('setDirty(true);', judgeAt);
  const write = hookSrc.indexOf('localStorage.setItem(', judgeAt);
  assert.ok(markDirty > onlySave && write > markDirty, '标记未保存与写本地都在判定之后');
  assert.ok(hookSrc.includes('baseline.current.suppressNext = true;'), '清除草稿时置「吞掉下一次」');
});

test('钩子接线：落盘的副作用跟着「是否启用」和草稿键重跑，也跟着「清除次数」重跑，还跟着「暂停」重跑', () => {
  // 依赖里少了「是否启用」，停用再启用就不重跑：恢复启用时记不了基线，用户接下来的第一次改动被当成基线吞掉；
  // 少了「清除次数」，清除草稿时不重跑：「吞掉下一次」留到用户的下一次改动（本地票 136f）；
  // 少了「暂停」，提示收起时不重跑：暂停期间的改动要等到下一次输入才判得到
  const deps = hookCode.match(/\}, \[([^\]]*)\]\); const restoreDraft = useCallback\(/);
  assert.ok(deps, '找不到落盘副作用的依赖数组');
  assert.deepEqual(
    deps[1].split(',').map((item) => item.trim()).sort(),
    ['JSON.stringify(data)', 'clearTick', 'debounce', 'key', 'options.enabled', 'options.paused'],
    '依赖：草稿键、表单内容、是否启用、防抖时长、清除次数、暂停（少一个都不行，顺序随意）',
  );
});

test('钩子接线：清除草稿时落盘副作用在这一次提交里重跑——表单没被清空的话，「吞掉下一次」当场撤掉', () => {
  // 落盘副作用只在依赖变化时重跑。清除草稿不改依赖的话，标记会一直留到用户的下一次改动（本地票 136f）
  assert.ok(hookCode.includes('const [clearTick, setClearTick] = useState(0);'), '要有「清除次数」这个状态');
  const clearBody = braceBody(hookCode, 'const clearDraft = useCallback(() => {');
  assert.ok(clearBody.includes('baseline.current.suppressNext = true;'), '清除草稿时置「吞掉下一次」');
  assert.ok(clearBody.includes('setClearTick((t) => t + 1);'), '清除草稿要让落盘副作用重跑一次');
  assert.ok(clearBody.includes('setDirty(false);'), '清空表单之后不该再标未保存');
  assert.ok(clearBody.includes('setLastSavedAt(null);'), '草稿清掉了，「已自动保存」也要跟着清掉');
});

test('钩子接线：「丢弃」只丢打开页面时读到的那一份草稿——表单、在途的保存、未保存标记都不动', () => {
  const discardBody = braceBody(hookCode, 'const discardDraft = useCallback(() => {');
  assert.ok(
    discardBody.includes('if (!current || current.ts !== foundTsRef.current) return;'),
    '只删「打开页面时读到的那一份」：之后自动保存写过，存着的已经是用户这次填的内容——不是这一份就直接返回',
  );
  assert.ok(discardBody.includes('localStorage.removeItem('), '要删浏览器里存着的那一份');
  assert.ok(!discardBody.includes('clearTimeout'), '「丢弃」不停在途的保存');
  assert.ok(!discardBody.includes('suppressNext'), '「丢弃」不置「吞掉下一次」');
  assert.ok(!discardBody.includes('setDirty'), '「丢弃」不动未保存标记');
  assert.ok(!discardBody.includes('setLastSavedAt'), '「丢弃」不动「已自动保存」——用户这次填的内容确实存过了');
  assert.ok(hookCode.includes('foundTsRef.current = existing ? existing.ts : null;'), '打开页面时记下读到的那份草稿的存储时间');
});

test('钩子接线：提示开着且表单内容变了才把提示收起——「提示开没开」和表单内容都在这个副作用的依赖里', () => {
  // 依赖里少了表单内容：用户开始填了提示也不收起，自动保存一直停着，这一页再也不存草稿；
  // 少了「提示开没开」：提示刚出来那一下记不下「这时候的内容」，第一次输入被当成「刚出来」——要输入到第二次才收起
  const body = braceBody(hookCode, 'export function useDismissRecoveryWhenDataChanges(');
  const judgeAt = body.indexOf('judgeRecoveryPrompt(shown.current, open, json)');
  const dismissAt = body.indexOf('dismiss();');
  assert.ok(judgeAt > 0, '副作用里用这个判定：传的是「提示刚出来时记的内容」「提示开没开」和表单内容');
  assert.ok(dismissAt > judgeAt, '收起提示的调用在判定之后');
  assert.ok(body.slice(judgeAt, dismissAt).includes('"dismiss"'), '判「收起」才调');
  const deps = body.match(/\}, \[([^\]]*)\]\);/);
  assert.ok(deps, '找不到这个副作用的依赖数组');
  assert.deepEqual(deps[1].split(',').map((item) => item.trim()).sort(), ['dismiss', 'json', 'open'], '依赖：提示开没开、表单内容、收起的调用（前两个少一个都不行，顺序随意）');
});

// ── 两个页面怎么调 ──

test('提交页：「丢弃」恢复提示改调 discardDraft——它不清空表单，不该走「清除草稿」', () => {
  const code = flat(submitSrc);
  const body = handlerBody(code, 'discardRecovery');
  assert.ok(callAt(body, 'discardDraft') > 0, '「丢弃」要调 discardDraft');
  assert.ok(!body.includes('clearDraft('), '「丢弃」不能调 clearDraft');
  assert.equal(count(code, 'discardDraft()'), 1, '「丢弃」是 discardDraft 唯一的调用处');
  assert.equal(count(code, 'clearDraft()'), 2, '清除草稿只剩两处：删除草稿、提交成功之后');
  assert.ok(buttonBinds(code, 'discardRecovery', '丢弃'), '恢复提示上的「丢弃」按钮接的是这个处理函数');
  assert.equal(count(code, 'discardRecovery'), 2, '这个处理函数只定义一次、只被「丢弃」按钮用一次');
});

test('提交页：「删除草稿」里清空表单和清除草稿在同一段同步代码里——表单被清空的那一下才会被吞掉', () => {
  const body = braceBody(flat(submitSrc), 'async function confirmDeleteDraft(');
  const emptied = body.indexOf('setForm(EMPTY_FORM);');
  const cleared = callAt(body, 'clearDraft');
  assert.ok(emptied > 0 && cleared > 0, '删除草稿要清空表单、要清除本地草稿');
  assert.ok(!body.slice(Math.min(emptied, cleared), Math.max(emptied, cleared)).includes('await'), '两步之间不能有等待——分在两次提交里的话，清空的那一下会被当成新改动存起来');
});

test('提交页：「删除草稿」成功之后把恢复提示收起——草稿已经没了，提示留着的话点「恢复草稿」也只是把它收起、什么都不回填', () => {
  const body = braceBody(flat(submitSrc), 'async function confirmDeleteDraft(');
  const tried = braceBody(body, 'try {');
  const deletedAt = tried.indexOf('await api.delete(');
  const closedAt = tried.indexOf('setShowRecovery(false);');
  assert.ok(deletedAt > 0, '删除草稿要发删除请求');
  assert.ok(closedAt > deletedAt, '恢复提示在删除请求成功之后才收起——请求失败（走 catch）时草稿还在，提示要留着');
  assert.equal(count(body, 'setShowRecovery(false);'), 1, '整个处理函数里只收这一次');
});

test('注册页：「重新开始」恢复提示改调 discardDraft；补正回填和两处提交成功之后仍清除草稿', () => {
  const code = flat(registerSrc);
  const body = handlerBody(code, 'discardRecovery');
  assert.ok(callAt(body, 'discardDraft') > 0, '「重新开始」要调 discardDraft');
  assert.ok(!body.includes('clearDraft('), '「重新开始」不能调 clearDraft');
  assert.equal(count(code, 'discardDraft()'), 1, '「重新开始」是 discardDraft 唯一的调用处');
  assert.equal(count(code, 'clearDraft()'), 4, '清除草稿是四处：补正回填、补正重新提交成功、注册提交成功、转正提交成功（2026-12-10 向导与转正共用）');
  assert.ok(buttonBinds(code, 'discardRecovery', '重新开始'), '恢复提示上的「重新开始」按钮接的是这个处理函数');
  assert.equal(count(code, 'discardRecovery'), 2, '这个处理函数只定义一次、只被「重新开始」按钮用一次');
  const refill = braceBody(code, 'function applyCorrectionDraft(');
  const refilled = refill.indexOf('setBasic((b) => ({');
  const cleared = callAt(refill, 'clearDraft');
  assert.ok(refilled > 0 && cleared > refilled, '补正回填：先回填表单，再清除本地草稿');
  assert.ok(!refill.slice(refilled, cleared).includes('await'), '回填和清除草稿之间不能有等待——这两步要在同一段同步代码里（钩子的约定：清除草稿时，调用方随后清空或回填表单的那一下不存）');
});

// ── 恢复提示还开着：自动保存暂停，用户直接开始填就把提示收起（两个页面同一口径） ──

test('提交页：恢复提示还开着时自动保存暂停；表单内容一变就把提示收起——两处看的是同一份表单内容、同一个「提示开没开」', () => {
  const w = recoveryWiring(flat(submitSrc), '提交页');
  assert.equal(w.data, 'form');
  assert.equal(w.pausedExpr, w.open, '「暂停」和「收起」看的是同一个状态——「暂停」后面不接别的条件');
  assert.equal(w.seenData, w.data, '「内容一变就收起」看的就是交给自动保存的那份内容——少看一个字段，在那个字段里输入提示不收起、自动保存一直停着');
  assert.ok(!w.onDismiss.includes('draft.'), '收起提示只是收起：不删浏览器里的旧草稿——用户输入一下马上离开的话，旧草稿还在，下次还能恢复');
});

test('注册页：恢复提示还开着时自动保存暂停；表单内容一变就把提示收起——两处看的是同一份草稿内容、同一个「提示开没开」', () => {
  const w = recoveryWiring(flat(registerSrc), '注册页');
  assert.equal(w.data, 'draftData');
  assert.equal(w.pausedExpr, w.open, '「暂停」和「收起」看的是同一个状态——「暂停」后面不接别的条件');
  assert.equal(w.seenData, w.data, '「内容一变就收起」看的就是交给自动保存的那份内容——少看一个字段，在那个字段里输入提示不收起、自动保存一直停着');
  assert.ok(!w.onDismiss.includes('draft.'), '收起提示只是收起：不删浏览器里的旧草稿——用户输入一下马上离开的话，旧草稿还在，下次还能恢复');
});
