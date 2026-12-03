#!/usr/bin/env python3
"""136f 变异自查：在 /tmp 镜像里逐个改坏源码，看测试抓不抓得住。

只动 /tmp/136f-mut/app 下的副本（四个文件的真副本，node_modules 是指到工作区的链接——拆的时候先删链接本身）；
每个变异体跑一遍自动保存这一个套件，记录挂掉的用例。

变异体五项：(编号, 文件, 原文, 改成, 指望)
  · 原文、改成是字符串（改一处），或等长的字符串列表（一个变异体改几处）；每一处原文都必须恰好出现一次；
  · 指望 = 必须挂掉的用例名片段——挂掉的用例里没出现它，算「没被这一条测试守住」；
  · 指望 = None：只要挂掉就行；
  · 指望 = 等价：按设计不该挂（改动不影响行为）——挂了算误报。

用法：python3 -I 变异自查脚本.py [编号前缀...]
"""
import pathlib
import re
import subprocess
import sys

APP = pathlib.Path("/tmp/136f-mut/app")
assert str(APP) == "/tmp/136f-mut/app" and (APP / "src" / "hooks").is_dir()

HOOK = "src/hooks/use-auto-save.ts"
SUBMIT = "src/app/(main)/bids/[id]/submit/page.tsx"
REGISTER = "src/app/register/page.tsx"
FILES = ["src/lib/__tests__/use-auto-save.test.ts"]
等价 = "等价"

# 指望挂掉的用例（按名字片段找）
T_SWALLOW = "清除草稿后的第一次变化被吞掉"
T_REVOKE = "清除草稿但表单没被清空"
T_BASELINE = "记基线时把「吞掉下一次」清掉"
T_DEPS = "也跟着「清除次数」重跑"
T_CLEAR_WIRING = "清除草稿时落盘副作用在这一次提交里重跑"
T_DISCARD_WIRING = "「丢弃」只丢打开页面时读到的那一份草稿"
T_SUBMIT_DISCARD = "提交页：「丢弃」恢复提示改调 discardDraft"
T_SUBMIT_DELETE = "提交页：「删除草稿」里清空表单和清除草稿在同一段同步代码里"
T_REGISTER = "注册页：「重新开始」恢复提示改调 discardDraft"

REVOKE_BLOCK = (
    "    b.suppressNext = false;\n"
    '    if (json === b.lastJson) return "unchanged"; // 清除草稿时表单没被清空：没什么可吞的，标记当场撤掉\n'
)
DISCARD_GUARD = "    if (!current || current.ts !== foundTsRef.current) return;\n"

