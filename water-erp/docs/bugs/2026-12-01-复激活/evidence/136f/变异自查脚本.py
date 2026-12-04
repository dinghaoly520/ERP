#!/usr/bin/env python3
"""136f 变异自查：在 /tmp 镜像里逐个改坏源码，看测试抓不抓得住。

只动 /tmp/136f-mut/app 下的副本（钩子、提交页、注册页、用例、读源码用例公用的去注释函数，node_modules 是指到工作区的链接——拆的时候先删链接本身）；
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
# 第二轮（评审后的追加修复：删除草稿收起提示；恢复提示还开着时暂停落盘、内容一变就收起）
T_DELETE_CLOSE = "「删除草稿」成功之后把恢复提示收起"
T_PAUSED = "暂停落盘"
T_PAUSED_ENABLE = "刚启用就处在暂停中"
T_PROMPT_SHOWN = "恢复提示：没开着什么都不记"
T_PROMPT_DISMISS = "恢复提示：开着的时候内容变了就收起"
T_HELPER_WIRING = "才把提示收起——「提示开没开」和表单内容都在这个副作用的依赖里"
T_JUDGE_WIRING = "只有判「落盘」才标记未保存"
T_SUBMIT_PAUSE = "提交页：恢复提示还开着时自动保存暂停"
T_REGISTER_PAUSE = "注册页：恢复提示还开着时自动保存暂停"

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
     "}, [key, JSON.stringify(data), options.enabled, debounce, clearTick, options.paused]);",
     "}, [key, JSON.stringify(data), options.enabled, debounce, clearTick]);",
     T_DEPS),
    ("H02b 落盘副作用的依赖换个顺序（等价）", HOOK,
     "}, [key, JSON.stringify(data), options.enabled, debounce, clearTick, options.paused]);",
     "}, [clearTick, key, JSON.stringify(data), options.enabled, debounce, options.paused]);",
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
    # ── 第二轮：恢复提示还开着时暂停落盘 ──
    ("P01 判定里没有「暂停」：提示还开着照常落盘", HOOK,
     '  if (paused) return "paused";\n',
     "",
     T_PAUSED),
    ("P02 「暂停」排到记基线之前——刚启用就处在暂停中时不记基线", HOOK,
     ['  if (paused) return "paused";\n', "  if (!b.wasEnabled) {\n"],
     ["", '  if (paused) return "paused";\n  if (!b.wasEnabled) {\n'],
     T_PAUSED_ENABLE),
    ("P03 暂停期间也动「上一次判过的内容」——提示收起后这一下被当成「内容没变」", HOOK,
     '  if (paused) return "paused";\n',
     '  if (paused) { b.lastJson = json; return "paused"; }\n',
     T_PAUSED),
    ("H06 判定不传「暂停」", HOOK,
     ', json, options.paused === true) !== "save") return;',
     ', json) !== "save") return;',
     T_JUDGE_WIRING),
    ("H07 落盘副作用的依赖里去掉「暂停」——提示收起时不重跑，暂停期间的改动要等下一次输入才判到", HOOK,
     "debounce, clearTick, options.paused]);",
     "debounce, clearTick]);",
     T_DEPS),
    ("H08 「暂停」改用双重取反传进判定（等价）", HOOK,
     "options.paused === true) !==",
     "!!options.paused) !==",
     等价),
    ("H09 「暂停」直接传、不比 true（等价）", HOOK,
     "options.paused === true) !==",
     "options.paused) !==",
     等价),
    # ── 第二轮：提示还开着时内容一变就收起 ──
    ("R10 「收起」的判定取反——内容没变就收起、变了反而留着", HOOK,
     'return b.jsonAtShown === json ? "keep" : "dismiss";',
     'return b.jsonAtShown === json ? "dismiss" : "keep";',
     T_PROMPT_DISMISS),
    ("R11 提示刚出来时不记「这时候的内容」", HOOK,
     '    b.jsonAtShown = json;\n    return "shown";\n',
     '    return "shown";\n',
     T_PROMPT_SHOWN),
    ("R12 提示收起时不清「记着的内容」——下次提示一出来、内容对不上就当场被收起", HOOK,
     '    b.jsonAtShown = null;\n    return "closed";\n',
     '    return "closed";\n',
     T_PROMPT_DISMISS),
    ("K01 收起提示的副作用：依赖里去掉表单内容——用户开始填了提示也不收起，自动保存一直停着", HOOK,
     "  }, [open, json, dismiss]);",
     "  }, [open, dismiss]);",
     T_HELPER_WIRING),
    ("K02 收起提示的副作用：依赖里去掉「提示开没开」——第一次输入被当成「刚出来」", HOOK,
     "  }, [open, json, dismiss]);",
     "  }, [json, dismiss]);",
     T_HELPER_WIRING),
    ("K03 判出「收起」也不调用", HOOK,
     '=== "dismiss") dismiss();',
     '=== "dismiss") void 0;',
     T_HELPER_WIRING),
    ("K04 判的是「内容没变」却去收起提示", HOOK,
     '=== "dismiss") dismiss();',
     '=== "keep") dismiss();',
     T_HELPER_WIRING),
    ("K05 判定结果先存进变量再判（等价）", HOOK,
     '    if (judgeRecoveryPrompt(shown.current, open, json) === "dismiss") dismiss();\n',
     '    const verdict = judgeRecoveryPrompt(shown.current, open, json);\n    if (verdict === "dismiss") dismiss();\n',
     等价),
    # ── 第二轮：提交页 ──
    ("S20 提交页自动保存不传「暂停」——提示还开着就落盘", SUBMIT,
     ", { enabled: autoSaveReady, paused: showRecovery });",
     ", { enabled: autoSaveReady });",
     T_SUBMIT_PAUSE),
    ("S21 提交页不挂「内容一变就收起提示」——提示开着时自动保存一直停着", SUBMIT,
     "  useDismissRecoveryWhenDataChanges(showRecovery, form, () => setShowRecovery(false));\n",
     "",
     T_SUBMIT_PAUSE),
    ("S22 提交页「内容一变就收起」只看报价一个字段", SUBMIT,
     "useDismissRecoveryWhenDataChanges(showRecovery, form,",
     "useDismissRecoveryWhenDataChanges(showRecovery, form.bidPrice,",
     T_SUBMIT_PAUSE),
    ("S23 提交页「内容一变就收起」看的不是「提示开没开」", SUBMIT,
     "useDismissRecoveryWhenDataChanges(showRecovery, form,",
     "useDismissRecoveryWhenDataChanges(autoSaveReady, form,",
     T_SUBMIT_PAUSE),
    ("S24 提交页收起提示时顺手删掉浏览器里的旧草稿", SUBMIT,
     "useDismissRecoveryWhenDataChanges(showRecovery, form, () => setShowRecovery(false));",
     "useDismissRecoveryWhenDataChanges(showRecovery, form, () => { draft.discardDraft(); setShowRecovery(false); });",
     T_SUBMIT_PAUSE),
    ("S25 提交页自动保存的选项换个顺序（等价）", SUBMIT,
     "{ enabled: autoSaveReady, paused: showRecovery }",
     "{ paused: showRecovery, enabled: autoSaveReady }",
     等价),
    ("S26 提交页收起提示的回调写成带花括号的（等价）", SUBMIT,
     "form, () => setShowRecovery(false));",
     "form, () => { setShowRecovery(false); });",
     等价),
    ("S27 提交页「删除草稿」成功之后不收起恢复提示", SUBMIT,
     "      setShowRecovery(false); // 草稿已经删了",
     "      // 草稿已经删了",
     T_DELETE_CLOSE),
    ("S28 提交页「删除草稿」：删除请求还没发就收起恢复提示（请求失败草稿还在，提示已经没了）", SUBMIT,
     ["      setShowRecovery(false); // 草稿已经删了", "    setDeleting(true);\n    try {\n"],
     ["      // 草稿已经删了", "    setDeleting(true);\n    setShowRecovery(false);\n    try {\n"],
     T_DELETE_CLOSE),
    ("S29 提交页「删除草稿」：恢复提示在请求失败那一支才收起", SUBMIT,
     ["      setShowRecovery(false); // 草稿已经删了",
      "    } catch { /* API 层已全局错误 toast（服务端 error 文案，如 DRAFT_NOT_FOUND/DRAFT_NOT_DELETABLE） */ }"],
     ["      // 草稿已经删了", "    } catch { setShowRecovery(false); }"],
     T_DELETE_CLOSE),
    # ── 第二轮：注册页 ──
    ("G01 注册页自动保存不传「暂停」", REGISTER,
     ", { enabled: true, paused: showRecovery });",
     ", { enabled: true });",
     T_REGISTER_PAUSE),
    ("G02 注册页不挂「内容一变就收起提示」", REGISTER,
     "  useDismissRecoveryWhenDataChanges(showRecovery, draftData, () => setShowRecovery(false));\n",
     "",
     T_REGISTER_PAUSE),
    ("G03 注册页「内容一变就收起」只看基本信息一块", REGISTER,
     "useDismissRecoveryWhenDataChanges(showRecovery, draftData,",
     "useDismissRecoveryWhenDataChanges(showRecovery, draftData.basic,",
     T_REGISTER_PAUSE),
    ("G04 注册页收起提示时顺手删掉浏览器里的旧草稿", REGISTER,
     "draftData, () => setShowRecovery(false));",
     "draftData, () => { draft.discardDraft(); setShowRecovery(false); });",
     T_REGISTER_PAUSE),
    ("G05 注册页自动保存的选项换个顺序（等价）", REGISTER,
     "{ enabled: true, paused: showRecovery }",
     "{ paused: showRecovery, enabled: true }",
     等价),
    # ── 第二轮评审（2026-12-04）：「暂停」后面再「或」上别的条件 ──
    ("S30 提交页「暂停」多「或」上一个别的条件——提示已经收起、那个条件为真时自动保存还停着", SUBMIT,
     ", { enabled: autoSaveReady, paused: showRecovery });",
     ", { enabled: autoSaveReady, paused: showRecovery || deleting });",
     T_SUBMIT_PAUSE),
    ("G06 注册页「暂停」多「或」上一个别的条件——提示已经收起、那个条件为真时自动保存还停着", REGISTER,
     ", { enabled: true, paused: showRecovery });",
     ", { enabled: true, paused: showRecovery || verifying });",
     T_REGISTER_PAUSE),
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
