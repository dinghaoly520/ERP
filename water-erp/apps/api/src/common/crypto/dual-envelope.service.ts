import { BadRequestException, Injectable } from '@nestjs/common';
import {
  computeFieldsCommit,
  Sha256Incremental,
  Sm4CbcChunkedDecryptor,
  sm2DecryptHex,
  sm4Decrypt,
  unwrapDekJson,
} from '@water-erp/ukey';
import type { DualEnvelope, EnvelopeRole, SealedFields, DualV3FileEntry } from '@water-erp/ukey';

/* =================================================================
   DualEnvelopeService — 双信封服务端原语（只服务开标读端）
   （纯组合 @water-erp/ukey 生产函数；无状态、无 prisma 依赖）

   消费方：主持端 decrypt-outer（T12，旧方式 dual-v2 的存量记录）、
   供应商 decrypt-upload 的 fieldsCommit 双闸（T13，旧方式存量记录）、
   新版 dual-v3 的剥外层与流式解密（开标解密）。
   旧方式的投递验签与开标期补传已退役（2026-12-04 关投递入口、2026-12-07 删补传通道），
   写侧的两个原语（verifySignature / assertEnvelopeIntact）随之删除，不再有写侧消费方。

   失败语义（Task 2 实测契约）：
   - sm2DecryptHex 解密失败返回 ''（sm-crypto 从不抛错）→ 必须判 ''；
   - sm4Decrypt 密文损坏抛错（padding invalid）→ 链内 try/catch 收口。
   decryptOuterFile 把两者连同缺条目/坏 JSON 统一转为同一 400，
   调用方（开标现场）无需区分具体断点。
   ================================================================= */
@Injectable()
export class DualEnvelopeService {
  /**
   * 剥掉管理方外层：SM2 解 kadmin → DEK_A → SM4 解 C_outer → C_inner（Buffer）。
   * 只剥外层——C_inner 仍是供应商密文，平台开标前不可读内容（保密屏障在内层）。
   */
  async decryptOuterFile(
    envelope: DualEnvelope,
    role: EnvelopeRole,
    outerBuf: Buffer,
    adminPrivateKey: string,
  ): Promise<Buffer> {
    const entry = envelope.files[role];
    if (!entry?.kadmin) throw new BadRequestException(OUTER_FAILED);
    try {
      const wrapDekHex = sm2DecryptHex(adminPrivateKey, entry.kadmin);
      if (!wrapDekHex) throw new Error('sm2 decrypt failed'); // ''=失败（sm-crypto 从不抛错）
      // unwrapDekJson 失败两态：语法非法 JSON → JSON.parse 抛错（落入外层 catch）；
      // 合法 JSON 但缺 k/iv 字段 → 不抛、返回 undefined 字段——由下方守卫拦截，勿删
      const dek = unwrapDekJson(Buffer.from(wrapDekHex, 'hex').toString('utf8'));
      if (!dek?.keyHex || !dek?.ivHex) throw new Error('bad dek');
      const cInnerHex = sm4Decrypt(dek.keyHex, dek.ivHex, outerBuf.toString('hex')); // 密文损坏抛错
      if (!cInnerHex) throw new Error('sm4 decrypt empty');
      return Buffer.from(cInnerHex, 'hex');
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(OUTER_FAILED);
    }
  }

  /**
   * dual-v3 剥外层（Task10）：kadmin 为对象形态（V3KeyWrapSM2{format,adminCertId,value}），
   * SM2 解 kadmin.value → DEK_A → SM4 解 C_outer → C_inner。与 decryptOuterFile 同原语，
   * 差异仅 kadmin 取值路径（v2=裸 hex 字符串，v3=对象.value）。
   */
  async decryptOuterFileV3(entry: DualV3FileEntry, outerBuf: Buffer, adminPrivateKey: string): Promise<Buffer> {
    if (!entry?.kadmin?.value) throw new BadRequestException(OUTER_FAILED);
    try {
      const wrapDekHex = sm2DecryptHex(adminPrivateKey, entry.kadmin.value);
      if (!wrapDekHex) throw new Error('sm2 decrypt failed');
      const dek = unwrapDekJson(Buffer.from(wrapDekHex, 'hex').toString('utf8'));
      if (!dek?.keyHex || !dek?.ivHex) throw new Error('bad dek');
      const cInnerHex = sm4Decrypt(dek.keyHex, dek.ivHex, outerBuf.toString('hex'));
      if (!cInnerHex) throw new Error('sm4 decrypt empty');
      return Buffer.from(cInnerHex, 'hex');
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(OUTER_FAILED);
    }
  }

