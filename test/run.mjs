import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const tests = [
  'privacy.test.mjs',
  'repo.test.mjs',
  'recall.test.mjs',
  'portable.test.mjs',
  'host.test.mjs',
];

let failed = 0;
for (const file of tests) {
  console.log(`\n▶ ${file}`);
  try {
    execFileSync(process.execPath, [path.join(dir, file)], { stdio: 'inherit' });
  } catch {
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`\n✗ ${failed} test suite(s) failed`);
  process.exit(1);
}
console.log(`\n✓ All ${tests.length} test suites passed`);
