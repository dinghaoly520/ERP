#!/usr/bin/env python3
"""术语巡查用的行级扫描器（2026-12-11 全系统表述巡查）。

列出源码里命中正则、且疑似用户可见的行：
  - 跳过注释行与块注释内部（JSX 注释 `{/* … */}` 也跳过），跳过 console./logger. 的日志行；
  - 默认跳过测试文件（*.test.*、*.spec.*、__tests__、test/、tests/），加 --tests 连测试一起列；
  - 只看 .ts/.tsx/.js/.jsx/.mjs，不进 node_modules、.next、dist、coverage。

用法：
  python3 -I scripts/term-sweep.py '<正则>' <目录或文件>... [--tests]
正则按 Python re 语法写，中文按字面写。只读，不写任何文件。
「用户可见」是近似判定：命中的行要逐条回看上下文。
"""
import os
import re
import sys

SKIP_DIRS = {'node_modules', '.next', 'dist', 'coverage', '.git'}
TEST_RE = re.compile(r'(\.test\.|\.spec\.|/__tests__/|(^|/)tests?/)')
LOG_RE = re.compile(r'\b(console\.|logger\.|this\.log\.)')


def is_test(path):
    return bool(TEST_RE.search(path))


def walk(target):
    if os.path.isfile(target):
        yield target
        return
    for root, dirs, files in os.walk(target):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if name.endswith(('.ts', '.tsx', '.js', '.jsx', '.mjs')):
                yield os.path.join(root, name)


def main():
    args = sys.argv[1:]
    with_tests = '--tests' in args
    args = [a for a in args if a != '--tests']
    if len(args) < 2:
        print(__doc__)
        sys.exit(2)
    pattern = re.compile(args[0])
    for target in args[1:]:
        for path in walk(target):
            if not with_tests and is_test(path):
                continue
            try:
                with open(path, encoding='utf-8') as fh:
                    lines = fh.read().split('\n')
            except (OSError, UnicodeDecodeError):
                continue
            in_block = False
            for number, line in enumerate(lines, 1):
                stripped = line.strip()
                if in_block:
                    if '*/' in stripped:
                        in_block = False
                    continue
                if stripped.startswith('//') or stripped.startswith('*') or stripped.startswith(('{/*', '/*')):
                    if stripped.startswith(('{/*', '/*')) and '*/' not in stripped:
                        in_block = True
                    continue
                if not pattern.search(line) or LOG_RE.search(line):
                    continue
                print(f'{path}:{number}: {stripped[:220]}')


if __name__ == '__main__':
    main()
