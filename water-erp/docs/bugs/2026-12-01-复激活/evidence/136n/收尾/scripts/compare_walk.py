#!/usr/bin/env python3
"""136n 收尾走查：改前、改后两轮事实的逐项对照。
读 /tmp/136nf/logs/walk3-{before,after}/facts.jsonl，按每个场景的预期逐项核对，输出一张表；
有一项不符就退出码 1。预期写在这里（每项一句话说清改之前应当是什么、改之后应当是什么）。
用法：python3 -B compare_walk.py <输出文件>
"""
import json
import os
import re
import sys

D = '/tmp/136nf/logs/walk3-%s/facts.jsonl'
O = '/tmp/136nf/logs/walk3-%s.out'


def round_info(path):
    """一轮的输出里记着的基点与分支头（before_round.sh / after_round.sh 的第一行）"""
    t = open(path, encoding='utf-8', errors='replace').read() if os.path.exists(path) else ''
    b = re.search(r'基点 ([0-9a-f]{7,})', t)
    h = re.search(r'分支头 ([0-9a-f]{7,})', t)
    return (b.group(1)[:9] if b else '?'), (h.group(1)[:9] if h else '?')


def load(p):
    return {d['id']: d for d in map(json.loads, open(p, encoding='utf-8'))}


B, A = load(D % 'before'), load(D % 'after')
MAIN = '/api/dashboard?compare=true'
PROFILE = '/api/supplier-portal/profile'
rows = []  # (场景, 检查项, 改前的值, 改后的值, 过没过)


def both(sid, name, pick, ok, fmt=lambda v: str(v)):
    b, a = pick(B[sid]), pick(A[sid])
    rows.append((sid, name, fmt(b), fmt(a), bool(ok(b)) and bool(ok(a))))


def diff(sid, name, pick, ok_before, ok_after, fmt=lambda v: json.dumps(v, ensure_ascii=False)):
    b, a = pick(B[sid]), pick(A[sid])
    rows.append((sid, name, fmt(b), fmt(a), bool(ok_before(b)) and bool(ok_after(a))))


def common(sid, unclicked_before=False):
    """两轮都要成立的：脚本没出错、点之前页面没报错、没等到错误态不算。unclicked_before=True：改之前那一轮本来就没有可点的按钮
    （F1），点以后的那几项只看改之后。"""
    expect_url = {'F3': '/dashboard'}.get(sid, A[sid]['path'])
    for tag, X in (('改前', B), ('改后', A)):
        d = X[sid]
        unclicked = tag == '改前' and unclicked_before
        good = (d.get('error') is None and d.get('pageErrors') == [] and d.get('markerShown') is True
                and d.get('finalUrl') == expect_url and (d.get('clickedLabel') is None) == unclicked)
        if not unclicked:
            good = good and d.get('pageErrorsAfter') == [] and (d.get('boundaryAfter') or {}).get('body') == [] and (d.get('boundaryAfter') or {}).get('overlay') == []
        if not good:
            rows.append((sid, f'{tag}这一轮没跑成（脚本出错／页面报错／出错层盖上来／没等到错误态／按钮有无不对）', '', '', False))
    both(sid, f'进的是同一个页面（没被闸门带走；应当停在 {expect_url}）', lambda d: d.get('finalUrl'), lambda v: v == expect_url)
    both(sid, '点之前：页面没有报错', lambda d: d.get('pageErrors'), lambda v: v == [], fmt=lambda v: '没有' if v == [] else str(v))
    if unclicked_before:
        rows.append((sid, '改之前：页面上没有可点的按钮——点以后的几项只有改之后有', '没有按钮', '点了「刷新」', B[sid].get('clickedLabel') is None and A[sid].get('clickedLabel') == '刷新'))
    else:
        both(sid, '点了以后：页面没有报错', lambda d: d.get('pageErrorsAfter'), lambda v: v == [], fmt=lambda v: '没有' if v == [] else str(v))
        both(sid, '点了以后：没有被出错层盖住', lambda d: d.get('boundaryAfter'), lambda v: bool(v) and v.get('body') == [] and v.get('overlay') == [], fmt=lambda v: '没有')


