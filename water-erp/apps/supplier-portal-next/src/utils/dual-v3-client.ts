/* =================================================================
   dual-v3-client.ts — dual-v3 投标信封浏览器端组装（阶段2 Task11）
   流程：逐角色双层加密（SM4 DEK_S → C_inner；SM4 DEK_A → C_outer）→
        C_outer 暂存上传（服务端实算哈希）→ kself=盾 P7 封装 / kadmin=SM2 管理方公钥 →
        sealedFields（DEK_F）+ fieldsCommit → buildV3Envelope
   原语全部来自 @water-erp/ukey（前后端同源 sm-crypto 字节通道）
   加密数据面走 CryptoEngine（Task 6，2026-11-05）：worker 分块一遍流过两层、
   C_inner 零驻留、三哈希随流增量——主线程零整读、hex 中间态放大清零；
   输出与旧 one-shot 路径逐字节一致（ukey 一致性闸锁定，信封锚点不变）。
   ================================================================= */
import {
  randomHex, sm4Encrypt, sm4Decrypt, sm2EncryptHex, sha256Hex, canonicalJson,
  buildV3Envelope, computeV3FieldsCommit, keyWrapJson,
} from '@water-erp/ukey';
import type { DualV3Envelope, DualV3SealedFields, V3Fields, V3Role } from '@water-erp/ukey';
import { getDefaultCryptoEngine } from './crypto-engine';
import type { CryptoEngine } from './crypto-engine';
import { NO_CERT_MESSAGE } from './ukey-error-message';

export interface V3FileInput { role: V3Role; file: File }

export interface V3UploadResult {
  fileAssetId: string;
  outerSha256: string; // 服务端实算（附录 §5.B——不信客户端自报）
  outerBytes: number;
}

export interface V3WrapAdapter {
  /** SCCA 盾 P7 封装（GM/T 0010 attached，加密证书收件人） */
  wrapKeyToEncCert(encCertPem: string, json: string): Promise<string>;
}

export interface V3UploadDeps {
  /** C_outer 密文暂存上传（Task5 encrypted-assets 端点） */
  uploadOuter(role: V3Role, blob: Blob, filename: string): Promise<V3UploadResult>;
  /** 加密相位进度（Task 9）：逐文件透传 engine.encryptFile 第 4 参——
   *  (doneBytes, totalBytes)，total=当前文件明文 size；逐文件串行、不跨文件累计。
   *  上传相位进度走 uploadOuter 自身的上传通道（XHR 百分比），不经本字段。 */
  onProgress?: (doneBytes: number, totalBytes: number) => void;
  /** 分块加密引擎（Task 6）：缺省 getDefaultCryptoEngine()（worker 优先、不可用回退
   *  local 同进程直跑）；测试注入 createLocalCryptoEngine()。函数入口解析一次、
   *  整次调用生效（逐角色共用同一引擎实例——worker 引擎模块内单例）。 */
  cryptoEngine?: CryptoEngine;
  /** 取消信号（2026-11-05 修复波 F5）：透传 engine.encryptFile 第 5 参——local
   *  引擎中断流式管线（块边界 CRYPTO_CANCELLED）、worker 引擎 abort 即 terminate
   *  （pending reject）。逐角色共用同一信号：取消即整场停（不产半成品信封）。 */
  signal?: AbortSignal;
}

/** 非安全上下文守卫：http 局域网地址（非 localhost/https）下浏览器禁用 crypto.subtle，
 *  哈希原语首触即抛裸 TypeError "reading 'digest'"（2026-10-16 02盾 LAN 投递实录）——入口转中文指引。 */
export function assertSecureContext(): void {
  if (!globalThis.crypto?.subtle) {
    // 说原因和办法，不写「非安全上下文」「WebCrypto」（2026-11-30 文案裁定）；浏览器开关是演示、测试环境唯一的办法，保留
    throw new Error(
      '当前是用 http 局域网地址打开的，浏览器在这种地址下不允许加密，无法给投标文件加密。' +
      '请改用 https 地址访问；演示或测试环境也可以在浏览器里打开 ' +
      'chrome://flags/#unsafely-treat-insecure-origin-as-secure，填入本系统地址并重启浏览器。',
    );
  }
}

/** PEM 甲剥除 → DER 字节（供加密证指纹） */
export function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 加密证书 DER sha256（kself.recipientCertFingerprint） */
export async function pemDerSha256(pem: string): Promise<string> {
  return sha256Hex(pemToDer(pem));
}

export interface ShieldPickCandidate {
  container: string;
  displayName: string;
  enc: { pem: string };
}