  /**
   * dual-v3 外层 DEK_A 解封（Task 11）：SM2 解 kadmin.value → unwrapDekJson → { keyHex, ivHex }。
   * decryptOuterFileV3 前半段独立成方法，供两遍流式解密（先哈希闸后解密）的 pass2 复用；
   * 失败语义与整读版完全一致（''、坏 JSON、缺 k/iv 字段统一收口 OUTER_FAILED）。
   */
  async unwrapOuterDekV3(entry: DualV3FileEntry, adminPrivateKey: string): Promise<{ keyHex: string; ivHex: string }> {
    if (!entry?.kadmin?.value) throw new BadRequestException(OUTER_FAILED);
    try {
      const wrapDekHex = sm2DecryptHex(adminPrivateKey, entry.kadmin.value);
      if (!wrapDekHex) throw new Error('sm2 decrypt failed'); // ''=失败（sm-crypto 从不抛错）
      // unwrapDekJson 失败两态与 decryptOuterFile 同：语法非法 → JSON.parse 抛错（落入 catch）；
      // 合法 JSON 缺 k/iv 字段 → 返回 undefined 字段——由下方守卫拦截，勿删
      const dek = unwrapDekJson(Buffer.from(wrapDekHex, 'hex').toString('utf8'));
      if (!dek?.keyHex || !dek?.ivHex) throw new Error('bad dek');
      return { keyHex: dek.keyHex, ivHex: dek.ivHex };
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(OUTER_FAILED);
    }
  }

  /**
   * dual-v3 外层流式解密（Task 11）：AsyncIterable<Buffer> 喂 Sm4CbcChunkedDecryptor（滚动
   * IV 续链，累计输出与 one-shot sm4Decrypt 逐字节一致），解出的明文段（=C_inner 密文）经
   * onPlainChunk 外送，同时增量哈希+计数。全程只持分块缓冲——500MB C_outer 不整驻内存。
   * PKCS#7 非法/密文截断 → OUTER_FAILED（与整读版同语义）；流自身的读错误不在此收口——
   * 存储故障保持原始错误（解密失败归因链路据此判定 BIDDER/PLATFORM，勿伪装）。
   *
   * expectedOuterSha256（终审二轮 TOCTOU 真修，2026-11-05）：pass2 对**本遍实际消费的源字节**
   * （C_outer，喂解密器前）增量再散列，流末与信封声明比对——闸语义从「pass1 预检」升格为
   * 「证明被解密的字节」，两遍读之间暂存件被调包的窗口闭合。失配 → OUTER_HASH_MISMATCH
   * （与调用方 pass1 前置闸同码同文案；pass1 保留为快预检，不合格件不浪费解密功）。
   */
  async decryptOuterStreamV3(
    outerStream: AsyncIterable<Buffer>,
    dek: { keyHex: string; ivHex: string },
    onPlainChunk: (b: Buffer) => void,
    expectedOuterSha256: string,
  ): Promise<{ plainBytes: number; plainSha256: string }> {
    const decryptor = new Sm4CbcChunkedDecryptor(dek);
    const hasher = new Sha256Incremental();
    const sourceHasher = new Sha256Incremental(); // 本遍源字节（C_outer）再散列——TOCTOU 闭合闸
    let plainBytes = 0;
    const emit = (run: () => Uint8Array): void => {
      let plain: Uint8Array;
      try {
        plain = run();
      } catch (e) {
        if (e instanceof BadRequestException) throw e;
        throw new BadRequestException(OUTER_FAILED);
      }
      if (plain.length === 0) return;
      hasher.update(plain);
      plainBytes += plain.length;
      // 解密器返回段恒为新分配（无缓冲复用）——视图包装零拷贝移交回调持有
      onPlainChunk(Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength));
    };
    for await (const chunk of outerStream) {
      sourceHasher.update(chunk); // 喂解密器前先记源字节——散列对象是被消费的 C_outer 本身
      emit(() => decryptor.update(chunk));
    }
    emit(() => decryptor.final());
    if (sourceHasher.finalHex() !== expectedOuterSha256) {
      throw new BadRequestException(OUTER_HASH_MISMATCH);
    }
    return { plainBytes, plainSha256: hasher.finalHex() };
  }

  /** fieldsCommit 双闸：sha256(canonicalJson(fields) + ':' + nonce) 比对（防开标时篡改报价字段/重放 nonce）。 */
  async verifyFieldsCommit(fields: SealedFields, nonce: string, commit: string): Promise<boolean> {
    return (await computeFieldsCommit(fields, nonce)) === commit;
  }
}

const OUTER_FAILED = { error: '外层解密失败（管理方私钥不匹配或信封损坏）', code: 'OUTER_DECRYPT_FAILED' } as const;
// 与 bid-decrypt.service.ts pass1 前置闸同码同文案（终审二轮 TOCTOU 修复：pass2 源字节再散列比对）
const OUTER_HASH_MISMATCH = { error: '外层密文哈希与信封声明不符（疑似暂存件被调包）', code: 'OUTER_HASH_MISMATCH' } as const;
