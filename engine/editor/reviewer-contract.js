const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error('Editor acceptance: ' + message); };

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

  return { contract, path: canonical, sha256: sha256(bytes) };
}

module.exports = { readReviewerFile };