# ── F1 信息门户首页：公告读取全失败 ──
common('F1', unclicked_before=True)
diff('F1', '点之前：公告区显示的是', lambda d: '暂无公告' if d['bodyHas']['暂无公告'] else ('公告加载失败' if d['bodyHas']['公告加载失败'] else '别的'),
     lambda v: v == '暂无公告', lambda v: v == '公告加载失败')
diff('F1', '点之前：出错块在不在', lambda d: d['bodyHas']['公告加载失败'], lambda v: v is False, lambda v: v is True)
diff('F1', '点之前：页面上有没有叫三种叫法的按钮', lambda d: d.get('clickedLabel'), lambda v: v is None, lambda v: v == '刷新')
diff('F1', '点了「刷新」以后：公告重新取回几条（8 个类型各一条）', lambda d: len(d.get('recovered') or []), lambda v: v == 0, lambda v: v == 8)
diff('F1', '点了以后：「公告加载失败」还在不在', lambda d: d.get('markerAfter'), lambda v: v is None, lambda v: v is False)
diff('F1', '没再读的是哪几条（服务端预取另外 4 个类型，不属于首页这一块）', lambda d: sorted(q.split('type=')[1].split('&')[0] for q in (d.get('notRerequested') or [])),
     lambda v: True, lambda v: v == ['CLARIFY_NOTICE', 'CONTRACT_NOTICE', 'PERFORMANCE_NOTICE', 'WIN_NOTICE'])

# ── F2 工作台合规规则页：阶段列表自己没取到 ──
common('F2')
both('F2', '出错块上的按钮叫', lambda d: d.get('clickedLabel'), lambda v: v == '刷新')
diff('F2', '点了以后：阶段列表有没有再取', lambda d: [q for q in (d.get('rerequested') or []) if q.endswith('/stages')],
     lambda v: v == [], lambda v: v == ['/api/stage-compliance/stages'])
diff('F2', '点了以后：出错的那一句还在不在', lambda d: d.get('markerAfter'), lambda v: v is True, lambda v: v is False)
diff('F2', '点了以后：规则读了没有（阶段取回来以后跟着读）', lambda d: [q for q in (d.get('callsAfterClick') or []) if q.endswith('/rules')],
     lambda v: v == [], lambda v: v == ['/api/stage-compliance/rules'])
diff('F2', '点了以后：页面上显示的是', lambda d: '该阶段无规则' if d['bodyHasAfter']['该阶段无规则'] else '出错的那一句',
     lambda v: v == '出错的那一句', lambda v: v == '该阶段无规则')

# ── F3 移动驾驶舱首页：主数据读取失败出横幅 ──
common('F3')
both('F3', '横幅上的按钮叫', lambda d: d.get('clickedLabel'), lambda v: v == '刷新')
diff('F3', '点了以后：主数据（/api/dashboard?compare=true）有没有重读', lambda d: '重读了' if MAIN in (d.get('recovered') or []) else '没重读',
     lambda v: v == '没重读', lambda v: v == '重读了')
diff('F3', '点了以后：跟着重取信号走的 4 条重读了几条', lambda d: len([q for q in (d.get('recovered') or []) if q != MAIN]), lambda v: v == 4, lambda v: v == 4)
diff('F3', '点了以后：横幅还在不在', lambda d: d.get('markerAfter'), lambda v: v is True, lambda v: v is False)

# ── F4 开标大厅：读不到供应商身份，点「刷新」还是读不到 ──
common('F4')
diff('F4', '点之前：右侧那一块的标题', lambda d: '会话加载失败' if d['bodyHas']['会话加载失败'] else ('大厅交流暂不可用' if d['bodyHas']['大厅交流暂不可用'] else '别的'),
     lambda v: v == '会话加载失败', lambda v: v == '大厅交流暂不可用')
both('F4', '出错块上的按钮叫', lambda d: d.get('clickedLabel'), lambda v: v == '刷新')
both('F4', '点了以后：供应商身份那一条有没有再读', lambda d: d.get('rerequested'), lambda v: v == [PROFILE])
diff('F4', '点了以后弹出来的那一句', lambda d: '加载供应商信息失败，会话暂不可用' if d['bodyHasEarly']['旧提示'] else ('供应商身份信息加载失败，大厅交流暂不可用' if d['bodyHasEarly']['新提示'] else '没看到'),
     lambda v: v == '加载供应商信息失败，会话暂不可用', lambda v: v == '供应商身份信息加载失败，大厅交流暂不可用')
