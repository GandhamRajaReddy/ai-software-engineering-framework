const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scanDirectory } = require('../cli/skillspector-scanner');

const root = path.resolve(__dirname, '..');
const directories = ['anti_hallucination', 'benchmarks', 'bin', 'cli', 'engine', 'operations', 'resources', 'scripts'];
let checkedJsFiles = 0;
let checkedJsonFiles = 0;

function checkJsonFile(target) {
  try {
    JSON.parse(fs.readFileSync(target, 'utf8'));
    checkedJsonFiles += 1;
  } catch (err) {
    console.error(`[lint] Invalid JSON in ${path.relative(root, target)}: ${err.message}`);
    process.exitCode = 1;
  }
}

function checkDir(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      checkDir(target);
    } else if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) {
      const result = spawnSync(process.execPath, ['--check', target], { stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) process.exitCode = 1;
      checkedJsFiles += 1;
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      checkJsonFile(target);
    }
  }
}

for (const directory of directories) checkDir(path.join(root, directory));
checkDir(path.join(root, 'contracts'));
checkDir(path.join(root, '.github', 'rulesets'));
checkDir(path.join(root, 'tests'));
checkJsonFile(path.join(root, 'package.json'));

// Run native static security scan across core runtime & skills
for (const scanDir of ['skills', 'engine', 'benchmarks']) {
  const report = scanDirectory(path.join(root, scanDir));
  if (!report.passed) {
    console.error(`[lint] Security policy failed in ${scanDir}/: ${report.summary.critical} critical, ${report.summary.high} high`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  console.log(`Lint OK: ${checkedJsFiles} JS files, ${checkedJsonFiles} JSON files, 0 critical/high security findings.`);
}
