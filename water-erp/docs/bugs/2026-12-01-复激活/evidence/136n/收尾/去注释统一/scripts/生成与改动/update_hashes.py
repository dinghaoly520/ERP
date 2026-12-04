#!/usr/bin/env python3
"""变基以后的收尾（可以重复跑：每跑一次把「现在的号」换成最新的）。
用法：python3 -B update_hashes.py <仓库根> <新基点> [--chain <旧基点>:<当时的头> ...] [--console <整套验证的控制台日志>] [--write]
  --chain    这一次之前还变基过的话，把每一次的「基点:当时的头」按先后列出来（第一对是动手时的：cf1fd8123:7506492de）。
  --console  变基后整套验证的控制台输出（不给就取 /tmp/136sc/logs 里最新的 rebased*-verify-console.log）。
做的事：
① evidence/136n/README.md——文件头那一行、第十三节「提交」那一行换成现在的号；「验证」一节补变基后的结果；文件索引补一行；
② 票修队列.md——只动 136n 那一行：提交号换成现在的，去注释统一那一段末尾补变基后的项数；
③ 归档（收尾/去注释统一/）——换基对照、变基核对（每一次变基一节，外加从动手时的基点到现在的总核对）、验证汇总-变基后，
   scripts/verify_rebase.py 与 scripts/生成与改动/update_hashes.py 两份脚本，再重做一遍密钥扫描。
项数从日志的汇总行里读，不手抄；变基前那一轮的项数从 README 的表里读。
"""
import glob
import io
import os
import difflib
import re
import shutil
import subprocess
import sys
import time

args = sys.argv[1:]
ROOT, BASE = args[0], args[1]
WRITE = '--write' in args


def values_after(name):
    if name not in args:
        return []
    out, i = [], args.index(name) + 1
    while i < len(args) and not args[i].startswith('--'):
        out.append(args[i])
        i += 1
    return out


CHAIN = [c.split(':') for c in (values_after('--hops') or values_after('--chain'))]  # 每一段变基刚做完时的 (基点, 头)，按先后
AMEND = (values_after('--amended') or [None])[0]        # 补写证据那一步「补写前的头:补写后的头」（只改文档与证据，同一个基点）
CONSOLE = (values_after('--console') or [None])[0]
LOGS = '/tmp/136sc/logs'
FIRST_BASE = 'cf1fd8123'                                   # 动手时的基点
ORIG1, ORIG2 = '918a33353', '08aac3406'                    # 动手时两个代码提交的号（归档的日志、评审报告原文里写的是它们）
HERE = os.path.dirname(os.path.abspath(__file__))
SCAN = '/tmp/136k6-secret-scan.py'


def git(*a):
    r = subprocess.run(['git', '-c', 'core.quotepath=false', '-C', ROOT, *a], capture_output=True, text=True, errors='replace')  # 中文路径不加引号转义
    if r.returncode != 0:
        raise SystemExit(f'git {" ".join(a)} 退出码 {r.returncode}：{r.stderr[:300]}')
    return r.stdout


def short(rev):
    return git('rev-parse', '--short=9', rev).strip()


# ── 提交号 ──
commits = [c for c in git('log', '--format=%H', '--reverse', f'{BASE}..HEAD').split('\n') if c]
subjects = [git('show', '-s', '--format=%s', c).strip() for c in commits]
assert len(commits) == 3 and all(s.startswith(p) for s, p in zip(subjects, ['refactor(136n): ', 'test(136n): 去注释', 'docs(136n): 两条裁定'])), f'三个提交的标题不对：{subjects}'
assert short('HEAD~3') == short(BASE), '分支不是直接坐在新基点上'
NEW1, NEW2 = short(commits[0]), short(commits[1])
HEAD9, BASE9 = short('HEAD'), short(BASE)