both('F4', '点了以后还是读不到：那一块还在', lambda d: d.get('markerAfter'), lambda v: v is True)

# ── F5 开标大厅：读不到供应商身份，点「刷新」读到了 ──
common('F5')
both('F5', '出错块上的按钮叫', lambda d: d.get('clickedLabel'), lambda v: v == '刷新')
both('F5', '点了以后：供应商身份读回来了', lambda d: d.get('recovered'), lambda v: v == [PROFILE])
both('F5', '点了以后：出错的那一块收走', lambda d: d.get('markerAfter'), lambda v: v is False)
both('F5', '点了以后：交流面板出来（页面文字里有「大厅公聊」）', lambda d: '大厅公聊' in (d.get('textAfter') or ''), lambda v: v is True)
both('F5', '点了以后：交流的消息与未读数读了', lambda d: [q for q in (d.get('callsAfterClick') or []) if q.endswith('/messages') or q.endswith('/unread')],
     lambda v: len(v) == 2)
diff('F5', '这一场景两轮的页面文字（点以后）一样不一样', lambda d: d.get('textAfter'), lambda v: v == A['F5'].get('textAfter'), lambda v: v == B['F5'].get('textAfter'), fmt=lambda v: '与另一轮相同' if v else '不同')

# ── F6 开标大厅：点「刷新」、身份那一条慢慢回 ──
common('F6')
both('F6', '出错块上的按钮叫', lambda d: d.get('clickedLabel'), lambda v: v == '刷新')
diff('F6', '点下去到回之前：右侧那一句', lambda d: '加载供应商信息中' if d['bodyHasEarly']['加载供应商信息中'] else ('正在加载大厅交流' if d['bodyHasEarly']['正在加载大厅交流'] else '没看到'),
     lambda v: v == '加载供应商信息中', lambda v: v == '正在加载大厅交流')
diff('F6', '那一条回了、还是读不到：弹出来的那一句', lambda d: '加载供应商信息失败，会话暂不可用' if (d.get('toastLate') or {}).get('旧提示') else ('供应商身份信息加载失败，大厅交流暂不可用' if (d.get('toastLate') or {}).get('新提示') else '没看到'),
     lambda v: v == '加载供应商信息失败，会话暂不可用', lambda v: v == '供应商身份信息加载失败，大厅交流暂不可用')
both('F6', '最后还是读不到：那一块还在', lambda d: d.get('markerAfter'), lambda v: v is True)

# ── 输出 ──
BBASE, BHEAD = round_info(O % 'before')
ABASE, AHEAD = round_info(O % 'after')
out = []
out.append('136n 收尾走查：改前、改后两轮事实逐项对照')
out.append(f'改之前一轮：基点 {BBASE} 上导出的四个门户（git archive；那一轮跑的时候分支头是 {BHEAD}）；改之后一轮：分支头 {AHEAD}（隔离工作区）')
if not (BBASE != '?' and BHEAD == AHEAD):
    out.append(f'  不过｜两轮的基点／分支头记不全或对不上（改前：基点 {BBASE}、分支头 {BHEAD}；改后：分支头 {AHEAD}）')
    rows.append(('两轮', '两轮的基点／分支头记不全或对不上（改前一轮不是在改后那一轮同一个分支头上跑的）', '', '', False))
out.append('两轮都是：这份源码起的备用端口 + 假接口（桩），不登录、不写库；假接口不转发，真实接口一个包都收不到')
out.append('桩的失败说明：走查：这一条读取被故意改成失败')
out.append('')
cur = None
for sid, name, b, a, ok in rows:
    if sid != cur:
        out.append(f'【{sid}】'); cur = sid
    out.append(f'  {"过" if ok else "不过"}｜{name}｜改前：{b}｜改后：{a}')
bad = [r for r in rows if not r[4]]
out.append('')
out.append(f'合计：{len(rows)} 项检查，不过 {len(bad)} 项')
out.append('两轮里被桩拦下的写请求（页面自己发的，真实接口没收不到）：' + json.dumps({k: A[k].get('writesBlocked') for k in A if A[k].get('writesBlocked')}, ensure_ascii=False))
text = '\n'.join(out) + '\n'
sys.stdout.write(text)
if len(sys.argv) > 1:
    open(sys.argv[1], 'w', encoding='utf-8').write(text)
sys.exit(1 if bad else 0)
