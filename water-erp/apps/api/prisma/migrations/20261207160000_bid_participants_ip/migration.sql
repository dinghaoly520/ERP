-- 投标情况三项操作记录供应商 IP（spec docs/superpowers/specs/2026-12-07-bid-participants-ip-design.md）
ALTER TABLE "BidDocumentAccess" ADD COLUMN "lastDownloadIp" TEXT;
ALTER TABLE "SupplierBidIntent" ADD COLUMN "confirmedIp" TEXT;
ALTER TABLE "SupplierBidSubmission" ADD COLUMN "submittedIp" TEXT;
