#!/usr/bin/env python3
"""136p：红牌闸脚本三处毛病的复现，兼作修好之后的验收脚本。

用法（在哪个目录跑都行）：
    python3 立票-复现.py [红牌闸脚本的路径]
不带路径时取仓库里的 water-erp/scripts/check-cgzxui-redcards.sh（按本文件的位置往上找五级）。

做法：在系统临时目录里新建一个目录，把红牌闸脚本原样拷成 <临时目录>/scripts/check.sh
（那个脚本按自身所在位置定根目录，所以根目录就是这个临时目录，扫不到仓库），
放几份样例文件，按下面六种情形跑，跑完删掉临时目录。不改仓库里的任何文件。

  甲  范围里只有 tsx（a/），标准输入是一根没人写的管道——相当于在终端里跑、没人敲键盘
  乙  同一范围，标准输入是 /dev/null
  丙  范围里带一个 css 文件（a/ 与 b/），标准输入同甲
  丁  H4：a/one.tsx 里内联阴影的五种键写法各一处（看乙的输出里 H4 报了几处）
  戊  范围里只有 css（b/）、没有 tsx；c/outside.tsx 与 scripts/check.sh 都在范围外
  己  路径不存在

修好之后应有的样子：六种都不卡；乙、丙退出码 0；丁报 5 处；戊的 B4 那一段不列任何文件；
己仍是「未找到可扫描文件」、退出码 2。全部符合时退出码 0，否则 1。
（2026-12-08 立票时甲、丁、戊三项不符合，见同目录的「立票-复现-2026-12-08.log」。）
"""
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SCRIPT = os.path.normpath(os.path.join(
    HERE, '..', '..', '..', '..', '..', 'scripts', 'check-cgzxui-redcards.sh'))
TIMEOUT_S = 10

# 内联阴影的五种键写法各一处：裸写、带引号的键（双引号、单引号）、计算键（双引号、单引号）
ONE_TSX = '''export function S() {
  return (
    <div>
      <div style={{ boxShadow: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15)" }} />
      <div style={{ "box-shadow": "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15)" }} />
      <div style={{ ["boxShadow"]: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15)" }} />
      <div style={{ 'box-shadow': "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15)" }} />
      <div style={{ ['boxShadow']: "inset 2px 2px 5px oklch(0.55 0.03 258 / 0.15)" }} />
    </div>
  );
}
'''
ONLY_CSS = '.x { color: red; }\n'
OUTSIDE_TSX = 'export const y = <div className="shadow-md" />;\n'
H4_RE = re.compile(r'== H4 内联 boxShadow: (\d+) 处 ==')
B4_TITLE = '== B4 shadow-sm/md（提示级）=='


