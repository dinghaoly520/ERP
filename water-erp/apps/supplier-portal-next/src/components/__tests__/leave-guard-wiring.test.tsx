import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 离开守卫的页面接线（本地票 136e）。
 *
 * 核心逻辑的行为在 lib/__tests__/leave-guard-core.test.ts 里锁着；这里读源码，守「谁接上了」：
 *  · 钩子只管登记与浏览器原生的离开确认，不再去拦写地址栏（那一刀恒太晚）；
 *  · 守卫挂在根部的 Providers 上，每个页面都有；
 *  · 三个消费面（提交标书页、多轮报价页、开标解密卡片）都还在用这个钩子、都渲染确认框；
 *  · 提交成功后的跳转先放行再走。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/** 去掉注释：块注释、JSX 注释连花括号、整行的 // 注释——注释里留着一句旧代码不算数 */
const stripComments = (src: string) =>
  src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");
const flat = (src: string) => stripComments(src).replace(/\s+/g, " ");
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

const hook = read("../../hooks/use-leave-guard.ts");
const core = read("../../hooks/leave-guard-core.ts");
const provider = read("../leave-guard-provider.tsx");
const providers = read("../providers.tsx");
const submit = read("../../app/(main)/bids/[id]/submit/page.tsx");
const quote = read("../../app/(main)/bids/[id]/round-quote/page.tsx");
const decrypt = read("../ca-opening-decrypt-card.tsx");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      sourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

// ── 钩子 ──

test("钩子不再拦「写地址栏」：那一刀在 Next 16 下恒太晚，拦下来时页面已经切走", () => {
  const code = stripComments(hook);
  assert.ok(!/history\.(pushState|replaceState)\s*=/.test(code), "钩子里还在改写 history.pushState / replaceState");
  assert.ok(!/guardedPush|guardedReplace|allowNextPop|suppressBouncePop/.test(code), "旧的「吞掉再重放」那套还在");
});

