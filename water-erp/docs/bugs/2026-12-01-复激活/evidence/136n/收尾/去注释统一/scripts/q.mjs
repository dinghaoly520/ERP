import { readFileSync } from 'node:fs';
const R = JSON.parse(readFileSync('/tmp/136sc/logs/mutation-results.json', 'utf8'));
const want = process.argv[2] || 'S1 ';
for (const r of R.filter((x) => (x.testMut || '').startsWith(want))) {
  console.log(r.id, r.flavor, r.runner, '|', r.scenario, '|', r.red ? '红' : '绿', r.pass + '/' + r.tests, JSON.stringify(r.failingIdx), JSON.stringify(r.failing.map((n) => n.slice(0, 18))), JSON.stringify(r.named));
}
