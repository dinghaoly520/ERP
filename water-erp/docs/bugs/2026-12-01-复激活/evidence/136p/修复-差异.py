#!/usr/bin/env python3
"""136p：修前修后对比——同一份代码、同一组参数，拿修之前的脚本与修之后的脚本各跑一遍，输出与退出码应当逐字相同。

用法（在哪个目录跑都行）：
    python3 修复-差异.py <修之前的脚本> [修之后的脚本]
修之后的脚本不带时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。
修之前的脚本从 git 历史里取，提交号换成修复提交的父提交：
    git show <提交号>:water-erp/scripts/check-cgzxui-redcards.sh > /tmp/修之前的脚本.sh

做法：在系统临时目录里照仓库的样子搭一个 water-erp/scripts/，把修之前的脚本按同一个文件名放进去；它的
water-erp/apps 指向本仓库的 apps（只读）。两边用同一条命令、同一组参数各跑一遍（都在各自的 water-erp/ 下），
逐字比较输出与退出码。跑完删掉临时目录；不改仓库里的任何文件。

只比「以前就能跑的情形」——这些情形修前修后不该有任何变化：--ci、五个门户的 --app、不带参数的全量报告、
--files 样式表与组件文件都有的范围、--files 只有组件文件的目录（票里举的那个例子）。修之前卡住或扫到范围外的
那些情形不在这里比，它们在「立票-复现.py」与「修复-回归.py」里。
两边跑的时候标准输入都是 /dev/null（修之前的脚本在没有样式表的范围里要读到文件末尾才往下走）。

两边谁的第一行不是脚本自己的标题行，算它没正常跑起来，这一组记「不同」并说明原因（免得两边同样没跑起来却被记成相同）。

2026-12-09（票 136r）起有一条例外，只对报告模式里 B2 那一段：136r 让 B2 连首层的扁平影也列（evidence/136r/README.md），
所以修之后的脚本在 B2 段允许比修之前多列——修之前列出的每一行修之后都还在，才算相同，多出来的行逐行打印出来；
B2 段少了行，或者 B2 段以外有任何一处不同，仍算不同。拿 136p 修复之前的脚本、或 136r 修复之前的脚本当「修之前」都是这个口径
（两处改动都叠在修之后的脚本里）。

最后带两个对照，必须报「不同」：
  对照一  把修之后的脚本第二行加三个字（「扫描：」改成「扫描（对照）：」）做成副本，拿它跟修之后的脚本比，
          --ci 与不带参数各比一次（不带参数的输出里有 B2 段——要证明报告模式下 B2 段以外的不同照样比得出来）；
  对照二  把 B2 那一段截到比实际少一行（全量报告里 B2 现在有 N 行，把 head -80 改成 head -N+1）做成副本，
          让它扮「修之后」、仓库里的脚本扮「修之前」，不带参数——证明 B2 段少了行会比得出来，放行的只是「多列」。
有一个对照不报不同，说明这个对比本身坏了，退出码 2。
全部相同且两个对照都如实报了不同，退出码 0；否则 1。
"""
import hashlib
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
NEW_SCRIPT = os.path.normpath(os.path.join(
    HERE, '..', '..', '..', '..', '..', 'scripts', 'check-cgzxui-redcards.sh'))
SCRIPT_REL = os.path.join('scripts', 'check-cgzxui-redcards.sh')
TIMEOUT_S = 180
BANNER = 'cgzxui 红牌检查 '  # 脚本第一行输出以此开头
# 对照一用的改动：第二行「扫描：N tsx · N css」里加三个字（标题行不动——「正常跑起来」认的就是它）
CONTROL_FIND = 'echo "扫描：'
CONTROL_REPL = 'echo "扫描（对照）：'
# B2 那一段的标题行，与它的管道结尾（样式表那三段里只有 B2 带 sort | uniq）
B2_TITLE = '== B2 疑似扁平无方向阴影 =='
B2_TAIL = '| sort | uniq | head -80\n'
FULL_REPORT = '不带参数（全量报告）'

