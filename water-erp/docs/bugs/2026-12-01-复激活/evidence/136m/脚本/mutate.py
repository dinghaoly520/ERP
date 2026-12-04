#!/usr/bin/env python3
"""136m mutation self-check in isolated /tmp/136m/mut-mirror (never touches worktree)."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

WT = Path('/home/asus/桌面/ERP/.worktrees/136m-close-dual-v2')
MAIN_WE = Path('/home/asus/桌面/ERP/water-erp')
MIRROR = Path('/tmp/136m/mut-mirror')
API_DIR = MIRROR / 'water-erp/apps/api'

# Clean previous mirror safely (unlink symlinks first)
if MIRROR.exists():
    for rel in [
        'water-erp/node_modules',
        'water-erp/apps/api/node_modules',
        'water-erp/packages/shared/dist',
        'water-erp/packages/config/dist',
        'water-erp/packages/client/dist',
        'water-erp/packages/ukey/dist',
        'water-erp/packages/shared/node_modules',
        'water-erp/packages/config/node_modules',
        'water-erp/packages/client/node_modules',
        'water-erp/packages/ukey/node_modules',
    ]:
        p = MIRROR / rel
        if p.is_symlink():
            p.unlink()
    shutil.rmtree(MIRROR)

MIRROR.mkdir(parents=True)
# Extract HEAD commit cleanly via git archive
tar = subprocess.run(
    ['git', '--no-optional-locks', '-C', str(WT), 'archive', 'HEAD'],
    check=True, stdout=subprocess.PIPE,
)
subprocess.run(['tar', '-xf', '-', '-C', str(MIRROR)], input=tar.stdout, check=True)

# Wire read-only symlinks for node_modules & package dists (from WT where @water-erp/shared dist is fresh)
(MIRROR / 'water-erp/node_modules').symlink_to(MAIN_WE / 'node_modules')
(MIRROR / 'water-erp/apps/api/node_modules').symlink_to(WT / 'water-erp/apps/api/node_modules')
for pkg in ['shared', 'config', 'client', 'ukey']:
    (MIRROR / f'water-erp/packages/{pkg}/dist').symlink_to(WT / f'water-erp/packages/{pkg}/dist')
    nm = WT / f'water-erp/packages/{pkg}/node_modules'
    if nm.exists():
        (MIRROR / f'water-erp/packages/{pkg}/node_modules').symlink_to(nm)
(API_DIR / 'uploads').mkdir(parents=True, exist_ok=True)
env_src = MAIN_WE / 'apps/api/.env'
if env_src.exists():
    shutil.copy2(env_src, API_DIR / '.env')

CA_FILE = API_DIR / 'src/ca/ca-binding.controller.ts'
SP_FILE = API_DIR / 'src/supplier-portal/supplier-portal.service.ts'
ORIG_CA = CA_FILE.read_text(encoding='utf-8')
ORIG_SP = SP_FILE.read_text(encoding='utf-8')

JEST_BIN = str(API_DIR / 'node_modules/.bin/jest')


def run_specs(specs: list[str]) -> tuple[int, list[str], list[str]]:
    out_json = '/tmp/136m/jest-mut.json'
    if os.path.exists(out_json):
        os.unlink(out_json)
    cmd = [
        JEST_BIN, '--runInBand', '--json', f'--outputFile={out_json}',
        '--testPathPatterns=' + '|'.join(specs),
    ]
    res = subprocess.run(cmd, cwd=str(API_DIR), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    failed_names: list[str] = []
    suite_errors: list[str] = []
    if os.path.exists(out_json):
        data = json.loads(Path(out_json).read_text(encoding='utf-8'))
        for sr in data.get('testResults', []):
            if sr.get('status') == 'failed':
                if not sr.get('assertionResults'):
                    suite_errors.append(sr.get('message', '')[:200])
                for ar in sr.get('assertionResults', []):
                    if ar.get('status') == 'failed':
                        failed_names.append(ar.get('fullName', ar.get('title', '')))
    return res.returncode, failed_names, suite_errors


# Verify mirror baseline first
rc0, fn0, se0 = run_specs([
    'src/ca/ca-binding.controller.spec.ts',
    'src/ca/ca-v3-submit.spec.ts',
    'src/supplier-portal/supplier-portal.service.spec.ts',
    'src/common/filters/exception-copy.spec.ts',
])
assert rc0 == 0 and not fn0 and not se0, f'Baseline failed: rc={rc0} fn={fn0} se={se0}'
print('BASELINE PASS (4 specs)')

MUTANTS = [
    # (id, target_file, old, new, specs, expect_kill)
    ('M01_cap_restore_v2', CA_FILE,
     "const PLATFORM_ENVELOPE_VERSIONS = ['dual-v3'];",
     "const PLATFORM_ENVELOPE_VERSIONS = ['dual-v2', 'dual-v3'];",
     ['src/ca/ca-binding.controller.spec.ts'], True),
    ('M02_cap_empty', CA_FILE,
     "const PLATFORM_ENVELOPE_VERSIONS = ['dual-v3'];",
     "const PLATFORM_ENVELOPE_VERSIONS: string[] = [];",
     ['src/ca/ca-binding.controller.spec.ts'], True),
    ('M03_cap_only_v2', CA_FILE,
     "const PLATFORM_ENVELOPE_VERSIONS = ['dual-v3'];",
     "const PLATFORM_ENVELOPE_VERSIONS = ['dual-v2'];",
     ['src/ca/ca-binding.controller.spec.ts'], True),
    ('M04_cap_binding_gated', CA_FILE,
     "allowedEnvelopeVersions: PLATFORM_ENVELOPE_VERSIONS,\n    };",
     "allowedEnvelopeVersions: isCa ? PLATFORM_ENVELOPE_VERSIONS : [],\n    };",
     ['src/ca/ca-binding.controller.spec.ts'], True),
    ('M05_cap_nouser_v2', CA_FILE,
     "if (!userId) return { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: PLATFORM_ENVELOPE_VERSIONS };",
     "if (!userId) return { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: ['dual-v2', 'dual-v3'] };",
     ['src/ca/ca-binding.controller.spec.ts'], True),
    ('M06_cap_nosupplier_v2', CA_FILE,
     "if (!supplier) return { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: PLATFORM_ENVELOPE_VERSIONS };",
     "if (!supplier) return { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: ['dual-v2', 'dual-v3'] };",
     ['src/ca/ca-binding.controller.spec.ts'], True),
    ('M07_submit_reopen_v2', SP_FILE,
     "    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "    if (data.envelope?.version === 'dual-v2') return { id: 'bypass', status: 'submitted' } as any;\n    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M08_submit_reopen_by_env', SP_FILE,
     "    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "    if (process.env.BID_DUAL_ENVELOPE === 'true' && data.envelope?.version === 'dual-v2') return { id: 'bypass', status: 'submitted' } as any;\n    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M09_submit_wrong_code', SP_FILE,
     "      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',\n      code: 'LEGACY_TRACK_CLOSED',",
     "      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',\n      code: 'OLD_TRACK_CLOSED',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M10_submit_old_wording', SP_FILE,
     "      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "      error: '原投递方式（平台代解密）已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M11_submit_leak_dual_v2_copy', SP_FILE,
     "      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "      error: 'dual-v2 投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts', 'src/common/filters/exception-copy.spec.ts'], True),
    ('M12_v3_missing_signP7', SP_FILE,
     "if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {",
     "if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64') {",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M13_v3_missing_opId', SP_FILE,
     "if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {",
     "if (data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M14_v3_missing_sigFormat', SP_FILE,
     "if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {",
     "if (data.operationId && data.signP7) {",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M15_v3_broken_dispatch', SP_FILE,
     "if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {",
     "if (false && data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M16_side_effect_admin_cert', SP_FILE,
     "    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "    await this.prisma.adminEncryptionCert.findFirst({ where: { active: true } });\n    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M17_side_effect_supplier_cert', SP_FILE,
     "    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "    await this.prisma.supplierCert.findFirst({ where: { supplierId } });\n    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M18_draft_pick_envelope', SP_FILE,
     "    fileHash: data.fileHash,\n    signature: data.signature,\n  };",
     "    fileHash: data.fileHash,\n    signature: data.signature,\n    envelope: (data.envelope ?? undefined) as any,\n  };",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M19_draft_pick_envelopeVersion', SP_FILE,
     "    fileHash: data.fileHash,\n    signature: data.signature,\n  };",
     "    fileHash: data.fileHash,\n    signature: data.signature,\n    envelopeVersion: data.envelope?.version ?? undefined,\n  };",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M20_dead_pdf_msg_const', SP_FILE,
     "/** 供应商投标提交/草稿共用的可持久化字段 */",
     "export const BID_FILE_MUST_BE_PDF_MSG = (r: string) => r;\n/** 供应商投标提交/草稿共用的可持久化字段 */",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M21_dead_encryptBuffer_import', SP_FILE,
     "import { decryptBuffer, streamToBuffer } from '../announcement/bid-document.crypto';",
     "import { encryptBuffer, decryptBuffer, streamToBuffer } from '../announcement/bid-document.crypto';\nvoid encryptBuffer;",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M22_dead_wrapKey_import', SP_FILE,
     "import { unwrapKey, isWrappedKey } from '../common/crypto/envelope-crypto';",
     "import { wrapKey, unwrapKey, isWrappedKey } from '../common/crypto/envelope-crypto';\nvoid wrapKey;",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M23_control_comment_only', SP_FILE,
     "/** 供应商投标提交/草稿共用的可持久化字段 */",
     "// 历史说明：BID_DUAL_ENVELOPE / BID_FILE_MUST_BE_PDF_MSG / encryptBuffer / wrapKey 均已清理\n/** 供应商投标提交/草稿共用的可持久化字段 */",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], False),
    ('M24_v3_before_assertCanSubmitBid', SP_FILE,
     "    const { supplier } = await this.assertCanSubmitBid(supplierId, projectId);\n"
     "    await this.assertBidFileAssetsOwnedByUser(supplier.userId, [\n"
     "      data.technicalFileAssetId,\n"
     "      data.businessFileAssetId,\n"
     "      data.coverLetterAssetId,\n"
     "      data.bidBondAssetId,\n"
     "    ]);\n\n"
     "    // ── SCCA dual-v3 轨（阶段2，2026-10-14）──\n"
     "    // operationId+signP7 → CaVerificationService 验签 → CAS 版本快照 + outbox\n"
     "    if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {\n"
     "      return this.submitBidV3(supplierId, projectId, data);\n"
     "    }",
     "    if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {\n"
     "      return this.submitBidV3(supplierId, projectId, data);\n"
     "    }\n"
     "    const { supplier } = await this.assertCanSubmitBid(supplierId, projectId);\n"
     "    await this.assertBidFileAssetsOwnedByUser(supplier.userId, [\n"
     "      data.technicalFileAssetId,\n"
     "      data.businessFileAssetId,\n"
     "      data.coverLetterAssetId,\n"
     "      data.bidBondAssetId,\n"
     "    ]);",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    # ── Round-1 review mutants (R_M1..R_M4 + 3 extra assertions) ──
    ('M25_R1_v3_drop_receipt_gen', SP_FILE,
     '          if (!receiptNo) patch.receiptNo = receiptNo = await this.nextBidReceiptNo(tx, now);',
     '          // mutated: dropped #101 receiptNo backfill',
     ['src/ca/ca-v3-submit.spec.ts'], True),
    ('M26_R2_v3_overwrite_receipt', SP_FILE,
     '          if (!receiptNo) patch.receiptNo = receiptNo = await this.nextBidReceiptNo(tx, now);',
     '          patch.receiptNo = receiptNo = await this.nextBidReceiptNo(tx, now);',
     ['src/ca/ca-v3-submit.spec.ts'], True),
    ('M27_R3_v3_skip_blacklist', SP_FILE,
     "    if (self?.status === 'BLACKLIST') {\n      throw new ForbiddenException({ error: '贵单位已被列入黑名单，禁止参与投标', code: 'SUPPLIER_BLACKLISTED' });\n    }",
     "    const _isV3 = Boolean(data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7);\n    if (!_isV3 && self?.status === 'BLACKLIST') {\n      throw new ForbiddenException({ error: '贵单位已被列入黑名单，禁止参与投标', code: 'SUPPLIER_BLACKLISTED' });\n    }",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M28_R3b_v3_skip_intent', SP_FILE,
     '    // 履约闸（2026-11-12）：公开项目须先确认参与意向（邀请制/谈判豁免）\n    await this.assertBidIntentConfirmed(supplierId, projectId);',
     "    // 履约闸（2026-11-12）：公开项目须先确认参与意向（邀请制/谈判豁免）\n    if (!(data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7)) await this.assertBidIntentConfirmed(supplierId, projectId);",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M29_R4_v2_bypass_draft_or_withdrawn', SP_FILE,
     "    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "    if (existing && (existing.status === 'draft' || existing.status === 'withdrawn') && data.envelope?.version === 'dual-v2') return { id: existing.id, status: 'submitted' } as any;\n    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M30_side_effect_fileAsset_update', SP_FILE,
     "    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     "    if (data.technicalFileAssetId) await this.prisma.fileAsset.update({ where: { id: data.technicalFileAssetId }, data: { encrypted: true } });\n    throw new BadRequestException({\n      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',",
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
    ('M31_draft_mutates_input_envelope', SP_FILE,
     '    // 草稿不做信封验签；pickBidSubmissionFields 不透传 envelope/envelopeVersion，草稿落库天然不含信封字段。',
     '    data.envelope = undefined;',
     ['src/supplier-portal/supplier-portal.service.spec.ts'], True),
]

mismatches = 0
killed = 0
controls_ok = 0

for mid, target, old, new, specs, expect_kill in MUTANTS:
    orig = ORIG_CA if target == CA_FILE else ORIG_SP
    cnt = orig.count(old)
    assert cnt == 1, f'{mid}: expected 1 match for old snippet, got {cnt}'
    mutated = orig.replace(old, new, 1)
    assert mutated != orig, f'{mid}: mutant identical to original!'
    target.write_text(mutated, encoding='utf-8')
    try:
        rc, fnames, serrs = run_specs(specs)
    finally:
        target.write_text(orig, encoding='utf-8')

    if expect_kill:
        ok = (rc != 0) and (len(fnames) > 0) and (len(serrs) == 0)
        status = 'KILLED' if ok else 'SURVIVED_OR_ERR'
        if ok:
            killed += 1
        else:
            mismatches += 1
        print(f'[{status}] {mid}: rc={rc} failed={len(fnames)} suite_errs={len(serrs)} -> {fnames[:3]}')
    else:
        ok = (rc == 0) and (len(fnames) == 0) and (len(serrs) == 0)
        status = 'CONTROL_PASS' if ok else 'CONTROL_FAIL'
        if ok:
            controls_ok += 1
        else:
            mismatches += 1
        print(f'[{status}] {mid}: rc={rc} failed={len(fnames)} suite_errs={len(serrs)}')

print(f'\nSUMMARY: total={len(MUTANTS)} killed={killed} controls_ok={controls_ok} mismatches={mismatches}')
sys.exit(0 if mismatches == 0 else 1)
