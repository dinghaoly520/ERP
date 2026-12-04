#!/usr/bin/env python3
"""变基以后的核对（只读）。用法：python3 -B verify_rebase.py <工作区> <旧头> <旧基点> <新基点> [新头]（新头不给就取工作区的 HEAD）
① 提交个数与标题相同；
② 逐个提交：改了哪些文件、每个文件改动的行（只数 hunk 里的 + / - 行，上下文、文件头、index 行不算）相同；
③ 这一批改过的文件在新旧两个头上内容是否相同——不同的只应是与新基点同时改过的文件，对这些再比「这一批改了哪些行」；
④ 整棵树逐个文件比：不属于这一批的文件，两个头各自与自己的基点相同（即新头 = 新基点 + 这一批的改动，旧头 = 旧基点 + 这一批的改动）；
⑤ diff(旧头 → 新头) 与 diff(旧基点 → 新基点) 的改动行是否相同（不含上下文——这一批改过相邻的行时上下文会不同）。
"""
import difflib
import subprocess
import sys

WT, OLDTIP, OLDBASE, NEWBASE = sys.argv[1:5]
NEWTIP_ARG = sys.argv[5] if len(sys.argv) > 5 else 'HEAD'


def git(*a, check=True):
    r = subprocess.run(['git', '-C', WT, *a], capture_output=True, text=True, errors='replace')
    if check and r.returncode != 0:
        raise SystemExit(f'git {" ".join(a)} 退出码 {r.returncode}：{r.stderr[:300]}')
    return r.stdout


def blob(rev, path):
    r = subprocess.run(['git', '-C', WT, 'rev-parse', '-q', '--verify', f'{rev}:{path}'], capture_output=True, text=True)
    return r.stdout.strip() or None


def changed_lines(diff_text):
    out, in_hunk = [], False
    for line in diff_text.split('\n'):
        if line.startswith('@@'):
            in_hunk = True
        elif line.startswith('diff --'):
            in_hunk = False
        elif in_hunk and (line.startswith('+') or line.startswith('-')):
            out.append(line)
    return out


def plus_minus(lines):
    return sum(1 for l in lines if l.startswith('+')), sum(1 for l in lines if l.startswith('-'))


NEWTIP = git('rev-parse', NEWTIP_ARG).strip()
git('merge-base', '--is-ancestor', NEWBASE, NEWTIP)  # 新基点不是新头的祖先时这里会报错退出
git('merge-base', '--is-ancestor', OLDBASE, OLDTIP)
print(f'旧：基点 {OLDBASE[:9]} → 头 {OLDTIP[:9]}；新：基点 {NEWBASE[:9]} → 头 {NEWTIP[:9]}')
ok = True

# ①
old = [l for l in git('log', '--format=%H %s', '--reverse', f'{OLDBASE}..{OLDTIP}').split('\n') if l]
new = [l for l in git('log', '--format=%H %s', '--reverse', f'{NEWBASE}..{NEWTIP}').split('\n') if l]
print(f'① 提交个数：旧 {len(old)}、新 {len(new)}；标题{"都相同" if [o[41:] for o in old] == [n[41:] for n in new] else "有不同"}')
ok &= len(old) == len(new) and [o[41:] for o in old] == [n[41:] for n in new]

# ②
print('② 逐个提交比「改了哪些文件」与「每个文件改动的行」')
for o, n in zip(old, new):
    o, n = o.split(' ', 1)[0], n.split(' ', 1)[0]
    files_o = git('diff', '--name-status', '--no-renames', f'{o}^', o)
    files_n = git('diff', '--name-status', '--no-renames', f'{n}^', n)
    lines_o = changed_lines(git('diff', '--no-color', '-U0', f'{o}^', o))
    lines_n = changed_lines(git('diff', '--no-color', '-U0', f'{n}^', n))
    same = files_o == files_n and lines_o == lines_n
    ok &= same
    p, m = plus_minus(lines_o)
    print(f'   {o[:9]} → {n[:9]}：{len(files_o.splitlines())} 个文件，+{p} −{m} 行；{"相同" if same else "不同"}')
    if not same:
        for d in difflib.unified_diff(files_o.splitlines(), files_n.splitlines(), '旧 文件清单', '新 文件清单', lineterm='', n=0):
            print('      ' + d)
        for d in list(difflib.unified_diff(lines_o, lines_n, '旧 改动行', '新 改动行', lineterm='', n=0))[:40]:
            print('      ' + d)