# （情形名，参数）
CASES = [
    ('--ci', ['--ci']),
    ('--app web', ['--app', 'web']),
    ('--app bid-portal', ['--app', 'bid-portal']),
    ('--app supplier-portal-next', ['--app', 'supplier-portal-next']),
    ('--app expert-portal', ['--app', 'expert-portal']),
    ('--app public-portal', ['--app', 'public-portal']),
    (FULL_REPORT, []),
    ('--files 样式表与组件文件都有', ['--files', 'apps/web/src/components/projects/bid-confirm', 'apps/web/src/app/globals.css']),
    ('--files 只有组件文件的目录', ['--files', 'apps/web/src/components/projects/bid-confirm']),
]


def sha256(path):
    with open(path, 'rb') as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def run(cwd, args):
    """在 cwd 下按仓库里的相对路径跑一遍闸脚本，回（是否超时, 退出码, 输出）。超时把这一组进程整个杀掉。"""
    p = subprocess.Popen(['bash', SCRIPT_REL, *args], cwd=cwd, stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    timed_out = False
    try:
        out, _ = p.communicate(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(p.pid, signal.SIGKILL)
        out, _ = p.communicate()
    return timed_out, p.returncode, out


def started(result):
    """脚本正常跑起来的样子：没有超时，第一行是它自己的标题行。"""
    timed_out, rc, out = result
    return (not timed_out) and out.startswith(BANNER)


def split_b2(out):
    """把输出分成（B2 段以外的各行, B2 段里的各行）。标题行留在前一部分里（标题变了也算不同）；没有 B2 这一段时后一项是 None。"""
    lines = out.splitlines()
    if B2_TITLE not in lines:
        return lines, None
    i = lines.index(B2_TITLE)
    j = i + 1
    while j < len(lines) and lines[j].strip():
        j += 1
    return lines[:i + 1] + lines[j:], lines[i + 1:j]


def judge(r_old, r_new):
    """回（算不算相同, B2 段修之后多出来的行, B2 段修之后少掉的行, 不相同的原因）。"""
    if not started(r_old) or not started(r_new):
        return False, [], [], '有一边没有正常跑起来'
    if r_old[1:] == r_new[1:]:  # 退出码与输出逐字相同
        return True, [], [], ''
    rest_old, b2_old = split_b2(r_old[2])
    rest_new, b2_new = split_b2(r_new[2])
    if r_old[1] != r_new[1]:
        return False, [], [], '退出码不同'
    if rest_old != rest_new:
        return False, [], [], 'B2 段以外有不同'
    if b2_old is None or b2_new is None:
        return False, [], [], '一边有 B2 段、一边没有'
    c_old, c_new = Counter(b2_old), Counter(b2_new)
    lost = sorted((c_old - c_new).elements())
    added = sorted((c_new - c_old).elements())
    if lost:
        return False, added, lost, 'B2 段少了 %d 行' % len(lost)
    return True, added, [], ''


def brief(label, result):
    timed_out, rc, out = result
    if timed_out:
        return '%s：%d 秒没退出' % (label, TIMEOUT_S)
    note = '' if out.startswith(BANNER) else '（第一行不是脚本的标题行——没有正常跑起来：%s）' % (out.splitlines() or ['（没有输出）'])[0][:120]
    return '%s：退出码 %s，输出 %d 行、%d 字节%s' % (label, rc, len(out.splitlines()), len(out.encode('utf-8')), note)


def show(name, r_left, r_right, left='修之前', right='修之后', same_word='相同', diff_word='不同'):
    """打印一组对比：判定、两遍的结果；不相同指出从第几行起不一样，B2 段多列、少掉的行逐行列出。回（算不算相同, 是否只是 B2 段多列）。"""
    ok, added, lost, why = judge(r_left, r_right)
    print('%s  %s%s' % (same_word if ok else diff_word, name, ('（B2 段%s多列 %d 行）' % (right, len(added))) if ok and added else ''))
    print('      ' + brief(left, r_left))
    print('      ' + brief(right, r_right))
    for lines, word in ((added, '多出来的行'), (lost, '少掉的行')):
        for x in lines:
            print('      B2 段%s：%s' % (word, x.strip()))
    if not ok:
        if why:
            print('      原因：%s' % why)
        a, b = r_left[2].splitlines(), r_right[2].splitlines()
        for i in range(max(len(a), len(b))):
            x = a[i] if i < len(a) else '（没有这一行）'
            y = b[i] if i < len(b) else '（没有这一行）'
            if x != y:
                print('      第 %d 行起不一样：' % (i + 1))
                print('        %s：%s' % (left, x[:200]))
                print('        %s：%s' % (right, y[:200]))
                break
        if r_left[1] != r_right[1] and r_left[2] == r_right[2]:
            print('      输出相同，退出码不同')
    return ok, ok and bool(added)


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    old = os.path.abspath(sys.argv[1])
    new = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else NEW_SCRIPT)
    for path in (old, new):
        if not os.path.isfile(path):
            print('找不到脚本：%s' % path, file=sys.stderr)
            return 2
    new_root = os.path.dirname(os.path.dirname(new))  # <仓库>/water-erp
    if os.path.normpath(os.path.join(new_root, SCRIPT_REL)) != new or not os.path.isdir(os.path.join(new_root, 'apps', 'web', 'src')):
        print('修之后的脚本要放在 water-erp/scripts/check-cgzxui-redcards.sh 这个位置（它按自己的位置找上头的 apps）：%s' % new,
              file=sys.stderr)
        return 2
    print('修之前的脚本：%s · sha256 %s' % (old, sha256(old)))
    print('修之后的脚本：%s · sha256 %s' % (new, sha256(new)))
    if sha256(old) == sha256(new):
        print('两份是同一个文件，没什么可比的', file=sys.stderr)
        return 2
    new_src = open(new, encoding='utf-8').read()
    if new_src.count(CONTROL_FIND) != 1:
        print('修之后的脚本里做对照要改的那一处（%s）没找到或不止一处（%d 处），做不了对照'
              % (CONTROL_FIND, new_src.count(CONTROL_FIND)), file=sys.stderr)
        return 2
    if new_src.count(B2_TITLE) != 1 or new_src.count(B2_TAIL) != 1:
        print('修之后的脚本里 B2 那一段（标题 %d 处、管道结尾 %d 处，应各 1 处）没找到或不止一处，做不了对照二'
              % (new_src.count(B2_TITLE), new_src.count(B2_TAIL)), file=sys.stderr)
        return 2

    tmp = tempfile.mkdtemp(prefix='136p-diff-')
    assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136p-diff-')
    apps = os.path.realpath(os.path.join(new_root, 'apps'))

    def make_tree(sub, script_path, text):
        """搭一个 water-erp/：scripts/ 里放脚本，apps 指向本仓库的 apps（只读）。"""
        root = os.path.join(tmp, sub, 'water-erp')
        os.makedirs(os.path.join(root, 'scripts'))
        target = os.path.join(root, SCRIPT_REL)
        if text is None:
            shutil.copyfile(script_path, target)
        else:
            with open(target, 'w', encoding='utf-8') as fh:
                fh.write(text)
        os.symlink(apps, os.path.join(root, 'apps'))
        assert os.readlink(os.path.join(root, 'apps')) == apps
        return root

    same = relaxed = 0
    full_new = None
    control_ok = True  # 对照一两种模式都成立才成立，所以从「成立」起算、有一种不成立就翻回去
    control2_ok = False
    control2_done = False
    try:
        old_root = make_tree('旧', old, None)
        for name, args in CASES:
            r_old, r_new = run(old_root, args), run(new_root, args)
            if name == FULL_REPORT:
                full_new = r_new
            ok, only_more = show(name, r_old, r_new)
            same += ok
            relaxed += only_more

        print()
        print('==== 对照一：把修之后的脚本第二行加三个字做成副本，它与修之后的脚本比必须报「不同」（--ci 与不带参数各比一次） ====')
        control_root = make_tree('对照一', None, new_src.replace(CONTROL_FIND, CONTROL_REPL))
        # 两种模式各比一次：--ci 的输出里没有 B2 段；不带参数的输出里有 B2 段——例外规则只在报告模式下起作用，
        # 所以要证明的是报告模式下 B2 段以外的不同照样比得出来。
        # 两边都正常跑起来、输出确实不同、不同的原因正是 B2 段以外——才算对照成立（一边没跑起来不算）。
        for args, note in ((['--ci'], '--ci'), ([], '不带参数')):
            r_a, r_b = run(control_root, args), run(new_root, args)
            ok_c, _ = show('加了三个字的副本（扮修之前） 与 仓库里的脚本（%s）' % note, r_a, r_b,
                           left='副本', right='仓库里的脚本', same_word='✗ 相同', diff_word='不同')
            this_ok = (not ok_c) and started(r_a) and started(r_b) and r_a[2] != r_b[2] and judge(r_a, r_b)[3] == 'B2 段以外有不同'
            control_ok = control_ok and this_ok
            print('      判定：%s' % ('对比能报出不同（符合预期）' if this_ok else '✗ 对比本身有问题——加了三个字也没比出来'))

        print()
        n_b2 = len(split_b2(full_new[2])[1] or []) if started(full_new) else 0
        print('==== 对照二：把修之后的脚本 B2 那一段截到比实际少一行（全量报告里 B2 有 %d 行，head -80 改成 head -%d）做成副本，'
              '让它扮「修之后」去比，必须报「不同」 ====' % (n_b2, max(n_b2 - 1, 0)))
        if n_b2 < 1 or not started(full_new):
            print('      对照二没做：全量报告的 B2 段没有行（或这一组没正常跑起来），没有行可截')
        else:
            assert new_src.count(B2_TAIL) == 1
            control2_root = make_tree('对照二', None, new_src.replace(B2_TAIL, B2_TAIL.replace('head -80', 'head -%d' % (n_b2 - 1))))
            # 方向不能摆反：放行的是「修之后比修之前多列」，所以让截短的副本扮「修之后」、仓库里的脚本扮「修之前」——
            # 这样少掉的那一行才是「修之后少了」。反过来摆，多出来的一行正好落在放行范围里（2026-12-09 头一版就摆反了，被这个对照拦下）。
            r_repo, r_copy = run(new_root, []), run(control2_root, [])
            ok_c2, _ = show('仓库里的脚本（扮修之前） 与 B2 截到 %d 行的副本（扮修之后）（不带参数）' % (n_b2 - 1), r_repo, r_copy,
                            left='仓库里的脚本', right='截短的副本', same_word='✗ 相同', diff_word='不同')
            control2_done = True
            # 两边都正常跑起来、不相同的原因正是 B2 段少了行（少的就是一行）——才算对照成立
            ok_j, _, lost, why = judge(r_repo, r_copy)
            control2_ok = (not ok_j) and started(r_repo) and started(r_copy) and len(lost) == 1
            print('      判定：%s' % ('对比能报出 B2 段少了行（符合预期）' if control2_ok else '✗ 对比本身有问题——B2 段少了一行也没比出来'))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('临时目录已删（还在=%s）' % ('是' if os.path.exists(tmp) else '否'))
    controls_ok = control_ok and (control2_ok or not control2_done)
    print('合计：相同 %d 组（其中 %d 组只是 B2 段修之后多列）、不同 %d 组（共 %d 组）；对照一%s；对照二%s → 退出码 %d' % (
        same, relaxed, len(CASES) - same, len(CASES),
        '如实报了不同' if control_ok else '没有报出不同',
        ('如实报了不同' if control2_ok else '没有报出不同') if control2_done else '没做（B2 段没有行）',
        0 if (same == len(CASES) and controls_ok) else (2 if not controls_ok else 1)))
    return 0 if (same == len(CASES) and controls_ok) else (2 if not controls_ok else 1)


if __name__ == '__main__':
    sys.exit(main())
