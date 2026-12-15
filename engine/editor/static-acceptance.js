// Reviewer-owned checks over public build contents. Generated code is never
// evaluated by these assertions, and the result carries no promotion authority.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { safeReportPath } = require('./reports');
const { manifestRequests } = require('./deployment-observation');
const { validateIsolatedRunnerImage } = require('../runtime/isolated-test-runner');

const PROFILE = 'static-site-v1';
const BUILD_DIRECTORIES = ['dist', 'build', 'out'];
const TEXT_FILES = /\.(?:html?|css|js|mjs|json|svg|txt|xml|webmanifest)$/i;
const PUBLIC_FILES = /\.(?:html?|css|js|mjs|json|svg|txt|xml|webmanifest|png|jpe?g|gif|webp|avif|ico|woff2?)$/i;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hexDigest = /^[a-f0-9]{64}$/;
const fail = message => { throw new Error(`Editor acceptance: ${message}`); };

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function loadStaticContract(projectDir, filename) {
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

  if (!exact(contract, ['schemaVersion', 'profile', 'buildDirectory', 'runnerImage', 'requirementIds', 'cases']) ||
      contract.schemaVersion !== 1 || contract.profile !== PROFILE || !BUILD_DIRECTORIES.includes(contract.buildDirectory)) {
    fail(`Only ${PROFILE} with a dist, build, or out directory is supported.`);
  }
  validateIsolatedRunnerImage(contract.runnerImage);
  const { requirementIds, cases } = contract;
  if (!Array.isArray(requirementIds) || !requirementIds.length || requirementIds.length > 64 ||
      requirementIds.some(id => typeof id !== 'string' || !/^REQ-\d{3,}$/.test(id)) ||
      new Set(requirementIds).size !== requirementIds.length ||
      !Array.isArray(cases) || !cases.length || cases.length > 128) fail('Invalid requirement or case list.');

  const ids = new Set();
  const positive = new Set();
  let hasNegative = false;
  for (const item of cases) {
    const assertionFields = item?.assertion === 'absent' ? [] : ['text'];
    if (!exact(item, ['id', 'requirementId', 'file', 'assertion', ...assertionFields]) ||
        typeof item.id !== 'string' || !/^AC-[A-Z0-9-]{1,60}$/.test(item.id) || ids.has(item.id) ||
        !requirementIds.includes(item.requirementId) ||
        typeof item.file !== 'string' || item.file.length > 512 ||
        !/^(?:[\w.-]+\/)*[\w.-]+$/.test(item.file) || item.file.split('/').some(part => part === '.' || part === '..') ||
        !PUBLIC_FILES.test(item.file) || !['contains', 'excludes', 'absent'].includes(item.assertion) ||
        item.assertion !== 'absent' && (!TEXT_FILES.test(item.file) || typeof item.text !== 'string' ||
          !item.text.trim() || Buffer.byteLength(item.text) > 4096)) fail('Invalid, duplicate, or unbound acceptance case.');
    ids.add(item.id);
    if (item.assertion === 'contains') positive.add(item.requirementId);
    else hasNegative = true;
  }
  if (!hasNegative || requirementIds.some(id => !positive.has(id))) {
    fail('Each requirement needs a positive content assertion, and the contract needs at least one negative assertion.');
  }
  return { contract, path: canonical, sha256: sha256(bytes) };
}

function preflightStaticRunner(image) {
  if (process.env.ASEF_RUNNER_IMAGE !== image) fail('Set ASEF_RUNNER_IMAGE to the image pinned in the reviewer contract.');
  const probe = spawnSync('docker', ['image', 'inspect', image], {
    stdio: 'ignore', windowsHide: true, timeout: 5000
  });
  if (probe.status !== 0) fail('The reviewer-pinned runner image must be available locally before starting.');
}

function evaluateStaticAcceptance(projectDir, policy, build, manifest) {
  const { contract, sha256: contractDigest } = loadStaticContract(projectDir, policy.path);
  if (contractDigest !== policy.sha256) fail('The predeclared reviewer contract changed.');
  if (manifest.outputDirectory !== contract.buildDirectory) fail('The selected build must use the declared static output directory.');
  const files = manifestRequests(manifest);
  if (files.some(file => file.path !== '/' && !PUBLIC_FILES.test(file.path))) {
    fail('Build contains a file outside the static public-file profile.');
  }

  // Read only files needed by a text assertion. Verify their exact observed bytes
  // before inspecting text. The build observation separately revalidates every
  // public file against its retained manifest.
  const manifestFiles = new Map(manifest.files.map(file => [file.path, file]));
  const checkedText = new Map();
  const results = contract.cases.map(item => {
    const relative = `${manifest.outputDirectory}/${item.file}`;
    const file = manifestFiles.get(relative);
    let passed = !file && item.assertion === 'absent';
    if (file && item.assertion !== 'absent') {
      if (!checkedText.has(relative)) {
        const filename = safeReportPath(projectDir, relative);
        const stat = fs.lstatSync(filename);
        if (!hexDigest.test(file.sha256) || stat.size !== file.bytes || stat.size > 2 * 1024 * 1024) {
          fail('An acceptance file is stale or exceeds its size limit.');
        }
        const bytes = fs.readFileSync(filename);
        if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) fail('An acceptance file changed after the observed build.');
        checkedText.set(relative, bytes.toString('utf8'));
      }
      const present = checkedText.get(relative).includes(item.text);
      passed = item.assertion === 'contains' ? present : !present;
    }
    return { id: item.id, requirementId: item.requirementId, file: item.file, assertion: item.assertion, passed };
  });

  return { profile: PROFILE, authority: 'editor-reviewer-artifact-assertions', productionQualified: false,
    contractDigest, buildId: build.id, buildDigest: build.report.sha256, sourceHash: build.sourceHash, results };
}

module.exports = { PROFILE, loadStaticContract, preflightStaticRunner, evaluateStaticAcceptance };
