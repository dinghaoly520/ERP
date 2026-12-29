-- CreateTable
CREATE TABLE "MonitorCamera" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "passwordEnc" TEXT NOT NULL,
    "channelMain" INTEGER NOT NULL DEFAULT 101,
    "channelSub" INTEGER NOT NULL DEFAULT 102,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MonitorCamera_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MonitorAccessToken" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastViewAt" TIMESTAMP(3),
    "viewCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MonitorAccessToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MonitorAccessLog" (
    "id" TEXT NOT NULL,
    "tokenId" TEXT NOT NULL,
    "cameraId" TEXT,
    "action" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "ua" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MonitorAccessLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MonitorAccessToken_tokenHash_key" ON "MonitorAccessToken"("tokenHash");

-- CreateIndex
CREATE INDEX "MonitorAccessLog_tokenId_createdAt_idx" ON "MonitorAccessLog"("tokenId", "createdAt");

