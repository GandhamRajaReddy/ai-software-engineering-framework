const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error('Editor acceptance: ' + message); };

// The native agent runs unprivileged. Protect both contents and directory entries.
// A sticky shared directory may contain a root-owned entry (e.g. /tmp).
function requireProtectedPath(filename) {
  if (process.platform !== 'linux' || process.getuid() === 0 || path.resolve(filename) !== fs.realpathSync(filename)) {
    fail('Use an unprivileged Linux account and a canonical protected reviewer path.');
  }
  for (let name = filename; ; name = path.dirname(name)) {
    const info = fs.lstatSync(name);
    const protectedDirectory = info.isDirectory() && (info.mode & 0o1000);
    if (info.uid !== 0 || info.isSymbolicLink() || (!protectedDirectory && (info.mode & 0o022)) ||
        (name === filename && (info.mode & 0o222))) {
      fail('Reviewer v2 requires a root-owned read-only file and protected parent directories.');
    }
    if (path.dirname(name) === name) break;
  }
}

// A supervisor can hold an immutable contract for a single Linux trial.
// Check seals on the same descriptor used for reading. Never follow arbitrary
// procfs links or resolve the anonymous inode as an ordinary filesystem path.
function readSealedReview(filename) {
  if (fs.readlinkSync(filename) !== '/memfd:asef-review (deleted)') fail('Expected a sealed reviewer descriptor.');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 0 || info.size > 128 * 1024) fail('Invalid reviewer descriptor.');
    const check = require('node:child_process').spawnSync('/usr/bin/python3', ['-I', '-S', '-c',
      'import fcntl; mask = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL; raise SystemExit((fcntl.fcntl(0, fcntl.F_GET_SEALS) & mask) != mask)'],
    { stdio: [fd, 'ignore', 'ignore'], timeout: 5000, env: {} });
    if (check.status !== 0 || fs.fstatSync(fd).size !== info.size) fail('Reviewer descriptor must be fully sealed.');
    const bytes = fs.readFileSync(fd);
    let contract;
    try { contract = JSON.parse(bytes.toString('utf8')); } catch { fail('Malformed JSON reviewer contract.'); }
    if (contract?.schemaVersion !== 2) fail('Sealed descriptors require reviewer schema v2.');
    return { contract, path: filename, sha256: sha256(bytes), bytes };
  } finally {
    fs.closeSync(fd);
  }
}

function readReviewerFile(projectDir, filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail('Use an absolute path to the reviewer contract.');
  if (process.platform === 'linux' && /^\/proc\/[1-9]\d*\/fd\/\d+$/.test(filename)) return readSealedReview(filename);
  const canonical = fs.realpathSync(filename);
  const relative = path.relative(fs.realpathSync(projectDir), canonical);
  if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    fail('The reviewer contract must remain outside the product workspace.');
  }
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) fail('The reviewer contract must be a bounded, unlinked file.');
  const bytes = fs.readFileSync(canonical);
  if (bytes.length > 128 * 1024) fail('The reviewer contract exceeds its size limit.');
  let contract;
  try { contract = JSON.parse(bytes.toString('utf8')); } catch { fail('Malformed JSON reviewer contract.'); }

  if (contract?.schemaVersion === 2) {
    requireProtectedPath(filename);
    const current = fs.lstatSync(canonical);
    if (current.dev !== stat.dev || current.ino !== stat.ino || !bytes.equals(fs.readFileSync(canonical))) {
      fail('Reviewer input changed while loading.');
    }
  }
  return { contract, path: canonical, sha256: sha256(bytes), bytes };
}

module.exports = { readReviewerFile };
