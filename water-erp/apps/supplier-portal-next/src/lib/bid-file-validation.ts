export const BID_DOC_ACCEPT = ".pdf";
export const BOND_DOC_ACCEPT = ".pdf,.jpg,.jpeg,.png";

const ARCHIVE_EXTENSIONS = new Set(["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"]);
const BOND_EXTENSIONS = new Set(["pdf", "jpg", "jpeg", "png"]);
/** ISO 32000（PDF 规范）允许 %PDF- 头部出现在文件前 1024 字节内（兼容 UTF-8 BOM 或打印/合并工具前导空行） */
const PDF_HEADER_SCAN_BYTES = 1024;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

function extOf(name: string): string | null {
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  return trimmed.slice(dot + 1).toLowerCase();
}

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  if (bytes.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

function containsSignatureWithin(bytes: Uint8Array, sig: number[], maxBytes: number): boolean {
  const limit = Math.min(bytes.length, maxBytes) - sig.length;
  for (let offset = 0; offset <= limit; offset++) {
    let matched = true;
    for (let i = 0; i < sig.length; i++) {
      if (bytes[offset + i] !== sig[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** 开标期补传文件框的 accept 过滤（保证金支持 PDF/图片，标书角色仅 PDF） */
export function reuploadAcceptForRole(role: string): string {
  return role === "bond" ? BOND_DOC_ACCEPT : BID_DOC_ACCEPT;
}

/** 校验文件名扩展名与大小，合规返回 null，否则返回面向用户的中文提示 */
export function validateBidFileMeta(
  kind: "bid" | "bond",
  file: { name: string; size: number },
  maxBytes: number,
  maxMB: number,
): string | null {
  if (file.size > maxBytes) return `文件不能超过${maxMB}MB`;
  const ext = extOf(file.name);
  if (ext && ARCHIVE_EXTENSIONS.has(ext)) {
    return kind === "bond"
      ? "保证金凭证不支持压缩包格式，请上传 PDF、JPG 或 PNG 文件"
      : "标书文件不支持压缩包格式，请上传 PDF 文件";
  }
  if (kind === "bond") {
    if (!ext || !BOND_EXTENSIONS.has(ext)) {
      return "保证金凭证仅支持 PDF、JPG、PNG 格式";
    }
    return null;
  }
  if (ext !== "pdf") {
    return "标书文件仅支持 PDF 格式，请将文件转为 PDF 后重新上传";
  }
  return null;
}

/** 校验文件头魔数（先判字节 0 压缩包魔数防未压缩 ZIP 内嵌 PDF 绕过，再按 PDF 规范扫描前 1024 字节 %PDF-） */
export function validateBidFileHeader(kind: "bid" | "bond", header: Uint8Array): string | null {
  const isArchive =
    startsWith(header, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(header, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(header, [0x50, 0x4b, 0x07, 0x08]) ||
    startsWith(header, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) ||
    startsWith(header, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) ||
    startsWith(header, [0x1f, 0x8b]);

  if (isArchive) {
    return kind === "bond"
      ? "文件内容为压缩包，请上传真实的 PDF、JPG 或 PNG 凭证"
      : "文件内容为压缩包，标书仅支持 PDF 格式，请上传真实 PDF 文件";
  }
  const isPdf = containsSignatureWithin(header, PDF_SIGNATURE, PDF_HEADER_SCAN_BYTES);
  const isJpg = startsWith(header, [0xff, 0xd8, 0xff]);
  const isPng = startsWith(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (kind === "bond") {
    return isPdf || isJpg || isPng ? null : "文件内容与允许格式不符，请上传有效的 PDF、JPG 或 PNG 凭证";
  }
  return isPdf ? null : "文件内容不是有效的 PDF，请重新导出为 PDF 后上传";
}

/** 投递页文件暂存前校验（仅读前 1024 字节核对魔数，大文件秒级完成） */
export async function validateBidUploadFile(
  kind: "bid" | "bond",
  file: File,
  maxBytes: number,
  maxMB: number,
): Promise<string | null> {
  const metaErr = validateBidFileMeta(kind, file, maxBytes, maxMB);
  if (metaErr) return metaErr;
  try {
    const header = new Uint8Array(await file.slice(0, PDF_HEADER_SCAN_BYTES).arrayBuffer());
    return validateBidFileHeader(kind, header);
  } catch {
    return "无法读取所选文件，请重新选择";
  }
}
