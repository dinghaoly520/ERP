#!/usr/bin/env python3
"""把样本按同一份改动清单做到一份拷贝里，再拼成一个能跑的小页面，用门户自己的 React 19（renderToString）渲染成 HTML，
看提示条正文里到底是什么——「这行小字真的带着自己的颜色进了提示条」不再只靠读代码。

只写 /tmp/136i-review-b2/render/；每个样本一个进程，单个不超过 20 秒；node_modules 只挂一个软链，跑完就摘。
小页面 = 改动清单里模块级新加的代码（原样）+ 提交页里 BAlert 的原文 + 改动后的恢复提示条那一段（从改完的页面里原样取）；
别处导入的组件、常量（新建文件那几个）原样并进来——渲染上与跨文件相同。图标、按钮、dayjs、formatBidPrice 用占位。
用法：APP_DIR=app-v11 python3 -B mk_render.py <编号> [<编号>…]      不带编号 = 渲染清单里的全部"""
import importlib, json, os, pathlib, re, shutil, subprocess, sys

ROOT = pathlib.Path('/tmp/136i-review-b2')
APP = ROOT / os.environ.get('APP_DIR', 'app-v11')
OUT = ROOT / 'render'
NM = pathlib.Path('/home/asus/桌面/ERP/water-erp/apps/supplier-portal-next/node_modules')
SUBMIT = 'src/app/(main)/bids/[id]/submit/page.tsx'
H_ALERT_DOC = "/** el-alert 的原生等价（EP 四色调 + show-icon） */\n"
REACT_IMPORT = 'import { Suspense, useEffect, useRef, useState } from "react";'
HERO = 'import { SpPageHero } from "@/components/sp-page-hero";'

sys.path.insert(0, str(ROOT))
mods = sorted(p.stem for p in ROOT.glob('m_*.py'))
allm = {}
for m in mods:
    for x in importlib.import_module(m).MUTANTS:
        allm.setdefault(x[0], (m, x))

# 要渲染的样本：误报候选、漏网（渲染那一侧）、漏网（样式那一侧，渲染只证明结构）、三个对照
RENDER = ['Q01', 'Q02', 'Q03', 'Q06', 'Q86', 'Q87', 'Q93', 'Q52',
          'Q10', 'Q11', 'Q12', 'Q14', 'Q15', 'Q16', 'Q17', 'Q18', 'Q21', 'Q22', 'Q39', 'Q39b', 'Q39c', 'Q39d', 'Q40', 'Q50',
          'Q83', 'Q89', 'Q90', 'Q91b', 'Q96', 'Q96c', 'Q97', 'Q98',
          'Q44', 'Q45', 'Q47', 'Q51', 'Q53', 'Q84', 'Q85', 'Q104',
          'Q27', 'Q101']

HEAD = '''import React, { Suspense, useEffect, useRef, useState%EXTRA% } from "react";
%JSX%import { CircleCheck, CircleX, TriangleAlert, Info } from "lucide-react";
import { renderToString } from "react-dom/server";

const dayjs = (ts: number) => ({ format: () => "08:00" });
const formatBidPrice = (n: number) => "¥123,456.00";
const SpButton = (p: { children?: React.ReactNode; variant?: string; onClick?: () => void }) => <button type="button">{p.children}</button>;

'''


def balanced_end(lines, start):
    """从 start 行起，等到花括号、圆括号、方括号都配平、行尾是 > 的那一行，返回它的下标"""
    depth = 0
    for i in range(start, len(lines)):
        s = lines[i].strip()
        depth += s.count('{') + s.count('(') + s.count('[') - s.count('}') - s.count(')') - s.count(']')
        if depth <= 0 and s.endswith('>'):
            return i
    raise RuntimeError('开标签没有收尾')


