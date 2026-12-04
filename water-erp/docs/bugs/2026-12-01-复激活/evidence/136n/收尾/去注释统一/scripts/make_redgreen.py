#!/usr/bin/env python3
"""把 /tmp/136sc/logs 里各轮的输出压成一份红绿记录（数字都从日志里读）。用法：python3 -B make_redgreen.py <输出文件>"""
import io, re, sys
L = '/tmp/136sc/logs'
PORTALS = [('public-portal', '信息门户'), ('web', '工作台'), ('expert-portal', '专家门户'), ('bid-portal', '开评标管理端'), ('mobile-portal', '移动驾驶舱')]
def read(tag, p):
    try: return io.open(f'{L}/{tag}-{p}.log', encoding='utf-8', errors='replace').read()
    except FileNotFoundError: return ''
def nums(text):
    d = {}
    for k in ('tests', 'pass', 'fail', 'skipped'):
        m = re.findall(rf'^ℹ {k} (\d+)', text, flags=re.M)
        if m: d[k] = int(m[-1])
    return d
def fmt(d):
    return '、'.join(f'{k} {v}' for k, v in d.items())
out = []
out.append('去注释收成每个门户一份——先红后绿的各轮（数字从日志里读；日志是 pnpm --filter <门户> test 的完整输出）')
out.append('')
out.append('动手前的基线（cf1fd8123）')
for p, name in PORTALS:
    out.append(f'  {name}（{p}）：{fmt(nums(read("baseline", p)))}')
out.append('')
out.append('红 1：五份 strip-comments.test.ts 先放进去、辅助文件还没有——每个门户都因为找不到那一份而红（整份用例文件没跑起来，记成 1 项失败）')
for p, name in PORTALS:
    t = read('red1', p); d = nums(t)
    m = re.search(r"Cannot find module ('[^']*')", t)
    first = ('找不到模块 ' + m.group(1).replace('/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp/apps/', '')) if m else '（日志里没有「找不到模块」的报错行）'
    out.append(f'  {name}（{p}）：{fmt(d)}；{first}')
out.append('')
out.append('红 2：辅助文件放进去、八个用例文件里内嵌的那一份还在——每个门户只有绊线那一条红，报出的正是还带着内嵌的那几个文件')
for p, name in PORTALS:
    t = read('red2', p); d = nums(t)
    m = re.search(r'^\s*actual: \[([^\]]*)\]', t, flags=re.M)
    names = re.findall(r"'([^']+)'", m.group(1)) if m else []
    red = re.findall(r'^✖ (门户里读源码的用例只用这一份去注释[^\n]*)', t, flags=re.M)
    out.append(f'  {name}（{p}）：{fmt(d)}；红的那条：「{(red[0] if red else "?")[:40]}…」；报出 {len(names)} 个文件：' + '、'.join(n.split('：')[0] for n in names))
out.append('')
out.append('绿：八个用例文件改成引用以后（最终提交 08aac3406 的内容上重跑过一遍，结果相同）')
for p, name in PORTALS:
    out.append(f'  {name}（{p}）：{fmt(nums(read("final", p)))}')
out.append('')
out.append('读法：红 1 到红 2 每个门户多 8 条（新用例）；红 2 到绿每个门户少 4 条（叫法用例里那四条样本挪进了新用例，新用例的样本比原来多）。')
out.append('工作台的 4 条 skipped 是基点上就有的旧跳过，与本批无关。')
io.open(sys.argv[1], 'w', encoding='utf-8').write('\n'.join(out) + '\n')
print('\n'.join(out))
