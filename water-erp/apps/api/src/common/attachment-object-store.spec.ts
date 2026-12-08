/**
 * attachment-object-store 单测——PMI 附件双轨制共享工具。
 * 设计：docs/superpowers/specs/2026-11-20-pmi-attachment-dual-track-design.md
 *
 * 覆盖（计划 Task 1 五用例 + Review Focus #1/#2/#4）：
 *   1. 本地命中 → 返回本地 buffer，不触 MinIO（MinIO 宕机时本地读不受影响）
 *   2. 本地 miss + MinIO 命中 → 聚流返 buffer（键用 uploads/... 形态覆盖混轨 objectKey）
 *   3. 本地 miss + NoSuchKey → null 不抛
 *   4. 本地 miss + 非 NoSuchKey 网络错 → null 不抛 + warn
 *   5. writeAttachmentCopy 失败返 false 不抛 / 成功返 true；removeAttachmentCopy 吞错
 */
import { Logger } from '@nestjs/common';
import { Readable } from 'node:stream';

jest.mock('../upload/minio.client', () => ({
  MINIO_BUCKET: 'water-erp-test',
  minioClient: {
    getObject: jest.fn(),
    putObject: jest.fn(),
    removeObject: jest.fn(),
  },
}));

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual('node:fs/promises');
  return {
    ...actual,
    stat: jest.fn(),
    readFile: jest.fn(),
    unlink: jest.fn(),
  };
});

import { stat, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MINIO_BUCKET, minioClient } from '../upload/minio.client';
import {
  readAttachmentBuffer,
  removeAttachmentCopy,
  removeAttachmentFiles,
  writeAttachmentCopy,
} from './attachment-object-store';

