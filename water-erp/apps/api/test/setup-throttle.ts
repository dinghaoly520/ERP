// e2e 全局 setup（jest-e2e.json setupFiles）：放宽登录限流。
// 单设备登录套件（auth.e2e-spec.ts「单设备登录」describe）一个测试文件内需连续
// 10+ 次登录（互踢语义=每次登录都打 login 端点），默认 10/min 路由限流会被击穿。
// 仅影响测试进程；生产默认不变（auth.controller.ts 10/min）。
process.env.THROTTLE_LOGIN_LIMIT = '100';

// 注册验证码 bypass（supplier.e2e 依赖 123456 直过）：.env 是本地文件不入库，
// 开发机可能被改为 false（真实短信调试），测试进程显式自洽——不依赖本机 .env 状态。
// 生产不受影响（verification.service 对 NODE_ENV=production 双保险拒绝 bypass）。
process.env.SMS_DEBUG_BYPASS = process.env.SMS_DEBUG_BYPASS ?? 'true';

// 请求完成行默认关闭（任务 7，2026-11-26）：e2e 每个请求打一行会刷屏；
// 需要断言完成行的用例自己置 process.env.HTTP_ACCESS_LOG 再复原。
process.env.HTTP_ACCESS_LOG = process.env.HTTP_ACCESS_LOG ?? 'off';

// 控制台日志着色一律关闭（2026-12-02）：按纯文本断言日志行的用例不随开发机环境变红，
// 与单测的 setup-unit.ts 同口径。要验着色的用例自己置 process.env.LOG_COLOR 再复原。
process.env.LOG_COLOR = 'off';
