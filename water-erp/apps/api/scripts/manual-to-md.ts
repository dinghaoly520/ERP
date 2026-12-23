/**
 * 岗位操作手册 docx → md 转换（spec docs/superpowers/specs/2026-12-23-assistant-manual-kb-design.md）。
 * 用法（apps/api 下）：npx tsx scripts/manual-to-md.ts <手册目录（含 docx，解压后的 zip 内容）>
 * 产物：knowledge-seeds/manuals/<原名>.md。手册再版：重跑本脚本，再 seed-assistant-kb.ts --force 重灌。
 *
 * 两个已踩实的坑（2026-12-23 原型验证）：
 * - mammoth 的 convertImage 返回 {} 会崩（emptiers[node.type]）——图片靠正常转换后剥 <img> 标签；
 * - 手册用中文自定义样式（操作路径/图注/操作步骤），必须走 styleMap 映射，否则语义全平掉。
 */
import * as mammoth from 'mammoth';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const OUT_DIR = join(__dirname, '..', 'knowledge-seeds', 'manuals');

const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => p:fresh",
  // 样式名（w:name）是「heading 1」小写带空格——写 Heading1 匹配的是样式 id，不会生效
  "p[style-name='heading 1'] => h2:fresh",
  "p[style-name='heading 2'] => h3:fresh",
  "p[style-name='heading 3'] => h4:fresh",
  "p[style-name='操作路径'] => blockquote:fresh",
  "p[style-name='图注'] => p:fresh",
].join('\n');

/** mammoth HTML → md。mammoth 输出形态简单（块级无深嵌套、单元格内是 <p>），字符串变换足够。 */
function htmlToMd(html: string): string {
  let t = html.replace(/<img [^>]*>/g, '');
  // 表格单元格内 <p> 拍平、行内 <br> 换空格（先做，防块级规则误伤表格）
  t = t.replace(/<td[^>]*>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/td>/g, '<td>$1</td>');
  t = t.replace(/<th[^>]*>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/th>/g, '<th>$1</th>');
  t = t.replace(/<br\s*\/?>/g, ' ');
  // 行内：粗体/斜体保留 md 记号；链接只留文字（手册内链是页码锚点，目标无意义）
  t = t.replace(/<\/?(strong|b)>/g, '**').replace(/<\/?(em|i)>/g, '*');
  t = t.replace(/<a[^>]*>([\s\S]*?)<\/a>/g, '$1');
  // 表格 → md 表格
  t = t.replace(/<table[^>]*>([\s\S]*?)<\/table>/g, (_, body: string) => {
    const rows = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) =>
      [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)]
        .map((c) => c[1].replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim())
        .join(' | '),
    );
    if (rows.length === 0) return '';
    const line = (s: string) => `| ${s} |`;
    const sep = `| ${rows[0].split(' | ').map(() => '---').join(' | ')} |`;
    return [line(rows[0]), sep, ...rows.slice(1).map(line)].join('\n');
  });
  // 块级 → md 行
  t = t
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/g, '\n# $1\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/g, '\n## $1\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/g, '\n### $1\n')
    .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/g, '\n#### $1\n')
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/g, (_, inner: string) =>
      inner.trim().split(/\n+/).map((l) => `> ${l.trim()}`).join('\n') + '\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/g, (_, inner: string) => `\n- ${inner.replace(/<\/?p[^>]*>/g, '').trim()}`)
    .replace(/<\/?[ou]l[^>]*>/g, '\n')
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/g, '\n$1\n');
  t = t.replace(/<[^>]+>/g, '');
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  t = t.replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  // 文档内页码锚点（（#Page_17） 17 形态，01 册 90 处）——对检索是纯噪声
  t = t.replace(/（#Page_\d+）\s*(?:\*\*\d+\*\*)?/g, '');
  // 标题行内的粗体标记、相邻粗体拼接残留（**01 ****查项目** → **01 **查项目**）
  t = t.replace(/^(#{1,6} .*)$/gm, (m) => m.replace(/\*\*/g, ''));
  t = t.replace(/\*\*\s*\*\*/g, '**');
  return t;
}

async function main() {
  const srcDir = process.argv[2];
  if (!srcDir) throw new Error('用法: npx tsx scripts/manual-to-md.ts <手册目录（含 docx）>');
  const files = (await readdir(srcDir)).filter((f) => f.endsWith('.docx')).sort();
  if (files.length === 0) throw new Error(`目录内没有 docx: ${srcDir}`);
  await mkdir(OUT_DIR, { recursive: true });
  for (const name of files) {
    const { value: html } = await mammoth.convertToHtml(
      { buffer: await readFile(join(srcDir, name)) },
      { styleMap: STYLE_MAP },
    );
    const md = htmlToMd(html);
    // 守卫：残留已知 HTML 标签或 base64 内联图=转换器回归，中止不产出脏种子
    if (/<(?:p|td|tr|table|h[1-6]|li|ul|ol|blockquote|img|a|strong|em)\b/i.test(md) || md.includes('src="data:')) {
      throw new Error(`${name}: 转换残留 HTML 标签或内联图片——检查 htmlToMd 规则`);
    }
    const out = join(OUT_DIR, name.replace(/\.docx$/, '.md'));
    await writeFile(out, md, 'utf8');
    console.log(`${name} → ${(md.length / 1000).toFixed(1)}k 字`);
  }
  console.log(`完成，共 ${files.length} 篇 → ${OUT_DIR}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