def run(script_dir, args, stdin_open_pipe):
    """跑一遍，回（是否卡住, 退出码, 输出）。卡住时把这一组进程整个杀掉，并记下当时卡在谁身上。"""
    r = w = None
    kw = dict(cwd=script_dir, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
              text=True, start_new_session=True)
    if stdin_open_pipe:
        r, w = os.pipe()
        kw['stdin'] = r
    else:
        kw['stdin'] = subprocess.DEVNULL
    p = subprocess.Popen(['bash', 'scripts/check.sh', *args], **kw)
    t0 = time.time()
    hung = False
    try:
        out, _ = p.communicate(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        hung = True
        ps = subprocess.run(['ps', '-eo', 'pid=,pgid=,stat=,wchan:24=,args='],
                            capture_output=True, text=True).stdout
        stuck = []
        for line in ps.splitlines():
            f = line.split(None, 4)
            if len(f) == 5 and f[1] == str(p.pid) and 'bash scripts/check.sh' not in f[4]:
                stuck.append('%s（%s）' % (f[4].split(None, 1)[0], f[3]))
        os.killpg(p.pid, signal.SIGKILL)
        out, _ = p.communicate()
        out += '\n[卡住时在等的那几个进程]\n' + ('\n'.join(stuck) if stuck else '（没记到）') + '\n'
    if w is not None:
        os.close(w)
    if r is not None:
        os.close(r)
    return hung, p.returncode, out, time.time() - t0


def b4_file_lines(out):
    """取 B4 那一段里列出的文件行（标题之后、空行之前）。"""
    lines = out.splitlines()
    if B4_TITLE not in lines:
        return None
    taken = []
    for line in lines[lines.index(B4_TITLE) + 1:]:
        if not line.strip():
            break
        taken.append(line)
    return taken


def main():
    script = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SCRIPT)
    if not os.path.isfile(script):
        print('找不到红牌闸脚本：%s' % script, file=sys.stderr)
        return 2
    print('红牌闸脚本：%s' % script)
    print('bash %s；%s；%s' % tuple(
        subprocess.run(c, capture_output=True, text=True).stdout.splitlines()[0].strip()
        for c in (['bash', '--version'], ['awk', '-W', 'version'], ['grep', '--version'])))

    tmp = tempfile.mkdtemp(prefix='136p-repro-')
    assert os.path.realpath(tmp).startswith(os.path.realpath(tempfile.gettempdir()) + os.sep + '136p-repro-')
    try:
        os.makedirs(os.path.join(tmp, 'scripts'))
        os.makedirs(os.path.join(tmp, 'a'))
        os.makedirs(os.path.join(tmp, 'b'))
        os.makedirs(os.path.join(tmp, 'c'))
        shutil.copyfile(script, os.path.join(tmp, 'scripts', 'check.sh'))
        with open(os.path.join(tmp, 'a', 'one.tsx'), 'w', encoding='utf-8') as f:
            f.write(ONE_TSX)
        with open(os.path.join(tmp, 'b', 'only.css'), 'w', encoding='utf-8') as f:
            f.write(ONLY_CSS)
        with open(os.path.join(tmp, 'c', 'outside.tsx'), 'w', encoding='utf-8') as f:
            f.write(OUTSIDE_TSX)

        results = []

        def record(name, ok, detail):
            results.append(ok)
            print('%s  %s：%s' % ('符合  ' if ok else '不符合', name, detail))

        print()
        hung_a, rc_a, out_a, sec_a = run(tmp, ['--files', 'a'], True)
        print('乙的输出全文：')
        print('-' * 60)
        hung_b, rc_b, out_b, sec_b = run(tmp, ['--files', 'a'], False)
        print(out_b.rstrip())
        print('-' * 60)
        hung_c, rc_c, out_c, sec_c = run(tmp, ['--files', 'a', 'b'], True)
        hung_e, rc_e, out_e, sec_e = run(tmp, ['--files', 'b'], True)
        if hung_e:
            print('戊的输出（卡住前打出的部分）：')
            print(out_e.rstrip())
        hung_f, rc_f, out_f, sec_f = run(tmp, ['--files', 'nope'], True)

        print()
        print('==== 逐项 ====')
        record('甲  只有 tsx，标准输入是开着的管道', not hung_a,
               ('卡住，%d 秒没退出；%s' % (TIMEOUT_S, out_a.split('[卡住时在等的那几个进程]')[-1].strip().replace('\n', '；')))
               if hung_a else '退出码 %s，用时 %.1f 秒' % (rc_a, sec_a))
        record('乙  同一范围，标准输入是 /dev/null', (not hung_b) and rc_b == 0,
               ('卡住' if hung_b else '退出码 %s，用时 %.1f 秒' % (rc_b, sec_b)))
        record('丙  带一个 css 文件，标准输入同甲', (not hung_c) and rc_c == 0,
               ('卡住' if hung_c else '退出码 %s，用时 %.1f 秒' % (rc_c, sec_c)))
        m = H4_RE.search(out_b)
        record('丁  H4 对五种键写法报 5 处', bool(m) and int(m.group(1)) == 5,
               '报了 %s 处' % (m.group(1) if m else '？（输出里没有 H4 这一行）'))
        listed = b4_file_lines(out_e)
        record('戊  只有 css 时 B4 不列范围外的文件', (not hung_e) and listed == [],
               ('卡住' if hung_e else 'B4 列了 %d 行：%s' % (len(listed or []), '；'.join(x.split(':')[0] for x in (listed or [])))))
        record('己  路径不存在时仍提示、退出码 2', (not hung_f) and rc_f == 2 and '未找到可扫描文件' in out_f,
               ('卡住' if hung_f else '退出码 %s' % rc_f))
    finally:
        # 没有进程还留在这个临时目录里才删（有就等它退出，最多 5 秒）
        for _ in range(50):
            inside = []
            for pid in os.listdir('/proc'):
                if not pid.isdigit():
                    continue
                try:
                    if os.path.realpath('/proc/%s/cwd' % pid) == os.path.realpath(tmp):
                        inside.append(pid)
                except OSError:
                    pass
            if not inside:
                break
            time.sleep(0.1)
        shutil.rmtree(tmp, ignore_errors=True)
    print()
    print('符合 %d 项、不符合 %d 项（共 %d 项）→ 退出码 %d' % (
        sum(results), len(results) - sum(results), len(results), 0 if all(results) else 1))
    return 0 if all(results) else 1


if __name__ == '__main__':
    sys.exit(main())
