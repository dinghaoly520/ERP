#!/usr/bin/env python3
"""136n：lint 有没有变坏——同一批文件（本分支改过的源码与新增用例）在分支基点和最终提交上各跑一次 eslint（JSON 输出），逐文件比。
做法：先在最终提交上跑；把这几个文件临时换回基点再跑一次；换回来；核对工作区干净。
只在 .worktrees/136n-portals 里动手。跑的时候这个工作区里不能有门户在服务、不能有评审者在读。
用法：python3 /tmp/136n/lint-compare.py
输出：/tmp/136n/logs/lint-compare.json 与屏幕摘要"""
import json, pathlib, subprocess, sys

WT = pathlib.Path('/home/asus/桌面/ERP/.worktrees/136n-portals')
WE = WT / 'water-erp'
BASE = '50c680a39'
PORTALS = ['public-portal', 'web', 'expert-portal', 'bid-portal', 'mobile-portal']
OUT = pathlib.Path('/tmp/136n/logs/lint-compare.json')


def git(*a):
    return subprocess.run(['git', '-C', str(WT), '-c', 'core.quotepath=false', *a], capture_output=True, text=True, check=True).stdout


def clean():
    out = git('status', '--porcelain')
    assert out.strip() == '', f'工作区不干净，停：\n{out}'


def changed(portal):
    names = git('diff', '--name-only', BASE, 'HEAD', '--', f'water-erp/apps/{portal}').split('\n')
    return [n.split(f'apps/{portal}/', 1)[1] for n in names if n.strip() and n.split(f'apps/{portal}/', 1)[1].endswith(('.ts', '.tsx'))]


def exists_at_base(portal, rel):
    return subprocess.run(['git', '-C', str(WT), 'cat-file', '-e', f'{BASE}:water-erp/apps/{portal}/{rel}'], capture_output=True).returncode == 0


def eslint(portal, files):
    p = subprocess.run(['node_modules/.bin/eslint', '-f', 'json', *files], cwd=WE / 'apps' / portal, capture_output=True, text=True)
    if p.returncode not in (0, 1):
        return None, (p.stdout + p.stderr)[-600:]
    data = json.loads(p.stdout)
    res = {}
    for f in data:
        key = pathlib.Path(f['filePath']).relative_to(WE / 'apps' / portal).as_posix()
        msgs = sorted(f"{m['severity']}|{m['ruleId']}|{m['message']}" for m in f['messages'])
        res[key] = {'error': f['errorCount'], 'warning': f['warningCount'], 'msgs': msgs}
    return res, None


result = {}
clean()
try:
    for portal in PORTALS:
        files = changed(portal)
        if not files:
            result[portal] = {'skipped': '本分支没有改这个门户的文件'}
            continue
        bin_ = WE / 'apps' / portal / 'node_modules/.bin/eslint'
        if not bin_.exists():
            result[portal] = {'skipped': '这个门户没有装 eslint（基点和现在都没有），不适用', 'files': files}
            continue
        head, err = eslint(portal, files)
        assert err is None, f'{portal} 最终提交上 eslint 没跑起来：{err}'
        old_files = [f for f in files if exists_at_base(portal, f)]
        new_files = [f for f in files if f not in old_files]
        if old_files:
            git('checkout', BASE, '--', *[f'water-erp/apps/{portal}/{f}' for f in old_files])
            try:
                base, err = eslint(portal, old_files)
                assert err is None, f'{portal} 基点上 eslint 没跑起来：{err}'
            finally:
                git('checkout', 'HEAD', '--', *[f'water-erp/apps/{portal}/{f}' for f in old_files])
        else:
            base = {}
        same, worse, better = [], [], []
        for f in old_files:
            a, b = base.get(f, {'error': 0, 'warning': 0, 'msgs': []}), head.get(f, {'error': 0, 'warning': 0, 'msgs': []})
            sa = sorted(m.split('|', 1)[1] for m in a['msgs'])   # 不带严重级别一起比：规则与原话
            sb = sorted(m.split('|', 1)[1] for m in b['msgs'])
            (same if sa == sb and a['error'] == b['error'] and a['warning'] == b['warning'] else (better if len(sb) < len(sa) else worse)).append(f)
        result[portal] = {
            'files': len(files), 'new_files': new_files,
            'head': {'error': sum(v['error'] for v in head.values()), 'warning': sum(v['warning'] for v in head.values())},
            'base': {'error': sum(v['error'] for v in base.values()), 'warning': sum(v['warning'] for v in base.values())},
            'same': same, 'worse': worse, 'better': better,
            'new_file_problems': {f: {'error': head[f]['error'], 'warning': head[f]['warning']} for f in new_files},
            # eslint 的严重级别：1 是警告、2 是错。这里只列错，且只取原话的第一行（有的原话带一大段代码摘录）
            'errors_detail': {f: [m.split('|', 2)[1] + '：' + m.split('|', 2)[2].split('\n')[0][:160] for m in v['msgs'] if m.startswith('2|')]
                              for f, v in head.items() if v['error']},
        }
        print(f"{portal:14} 文件 {len(files)}（新增 {len(new_files)}）| 最终提交：错 {result[portal]['head']['error']} 警告 {result[portal]['head']['warning']} | 基点（同一批旧文件）：错 {result[portal]['base']['error']} 警告 {result[portal]['base']['warning']} | 一样 {len(same)} 变坏 {len(worse)} 变好 {len(better)} | 新增文件的问题：{result[portal]['new_file_problems']}")
        for f in worse:
            print('   变坏：', f)
finally:
    clean()
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding='utf-8')
print('工作区干净；明细见', OUT)
