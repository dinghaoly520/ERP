#!/usr/bin/env python3
"""136k 收尾 W4：bid-alert-readability 的 codeLines 数的是不是「代码行」。

在 /tmp 镜像里逐个改坏详情页源码（不碰工作区），分别跑基点用例与改后用例，
每个变异体记：退出码、红在哪几条、哪几句话、有没有非断言报错（TypeError 之类——红的原因不对不算抓住）。

用法：python3 mut_w4.py <基点用例文件名> <改后用例文件名> <输出前缀>
  两个用例文件都放在镜像的 src/components/__tests__/ 下。
"""
import json
import re
import subprocess
import sys
from pathlib import Path

MIRROR = Path("/tmp/136nf/mirror-s")
PAGE = MIRROR / "src/app/(main)/bids/[id]/page.tsx"
TSX = "/home/asus/桌面/ERP/.worktrees/136n-followup/water-erp/apps/supplier-portal-next/node_modules/.bin/tsx"
WT = "/home/asus/桌面/ERP/.worktrees/136n-followup"
PAGE_REL = "water-erp/apps/supplier-portal-next/src/app/(main)/bids/[id]/page.tsx"

old_name, new_name, prefix = sys.argv[1], sys.argv[2], sys.argv[3]

base = subprocess.run(["git", "-C", WT, "show", f"8d009d61f:{PAGE_REL}"], capture_output=True, text=True, check=True).stdout
assert Path(f"{WT}/{PAGE_REL}").read_text() == base, "工作区里的详情页不是基点的样子——这份清单是照基点写的"

SILENT = "        loadBidDoc({ silent: true });\n"
AWAIT = "      await loadBidDoc();\n"
assert base.count(SILENT) == 1 and base.count(AWAIT) == 2, "清单照着的那几行与基点源码对不上"
# 注释类变异体插在别处：不碰用例里整段钉住的那一块（if/else），免得把「整段变了」的红混进来
AFTER_LOADALL = "  }, [projectId, loadBidDoc, reloadSubmission]);\n"
LOADALL_CALL = "    loadAll();\n"
assert base.count(AFTER_LOADALL) == 1 and base.count(LOADALL_CALL) == 1, "插入点与基点源码对不上"

BLOCK_COMMENT = (
    "        /* 走查备注（只是注释，不是代码）：\n"
    "        loadBidDoc({ silent: true });\n"
    "        await loadBidDoc();\n"
    "        loadBidDoc(\n"
    "        */\n"
)
LINE_COMMENT = "        // 付款后 await loadBidDoc(); 再读一遍\n"

# 变异体：名字 → (改法说明, 源码, 期望)
VARIANTS = [
    ("base", "不改", base, "两种用例都该绿"),
    ("C1", "在进页面那段读取之后插一段块注释，注释里写着同样的调用",
     base.replace(AFTER_LOADALL, BLOCK_COMMENT + AFTER_LOADALL), "注释不算代码：改后用例该绿；基点用例数了注释、误红"),
    ("C2", "在进页面那段读取之后插一行整行注释，注释里提到 loadBidDoc(",
     base.replace(AFTER_LOADALL, LINE_COMMENT + AFTER_LOADALL), "注释不算代码：改后用例该绿；基点用例数了注释、误红"),
    ("M1", "进页面那一次不传静默选项（真改坏）",
     base.replace(SILENT, "        loadBidDoc();\n"), "两种用例都该红"),
    ("M2", "多一个真调用点（真改坏）",
     base.replace(LOADALL_CALL, LOADALL_CALL + "    void loadBidDoc();\n"), "两种用例都该红"),
    ("M3", "付款后那一次也传静默选项（真改坏）",
     base.replace(AWAIT, "      await loadBidDoc({ silent: true });\n", 1), "两种用例都该红"),
]


def run(test_name):
    p = subprocess.run([TSX, "--test", f"src/components/__tests__/{test_name}"], cwd=MIRROR,
                       capture_output=True, text=True, timeout=240)
    out = p.stdout + p.stderr
    fails = []
    for m in re.finditer(r"^✖ (.+?) \(\d+(?:\.\d+)?ms\)", out, flags=re.M):
        if m.group(1) not in fails:
            fails.append(m.group(1))
    msgs = []
    for m in re.finditer(r"AssertionError \[ERR_ASSERTION\]: (.*)", out):
        if m.group(1) not in msgs:
            msgs.append(m.group(1))
    nonassert = sorted(set(re.findall(r"\b(TypeError|ReferenceError|SyntaxError|RangeError)\b", out)))
    ran = re.search(r"^ℹ tests (\d+)", out, flags=re.M)
    return {"exit": p.returncode, "tests": int(ran.group(1)) if ran else 0, "fails": fails, "msgs": msgs, "nonassert": nonassert}


rows = []
detail = {}
for key, how, text, expect in VARIANTS:
    assert text != base or key == "base", f"{key}：替换没生效"
    PAGE.write_text(text)
    row = {"variant": key, "how": how, "expect": expect}
    for label, name in (("old", old_name), ("new", new_name)):
        r = run(name)
        row[label] = r
    rows.append(row)
    detail[key] = row
PAGE.write_text(base)

# 还原核对
assert PAGE.read_text() == base
print("variant\told_exit\told_red\tnew_exit\tnew_red\thow\texpect")
for row in rows:
    o, n = row["old"], row["new"]
    print("\t".join([
        row["variant"], str(o["exit"]), str(len(o["fails"])) + ("/没跑起来" if o["exit"] != 0 and not o["fails"] else ""),
        str(n["exit"]), str(len(n["fails"])) + ("/没跑起来" if n["exit"] != 0 and not n["fails"] else ""),
        row["how"], row["expect"],
    ]))
    for label in ("old", "new"):
        r = row[label]
        for f, m in zip(r["fails"], r["msgs"] + [""] * len(r["fails"])):
            print(f"    [{label}] 红：{f} —— {m}")
        if r["nonassert"]:
            print(f"    [{label}] 另有非断言报错：{r['nonassert']}")
Path(f"{prefix}.json").write_text(json.dumps(detail, ensure_ascii=False, indent=1))
print("json ->", f"{prefix}.json")
