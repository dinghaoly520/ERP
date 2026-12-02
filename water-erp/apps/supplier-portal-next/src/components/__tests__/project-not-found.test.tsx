/**
 * 读不到项目时的空态（禅道 #136 评审遗留，本地票 136b）。
 * 读项目的接口对不存在的项目编号回 200、不带数据。此前三个页面各错各的：提交页只剩一个「返回项目详情」
 * 按钮、内容区空白；项目详情页把原因说成「网络或服务异常，请稍后重试」，点「重新加载」也没用；
 * 开标大厅页停在「加载中…」，大厅是空壳。现在三处共用一个空态：说是哪回事、给人下一步。
 * 空态本身按行为测；页面带路由和接口，跑不了行为测试，接线用「读源码、按代码行断言」守着。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { ProjectNotFound, PROJECT_LIST_HREF } from '../project-not-found';

// ── 空态本身：按行为测 ──

const noop = () => undefined;
const markupOf = () => renderToStaticMarkup(createElement(ProjectNotFound, { onGoToList: noop }));

/** 交给浏览器那一层的元素上，本用例用到的属性 */
type HostProps = { children?: ReactNode; disabled?: boolean; onClick?: () => void };

/** 不靠浏览器：把不带 hooks 的函数组件当普通函数逐层展开，收集交给浏览器的那一层元素。
 *  静态标记验不了「点了有没有反应」；本门户的组件测试没有 DOM。不是函数、也不是浏览器标签的组件
 *  （如图标库的转发组件）不展开。空态、EmptyState、SpButton 三层都不带 hooks——哪天带了，这里会直接报错 */
function hostElementsOf(node: ReactNode, out: Array<ReactElement<HostProps, string>> = []): Array<ReactElement<HostProps, string>> {
  if (Array.isArray(node)) {
    for (const child of node) hostElementsOf(child, out);
  } else if (isValidElement<HostProps>(node)) {
    if (typeof node.type === 'string') {
      out.push(node as ReactElement<HostProps, string>);
      hostElementsOf(node.props.children, out);
    } else if (typeof node.type === 'function') {
      hostElementsOf((node.type as (props: HostProps) => ReactNode)(node.props), out);
    }
  }
  return out;
}

test('读不到项目的空态：说是哪回事、给人下一步', () => {
  const markup = markupOf();
  assert.ok(markup.includes('项目不存在或已结束'), '标题说明项目不存在或已结束');
  assert.ok(markup.includes('请核对项目编号，或到项目机会中查看可投标的项目'), '说明里点出下一步去哪');
  assert.ok(markup.includes('查看项目机会'), '按钮带人去项目机会');
});

test('读不到项目的空态：不是「加载失败」——没有「重新加载」，读屏软件按状态提示播报', () => {
  const markup = markupOf();
  // 接口没报错，重载多少次还是读不到；「加载失败」的说法会让用户以为是网络问题
  assert.ok(!markup.includes('重新加载'), '不该有「重新加载」');
  assert.ok(!markup.includes('加载失败'), '不该说「加载失败」');
  assert.ok(markup.includes('role="status"'), '空态带 role="status"');
});

test('读不到项目的空态：整块只有「查看项目机会」一个操作，是按钮不是链接', () => {
  const markup = markupOf();
  assert.equal(markup.match(/<button/g)?.length, 1, '只有一个按钮');
  assert.ok(!/<a[\s>]/.test(markup), '没有链接');
  assert.ok(markup.includes('neu-btn-primary'), '这是页面上唯一的操作，用主按钮——与同页错误块里的「重新加载」同一规格');
});

test('读不到项目的空态：按钮能点，点一下就去项目机会', () => {
  let went = 0;
  const buttons = hostElementsOf(createElement(ProjectNotFound, { onGoToList: () => { went += 1; } }))
    .filter((el) => el.type === 'button');
  assert.equal(buttons.length, 1, '交给浏览器的是一个按钮');
  assert.ok(!buttons[0].props.disabled, '按钮没有被禁用');
  const onClick = buttons[0].props.onClick;
  assert.equal(typeof onClick, 'function', '按钮上挂着点击动作');
  onClick?.();
  assert.equal(went, 1, '点一下，「去项目机会」这个动作触发一次');
});

