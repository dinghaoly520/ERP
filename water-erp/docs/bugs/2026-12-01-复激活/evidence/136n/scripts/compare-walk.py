#!/usr/bin/env python3
"""136n 走查对照：改之前（before）与改以后（pre）同一场景的事实逐项比。
用法：python3 /tmp/136n/compare-walk.py [--expect /tmp/136n/walk-expect.json]
  事实文件：/tmp/136n/logs/walk2-<round>/facts.jsonl
  每个场景比：进的是不是同一个页面、错误态出没出来、点的是不是同一个位置的按钮（文字应从旧叫法变成「刷新」）、
  点了以后重新读的路径集合是不是一样、点以后错误态还在不在、页面有没有报错、有没有进出错页。
  --expect 给每个场景的「预期」：recover（点了以后错误提示应走）、still（点了以后照旧失败，提示还在）、note（备注）。
"""
import json, sys, pathlib

arg = {a: (sys.argv[i + 1] if i + 1 < len(sys.argv) else None) for i, a in enumerate(sys.argv) if a.startswith('--')}
EXPECT = json.load(open(arg['--expect'])) if arg.get('--expect') else {}
LOGS = pathlib.Path('/tmp/136n/logs')

def load(round_):
    f = LOGS / f'walk2-{round_}' / 'facts.jsonl'
    if not f.exists():
        return None
    out = {}
    for line in f.read_text(encoding='utf-8').splitlines():
        if line.strip():
            d = json.loads(line)
            out[d['id']] = d
    return out

def same_set(a, b):
    return sorted(a or []) == sorted(b or [])

def side(f):
    """一个场景的事实压成一行可比的摘要"""
    if f is None:
        return None
    b = f.get('boundaryAfter') or {}
    # 出错页：body=门户自己的边界页文字；overlay=开发服务器盖在页面上的报错层（旧一版的键叫 next/text）
    in_boundary = bool(b.get('body') or b.get('overlay') or b.get('next') or b.get('text'))
    return {
        'url': f.get('finalUrl'), 'shown': f.get('markerShown'), 'label': f.get('clickedLabel'), 'during': f.get('labelDuringClick'),
        'rerequested': sorted(f.get('rerequested') or []), 'notRerequested': sorted(f.get('notRerequested') or []),
        'markerAfter': f.get('markerAfter'), 'errorsAfter': [e['msg'] for e in (f.get('pageErrorsAfter') or [])],
        'boundary': in_boundary, 'error': f.get('error'), 'writes': f.get('writesBlocked') or [],
        'apiPaths': f.get('apiPaths') or [],
    }

before, pre = load('before'), load('pre')
if not before or not pre:
    sys.exit(f'缺事实文件：before={"有" if before else "无"} pre={"有" if pre else "无"}')
ids = [i for i in pre if i in before]
missing = sorted(set(pre) ^ set(before))
OLD = ('重试', '重新加载')

rows, bad = [], 0
for i in ids:
    a, b = side(before[i]), side(pre[i])
    ex = EXPECT.get(i, {})
    want_still = ex.get('still', False)
    checks = []
    def chk(name, ok, detail=''):
        global bad
        if not ok:
            bad += 1
        checks.append((name, ok, detail))
    chk('同一个页面', a['url'] == b['url'], f"{a['url']} → {b['url']}")
    if ex.get('absent'):
        # absent = 这一块的出错提示本来就走不到（存量问题，见证据说明）：两轮都应当是「没有出错提示、页面上没有这三种叫法的按钮」，
        # 页面显示的是 absent 里写的那句空态话，且改前改后页面上看到的文字相同
        chk('两轮都没有出错提示（走不到）', a['shown'] is False and b['shown'] is False, f"{a['shown']} / {b['shown']}")
        chk('两轮都没有可点的按钮', not before[i].get('buttonsBefore') and not pre[i].get('buttonsBefore') and not a['label'] and not b['label'])
        chk('两轮页面显示的都是那句空态话', ex['absent'] in (before[i].get('text') or '') and ex['absent'] in (pre[i].get('text') or ''), ex['absent'])
        chk('改前改后页面文字相同', (before[i].get('text') or '') == (pre[i].get('text') or ''))
        chk('脚本自己没出错', not a['error'] and not b['error'], f"{a['error']} / {b['error']}")
        chk('没有页面报错', not a['errorsAfter'] and not b['errorsAfter'])
        chk('没有写请求', not a['writes'] and not b['writes'])
        rows.append((i, a, b, checks))
        continue
    chk('错误态都出来了', a['shown'] and b['shown'])
    chk('点前文字是旧叫法', any(o in (a['label'] or '') for o in OLD), a['label'])
    chk('点后文字含「刷新」且不含旧叫法', bool(b['label']) and '刷新' in b['label'] and not any(o in b['label'] for o in OLD), b['label'])
    chk('重新读的路径集合相同', a['rerequested'] == b['rerequested'] and a['notRerequested'] == b['notRerequested'], f"{a['rerequested']} vs {b['rerequested']}")
    if not want_still:
        chk('点以后提示走了（改前、改后都一样）', a['markerAfter'] is False and b['markerAfter'] is False, f"{a['markerAfter']} / {b['markerAfter']}")
        chk('点以后页面没报错', not a['errorsAfter'] and not b['errorsAfter'], f"{a['errorsAfter']} / {b['errorsAfter']}")
        chk('没进出错页', not a['boundary'] and not b['boundary'])
    else:
        chk('点以后仍失败时提示还在（改前、改后都一样）', a['markerAfter'] is True and b['markerAfter'] is True)
        chk('点以后页面没报错', not a['errorsAfter'] and not b['errorsAfter'], f"{a['errorsAfter']} / {b['errorsAfter']}")
    chk('脚本自己没出错', not a['error'] and not b['error'], f"{a['error']} / {b['error']}")
    chk('没有写请求', not a['writes'] and not b['writes'])
    if ex.get('during'):
        chk('忙碌文字', (a['during'] or '').replace('重试中', '刷新中') == b['during'] == ex['during'], f"{a['during']} → {b['during']}")
    rows.append((i, a, b, checks))

for i, a, b, checks in rows:
    failed = [(n, d) for n, ok, d in checks if not ok]
    head = (f"{i:4} （这一块没有出错提示，见备注）" if EXPECT.get(i, {}).get('absent')
            else f"{i:4} {a['label']} → {b['label']} | 重新读 {len(b['rerequested'])} 条 | 提示还在={b['markerAfter']} | 出错页={b['boundary']}")
    print(('✓ ' if not failed else '✗ ') + head)
    if i in EXPECT and EXPECT[i].get('note'):
        print('     备注：' + EXPECT[i]['note'])
    for n, d in failed:
        print(f'     ✗ {n}：{d}')
print()
print(f'场景 {len(rows)} 个（只在一边有的：{missing or "无"}）；检查共 {sum(len(c) for *_, c in rows)} 项，不过 {bad} 项')
sys.exit(1 if bad or missing else 0)