# ── 变基前后的核对（只读）：每一次变基一段，外加「从动手时看到现在」的总核对 ──
hops = CHAIN + [(BASE, 'HEAD')]
assert hops[0][0] == FIRST_BASE, f'--hops 的第一对应当是动手时的基点 {FIRST_BASE}'
sections, hop_info = [], []
if AMEND:
    a_from, a_to = AMEND.split(':')
    k = [i for i, (b, t) in enumerate(hops[:-1]) if short(t) == short(a_from)]
    assert len(k) == 1, f'补写前的头 {a_from} 应当是某一段变基刚做完时的头：{[(short(b), short(t)) for b, t in hops]}'
    touched = [l for l in git('diff', '--name-only', a_from, a_to).split('\n') if l]
    assert touched and all(x.startswith('water-erp/docs/bugs/2026-12-01-复激活/') for x in touched), touched
    assert short(f'{a_from}~1') == short(f'{a_to}~1') and len(git('log', '--format=%H', f'{a_to}~3..{a_to}').split()) == 3, '补写前后不是同样三个提交、只动了最后一个'
    sections.append((f'== 补写证据（不算变基）：同一个基点 {short(hops[k[0]][0])} 上，头 {short(a_from)} → {short(a_to)}',
                     f'只改文档与证据（{len(touched)} 个文件，都在 water-erp/docs/bugs/2026-12-01-复激活/ 下）；三个提交里前两个没动，文档提交补写了换基对照与提交号。\n'
                     '结论：成立'))
for i in range(len(hops) - 1):
    (b0, _), (b1, t1) = hops[i], hops[i + 1]
    t0 = AMEND.split(':')[1] if (AMEND and short(hops[i][1]) == AMEND.split(':')[0]) else hops[i][1]   # 补写之后的那一段从补写后的头出发
    r = subprocess.run(['python3', '-B', f'{HERE}/verify_rebase.py', ROOT, t0, b0, b1, t1], capture_output=True, text=True, errors='replace')
    assert r.returncode == 0 and '结论：全部成立' in r.stdout, f'第 {i + 1} 次变基的核对没有成立：\n{r.stdout[-1500:]}{r.stderr[-500:]}'
    sections.append((f'== 第 {i + 1} 次变基：基点 {short(b0)} → {short(b1)}', r.stdout.rstrip('\n')))
    mm = re.search(r'共 (\d+) 个文件：内容相同 (\d+) 个，内容不同 (\d+) 个', r.stdout)
    hop_info.append({
        'base': short(b1), 'mine': int(mm.group(1)), 'same': int(mm.group(2)),
        'diff': re.findall(r'内容不同（新基点也改过它）：(.+?)；这一批在它上面改的行 [^，]*，相同', r.stdout),
        'others': int(re.search(r'不属于这一批的 (\d+) 个文件', r.stdout).group(1)),
    })
    assert len(hop_info[-1]['diff']) == int(mm.group(3))
last = hop_info[-1]
N_MINE, N_SAME, N_OTHERS = last['mine'], last['same'], last['others']
ALL_DIFF = sorted({f for h in hop_info for f in h['diff']})


def blob(rev, path):
    r = subprocess.run(['git', '-C', ROOT, 'rev-parse', '-q', '--verify', f'{rev}:{path}'], capture_output=True, text=True)
    return r.stdout.strip() or None


def changed_files(x, y, *path):
    return [l for l in git('diff', '--name-only', '--no-renames', x, y, *path).split('\n') if l]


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


