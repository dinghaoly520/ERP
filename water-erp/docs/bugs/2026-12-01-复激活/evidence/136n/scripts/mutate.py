#!/usr/bin/env python3
"""136n：五份叫法用例的变异自查（第二轮：正文重排——找「重试」的三路、登记的核对各抽成函数并各配用例——以后；
第三轮：评审交回——下限改数「文字是刷新的 <button>」，写在花括号里的字面、前面带一句说明的也数得到）。
往工作区里临时改一处（源码或用例文件），跑那个门户的叫法用例，看红不红、红在哪几条、为什么红，再恢复。
只在 .worktrees/136n-portals 里动手；每个变异体跑完都恢复，并核对工作区是干净的（不干净就停）。
「红的原因不对不算抓住」：整份用例没跑起来（语法错、导入错）的单独标出来给人看。
用法：python3 /tmp/136n/mutate.py [门户…]      结果写 /tmp/136n/logs/mutants-136n.log 与 .tsv
跑的时候这个工作区里不能有门户在服务、不能有评审者在读（文件会临时变样）。"""
import json, pathlib, re, subprocess, sys

WT = pathlib.Path('/home/asus/桌面/ERP/.worktrees/136n-portals')
APPS = WT / 'water-erp/apps'
CFG = json.loads(pathlib.Path('/tmp/136n/wording-config.json').read_text(encoding='utf-8'))
TEST = {
    'public-portal': 'src/lib/refresh-button-wording.test.ts',
    'mobile-portal': 'src/lib/__tests__/refresh-button-wording.test.ts',
    'expert-portal': 'src/lib/__tests__/refresh-button-wording.test.ts',
    'bid-portal': 'src/lib/__tests__/refresh-button-wording.test.ts',
    'web': 'src/lib/refresh-button-wording.test.ts',
}
PORTALS = list(TEST)
LOG = pathlib.Path('/tmp/136n/logs/mutants-136n.log')
TSV = pathlib.Path('/tmp/136n/logs/mutants-136n.tsv')

SHORT = [
    ('去注释：先去掉', '去注释1'),
    ('去注释：通配', '去注释2'),
    ('去注释：写成几行', '去注释3'),
    ('取源码文件', '取文件'),
    ('不再有「重新加载」', '重新加载'),
    ('改过名的按钮', '下限'),
    ('取按钮属性与文字', '取按钮'),
    ('按钮里写在文字位置的字面', '文字位置的字面'),
    ('一个按钮的文字是不是「刷新」', '算不算刷新'),
    ('一份源码读不懂', '带文件名'),
    ('「重试」单独成一个词', '单独成词'),
    ('属性值里带「重试」', '四种写法'),
    ('找「重试」的三路', '三路'),
    ('登记的核对', '登记核对'),
    ('「重试」只剩登记在册', '总'),
    ('① 单独成词', '①'),
    ('② 按钮里的文字', '②'),
    ('③ 按钮的名字', '③'),
    ('登记的每一行都还在', '登记'),
]


def git_clean() -> None:
    out = subprocess.run(['git', '-C', str(WT), 'status', '--porcelain'], capture_output=True, text=True, check=True).stdout
    assert out.strip() == '', f'工作区不干净，停：\n{out}'


def run(app: str) -> dict:
    p = subprocess.run(['node', '--test', TEST[app]], cwd=APPS / app, capture_output=True, text=True, timeout=180)
    out = p.stdout + p.stderr
    names, why = [], ''
    if 'failing tests:' in out:
        tail = out.split('failing tests:', 1)[1]
        for m in re.finditer(r'^\s*✖ (.+?) \([\d.]+ms\)', tail, flags=re.M):
            names.append(m.group(1))
        m = re.search(r'^\s+(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error)[^\n]*(?:\n(?!\s*✖)[^\n]*){0,7}', tail, flags=re.M)
        why = re.sub(r'\s+', ' ', m.group(0)).strip()[:260] if m else re.sub(r'\s+', ' ', tail.strip())[:260]
        # 只看第一条红用例会漏掉后面几条里的 TypeError 等程序报错；扫一遍全段，发现就明说
        crashes = [c.strip() for c in re.findall(r'^\s+(?:TypeError|ReferenceError|SyntaxError|RangeError)[^\n]*', tail, flags=re.M)]
        if crashes and not why.startswith(('TypeError', 'ReferenceError', 'SyntaxError', 'RangeError')):
            why = (why + ' | 另有非断言报错：' + '; '.join(dict.fromkeys(crashes)))[:360]
    m = re.search(r'^ℹ pass (\d+)', out, flags=re.M)
    passed = int(m.group(1)) if m else -1
    m = re.search(r'^ℹ fail (\d+)', out, flags=re.M)
    failed = int(m.group(1)) if m else -1
    broken = bool(re.search(r'SyntaxError|does not provide an export|Test failed to run|ERR_UNKNOWN_FILE|ERR_INVALID_|is not defined', out))
    return {'rc': p.returncode, 'names': names, 'passed': passed, 'failed': failed, 'broken': broken, 'why': why, 'out': out}


def short(names: list) -> str:
    out = []
    for name in names:
        tag = next((t for k, t in SHORT if name.startswith(k)), name[:16])
        if tag not in out:
            out.append(tag)
    return '+'.join(out) if out else '(全绿)'


