/**
 * 表单本地自动保存的落盘判定（提交标书页的文字草稿、注册页草稿共用一个钩子）。
 * 门户没有 DOM 测试基建，钩子本身跑不了行为测试——判定抽成纯函数，这里直接测它；
 * 钩子一侧的接线（副作用里真的用这个判定、只有判「落盘」才写浏览器本地）用读源码守着。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { judgeAutoSave, type AutoSaveBaseline } from '../../hooks/use-auto-save';

const fresh = (): AutoSaveBaseline => ({ lastJson: null, wasEnabled: false, suppressNext: false });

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

const hookSrc = readFileSync(new URL('../../hooks/use-auto-save.ts', import.meta.url), 'utf8');
const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');
const registerSrc = readFileSync(new URL('../../app/register/page.tsx', import.meta.url), 'utf8');

/** 去掉注释：块注释、整行的 // 注释——注释里留着一句旧代码不算数 */
const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
const flat = (src: string) => strip(src).replace(/\s+/g, ' ');
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** 某个函数的函数体（从函数头到它后面的第一个 `}, [key]);`——useCallback 的收尾） */
const callbackBody = (code: string, head: string) => {
  const at = code.indexOf(head);
  assert.ok(at > 0, '找不到：' + head);
  const end = code.indexOf('}, [key]);', at);
  assert.ok(end > at, '找不到 ' + head + ' 的收尾');
  return code.slice(at, end);
};
const hookCode = flat(hookSrc);

test('钩子接线：副作用里用这个判定，只有判「落盘」才标记未保存、才计时写浏览器本地', () => {
  const judge = 'judgeAutoSave(baseline.current, options.enabled !== false, json)';
  assert.equal(hookSrc.split(judge).length - 1, 1, '判定只调一处');
  const judgeAt = hookSrc.indexOf(judge);
  const onlySave = hookSrc.indexOf('!== "save") return;', judgeAt);
  assert.ok(onlySave > judgeAt, '不判「落盘」就到此为止');
  const markDirty = hookSrc.indexOf('setDirty(true);', judgeAt);
  const write = hookSrc.indexOf('localStorage.setItem(', judgeAt);
  assert.ok(markDirty > onlySave && write > markDirty, '标记未保存与写本地都在判定之后');
  assert.ok(hookSrc.includes('baseline.current.suppressNext = true;'), '清除草稿时置「吞掉下一次」');
});

test('钩子接线：落盘的副作用跟着「是否启用」和草稿键重跑，也跟着「清除次数」重跑', () => {
  // 依赖里少了「是否启用」，停用再启用就不重跑：恢复启用时记不了基线，用户接下来的第一次改动被当成基线吞掉；
  // 少了「清除次数」，清除草稿时不重跑：「吞掉下一次」留到用户的下一次改动（本地票 136f）
  assert.ok(hookSrc.includes('}, [key, JSON.stringify(data), options.enabled, debounce, clearTick]);'), '依赖：草稿键、表单内容、是否启用、防抖时长、清除次数');
});

test('钩子接线：清除草稿时落盘副作用在这一次提交里重跑——表单没被清空的话，「吞掉下一次」当场撤掉', () => {
  // 落盘副作用只在依赖变化时重跑。清除草稿不改依赖的话，标记会一直留到用户的下一次改动（本地票 136f）
  assert.ok(hookCode.includes('const [clearTick, setClearTick] = useState(0);'), '要有「清除次数」这个状态');
  const clearBody = callbackBody(hookCode, 'const clearDraft = useCallback(() => {');
  assert.ok(clearBody.includes('baseline.current.suppressNext = true;'), '清除草稿时置「吞掉下一次」');
  assert.ok(clearBody.includes('setClearTick((t) => t + 1);'), '清除草稿要让落盘副作用重跑一次');
  assert.ok(clearBody.includes('setDirty(false);'), '清空表单之后不该再标未保存');
  assert.ok(clearBody.includes('setLastSavedAt(null);'), '草稿清掉了，「已自动保存」也要跟着清掉');
});

test('钩子接线：「丢弃」只丢打开页面时读到的那一份草稿——表单、在途的保存、未保存标记都不动', () => {
  const discardBody = callbackBody(hookCode, 'const discardDraft = useCallback(() => {');
  assert.ok(discardBody.includes('current.ts !== foundTsRef.current'), '只删「打开页面时读到的那一份」：之后自动保存写过，存着的已经是用户这次填的内容');
  assert.ok(discardBody.includes('localStorage.removeItem('), '要删浏览器里存着的那一份');
  assert.ok(!discardBody.includes('clearTimeout'), '「丢弃」不停在途的保存');
  assert.ok(!discardBody.includes('suppressNext'), '「丢弃」不置「吞掉下一次」');
  assert.ok(!discardBody.includes('setDirty'), '「丢弃」不动未保存标记');
  assert.ok(hookCode.includes('foundTsRef.current = existing ? existing.ts : null;'), '打开页面时记下读到的那份草稿的存储时间');
});

// ── 两个页面怎么调 ──

test('提交页：「丢弃」恢复提示改调 discardDraft——它不清空表单，不该走「清除草稿」', () => {
  const code = flat(submitSrc);
  assert.ok(code.includes('function discardRecovery() { draft.discardDraft(); setShowRecovery(false); }'), '「丢弃」要调 discardDraft');
  assert.equal(count(code, 'draft.clearDraft();'), 2, '清除草稿只剩两处：删除草稿、提交成功之后');
});

test('提交页：「删除草稿」里清空表单和清除草稿在同一段同步代码里——表单被清空的那一下才会被吞掉', () => {
  const code = flat(submitSrc);
  const at = code.indexOf('async function confirmDeleteDraft() {');
  assert.ok(at > 0, '找不到删除草稿的处理函数');
  const body = code.slice(at, code.indexOf('const preflightItems', at));
  const emptied = body.indexOf('setForm(EMPTY_FORM);');
  const cleared = body.indexOf('draft.clearDraft();');
  assert.ok(emptied > 0 && cleared > 0, '删除草稿要清空表单、要清除本地草稿');
  assert.ok(!body.slice(Math.min(emptied, cleared), Math.max(emptied, cleared)).includes('await'), '两步之间不能有等待——分在两次提交里的话，清空的那一下会被当成新改动存起来');
});

test('注册页：「重新开始」恢复提示改调 discardDraft；补正回填和两处提交成功之后仍清除草稿', () => {
  const code = flat(registerSrc);
  assert.ok(code.includes('function discardRecovery() { draft.discardDraft(); setShowRecovery(false); }'), '「重新开始」要调 discardDraft');
  assert.equal(count(code, 'draft.clearDraft();'), 3, '清除草稿仍是三处：补正回填、补正重新提交成功、注册提交成功');
  const at = code.indexOf('function applyCorrectionDraft(');
  assert.ok(at > 0, '找不到补正回填的函数');
  const refilled = code.indexOf('setBasic((b) => ({', at);
  const cleared = code.indexOf('draft.clearDraft();', at);
  assert.ok(refilled > at && cleared > refilled, '补正回填：先回填表单，再清除本地草稿');
  assert.ok(!code.slice(refilled, cleared).includes('await'), '回填和清除草稿之间不能有等待——这两步要在同一段同步代码里（钩子的约定：清除草稿时，调用方随后清空或回填表单的那一下不存）');
});