MUTATIONS = [
    # ── 判定（纯函数） ──
    ("J01 表单没被清空时不撤「吞掉下一次」——标记留到用户的下一次改动", HOOK,
     REVOKE_BLOCK,
     '    if (json === b.lastJson) return "unchanged"; // 清除草稿时表单没被清空：没什么可吞的，标记当场撤掉\n'
     "    b.suppressNext = false;\n",
     T_REVOKE),
    ("J02 内容没变也当成「表单被清空的那一下」吞掉", HOOK,
     '    if (json === b.lastJson) return "unchanged"; // 清除草稿时表单没被清空：没什么可吞的，标记当场撤掉\n',
     "",
     T_REVOKE),
    ("J03 记基线时不清「吞掉下一次」", HOOK,
     "    b.suppressNext = false; // 基线是启用时的内容，之后的变化都是用户的：之前留下的「吞掉下一次」作废\n",
     "",
     T_BASELINE),
    ("J04 吞的那一支整个去掉——清除草稿后表单被清空的那一下照常存成草稿", HOOK,
     "  if (b.suppressNext) {\n" + REVOKE_BLOCK +
     "    b.lastJson = json;\n"
     '    return "swallowed";\n'
     "  }\n",
     "",
     T_SWALLOW),
    ("J05 吞掉时不记内容", HOOK,
     "    b.lastJson = json;\n"
     '    return "swallowed";\n',
     '    return "swallowed";\n',
     T_SWALLOW),
    # ── 钩子接线：清除草稿 ──
    ("H01 清除草稿不让落盘副作用重跑（「吞掉下一次」留到下一次改动）", HOOK,
     "    setClearTick((t) => t + 1);\n",
     "",
     T_CLEAR_WIRING),
    ("H02 落盘副作用的依赖里去掉「清除次数」", HOOK,
     "}, [key, JSON.stringify(data), options.enabled, debounce, clearTick]);",
     "}, [key, JSON.stringify(data), options.enabled, debounce]);",
     T_DEPS),
    ("H02b 落盘副作用的依赖换个顺序（等价）", HOOK,
     "}, [key, JSON.stringify(data), options.enabled, debounce, clearTick]);",
     "}, [clearTick, key, JSON.stringify(data), options.enabled, debounce]);",
     等价),
    ("H03 清除草稿不置「吞掉下一次」", HOOK,
     "    baseline.current.suppressNext = true; // 清除后表单清空的回写不制造幻影草稿\n",
     "",
     T_CLEAR_WIRING),
    ("H04 清除草稿不清「已自动保存」", HOOK,
     "    setLastSavedAt(null); // 草稿清掉了，「已自动保存」跟着清掉\n",
     "",
     T_CLEAR_WIRING),
    ("H05 清除草稿不清未保存标记", HOOK,
     "    setDirty(false);\n    setLastSavedAt(null);",
     "    setLastSavedAt(null);",
     T_CLEAR_WIRING),
    # ── 钩子接线：「丢弃」 ──
    ("D01 「丢弃」不认是哪一份，存着的草稿直接删", HOOK,
     DISCARD_GUARD,
     "",
     T_DISCARD_WIRING),
    ("D01b 「丢弃」判出「不是读到的那一份」却不返回，照删", HOOK,
     DISCARD_GUARD,
     "    if (!current || current.ts !== foundTsRef.current) { /* 什么都不做 */ }\n",
     T_DISCARD_WIRING),
    ("D01c 「丢弃」的判定取反——读到的那一份留下，用户这次存的删掉", HOOK,
     DISCARD_GUARD,
     "    if (current && current.ts === foundTsRef.current) return;\n",
     T_DISCARD_WIRING),
    ("D02 打开页面时不记读到的那份草稿的存储时间", HOOK,
     "foundTsRef.current = existing ? existing.ts : null;",
     "foundTsRef.current = null;",
     T_DISCARD_WIRING),
    ("D03 「丢弃」也停在途的保存", HOOK,
     DISCARD_GUARD,
     DISCARD_GUARD + "    if (timer.current) clearTimeout(timer.current);\n",
     T_DISCARD_WIRING),
    ("D04 「丢弃」也置「吞掉下一次」", HOOK,
     DISCARD_GUARD,
     DISCARD_GUARD + "    baseline.current.suppressNext = true;\n",
     T_DISCARD_WIRING),
    ("D05 「丢弃」也清未保存标记", HOOK,
     DISCARD_GUARD,
     DISCARD_GUARD + "    setDirty(false);\n",
     T_DISCARD_WIRING),
    ("D06 「丢弃」不删浏览器里存着的那一份", HOOK,
     "      localStorage.removeItem(PREFIX + key);\n"
     "    } catch { /* ignore */ }\n"
     "    setHasDraft(false);\n"
     "    setStoredAt(null);\n"
     "  }, [key]);",
     "    } catch { /* ignore */ }\n"
     "    setHasDraft(false);\n"
     "    setStoredAt(null);\n"
     "  }, [key]);",
     T_DISCARD_WIRING),
    ("D07 「丢弃」也清「已自动保存」", HOOK,
     DISCARD_GUARD,
     DISCARD_GUARD + "    setLastSavedAt(null);\n",
     T_DISCARD_WIRING),
    # ── 提交页怎么调 ──
    ("S01 提交页「丢弃」改回清除草稿", SUBMIT,
     "  function discardRecovery() {\n    draft.discardDraft();\n    setShowRecovery(false);\n  }",
     "  function discardRecovery() {\n    draft.clearDraft();\n    setShowRecovery(false);\n  }",
     T_SUBMIT_DISCARD),
    ("S02 提交页「丢弃」的调用只剩注释里的一句", SUBMIT,
     "    draft.discardDraft();\n    setShowRecovery(false);\n  }",
     "    // draft.discardDraft();\n    setShowRecovery(false);\n  }",
     T_SUBMIT_DISCARD),
    ("S03 提交页「删除草稿」不清本地草稿", SUBMIT,
     "      draft.clearDraft(); // 本地自动草稿缓存（localStorage）\n",
     "",
     T_SUBMIT_DISCARD),
    ("S04 提交页提交成功之后不清本地草稿", SUBMIT,
     "      draft.clearDraft();\n      // 标书已落库",
     "      // 标书已落库",
     T_SUBMIT_DISCARD),
    ("S05 提交页「删除草稿」：清空表单之后等一下再清除草稿（分在两次提交里）", SUBMIT,
     "      setForm(EMPTY_FORM); // 清空表单各字段\n",
     "      setForm(EMPTY_FORM); // 清空表单各字段\n      await Promise.resolve();\n",
     T_SUBMIT_DELETE),
    ("S06 提交页「删除草稿」：请求发出之前就清除本地草稿（和清空表单分在两次提交里）", SUBMIT,
     ["    setDeleting(true);\n    try {\n", "      draft.clearDraft(); // 本地自动草稿缓存（localStorage）\n"],
     ["    setDeleting(true);\n    draft.clearDraft(); // 本地自动草稿缓存（localStorage）\n    try {\n", ""],
     T_SUBMIT_DELETE),
    ("S07 提交页「丢弃」按钮不接这个处理函数（接到了「恢复草稿」上）", SUBMIT,
     '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>',
     '<SpButton variant="xs" onClick={acceptRecovery}>丢弃</SpButton>',
     T_SUBMIT_DISCARD),
    ("S08 提交页「恢复草稿」里也清除草稿（多出第三处清除）", SUBMIT,
     "    if (d) setForm((prev) => ({ ...prev, ...d }));\n",
     "    if (d) setForm((prev) => ({ ...prev, ...d }));\n    draft.clearDraft();\n",
     T_SUBMIT_DISCARD),
    ("S09 提交页「丢弃」的处理函数里多一句什么都不做的（等价）", SUBMIT,
     "  function discardRecovery() {\n    draft.discardDraft();\n    setShowRecovery(false);\n  }",
     "  function discardRecovery() {\n    draft.discardDraft();\n    void 0;\n    setShowRecovery(false);\n  }",
     等价),
    ("S10 提交页「丢弃」的处理函数改成箭头函数、先收提示再丢草稿（同一次提交里，等价）", SUBMIT,
     "  function discardRecovery() {\n    draft.discardDraft();\n    setShowRecovery(false);\n  }",
     "  const discardRecovery = () => {\n    setShowRecovery(false);\n    draft.discardDraft();\n  };",
     等价),
    ("S11 提交页「删除草稿」里改用可选链调用清除草稿（等价）", SUBMIT,
     "      draft.clearDraft(); // 本地自动草稿缓存（localStorage）\n",
     "      draft?.clearDraft(); // 本地自动草稿缓存（localStorage）\n",
     等价),
    ("S12 提交页「丢弃」按钮包一层箭头函数再调（等价）", SUBMIT,
     '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>',
     '<SpButton variant="xs" onClick={() => discardRecovery()}>丢弃</SpButton>',
     等价),
    # ── 注册页怎么调 ──
    ("R01 注册页「重新开始」改回清除草稿", REGISTER,
     "  function discardRecovery() { draft.discardDraft(); setShowRecovery(false); }",
     "  function discardRecovery() { draft.clearDraft(); setShowRecovery(false); }",
     T_REGISTER),
    ("R02 注册页补正回填改成异步：回填之后等一下再清除草稿（分在两次提交里）", REGISTER,
     ["  function applyCorrectionDraft(d: any) {\n", "    draft.clearDraft(); // 补正覆盖本机草稿\n"],
     ["  async function applyCorrectionDraft(d: any) {\n", "    await Promise.resolve();\n    draft.clearDraft(); // 补正覆盖本机草稿\n"],
     T_REGISTER),
    ("R03 注册页补正重新提交成功之后不清本地草稿", REGISTER,
     "        draft.clearDraft();\n        toast.success(\"补正已重新提交，请等待审核\");",
     "        toast.success(\"补正已重新提交，请等待审核\");",
     T_REGISTER),
    ("R04 注册页注册提交成功之后不清本地草稿", REGISTER,
     "      draft.clearDraft();\n      persistRegSession(null);",
     "      persistRegSession(null);",
     T_REGISTER),
    ("R05 注册页补正回填改成异步：等一下之后才开始回填（回填和清除仍在同一段同步代码里）", REGISTER,
     "  function applyCorrectionDraft(d: any) {\n",
     "  async function applyCorrectionDraft(d: any) {\n    await Promise.resolve();\n",
     等价),
    ("R06 注册页「重新开始」按钮不接这个处理函数（接到了「继续填写」上）", REGISTER,
     '<button type="button" className="reg-btn reg-btn--ghost" onClick={discardRecovery}>重新开始</button>',
     '<button type="button" className="reg-btn reg-btn--ghost" onClick={acceptRecovery}>重新开始</button>',
     T_REGISTER),
    ("R07 注册页补正回填里不清除草稿", REGISTER,
     "    draft.clearDraft(); // 补正覆盖本机草稿\n",
     "",
     T_REGISTER),
    ("R08 注册页「重新开始」的处理函数展开成多行、多一句什么都不做的（等价）", REGISTER,
     "  function discardRecovery() { draft.discardDraft(); setShowRecovery(false); }",
     "  function discardRecovery() {\n    draft.discardDraft();\n    void 0;\n    setShowRecovery(false);\n  }",
     等价),
    ("R09 注册页「重新开始」按钮包一层箭头函数再调（等价）", REGISTER,
     '<button type="button" className="reg-btn reg-btn--ghost" onClick={discardRecovery}>重新开始</button>',
     '<button type="button" className="reg-btn reg-btn--ghost" onClick={() => discardRecovery()}>重新开始</button>',
     等价),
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
            # 失败原因：`error: 一行` 直接取；`error: |-` 是多行，取块里第一行非空的
            reason = ""
            for j in range(index + 1, min(index + 24, len(lines))):
                err = re.match(r"^\s*error: (.*)$", lines[j])
                if not err:
                    continue
                reason = err.group(1).strip()
                if reason in ("|-", "|", ">"):
                    for k in range(j + 1, min(j + 8, len(lines))):
                        if lines[k].strip():
                            reason = lines[k].strip()
                            break
                break
            errors.append(reason.strip("'\""))
    broken = "Transform failed" in out or "SyntaxError" in out or "Cannot find module" in out
    return proc.returncode, failed, errors, broken, out


def main():
    only = sys.argv[1:]
    survivors, weak, broken_list, false_alarms, equivalents = [], [], [], [], []
    ran = 0
    for spec in MUTATIONS:
        assert len(spec) == 5, "变异体要五项：编号、文件、原文、改成、指望"
        mid, rel, old, new, expect = spec
        if only and not any(mid.startswith(o) for o in only):
            continue
        ran += 1
        path = APP / rel
        assert str(path).startswith("/tmp/136f-mut/app/")
        # 原文、改成可以是字符串（改一处），也可以是等长的字符串列表（一个变异体改几处）
        olds = old if isinstance(old, list) else [old]
        news = new if isinstance(new, list) else [new]
        assert olds and len(olds) == len(news), "原文与改成要一一对应"
        original = path.read_text(encoding="utf-8")
        mutated, bad = original, None
        for one_old, one_new in zip(olds, news):
            if mutated.count(one_old) != 1:
                bad = (one_old, mutated.count(one_old))
                break
            mutated = mutated.replace(one_old, one_new)
        if bad is not None:
            print(f"!! {mid}: 原文出现 {bad[1]} 次（应为 1），没跑：{bad[0][:70]!r}")
            weak.append((mid, "原文不唯一"))
            continue
        path.write_text(mutated, encoding="utf-8")
        try:
            code, failed, errors, broken, _ = run()
        finally:
            path.write_text(original, encoding="utf-8")
        if broken:
            broken_list.append(mid)
            print(f"!! {mid}: 变异体没编译过（SyntaxError / Transform failed），不算数")
            continue
        if expect == 等价:
            if failed:
                false_alarms.append(mid)
                print(f"误报（按设计不该挂，却挂了 {len(failed)} 条）: {mid}")
            else:
                equivalents.append(mid)
                print(f"等价（测试照常通过）: {mid}")
            continue
        got_expect = (expect is None) or any(expect in name for name in failed)
        status = "杀掉" if failed else "存活"
        if not failed:
            survivors.append(mid)
        elif not got_expect:
            weak.append(mid)
            status = "杀掉（但不是指望的那条测试）"
        print(f"{status}: {mid} → 挂 {len(failed)} 条；首条原因：{(errors[0] if errors else '')[:100]}")
        if not got_expect:
            for name in failed[:8]:
                print("     ·", name)
    print()
    print(f"变异体 {ran}；存活 {len(survivors)}；没被指望的测试守住 {len(weak)}；没编译过 {len(broken_list)}；"
          f"等价 {len(equivalents)}；等价的被误报 {len(false_alarms)}")
    for mid in survivors:
        print("存活：", mid)
    for mid in weak:
        print("弱：", mid)
    for mid in broken_list:
        print("坏：", mid)
    for mid in false_alarms:
        print("误报：", mid)
    return 1 if (survivors or weak or broken_list or false_alarms) else 0


if __name__ == "__main__":
    sys.exit(main())
