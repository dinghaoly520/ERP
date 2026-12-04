import { isLogColorEnabled, paint, resolveLogColorMode, toneForStatus, SLOW_REQUEST_MS, toneForContext, toneForLogLevel } from './log-color.util';

describe('paint（着色的唯一出口）', () => {
  it('着色打开：转义码包住文本，多种色调叠加成一个转义序列，结束后复位', () => {
    expect(paint(true, 'red', 'x')).toBe('\u001b[31mx\u001b[0m');
    expect(paint(true, ['red', 'bold'], 'x')).toBe('\u001b[31;1mx\u001b[0m');
    expect(paint(true, 'gray', ' 空白也在内 ')).toBe('\u001b[38;5;245m 空白也在内 \u001b[0m');
  });

  it('灰色用 256 色的 245（#8a8a8a），不用 16 色的「亮黑」——亮黑多亮由终端调色板决定，网页运维终端里黑底上看不清（2026-12-04 用户四档选定）', () => {
    // 多段码的色调与加粗叠加（灰在前或在后）：仍拼成一个转义序列，结束后复位
    expect(paint(true, ['bold', 'gray'], 'x')).toBe('\u001b[1;38;5;245mx\u001b[0m');
    expect(paint(true, ['gray', 'bold'], 'x')).toBe('\u001b[38;5;245;1mx\u001b[0m');
  });

  it('着色关闭：原样返回，一个转义码都不带', () => {
    expect(paint(false, ['red', 'bold'], 'x')).toBe('x');
  });

  it('空文本不产生空包裹（上下文段缺某一项时）', () => {
    expect(paint(true, 'gray', '')).toBe('');
  });
});

describe('级别与状态对应的色调', () => {
  it('级别：INFO 绿、WARN 黄、ERROR/FATAL 红且加粗、DEBUG 洋红、VERBOSE 青', () => {
    expect(toneForLogLevel('log')).toEqual(['green']);
    expect(toneForLogLevel('warn')).toEqual(['yellow']);
    expect(toneForLogLevel('error')).toEqual(['bold', 'red']);
    expect(toneForLogLevel('fatal')).toEqual(['bold', 'red']);
    expect(toneForLogLevel('debug')).toEqual(['magenta']);
    expect(toneForLogLevel('verbose')).toEqual(['cyan']);
  });

  it('模块名跟级别同色但不加粗（加粗只留给级别标签，一行里一个重心）', () => {
    expect(toneForContext('log')).toEqual(['green']);
    expect(toneForContext('error')).toEqual(['red']);
    expect(toneForContext('fatal')).toEqual(['red']);
    expect(toneForContext('warn')).toEqual(['yellow']);
  });

  it('HTTP 状态：2xx 绿、3xx 青、4xx 黄、5xx 红；慢请求线 1000ms（与操作日志页面的黄色口径一致）', () => {
    expect(toneForStatus(200)).toBe('green');
    expect(toneForStatus(204)).toBe('green');
    expect(toneForStatus(302)).toBe('cyan');
    expect(toneForStatus(401)).toBe('yellow');
    expect(toneForStatus(404)).toBe('yellow');
    expect(toneForStatus(500)).toBe('red');
    expect(toneForStatus(503)).toBe('red');
    expect(SLOW_REQUEST_MS).toBe(1000);
  });
});

describe('isLogColorEnabled / resolveLogColorMode', () => {
  // 判定是纯函数：环境变量与「是不是终端」由调用方传入，测试不动全局的 process.env / stdout
  const tty = (env: NodeJS.ProcessEnv = {}) => ({ env, isTTY: true });
  const pipe = (env: NodeJS.ProcessEnv = {}) => ({ env, isTTY: false });

  it('未设置（auto）：终端着色、管道纯文本——默认不给测试输出和被采集的日志掺转义码', () => {
    expect(resolveLogColorMode({})).toBe('auto');
    expect(isLogColorEnabled(tty())).toBe(true);
    expect(isLogColorEnabled(pipe())).toBe(false);
  });

  it('LOG_COLOR=on：管道里也着色（开发链经 concurrently 汇总、生产 docker 日志都是管道）；off：终端里也不着色', () => {
    expect(resolveLogColorMode({ LOG_COLOR: 'on' })).toBe('on');
    expect(isLogColorEnabled(pipe({ LOG_COLOR: 'on' }))).toBe(true);
    expect(resolveLogColorMode({ LOG_COLOR: 'off' })).toBe('off');
    expect(isLogColorEnabled(tty({ LOG_COLOR: 'off' }))).toBe(false);
  });

  it('LOG_COLOR 认大小写、首尾空白与常见同义词；不认识的值按 auto 处理（不因为拼错就全黑或全彩）', () => {
    for (const v of ['ON', ' on ', 'force', '1', 'true']) expect(isLogColorEnabled(pipe({ LOG_COLOR: v }))).toBe(true);
    for (const v of ['OFF', '0', 'false', 'never']) expect(isLogColorEnabled(tty({ LOG_COLOR: v }))).toBe(false);
    expect(resolveLogColorMode({ LOG_COLOR: 'yes?' })).toBe('auto');
    expect(isLogColorEnabled(pipe({ LOG_COLOR: 'yes?' }))).toBe(false);
    expect(isLogColorEnabled(tty({ LOG_COLOR: 'yes?' }))).toBe(true);
  });

  it('NO_COLOR 非空时一律不着色，优先级最高（通用约定：这一处明确不要颜色，LOG_COLOR=on 也压不过）；空串等于没设', () => {
    expect(resolveLogColorMode({ NO_COLOR: '1', LOG_COLOR: 'on' })).toBe('off');
    expect(isLogColorEnabled(tty({ NO_COLOR: '1', LOG_COLOR: 'on' }))).toBe(false);
    expect(isLogColorEnabled(pipe({ NO_COLOR: '1', LOG_COLOR: 'on' }))).toBe(false);
    expect(isLogColorEnabled(tty({ NO_COLOR: '' }))).toBe(true);
    expect(isLogColorEnabled(pipe({ NO_COLOR: '' }))).toBe(false);
  });

  it('只认 LOG_COLOR 与 NO_COLOR 两个开关：别的工具的强制着色变量（FORCE_COLOR）不读——谁也没在本服务里打开，管道里的日志就不能凭空多出转义码', () => {
    expect(isLogColorEnabled(pipe({ FORCE_COLOR: '1' }))).toBe(false);
    expect(isLogColorEnabled(tty({ FORCE_COLOR: '0', LOG_COLOR: 'on' }))).toBe(true);
  });
});