# 总核对：动手时的头 → 现在的头。文档提交在第一次变基之后补写过证据（多出几个文件），所以按文件比、不按提交比
ARCH_REL = 'water-erp/docs/bugs/2026-12-01-复激活/evidence/136n/收尾/去注释统一/'
first_tip = hops[0][1]
first_files, now_files = changed_files(hops[0][0], first_tip), changed_files(BASE, 'HEAD')
extra = sorted(set(now_files) - set(first_files))
assert not set(first_files) - set(now_files), sorted(set(first_files) - set(now_files))
assert all(f.startswith(ARCH_REL) for f in extra), extra
theirs_first = set(changed_files(hops[0][0], BASE))
same_first, diff_first, edited_first = 0, [], []
amend_touched = set(changed_files(*AMEND.split(':'))) if AMEND else set()
for path in first_files:
    if blob(first_tip, path) == blob('HEAD', path):
        same_first += 1
        continue
    if path in amend_touched:      # 补写证据时自己又改过的（换提交号、加变基后的结果）
        edited_first.append(os.path.basename(path))
        continue
    assert path in theirs_first, f'内容不同而新基点并没有改它：{path}'
    lo = changed_lines(git('diff', '--no-color', '-U0', hops[0][0], first_tip, '--', path))
    ln = changed_lines(git('diff', '--no-color', '-U0', BASE, 'HEAD', '--', path))
    assert lo == ln, f'这一批在 {path} 上改的行变了'
    diff_first.append(path)
overall = (
    f'== 总核对：从动手时看到现在（基点 {FIRST_BASE} 时的头 {short(first_tip)} → 基点 {BASE9} 上的头 {HEAD9}）\n'
    f'这一批改过的文件：动手时 {len(first_files)} 个，现在 {len(now_files)} 个。多出的 {len(extra)} 个都是第一次变基之后补写证据时加的（都在 {ARCH_REL[len("water-erp/"):]} 下）：\n'
    + ''.join(f'   {f[len(ARCH_REL):]}\n' for f in extra)
    + f'动手时的 {len(first_files)} 个文件里 {same_first} 个现在内容逐字相同'
    + (f'；不同的是 ' + '、'.join(f'`{f}`' for f in diff_first) + '——新基点也改了它，这一批在它上面改的行相同' if diff_first else '')
    + (f'；另有 {len(edited_first)} 个是补写证据时又改过的（换提交号、加变基后的结果）：' + '、'.join(edited_first) if edited_first else '') + '。\n'
    '说明：逐个提交的比在每一段变基里各做了一次（上面几节）；这里不从头到尾再按提交比，因为文档提交在第一次变基之后补写过证据。\n'
    '结论：全部成立')
sections.append((f'== 总核对：从动手时看到现在', overall))
N_FIRST, N_EXTRA = len(first_files), len(extra)
# ── 整套验证的控制台输出 ──
if CONSOLE is None:
    cands = sorted(glob.glob(f'{LOGS}/rebased*-verify-console.log'), key=os.path.getmtime)
    assert cands, '没有找到 rebased*-verify-console.log'
    CONSOLE = cands[-1]
ctext = io.open(CONSOLE, encoding='utf-8', errors='replace').read()
m = re.search(r'^\s*HEAD ([0-9a-f]{9})$', ctext, re.M)
assert m and m.group(1) == HEAD9, f'控制台日志里的头 {m and m.group(1)} 不是现在的头 {HEAD9}'
assert '\nDONE ' in ctext and ctext.rstrip().endswith('exit=0'), '整套验证没有跑完'
NEED = ['共 0 个改动文件', '✓ 全部成立  不成立 0 项', '有差异的 0 份', '旧红新绿 0', '与预期不符的地方：0', '✓ copy-lint 自测：42 项全过',
        '✓ 文案巡检通过', '手写类上的颜色工具类：没有新增']
missing = [s for s in NEED if s not in ctext] + ([] if ctext.count('error TS 行数=0') == 5 else ['五个门户的类型检查']) \
    + ([] if len(re.findall(r'\[eslint\] \S+ 退出码=0', ctext)) == 4 else ['四个门户的 eslint']) \
    + ([] if len(re.findall(r'\[H4 内联 boxShadow\] apps/web/src/components/projects/bid-confirm/re-extract-modal\.tsx', ctext)) == 4 else ['红牌闸的 4 处'])
assert not missing, f'控制台输出里对不上的：{missing}'

# ── 项数（从日志的汇总行里读） ──
def stat(path):
    t = io.open(path, encoding='utf-8', errors='replace').read()
    def g(k):
        return int(re.search(r'^ℹ %s (\d+)' % k, t, re.M).group(1))
    return {'tests': g('tests'), 'pass': g('pass'), 'fail': g('fail'), 'skipped': g('skipped')}


