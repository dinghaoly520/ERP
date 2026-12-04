#!/usr/bin/env python3
"""136e 变异自查：在 /tmp 镜像里逐个改坏源码，看测试抓不抓得住。

只动 /tmp/136e-mut/app/src 下的副本；每个变异体跑三个离开守卫套件，记录挂掉的用例。
带 expect 的变异体，挂掉的用例里必须出现这个名字——没出现算「没被这一条测试守住」。
"""
import pathlib
import re
import subprocess
import sys

APP = pathlib.Path("/tmp/136e-mut/app")
assert str(APP) == "/tmp/136e-mut/app" and (APP / "src" / "hooks").is_dir()
FILES = [
    "src/lib/__tests__/leave-guard-core.test.ts",
    "src/lib/__tests__/leave-guard-bootstrap.test.ts",
    "src/components/__tests__/leave-guard-wiring.test.tsx",
]
CORE = "src/hooks/leave-guard-core.ts"
HOOK = "src/hooks/use-leave-guard.ts"
PROVIDER = "src/components/leave-guard-provider.tsx"
PROVIDERS = "src/components/providers.tsx"
SUBMIT = "src/app/(main)/bids/[id]/submit/page.tsx"
QUOTE = "src/app/(main)/bids/[id]/round-quote/page.tsx"
DECRYPT = "src/components/ca-opening-decrypt-card.tsx"

AUTO = "{ confirmLeave: () => Promise.resolve(true), isDirty: () => false }"

