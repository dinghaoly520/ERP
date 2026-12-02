// 单测全局 setup（jest.config.js setupFiles）：控制台日志着色一律关闭。
// 按纯文本断言日志行的用例不止 logging/ 一处（操作日志拦截器、异常过滤器……），而着色默认看
// 「输出是不是终端」与 LOG_COLOR——开发机 shell 里导出了 LOG_COLOR=on、或套着伪终端跑测试时，
// 这些断言会跟着环境变红。要验着色的用例自己显式打开（logging/ 下的 spec 传 colors: true 或自设 LOG_COLOR）。
// 只影响测试进程。
process.env.LOG_COLOR = 'off';
