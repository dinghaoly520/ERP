import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BID_DOC_ACCEPT,
  BOND_DOC_ACCEPT,
  reuploadAcceptForRole,
  validateBidFileHeader,
  validateBidFileMeta,
  validateBidUploadFile,
} from "../bid-file-validation";
import { stripComments } from "./helpers/strip-comments";

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const ZIP_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const RAR_MAGIC = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
const JPG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_MB = 500;
const MAX_BYTES = MAX_MB * 1024 * 1024;

test("标书扩展名校验：放行 .pdf，拒收 .zip/.rar/.7z/.docx/.jpg 与超限文件", () => {
  assert.equal(validateBidFileMeta("bid", { name: "技术标.pdf", size: 1024 }, MAX_BYTES, MAX_MB), null);
  assert.equal(validateBidFileMeta("bid", { name: "技术标.PDF", size: 1024 }, MAX_BYTES, MAX_MB), null);

  for (const bad of ["标书.zip", "标书.ZIP", "标书.rar", "标书.7z", "标书.tar.gz"]) {
    const msg = validateBidFileMeta("bid", { name: bad, size: 1024 }, MAX_BYTES, MAX_MB);
    assert.ok(msg && msg.includes("压缩包"), `${bad} 应提示不支持压缩包`);
  }
  for (const bad of ["标书.docx", "标书.doc", "标书.jpg", "无后缀文件"]) {
    const msg = validateBidFileMeta("bid", { name: bad, size: 1024 }, MAX_BYTES, MAX_MB);
    assert.ok(msg && msg.includes("PDF"), `${bad} 应提示仅支持 PDF`);
  }
  assert.equal(
    validateBidFileMeta("bid", { name: "超大.pdf", size: MAX_BYTES + 1 }, MAX_BYTES, MAX_MB),
    `文件不能超过${MAX_MB}MB`,
  );
});

test("保证金凭证扩展名校验：放行 PDF/JPG/JPEG/PNG，拒收压缩包与 Office", () => {
  for (const ok of ["回单.pdf", "回单.jpg", "回单.jpeg", "回单.PNG"]) {
    assert.equal(validateBidFileMeta("bond", { name: ok, size: 1024 }, MAX_BYTES, MAX_MB), null);
  }
  assert.ok(validateBidFileMeta("bond", { name: "回单.zip", size: 1024 }, MAX_BYTES, MAX_MB)?.includes("压缩包"));
  assert.ok(validateBidFileMeta("bond", { name: "回单.docx", size: 1024 }, MAX_BYTES, MAX_MB)?.includes("PDF"));
});

test("文件头魔数校验：拦截改后缀为 .pdf 的 ZIP/RAR，放行真实 PDF（含前 1024 字节偏移/BOM）与保证金图片", () => {
  assert.equal(validateBidFileHeader("bid", PDF_MAGIC), null);
  assert.ok(validateBidFileHeader("bid", ZIP_MAGIC)?.includes("压缩包"));
  assert.ok(validateBidFileHeader("bid", RAR_MAGIC)?.includes("压缩包"));
  assert.ok(validateBidFileHeader("bid", JPG_MAGIC)?.includes("PDF"));

  // I-2：ISO 32000 允许 %PDF- 出现在文件前 1024 字节内（如 UTF-8 BOM 或打印/合并工具前导空行）
  const bomPdf = new Uint8Array([0xef, 0xbb, 0xbf, 0x0a, ...PDF_MAGIC]);
  assert.equal(validateBidFileHeader("bid", bomPdf), null);
  assert.equal(validateBidFileHeader("bond", bomPdf), null);

  const offset512Pdf = new Uint8Array(600);
  offset512Pdf.fill(0x20, 0, 512);
  offset512Pdf.set(PDF_MAGIC, 512);
  assert.equal(validateBidFileHeader("bid", offset512Pdf), null);

  // 未压缩存储模式的 ZIP 即使在第 40 字节内含 %PDF-，仍必须被字节 0 的 PK 魔数拦成压缩包
  const zipContainingPdf = new Uint8Array(128);
  zipContainingPdf.set(ZIP_MAGIC, 0);
  zipContainingPdf.set(PDF_MAGIC, 40);
  assert.ok(validateBidFileHeader("bid", zipContainingPdf)?.includes("压缩包"));

  assert.equal(validateBidFileHeader("bond", PDF_MAGIC), null);
  assert.equal(validateBidFileHeader("bond", JPG_MAGIC), null);
  assert.equal(validateBidFileHeader("bond", PNG_MAGIC), null);
  assert.ok(validateBidFileHeader("bond", ZIP_MAGIC)?.includes("压缩包"));
});