# (编号, 文件, 原文, 改成, 必须挂掉的用例名片段 or None)
MUTATIONS = [
    # ── 点链接 ──
    ("C01 脏不脏不看，干净也拦", CORE,
     "    const entry = dirtyEntry();\n    if (!entry) return;\n    const link = guardedLink(click);",
     f"    const entry = dirtyEntry() ?? {AUTO};\n    const link = guardedLink(click);",
     "不脏的时候点链接"),
    ("C02 已被处理过的点击、非左键也拦", CORE,
     "    if (click.defaultPrevented || click.button !== 0) return null;\n", "", "这些点击不拦"),
    ("C03 带修饰键的点击也拦", CORE,
     "    if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return null;\n", "", "这些点击不拦"),
    ("C04 下载链接也拦", CORE,
     '    if (anchor.hasAttribute("download")) return null;\n', "", "这些点击不拦"),
    ("C05 新窗口打开的链接也拦", CORE,
     '    if (opensElsewhere && opensElsewhere !== "_self") return null;\n', "", "这些点击不拦"),
    ("C07 外站链接也拦", CORE,
     "    if (!from || url.origin !== from.origin) return null;\n    if (url.protocol !== \"http:\" && url.protocol !== \"https:\") return null;\n    if (pageKey(url) === pageKey(from)) return null;\n    return { anchor, url };",
     "    if (!from) return null;\n    if (pageKey(url) === pageKey(from)) return null;\n    return { anchor, url };",
     "这些点击不拦"),
    ("C08 同一个页面的链接也拦", CORE,
     "    if (pageKey(url) === pageKey(from)) return null;\n    return { anchor, url };",
     "    return { anchor, url };", "这些点击不拦"),
    ("C09 吞点击时不阻止冒泡", CORE,
     "    click.preventDefault();\n    click.stopPropagation();\n    const id = ++askSeq;",
     "    click.preventDefault();\n    const id = ++askSeq;", "吞掉点击、弹确认"),
    ("C10 吞点击时不阻止默认行为", CORE,
     "    click.preventDefault();\n    click.stopPropagation();\n    const id = ++askSeq;",
     "    click.stopPropagation();\n    const id = ++askSeq;", "吞掉点击、弹确认"),
    ("C11 重放那一下又被自己拦", CORE,
     "          replaying = true;\n          try {\n            link.anchor.click();\n          } finally {\n            replaying = false;\n          }",
     "          link.anchor.click();", "重放那一下不再被拦"),
    ("C12 过时的答复也重放", CORE,
     "        if (id !== askSeq || !ok) return;\n        if (link.anchor.isConnected) {",
     "        if (!ok) return;\n        if (link.anchor.isConnected) {", "只重放后一次点的那个"),
    ("C13 链接不在页面上了还去点它", CORE,
     "        if (link.anchor.isConnected) {", "        if (true) {", "原链接已经不在页面上"),
    ("C14 取消也重放", CORE,
     "        if (id !== askSeq || !ok) return;\n        if (link.anchor.isConnected) {",
     "        if (id !== askSeq) return;\n        if (link.anchor.isConnected) {", "取消就不重放"),
    # ── 程序化跳转 ──
    ("C15 干净时也要问", CORE,
     "      const entry = dirtyEntry();\n      if (!entry || !leavesPage(args[0])) return navigateTo(...args);",
     f"      const entry = dirtyEntry() ?? {AUTO};\n      if (!leavesPage(args[0])) return navigateTo(...args);",
     "不脏时原样调用"),
    ("C16 只差锚点、外站地址也要问", CORE,
     "      if (!entry || !leavesPage(args[0])) return navigateTo(...args);",
     "      if (!entry) return navigateTo(...args);", "外站地址，不问直接走"),
    ("C17 去解析认不出的地址形式", CORE,
     '    if (typeof href !== "string") return false; // 认不出的地址形式不去解析，交给路由自己处理\n', "",
     "地址不是字符串"),
    # ── 后退与前进 ──
    ("C18 不脏也吞后退", CORE,
     "      else if (!entry) {", "      else if (false) {", "不脏的时候：后退直接放行"),
    ("C19 同一个页面的条目之间走动也拦", CORE,
     "      if (!away && !pending && samePage(here.href, current.href)) {\n        current = here;\n        reset();\n        return;\n      }\n", "",
     "页内锚点"),
    ("C56 同页走动之后原位不换", CORE,
     "        current = here;\n        reset();", "        reset();", "原位换成这一条"),
    ("C57 原位只按地址认", CORE,
     "    return here.index !== null && current.index !== null && here.index === current.index;\n", "    return false;\n",
     "条目序号没变，按序号认出原位"),
    ("C20 不拦路由（popstate 照常传给路由）", CORE,
     "    event.stopImmediatePropagation();\n    // 这一下是我们上一次发的走动走出来的",
     "    // 这一下是我们上一次发的走动走出来的", "后退：吞掉、按条目序号差弹回原位"),
    ("C21 弹回方向反了", CORE,
     "      if (delta !== 0) deps.history.go(-delta);", "      if (delta !== 0) deps.history.go(delta);", "弹回原位"),
    ("C22 不记用户走到了哪一条", CORE,
     "      if (pending) pending.steps = delta;\n", "", "回到用户选的那一条，不是只走一步"),
    ("C23 多步也只走一步", CORE,
     "    else deps.history.go(ask.steps);", "    else deps.history.back();", "回到用户选的那一条，不是只走一步"),
    ("C24 前进离开走成不动", CORE,
     "    if (ask.steps === 1) deps.history.forward();", "    if (ask.steps === -2) deps.history.forward();",
     "确认后往前进方向离开"),
    ("C25 回到原位也不离开", CORE,
     "    returning = false;\n    leaveIfHome();\n  }", "    returning = false;\n  }", "还没回到原位就点了确认"),
    ("C26 没回到原位就从半路离开", CORE,
     "    if (!atHome(where()) || ask.steps === null || ask.steps === 0) return;",
     "    if (ask.steps === null || ask.steps === 0) return;", "先回到原位再离开"),
    ("C27 半路上没人问了就撒手", CORE,
     "      if (away && !pending) returning = true;\n", "", "半路上守卫被卸载"),
    ("C28 回到原位不清「在外面」", CORE,
     "    away = false;\n    stopSearch();\n    returning = false;\n    leaveIfHome();",
     "    stopSearch();\n    returning = false;\n    leaveIfHome();", "的状态跟着清掉"),
    ("C29 回原位的路上路由改写地址也算原位变了", CORE,
     "    if (away) return;\n    current = where();", "    current = where();", "原位不跟着动"),
    ("C30 注销后还拦", CORE,
     "      entries.delete(entry);\n      if (pending && pending.entry === entry) pending = null;",
     "      if (pending && pending.entry === entry) pending = null;", "守卫注销后不再拦"),
    ("C31 放行标记不过期", CORE,
     "    passTimer = deps.setTimer(() => {\n      passTimer = null;\n      pass = 0;\n    }, deps.passTimeoutMs);\n", "",
     "放行标记过一会儿作废"),
    ("C32 往前走到头不掉头", CORE,
     "      deps.history.back();\n      armSearchTimer();\n    }, deps.searchTimeoutMs);",
     "    }, deps.searchTimeoutMs);", "等不到动静就掉头往回找"),
    ("C33 两个方向都走到头还接着找", CORE,
     "      if (search.turned) {\n        // 两个方向都走到头了，没找到原位：停下，不无限找\n        stopSearch();\n        return;\n      }\n", "",
     "两个方向都找不到原位"),
    ("C34 不数自己走了几步", CORE,
     "    if (search) search.net += search.dir;\n", "", "确认后回到用户选的那一条——弹回走了两步"),
    ("C35 没有条目序号时先往回猜", CORE,
     "    if (!search) search = { net: 0, dir: 1, turned: false, timer: null };",
     "    if (!search) search = { net: 0, dir: -1, turned: false, timer: null };", "先按后退猜"),
    ("C36 掉头之后还往前进方向走", CORE,
     "    if (search.dir > 0) deps.history.forward();\n    else deps.history.back();\n    armSearchTimer();",
     "    if (search.dir > 0) deps.history.forward();\n    armSearchTimer();", "按的其实是前进而且不止一步"),
    ("C37 走一步之后不等结果", CORE,
     "    else deps.history.back();\n    armSearchTimer();\n  }", "    else deps.history.back();\n  }", "先按后退猜"),
    # ── 评审后补的四个（评审指出测试缺口的那几处）──
    ("C58 放行标记不核减：确认离开一次之后，之后的后退一律放行", CORE,
     "      pass -= 1;\n", "", "放行那一下走完"),
    ("C59 写明在本窗口打开的链接不拦", CORE,
     '    if (opensElsewhere && opensElsewhere !== "_self") return null;\n',
     '    if (opensElsewhere) return null;\n', "在本窗口打开"),
    ("C60 框开着时走到同址条目：放给路由、不再问", CORE,
     "      if (!away && !pending && samePage(here.href, current.href)) {",
     "      if (!away && samePage(here.href, current.href)) {", "不另问"),
    ("C61 按地址认出原位时不换原位", CORE,
     "    current = here;\n    away = false;\n    stopSearch();\n    returning = false;\n    leaveIfHome();\n  }",
     "    away = false;\n    stopSearch();\n    returning = false;\n    leaveIfHome();\n  }", "原位换到这一条"),
    # ── 挂到页面上 ──
    ("C38 点击监听挂在冒泡阶段", CORE,
     '    host.document.addEventListener("click", onClick, true);', '    host.document.addEventListener("click", onClick, false);',
     "各包一层"),
    ("C39 卸下时不摘点击监听", CORE,
     '      host.document.removeEventListener("click", onClick, true);\n', "", "卸下之后"),
    ("C40 卸下之后监听还拦", CORE,
     "      if (attached) handleClick(event);", "      handleClick(event);", "卸下之后：监听移除"),
    ("C41 不包路由跳转", CORE,
     "      host.router.push = guardedPush;\n      host.router.replace = guardedReplace;\n", "", "各包一层"),
    ("C42 写地址栏之后不记位置", CORE,
     "        const result = before.apply(this, args);\n        noteLocation();\n        return result;",
     "        return before.apply(this, args);", "位置跟着记下"),
    ("C43 卸下时不还原路由方法", CORE,
     "      if (host.router.push === guardedPush) host.router.push = originalPush;\n      if (host.router.replace === guardedReplace) host.router.replace = originalReplace;\n",
     "", "都还原"),
    ("C44 卸下时无条件改写地址栏的方法", CORE,
     "      if (host.history.pushState === afterPushState) host.history.pushState = originalPushState;",
     "      host.history.pushState = originalPushState;", "不覆盖别人后来装上去的方法"),
    ("C45 路由实例改不动时报错", CORE,
     "    try {\n      host.router.push = guardedPush;\n      host.router.replace = guardedReplace;\n    } catch {\n      // 路由实例改不动（被冻结；或者框架不再给同一个实例）：程序化跳转这一路拦不住，\n      // 点链接那一路不受影响\n    }",
     "    host.router.push = guardedPush;\n    host.router.replace = guardedReplace;", "路由实例改不动"),
    ("C46 服务端也建单例", CORE,
     'typeof window === "undefined" ? null : createLeaveGuard(browserDeps());', "createLeaveGuard(browserDeps());",
     "popstate 监听在模块加载时登记"),
    ("C47 登记函数不判在不在浏览器里", CORE,
     'export function installPopstateGuard(): void {\n  if (typeof window === "undefined") return;',
     'export function installPopstateGuard(): void {\n  (globalThis as { window?: unknown }).window = (globalThis as { window?: unknown }).window ?? {};',
     "调登记函数不报错"),
    ("C48 监听重复登记", CORE,
     "  if (!host.__waterLeaveGuardPopstate) {\n    host.addEventListener(\"popstate\", (event) => host.__waterLeaveGuardPopstate?.(event));\n  }",
     '  host.addEventListener("popstate", (event) => host.__waterLeaveGuardPopstate?.(event));', "只登记一次"),
    ("C49 监听不转给守卫", CORE,
     "  host.__waterLeaveGuardPopstate = (event) => leaveGuard?.handlePopState(event);",
     "  host.__waterLeaveGuardPopstate = () => {};", "模块一加载就登记"),
    ("C50 模块加载时不登记", CORE,
     "\ninstallPopstateGuard();\n", "\n", "模块一加载就登记"),
    # ── 页面接线 ──
    ("W01 钩子又去改写写地址栏的方法", HOOK,
     "  const { confirm, dialog } = useConfirm();", "  const { confirm, dialog } = useConfirm();\n  history.pushState = history.pushState;",
     "钩子不再拦"),
    ("W02 确认框标题改了", HOOK, 'confirm({ title: "离开确认", message', 'confirm({ title: "提示", message', "标题与文案跟着页面走"),
    ("W03 钩子不挂原生离开确认", HOOK, '    window.addEventListener("beforeunload", onBeforeUnload);\n', "", "保留浏览器原生的离开确认"),
    ("W04 不脏的时候也触发原生确认", HOOK, "      if (!isDirty()) return;\n      e.preventDefault();", "      e.preventDefault();",
     "保留浏览器原生的离开确认"),
    ("W05 release 之后还拦", HOOK,
     "      !releasedRef.current\n      && (typeof", "      true\n      && (typeof", "release 之后本页不再拦"),
    ("W06 守卫不挂在根部", PROVIDERS, "      <LeaveGuardProvider />\n", "", "守卫挂在根部的 Providers 上"),
    ("W07 兜底跳转用包过的 push", PROVIDER, "    const push = router.push;\n    return leaveGuard.attach({\n      router,\n      document,\n      history: window.history,\n      navigate: (href) => push(href),",
     "    return leaveGuard.attach({\n      router,\n      document,\n      history: window.history,\n      navigate: (href) => router.push(href),", "兜底跳转用的是包之前的 push"),
    ("W08 深层导入框架内部模块", PROVIDER, 'import { useRouter } from "next/navigation";', 'import { useRouter } from "next/dist/client/components/navigation";',
     "公共的 useRouter"),
    ("W09 卸下时不还原写地址栏的方法", CORE,
     "      if (host.history.replaceState === afterReplaceState) host.history.replaceState = originalReplaceState;\n", "",
     "卸下之后：监听移除"),
    ("W10 写地址栏那一层又开始拦", CORE,
     "        const result = before.apply(this, args);\n        noteLocation();\n        return result;",
     "        if (Math.random() < 0) return undefined;\n        const result = before.apply(this, args);\n        noteLocation();\n        return result;",
     "只记位置、原样放行"),
    ("W11 提交成功后不放行", SUBMIT, "      releaseLeaveGuard();\n      toast.success(", "      toast.success(", "提交成功后的跳转先放行再走"),
    ("W12 意向未确认的回跳放行了", SUBMIT,
     '        toast.warning("请先确认参与意向，再投递标书");\n        router.push(`/bids/${projectId}`);\n        return;',
     '        releaseLeaveGuard();\n        toast.warning("请先确认参与意向，再投递标书");\n        router.push(`/bids/${projectId}`);\n        return;',
     "意向未确认时的回跳不豁免"),
    ("W13 解密卡文案没改", DECRYPT,
     "useLeaveGuard(busy, '正在解密/上传标书，请在本页等待完成，不要离开。')",
     "useLeaveGuard(busy, '正在解密/上传标书，现在离开会丢失全部进度，确定离开吗？')", "开标解密卡片"),
    ("W15 解密卡别处又说「会丢失全部进度」", DECRYPT,
     "  const [open, setOpen] = useState(false);\n",
     "  const [open, setOpen] = useState(false);\n  const LEGACY_LEAVE_NOTE = \"会丢失全部进度\";\n", "开标解密卡片"),
    ("W16 解密卡句末又带上了问句", DECRYPT,
      "请在本页等待完成，不要离开。')",
      "请在本页等待完成，不要离开。确定离开吗？')", "开标解密卡片"),
    ("W14 多轮报价页的「返回」不再后退", QUOTE, "onClick={() => router.back()}>\n            返回", "onClick={() => router.push('/bids')}>\n            返回",
     "「返回」仍然后退一步"),
]


