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
最后带一个对照：把修之后的脚本的第二行加三个字（「扫描：」改成「扫描（对照）：」）做成副本，拿它与修之后的脚本比，
必须报「不同」——
对照不报不同，说明这个对比本身坏了，退出码 2。
全部相同且对照如实报了不同，退出码 0；否则 1。
"""
import hashlib
import os
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
NEW_SCRIPT = os.path.normpath(os.path.join(
    HERE, '..', '..', '..', '..', '..', 'scripts', 'check-cgzxui-redcards.sh'))
SCRIPT_REL = os.path.join('scripts', 'check-cgzxui-redcards.sh')
TIMEOUT_S = 180
BANNER = 'cgzxui 红牌检查 '  # 脚本第一行输出以此开头
# 对照用的改动：第二行「扫描：N tsx · N css」里加三个字（标题行不动——「正常跑起来」认的就是它）
CONTROL_FIND = 'echo "扫描：'
CONTROL_REPL = 'echo "扫描（对照）：'

# （情形名，参数）
CASES = [
    ('--ci', ['--ci']),
    ('--app web', ['--app', 'web']),
    ('--app bid-portal', ['--app', 'bid-portal']),
    ('--app supplier-portal-next', ['--app', 'supplier-portal-next']),
    ('--app expert-portal', ['--app', 'expert-portal']),
    ('--app public-portal', ['--app', 'public-portal']),
    ('不带参数（全量报告）', []),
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


def compare(old_root, new_root, args):
    """两边各跑一遍，回（两边都正常跑起来且输出与退出码逐字相同, 修之前那一遍, 修之后那一遍）。"""
    r_old = run(old_root, args)
    r_new = run(new_root, args)
    ok = started(r_old) and started(r_new) and r_old[1:] == r_new[1:]
    return ok, r_old, r_new


def brief(label, result):
    timed_out, rc, out = result
    if timed_out:
        return '%s：%d 秒没退出' % (label, TIMEOUT_S)
    note = '' if out.startswith(BANNER) else '（第一行不是脚本的标题行——没有正常跑起来：%s）' % (out.splitlines() or ['（没有输出）'])[0][:120]
    return '%s：退出码 %s，输出 %d 行、%d 字节%s' % (label, rc, len(out.splitlines()), len(out.encode('utf-8')), note)


def show(name, ok, r_left, r_right, left='修之前', right='修之后', same_word='相同', diff_word='不同'):
    """打印一组的两遍结果；不一样时指出从第几行起不一样。"""
    print('%s  %s' % (same_word if ok else diff_word, name))
    print('      ' + brief(left, r_left))
    print('      ' + brief(right, r_right))
    if not ok:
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

    same = 0
    try:
        old_root = make_tree('旧', old, None)
        for name, args in CASES:
            ok, r_old, r_new = compare(old_root, new_root, args)
            same += ok
            show(name, ok, r_old, r_new)

        print()
        print('==== 对照：把修之后的脚本第二行加三个字做成副本，它与修之后的脚本比必须报「不同」 ====')
        control_root = make_tree('对照', None, new_src.replace(CONTROL_FIND, CONTROL_REPL))
        ok_c, r_a, r_b = compare(control_root, new_root, ['--ci'])
        control_ok = (not ok_c) and started(r_a) and started(r_b) and r_a[2] != r_b[2]
        show('加了三个字的副本 与 仓库里的脚本（参数 --ci）', ok_c, r_a, r_b,
             left='副本', right='仓库里的脚本', same_word='✗ 相同', diff_word='不同')
        print('      判定：%s' % ('对比能报出不同（符合预期）' if control_ok else '✗ 对比本身有问题——加了三个字也没比出来'))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('临时目录已删（还在=%s）' % ('是' if os.path.exists(tmp) else '否'))
    print('合计：输出与退出码逐字相同 %d 组、不同 %d 组（共 %d 组）；对照%s → 退出码 %d' % (
        same, len(CASES) - same, len(CASES), '如实报了不同' if control_ok else '没有报出不同',
        0 if (same == len(CASES) and control_ok) else (2 if not control_ok else 1)))
    return 0 if (same == len(CASES) and control_ok) else (2 if not control_ok else 1)


if __name__ == '__main__':
    sys.exit(main())