test("validateBidUploadFile 组合校验真实 File 对象（含前导偏移超过 16 字节但在 1024 字节内的合规 PDF）", async () => {
  const realPdf = new File([PDF_MAGIC], "完整标书.pdf", { type: "application/pdf" });
  const offsetPdfBytes = new Uint8Array(600);
  offsetPdfBytes.fill(0x20, 0, 200);
  offsetPdfBytes.set(PDF_MAGIC, 200);
  const offsetPdf = new File([offsetPdfBytes], "合并导出标书.pdf", { type: "application/pdf" });
  const tooFarPdfBytes = new Uint8Array(1200);
  tooFarPdfBytes.fill(0x20, 0, 1100);
  tooFarPdfBytes.set(PDF_MAGIC, 1100);
  const tooFarPdf = new File([tooFarPdfBytes], "超偏标书.pdf", { type: "application/pdf" });
  const fakePdf = new File([ZIP_MAGIC], "伪装标书.pdf", { type: "application/pdf" });
  const realZip = new File([ZIP_MAGIC], "完整标书.zip", { type: "application/zip" });
  const realJpg = new File([JPG_MAGIC], "保证金回单.jpg", { type: "image/jpeg" });

  assert.equal(await validateBidUploadFile("bid", realPdf, MAX_BYTES, MAX_MB), null);
  assert.equal(await validateBidUploadFile("bid", offsetPdf, MAX_BYTES, MAX_MB), null);
  assert.ok((await validateBidUploadFile("bid", tooFarPdf, MAX_BYTES, MAX_MB))?.includes("PDF"));
  assert.ok((await validateBidUploadFile("bid", fakePdf, MAX_BYTES, MAX_MB))?.includes("压缩包"));
  assert.ok((await validateBidUploadFile("bid", realZip, MAX_BYTES, MAX_MB))?.includes("压缩包"));
  assert.equal(await validateBidUploadFile("bond", realJpg, MAX_BYTES, MAX_MB), null);
});

test("补传卡按角色收窄 accept：标书角色仅 .pdf，保证金角色放行图片", () => {
  assert.equal(BID_DOC_ACCEPT, ".pdf");
  assert.equal(BOND_DOC_ACCEPT, ".pdf,.jpg,.jpeg,.png");
  assert.equal(reuploadAcceptForRole("technical"), ".pdf");
  assert.equal(reuploadAcceptForRole("business"), ".pdf");
  assert.equal(reuploadAcceptForRole("coverLetter"), ".pdf");
  assert.equal(reuploadAcceptForRole("bond"), ".pdf,.jpg,.jpeg,.png");
});

test("源码接线守卫：投递页与补传卡彻底移除 .zip/.rar 与 PDF/ZIP 文案并接入校验", () => {
  const submitCode = stripComments(
    readFileSync(new URL("../../app/(main)/bids/[id]/submit/page.tsx", import.meta.url), "utf8"),
  );
  const reuploadCode = stripComments(
    readFileSync(new URL("../../components/ca-bid-reupload-card.tsx", import.meta.url), "utf8"),
  );

  assert.ok(!submitCode.includes(".zip"), "投递页不得再出现 .zip");
  assert.ok(!submitCode.includes(".rar"), "投递页不得再出现 .rar");
  assert.ok(!submitCode.includes("PDF/ZIP"), "投递页文案不得再提 PDF/ZIP");
  assert.ok(submitCode.includes("validateBidUploadFile"), "投递页须调用 validateBidUploadFile 校验文件");
  assert.ok(submitCode.includes("BID_DOC_ACCEPT"), "投递页须绑定 BID_DOC_ACCEPT");

  assert.ok(!reuploadCode.includes(".zip"), "补传卡不得再出现 .zip");
  assert.ok(!reuploadCode.includes(".rar"), "补传卡不得再出现 .rar");
  assert.ok(reuploadCode.includes("reuploadAcceptForRole"), "补传卡须按角色收窄 accept");
});