PORTALS = [('public-portal', '信息门户', 'final-public-portal.log'), ('web', '工作台', 'final-web.log'),
           ('expert-portal', '专家门户', 'final-expert-portal.log'), ('bid-portal', '开评标管理端', 'final-bid-portal.log'),
           ('mobile-portal', '移动驾驶舱', 'final-mobile-portal.log'), ('supplier-portal-next', '供应商门户', 'final-gate-supplier-test.log')]
NOW = {p: stat(f'{LOGS}/{log}') for p, _, log in PORTALS}
for p, s in NOW.items():
    assert s['fail'] == 0 and s['tests'] == s['pass'] + s['skipped'], (p, s)
NAME = {p: n for p, n, _ in PORTALS}


def cnt(p):
    s = NOW[p]
    return f'{NAME[p]} {s["tests"]}（{s["pass"]} 过、{s["skipped"]} 个跳过）' if s['skipped'] else f'{NAME[p]} {s["tests"]}/{s["tests"]}'


counts_now = '、'.join(cnt(p) for p, _, _ in PORTALS[:-1]) + f'；{cnt("supplier-portal-next")}（这一批没有改它）'

B = f'{ROOT}/water-erp/docs/bugs/2026-12-01-复激活'
README, QUEUE = f'{B}/evidence/136n/README.md', f'{B}/票修队列.md'
ARCH = f'{B}/evidence/136n/收尾/去注释统一'

# ── ① README ──
lines = io.open(README, encoding='utf-8').read().split('\n')


def one(pred, what):
    idx = [i for i, l in enumerate(lines) if pred(l)]
    assert len(idx) == 1, f'{what}：找到 {len(idx)} 行（应为 1）'
    return idx[0]


# 变基前那一轮的项数：从 README 的表里读（每个门户各找一次，不靠数括号的个数）
row = lines[one(lambda l: l.startswith('| 五个门户全量用例 |'), '五个门户全量用例那一行')]
BEFORE = {}
for key, name in [('public-portal', '信息门户'), ('web', '工作台'), ('expert-portal', '专家门户'), ('bid-portal', '开评标管理端'), ('mobile-portal', '移动驾驶舱')]:
    mm = re.search(name + r' (\d+)(?:/\d+|（)', row)   # 工作台那一项写成「365（361 过、4 个跳过）」
    assert mm, f'表里找不到「{name} N/N」：{row}'
    BEFORE[key] = int(mm.group(1))
mm = re.search(r'\| (\d+)/\d+ \|', lines[one(lambda l: l.startswith('| 供应商门户全量用例（没有改，回归抽查） |'), '供应商门户那一行')])
assert mm, '表里找不到供应商门户那一行的 N/N'
BEFORE['supplier-portal-next'] = int(mm.group(1))

MINE = {l for l in git('diff', '--name-only', '--no-renames', BASE, 'HEAD').split('\n') if l}   # 这一批改过的文件（相对现在的基点）
assert len(MINE) == N_MINE, (len(MINE), N_MINE)


def other_test_files(p):
    out = []
    for l in git('diff', '--name-status', '--no-renames', FIRST_BASE, BASE, '--', f'water-erp/apps/{p}/src').splitlines():
        _, path = l.split('\t', 1)
        if re.search(r'\.test\.tsx?$|/__tests__/', path) and path not in MINE:
            out.append(os.path.basename(path))
    return out


changed = [(p, other_test_files(p)) for p, _, _ in PORTALS if NOW[p]['tests'] != BEFORE[p]]
delta_readme = (
    '与上表相比项数变了：' + '、'.join(f'{NAME[p]} {BEFORE[p]} → {NOW[p]["tests"]}' for p, _ in changed)
    + ('；多出来的条数在本地 main 上别的票新加或改过的用例文件里（' + '；'.join(f'{NAME[p]} ' + '、'.join(f'`{f}`' for f in fs) for p, fs in changed if fs) + '）' if any(fs for _, fs in changed) else '')
    + '，这一批改过的用例文件内容逐字相同。' if changed else '项数与上表相同。')
