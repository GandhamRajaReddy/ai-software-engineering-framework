const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const directories = ['anti_hallucination', 'benchmarks', 'bin', 'cli', 'engine', 'resources', 'scripts'];
function check(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) check(target);
    if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) {
      const result = spawnSync(process.execPath, ['--check', target], { stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) process.exitCode = 1;
    }
  }
}
for (const directory of directories) check(path.join(root, directory));
