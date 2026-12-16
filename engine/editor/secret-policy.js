const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

function checkProjectSecrets(root, { installed = false } = {}) {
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
  const privatePath = name => /(^|\/)\.asef(\/|$)/i.test(name) ||
    /(^|\/)\.env(?:\.|$)/i.test(name) && !/\/\.env\.(example|sample)$/.test('/' + name);
  if (tracked.some(privatePath)) {
    throw new Error('A local environment or evidence file is in the Git index. Remove it from tracking and review credential rotation.');
  }
  if (installed && git('ls-files', '--others', '--exclude-standard', '-z', '--', '.').split('\0').some(privatePath)) {
    throw new Error('Private configuration or evidence is visible to Git. Check nested ignore rules.');
  }
  // Inspect actual index blobs including binary-marked files and unchanged
  // content. Git returns only paths, never matching lines or secret values.
  const scan = spawnSync('git', ['-C', root, 'grep', '--cached', '--no-textconv', '-a', '-i', '-l', '-z',
    '-E', '-e', pattern.replace(/\n/g, ''), '--', '.'], { maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  if (scan.status === 0) throw new Error('Possible credential in tracked or staged content. Review locally and rotate exposed credentials.');
  if (scan.status !== 1) throw new Error('Could not scan Git index contents.');
}

// Shared subset of POSIX ERE and JS syntax. Avoid unbounded overlapping groups
// when checking minified bundles. Match recognizable credentials, not key names.
const pattern = [
  '-----BEGIN (RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----',
  '(postgres(ql)?|mongodb([+]srv)?|mysql|rediss?|amqps?)://[^/@: \t\r\n]+:[^@ \t\r\n]+@',
  'gh[pousr]_[a-z0-9]{20,}', 'github_pat_[a-z0-9_]{40,}', 'AKIA[A-Z0-9]{16}'
].join('|');
const credential = new RegExp(pattern, 'i');
function containsCredential(value) {
  return credential.test(value);
}

module.exports = { checkProjectSecrets, containsCredential };