class Edits:
    """一组改动：每个是（相对门户目录的路径, 旧串, 新串, 期望处数）。全部先校验再落盘，恢复时写回原内容。
    新串非空、旧串为空、期望处数 0、文件不在 = 新建一个文件（恢复时删掉）。"""

    def __init__(self, app: str, edits: list):
        self.app, self.edits, self.saved, self.cur, self.created = app, edits, {}, {}, []

    def apply(self) -> None:
        for rel, old, new, want in self.edits:
            path = APPS / self.app / rel
            if path not in self.saved and path not in self.created:
                if path.exists():
                    self.saved[path] = path.read_bytes()
                    self.cur[path] = self.saved[path].decode('utf-8')
                else:
                    assert old == '' and new != '' and want == 0, f'{path} 不在，只有新建才不读旧内容'
                    self.created.append(path)
                    self.cur[path] = new
                    continue
            got = self.cur[path].count(old)
            assert got == want, f'{path.name}：「{old[:60]}」出现 {got} 次，应为 {want} 次'
            self.cur[path] = self.cur[path].replace(old, new)
        for path, text in self.cur.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding='utf-8')

    def restore(self) -> None:
        for path, data in self.saved.items():
            path.write_bytes(data)
        for path in self.created:
            if path.exists():
                path.unlink()
            parent = path.parent
            # 新建的目录一层层收掉，只收空的、只收到 src 下面为止
            while parent != APPS / self.app / 'src' and parent.exists() and not any(parent.iterdir()):
                parent.rmdir()
                parent = parent.parent


def lines(app: str, rel: str) -> list:
    return (APPS / app / rel).read_text(encoding='utf-8').split('\n')


def first_line(app: str, rel: str, pred) -> int:
    for i, line in enumerate(lines(app, rel), start=1):
        if pred(line):
            return i
    raise AssertionError(f'{app} {rel}：找不到这样的行')


def row_in_test(app: str, needle: str) -> str:
    """用例文件里含 needle 的那一行（登记表、下限表的一行）"""
    return lines(app, TEST[app])[first_line(app, TEST[app], lambda l: needle in l and l.lstrip().startswith('[')) - 1]


def reg_row(app: str, file0: str, text: str) -> str:
    """用例文件里登记表的那一行：文件、那一行的字都对得上（两个文件里有一模一样的行时，只按字找会找错行）"""
    f_json, t_json = json.dumps(file0, ensure_ascii=False), json.dumps(text, ensure_ascii=False)
    for l in lines(app, TEST[app]):
        if l.lstrip().startswith('[') and f_json in l and t_json in l:
            return l
    raise AssertionError(f'{app}：登记表里找不到 {file0} | {text[:40]}')


def standalone(text: str) -> bool:
    return re.search(r'(^|[^一-鿿])重试(?=[^一-鿿]|$)', text) is not None


def first_ts(app: str) -> str:
    """门户里 src 下随便哪个 .ts 源码文件（不是用例、不是类型声明）"""
    for path in sorted((APPS / app / 'src').rglob('*.ts')):
        rel = str(path.relative_to(APPS / app))
        if '/node_modules/' in rel or rel.endswith('.d.ts') or '.test.' in rel or '/__tests__/' in rel:
            continue
        return rel
    raise AssertionError(f'{app}：找不到 .ts 文件')


