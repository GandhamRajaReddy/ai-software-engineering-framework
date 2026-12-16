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

// Explicit repository-wide audit, separate from the inexpensive index check.
// Read raw objects so checkout filters, diff drivers and binary attributes
// cannot hide deleted content. Never return object IDs, paths or Git stderr.
function auditHistory(root) {
  const incomplete = () => { throw new Error('Incomplete Git history scan. Use a full local clone within the documented limits.'); };
  const deadline = Date.now() + 120000;
  const git = (args, input) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) incomplete();
    const result = spawnSync('git', ['--no-replace-objects', '-C', root, ...args], {
      input, timeout, maxBuffer: 18 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
    });
    if (result.error || result.status !== 0 || result.stderr.length) incomplete();
    return result.stdout;
  };
  if (git(['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false') incomplete();
  const ids = git(['rev-list', '--objects', '--no-object-names', '--all', 'HEAD'])
    .toString().trim().split('\n');
  if (ids.length > 100000 || ids.some(id => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))) incomplete();

  let total = 0;
  let matches = 0;
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const group = ids.slice(offset, offset + 1000);
    const input = group.join('\n') + '\n';
    const headers = git(['cat-file', '--batch-check'], input).toString().trim().split('\n');
    if (headers.length !== group.length) incomplete();
    let pending = [];
    let bytes = 0;
    const flush = () => {
      const data = git(['cat-file', '--batch'], pending.map(item => item.id + '\n').join(''));
      let pos = 0;
      for (const { header, size } of pending) {
        const end = pos + header.length;
        if (data.toString('ascii', pos, end) !== header || data[end] !== 10) incomplete();
        pos = end + 1;
        if (containsCredential(data.toString('latin1', pos, pos + size))) matches++;
        pos += size;
        if (data[pos++] !== 10) incomplete();
      }
      if (pos !== data.length) incomplete();
      pending = [];
      bytes = 0;
    };
    for (const [index, header] of headers.entries()) {
      const [id, type, length] = header.split(' ');
      const size = Number(length);
      total += size;
      if (id !== group[index] || !['commit', 'tree', 'blob', 'tag'].includes(type) ||
          !Number.isSafeInteger(size) || size < 0 || size > 16 * 1024 * 1024 || total > 512 * 1024 * 1024) incomplete();
      if (bytes + size > 16 * 1024 * 1024) flush();
      pending.push({ id, header, size });
      bytes += size;
    }
    flush();
  }
  return { scope: 'local-reachable-git-objects', objects: ids.length, matchingObjects: matches,
    passed: matches === 0, productionQualified: false };
}

module.exports = { checkProjectSecrets, containsCredential, auditHistory };
