/** 可以被公告挂载收编的文件类目 */
export const ATTACHMENT_ASSET_CATEGORY = 'announcement';

/** FileAsset 上代表「被业务引用」的列表型关系（进 Prisma 的 _count） */
export const FILE_ASSET_LIST_REFERENCE_RELATIONS = ['announcementAttachments', 'bidDocuments', 'chatMessages', 'expertMemos'] as const;
/** 同上，一对一的关系（不进 _count，单独查） */
export const FILE_ASSET_SINGLE_REFERENCE_RELATIONS = ['archiveMeta'] as const;

export type AssetReferenceCounts = Record<
  (typeof FILE_ASSET_LIST_REFERENCE_RELATIONS)[number] | (typeof FILE_ASSET_SINGLE_REFERENCE_RELATIONS)[number],
  number
>;

/** 五个引用关系里任一不为 0 */
export function hasOtherReferences(referenceCounts: AssetReferenceCounts): boolean {
  return [...FILE_ASSET_LIST_REFERENCE_RELATIONS, ...FILE_ASSET_SINGLE_REFERENCE_RELATIONS].some((key) => (referenceCounts[key] ?? 0) > 0);
}

/** 文件能否被操作人挂到公告上：公告类目、本人上传、没有任何业务引用 */
export function isAssetAdoptable(
  asset: { category: string; uploaderId: string | null },
  referenceCounts: AssetReferenceCounts,
  operatorId: string,
): boolean {
  if (!operatorId) return false;
  if (asset.category !== ATTACHMENT_ASSET_CATEGORY) return false;
  if (asset.uploaderId !== operatorId) return false;
  return !hasOtherReferences(referenceCounts);
}