def build(mid):
    m, (_, desc, expect, changes) = allm[mid]
    page = (APP / SUBMIT).read_text(encoding='utf-8')
    module, files, skipped, inner = [], {}, [], []
    react_extra, jsx_import = set(), False
    for rel, old, new in changes:
        if old is None:
            files[rel] = new
            continue
        if rel != SUBMIT:
            skipped.append(rel)
            continue
        assert page.count(old) == 1, (mid, rel, old[:50])
        page = page.replace(old, new)
        if old == H_ALERT_DOC:
            module.append(new[:-len(H_ALERT_DOC)])
        elif old == REACT_IMPORT:
            names = re.search(r'import \{ (.*?) \} from "react";', new).group(1)
            react_extra.update(n.strip() for n in names.split(',') if n.strip() not in ('Suspense', 'useEffect', 'useRef', 'useState'))
            if 'react/jsx-runtime' in new:
                jsx_import = True
        elif old == '  function acceptRecovery() {':
            inner.append(new[:-len(old)])
        elif old == HERO:
            if 'react/jsx-runtime' in new:
                jsx_import = True
            # 别处导入的组件、常量：定义在同一个清单的新建文件里，原样并进来；这行 import 不要
        elif old.startswith('import '):
            raise RuntimeError(f'{mid}：没见过的 import 改动 {new[:60]!r}')
        else:
            # 页面里面的改动（提示条那一段、组件里面）：已经落在 page 里，下面整段取
            pass
    # 改完的页面：恢复提示条那一段
    i = page.index('              {showRecovery && (\n')
    j = page.index('\n              )}\n', i) + len('\n              )}\n')
    lines = page[i:j].rstrip('\n').split('\n')
    assert lines[0].strip() == '{showRecovery && (' and lines[-1].strip() == ')}', lines[:2]
    body = lines[1:-1]
    k = next(n for n, s in enumerate(body) if s.strip().startswith('<BAlert'))
    wrap_open, rest = body[:k], body[k:]
    e = balanced_end(rest, 0)
    attrs, rest = rest[:e + 1], rest[e + 1:]
    c = next(n for n, s in enumerate(rest) if s.strip() == '</BAlert>')
    children, wrap_close = rest[:c] + [rest[c]], rest[c + 1:]
    # 组件里面新加的语句：按改动清单里的缩进认不出来（都在页面里了），这里只取模块级的
    defs = [re.sub(r'^export ', '', b, flags=re.M) for b in files.values()] + module
    src = HEAD.replace('%EXTRA%', ''.join(', ' + n for n in sorted(react_extra))).replace('%JSX%', 'import { jsx } from "react/jsx-runtime";\n' if jsx_import else '')
    real = page[page.index('function BAlert('):page.index('/** 招标文件上传拖放区')]
    src += '\n'.join(defs) + '\n\n' + real + '''
function Page() {
  const [recoveryTs] = useState<number | null>(1700000000000);
  const showRecovery = true;
  function acceptRecovery() {}
  function discardRecovery() {}
%INNER%
  return (
    <main>
''' + '\n'.join(wrap_open + attrs + children + wrap_close) + '''
    </main>
  );
}

process.stdout.write(renderToString(<Page />) + "\\n");
'''
    src = src.replace('%INNER%', '\n'.join(inner))
    return src, skipped


def inner_of(html, start):
    """start 是一个 <div …> 的起点：返回这个 div 的内层 HTML"""
    depth = 0
    for mm in re.finditer(r'</?div\b', html[start:]):
        depth += -1 if mm.group(0).startswith('</') else 1
        if depth == 0:
            return html[start + len(re.match(r'<div[^>]*>', html[start:]).group(0)):start + mm.start()]
    raise RuntimeError('div 没有收尾')


