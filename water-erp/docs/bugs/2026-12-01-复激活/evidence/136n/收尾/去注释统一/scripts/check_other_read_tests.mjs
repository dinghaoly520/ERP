import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const W = '/home/asus/桌面/ERP/.worktrees/136n-strip-comments/water-erp';
const list = [
  'web/src/app/(main)/tender-write/page.test.ts',
  'web/src/components/app-shell.test.ts',
  'web/src/components/projects/create-project-dialog.test.ts',
  'web/src/components/tender-review/delete-confirm.test.ts',
  'web/src/components/tender-write/tender-preview-document.test.ts',
  'web/src/components/workbench/use-confirm.test.ts',
  'web/src/lib/api/bid-award-letter.test.ts',
  'web/src/lib/api/contract-stage.test.ts',
  'web/src/lib/api/pm-pending-wiring.test.ts',
  'web/src/lib/hand-class-colors.test.ts',
  'expert-portal/src/lib/__tests__/assist-gate.test.ts',
  'expert-portal/src/lib/__tests__/assist-price-text.test.ts',
  'bid-portal/src/lib/__tests__/ai-analysis-card.test.ts',
  'bid-portal/src/lib/__tests__/hand-class-colors.test.ts',
];
for (const rel of list) {
  const txt = readFileSync(join(W, 'apps', rel), 'utf8');
  const hits = txt.split('\n').map((l, i) => [i + 1, l])
    .filter(([, l]) => /comment|注释|startsWith\(['"]\/\/|\.replace\(|strip/i.test(l));
  console.log(`${rel}: ${hits.length} interesting lines`);
  for (const [n, l] of hits) console.log(`  L${n}: ${l.trim()}`);
}