def build(app: str) -> list:
    """每个变异体：（编号, 说明, 改动列表, 期望）。期望：'红' = 应当被杀死；'绿' = 对照组，设计上就不红"""
    cfg = CFG[app]
    out: list = []
    T = TEST[app]
    renamed, registered = cfg['renamed'], cfg['registered']
    # ── 源码：把一个改过名的按钮改回去、换写法 ──
    rf = 'src/' + renamed[0][0]   # 配置里的路径相对 src
    # 锚：这个文件里第一个「>刷新<」（可能跨两行写）。取它所在的行（跨两行就是这两行）当旧串；旧串在文件里要恰好出现一次，不唯一就再带上前一行
    text = (APPS / app / rf).read_text(encoding='utf-8')
    ls = text.split('\n')
    anchor = None
    for width in (1, 2, 3):
        for i in range(len(ls) - width + 1):
            chunk = '\n'.join(ls[i:i + width])
            mm = re.search(r'>\s*刷新\s*<', chunk)
            if mm and (width == 1 or '\n' in mm.group(0)) and text.count(chunk) == 1:
                anchor = (i + 1, chunk, mm)
                break
        if anchor:
            break
    assert anchor, f'{app} {rf}：找不到「>刷新<」'
    i, line, mm = anchor
    def swap(label: str, literal: str = None) -> str:
        inner = mm.group(0).replace('刷新', label, 1) if literal is None else literal
        return line[:mm.start()] + inner + line[mm.end():]
    out.append(('M01', f'{rf}:{i} 的「刷新」改回「重试」', [(rf, line, swap('重试'), 1)], '红'))
    out.append(('M02', f'{rf}:{i} 的「刷新」改回「重新加载」', [(rf, line, swap('重新加载'), 1)], '红'))
    out.append(('M03', f'{rf}:{i} 的「刷新」改成连着写的「点击重试」', [(rf, line, swap('点击重试'), 1)], '红'))
    out.append(('M04', f'{rf} 末尾新加一个按钮：文字「刷新」、悬浮提示里连着写「重试」', [(rf, line, line + '\nexport const __m04 = <button title="重试一次">刷新</button>;', 1)], '红'))
    out.append(('M05', f'{rf}:{i} 的文字写成花括号里的字面', [(rf, line, swap(None, ">{loading ? '重试' : '刷新中'}<"), 1)], '红'))
    # ── 评审交回（第二轮）：文字写在花括号里的字面、或者带一句前缀的改过名按钮——下限原来数不到这三种写法 ──
    def in_file(code: str, rel0: str, old: str, new: str, expect: str, what: str):
        f = 'src/' + rel0
        src = (APPS / app / f).read_text(encoding='utf-8')
        assert src.count(old) == 1, (app, rel0, old, src.count(old))
        out.append((code, f'{rel0}：{what}', [(f, old, new, 1)], expect))
    if app == 'expert-portal':
        for code, rel0 in (('M36', 'components/app-shell.tsx'), ('M37', 'app/(tablet)/layout.tsx')):
            in_file(code + 'a', rel0, "{authRetrying ? '刷新中…' : '刷新'}", "{authRetrying ? '刷新中…' : '重新整理'}", '红', '静止时的文字换成第三种叫法「重新整理」')
            in_file(code + 'b', rel0, "{authRetrying ? '刷新中…' : '刷新'}", "{authRetrying ? '重连中…' : '刷新'}", '红', '读着的时候显示的字换成「重连中…」')
            in_file(code + 'c', rel0, "{authRetrying ? '刷新中…' : '刷新'}", "{authRetrying ? '重试中…' : '重试'}", '红', '改回「重试」（三路本来就抓得到）')
    if app == 'bid-portal':
        in_file('M39a', 'components/workspace/evaluation-view.tsx', '加载失败 · 刷新', '加载失败 · 重连', '红', '带一句前缀的文字换成第三种叫法「重连」')
        in_file('M39b', 'components/workspace/evaluation-view.tsx', '加载失败 · 刷新', '加载失败 · 重试', '红', '改回「重试」（三路本来就抓得到）')
    # ── 评审交回（第二轮）：解析器的探针——属性里的引号带 >、属性里的反引号模板字面 ──
    in_file('M40', renamed[0][0], line, line + '\nexport const __m40 = <button title="a>b" onClick={x}>刷新</button>;', '绿', '新加一个按钮：属性里的引号带 >（读得懂，文字是「刷新」，不报）')
    tpl = ('export const __m%s = (\n  <button\n    className={`a ${x > 1 ? \'b\' : \'c\'}`}\n    title={`说明 ${n}`}\n    onClick={() => x()}\n  >\n    %s\n  </button>\n);' % ('41', '刷新'))
    in_file('M41', renamed[0][0], line, line + '\n' + tpl, '绿', '新加一个按钮：属性里有反引号模板字面、跨好几行（读得懂，文字是「刷新」，不报）')
    tpl = tpl.replace('__m41', '__m42').replace('    刷新\n', '    重试\n')
    in_file('M42', renamed[0][0], line, line + '\n' + tpl, '红', '新加一个按钮：属性里有反引号模板字面、跨好几行，文字「重试」（读得懂才报得出）')
    # ── 源码：新加一处 ──
    def after(text: str, expect: str, code: str, what: str):
        out.append((code, f'{rf} 末尾{what}', [(rf, line, line + '\n' + text, 1)], expect))
    after('export const __mutant13 = <button onClick={() => reload()}>点击重试</button>;', '红', 'M13', '新加一个连着写的「点击重试」按钮')
    after("export const __label14 = '重试';", '红', 'M14', '新加一个单独成词的字符串（经变量当按钮名）')
    after('export const __m15 = <span aria-label="重试" />;', '红', 'M15', '新加一个非按钮元素上的 aria-label')
    after('export const __m16 = <span title="请重试" />;', '绿', 'M16', '新加一个非按钮元素上的 title（设计上不查）')
    after('// 重新加载', '绿', 'M17', '新加一行整行注释写着「重新加载」（设计上不算）')
    after('export const __c18 = 1; // 重新加载', '红', 'M18', '新加一行代码，行尾注释写着「重新加载」')
    after('export const __m22 = <button title="请重试" />;', '红', 'M22', '新加一个自闭合的按钮，悬浮提示里连着写「请重试」')
    after('export const __m23 = (\n  <button onClick={reload}>\n    重试一下\n  </button>\n);', '红', 'M23', '新加一个多行的按钮，文字单独一行、连着写「重试一下」')
    after("export const __m24 = <button onClick={reload}>{x ? '点击重试' : '刷新'}</button>;", '红', 'M24', '新加一个按钮，文字是花括号里连着写的字面')
    after('export const __m25 = (\n  <span\n    aria-label="请重试"\n  />\n);', '红', 'M25', '新加一个多行的非按钮元素，aria-label 里连着写「请重试」')
    after('// 说明：点这里会重试', '绿', 'M26', '新加一行整行注释写着「重试」（设计上不算）')
    after("export const __m27 = '请稍后重试';", '绿', 'M27', '新加一句连着写的提示句「请稍后重试」（设计上不算）')
    after("export const __m28 = '重试中…';", '绿', 'M28', '新加一个后面连着汉字的「重试中…」（设计上不算单独成词）')
    # ── 源码：别的文件、别的目录 ──
    out.append(('M19', '新目录 src/__mutant_deep/a/b/c.tsx 里写着一个「重新加载」', [('src/__mutant_deep/a/b/c.tsx', '', "export const x = '重新加载';\n", 0)], '红'))
    ts = first_ts(app)
    whole = (APPS / app / ts).read_text(encoding='utf-8')
    out.append(('M20', f'.ts 文件 {ts} 末尾新加一个「重新加载」', [(ts, whole, whole.rstrip('\n') + "\nexport const __m20 = '重新加载';\n", 1)], '红'))
    out.append(('M21', '用例目录里的文件不扫：src/__tests__/x.tsx 写着一个「重新加载」（设计上不算）', [('src/__tests__/x.tsx', '', "export const y = '重新加载';\n", 0)], '绿'))
    # ── 登记表：每一行登记都动一动 ──
    for k, (file0, text, count, why) in enumerate(registered):
        file = 'src/' + file0
        src_lines = lines(app, file)
        at = [j for j, l in enumerate(src_lines, start=1) if l.strip() == text]
        assert len(at) == count, (app, file, text, len(at), count)
        j = at[0]
        row = reg_row(app, file0, text)
        out.append((f'M30.{k}', f'登记表去掉这一行：{file} | {text[:40]}', [(T, row + '\n', '', 1)], '红'))
        bumped = re.sub(r', (\d+), "', lambda m: f', {int(m.group(1)) + 1}, "', row, count=1)
        assert bumped != row, row
        out.append((f'M31.{k}', f'登记表的处数加一：{file} | {text[:40]}', [(T, row, bumped, 1)], '红'))
        lowered = re.sub(r', (\d+), "', lambda m: f', {int(m.group(1)) - 1}, "', row, count=1)
        out.append((f'M32.{k}', f'登记表的处数减一：{file} | {text[:40]}', [(T, row, lowered, 1)], '红'))
        out.append((f'M33.{k}', f'登记表的文件改成一个不在的：{file} | {text[:40]}', [(T, row, row.replace(json.dumps(file0, ensure_ascii=False), '"zz/none.tsx"', 1), 1)], '红'))
        rewhy = row.replace(why[:6], '改过了', 1) if len(why) >= 6 else ''
        if rewhy and rewhy != row:
            out.append((f'M34.{k}', f'登记表的「为什么」改了（设计上不核对）：{file} | {text[:40]}', [(T, row, rewhy, 1)], '绿'))
        # 这一行里的「重试」改成「刷新」：登记的那一行对不上了
        out.append((f'M06.{k}', f'登记的这一行把「重试」改成「刷新」：{file}:{j}', [(file, src_lines[j - 1], src_lines[j - 1].replace('重试', '刷新', 1), 1)], '红'))
        if count == 1:
            out.append((f'M07.{k}', f'登记的这一行原样再写一行（处数变 2）：{file}:{j}', [(file, src_lines[j - 1] + '\n', src_lines[j - 1] + '\n' + src_lines[j - 1] + '\n', 1)], '红'))
        if not standalone(text):
            # 连着写的、只在按钮里才查的那一行：把包着它的 button 换成 span——这一行就用不上了
            up = max(idx for idx in range(1, j) if '<button' in src_lines[idx - 1])
            down = min(idx for idx in range(j, len(src_lines) + 1) if '</button>' in src_lines[idx - 1])
            block = '\n'.join(src_lines[up - 1:down])
            head, _, tail = block.replace('<button', '<span', 1).rpartition('</button>')
            out.append((f'M08.{k}', f'包着这一行的按钮换成 span（这一行用不上了）：{file}:{up}-{down}',
                        [(file, block, head + '</span>' + tail, 1)], '红'))
        # 这一行上面插一行整行注释：登记按行不按行号，照旧对得上（设计上绿）
        out.append((f'M35.{k}', f'登记的这一行上面插一行整行注释（登记按行不按行号，设计上绿）：{file}:{j}', [(file, src_lines[j - 1] + '\n', '// 说明\n' + src_lines[j - 1] + '\n', 1)], '绿'))
    # ── 下限表：每一个下限都加一、减一 ──
    for k, (file, at_least) in enumerate(renamed):
        row = row_in_test(app, f'["{file}", {at_least}]')
        out.append((f'M11.{k}', f'下限加一：{file}', [(T, row, row.replace(f'["{file}", {at_least}]', f'["{file}", {at_least + 1}]'), 1)], '红'))
        out.append((f'M12.{k}', f'下限减一（只数下限，设计上绿）：{file}', [(T, row, row.replace(f'["{file}", {at_least}]', f'["{file}", {at_least - 1}]'), 1)], '绿'))
    # ── 用例文件本身：把各个函数的判断改坏 ──
    NL = '\n'
    helper = [
        # 去注释
        ('H01a', '去注释：不去整行的双斜杠注释', [(T, r"  .replace(/^[ \t]*\/\/.*$/gm, '')" + NL, '')]),
        ('H01b', '去注释：去掉「前面是字母数字星号就不算开头」那个条件', [(T, r"(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\/", r"\/\*[\s\S]*?\*\/")]),
        ('H01c', '去注释：不去 JSX 注释', [(T, r"  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))" + NL, '')]),
        ('H01d', '去注释：JSX 注释连换行一起去（行数会变）', [(T, r"  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))", r"  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')")]),
        ('H01e', '去注释：块注释连换行一起去（行数会变）', [(T, r"  .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));", r"  .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, '');")]),
        ('H01f', '去注释：整行的双斜杠注释必须顶格写才算', [(T, r"/^[ \t]*\/\/.*$/gm", r"/^\/\/.*$/gm")]),
        ('H01g', '去注释：整行注释前面的空白连换行一起吞（行数会变；第九批评审交回的那个变异体）', [(T, r"/^[ \t]*\/\/.*$/gm", r"/^\s*\/\/.*$/gm")]),
        # 进不进扫描
        ('H02a', '取源码文件：__tests__ 目录也进去', [(T, r"const isSourceDir = (name: string) => name !== '__tests__' && name !== 'node_modules';", r"const isSourceDir = (name: string) => name !== 'node_modules';")]),
        ('H02b', '取源码文件：node_modules 目录也进去', [(T, r"const isSourceDir = (name: string) => name !== '__tests__' && name !== 'node_modules';", r"const isSourceDir = (name: string) => name !== '__tests__';")]),
        ('H02c', '取源码文件：类型声明（.d.ts）也算源码', [(T, r" && !/\.d\.ts$/.test(name)", '')]),
        ('H02d', '取源码文件：用例文件（.test.ts）也算源码', [(T, r" && !/\.test\.[jt]sx?$/.test(name)", '')]),
        ('H02e', '取源码文件：.ts、.js 不扫', [(T, r"/\.([jt]sx?|mjs)$/.test(name)", r"/\.(tsx)$/.test(name)")]),
        ('H02f', '取源码文件：.mjs 不扫', [(T, r"/\.([jt]sx?|mjs)$/.test(name)", r"/\.([jt]sx?)$/.test(name)")]),
        ('H03a', '取源码文件：子目录不进去', [(T, r"      sourceFiles(full, out, root);", r"      void 0;")]),
        ('H03b', '取源码文件：路径不取相对的', [(T, r"out[full.slice(root.length + 1)]", r"out[full]")]),
        ('H03c', '取源码文件：内容不去注释', [(T, r"stripComments(readFileSync(full, 'utf8'))", r"readFileSync(full, 'utf8')")]),
        # 取按钮
        ('H04a', '取按钮：不认自闭合', [(T, r"    const selfClosing = /\/\s*$/.test(rawAttrs);", r"    const selfClosing = false;")]),
        ('H04b', '取按钮：闭合行记成开始行', [(T, r"    part.endLine = src.slice(0, close + closing[0].length).split('\n').length;", r"    part.endLine = line;")]),
        ('H04c', '取按钮：不记字面', [(T, r"    part.quoted = [...body.matchAll(literals)].map(([literal]) => literal.slice(1, -1));", r"    part.quoted = [];")]),
        ('H04d', '取按钮：属性里的 > 当成标签结尾（不认花括号）', [(T, r"      else if (ch === '{') depth++;", r"      else if (ch === '{' && false) depth++;")]),
        ('H04e', '取按钮：属性里的引号里有 > 也当成标签结尾', [(T, r"""      if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;""", r"      if (quote) { if (ch === quote) quote = null; } else if (false) quote = ch;")]),
        ('H04f', '取按钮：读不懂的属性段悄悄跳过', [(T, r"      throw new Error(`读不懂第 ${line} 行开始的", r"      if (true) continue; throw new Error(`读不懂第 ${line} 行开始的")]),
        ('H04g', '取按钮：不去里面嵌的标签', [(T, r").replace(/<[^>]*>/g, ' ').replace(", r").replace(/<!---->/g, ' ').replace(")]),
        ('H04h', '取按钮：文字里花括号里的写法不当成写法剥掉', [(T, r".replace(/<[^>]*>/g, ' ').replace(/\{[\s\S]*?\}/g, ' ');", r".replace(/<[^>]*>/g, ' ');")]),
        ('H04i', '取按钮：双引号的字面不认', [(T, r"""const literals = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/g;""", r"""const literals = /'[^'\n]*'|`[^`]*`/g;""")]),
        ('H04j', '取按钮：字面先不换掉就去剥花括号（字符串里的花括号也算）', [(T, r"    part.text = body.replace(literals, ' ').replace(/<[^>]*>/g, ' ').replace(/\{[\s\S]*?\}/g, ' ');", r"    part.text = body.replace(/<[^>]*>/g, ' ').replace(/\{[\s\S]*?\}/g, ' ');")]),
        ('H04k', '取按钮：配完一个按钮从开始标签往后接着找（按钮文字里写着「<button」就重复取）', [(T, r"    open.lastIndex = close + closing[0].length;", r"    open.lastIndex = i + 1;")]),
        ('H04l', '取按钮：找不到闭合标签的那个不跳过，当成有按钮记下来', [(T, r"    if (!closing) { open.lastIndex = i + 1; continue; }", r"    if (!closing) { out.push(part); open.lastIndex = i + 1; continue; }")]),
        ('H04m', '取按钮：标签名后面不要求断开（<buttonX> 也当成按钮）', [(T, r"  const open = /<(button)\b/g;", r"  const open = /<(button)/g;")]),
        # 带文件名
        ('H05', '一份源码读不懂的属性段：悄悄跳过', [(T, r"    throw new Error(`${file}：${(e as Error).message}`);", r"    return { file, lines: [], parts: [] };")]),
        ('H05b', '一份源码读不懂的属性段：报错不带文件名', [(T, r"    throw new Error(`${file}：${(e as Error).message}`);", r"    throw new Error(`${(e as Error).message}`);")]),
        # 单独成词
        ('H06a', '单独成词：后面是汉字也算', [(T, r"/(^|[^一-鿿])重试(?=[^一-鿿]|$)/.test(text)", r"/(^|[^一-鿿])重试/.test(text)")]),
        ('H06b', '单独成词：前面是汉字也算', [(T, r"/(^|[^一-鿿])重试(?=[^一-鿿]|$)/.test(text)", r"/重试(?=[^一-鿿]|$)/.test(text)")]),
        ('H06c', '行号从 0 数', [(T, r"lines.flatMap((line, i) => (pred(line) ? [i + 1] : []))", r"lines.flatMap((line, i) => (pred(line) ? [i] : []))")]),
        # 按钮里的文字
        ('H07a', '②：按钮里的字面不算', [(T, r"const labelsSayingRetry = (part: Part) => [part.text.replace(/\s+/g, ' ').trim(), ...part.quoted].filter(", r"const labelsSayingRetry = (part: Part) => [part.text.replace(/\s+/g, ' ').trim()].filter(")]),
        ('H07b', '②：按钮里的文字节点不算', [(T, r"const labelsSayingRetry = (part: Part) => [part.text.replace(/\s+/g, ' ').trim(), ...part.quoted].filter(", r"const labelsSayingRetry = (part: Part) => [...part.quoted].filter(")]),
        ('H07c', '②：按钮里连着别的字写的不算', [(T, r"(label) => label.includes('重试')", r"(label) => label === '重试'")]),
        # 名字与悬浮提示
        ('H08a', '按钮的名字：aria-label 不认', [(T, r"const buttonNameSaysRetry = /\b(?:aria-label|title)\s*=", r"const buttonNameSaysRetry = /\b(?:title)\s*=")]),
        ('H08b', '按钮的名字：title 不认', [(T, r"const buttonNameSaysRetry = /\b(?:aria-label|title)\s*=", r"const buttonNameSaysRetry = /\b(?:aria-label)\s*=")]),
        ('H08c', '按钮的名字：反引号写法不认', [(T, r"""`[^`]*重试|\{[^\n]*重试)/;
const ariaLabelSaysRetry""", r"""\{[^\n]*重试)/;
const ariaLabelSaysRetry""")]),
        ('H08d', '③：别的元素上的 aria-label 不查', [(T, r"...linesWith(item.lines, (line) => ariaLabelSaysRetry.test(line)).filter(", r"...linesWith(item.lines, (line) => false && ariaLabelSaysRetry.test(line)).filter(")]),
        ('H08e', '③：aria-label 花括号里的写法不认', [(T, r"""const ariaLabelSaysRetry = /\baria-label\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;""", r"""const ariaLabelSaysRetry = /\baria-label\s*=\s*(?:"[^"]*重试|'[^']*重试|`[^`]*重试)/;""")]),
        ('H08f', '按钮的名字：单引号写法不认', [(T, r"""(?:"[^"]*重试|'[^']*重试|`[^`]*重试|\{[^\n]*重试)/;
const ariaLabelSaysRetry""", r"""(?:"[^"]*重试|`[^`]*重试|\{[^\n]*重试)/;
const ariaLabelSaysRetry""")]),
        # 登记认不认
        ('H09a', '登记：查的时候只认那一行的字、不认文件', [(T, r"registry.has(`${file}\u0000${text}`)", r"registry.has(text)")]),
        ('H09b', '登记：建表时只存那一行的字、不存文件', [(T, r"const registry = new Set(registeredLines.map(([file, line]) => `${file}\u0000${line}`));", r"const registry = new Set(registeredLines.map(([file, line]) => line));")]),
        ('H10', '登记的按钮：只看开始标签那一行，不看占的那几行', [(T, r"    item.lines.slice(part.line - 1, part.endLine).some(", r"    item.lines.slice(part.line - 1, part.line).some(")]),
        ('H16', '①：登记的那一行去掉首尾空白再对（带缩进的行对不上）', [(T, r".filter((line) => !isRegistered(item.file, trimmed(item, line)))" + NL + r"      .map((line) => `${item.file}:${line}：${trimmed(item, line)}`)),", r".filter((line) => !isRegistered(item.file, item.lines[line - 1]))" + NL + r"      .map((line) => `${item.file}:${line}：${trimmed(item, line)}`)),")]),
        ('H16b', '登记的按钮：占的那几行去掉首尾空白再对（带缩进的行对不上）', [(T, r".some((text) => isRegistered(item.file, text.trim()));", r".some((text) => isRegistered(item.file, text));")]),
        ('H11', '①：登记过的不免', [(T, r"""    standalone: files.flatMap((item) => linesWith(item.lines, isStandaloneRetry)
      .filter((line) => !isRegistered(item.file, trimmed(item, line)))""", r"""    standalone: files.flatMap((item) => linesWith(item.lines, isStandaloneRetry)
      .filter(() => true)""")]),
        ('H12', '②：登记过的按钮不免', [(T, r".filter((part) => labelsSayingRetry(part).length > 0 && !isRegisteredButton(item, part))", r".filter((part) => labelsSayingRetry(part).length > 0)")]),
        ('H13', '③：登记过的按钮的名字、悬浮提示不免', [(T, r"...item.parts.filter((part) => buttonNameSaysRetry.test(part.attrs) && !isRegisteredButton(item, part)).map(", r"...item.parts.filter((part) => buttonNameSaysRetry.test(part.attrs)).map(")]),
        ('H14', '③：登记过的 aria-label 那一行不免', [(T, r"...linesWith(item.lines, (line) => ariaLabelSaysRetry.test(line)).filter((line) => !isRegistered(item.file, trimmed(item, line))).map(", r"...linesWith(item.lines, (line) => ariaLabelSaysRetry.test(line)).map(")]),
        # 登记的核对
        ('H18a', '登记的核对：文件不在了不报', [(T, r"    if (!entry) { problems.push(`${file}：登记在册的文件不在了，把登记去掉`); continue; }", r"    if (!entry) continue;")]),
        ('H18b', '登记的核对：不核对处数', [(T, r"    if (at.length !== count) {", r"    if (at.length !== count && false) {")]),
        ('H18c', '登记的核对：用不上了不报', [(T, r"    if (!needed) problems.push(", r"    if (!needed && false) problems.push(")]),
        ('H18d', '登记的核对：「还用得上」不看单独成词的', [(T, r"      return isStandaloneRetry(text) || ariaLabelSaysRetry.test(text)", r"      return ariaLabelSaysRetry.test(text)")]),
        ('H18e', '登记的核对：「还用得上」不看 aria-label', [(T, r"      return isStandaloneRetry(text) || ariaLabelSaysRetry.test(text)", r"      return isStandaloneRetry(text)")]),
        ('H18f', '登记的核对：「还用得上」不看按钮的悬浮提示', [(T, r"(labelsSayingRetry(part).length > 0 || buttonNameSaysRetry.test(part.attrs))", r"(labelsSayingRetry(part).length > 0)")]),
        ('H18g', '登记的核对：「还用得上」只看按钮开始标签那一行', [(T, r"part.line <= n && n <= part.endLine && (labelsSayingRetry", r"part.line === n && (labelsSayingRetry")]),
        ('H18h', '登记的核对：对那一行时不先去掉首尾空白', [(T, r"const at = linesWith(entry.lines, (text) => text.trim() === line);", r"const at = linesWith(entry.lines, (text) => text === line);")]),
        ('H18i', '登记的核对：处数只看「至少有这么多」', [(T, r"    if (at.length !== count) {", r"    if (at.length < count) {")]),
        # 真实源码那两条的断言（关掉断言=删掉用例，设计上杀不死；列出来是为了让人看见）
        # 第二轮评审交回：下限改数「文字是刷新的 <button>」以后新加的两段判断
        ('H19a', '算不算刷新：文字只认正好是「刷新」（前面带一句说明的不算）', [(T, r"  if (text.endsWith('刷新')) return true;", r"  if (text === '刷新') return true;")]),
        ('H19b', '算不算刷新：文字是「刷新」的不算（只认花括号里的字面）', [(T, r"  if (text.endsWith('刷新')) return true;", r"  if (false) return true;")]),
        ('H19c', '算不算刷新：花括号里的字面不要求有一个就是「刷新」', [(T, r"  return labels.includes('刷新') && labels.every((label) => label.startsWith('刷新'));", r"  return labels.every((label) => label.startsWith('刷新'));")]),
        ('H19d', '算不算刷新：花括号里有一个字面以「刷新」开头就算', [(T, r"labels.every((label) => label.startsWith('刷新'))", r"labels.some((label) => label.startsWith('刷新'))")]),
        ('H19e', '算不算刷新：花括号里的字面只认正好是「刷新」（「刷新中…」不算）', [(T, r"labels.every((label) => label.startsWith('刷新'))", r"labels.every((label) => label === '刷新')")]),
        ('H19f', '算不算刷新：文字里的空白不去掉', [(T, r"  const text = part.text.replace(/\s+/g, '');", r"  const text = part.text;")]),
        ('H19g', '算不算刷新：花括号里写的字面不算', [(T, r"  return labels.includes('刷新') && labels.every((label) => label.startsWith('刷新'));", r"  return false;")]),
        ('H20a', '文字位置的字面：不跳过嵌在里面的标签（图标属性里的字面也算成按钮文字）', [(T, r"    if (ch === '<' && /[A-Za-z/!]/.test(body[i + 1] ?? '')) {", r"    if (false) {")]),
        ('H20b', '文字位置的字面：跳标签时不认花括号（属性里箭头函数的 > 当成标签的结尾）', [(T, r"""        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'" || c === '`') quote = c;
        else if (c === '{') depth++;""", r"""        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'" || c === '`') quote = c;""")]),
        ('H20c', '文字位置的字面：跳标签时不认引号（属性里引号中的 > 当成标签的结尾）', [(T, '''        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'" || c === '`') quote = c;''', '''        if (false) { /* 不认引号 */ }''')]),
        ('H20d', '文字位置的字面：单引号、双引号的字面可以跨行（文字里没闭合的引号被当成字面）', [(T, r"""  const literal = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/y;""", r"""  const literal = /'[^']*'|"[^"]*"|`[^`]*`/y;""")]),
        ('H20e', '文字位置的字面：反引号字面不认', [(T, r"""  const literal = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/y;""", r"""  const literal = /'[^'\n]*'|"[^"\n]*"/y;""")]),
        ('H20f', '文字位置的字面：字面带着引号记', [(T, r"        out.push(m[0].slice(1, -1));", r"        out.push(m[0]);")]),
        ('H20g', '文字位置的字面：字面不从当前位置找（去掉粘性标记）', [(T, r"""  const literal = /'[^'\n]*'|"[^"\n]*"|`[^`]*`/y;""", r"""  const literal = /'[^'\n]*'|"[^"\n]*'|`[^`]*`/;""")]),
        ('H20h', '文字位置的字面：什么都在意，< 后面不是字母也当成标签', [(T, r"    if (ch === '<' && /[A-Za-z/!]/.test(body[i + 1] ?? '')) {", r"    if (ch === '<') {")]),
        ('H20i', '文字位置的字面：跳到了标签的结尾却不停在结尾上（接着把属性里的字面也记下）', [(T, '''      i = j;
    } else if (ch === "'" || ch === '"' || ch === '`') {''', '''      i = i;
    } else if (ch === "'" || ch === '"' || ch === '`') {''')]),
        ('H17', '下限：不数了（恒过；关断言，设计上杀不死）', [(T, r"    const found = scanSource(file, files[file] ?? '').parts.filter(saysRefresh).length;", r"    const found = Math.max(atLeast, scanSource(file, files[file] ?? '').parts.filter(saysRefresh).length);")]),
        ('H18', '「重新加载」：不查了（关断言，设计上杀不死）', [(T, r"      .map((line, i) => (line.includes('重新加载') ?", r"      .map((line, i) => (false && line.includes('重新加载') ?")]),
    ]
    for code, what, edits in helper:
        out.append((code, what, [(rel, old, new, 1) for rel, old, new in edits], '红'))
    # 设计上杀不死的两条标成「绿」
    out = [(c, w, e, '绿' if c in ('H17', 'H18') else x) for c, w, e, x in out]
    return out