delta_queue = (
    '、'.join(f'{NAME[p]} {NOW[p]["tests"]}/{NOW[p]["tests"]}' for p, _ in changed)
    + '——多出来的是本地 main 上别的票新加或改过的用例，其余项数与结果同上' if changed else '结果与上面相同')
def except_clause(files):   # 「只有 X 在变基到 `…` 那一次例外——新基点也改了它，这一批在它上面改的行相同」
    if not files:
        return ''
    where = '、'.join(f'`{h["base"]}`' for h in hop_info if any(f in h['diff'] for f in files))
    return f'（只有 ' + '、'.join(f'`{f}`' for f in files) + f' 在变基到 {where} 那一次例外——新基点也改了它，这一批在它上面改的行相同）'


hops_cn = '、'.join(f'到 `{h["base"]}` 上' for h in hop_info)
overall_cn = (f'从动手时看到现在：动手时 {N_FIRST} 个文件里 {same_first} 个内容逐字相同'
              + (f'，不同的是 ' + '、'.join(f'`{f}`' for f in diff_first) + '——新基点也改了它，这一批在它上面改的行相同' if diff_first else '')
              + (f'；另有 {len(edited_first)} 个是补写证据时又改过的（换提交号、加变基后的结果），{N_EXTRA} 个是那时加的' if edited_first else '')
              + (f'，多出 {N_EXTRA} 个是补写证据时加的' if not edited_first else '') + '。')

lines[one(lambda l: l.startswith('**去注释统一**：'), '文件头「去注释统一」那一行')] = (
    f'**去注释统一**：2026-12-04，见第十三节；两个代码提交 `{NEW1}`、`{NEW2}`（另有 `docs(136n)` 提交；归档的日志与评审报告里写的是变基以前的号 '
    f'`{ORIG1}`、`{ORIG2}`）。只改用例文件，页面没有变化，没有界面实演')
lines[one(lambda l: l.startswith('> **提交**（') and 'test/136n-strip-comments' in l, '第十三节「提交」那一行')] = (
    f'> **提交**（动手时的基点 `{FIRST_BASE}`，分支 `test/136n-strip-comments`，隔离工作区 `.worktrees/136n-strip-comments`）：'
    f'`{NEW1}`（五个门户各建一份、八个用例文件改为引用）、`{NEW2}`（评审之后只改注释）。证据、票修队列与 CLAUDE.md 另起提交。没有推送。'
    f'做完以后本地 main 前进了，提交跟着变基到 `{BASE9}` 上——上面是变基以后的号；归档的日志、评审报告原文与 `去注释统一-验证汇总.txt` 里写的是变基以前的号 '
    f'`{ORIG1}`、`{ORIG2}`，那两个提交的内容逐字相同（`收尾/去注释统一/去注释统一-换基对照.txt`）。合回本地 main 的情况以票修队列 136n 行为准。')
para = (
    f'做完以后本地 main 前进了 {len(hop_info)} 次，提交跟着变基（{hops_cn}；动手时的基点是 `{FIRST_BASE}`）。每一次变基前后都核过（`去注释统一-变基核对.txt`）：'
    f'逐个提交改的文件、改的行相同；整棵树里不属于这一批的 {N_OTHERS} 个文件，新旧两个头各自与自己的基点逐字相同；'
    f'属于这一批的 {N_MINE} 个文件，两个头上内容逐字相同{except_clause(ALL_DIFF)}。{overall_cn}'
    f'整套验证在最后一次变基后的提交上又跑了一遍（`去注释统一-验证汇总-变基后.txt`）：{counts_now}。{delta_readme}'
    f'类型检查、eslint、各份相同、逐字节比对、样本差分、变异自查与全量闸的结果与上表相同。')
