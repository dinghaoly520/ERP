import { Logger } from '@nestjs/common';
import { ChatGateway } from './chat.gateway';
import { currentLogContext } from '../logging/request-context.storage';

describe('ChatGateway 握手日志带连接上下文（设计稿 6.2）', () => {
  it('验签成功后的连接日志带连接号与身份', async () => {
    const jwt = { verifyAsync: jest.fn().mockResolvedValue({ sub: 'u1', username: '甲', role: 'staff' }) };
    const gw = new ChatGateway(jwt as any, {} as any);
    (gw as any).server = { emit: jest.fn() };
    const socket = { id: 'sock-chat-1', handshake: { headers: { cookie: 'token_web=jwt-x' } }, data: {}, join: jest.fn(), disconnect: jest.fn() } as any;
    const seen: Array<ReturnType<typeof currentLogContext>> = [];
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => { seen.push(currentLogContext()); });
    try { await gw.handleConnection(socket); } finally { debug.mockRestore(); }
    expect(seen).toEqual([expect.objectContaining({ requestId: 'sock-cha', kind: 'ws', identity: { userId: 'u1', username: '甲', role: 'staff' } })]);
  });
});
