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

function readReviewerFile(projectDir, filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail('Use an absolute path to the reviewer contract.');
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
  return { contract, path: canonical, sha256: sha256(bytes) };
}

module.exports = { readReviewerFile };