def run():
    proc = subprocess.run(
        ["node_modules/.bin/tsx", "--test", "--test-reporter=tap", *FILES],
        cwd=str(APP), capture_output=True, text=True, timeout=240,
    )
    out = proc.stdout + "\n" + proc.stderr
    failed, errors = [], []
    lines = out.splitlines()
    for index, line in enumerate(lines):
        match = re.match(r"^\s*not ok \d+ - (.*)$", line)
        if match:
            failed.append(match.group(1).strip())
            reason = ""
            for follow in lines[index + 1:index + 12]:
                err = re.match(r"^\s*error: ['\"]?(.{0,110})", follow)
                if err:
                    reason = err.group(1)
                    break
            errors.append(reason)
    broken = "Transform failed" in out or "SyntaxError" in out
    return proc.returncode, failed, errors, broken, out


def main():
    only = sys.argv[1:]
    survivors, weak, broken_list = [], [], []
    for spec in MUTATIONS:
        mid, rel, old, new, expect = spec
        if only and not any(mid.startswith(o) for o in only):
            continue
        path = APP / rel
        assert str(path).startswith("/tmp/136e-mut/app/")
        original = path.read_text(encoding="utf-8")
        if original.count(old) != 1:
            print(f"!! {mid}: 原文出现 {original.count(old)} 次（应为 1）——变异体写错了，没跑")
            weak.append((mid, "原文不唯一"))
            continue
        path.write_text(original.replace(old, new), encoding="utf-8")
        try:
            code, failed, errors, broken, _ = run()
        finally:
            path.write_text(original, encoding="utf-8")
        if broken:
            broken_list.append(mid)
            print(f"!! {mid}: 变异体没编译过（SyntaxError / Transform failed），不算数")
            continue
        hit = [name for name in failed if name.startswith("# Subtest") is False]
        got_expect = (expect is None) or any(expect in name for name in failed)
        status = "杀掉" if failed else "存活"
        if not failed:
            survivors.append(mid)
        elif not got_expect:
            weak.append(mid)
            status = "杀掉（但不是指望的那条测试）"
        print(f"{status}: {mid} → 挂 {len(failed)} 条；首条原因：{(errors[0] if errors else '')[:90]}")
        if not got_expect:
            for name in failed[:8]:
                print("     ·", name)
    print()
    print(f"变异体 {len(MUTATIONS) if not only else len(only)}；存活 {len(survivors)}；没被指望的测试守住 {len(weak)}；没编译过 {len(broken_list)}")
    for mid in survivors:
        print("存活：", mid)
    for mid in weak:
        print("弱：", mid)
    for mid in broken_list:
        print("坏：", mid)


if __name__ == "__main__":
    main()