/**
 * 按 kself 收件证书指纹挑选盾容器（2026-10-22 世纪远景实录：三盾混插时盲取
 * certs[0] → SOF_DecryptData 184549377「密钥解封失败（错盾/错钥？）」——指纹随
 * kself 下发，失配即点名当前盾，现场免查库自诊断）。指纹缺省（旧包未携带）时
 * 回退第一个容器，保持原行为。
 */
export async function pickShieldByFingerprint(
  certs: ShieldPickCandidate[],
  recipientCertFingerprint?: string | null,
): Promise<ShieldPickCandidate> {
  if (!certs.length) {
    throw new Error(NO_CERT_MESSAGE);
  }
  if (!recipientCertFingerprint) return certs[0];
  for (const c of certs) {
    if (c.enc?.pem && (await pemDerSha256(c.enc.pem)) === recipientCertFingerprint) return c;
  }
  const names = certs.map((c) => c.displayName || c.container).join('、');
  throw new Error(
    // 不带证书指纹片段：对使用者它是噪音，换回原盾即可；哪个盾对哪个标，后台查得到
    `插错 U 盾：当前插入的是「${names}」，和投递本标时使用的不是同一个。` +
      '请换回投递本标时使用的 U 盾后重试',
  );
}

/** hex 串 → 二进制字节（加密产物上传/哈希统一走二进制——哈希口径与服务端实算一致） */
const hexToBytes = (h: string): Uint8Array =>
  Uint8Array.from((h.match(/.{2}/g) ?? []).map((x) => parseInt(x, 16)));

const utf8Hex = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');

const hexBytes = (h: string): number => h.length / 2;

/**
 * dual-v3 投标组装（附录 §5.C 投递数据流）：
 * 返回完整信封 + 上传资产清单 + 密封字段 + 承诺随机数。
 * 上传走注入的 deps.uploadOuter（默认不注入——由卡片层传 supplierApi 封装，便于测试替换）。
 */
export async function encryptAndUploadV3(
  projectId: string,
  files: V3FileInput[],
  fields: V3Fields,
  encCertPem: string,
  adapter: V3WrapAdapter,
  adminCert: { adminCertId: string; publicKey: string },
  deps: V3UploadDeps,
  context: { supplierId: string; submissionId: string; revision: number; signingBindingId: string; signingCertFingerprint: string },
  reuseNonce?: string,
): Promise<{
  envelope: DualV3Envelope;
  uploadedAssets: Array<{ role: V3Role; fileAssetId: string }>;
  sealedFields: DualV3SealedFields;
  fieldsCommit: string;
  nonceHex: string;
}> {
  assertSecureContext();
  const encCertFingerprint = await pemDerSha256(encCertPem);
  const engine = deps.cryptoEngine ?? getDefaultCryptoEngine();
  const uploadedAssets: Array<{ role: V3Role; fileAssetId: string }> = [];
  const entries: Partial<Record<V3Role, DualV3Envelope['files'][V3Role]>> = {};

  // ── 逐角色：DEK 主线程生成 → 引擎分块双层加密 → C_outer 暂存上传 ──
  for (const { role, file } of files) {
    // DEK 主线程生成（randomHex）：kself/kadmin 封装需要明文 hex——密钥材料
    // 只进引擎一次（worker 边界 postMessage 结构化克隆），绝不随密文往返
    const dekS = { keyHex: randomHex(16), ivHex: randomHex(16) };
    const dekA = { keyHex: randomHex(16), ivHex: randomHex(16) };
    // 分块一遍流过两层：C_inner 段即弃零驻留，三哈希/字节计数随流增量——
    // 哈希口径=二进制（真盾 E2E 实证：hex 字符串哈希 ≠ 服务端实算二进制哈希），
    // 引擎产物与旧 one-shot 路径逐字节一致（信封锚点不变）；deps.signal 透传
    // 第 5 参——取消时管线抛 CRYPTO_CANCELLED，本角色密文不入信封
    const res = await engine.encryptFile(file, dekS, dekA, deps.onProgress, deps.signal);

    const uploaded = await deps.uploadOuter(role, res.outerBlob, `${file.name}.outer`);
    if (uploaded.outerSha256 && uploaded.outerSha256 !== res.outerSha256) {
      throw new Error('上传后的文件与本地加密结果对不上（传输中损坏或没传完），请重新上传');
    }

    // kself=盾 P7 封装 DEK_S（供应商加密证书收件人）；kadmin=SM2 封装 DEK_A（管理方公钥+证书 id）
    const kself = {
      format: 'scca-pkcs7-base64' as const,
      recipientCertFingerprint: encCertFingerprint,
      value: await adapter.wrapKeyToEncCert(encCertPem, keyWrapJson(dekS)),
    };
    const kadmin = {
      format: 'sm2-c1c3c2-hex' as const,
      adminCertId: adminCert.adminCertId,
      value: sm2EncryptHex(adminCert.publicKey, utf8Hex(keyWrapJson(dekA))),
    };

    entries[role] = {
      assetId: uploaded.fileAssetId,
      plainSha256: res.plainSha256, plainBytes: res.plainBytes,
      innerSha256: res.innerSha256, innerBytes: res.innerBytes,
      outerSha256: uploaded.outerSha256 || res.outerSha256, outerBytes: uploaded.outerBytes || res.outerBlob.size,
      kself, kadmin,
    };
    uploadedAssets.push({ role, fileAssetId: uploaded.fileAssetId });
  }

  // ── sealedFields：canonical {fields, nonce} → SM4（DEK_F）→ 盾 P7 封装 DEK_F ──
  // Ruling（Task12 补）：cipher 须同时携带 nonce——供应商开标解密时从密文反解 nonce，
  // 方可回传 decrypt-upload 重验 fieldsCommit（服务端对 cipher 零知识，仅比对承诺）。
  // 补传（阶段2.5 T3）：复用原 nonce——fieldsCommit 与原版一致（服务端改价闸比对通过）
  const nonceHex = reuseNonce ?? randomHex(16);
  const dekF = { keyHex: randomHex(16), ivHex: randomHex(16) };
  const fieldsJson = canonicalJson({ fields, nonce: nonceHex });
  const cipherHex = sm4Encrypt(dekF.keyHex, dekF.ivHex, utf8Hex(fieldsJson));
  const sealedFields: DualV3SealedFields = {
    cipherFormat: 'sm4-cbc-pkcs7-hex',
    cipher: cipherHex,
    cipherSha256: await sha256Hex(hexToBytes(cipherHex)),
    cipherBytes: hexBytes(cipherHex),
    kself: {
      format: 'scca-pkcs7-base64',
      recipientCertFingerprint: encCertFingerprint,
      value: await adapter.wrapKeyToEncCert(encCertPem, keyWrapJson(dekF)),
    },
  };

  // ── fieldsCommit + 信封 ──
  const fieldsCommit = await computeV3FieldsCommit(fields, nonceHex);
  const envelope = buildV3Envelope({
    context: { projectId, ...context },
    files: entries,
    sealedFields,
    fieldsCommit,
  });

  return { envelope, uploadedAssets, sealedFields, fieldsCommit, nonceHex };
}