ci = one(lambda l: l.startswith('CI 的 validate job 本来就对每个门户跑'), '「CI 的 validate job」那一行')
rv = [i for i, l in enumerate(lines) if l.startswith('做完以后本地 main 前进了')]
if rv:
    assert len(rv) == 1 and rv[0] == ci - 2 and lines[ci - 1] == '', rv
    lines[rv[0]] = para
else:
    lines[ci:ci] = [para, '']
row_cmp = ('| `去注释统一-换基对照.txt`、`去注释统一-变基核对.txt`、`去注释统一-验证汇总-变基后.txt` | '
           '提交跟着本地 main 变基：前后的提交号对照；每一次变基前后的核对输出（含从动手时的基点到现在的总核对）；变基后整套验证的控制台输出 |')
if row_cmp not in lines:
    at = one(lambda l: l.startswith('| `去注释统一-密钥扫描.txt` |'), '文件索引「密钥扫描」那一行')
    lines.insert(at + 1, row_cmp)
si = one(lambda l: l.startswith('| `scripts/` |'), '文件索引「scripts/」那一行')
if 'verify_rebase.py' not in lines[si]:
    assert lines[si].endswith(' |')
    lines[si] = lines[si][:-2] + '；`scripts/verify_rebase.py`、`scripts/生成与改动/update_hashes.py` 是变基以后核对、换提交号用的 |'
readme_out = '\n'.join(lines)

# ── ② 票修队列（只动 136n 那一行） ──
q = io.open(QUEUE, encoding='utf-8').read().split('\n')
qi = [i for i, l in enumerate(q) if l.startswith('| 已修复待验收 | 小改动快修（136k 第七批清点、第八批立票） | 136n |')]
assert len(qi) == 1, qi
row = q[qi[0]]
pat = re.compile(r'；去注释统一（2026-12-04）`([0-9a-f]{9})` `([0-9a-f]{9})`(?:（变基前的号 `[^`]*` `[^`]*`）)?')
assert len(pat.findall(row)) == 1, row[:200]
q_old1, q_old2 = pat.search(row).groups()
row = pat.sub(f'；去注释统一（2026-12-04）`{NEW1}` `{NEW2}`（变基前的号 `{ORIG1}` `{ORIG2}`）', row)
assert row.count(f'最终提交 `{q_old2}` 上') == 1, '票修队列 136n 行里「最终提交 … 上」不是恰好一处'
row = row.replace(f'最终提交 `{q_old2}` 上', f'最终提交 `{NEW2}` 上')
S = f'提交跟着本地 main 变基到 `{BASE9}` 上（变基前的号 `{ORIG1}` `{ORIG2}`）；变基后的提交上整套验证重跑：{delta_queue}（`evidence/136n/README.md` 第十三节「验证」）。'
if '提交跟着本地 main 变基到 `' in row:
    k = row.index('提交跟着本地 main 变基到 `')
    e = row.index('第十三节「验证」）。', k) + len('第十三节「验证」）。')
    row = row[:k] + row[e:]
assert row.endswith('第十三节。 |'), row[-60:]
row = row[:-2] + S + ' |'
q[qi[0]] = row
queue_out = '\n'.join(q)

# ── ③ 归档 ──
mid = ''
later = CHAIN[1:]
if later:
    parts = []
    for b, t in later:
        c = [x for x in git('log', '--format=%h', '--reverse', f'{b}..{t}').split('\n') if x]
        assert len(c) == 3, (b, t, c)
        parts.append(f'到 `{short(b)}` 上时是 `{short(c[0])}`、`{short(c[1])}`')
    mid = f'中间还变基过 {len(later)} 次：' + '；'.join(parts) + '（两个代码提交的内容各次逐字相同）。\n\n'