# ③
print('③ 这一批改过的文件，在新旧两个头上比内容')
mine = [l for l in git('diff', '--name-only', '--no-renames', OLDBASE, OLDTIP).split('\n') if l]
theirs = {l for l in git('diff', '--name-only', '--no-renames', OLDBASE, NEWBASE).split('\n') if l}
same_n = 0
for path in mine:
    a, b = blob(OLDTIP, path), blob(NEWTIP, path)
    if a == b:
        same_n += 1
        continue
    if path not in theirs:
        ok = False
        print(f'   ✗ 内容不同，而新基点并没有改它：{path}')
        continue
    lo = changed_lines(git('diff', '--no-color', '-U0', OLDBASE, OLDTIP, '--', path))
    ln = changed_lines(git('diff', '--no-color', '-U0', NEWBASE, NEWTIP, '--', path))
    ok &= lo == ln
    p, m = plus_minus(lo)
    print(f'   内容不同（新基点也改过它）：{path}；这一批在它上面改的行 +{p} −{m}，{"相同" if lo == ln else "不同"}')
print(f'   共 {len(mine)} 个文件：内容相同 {same_n} 个，内容不同 {len(mine) - same_n} 个')

# ④ 按文件逐个比（整棵树）：两个头各自只比自己的基点多「这一批改过的文件」，其余文件与各自的基点相同
def tree(rev):
    out = {}
    for rec in git('ls-tree', '-r', '-z', rev).split('\0'):
        if rec:
            head, path = rec.split('\t', 1)
            out[path] = head.split(' ')[2]
    return out


t_ot, t_ob, t_nt, t_nb = tree(OLDTIP), tree(OLDBASE), tree(NEWTIP), tree(NEWBASE)
mine_old = {p for p in set(t_ot) | set(t_ob) if t_ot.get(p) != t_ob.get(p)}
mine_new = {p for p in set(t_nt) | set(t_nb) if t_nt.get(p) != t_nb.get(p)}
problems = []
if mine_old != mine_new:
    ok = False
    problems.append('✗ 这一批改过的文件清单在两个基点上不一样：只在新基点上有 ' + str(sorted(mine_new - mine_old)[:5]) + '；只在旧基点上有 ' + str(sorted(mine_old - mine_new)[:5]))
others = [p for p in set(t_nt) | set(t_nb) if p not in mine_new]
bad = [p for p in others if t_nt.get(p) != t_nb.get(p)]
if bad:
    ok = False
    problems.append('✗ 新头里有不属于这一批、却与新基点不同的文件：' + str(bad[:5]))
bad = [p for p in set(t_ot) | set(t_ob) if p not in mine_old and t_ot.get(p) != t_ob.get(p)]
if bad:
    ok = False
    problems.append('✗ 旧头里有不属于这一批、却与旧基点不同的文件：' + str(bad[:5]))
print(f'④ 整棵树逐个文件比：两个头上不属于这一批的 {len(others)} 个文件，'
      f'{"各自与自己的基点逐字相同" if not problems else "并没有做到各自与自己的基点相同（见下）"}；'
      f'属于这一批的文件清单在两个基点上{"相同" if mine_old == mine_new else "不同"}（{len(mine_new)} 个）')
for x in problems:
    print('   ' + x)

# ⑤ diff 文本：去掉 index 行与上下文行（上下文行会因为这一批改过相邻的行而不同——只比真正的改动行）
a = changed_lines(git('diff', '--no-color', '-U3', OLDTIP, NEWTIP))
b = changed_lines(git('diff', '--no-color', '-U3', OLDBASE, NEWBASE))
same = a == b
ok &= same
print(f'⑤ diff(旧头→新头) 对 diff(旧基点→新基点) 的改动行（不含上下文与 index 行）：{len(a)} 行 对 {len(b)} 行，{"逐字相同" if same else "有不同"}')
if not same:
    n = 0
    for d in difflib.unified_diff(b, a, 'diff(旧基点→新基点)', 'diff(旧头→新头)', lineterm='', n=0):
        print('   ' + d[:220])
        n += 1
        if n >= 60:
            print('   …（只列前 60 行）')
            break
print('结论：' + ('全部成立' if ok else '有不成立的地方，见上'))
sys.exit(0 if ok else 1)
