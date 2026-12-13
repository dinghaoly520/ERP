/* 公告公文排版 CSS（2026-11-23 用户裁定，与 :3002/:3004 详情页及发布预览同款口径；
 * 2026-12-10 抽共享——新建页编辑器此前未挂本规则，AI 格式调整输出的类名齐全但渲染
 * 无样式：标题不加粗居中/段落不缩进/「一、」大点不加粗，用户实录）。编辑器传
 * contentClassName="notice-doc-content" + 页面注入本 <style> 两件配套使用。 */
export const NOTICE_DOC_CONTENT_CSS = `
.notice-doc-content { font-family: "Times New Roman", "Microsoft YaHei", "PingFang SC", Arial, sans-serif; }
.notice-doc-content p { text-indent: 2em; }
.notice-doc-content .ann-prose-title { text-indent: 0; text-align: center; font-weight: 700; font-size: 17px; line-height: 1.6; color: var(--foreground); }
.notice-doc-content .ann-prose-h { font-weight: 700; }
.notice-doc-content table td p, .notice-doc-content table th p { text-indent: 0; }
`;