cmp_text = (
    '去注释统一——提交跟着本地 main 变基：前后的提交号对照\n'
    '\n'
    f'动手时的基点 `{FIRST_BASE}`。做完以后本地 main 前进了，三个提交变基到 `{BASE9}` 上（隔离工作区 `.worktrees/136n-strip-comments` 里做的，没有推送）。\n'
    '\n'
    '| 提交 | 变基以前的号（归档的日志、评审报告原文里写的是它） | 现在的号 |\n'
    '|---|---|---|\n'
    f'| 五个门户各建一份、八个用例文件改为引用 | `{ORIG1}` | `{NEW1}` |\n'
    f'| 评审之后只改注释 | `{ORIG2}` | `{NEW2}` |\n'
    '| 证据、票修队列与 CLAUDE.md | （写着这一份的提交；补写证据以后号会再变，以票修队列为准） | — |\n'
    '\n'
    + mid +
    f'提交一共变基过 {len(hop_info)} 次（{hops_cn}）。每一次变基前后都核过（脚本 `scripts/verify_rebase.py`，输出 `去注释统一-变基核对.txt`）：逐个提交改的文件与改的行相同；'
    f'整棵树里不属于这一批的 {N_OTHERS} 个文件，新旧两个头各自与自己的基点逐字相同；'
    f'属于这一批的 {N_MINE} 个文件，两个头上内容逐字相同{except_clause(ALL_DIFF)}；'
    f'换基前的头到换基后的头的差异，与新基点带来的那些提交的差异，改动行逐字相同。{overall_cn}\n'
    '\n'
    '归档的日志、评审报告原文与 `去注释统一-验证汇总.txt` 没有追改，里面的提交号是变基以前的（上表中间一栏）；两个代码提交变基前后内容逐字相同。\n'
    f'变基后的整套验证见 `去注释统一-验证汇总-变基后.txt`：{counts_now}。\n')
check_text = (
    f'去注释统一——每一次变基前后的核对（{time.strftime("%Y-%m-%d %H:%M")} 生成；脚本 `scripts/verify_rebase.py`，只读）\n'
    '说明：①提交个数与标题；②逐个提交比「改了哪些文件」与「每个文件改动的行」（只数 hunk 里的 + / - 行）；'
    '③这一批改过的文件在新旧两个头上比内容，内容不同的只应是与新基点同时改过的文件，对这些再比改动行；'
    '④整棵树逐个文件比——不属于这一批的文件，两个头各自与自己的基点相同；⑤两个 diff 的改动行比（不含上下文）。\n'
    '\n' + '\n\n'.join(f'{title}\n{body}' for title, body in sections) + '\n')
sum_text = (ctext.rstrip('\n') + '\n'
            f'\n== 补：这份输出是变基以后、在隔离工作区的头 `{HEAD9}` 上跑的（补写换基对照这些文件之前的文档提交）。'
            f'之后文档提交补写了证据与票修队列、号再变；五个门户、packages、scripts 下的内容与验证时逐字相同。\n')
texts = {'去注释统一-换基对照.txt': cmp_text, '去注释统一-变基核对.txt': check_text, '去注释统一-验证汇总-变基后.txt': sum_text}

# ── 报告 ──
old_lines = io.open(README, encoding='utf-8').read().split('\n')
n_readme = sum(1 for d in difflib.unified_diff(old_lines, lines, lineterm='', n=0) if d[:1] in '+-' and d[:3] not in ('+++', '---'))
old_q = io.open(QUEUE, encoding='utf-8').read().split('\n')
print(f'基点 {FIRST_BASE} → … → {BASE9}；提交号 `{ORIG1}`→`{NEW1}`、`{ORIG2}`→`{NEW2}`（文档提交 {HEAD9}）；控制台日志 {os.path.basename(CONSOLE)}')
print(f'变基核对 {len(hop_info)} 次都成立、总核对成立；最后一次变基这一批 {N_MINE} 个文件内容都相同（{N_SAME} 个），各次例外：{"、".join(ALL_DIFF) or "无"}；其余 {N_OTHERS} 个文件两个头各与基点相同；动手时 {N_FIRST} 个、补写证据多 {N_EXTRA} 个')
print('项数：' + '；'.join(f'{p} {NOW[p]["tests"]}' for p, _, _ in PORTALS))
print(f'{"写入" if WRITE else "将改"}  evidence/136n/README.md（增删共 {n_readme} 行）')
print(f'{"写入" if WRITE else "将改"}  票修队列.md（只动 136n 行：{"不同" if old_q[qi[0]] != row else "相同"}）')
for k, v in texts.items():
    print(f'{"写入" if WRITE else "将写"}  收尾/去注释统一/{k}（{len(v)} 字）')
