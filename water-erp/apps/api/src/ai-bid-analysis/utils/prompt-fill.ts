// apps/api/src/ai-bid-analysis/utils/prompt-fill.ts

/**
 * 占位符一次性填入：填进去的内容不再被扫描，其中的 $$、$& 等也不当成替换符——
 * 标书正文是不可信内容，不能让它改写提示词的别的部分。
 */
export function fillPrompt(template: string, slots: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (placeholder, key: string) => (key in slots ? slots[key] : placeholder));
}
