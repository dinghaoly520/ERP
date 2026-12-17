/* =================================================================
   SccaGatewayClient — 钜安云验签网关客户端
   阶段0 T3 已证与 JAR SDK 字节等价（HMAC/表单/headers/空值跳过）。
   ================================================================= */
import { Logger } from '@nestjs/common';
import { createHmac } from 'crypto';

export type GwErrorKind = 'AUTH' | 'PERMISSION' | 'CERT_CHAIN' | 'BUSINESS' | 'UNAVAILABLE' | 'MALFORMED_RESPONSE';

export interface GwVerifyResult {
  ok: boolean;
  resultCode: number;
  resultMsg: string;
  certSerialHex: string | null;
  certBase64: string | null;
  errorKind?: GwErrorKind;
}

export interface SccaGatewayConfig {
  baseUrl: string;
  appId: string;
  appSecret: string;
  timeoutMs: number;
}

/** 外来的文字进日志前压成一行并限长——网关原话、报错原话都不是本系统写的 */
function oneLine(text: unknown, max = 300): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 请求没发成或没等到回应时，报错里说了什么（原始错误码如 ECONNREFUSED、ENOTFOUND 在 cause 里） */
function describeThrown(e: unknown, timeoutMs: number): string {
  const err = (e ?? {}) as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return `等待超时（${timeoutMs} 毫秒内没有应答）`;
  const causeText = [err.cause?.code, err.cause?.message].filter(Boolean).join(' ');
  return `连接不上：${oneLine(err.message ?? e)}${causeText ? `（${oneLine(causeText)}）` : ''}`;
}

export class SccaGatewayClient {
  private readonly logger = new Logger(SccaGatewayClient.name);

  constructor(private readonly config: SccaGatewayConfig) {}

  async verifyPkcs7(p: { opType: string; requestId: string; signedDataB64: string; toSign: string }): Promise<GwVerifyResult> {
    // 表单与 HMAC 同源：键升序、跳空值、仅值 & 连接（v3 确认 JAR 双侧一致省空）
    const allParams: Record<string, string> = {
      opType: p.opType,
      requestId: p.requestId,
      signedData: p.signedDataB64,
      toSign: p.toSign,
    };
    const entries = Object.keys(allParams).sort()
      .filter(k => allParams[k] != null && allParams[k] !== '')
      .map(k => [k, allParams[k]] as [string, string]);

    const plain = entries.map(([, v]) => v).join('&');
    const signature = createHmac('sha1', Buffer.from(this.config.appSecret, 'utf8'))
      .update(plain, 'utf8').digest('hex');
    const body = new URLSearchParams(entries).toString();

    const url = this.config.baseUrl.replace(/\/+$/, '') + '/api/signature/verifyPkcs7';

    const startedAt = Date.now();
    // 定时器提到 try 外：抛错那一路也要清掉，否则进程里留着一个到点才空的定时器
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.config.timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          app_id: this.config.appId,
          signature,
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body,
        signal: ctl.signal,
      });
      // I2 修复：先判 HTTP 状态——5xx 反代错误≠业务失败；401/403 仍尝试解析 body 的
      // result_code 保留真实错误码（实测契约：401 伴随 body result_code=1003）
      if (!res.ok) {
        clearTimeout(timer);
        let bodyCode = -1;
        let bodyMsg = '';
        try {
          const bodyText = await res.text();
          const j = JSON.parse(bodyText);
          if (typeof j?.result_code === 'number') bodyCode = j.result_code;
          if (typeof j?.result_msg === 'string') bodyMsg = j.result_msg;
        } catch { /* 非 JSON 反代错误体——用 HTTP 状态兜底 */ }
        const kind: GwErrorKind = res.status === 401 ? 'AUTH'
          : res.status === 403 ? 'PERMISSION'
          : res.status >= 500 ? 'UNAVAILABLE'
          : 'MALFORMED_RESPONSE';
        const result = this.err(kind, bodyCode !== -1 ? bodyCode : -res.status, 'HTTP ' + res.status);
        this.warnFailed(kind,
          bodyCode !== -1
            ? `HTTP ${res.status}，网关返回码 ${bodyCode}：${oneLine(bodyMsg)}`
            : `HTTP ${res.status}，回应不是网关的格式`, p, url, startedAt);
        return result;
      }

      // 按字节流式限读（256KiB）
      const reader = res.body!.getReader();
      let received = 0;
      const chunks: Buffer[] = [];
      let truncated = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > 256 * 1024) { truncated = true; break; }
          chunks.push(Buffer.from(value));
        }
      } catch (e) {
        if ((e as Error).name === 'AbortError') throw e; // 超时——不被截断分支吞掉
        if (!truncated) throw e;
      }
      if (truncated) { try { await reader.cancel(); } catch { /* ignore */ } }
      clearTimeout(timer);

      const text = Buffer.concat(chunks).toString('utf-8');
      let json: { result_code?: number; result_msg?: string; body?: { serialNumber?: string; certBase64?: string } };
      try { json = JSON.parse(text); } catch {
        const result = this.err('MALFORMED_RESPONSE', -1, '响应非 JSON');
        this.warnFailed('MALFORMED_RESPONSE', `HTTP ${res.status}，回应不是 JSON`, p, url, startedAt);
        return result;
      }

      const rc = json.result_code ?? -1;
      const msg = json.result_msg ?? '';
      if (rc === 0) {
        return {
          ok: true, resultCode: rc, resultMsg: msg,
          certSerialHex: json.body?.serialNumber?.toLowerCase() ?? null,
          certBase64: json.body?.certBase64 ?? null,
        };
      }
      // 错误映射（阶段0 实测）：1003=鉴权(401) / 1105=权限(403) / 9998=证书链 / 其他=业务
      const kind: GwErrorKind = rc === 1003 ? 'AUTH' : rc === 1105 ? 'PERMISSION' : rc === 9998 ? 'CERT_CHAIN' : 'BUSINESS';
      const result: GwVerifyResult = { ok: false, resultCode: rc, resultMsg: msg, certSerialHex: null, certBase64: null, errorKind: kind };
      this.warnFailed(kind, `网关返回码 ${rc}：${oneLine(msg)}`, p, url, startedAt);
      return result;
    } catch (e) {
      clearTimeout(timer);
      const result = this.err('UNAVAILABLE', -1, '网络超时/不可达');
      this.warnFailed('UNAVAILABLE', describeThrown(e, this.config.timeoutMs), p, url, startedAt);
      return result;
    }
  }

  private err(kind: GwErrorKind, rc: number, msg: string): GwVerifyResult {
    return { ok: false, resultCode: rc, resultMsg: msg, certSerialHex: null, certBase64: null, errorKind: kind };
  }

  /**
   * 交给上面的结果只带一个归类，对外的提示按归类出（断网、超时、网关 5xx 是同一句）；
   * 这次到底是哪一种，留在这行里。不记应用密钥，也不记用它算出来的签名。
   */
  private warnFailed(
    kind: GwErrorKind,
    reason: string,
    p: { opType: string; requestId: string },
    url: string,
    startedAt: number,
  ): void {
    this.logger.warn(
      `验签网关调用失败（${oneLine(p.opType)}）：${reason}；` +
      `归类 ${kind}；耗时 ${Date.now() - startedAt} 毫秒；地址 ${url}；请求号 ${oneLine(p.requestId)}`,
    );
  }
}
