import { Prisma } from '@prisma/client';
import {
  ATTACHMENT_ASSET_CATEGORY,
  FILE_ASSET_LIST_REFERENCE_RELATIONS,
  FILE_ASSET_SINGLE_REFERENCE_RELATIONS,
  hasOtherReferences,
  isAssetAdoptable,
} from './attachment-adoption.util';

const NONE = { announcementAttachments: 0, bidDocuments: 0, chatMessages: 0, expertMemos: 0, archiveMeta: 0 };

describe('isAssetAdoptable / hasOtherReferences（审计第 5 处）', () => {
  it('公告类目、本人上传、没有任何引用 → 可以挂载', () => {
    expect(isAssetAdoptable({ category: 'announcement', uploaderId: 'u-1' }, NONE, 'u-1')).toBe(true);
  });

  it.each([
    ['别的类目（证据件）', { category: 'bid_evaluation_handover', uploaderId: 'u-1' }, {}],
    ['别的类目（服务端密封的通用上传）', { category: 'general', uploaderId: 'u-1' }, {}],
    ['他人上传', { category: 'announcement', uploaderId: 'u-2' }, {}],
    ['没有上传人', { category: 'announcement', uploaderId: null }, {}],
    ['已被公告挂载引用', { category: 'announcement', uploaderId: 'u-1' }, { announcementAttachments: 1 }],
    ['已被招标文件引用', { category: 'announcement', uploaderId: 'u-1' }, { bidDocuments: 1 }],
    ['已被聊天消息引用', { category: 'announcement', uploaderId: 'u-1' }, { chatMessages: 1 }],
    ['已被专家备忘引用', { category: 'announcement', uploaderId: 'u-1' }, { expertMemos: 1 }],
    ['已有归档记录', { category: 'announcement', uploaderId: 'u-1' }, { archiveMeta: 1 }],
  ])('%s → 不能挂载', (_name, asset, refs) => {
    expect(isAssetAdoptable(asset as never, { ...NONE, ...refs } as never, 'u-1')).toBe(false);
  });

  it('操作人缺失时一律不能挂载（哪怕文件记录也没有上传人）', () => {
    expect(isAssetAdoptable({ category: 'announcement', uploaderId: null }, NONE, '')).toBe(false);
  });

  it('hasOtherReferences：五个引用关系任一不为 0 即为真', () => {
    expect(hasOtherReferences(NONE)).toBe(false);
    for (const key of [...FILE_ASSET_LIST_REFERENCE_RELATIONS, ...FILE_ASSET_SINGLE_REFERENCE_RELATIONS]) {
      expect(hasOtherReferences({ ...NONE, [key]: 1 })).toBe(true);
    }
  });

  it('类目名是固定常量', () => {
    expect(ATTACHMENT_ASSET_CATEGORY).toBe('announcement');
  });
});

/**
 * 守卫：FileAsset 上新增关系字段时这里先红——那时必须回到 attachment-adoption.util.ts 登记，
 * 并在 AnnouncementAttachmentService.countReferences 的查询里补上，否则新关系引用着的文件会被当成「没人用」。
 * 读的是 Prisma 生成客户端自带的模型元数据（关系字段在元数据里的 kind 是 'object'）。
 */
describe('FileAsset 引用关系登记的守卫', () => {
  const relations = Prisma.dmmf.datamodel.models.find((m) => m.name === 'FileAsset')!.fields.filter((f) => f.kind === 'object');

  it('列表型关系与登记的一致', () => {
    expect(relations.filter((f) => f.isList).map((f) => f.name).sort())
      .toEqual([...FILE_ASSET_LIST_REFERENCE_RELATIONS].sort());
  });

  it('一对一关系除上传人外只有归档记录，且已登记', () => {
    expect(relations.filter((f) => !f.isList).map((f) => f.name).sort())
      .toEqual(['uploader', ...FILE_ASSET_SINGLE_REFERENCE_RELATIONS].sort());
  });
});
