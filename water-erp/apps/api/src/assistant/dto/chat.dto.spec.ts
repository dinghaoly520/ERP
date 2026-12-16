import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChatDto } from './chat.dto';

/** 消息长度上限（2026-12-16 审计）：公开端点此前无界——超长文本直进 DB 与 LLM
 *  上下文，单请求可被恶意推高成本；1-4000 字与前端 maxLength 同口径 */
describe('ChatDto — 消息长度 1-4000 字', () => {
  it.each([
    [' 你好 ', true], // 正常长度（trim 前后均合法）
    ['x'.repeat(4000), true], // 上限恰好放行
    ['', false], // 空串拒绝
    ['x'.repeat(4001), false], // 超限拒绝
  ])('长度 %j → %s', async (message, ok) => {
    const dto = plainToInstance(ChatDto, { message });
    const errors = await validate(dto);
    expect(errors.length === 0).toBe(ok);
    if (!ok) {
      expect(JSON.stringify(errors)).toContain('消息长度须在 1-4000 字之间');
    }
  });
});
