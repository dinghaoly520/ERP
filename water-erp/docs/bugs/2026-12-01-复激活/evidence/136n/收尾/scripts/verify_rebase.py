#!/usr/bin/env python3
"""136n 收尾：换基前后逐对核对。
每一对提交（旧系列在第 1 个参数那个基点上、新系列在第 2 个参数那个基点上）之间的差，应当恰好等于两个基点之间的差
（文件集合相同）；除换过说明的提交外，说明逐字相同。只读，不写任何东西。
用法：python3 /tmp/136nf/verify_rebase.py <旧基点> <新基点> <旧头> <新头> [说明换过的旧提交号,…]
"""
import subprocess
import sys

W = '/home/asus/桌面/ERP/.worktrees/136n-followup'


def git(*a):
    return subprocess.run(['git', '-C', W, '-c', 'core.quotepath=false', *a], capture_output=True, text=True, check=True).stdout


old_base, new_base, old_head, new_head = sys.argv[1:5]
reworded = set((sys.argv[5] if len(sys.argv) > 5 else '').split(','))
base_diff = sorted(git('diff', '--name-only', old_base, new_base).split('\n'))
old = git('rev-list', '--reverse', f'{old_base}..{old_head}').split()
new = git('rev-list', '--reverse', f'{new_base}..{new_head}').split()
print('两个基点之间的差（文件）：', [x for x in base_diff if x])
print(f'旧系列 {len(old)} 个提交，新系列 {len(new)} 个提交')
ok = len(old) == len(new)
for i, (o, n) in enumerate(zip(old, new), 1):
    d = [x for x in git('diff', '--name-only', o, n).split('\n') if x]
    same = d == [x for x in base_diff if x]
    ok &= same
    mo = [l for l in git('log', '-1', '--format=%B', o).split('\n') if l.strip()]
    mn = [l for l in git('log', '-1', '--format=%B', n).split('\n') if l.strip()]
    msg_same = mo == mn
    if o[:9] in reworded:
        changed = [(a, b) for a, b in zip(mo, mn) if a != b]
        print(f'第 {i} 对 {o[:9]} → {n[:9]}：树之间的差 {"恰好是" if same else "不是！"}两个基点之间的差；说明按计划换过（不同 {len(changed)} 行，行数 {len(mo)}→{len(mn)}）')
        for a, b in changed:
            print('     旧：', a)
            print('     新：', b)
        ok &= same and len(changed) == 1 and len(mo) == len(mn)
    else:
        print(f'第 {i} 对 {o[:9]} → {n[:9]}：树之间的差 {"恰好是" if same else "不是！"}两个基点之间的差；说明{"相同" if msg_same else "不同！"}')
        ok &= same and msg_same
print('结论：', '逐对一致' if ok else '有不一致的地方')
sys.exit(0 if ok else 1)
