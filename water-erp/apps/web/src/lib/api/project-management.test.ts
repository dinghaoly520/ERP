import test from "node:test";
import assert from "node:assert/strict";

import { buildProjectManagementCreatePayload, fetchProjectManagementList } from "./project-management";
import type { ExtractedAttachment } from "../types/project-management";

test("project management API uses the Next.js /api proxy by default", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await fetchProjectManagementList();
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requestedUrl, "/api/project-management");
});

const ATT = (id: string) => ({ id, fileName: "采购需求申请表.pdf", mimeType: "application/pdf", fileSize: 1024 });
const FIELDS = {
  requesterName: "张三", requesterDepartment: "采购中心", procurementTitle: "载荷映射",
  procurementMethod: "谈判采购" as const, procurementCategory: "货物", procurementOrganizationForm: "自行招标",
  budgetAmount: 10, isAnnualBudget: false, projectReason: "测试", supplierRequirements: "无", hasProcurementDemand: true,
};

test("建项目载荷：附件只带记录 id——存储键、文件名、类型、大小、上传人、创建人都不进载荷", () => {
  const payload = buildProjectManagementCreatePayload({
    ...FIELDS, demandAttachments: [ATT("stg-1"), ATT("stg-2")], initiationAttachments: [ATT("stg-3")],
  });
  assert.deepEqual(payload.demandAttachments, [{ attachmentId: "stg-1" }, { attachmentId: "stg-2" }]);
  assert.deepEqual(payload.initiationAttachments, [{ attachmentId: "stg-3" }]);
  const wire = JSON.stringify(payload);
  for (const key of ["objectKey", "fileName", "mimeType", "fileSize", "uploadedById", "createdById"]) {
    assert.ok(!wire.includes(`"${key}"`), `载荷里不该出现 ${key}`);
  }
});

test("建项目载荷：没有附件的一边不出现在载荷里", () => {
  const payload = buildProjectManagementCreatePayload({ ...FIELDS, hasProcurementDemand: false, initiationAttachments: [ATT("stg-3")] });
  assert.ok(!("demandAttachments" in payload));
  assert.deepEqual(payload.initiationAttachments, [{ attachmentId: "stg-3" }]);
});

test("建项目载荷：有一件附件拿不到 id（页面与接口版本不齐）→ 不出载荷，抛出带中文说明的错误", () => {
  // 只在运行时出现的状态，类型上写不出来：这一件故意按 ExtractedAttachment 断言
  const NO_ID = { fileName: "采购需求申请表.pdf", mimeType: "application/pdf", fileSize: 1024 } as ExtractedAttachment;
  assert.throws(
    () => buildProjectManagementCreatePayload({ ...FIELDS, demandAttachments: [ATT("stg-1"), NO_ID] }),
    /附件信息已失效，请重新上传/,
  );
});