print(f'{"写入" if WRITE else "将写"}  scripts/verify_rebase.py、scripts/生成与改动/update_hashes.py；重做 去注释统一-密钥扫描.txt')
if '--show' in args:
    for l in lines:
        if l.startswith('**去注释统一**：') or l.startswith('> **提交**（') or l.startswith('做完以后本地 main 前进了') or l.startswith('| `去注释统一-换基对照'):
            print('  README › ' + l)
    print('  票修队列 › ' + S)
    print('  换基对照 ›\n' + '\n'.join('    ' + x for x in cmp_text.split('\n')))
if not WRITE:
    # 干跑时也把要写出去的几份文本扫一遍（放进临时目录，扫完删掉）
    import tempfile
    tmp = tempfile.mkdtemp(prefix='136sc-scan-')
    assert tmp.startswith('/tmp/')
    for k, v in texts.items():
        io.open(os.path.join(tmp, k), 'w', encoding='utf-8').write(v)
    for src, dst in [(f'{HERE}/verify_rebase.py', 'verify_rebase.py'), (f'{HERE}/update_hashes.py', 'update_hashes.py')]:
        shutil.copyfile(src, os.path.join(tmp, dst))
    r = subprocess.run(['python3', '-B', SCAN, *sorted(os.path.join(tmp, f) for f in os.listdir(tmp))], capture_output=True, text=True)
    print('干跑时对要写出去的 %d 份文本做密钥扫描：%s' % (len(texts) + 2, '没有命中' if r.returncode == 0 else '有命中，见下'))
    if r.returncode != 0:
        print(r.stdout[-3000:])
    shutil.rmtree(tmp)
    print('干跑，未写入')
    sys.exit(0)

for k, v in texts.items():
    io.open(os.path.join(ARCH, k), 'w', encoding='utf-8').write(v)
io.open(README, 'w', encoding='utf-8').write(readme_out)
io.open(QUEUE, 'w', encoding='utf-8').write(queue_out)
shutil.copyfile(f'{HERE}/verify_rebase.py', f'{ARCH}/scripts/verify_rebase.py')
shutil.copyfile(f'{HERE}/update_hashes.py', f'{ARCH}/scripts/生成与改动/update_hashes.py')

# 密钥扫描重做（与第一次同一个脚本、同一个口径）
import locale
locale.setlocale(locale.LC_ALL, '')   # 与第一次扫描同一个排序（按本机语言排序，中文名在前）
files = sorted([os.path.join(dp, f) for dp, _, fs in os.walk(ARCH) for f in fs if f != '去注释统一-密钥扫描.txt'], key=lambda x: locale.strxfrm(os.path.basename(x)))
r = subprocess.run(['python3', '-B', SCAN, *files], capture_output=True, text=True)
bad = [l for l in r.stdout.split('\n') if l.startswith('✗')]
if bad or r.returncode != 0:
    print('✗ 密钥扫描有命中，没有写 去注释统一-密钥扫描.txt：')
    print(r.stdout[-3000:])
    sys.exit(1)
io.open(f'{ARCH}/去注释统一-密钥扫描.txt', 'w', encoding='utf-8').write(
    f'归档前对本目录文本文件的扫描（{time.strftime("%Y-%m-%d %H:%M:%S")}；脚本 136k6-secret-scan.py：令牌、密钥赋值、口令字样、Bearer、手机号、身份证号、令牌参数）\n' + r.stdout)
print(f'已写入；密钥扫描 {len(files)} 个文件，没有命中')