def analyse(html):
    ico = html.index('<span class="b-alert-ico">')
    root_tag = re.match(r'<div[^>]*>', html[html.rfind('<div', 0, ico):]).group(0)
    outside = html[len('<main>'):html.rfind('<div', 0, ico)]
    # 外面这一段里还开着的标签 = 包着提示条的各层；已经合上的 = 排在提示条前面的并排元素
    stack, siblings = [], []
    for tg in re.finditer(r'<(/?)([a-zA-Z0-9]+)([^>]*)>', outside):
        if tg.group(1):
            if stack: stack.pop()
        elif not tg.group(3).rstrip().endswith('/'):
            (stack if True else siblings).append(tg.group(0))
            siblings.append(tg.group(0))
    ancestors = ''.join(stack)
    b = html.index('<div class="b-alert-body">', ico)
    body = inner_of(html, b)
    title = ''
    if body.startswith('<span class="b-alert-title">'):
        tm = re.match(r'<span class="b-alert-title">((?:<[^>]+>|[^<])*?)</span>(?![^<]*</span>)', body)
        title, body = tm.group(1), body[tm.end():]
    collapse = lambda s: re.sub(r'<svg.*?</svg>', '[svg]', s, flags=re.S).strip()  # noqa: E731
    own = re.search(r'text-\[var\(--fg-3\)\]|opacity-60|<font |style="[^"]*color', body)
    outer = re.search(r'\*\*:text-\[var\(--fg-3\)\]|\*:text-|recovery-dim|--foreground|\[&_span\]:text-', ancestors + root_tag)
    return collapse(outside) or '（没有别的层）', root_tag, collapse(title), collapse(body), bool(own), bool(outer), html


def main(ids):
    ids = ids or RENDER
    if OUT.exists():
        if (OUT / 'node_modules').is_symlink():
            (OUT / 'node_modules').unlink()
        shutil.rmtree(OUT)
    OUT.mkdir()
    os.symlink(NM, OUT / 'node_modules')
    shutil.copy2(APP / 'tsconfig.json', OUT / 'tsconfig.json')
    rows = []
    try:
        for mid in ids:
            try:
                src, skipped = build(mid)
            except Exception as e:  # noqa: BLE001
                rows.append((mid, '拼不出来', str(e)[:160]))
                continue
            (OUT / f's-{mid}.tsx').write_text(src, encoding='utf-8')
            try:
                r = subprocess.run(['node_modules/.bin/tsx', f's-{mid}.tsx'], cwd=OUT, capture_output=True, text=True, timeout=20)
                out, err = r.stdout, r.stderr
            except subprocess.TimeoutExpired:
                rows.append((mid, '超时', ''))
                continue
            if r.returncode != 0:
                first = next((l for l in err.split('\n') if l.strip()), '')
                rows.append((mid, f'渲染报错（退出码 {r.returncode}）', first[:200]))
                continue
            outside, root_tag, title, body, own, outer, _ = analyse(out)
            rows.append((mid, '渲染出来了', outside, root_tag, title, body, own, outer, skipped, allm[mid][1][2], is_red(mid)))
    finally:
        if (OUT / 'node_modules').is_symlink():
            (OUT / 'node_modules').unlink()
    for row in rows:
        mid = row[0]
        print('=' * 8, mid, row[1], f'（用例上：{"挂" if is_red(mid) else "全过"}；指望 {allm[mid][1][2]}）' if len(row) > 2 else '')
        if row[1] == '渲染出来了':
            _, _, outside, root_tag, title, body, own, outer, skipped, _expect, _red = row
            print('    外面各层：', outside[:230])
            print('    根节点：', root_tag[:200])
            print('    短标题：', title[:160])
            print('    正文：', body[:330])
            print('    正文里的小字带自己的颜色：', '是' if own else '否', '；外面各层或根节点带着能让里面变浅的记号：', '是' if outer else '否',
                  ('；样式表改动（渲染看不出来）：' + '、'.join(skipped)) if skipped else '')
        elif len(row) > 2:
            print('   ', row[2])
    (ROOT / 'out-render.json').write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding='utf-8')


_RED = {}


def is_red(mid):
    if not _RED:
        for line in (ROOT / 'out-q-f2e53d6a175aa764.txt').read_text(encoding='utf-8').split('\n'):
            mm = re.match(r'^(\S+) \[m_\w+\] (挂|全过)', line)
            if mm:
                _RED[mm.group(1)] = mm.group(2) == '挂'
        for one in ('Q91b', 'Q102', 'Q103', 'Q103b', 'Q104'):
            _RED[one] = one in ('Q102', 'Q103', 'Q103b')
    return _RED.get(mid, None)


if __name__ == '__main__':
    main(sys.argv[1:])
