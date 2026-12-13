import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveUploadTmpDir,
  createDiskUploadStorage,
  unlinkQuietly,
  cleanupStaleUploadTmpFiles,
} from './upload-tmp.util';

describe('upload-tmp.util', () => {
  const savedEnv = process.env.UPLOAD_TMP_DIR;
  let sandboxDir: string;

  beforeEach(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-tmp-util-spec-'));
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.UPLOAD_TMP_DIR;
    else process.env.UPLOAD_TMP_DIR = savedEnv;
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('resolveUploadTmpDir honors UPLOAD_TMP_DIR and auto-creates nested directories', () => {
    const target = path.join(sandboxDir, 'nested', 'tmp');
    process.env.UPLOAD_TMP_DIR = target;
    expect(fs.existsSync(target)).toBe(false);
    const resolved = resolveUploadTmpDir();
    expect(resolved).toBe(target);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('resolveUploadTmpDir falls back to <tmpdir>/water-erp-upload-tmp when env unset', () => {
    delete process.env.UPLOAD_TMP_DIR;
    const resolved = resolveUploadTmpDir();
    expect(resolved).toBe(path.join(os.tmpdir(), 'water-erp-upload-tmp'));
    expect(fs.existsSync(resolved)).toBe(true);
  });

  it('createDiskUploadStorage returns a multer StorageEngine', () => {
    process.env.UPLOAD_TMP_DIR = sandboxDir;
    const storage = createDiskUploadStorage();
    expect(typeof storage._handleFile).toBe('function');
    expect(typeof storage._removeFile).toBe('function');
  });

  it('unlinkQuietly removes existing files and ignores missing or null paths', async () => {
    const f = path.join(sandboxDir, 'to-delete.tmp');
    fs.writeFileSync(f, 'hello');
    expect(fs.existsSync(f)).toBe(true);

    await unlinkQuietly(f);
    expect(fs.existsSync(f)).toBe(false);

    // 不存在路径与空值均不抛错
    await expect(unlinkQuietly(f)).resolves.toBeUndefined();
    await expect(unlinkQuietly(null)).resolves.toBeUndefined();
    await expect(unlinkQuietly(undefined)).resolves.toBeUndefined();
  });

  it('cleanupStaleUploadTmpFiles removes only expired regular files and preserves fresh files & subdirs', async () => {
    const oldFile = path.join(sandboxDir, 'old.tmp');
    const freshFile = path.join(sandboxDir, 'fresh.tmp');
    const subDir = path.join(sandboxDir, 'subdir');
    fs.writeFileSync(oldFile, 'stale');
    fs.writeFileSync(freshFile, 'fresh');
    fs.mkdirSync(subDir);

    const oldTime = new Date(Date.now() - 10 * 3600 * 1000);
    fs.utimesSync(oldFile, oldTime, oldTime);
    fs.utimesSync(subDir, oldTime, oldTime);

    const removed = await cleanupStaleUploadTmpFiles(6 * 3600 * 1000, sandboxDir);
    expect(removed).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(subDir)).toBe(true);
  });
});
