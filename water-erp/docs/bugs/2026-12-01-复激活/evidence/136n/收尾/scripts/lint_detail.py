#!/usr/bin/env python3
"""136n 收尾：三个页面的 eslint 结果在基点与最终提交上逐条对照（规则 + 原话第一行，不带行号）。
做法同 lint_compare.py：先把最终提交上的跑一遍，把这一个文件临时换回基点再跑一遍，换回来，核对工作区干净。
只在 .worktrees/136n-followup 里动手；跑的时候这个工作区里不能有门户在服务、不能有评审者在读。
用法：python3 /tmp/136nf/lint_detail.py
"""
import json
import pathlib
from collections import Counter
import subprocess

WT = pathlib.Path('/home/asus/桌面/ERP/.worktrees/136n-followup')
WE = WT / 'water-erp'
BASE = subprocess.run(['git', '-C', str(WT), 'merge-base', 'main', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
FILES = [
    ('web', 'src/app/(main)/admin/compliance-rules/page.tsx'),
    ('mobile-portal', 'src/app/(main)/dashboard/page.tsx'),
    ('supplier-portal-next', 'src/app/(main)/my-bids/[projectId]/opening-hall/page.tsx'),
]
OUT = pathlib.Path('/tmp/136nf/logs/final/lint-detail.json')


def git(*a):
    return subprocess.run(['git', '-C', str(WT), '-c', 'core.quotepath=false', *a], capture_output=True, text=True, check=True).stdout


def clean():
    out = git('status', '--porcelain')
    assert out.strip() == '', f'工作区不干净，停：\n{out}'


def eslint(portal, rel):
    p = subprocess.run(['node_modules/.bin/eslint', '-f', 'json', rel], cwd=WE / 'apps' / portal, capture_output=True, text=True)
    assert p.returncode in (0, 1), (p.stdout + p.stderr)[-600:]
    data = json.loads(p.stdout)
    return [{'line': m['line'], 'sev': m['severity'], 'rule': m['ruleId'], 'msg': m['message'].split('\n')[0][:170]} for f in data for m in f['messages']]


result = {'base': BASE, 'files': {}}
clean()
try:
    for portal, rel in FILES:
        head = eslint(portal, rel)
        git('checkout', BASE, '--', f'water-erp/apps/{portal}/{rel}')
        try:
            base = eslint(portal, rel)
        finally:
            git('checkout', 'HEAD', '--', f'water-erp/apps/{portal}/{rel}')
        key = lambda m: (m['sev'], m['rule'], m['msg'])
        hk = sorted(map(key, head)); bk = sorted(map(key, base))
        ch, cb = Counter(hk), Counter(bk)
        only_head = sorted((ch - cb).elements())
        only_base = sorted((cb - ch).elements())
        result['files'][f'{portal}/{rel}'] = {
            'head': head, 'base': base,
            'only_head': only_head, 'only_base': only_base,
            'head_errors': sum(1 for m in head if m['sev'] == 2), 'head_warnings': sum(1 for m in head if m['sev'] == 1),
            'base_errors': sum(1 for m in base if m['sev'] == 2), 'base_warnings': sum(1 for m in base if m['sev'] == 1),
        }
        r = result['files'][f'{portal}/{rel}']
        print(f"== {portal}/{rel}")
        print(f"   最终提交：错 {r['head_errors']} 警告 {r['head_warnings']}；基点：错 {r['base_errors']} 警告 {r['base_warnings']}")
        for x in only_head:
            print('   只在最终提交上多出来的：', x)
        for x in only_base:
            print('   基点上有、现在没了的：', x)
        if not only_head and not only_base:
            print('   逐条一样（规则与原话；行号不计）')
finally:
    clean()
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding='utf-8')
print('工作区干净；明细见', OUT)
