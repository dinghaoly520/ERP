#!/usr/bin/env python3
"""136n：数「重新加载」与单独成词的「重试」在源码里各有多少行（去整行注释与块注释；用例、类型声明不算）。
用法：python3 /tmp/136n/count-old-wordings.py <提交>…   只读对象库，不动工作区。"""
import re, subprocess, sys
PORTALS = ['public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal']
RETRY = re.compile(r'(^|[^一-鿿])重试(?=[^一-鿿]|$)')

def files(rev, portal):
    out = subprocess.run(['git', '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', rev, f'water-erp/apps/{portal}/src'], capture_output=True, text=True, check=True).stdout.split('\n')
    return [p for p in out if p and re.search(r'\.([jt]sx?|mjs)$', p) and not re.search(r'\.d\.ts$|\.test\.[jt]sx?$', p) and '/__tests__/' not in p]

def strip(src):
    src = re.sub(r'^[ \t]*//.*$', '', src, flags=re.M)
    src = re.sub(r'\{/\*[\s\S]*?\*/\}', lambda m: re.sub(r'[^\n]', '', m.group(0)), src)
    src = re.sub(r'(?<![A-Za-z0-9*])/\*[\s\S]*?\*/', lambda m: re.sub(r'[^\n]', '', m.group(0)), src)
    return src

def count(rev):
    res = {}
    for p in PORTALS:
        hit = {'重新加载': [], '重试': []}
        for f in files(rev, p):
            src = subprocess.run(['git', 'show', f'{rev}:{f}'], capture_output=True, text=True, check=True).stdout
            for i, line in enumerate(strip(src).split('\n'), 1):
                if '重新加载' in line: hit['重新加载'].append(f'{f.split("/src/")[1]}:{i}')
                if RETRY.search(line): hit['重试'].append(f'{f.split("/src/")[1]}:{i}')
        res[p] = hit
    return res

for rev in sys.argv[1:]:
    print('==', rev)
    res = count(rev)
    for p in PORTALS:
        print(f'  {p:14} 重新加载 {len(res[p]["重新加载"]):2} 行 | 单独成词的重试 {len(res[p]["重试"]):2} 行')
    if '--show' in sys.argv:
        for p in PORTALS:
            for k in ('重新加载', '重试'):
                for h in res[p][k]: print('     ', p, k, h)
