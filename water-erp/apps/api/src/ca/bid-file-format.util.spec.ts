import { BadRequestException } from '@nestjs/common';
import {
  assertBidRoleFilenameAllowed,
  assertStagingFilenameNotArchive,
  extractFileExtension,
  stripOuterSuffix,
} from './bid-file-format.util';

describe('bid-file-format.util — 标书禁止压缩包与按角色格式校验', () => {
  it('stripOuterSuffix 剥离 .outer / .enc 尾缀（大小写不敏感）', () => {
    expect(stripOuterSuffix('完整标书.pdf.outer')).toBe('完整标书.pdf');
    expect(stripOuterSuffix('完整标书.ZIP.OUTER')).toBe('完整标书.ZIP');
    expect(stripOuterSuffix('老轨标书.rar.enc')).toBe('老轨标书.rar');
    expect(stripOuterSuffix('标书.pdf')).toBe('标书.pdf');
  });

  it('extractFileExtension 对无扩展名或隐藏文件返回 null', () => {
    expect(extractFileExtension('t.outer')).toBeNull();
    expect(extractFileExtension('.outer')).toBeNull();
    expect(extractFileExtension('a.PDF.outer')).toBe('pdf');
    expect(extractFileExtension('a.tar.gz.outer')).toBe('gz');
  });

  it.each(['标书.zip.outer', '标书.ZIP.outer', '标书.rar.outer', '标书.7z.outer', '标书.tar.gz.outer'])(
    'assertStagingFilenameNotArchive 拒收压缩包 %s → 400 BID_ARCHIVE_NOT_ALLOWED',
    (name) => {
      try {
        assertStagingFilenameNotArchive(name);
        fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(BadRequestException);
        expect((err as BadRequestException).getResponse()).toMatchObject({
          code: 'BID_ARCHIVE_NOT_ALLOWED',
        });
      }
    },
  );

  it.each(['标书.pdf.outer', '保证金.jpg.outer', '保证金.png.outer', 't.outer', '', undefined])(
    'assertStagingFilenameNotArchive 放行非压缩包与无后缀夹具 %s',
    (name) => {
      expect(() => assertStagingFilenameNotArchive(name)).not.toThrow();
    },
  );

  it('assertBidRoleFilenameAllowed：标书角色只许 PDF、保证金角色许 PDF/JPG/PNG、压缩包统一拒收', () => {
    expect(() => assertBidRoleFilenameAllowed('technical', '技术标.pdf.outer')).not.toThrow();
    expect(() => assertBidRoleFilenameAllowed('business', '商务标.PDF.outer')).not.toThrow();
    expect(() => assertBidRoleFilenameAllowed('coverLetter', '投标函.pdf.outer')).not.toThrow();
    expect(() => assertBidRoleFilenameAllowed('technical', 't.outer')).not.toThrow();
    expect(() => assertBidRoleFilenameAllowed('technical', undefined)).not.toThrow();

    expect(() => assertBidRoleFilenameAllowed('technical', '标书.zip.outer')).toThrow(BadRequestException);
    try {
      assertBidRoleFilenameAllowed('technical', '标书.docx.outer');
      fail('should have thrown');
    } catch (err) {
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'BID_FILE_TYPE_NOT_ALLOWED',
      });
    }

    expect(() => assertBidRoleFilenameAllowed('bond', '回单.jpg.outer')).not.toThrow();
    expect(() => assertBidRoleFilenameAllowed('bond', '回单.png.outer')).not.toThrow();
    expect(() => assertBidRoleFilenameAllowed('bond', '保函.pdf.outer')).not.toThrow();
    try {
      assertBidRoleFilenameAllowed('bond', '回单.rar.outer');
      fail('should have thrown');
    } catch (err) {
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'BID_ARCHIVE_NOT_ALLOWED',
      });
    }
    try {
      assertBidRoleFilenameAllowed('bond', '回单.docx.outer');
      fail('should have thrown');
    } catch (err) {
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: 'BID_FILE_TYPE_NOT_ALLOWED',
      });
    }
  });
});
