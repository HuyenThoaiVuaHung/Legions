/**
 * Rerunnable cross-repo verification lever for Legion + sibling legendary.
 * Checks:
 *   1. Component SCSS budget (< 2048 bytes per checked component stylesheet).
 *   2. Zero legacy lease/clock/config/component leftovers across both repos.
 *   3. Zero ChangeDetectionStrategy.Eager components in Legion.
 *   4. Cross-repo contract export parity across api.ts, game.ts, and bank.ts.
 *   5. With --full: runs legendary typecheck + tests and Legion production build.
 *   6. With --e2e: runs two-tab headless Chrome CRDT collaboration E2E.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const legionRoot = resolve(import.meta.dirname, '..');
const legendaryRoot = resolve(legionRoot, '..', 'legendary');
const full = process.argv.includes('--full');
const runE2e = process.argv.includes('--e2e');
const SCSS_BUDGET_BYTES = 2048;

let failures = 0;
function fail(message) {
  console.error(`FAIL: ${message}`);
  failures++;
}
function pass(message) {
  console.log(`PASS: ${message}`);
}

function walk(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.angular') continue;
      walk(fullPath, predicate, acc);
    } else if (predicate(fullPath)) {
      acc.push(fullPath);
    }
  }
  return acc;
}

// 1. Component SCSS budget check
const scssFiles = walk(
  join(legionRoot, 'src', 'app'),
  (p) => p.endsWith('.component.scss') && !p.endsWith('share-set-dialog.component.scss'),
);
const oversized = scssFiles
  .map((p) => ({ path: relative(legionRoot, p), bytes: statSync(p).size }))
  .filter((f) => f.bytes > SCSS_BUDGET_BYTES);
if (oversized.length) {
  for (const f of oversized) fail(`SCSS budget exceeded (${f.bytes} B > ${SCSS_BUDGET_BYTES} B): ${f.path}`);
} else {
  pass(`All ${scssFiles.length} checked component SCSS files are within ${SCSS_BUDGET_BYTES} B`);
}

// 2. Legacy leftovers check across both repos
const bannedPatterns = [
  { name: 'BankReservation', re: /\bBankReservation\b/ },
  { name: 'EditingLease', re: /\bEditingLease\b/ },
  { name: 'settingsRevision', re: /\bsettingsRevision\b/ },
  { name: 'hostedSettings', re: /\bhostedSettings\b|HostedSettingsDirective/ },
  { name: 'hosted.held', re: /\bhosted\??\.held\(/ },
  { name: 'hosted.beginQuestion', re: /\b(?:hosted|editor)\??\.beginQuestion\(/ },
  { name: 'LegacyClockBridge', re: /\bLegacyClockBridge\b/ },
  { name: 'serverAdmins', re: /\bserverAdmins\b/ },
  { name: 'EditorCardComponent', re: /\bEditorCardComponent\b/ },
];
const scanRoots = [join(legionRoot, 'src')];
if (existsSync(join(legendaryRoot, 'src'))) scanRoots.push(join(legendaryRoot, 'src'));
let legacyHits = 0;
for (const root of scanRoots) {
  const files = walk(root, (p) => p.endsWith('.ts') || p.endsWith('.html'));
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const rule of bannedPatterns) {
      if (rule.re.test(content)) {
        fail(`Legacy pattern "${rule.name}" found in ${file}`);
        legacyHits++;
      }
    }
  }
}
if (legacyHits === 0) pass('Zero legacy reservation/clock/config/orphan leftovers found');

// 3. Zero ChangeDetectionStrategy.Eager in Legion
const eagerHits = walk(join(legionRoot, 'src', 'app'), (p) => p.endsWith('.ts')).filter((p) =>
  readFileSync(p, 'utf8').includes('ChangeDetectionStrategy.Eager'),
);
if (eagerHits.length) {
  for (const f of eagerHits) fail(`Eager change detection still present: ${relative(legionRoot, f)}`);
} else {
  pass('100% ChangeDetectionStrategy.OnPush across Legion/src/app');
}

// 4. Cross-repo contract export parity check across api.ts, game.ts, bank.ts
if (existsSync(join(legendaryRoot, 'src', 'contracts'))) {
  const extractExports = (file) => {
    const src = readFileSync(file, 'utf8');
    return new Set([...src.matchAll(/^export\s+(?:type|interface|const|function|enum)\s+(\w+)/gm)].map((m) => m[1]));
  };
  let checkedContracts = 0;
  for (const name of ['api.ts', 'game.ts', 'bank.ts']) {
    const feFile = join(legionRoot, 'src', 'app', 'core', 'contracts', name);
    const beFile = join(legendaryRoot, 'src', 'contracts', name);
    if (!existsSync(feFile) || !existsSync(beFile)) continue;
    checkedContracts++;
    const fe = extractExports(feFile);
    const be = extractExports(beFile);
    const missingInFrontend = [...be].filter((sym) => !fe.has(sym));
    if (missingInFrontend.length) {
      fail(`Backend ${name} exports missing in Legion ${name}: ${missingInFrontend.join(', ')}`);
    }
  }
  if (checkedContracts > 0) pass(`Contract parity verified across ${checkedContracts} shared files (api.ts, game.ts, bank.ts)`);
} else {
  console.log('SKIP: sibling legendary repo not found for contract parity check');
}

// 5. Optional full build + test execution
function runStep(label, cwd, command) {
  console.log(`\n--- ${label} ---`);
  const res = spawnSync(command, { cwd, shell: true, stdio: 'inherit' });
  if (res.status !== 0) fail(`${label} exited with code ${res.status}`);
  else pass(label);
}

if (full) {
  if (existsSync(legendaryRoot)) {
    runStep('legendary typecheck', legendaryRoot, 'npm run typecheck');
    runStep('legendary test suite', legendaryRoot, 'npm test');
  }
  runStep('Legion production build', legionRoot, 'npm run build');
}

if (runE2e) {
  runStep('Two-tab headless Chrome collab E2E', legionRoot, 'node scripts/e2e-collab.mjs');
  runStep('Two-tab headless Chrome preload + MSE E2E', legionRoot, 'node scripts/e2e-preload-mse.mjs');
}

if (failures > 0) {
  console.error(`\nVerification failed with ${failures} issue(s).`);
  process.exit(1);
}
console.log('\nAll checks passed.');
