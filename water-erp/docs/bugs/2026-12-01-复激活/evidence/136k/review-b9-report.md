# 136k 第九批独立评审报告（评审包 review-b9：供应商门户去注释统一）

- 对象：`418921a91` + `eb9d5be75`（基点 `f7dcd1f46`），worktree `/home/asus/桌面/ERP/.worktrees/136n-wording`
- 评审者：fresh-context 只读评审；结论全部来自本人读码与实跑，未运行 mutate-helper / tripwire-probes / suite-mutants（按约束只看其日志并在 /tmp 复刻等价探测）
- 工作区终态：干净（`git status --porcelain` 为空；本人草稿全在 /tmp/136n-rb9）

## 结论先行

**能合回 main。**没有「要修的」级别的代码缺陷。等价性主张全部独立复算成立；唯一的行为变化都在「更严 / 更净」方向；全量 564 条用例绿、tsc 干净。合回时建议顺手做两件事（见「值得改的」1、2）。

## 一、要修的

没有发现。

## 二、值得改的

### 1. CLAUDE.md 未同步，合回后第八批那句变成假话

- 位置：仓库根 `CLAUDE.md`（136k 段）「门户里另有 9 个用例文件各带一份去注释的写法、没有这个条件，……没跟着改」；`git diff f7dcd1f46..eb9d5be75 -- CLAUDE.md` 为空。
- 会怎么出错：这两个提交恰恰把这 9 份统一掉了，合回后文档与代码矛盾，下一位读者会以为 9 份还在。本仓库每批同步 CLAUDE.md 是惯例（cf. `2b2fc213c`）。
- 证实：`grep -c "9 个用例文件各带一份" CLAUDE.md` → 1；两提交未触及该文件。
- 修法：合回时把那句改为「已统一为 `src/lib/__tests__/helpers/strip-comments.ts` 一份，`strip-comments.test.ts` 绊线守着」。

### 2. 用例强度缺口：变异体 R1 存活（已实证）

- 位置：`water-erp/apps/supplier-portal-next/src/lib/__tests__/helpers/strip-comments.ts:23`
- 变异体（原文照抄 → 改为）：
  ```
  .replace(/^[ \t]*\/\/.*$/gm, '')     ← 原
  .replace(/^\s*\/\/.*$/gm, '')        ← 变异
  ```
- 已实证：把 helper 复制到 /tmp 改坏、跑 `strip-comments.test.ts` 的全部 5 条样本用例——**5 条全绿，无人抓**（/tmp/136n-rb9/mut/ 下）。
- 会怎么出错：multiline 下 `^\s*` 会把注释行前面的空行连同吞掉，行数变少——违背 helper 文档「行数不变，报出来的行号和原文件对得上」的承诺；refresh-button-wording 报行号时行号漂移。现行 5 条样本没有一组「空行 + 整行注释」的用例。
- 请主会话做两件事：① 用 suite-mutants 全量确认 R1 是否真的全库无人抓（预计无人抓——真实源码里该组合遍地都是，但没有别的用例断言行数不变）；② 补一组样本（空行、整行注释、代码行，断言行数不变）把 R1 杀掉。

## 三、可不改的

1. **keepLines:false 不是严格必要，但取舍合理**。实证：4 个 keepLines:false 调用点改用默认输出后断言结果不变——bids.css 规则提取两种模式输出逐条相同（/tmp/136n-rb9/keeplines-need.ts）、opening.css `.actions` 捕获体归一后相同、其余三个文件只做计数/doesNotMatch（空行惰性）。保留两模式的价值是等价性按**逐字节**证明（旧输出===紧凑输出），且失败信息更短；helper 文档已写清何时用哪种。注意紧凑输出并非全紧凑（整行 `//` 注释仍留空行），用例已钉住并写明。
2. **绊线漏报/误报面（实测，/tmp/136n-rb9/blindspots.ts 复刻探测函数）**。漏报：字符类写法 `[/][*]…[*][/]`、`String.raw` 模板传 RegExp、经变量/拼接传 RegExp、`const R = RegExp` 别名——均不报；比预期好的是：无替换普通模板字面量 `` new RegExp(`\/\*…`) `` **会**报（NoSubstitutionTemplateLiteral 属 StringLiteralLike）。误报：找整句注释的正则（开头结尾都写）会被拦，失败文案已给出出路（写一半）。威胁模型是「抄一份旧写法」的现实事故，现取舍值。另证实：app 内 src 之外没有任何用例文件，绊线扫描面（src 下全部 `.test.ts(x)` + `__tests__` 全目录）覆盖完整。
3. **既有问题（基点即有，非本批引入）**：`src/components/__tests__/bid-alert-readability.test.tsx:73` 注释「按代码行计数：注释里出现同一句话不算数」与实现不符——`detailSrc` 未去注释，注释里的 `loadBidDoc({ silent: true });` 会被误计。本批只动了该文件的 CSS 行；顺手可修可不修。
4. **`node --test --experimental-strip-types` 跑不了**（`import './helpers/strip-comments'` 无扩展名 → ERR_MODULE_NOT_FOUND）——与门户既有用例一致（基点 `use-auto-save.test.ts` 同样挂；`announcement-prose.test.ts` 是唯一按 node 原生写的例外），`test` 脚本走 tsx，按评审包口径不用管。
5. **helper 文档所述局限与实际一致且现行语料零暴露**：AST 扫描 145 个非用例源码的字符串/正则字面量，「孤零零 `/*`（前面不是字母数字星号）」0 命中（/tmp/136n-rb9/lonely-opener.ts）；`{/* … */}` 形状会误伤 `.ts` 里的对象字面量/空函数体，但新旧写法皆然且成对删括号不破坏花括号配对（use-auto-save 的 braceBody 不受影响），非回归。

