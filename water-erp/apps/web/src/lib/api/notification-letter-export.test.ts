import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exportNotificationLetter, type NotificationLetterDraft } from "./announcement";
import { stripComments } from "../__tests__/helpers/strip-comments";

/**
 * 中标通知书的落款（采购人）：制作弹窗的预览取项目归属公司，导出与发出的文档由服务端按项目
 * 归属公司解析——两边要对得上，前提是弹窗把项目编号带给接口、接口函数把它放进请求体。
 * 多家中标那一批只在弹窗里写了这一笔（调用处多传了一个接口函数并不接收的参数），
 * 参数在接口函数这一层就被丢掉，导出的文档落款仍是登录人公司。
 */

const draft: NotificationLetterDraft = {
  projectName: "测试项目",
  projectCode: "XM-2026-001",
  winnerName: "某施工单位",
  winnerPrice: "1000000",
  winnerPriceChinese: "壹佰万元整",
  contactName: "张三",
  contactPhone: "13800000000",
  contactEmail: "a@example.com",
  signatureDate: "2026-12-08",
  department: "",
  controlPrice: "",
  category: "",
  project: "",
  procurementMethod: "",
  remark: "",
};

test("导出中标通知书：带项目时请求体里带项目编号，不带项目时请求体只有草稿", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: unknown[] = [];
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(new Blob(["doc"]), {
      status: 200,
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "content-disposition": "attachment; filename*=UTF-8''%E4%B8%AD.docx",
      },
    });
  }) as typeof fetch;

  try {
    const withProject = await exportNotificationLetter(draft, { pmiProjectId: "pmi-1" });
    const withPaddedProject = await exportNotificationLetter(draft, { pmiProjectId: " pmi-2 " });
    const withEmpty = await exportNotificationLetter(draft, { pmiProjectId: "" });
    const withSpaces = await exportNotificationLetter(draft, { pmiProjectId: "   " });
    const withoutProject = await exportNotificationLetter(draft);
    assert.equal(withProject.blob.size, 3);
    assert.equal(withPaddedProject.blob.size, 3);
    assert.equal(withEmpty.blob.size, 3);
    assert.equal(withSpaces.blob.size, 3);
    assert.equal(withoutProject.blob.size, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(urls, Array(5).fill("/api/tender-write/export-notification"));
  assert.deepEqual(bodies, [
    { ...draft, pmiProjectId: "pmi-1" },
    { ...draft, pmiProjectId: "pmi-2" },
    draft,
    draft,
    draft,
  ]);
});

const dialog = stripComments(
  readFileSync(new URL("../../components/tender-write/notification-letter-dialog.tsx", import.meta.url), "utf8"),
);
const awardMaker = stripComments(
  readFileSync(new URL("../../components/projects/award-file-maker.tsx", import.meta.url), "utf8"),
);

test("通知书弹窗：导出与发出（含批量逐家生成）三处调用都把当前项目的编号带给接口", () => {
  // 提取正则认一层嵌套括号（2026-12-21：调用首位参数可为 withLetterFallbacks(draft)）
  const calls = dialog.match(/exportNotificationLetter\((?:[^();]|\([^();]*\))*\)/g) ?? [];
  assert.equal(calls.length, 3, "弹窗里调接口函数的地方是三处（导出、发出前生成文档、批量连发逐家生成）");
  for (const call of calls) {
    assert.match(call, /\{\s*pmiProjectId:\s*project\?\.id\s*\|\|\s*undefined\s*\}/, `这一处没带项目编号：${call}`);
  }
});

test("通知书弹窗：预览的落款与导出用的是同一个项目（预览取它的归属公司，导出带它的编号），且调用方传入完整项目对象", () => {
  // 预览的落款：项目归属公司优先，没有项目用登录人公司——与服务端的取值顺序相同
  assert.ok(
    dialog.includes("companyName={(project as ProjectManagementItem | null)?.companyName?.trim() || companyName || undefined}"),
  );
  // 「没有项目时用登录人公司」这个兜底值来自登录人账号
  assert.ok(dialog.includes("setCompanyName(u.company?.trim() || null)"));
  // prop 类型只收完整项目对象，不接受仅含 { id } 的残缺对象（否则预览与导出落款会错开）
  assert.doesNotMatch(dialog, /project\?:\s*ProjectManagementItem\s*\|\s*\{\s*id:\s*string\s*\}/);
  // 项目制作入口确实把完整的 project 传进弹窗
  assert.match(awardMaker, /<NotificationLetterDialog[\s\S]*?\bproject=\{project\}/);
});
