import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import multer = require('multer');

const DEFAULT_TMP_SUBDIR = 'water-erp-upload-tmp';
const DEFAULT_STALE_MAX_AGE_MS = 6 * 3600 * 1000;

/**
 * 解析并确保大文件上传专属临时目录存在。
 * 可经 `UPLOAD_TMP_DIR` 覆盖，缺省落系统临时目录下的 `water-erp-upload-tmp`。
 */
export function resolveUploadTmpDir(): string {
  const raw = process.env.UPLOAD_TMP_DIR?.trim();
  const dir = raw || path.join(os.tmpdir(), DEFAULT_TMP_SUBDIR);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 为大文件上传端点（投标密文暂存、开标解密回传）构造落盘 Multer 存储引擎，
 * 避免 20×500MB 并发上传将整文件驻留在 Node.js Buffer 内存中引发 OOM。
 */
export function createDiskUploadStorage(): multer.StorageEngine {
  return multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, resolveUploadTmpDir());
      } catch (err) {
        cb(err as Error, '');
      }
    },
    filename: (_req, _file, cb) => {
      cb(null, `${Date.now()}-${randomUUID()}.tmp`);
    },
  });
}

/**
 * 静默清理单个上传临时文件（用于请求结束的 finally 块，不掩盖业务异常）。
 */
export async function unlinkQuietly(filePath?: string | null): Promise<void> {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // 文件已不存在或清理失败时不阻断主流程，由启动清扫兜底
  }
}

/**
 * 清理专属临时目录中超过 maxAgeMs（默认 6h）的孤儿常规文件（不递归子目录，异常静默）。
 */
export async function cleanupStaleUploadTmpFiles(
  maxAgeMs = DEFAULT_STALE_MAX_AGE_MS,
  dir?: string,
): Promise<number> {
  const targetDir = dir ?? resolveUploadTmpDir();
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(targetDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(targetDir, entry.name);
    try {
      const stat = await fs.promises.stat(fullPath);
      if (stat.mtimeMs < cutoff) {
        await fs.promises.unlink(fullPath);
        removed += 1;
      }
    } catch {
      // 并发删除或权限异常时跳过，继续清扫其余文件
    }
  }
  return removed;
}
