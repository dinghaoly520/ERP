import 'reflect-metadata';
import { UploadController } from './upload.controller';

/**
 * 注册页上传口限流（2026-12-10 实走实录）：`POST /upload/registration` 原限每分钟 10 次——
 * 注册必传材料收紧后（法人身份证 2 + 营业执照 1 + 两项业绩各 4 + 企业信用三样 3），
 * 一次完整注册最少 14 个文件，正常速度的填报人就会在必传项上撞限流报「上传失败」。
 * 限流是按 IP 计的防滥用闸（上传须凭已验证手机的会话令牌或有效短信码），留足余量：
 * 每分钟至少 30 次（覆盖必传 14 个加选传与其他材料）。
 * 读的是 @nestjs/throttler 的路由元数据（键 = 常量 + 限流器名，v6 写法 'THROTTLER:LIMITdefault'，
 * 与 ThrottlerGuard 取值同源），不是读源码文本。
 */
describe('注册页上传口限流——须容纳一次完整注册的最少文件数', () => {
  it('POST /upload/registration 每分钟至少 30 次', () => {
    const handler = UploadController.prototype.uploadRegistration;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBeGreaterThanOrEqual(30);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });
});