## 四、等价性核对明细（评审包「请重点看」第 1 条）

- **X（7 份旧写法）**：重跑 `/tmp/136n/diff-strippers.ts`——145 个非用例源码，仅 `app/(main)/profile/page.tsx` 与紧凑输出不同。读源码 374–384 行核实：旧写法把 374 行 `//` 注释里的 `image/*` 当块注释开头、吃到 383 行行内块注释结尾，抹掉 376–383 的真代码（logo 类型/大小校验与上传逻辑）；新写法保住这段——**方向是变严不是变松**。
- **Z（两处 CSS）**：`bids.css`/`opening.css` 均不在 Z 差异名单（90 个差异文件全是 .ts/.tsx），逐字节相同。
- **Y（use-auto-save）**：重跑 `/tmp/136n/diff-y-files.ts`——hook 逐字节同、submit/register 各多去掉 11/14 对 `{}`。提交说明与脚本**没核「Y 压平后」**这一环（该文件现在是默认输出再压平，压平对留行/删行敏感），本人补核（/tmp/136n-rb9/y-flat-check.ts、y-flat-only-braces.ts）：压平后差异全部是这些 `{}` 与空白量，而该文件所有 needle 不含 `{}`、braceBody 只做配对——对其断言惰性。
- **W（refresh-button-wording）**：旧 W 与新默认输出三步同序同替换，逐字节等价；该文件报行号，用默认输出正确。
- **「不该出现」断言松紧**：4 个 keepLines:false 文件读的所有源码零变化；5 个压平文件唯一变化是 profile/page.tsx 可见代码**变多**（doesNotMatch 更严、count 只可能红不可能松）；全量绿证实现断言不受影响。
- **「12 行样本原样挪来」**：基点与新版样本 12 行逐字相同（diff 只显示新增的其它样本）。

## 五、提交说明事实性抽查（均证实）

1. 「统一前 7 份与紧凑输出只有 1 个文件不同——企业资料页」→ 重跑脚本 + 源码核对，成立。
2. 「use-auto-save 那份……两个页面里各多去掉了 11、14 对空花括号」→ 重跑脚本，精确成立（×11、×14，全部为 `{}`）。

## 六、交给主会话的变异体

- **R1（样本层面已实证存活）**：见「值得改的」第 2 条——`helpers/strip-comments.ts:23`，`/^[ \t]*\/\/.*$/gm` → `/^\s*\/\/.*$/gm`。请全量跑确认，并补样本杀它。
- **R2（预测被杀，未验证）**：同文件同行去掉 `^` 锚——`/^[ \t]*\/\/.*$/gm` → `/[ \t]*\/\/.*$/gm`。预期 `strip-comments.test.ts` 第一条用例 lines[11]（「行尾注释留着」）红。

## 七、实际跑过的命令与结果

| 命令（均在应用目录 `…/136n-wording/water-erp/apps/supplier-portal-next` 下） | 结果 |
|---|---|
| `node_modules/.bin/tsx /tmp/136n/diff-strippers.ts`（重跑） | 145 个源码；X 差异 1（profile/page.tsx）、Y 36、Z 90、压平后 X 差异 1 |
| `node_modules/.bin/tsx /tmp/136n/diff-y-files.ts`（重跑） | hook 逐字节同；submit ×11 `{}`；register ×14 `{}` |
| `node_modules/.bin/tsx --test src/lib/__tests__/*.test.ts src/components/__tests__/*.test.tsx src/utils/__tests__/*.test.ts` | 564 pass / 0 fail |
| `node_modules/.bin/tsc --noEmit -p tsconfig.json` | exit 0（tsconfig include `**/*.ts` 含用例） |
| `node --test --experimental-strip-types src/lib/__tests__/strip-comments.test.ts` | 挂（无扩展名 import；基点用例同样挂，非回归） |
| /tmp/136n-rb9/ 自写脚本：y-flat-check、y-flat-only-braces、keeplines-need、blindspots（10 探针）、lonely-opener（AST 扫描）、mut/（R1 变异实验） | 见上文各条 |
| `git status --porcelain`（收尾） | 干净 |
| 只读 git：`log / diff f7dcd1f46..eb9d5be75 / show 基点版本`、grep（CRLF 全 LF、自写去注释残留 0、helpers 导入 11 文件、CLAUDE.md 旧句命中 1） | 见上文 |

## 八、没来得及看 / 刻意没看的部分

- mutate-helper / tripwire-probes / suite-mutants 三个脚本：按约束未运行，只读其日志（19 个变异体全杀、7 个探针符合预期、H0–H3 套件级变异）并抽验了其口径（探测函数逻辑与工作区实现逐行一致）。
- R2 变异体只做了推理，没实跑（交主会话）。
- R1 只在 /tmp 隔离副本上跑了 5 条样本用例，没有全量跑（交主会话，免得与主会话的变异自查互踩）。
- bid-alert-readability 里走原始 `detailSrc` 的各条断言没有逐条对照详情页注释内容（旧问题，非本批引入，超范围）。
- 其它门户（136n-portals 工作树）不在本评审范围；CI 未跑（未推送，无 CI 可看）。
