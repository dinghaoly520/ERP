#!/usr/bin/env python3
"""136n 收尾：四条新用例的变异自查。

在 /tmp 镜像里把「改好的页面」逐个改坏，跑镜像里的用例副本（不碰工作区），每个变异体记：
退出码、红在哪几条、哪几句话、有没有非断言报错。先跑一遍不改的做对照（应当全绿）。
标「应当绿」的是「改了但不算改坏」（缩进变了、只是注释）：用来证明用例不会为这种改动误红。

用法：python3 mut_tests.py <输出前缀>
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

WT = Path("/home/asus/桌面/ERP/.worktrees/136n-followup/water-erp")
MIR = Path("/tmp/136nf/base-check/apps")
NODE = ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--test"]
TSX = [str(WT / "apps/supplier-portal-next/node_modules/.bin/tsx"), "--test"]
OUT = sys.argv[1]


def apply(text, edits):
    """edits: (find, replace, mode)。mode = 'all' | 'first' | ('after', anchor)。任何一步没替换到就报错。"""
    for find, replace, mode in edits:
        if mode == "all":
            assert find in text, f"找不到要替换的文字：{find!r}"
            text = text.replace(find, replace)
        else:
            if isinstance(mode, tuple):
                at = text.find(mode[1])
                assert at >= 0, f"找不到锚点：{mode[1]!r}"
            else:
                at = 0
            i = text.find(find, at)
            assert i >= 0, f"找不到要替换的文字：{find!r}"
            text = text[:i] + replace + text[i + len(find):]
    return text


def indent_block(text, first_line, spaces):
    """把从 first_line 那一行起、到下一个缩进回退到同一层之前的整块多缩 spaces 格（模拟重新排版）"""
    lines = text.split("\n")
    i = lines.index(first_line)
    base = len(first_line) - len(first_line.lstrip())
    j = i
    while j + 1 < len(lines) and (lines[j + 1].strip() == "" or len(lines[j + 1]) - len(lines[j + 1].lstrip()) > base):
        j += 1
    for k in range(i, j + 1):
        if lines[k].strip():
            lines[k] = " " * spaces + lines[k]
    return "\n".join(lines)


RETRY_ALL_HEAD = "const retryAll = useCallback(() => {\n    setRetryTick((t) => t + 1);\n    return loadData();\n  }, [loadData]);"
W3_FETCH = "const fetchStages = useCallback(async () => {\n    const keys = await api<string[]>('/stages');\n    setStages(keys);\n    setStage(k => k || keys[0] || '');\n    return keys;\n  }, []);"
W3_RETRY = "const retry = useCallback(async () => {\n    if (stage) { await reload(); return; }\n    setLoading(true);\n    setError(null);\n    try {\n      if ((await fetchStages()).length === 0) setLoading(false);\n    } catch (e) {\n      setError(userFacingMessage(e, STAGES_FAIL_MSG));\n      setLoading(false);\n    }\n  }, [stage, reload, fetchStages]);"
W3_FETCH_WITH_COMMENT = ("/* 取阶段列表：进页面时取，出错块里的「刷新」也用它。取到以后选中第一个阶段（已经选中的不动）。\n"
                           "     取不到时页面上显示的那一句经 userFacingMessage 取：接口给的中文说明才给用户看，网络层的原始报错换成兜底那一句 */\n"
                           "  const STAGES_FAIL_MSG = '阶段列表加载失败';\n  " + W3_FETCH)
W3_RETRY_WITH_COMMENT = "/* 出错块里的「刷新」：有选中的阶段就重读规则；没有（阶段列表自己没取到）就先把阶段列表取回来\n     ——取到以后 reload 跟着 stage 变化自动重读规则，取不到照旧把原因显示出来。\n     此前只调 reload，而 reload 没有选中的阶段时一开头就返回，点了没反应（2026-12-04 修复） */\n  " + W3_RETRY

CASES = [
    {
        "name": "W1 首页公告区",
        "portal": "public-portal",
        "files": ["public-portal/src/app/home-client.tsx", "public-portal/src/lib/home-announce-block.test.ts"],
        "page": "public-portal/src/app/home-client.tsx",
        "test": "src/lib/home-announce-block.test.ts",
        "runner": NODE,
        "muts": [
            ("撤掉空态那一支「没有出错」的条件（回到改之前）", "红",
             [("!announcementsLoading && !announcementsError ? (", "!announcementsLoading ? (", "all")]),
            ("空态那一支去掉「读取中」的条件", "红",
             [("!announcementsLoading && !announcementsError ? (", "!announcementsError ? (", "all")]),
            ("读取中、出错两个分支调换先后", "红",
             [(") : announcementsLoading ? (", ") : @TMP@ ? (", "all"),
              (") : announcementsError ? (", ") : announcementsLoading ? (", "all"),
              (") : @TMP@ ? (", ") : announcementsError ? (", "all")]),
            ("出错那一支的按钮不再重新取公告", "红",
             [('<button onClick={loadAnnouncements} className="neu-btn-soft">刷新</button>',
               '<button onClick={() => {}} className="neu-btn-soft">刷新</button>', "all")]),
            ("出错那一支的按钮改叫「重试」", "红",
             [('<button onClick={loadAnnouncements} className="neu-btn-soft">刷新</button>',
               '<button onClick={loadAnnouncements} className="neu-btn-soft">重试</button>', "all")]),
            ("空态那一支的字改了", "红",
             [("」暂无公告</span>", "」暂无数据</span>", "all")]),
            ("出错那一支的字改了", "红",
             [("<span>公告加载失败</span>", "<span>公告读取失败</span>", "all")]),
            ("空态那一支里也写上出错的话", "红",
             [("」暂无公告</span>", "」暂无公告（加载失败时也这样显示）</span>「公告加载失败」", "all")]),
            ("加载中与出错之间多插一个三元分支（截走出错态）", "红",
             [("            ) : announcementsError ? (\n",
               "            ) : announcementsError && !announcementsLoading ? (\n              <div>拦截</div>\n            ) : announcementsError ? (\n", "all")]),
            ("列表与加载中之间多插一个带条件的三元分支", "红",
             [("            ) : announcementsLoading ? (\n",
               "            ) : announcementsError && !featuredItem ? (\n              <div>拦截</div>\n            ) : announcementsLoading ? (\n", "all")]),
            ("整条条件链多缩进两格（重新排版，不算改坏）", "绿", ["INDENT"]),
            ("块注释里抄了一段空态分支开头（不算改坏）", "绿",
             [("{/* ── 内容网格 ── */}",
               "{/* ── 内容网格 ── */}\n{/* 旧写法：\n{currentAnnounce && !featuredItem && !announcementsLoading && !announcementsError ? (\n*/}", "all")]),
        ],
    },
    {
        "name": "W2 驾驶舱横幅",
        "portal": "mobile-portal",
        "files": ["mobile-portal/src/app/(main)/dashboard/page.tsx", "mobile-portal/src/lib/__tests__/dashboard-retry.test.ts"],
        "page": "mobile-portal/src/app/(main)/dashboard/page.tsx",
        "test": "src/lib/__tests__/dashboard-retry.test.ts",
        "runner": NODE,
        "muts": [
            ("横幅只让重取信号加一（回到改之前）", "红",
             [("onRetry={() => { void retryAll(); }}", "onRetry={() => setRetryTick((t) => t + 1)}", "all")]),
            ("横幅只重读主数据、不带动其它几块", "红",
             [("onRetry={() => { void retryAll(); }}", "onRetry={() => { void loadData(); }}", "all")]),
            ("处理函数不重读主数据", "红",
             [("    return loadData();\n  }, [loadData]);", "  }, [loadData]);", "all")]),
            ("处理函数不让重取信号加一", "红",
             [("const retryAll = useCallback(() => {\n    setRetryTick((t) => t + 1);\n", "const retryAll = useCallback(() => {\n", "all")]),
            ("下拉刷新不用这个处理函数", "红",
             [("const { pull, refreshing } = usePullToRefresh(retryAll);",
               "const { pull, refreshing } = usePullToRefresh(\n    useCallback(() => {\n      setRetryTick((t) => t + 1);\n      return loadData();\n    }, [loadData]),\n  );", "all")]),
            ("主数据的读取跟着重取信号重跑（同一次会取两遍）", "红",
             [("}, [queryRange.startDate, queryRange.endDate, companyIds]);",
               "}, [queryRange.startDate, queryRange.endDate, companyIds, retryTick]);",
               ("after", "const loadData = useCallback(() => {"))]),
            ("主数据的读取把 retryTick 写进多行依赖数组", "红",
             [("}, [queryRange.startDate, queryRange.endDate, companyIds]);",
               "}, [\n    queryRange.startDate,\n    retryTick,\n  ]);",
               ("after", "const loadData = useCallback(() => {"))]),
            ("主数据的读取新增一个合理依赖（不算改坏）", "绿",
             [("}, [queryRange.startDate, queryRange.endDate, companyIds]);",
               "}, [queryRange.startDate, queryRange.endDate, companyIds, someLegitDep]);",
               ("after", "const loadData = useCallback(() => {"))]),
            ("块注释里抄了一段下拉刷新代码（不算改坏）", "绿",
             [("const { pull, refreshing } = usePullToRefresh(retryAll);",
               "/* 旧注释：\n  const { pull, refreshing } = usePullToRefresh(retryAll);\n  */\n  const { pull, refreshing } = usePullToRefresh(retryAll);", "all")]),
            ("处理函数整块多缩进两格（重新排版，不算改坏）", "绿",
             ["INDENT:  const retryAll = useCallback(() => {"]),
        ],
    },
    {
        "name": "W3 合规规则页",
        "portal": "web",
        "files": ["web/src/app/(main)/admin/compliance-rules/page.tsx", "web/src/lib/compliance-rules-retry.test.ts"],
        "page": "web/src/app/(main)/admin/compliance-rules/page.tsx",
        "test": "src/lib/compliance-rules-retry.test.ts",
        "runner": [str(WT / "apps/web/node_modules/.bin/tsx"), "--test"],
        "muts": [
            ("出错块里的按钮只重读规则（回到改之前）", "红",
             [("onClick={() => void retry()}", "onClick={() => void reload()}", "all")]),
            ("「刷新」没有选中阶段时直接返回，不取阶段列表", "红",
             [(W3_RETRY, W3_RETRY.replace("    if (stage) { await reload(); return; }\n",
                                          "    if (!stage) return;\n    await reload();\n"), "all")]),
            ("取不到阶段列表时不停下读取标记（停在骨架屏上）", "红",
             [(W3_RETRY, W3_RETRY.replace("      setLoading(false);\n    }\n  }, [stage", "    }\n  }, [stage"), "all")]),
            ("取不到阶段列表时不把原因显示出来", "红",
             [(W3_RETRY, W3_RETRY.replace("      setError(userFacingMessage(e, STAGES_FAIL_MSG));\n      setLoading(false);\n",
                                          "      setLoading(false);\n"), "all")]),
            ("「刷新」自己再写一份取阶段列表，不走那个函数", "红",
             [("if ((await fetchStages()).length === 0) setLoading(false);",
               "if ((await api<string[]>('/stages')).length === 0) setLoading(false);", "all")]),
            ("取到空列表时不停下读取标记", "红",
             [("      if ((await fetchStages()).length === 0) setLoading(false);\n", "", "all")]),
            ("进页面那一次改回直接拿异常的 message", "红",
             [("try { await fetchStages(); } catch (e) { setError(userFacingMessage(e, STAGES_FAIL_MSG)); }",
               "try { await fetchStages(); } catch (e) { setError((e as Error).message); }", "all")]),
            ("进页面那一次改回直接在效果里调 fetchStages()（多一条 lint 警告的写法）", "红",
             [("  useEffect(() => {\n    void (async () => {\n      try { await fetchStages(); } catch (e) { setError(userFacingMessage(e, STAGES_FAIL_MSG)); }\n    })();\n  }, [fetchStages]);",
               "  useEffect(() => { fetchStages().catch(e => setError(userFacingMessage(e, STAGES_FAIL_MSG))); }, [fetchStages]);", "all")]),
            ("「刷新」里改回直接拿异常的 message", "红",
             [(W3_RETRY, W3_RETRY.replace("setError(userFacingMessage(e, STAGES_FAIL_MSG));", "setError((e as Error).message);"), "all")]),
            ("进页面那一次不用这个函数（回到改之前的写法）", "红",
             [("  useEffect(() => {\n    void (async () => {\n      try { await fetchStages(); } catch (e) { setError(userFacingMessage(e, STAGES_FAIL_MSG)); }\n    })();\n  }, [fetchStages]);",
               "  useEffect(() => {\n    api<string[]>('/stages').then(keys => {\n      setStages(keys);\n      setStage(k => k || keys[0] || '');\n    }).catch(e => setError(userFacingMessage(e, STAGES_FAIL_MSG)));\n  }, []);", "all")]),
            ("取阶段列表的函数依赖变了", "红",
             [(W3_FETCH, W3_FETCH.replace("}, []);", "}, [stage]);"), "all")]),
            ("取阶段列表的函数取到后不选中第一个阶段", "红",
             [(W3_FETCH, W3_FETCH.replace("    setStage(k => k || keys[0] || '');\n", ""), "all")]),
            ("「刷新」的处理函数挪到取阶段列表的函数前面", "红",
             [(W3_RETRY_WITH_COMMENT + "\n\n", "", "all"),
              (W3_FETCH_WITH_COMMENT, W3_RETRY_WITH_COMMENT + "\n\n" + W3_FETCH_WITH_COMMENT, "all")]),
            ("出错块里的按钮改叫「重试」", "红",
             [('<button onClick={() => void retry()} className="neu-btn-soft"><RefreshCw size={15} />刷新</button>',
               '<button onClick={() => void retry()} className="neu-btn-soft"><RefreshCw size={15} />重试</button>', "all")]),
            ("删掉跟着 stage 变化重读规则的副作用（页面停在骨架屏上）", "红",
             [("  useEffect(() => { void reload(); }, [reload]);\n", "", "all")]),
            ("重读规则的依赖数组去掉 stage", "红",
             [("  }, [stage]);\n", "  }, []);\n", ("after", "const reload = useCallback(async () => {"))]),
            ("重读规则的 finally 里删掉 setLoading(false)", "红",
             [("    } finally {\n      setLoading(false);\n    }", "    } finally {\n      // dropped\n    }",
               ("after", "const reload = useCallback(async () => {"))]),
            ("注释里提到 '/stages'（不算改坏）", "绿",
             [("const STAGES_FAIL_MSG = '阶段列表加载失败';",
               "// 后端路径：'/stages'\n  const STAGES_FAIL_MSG = '阶段列表加载失败';", "all")]),
        ],
    },
    {
        "name": "W5 开标大厅那一块的说法",
        "portal": "supplier-portal-next",
        "files": ["supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx",
                  "supplier-portal-next/src/lib/__tests__/hall-exchange-wording.test.ts",
                  "supplier-portal-next/src/lib/__tests__/helpers/strip-comments.ts"],
        "page": "supplier-portal-next/src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx",
        "test": "src/lib/__tests__/hall-exchange-wording.test.ts",
        "runner": TSX,
        "muts": [
            ("卡片标题回到「会话加载失败」", "红",
             [('title="大厅交流暂不可用"', 'title="会话加载失败"', "all")]),
            ("提示回到「加载供应商信息失败，会话暂不可用」", "红",
             [('toast.error("供应商身份信息加载失败，大厅交流暂不可用")',
               'toast.error("加载供应商信息失败，会话暂不可用")', "all")]),
            ("读取中的提示回到「加载供应商信息中…」", "红",
             [(">正在加载大厅交流…<", ">加载供应商信息中…<", "all")]),
            ("卡片标题换成别的说法（用例认的是这一句）", "红",
             [('title="大厅交流暂不可用"', 'title="大厅交流加载失败"', "all")]),
            ("只多了一行注释，注释里写着旧的说法（不算改坏）", "绿",
             [("  async function retryProfile() {",
               "  // 这一张卡原来写「会话加载失败」「加载供应商信息中」，2026-12-04 改\n  async function retryProfile() {", "all")]),
        ],
    },
]


def run(case):
    cwd = MIR / case["portal"]
    p = subprocess.run(case["runner"] + [case["test"]], cwd=cwd, capture_output=True, text=True, timeout=240)
    out = p.stdout + p.stderr
    # 只看末尾「failing tests」那一段，逐条配对：每条红用例后面第一行断言消息是它的原因
    tail = out.split("✖ failing tests:", 1)[1] if "✖ failing tests:" in out else ""
    fails, msgs = [], []
    for m in re.finditer(r"^✖ (.+?) \(\d+(?:\.\d+)?ms\)\n((?:(?!^✖ ).*\n)*)", tail, flags=re.M):
        fails.append(m.group(1))
        why = re.search(r"AssertionError \[ERR_ASSERTION\]: (.*)", m.group(2))
        msgs.append(why.group(1) if why else "")
    nonassert = sorted(set(re.findall(r"\b(TypeError|ReferenceError|SyntaxError|RangeError)\b", out)))
    total = re.search(r"^ℹ tests (\d+)", out, flags=re.M)
    return {"exit": p.returncode, "tests": int(total.group(1)) if total else 0, "fails": fails,
            "msgs": msgs, "nonassert": nonassert, "ran": total is not None}


results = {}
for case in CASES:
    for rel in case["files"]:
        dst = MIR / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(WT / "apps" / rel, dst)
    page = MIR / case["page"]
    fixed = page.read_text()
    assert fixed == (WT / "apps" / case["page"]).read_text()
    rows = []
    ctrl = run(case)
    rows.append({"variant": "（对照）不改", "expect": "绿", **ctrl})
    for name, expect, edits in case["muts"]:
        if len(edits) == 1 and edits[0] == "INDENT":
            text = indent_block(fixed, "            {currentAnnounce && !featuredItem && !announcementsLoading && !announcementsError ? (", 2)
        elif len(edits) == 1 and isinstance(edits[0], str) and edits[0].startswith("INDENT:"):
            text = indent_block(fixed, edits[0][len("INDENT:"):], 2)
        else:
            text = apply(fixed, edits)
        assert text != fixed, f"{case['name']}／{name}：替换没有生效"
        page.write_text(text)
        rows.append({"variant": name, "expect": expect, **run(case)})
    page.write_text(fixed)
    assert page.read_text() == fixed
    results[case["name"]] = rows

bad = 0
for name, rows in results.items():
    print(f"== {name}")
    for r in rows:
        killed = r["exit"] != 0
        if not r["ran"]:
            verdict = "没跑起来"
        elif r["expect"] == "红" and killed and r["fails"] and not r["nonassert"]:
            verdict = "抓住"
        elif r["expect"] == "绿" and r["exit"] == 0:
            verdict = "如预期绿"
        else:
            verdict = "不符预期"
        if verdict in ("不符预期", "没跑起来"):
            bad += 1
        print(f"  [{verdict}] {r['variant']}｜期望{r['expect']}｜退出码 {r['exit']}｜红 {len(r['fails'])} 条"
              + (f"｜非断言报错 {r['nonassert']}" if r["nonassert"] else ""))
        for i, f in enumerate(r["fails"]):
            print(f"      红：{f}" + (f" —— {r['msgs'][i]}" if i < len(r["msgs"]) else " —— （没报出断言消息）"))
Path(OUT + ".json").write_text(json.dumps(results, ensure_ascii=False, indent=1))
print("不符预期／没跑起来：", bad)
print("json ->", OUT + ".json")