const mockedStat = stat as jest.Mock;
const mockedReadFile = readFile as jest.Mock;
const mockedUnlink = unlink as jest.Mock;
const mockedGetObject = minioClient.getObject as jest.Mock;
const mockedPutObject = minioClient.putObject as jest.Mock;
const mockedRemoveObject = minioClient.removeObject as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('readAttachmentBuffer', () => {
  it('本地命中 → 返回本地 buffer 且不调 minioClient.getObject', async () => {
    mockedStat.mockResolvedValue({ isFile: () => true });
    mockedReadFile.mockResolvedValue(Buffer.from('local-bytes'));

    const buf = await readAttachmentBuffer('project-management/123-a-测试.pdf');

    expect(buf?.toString()).toBe('local-bytes');
    expect(mockedGetObject).not.toHaveBeenCalled();
  });

  it('本地 miss + MinIO 命中 → 聚流返回 buffer（混轨 uploads/ 键形态）', async () => {
    mockedStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockedGetObject.mockResolvedValue(Readable.from([Buffer.from('minio-'), Buffer.from('bytes')]));

    const buf = await readAttachmentBuffer('uploads/2026-11-20/x.pdf');

    expect(buf?.toString()).toBe('minio-bytes');
    expect(mockedGetObject).toHaveBeenCalledWith('water-erp-test', 'uploads/2026-11-20/x.pdf');
  });

  it('本地 miss + getObject 抛 NoSuchKey → 返回 null 不抛', async () => {
    mockedStat.mockResolvedValue(null);
    mockedGetObject.mockRejectedValue(Object.assign(new Error('The specified key does not exist'), { code: 'NoSuchKey' }));

    await expect(readAttachmentBuffer('project-management/gone.pdf')).resolves.toBeNull();
  });

  it('本地 miss + getObject 抛网络错（无 code）→ 返回 null 不抛且告警', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    mockedStat.mockResolvedValue(null);
    mockedGetObject.mockRejectedValue(new Error('connect ECONNREFUSED 1.2.3.4:443'));

    await expect(readAttachmentBuffer('project-management/neterr.pdf')).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('writeAttachmentCopy / removeAttachmentCopy', () => {
  it('putObject 成功 → true；失败 → false 不抛；removeObject 失败 → 静默 resolve', async () => {
    mockedPutObject.mockResolvedValue(undefined);
    await expect(
      writeAttachmentCopy('project-management/1-a-x.pdf', Buffer.from('x'), 'application/pdf'),
    ).resolves.toBe(true);
    expect(mockedPutObject).toHaveBeenCalledWith(
      'water-erp-test',
      'project-management/1-a-x.pdf',
      Buffer.from('x'),
      1,
      { 'Content-Type': 'application/pdf' },
    );

    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    mockedPutObject.mockRejectedValue(new Error('MinIO down'));
    await expect(
      writeAttachmentCopy('project-management/1-a-x.pdf', Buffer.from('x'), 'application/pdf'),
    ).resolves.toBe(false);

    mockedRemoveObject.mockRejectedValue(new Error('MinIO down'));
    await expect(removeAttachmentCopy('project-management/1-a-x.pdf')).resolves.toBeUndefined();
    warnSpy.mockRestore();
  });
});

describe('readAttachmentBuffer — I-1 键校验（2026-11-23 增量审查：路径越界公开披露链）', () => {
  it("objectKey 含 .. 段（路径穿越）→ 400 INVALID_OBJECT_KEY，不触任何存储", async () => {
    await expect(readAttachmentBuffer('../../../../etc/passwd'))
      .rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    expect(mockedGetObject).not.toHaveBeenCalled();
    expect(mockedReadFile).not.toHaveBeenCalled();
  });

  it('绝对路径 objectKey → 400（resolve 恒出 uploads 根）', async () => {
    await expect(readAttachmentBuffer('/etc/passwd'))
      .rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    expect(mockedGetObject).not.toHaveBeenCalled();
  });

  it('中段 .. 同样拒绝（a/../../b）', async () => {
    await expect(readAttachmentBuffer('project-management/../../secret'))
      .rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    expect(mockedGetObject).not.toHaveBeenCalled();
  });
});

// 拒绝路径会打真实警告：接住它，既不让输出变脏，也让「拒绝必须留痕」有处可查
let storeWarnSpy: jest.SpyInstance;
beforeEach(() => {
  storeWarnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { storeWarnSpy.mockRestore(); });

describe('白名单前缀（审计第 2 处 N3-3：桶内任意对象不可经附件键读出）', () => {
  it.each(['/proc/self/environ', 'knowledge/x', 'operation-log-archive/2026_11.jsonl.gz', '.data/admin-keystore/k1'])(
    'readAttachmentBuffer(%s)：本地与 MinIO 都不碰，400 INVALID_OBJECT_KEY', async (key) => {
      await expect(readAttachmentBuffer(key)).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
      expect(mockedReadFile).not.toHaveBeenCalled();
      expect(mockedGetObject).not.toHaveBeenCalled();
    });
});

describe('removeAttachmentFiles（审计第 2 处 N3-2：删附件不可删任意文件、任意对象）', () => {
  beforeEach(() => {
    mockedUnlink.mockReset();
    mockedUnlink.mockResolvedValue(undefined); // 工厂桩默认返回 undefined，而被测代码要往它的返回值上接 .catch
  });

  it('项目管理自己的键：本地文件经解析器定位后删除，MinIO 副本一并删除', async () => {
    await removeAttachmentFiles('project-management/1-a-x.pdf');
    expect(mockedUnlink).toHaveBeenCalledWith(resolve(process.cwd(), 'uploads/project-management/1-a-x.pdf'));
    expect(mockedRemoveObject).toHaveBeenCalledWith(MINIO_BUCKET, 'project-management/1-a-x.pdf');
  });

  it('通用上传的 uploads/ 键：本地照解析器去找，MinIO 对象不删', async () => {
    await removeAttachmentFiles('uploads/2026-12-02/0123456789abcdef.pdf');
    expect(mockedUnlink).toHaveBeenCalledWith(resolve(process.cwd(), 'uploads/uploads/2026-12-02/0123456789abcdef.pdf'));
    expect(mockedRemoveObject).not.toHaveBeenCalled();
  });

  it.each(['../../.env', 'knowledge/x', '.data/admin-keystore/k1'])('键 %s 不在白名单：任何文件都不碰，也不抛', async (key) => {
    await expect(removeAttachmentFiles(key)).resolves.toBeUndefined();
    expect(mockedUnlink).not.toHaveBeenCalled();
    expect(mockedRemoveObject).not.toHaveBeenCalled();
  });

  it('白名单外的键被拒绝时留一条警告，键经转义、不带回车', async () => {
    await removeAttachmentFiles('../../x\nFORGED log line');
    expect(storeWarnSpy).toHaveBeenCalledTimes(1);
    const line = String(storeWarnSpy.mock.calls[0][0]);
    expect(line).toContain('[ATTACHMENT_STORE]');
    expect(line).not.toContain('\n');
  });

  it('本地文件已经不在：不抛，MinIO 副本照删', async () => {
    mockedUnlink.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    await expect(removeAttachmentFiles('project-management/1-a-x.pdf')).resolves.toBeUndefined();
    expect(mockedRemoveObject).toHaveBeenCalledWith(MINIO_BUCKET, 'project-management/1-a-x.pdf');
  });

  it('removeAttachmentCopy 与 writeAttachmentCopy：白名单外的键不删也不写（写返回 false）', async () => {
    await removeAttachmentCopy('operation-log-archive/2026_11.jsonl.gz');
    await removeAttachmentCopy('uploads/2026-12-02/a.pdf');
    await expect(writeAttachmentCopy('knowledge/x', Buffer.from('x'), 'text/plain')).resolves.toBe(false);
    expect(mockedRemoveObject).not.toHaveBeenCalled();
    expect(mockedPutObject).not.toHaveBeenCalled();
    // 三次各留一条警告（拒绝必须留痕）
    expect(storeWarnSpy).toHaveBeenCalledTimes(3);
  });
});
