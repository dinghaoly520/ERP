#!/usr/bin/env python3
"""136r 顺带发现：B2「整条声明带 inset 或 0 0 0 就不列」这条老规则挡在外面、里面又有扁平层的声明——清点与分类。只读。

用法（在哪个目录跑都行）：
    python3 顺带发现-整条不列的声明.py
对着仓库里五门户的样式表（water-erp/apps/<门户>/src 下的 .css，不含 node_modules、.next、dist）。

取声明的方式与 136r 补充回归相同（单行的取到分号；多行的从含 box-shadow 的那一行起到分号止，报起始行）。
取到的片段里 box-shadow 后面不是冒号的是过渡属性里的提及（现有 118 处，后面跟的都是时长），不算声明——下面的分类都不看它们，
只在第一行的总数里分开数。
列出来的是：按 136r 之后的新口径里面有扁平层（0 Npx Npx，前面是行首、冒号或逗号）、并且整条带 inset、字面上带 0 0 0
或带焦点环层（零带不带单位）的声明——也就是 B2 因为「整条不列」的规则列不出来的那些。分两类：
  一、外侧投影（不算 inset 的层）里一个方向性投影都没有——扁平层就是它唯一的外侧投影；
  二、另有方向性投影（横向、纵向偏移都不是 0 的外侧层，即 neumorphic 双影的写法），扁平层是多出来的一层。
这个分类是粗判：按字面拆层、按字面认偏移，不解析 color-mix、var() 里的值；偏移写 0 以外都算有偏移。

另顺带数一项（第三节）：带「0 0 Npx」光晕层（只有模糊、没有偏移；零带不带单位）的声明。B2 只认 0 Npx Npx 这一种扁平形状，
这种层不在它的口径里——不论整条声明列没列，这一层都不会因为自己是光晕而被列。

不改仓库里的任何文件。退出码恒 0——这是清点，不是检查。
"""
import importlib.util
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True  # 下面要装进另一个脚本：不在证据目录里留 __pycache__（那个目录不受 .gitignore 管，会出现在待提交清单里）
_spec = importlib.util.spec_from_file_location('regress136r', os.path.join(HERE, '修复-回归.py'))
reg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(reg)  # 只取它的 walk()（找样式表）与 decls()（取声明）

FLAT_LAYER = re.compile(r'(^|,)\s*0(?:px)?\s+[0-9.]*[1-9][0-9.]*px\s+[0-9.]+px')  # 一层里：逗号（或开头）后 0 Npx Npx（零带不带单位、N 不是零），与补充回归的 NEW_FLAT 同口径
LENGTH = r'-?(?:[0-9]*\.)?[0-9]+(?:px|rem|em|%)'
DIRECTIONAL = re.compile(r'(^|,)\s*(?!inset)(-?' + LENGTH + r')\s+(-?' + LENGTH + r')\s')
GLOW_LAYER = re.compile(r'^0(?:px)?\s+0(?:px)?\s+[0-9.]*[1-9][0-9.]*px')  # 一层以 0 0 Npx 开头（零带不带单位）：只有模糊、没有偏移；焦点环 0 0 0 Npx 不在此列


def nonzero(x):
    try:
        return float(x.rstrip('pxrem%')) != 0
    except ValueError:
        return True


def split_layers(body):
    """按括号外的逗号拆层（rgba(…)、color-mix(…) 的括号里有逗号，不能见逗号就拆）。"""
    out, depth, cur = [], 0, ''
    for ch in body:
        depth += (ch == '(') - (ch == ')')
        if ch == ',' and depth == 0:
            out.append(cur)
            cur = ''
        else:
            cur += ch
    out.append(cur)
    return [x.strip() for x in out if x.strip()]


def selector_of(lines, ln):
    """声明所在规则的选择器：从声明那一行往上找最近的一个带 { 的行（最多往上 80 行）。"""
    for k in range(ln - 1, max(0, ln - 80), -1):
        if '{' in lines[k - 1]:
            return lines[k - 1].split('{')[0].strip().replace('\n', ' ')[-40:]
    return ''


def main():
    flat_only, with_directional = [], []
    total = decl_total = glow = 0
    glow_by = {}
    for path, rel in reg.walk('css'):
        with open(path, encoding='utf-8', errors='replace') as fh:
            lines = fh.read().split('\n')
        portal = rel.split('/')[1]
        for ln, val in reg.decls('\n'.join(lines)):
            total += 1
            if re.match(r'box-shadow\s*:', val):
                decl_total += 1
            layers = split_layers(val.partition(':')[2])  # 没有冒号的（transition 里提到的）拆出来只有一段，下面都不认
            if any(GLOW_LAYER.match(x) for x in layers):
                glow += 1
                glow_by[portal] = glow_by.get(portal, 0) + 1
            if not reg.NEW_FLAT.search(val) or not reg.skipped_new(val):
                continue
            body = val.partition(':')[2].strip()
            outer = [x for x in layers if not x.startswith('inset')]
            has_flat_outer = any(FLAT_LAYER.search(',' + x) for x in outer)
            has_directional = any(
                (m := DIRECTIONAL.search(',' + x)) and nonzero(m.group(2)) and nonzero(m.group(3)) for x in outer)
            if not has_flat_outer:
                continue  # 扁平层只在 inset 层里（例如 inset 0 4px 12px）：不是这里要清点的
            item = (rel.split('/')[1],                       # 门户
                    rel.split('/src/', 1)[1] + ':%d' % ln,    # 门户 src 下的路径:行号
                    selector_of(lines, ln), re.sub(r'\s+', ' ', body))
            (with_directional if has_directional else flat_only).append(item)
    print('五门户样式表里取到含 box-shadow 的片段 %d 处：声明 %d 条，另有过渡属性里的提及 %d 处（box-shadow 后面不是冒号）。'
          '声明里「整条带 inset、带 0 0 0 或带焦点环层、外侧投影里又有扁平层」的 %d 条：'
          % (total, decl_total, total - decl_total, len(flat_only) + len(with_directional)))

    def show(title, rows):
        by = {}
        for r in rows:
            by[r[0]] = by.get(r[0], 0) + 1
        print()
        print('== %s：%d 条 ==' % (title, len(rows)))
        print('   按门户：%s' % '、'.join('%s %d' % kv for kv in sorted(by.items())))
        for r in sorted(rows):
            print('   %s:%s  %s' % (r[0], r[1], r[2]))
            print('       %s' % r[3][:140])

    show('一、外侧投影只有扁平层（没有方向性投影）', flat_only)
    show('二、另有方向性投影，扁平层是多出来的一层', with_directional)

    print()
    print('== 三、顺带：带「0 0 Npx」光晕层（只有模糊、没有偏移）的声明：%d 条 ==' % glow)
    print('   按门户：%s' % '、'.join('%s %d' % kv for kv in sorted(glow_by.items())))
    return 0


if __name__ == '__main__':
    sys.exit(main())