def main() -> None:
    portals = sys.argv[1:] or PORTALS
    only = None
    if portals and portals[0].startswith('--only='):
        only = set(portals[0][len('--only='):].split(','))
        portals = portals[1:] or PORTALS
    git_clean()
    rows = []
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open('w', encoding='utf-8') as log:
        for app in portals:
            base = run(app)
            assert base['rc'] == 0, f'{app} 变异之前就不是绿的：{base["names"]}'
            mutants = build(app)
            if only:
                mutants = [m for m in mutants if m[0] in only or m[0].split('.')[0] in only]
            print(f'== {app}：{len(mutants)} 个变异体（基线 {base["passed"]} 条过）', flush=True)
            for code, what, edits, expect in mutants:
                e = Edits(app, edits)
                try:
                    e.apply()
                    r = run(app)
                    red = r['rc'] != 0
                    if red and r['broken']:
                        verdict = '杀死?整份没跑起来'
                    else:
                        verdict = '杀死' if red else '存活'
                    tags = short(r['names'])
                except AssertionError as err:
                    tags, verdict, why2 = '', '没做成', ''
                    what += f'（{err}）'
                finally:
                    e.restore()
                git_clean()
                mark = '' if (verdict == '杀死') == (expect == '红') else f'  ← 期望{expect}'
                rows.append((app, code, verdict, tags, expect, what))   # 与日志行、与表头同序（缺了期望那一列，表就串位）
                log.write(f'{app}\t{code}\t{verdict}\t{tags}\t{expect}\t{what}\n')
                log.write(f'    红的原因：{r["why"] if verdict.startswith("杀死") else ""}\n')
                print(f'  {code:7} {verdict}  {tags:30} {what[:66]}{mark}', flush=True)
            after = run(app)
            assert after['rc'] == 0, f'{app} 恢复以后不是绿的：{after["names"]}'
    with TSV.open('w', encoding='utf-8') as fh:
        fh.write('门户\t编号\t结果\t红在哪几条\t期望\t说明\n')
        for row in rows:
            fh.write('\t'.join(row) + '\n')
    killed = sum(1 for r in rows if r[2] == '杀死')
    broken = sum(1 for r in rows if r[2] == '杀死?整份没跑起来')
    survived = sum(1 for r in rows if r[2] == '存活')
    undone = sum(1 for r in rows if r[2] == '没做成')
    print(f'\n合计 {len(rows)} 个：杀死 {killed}，整份没跑起来 {broken}，存活 {survived}，没做成 {undone}')
    print('—— 存活的（期望红的却绿了 = 漏洞；期望绿的 = 对照组）')
    for r in rows:
        if r[2] in ('存活', '杀死?整份没跑起来', '没做成'):
            print(f'  {r[2]}：{r[0]} {r[1]}  {r[4][:90]}')


main()