test('「项目机会」指到项目机会列表，那个页面确实在', () => {
  assert.equal(PROJECT_LIST_HREF, '/bids');
  assert.ok(existsSync(new URL('../../app/(main)/bids/page.tsx', import.meta.url)), '项目机会列表页存在');
});

// ── 页面接线：读源码、按代码行断言 ──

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
const hall = flatOf(read('../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx'));
const pages: Array<[string, string]> = [['提交页', submit], ['项目详情页', detail], ['开标大厅页', hall]];

const NOT_FOUND = '<ProjectNotFound onGoToList={() => router.push(PROJECT_LIST_HREF)} />';

test('三个页面都从同一处引入空态，按钮都去项目机会', () => {
  for (const [name, src] of pages) {
    assert.ok(src.includes('from "@/components/project-not-found";'), `${name}：空态从 project-not-found 引入`);
    assert.ok(src.includes(NOT_FOUND), `${name}：读不到项目时出的是这个空态，按钮去项目机会`);
  }
});

test('提交页、项目详情页：空态是渲染分支的最后一种情况（原来这里什么都不出）', () => {
  for (const [name, src] of [['提交页', submit], ['项目详情页', detail]]) {
    assert.ok(
      src.includes(`</> ) : ${NOT_FOUND}} </> )}`),
      `${name}：有项目出表单或详情，否则出空态——两头的 </> 是「有项目」那一块与外层碎片的收尾`,
    );
    assert.ok(!src.includes('</> ) : null} </> )}'), `${name}：读不到项目时不再什么都不出`);
  }
});

test('提交页：读不到项目就到此为止，不再往下读投递记录、过各道闸（初次加载与「重新加载」两处都是）', () => {
  assert.ok(
    submit.includes('setProject(p); setProfile(prof); if (!p) return; await loadSubmissionWithGates(p, () => cancelled);'),
    '初次加载：读不到项目时不进 loadSubmissionWithGates',
  );
  assert.ok(
    submit.includes('setProject(p); setProfile(prof); if (!p) return; await loadSubmissionWithGates(p, stale);'),
    '「重新加载」：读不到项目时不进 loadSubmissionWithGates',
  );
});

test('项目详情页：读不到项目时不再去读项目阶段（原来这里抛错，页面说成网络异常）', () => {
  assert.ok(
    detail.includes('setProject(p); setProfile(prof); if (!p) return; if (p.stage === "ARCHIVED" || p.stage === "ABORTED") {'),
    '读不到项目的判断在读项目阶段之前',
  );
});

test('开标大厅页：读过了、确实没有项目才出空态；排在加载失败的错误态之后', () => {
  // 首屏项目本来就是空的，不能只看「项目为空」——那会先闪一下空态
  assert.ok(hall.includes('const [projectMissing, setProjectMissing] = useState(false);'), '另有一个「读过了、没有项目」的标记');
  assert.ok(hall.includes('setProject(p); setProjectMissing(!p);'), '每次读到项目数据都按结果更新标记');
  assert.ok(
    hall.includes(`</div> ); } if (projectMissing) { return ( <div className="hall"> <div className="hall-error"> ${NOT_FOUND} </div> </div> ); }`),
    '空态紧跟在加载失败的错误态后面，套的是同一层外壳',
  );
  // 早退必须排在最后两个 useMemo 之后：否则先读不到项目、后来又读到了，两次渲染的 hooks 数量对不上，页面直接崩
  const lastHook = hall.indexOf('const myOtherRows = useMemo(');
  assert.ok(lastHook > 0, '定位到最后一个 hook（myOtherRows）；它改了名就同步改这里，别让下一句空转');
  assert.ok(hall.indexOf('if (projectMissing) {') > lastHook, '空态的早退排在最后两个 useMemo 之后');
  // 错误态只在「首屏就失败、还没有项目数据」时出：开标中刷新失败要留着已读到的大厅数据，不能整页换成错误块。
  // 空态排在它后面，所以它的条件也在这里守住
  assert.ok(hall.includes('if (loadError && !project) {'), '加载失败的错误态带着「还没有项目数据」这一半条件');
});
