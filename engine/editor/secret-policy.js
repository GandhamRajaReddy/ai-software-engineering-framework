const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

function checkProjectSecrets(root) {
  // Support projects initialized before Git, including subdirectories of a repository.
  let dir = root;
  while (!fs.existsSync(path.join(dir, '.git'))) {
    if (path.dirname(dir) === dir) return;
    dir = path.dirname(dir);
  }
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0) throw new Error('Could not verify Git secret exclusions. Inspect the project index.');
    return result.stdout;
  };
  const tracked = git('ls-files', '--cached', '-z', '--', '.').split('\0');
  if (tracked.some(name => /(^|\/)\.env(?:\.|$)/i.test(name) && !/\/\.env\.(example|sample)$/.test('/' + name))) {
    throw new Error('A local environment file is in the Git index. Remove it from tracking and review credential rotation.');
  }
  const staged = git('diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--', '.');
  for (const line of staged.split('\n')) {
    if (line.startsWith('+') && /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|redis):\/\/[^\s/:]+:[^\s@]+@|\bghp_[a-zA-Z0-9]{20,}/i.test(line)) {
      throw new Error('Possible credential in staged changes. Review locally before continuing.');
    }
  }
}
module.exports = { checkProjectSecrets };