test("钩子把「此刻脏不脏」和确认框登记给守卫，确认框的标题与文案跟着页面走", () => {
  const code = flat(hook);
  assert.ok(/leaveGuard\.register\(\{ isDirty, confirmLeave:/.test(code), "没有登记到守卫，或者登记的不是同一个 isDirty（刷新前的原生确认也靠它）");
  assert.ok(/confirm\(\{ title: "离开确认", message: \w+\.current\.message \}\)/.test(code), "确认框的标题不是「离开确认」或文案没有跟着页面走");
});

test("钩子保留浏览器原生的离开确认：刷新、关闭、整页跳转仍由浏览器来问", () => {
  const code = flat(hook);
  assert.ok(code.includes('addEventListener("beforeunload"'), "没挂 beforeunload");
  assert.ok(code.includes('removeEventListener("beforeunload"'), "卸载时没摘 beforeunload");
  assert.ok(/onBeforeUnload = \(e: BeforeUnloadEvent\) => \{ if \(!.*isDirty.*\) return; e\.preventDefault\(\); e\.returnValue = ""; \};/.test(code), "不脏时不拦、脏时才拦的原生确认写法变了");
});

test("钩子返回确认框节点和 release：release 之后本页不再拦", () => {
  const code = flat(hook);
  assert.ok(code.includes("leaveGuardDialog: dialog"), "没把确认框节点交回去");
  assert.ok(/const release = useCallback\(\(\) => \{ releasedRef\.current = true; \}, \[\]\);/.test(code), "release 的写法变了");
  assert.ok(/const isDirty = \(\) => !releasedRef\.current &&/.test(code), "释放之后没有停掉守卫");
});

test("钩子的用法没变：两个参数（脏不脏、文案），页面原来怎么调用现在还怎么调用", () => {
  const code = flat(hook);
  assert.ok(
    /export function useLeaveGuard\( dirty: boolean \| \(\(\) => boolean\), message = "当前有未保存的修改，离开后会丢失。确定离开吗？", \)/.test(code),
    "签名变了，三个消费面要跟着改",
  );
});

// ── 守卫挂在哪里 ──

test("守卫挂在根部的 Providers 上：每个页面都有", () => {
  const code = flat(providers);
  assert.ok(code.includes('import { LeaveGuardProvider } from "@/components/leave-guard-provider"'), "Providers 没有引入守卫");
  assert.equal(count(code, "<LeaveGuardProvider />"), 1, "守卫要挂且只挂一次");
});

test("守卫的宿主组件：路由实例从公共的 useRouter 取，交给核心挂到页面上，卸载时卸下", () => {
  const code = flat(provider);
  assert.ok(code.includes('from "next/navigation"') && /useRouter\(\)/.test(code), "没有用公共的 useRouter 取路由实例");
  assert.ok(!/from ["']next\/dist\//.test(code) && !/from ["']next\/dist\//.test(core), "不要深层导入框架内部模块");
  assert.ok(/leaveGuard\.attach\(\{ router,/.test(code), "没有把路由实例交给守卫");
  assert.ok(/history: window\.history/.test(code), "没有把浏览器的历史交给守卫记位置");
  assert.ok(/return leaveGuard\.attach\(/.test(code), "卸载时没有把守卫从页面上卸下");
});

test("兜底跳转用的是包之前的 push：守卫已经问过了，走包过的 push 会再问第二遍", () => {
  const code = flat(provider);
  const taken = code.indexOf("const push = router.push;");
  assert.ok(taken > 0 && /navigate: \(href\) => push\(href\)/.test(code), "兜底跳转没有绕开包过的 push");
  assert.ok(taken < code.indexOf("leaveGuard.attach("), "push 要在挂之前取——挂之后取到的已经是包过的");
});

test("链接监听挂在文档的捕获阶段：要抢在页面的点击处理之前；卸载时摘干净", () => {
  const code = stripComments(core);
  assert.ok(/addEventListener\(\s*["']click["'],[^)]*,\s*(true|\{\s*capture:\s*true\s*\})/.test(code), "点击监听要挂在捕获阶段——要抢在页面的点击处理之前");
  assert.ok(/removeEventListener\(\s*["']click["'],\s*\w+,\s*(true|\{\s*capture:\s*true\s*\})/.test(code), "卸载时监听没摘干净");
});

test("核心挂到页面上：包路由跳转；写地址栏的方法只记位置、原样放行", () => {
  const code = flat(core);
  assert.ok(/const guardedPush = wrapNavigate\(originalPush\);/.test(code) && /host\.router\.push = guardedPush;/.test(code), "router.push 没有包一层");
  assert.ok(/const guardedReplace = wrapNavigate\(originalReplace\);/.test(code) && /host\.router\.replace = guardedReplace;/.test(code), "router.replace 没有包一层");
  assert.ok(/const afterPushState = passThrough\(originalPushState\);/.test(code) && /host\.history\.pushState = afterPushState;/.test(code), "写地址栏的 pushState 没有包一层");
  assert.ok(/const afterReplaceState = passThrough\(originalReplaceState\);/.test(code) && /host\.history\.replaceState = afterReplaceState;/.test(code), "写地址栏的 replaceState 没有包一层");
  assert.ok(
    /function \(this: unknown, \.\.\.args: Parameters<F>\) \{ const result = before\.apply\(this, args\); noteLocation\(\); return result; \} as F;/.test(code),
    "写地址栏那一层变味了：要先原样调原方法、再记位置、返回值原样带回——多一个条件判断就是又开始拦了",
  );
});

test("核心卸下时只还原自己这一层：别人后来包在外面的留着", () => {
  const code = flat(core);
  assert.ok(/if \(host\.router\.push === guardedPush\) host\.router\.push = originalPush;/.test(code), "卸下时无条件改回 router.push 会盖掉别人后来装的方法");
  assert.ok(/if \(host\.history\.pushState === afterPushState\) host\.history\.pushState = originalPushState;/.test(code), "卸下时无条件改回 history.pushState 会盖掉别人后来装的方法");
});

test("popstate 监听在模块加载时登记，只登记一次，转给守卫单例", () => {
  const code = flat(core);
  assert.ok(code.includes('addEventListener("popstate"'), "没有登记 popstate 监听");
  assert.ok(
    /if \(!host\.__waterLeaveGuardPopstate\) \{ host\.addEventListener\("popstate", \(event\) => host\.__waterLeaveGuardPopstate\?\.\(event\)\); \} host\.__waterLeaveGuardPopstate = \(event\) => leaveGuard\?\.handlePopState\(event\);/.test(code),
    "登记没有防重复，或者监听没有转给守卫",
  );
  assert.ok(/installPopstateGuard\(\);\s*$/.test(code), "登记函数要在模块加载时就调——晚于路由自己的监听就拦不住后退");
  assert.ok(/export const leaveGuard: LeaveGuard \| null = typeof window === "undefined" \? null : /.test(code), "服务端渲染时不能建单例");
  assert.ok(/export function installPopstateGuard\(\): void \{ if \(typeof window === "undefined"\) return; /.test(code), "服务端渲染时不能去碰 window");
});

test("整个门户只有守卫核心会改写 history 的方法，而且只包不拦", () => {
  const files = sourceFiles(join(process.cwd(), "src"));
  const offenders = files.filter((file) => /history\.(pushState|replaceState)\s*=/.test(stripComments(readFileSync(file, "utf8"))));
  assert.deepEqual(offenders.map((f) => f.replace(join(process.cwd(), "src") + "/", "")), ["hooks/leave-guard-core.ts"], "别处又在改写 history.pushState / replaceState");
});

// ── 三个消费面 ──

test("提交标书页：守卫照挂、确认框照渲染，文案不变", () => {
  const code = flat(submit);
  assert.ok(
    code.includes('useLeaveGuard(dirty, "当前有未提交的投标内容，离开后会丢失。确定离开吗？")'),
    "提交页的守卫调用变了",
  );
  assert.equal(count(code, "{leaveGuardDialog}"), 1, "确认框要渲染且只渲染一处");
});

test("提交标书页：提交成功后的跳转先放行再走——那一步文件与 PIN 状态还在，不放行会被自己拦住", () => {
  const code = flat(submit);
  assert.ok(
    /releaseLeaveGuard\(\); toast\.success\("标书提交成功"\); router\.push\("\/my-bids"\);/.test(code),
    "提交成功后要先 releaseLeaveGuard 再跳到「我的投标」",
  );
  assert.equal(count(code, "releaseLeaveGuard()"), 1, "只在该放行的那一处调用");
  assert.equal(count(code, "release: releaseLeaveGuard"), 1, "要从钩子手里拿到 release");
});

test("提交标书页：意向未确认时的回跳不豁免——暂存的标书文件会丢，照常弹离开确认", () => {
  const code = flat(submit);
  const at = code.indexOf('errCode === "INTENT_REQUIRED"');
  assert.ok(at > 0, "找不到意向未确认那一支");
  const branch = code.slice(at, code.indexOf("return;", at));
  assert.ok(branch.includes("router.push(`/bids/${projectId}`)"), "回跳语句变了");
  assert.ok(!branch.includes("releaseLeaveGuard"), "意向未确认的回跳不该放行");
});

test("多轮报价页：守卫照挂、确认框照渲染，「返回」仍然后退一步", () => {
  const code = flat(quote);
  assert.ok(code.includes("useLeaveGuard("), "多轮报价页不再使用守卫");
  assert.ok(code.includes("您已输入报价但尚未提交，确定离开吗？"), "文案变了");
  assert.equal(count(code, "{leaveGuardDialog}"), 1, "确认框要渲染且只渲染一处");
  assert.ok(/onClick=\{\(\) => router\.back\(\)\}> 返回 <\/SpButton>/.test(code), "「返回」的跳转方式变了（后退一步经 popstate 由守卫拦）");
});

test("开标解密卡片：守卫挂在 busy 上，文案是劝人留在本页等完的一句（不带问句）", () => {
  const code = flat(decrypt);
  // 2026-12-03 用户验收时定稿：只要劝人等待的这一句，句末不带「确定离开吗？」——按钮已经是「取消」「确认」
  assert.ok(
    code.includes("useLeaveGuard(busy, '正在解密/上传标书，请在本页等待完成，不要离开。')"),
    "解密卡的守卫调用或文案变了",
  );
  assert.equal(count(code, "{leaveGuardDialog}"), 1, "确认框要渲染且只渲染一处");
  assert.ok(!code.includes("刷新或关闭页面"), "旧文案「刷新或关闭页面」还留着——站内跳转现在也会弹这一句");
  // 站内跳走并不丢进度（卡片没有卸载清理，解密与上传会在后台跑完），所以不说「会丢失」——2026-12-03 用户裁定：让用户等待、不要离开
  assert.ok(!code.includes("会丢失全部进度"), "别说「会丢失全部进度」：对站内跳转不准确");
});