/** 信封 context revision 契约（C-1 复审修复）：信封声明的 revision = 服务端即将分配的
 *  新版本（当前 baseRevision + 1）——服务端 submitBidV3 按 ctx.revision === newRev 硬校验。
 *  baseRevision（CAS 基线）保持当前值不变。 */
export function nextRevisionContext(context: { supplierId: string; submissionId: string; revision: number; signingBindingId: string; signingCertFingerprint: string }) {
  return { ...context, revision: context.revision + 1 };
}

/** decrypt-upload P7 证明 canonical（Task12）——与服务端 Task9 构建逐字一致：
 *  plainSha256ByRole=各角色明文 sha256（诚实客户端==信封声明值），服务端验签即交叉比对。 */
export function buildDecryptProofCanonical(input: {
  openingSessionId: string;
  revision: number;
  plainSha256ByRole: Record<string, string>;
  fieldsCommit: string;
}): string {
  return canonicalJson({
    version: 1,
    purpose: 'decrypt-upload',
    openingSessionId: input.openingSessionId,
    revision: input.revision,
    plainSha256ByRole: input.plainSha256ByRole,
    fieldsCommit: input.fieldsCommit,
  });
}

/** 补传方盾复原（阶段2.5 T3）：盾 unwrapKey 得 DEK_F json → 解 sealedFields.cipher
 *  → {fields, nonce}。与 encryptAndUploadV3 密封侧闭环（单测互证）。 */
export async function unwrapSealedFields(
  dekJson: string,
  sealedFields: { cipher: string },
): Promise<{ fields: V3Fields; nonce: string }> {
  const dek = JSON.parse(dekJson) as { k: string; iv: string };
  const plainHex = sm4Decrypt(dek.k, dek.iv, sealedFields.cipher);
  const bytes = Uint8Array.from((plainHex.match(/.{2}/g) ?? []).map((h) => parseInt(h, 16)));
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { fields: V3Fields; nonce: string };
  return { fields: parsed.fields, nonce: parsed.nonce };
}
