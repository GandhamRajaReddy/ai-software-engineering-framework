// Public static files and reviewed HTTP cases can be observed from the editor host.
// Observations describe what was served at one endpoint and time.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MAX_CASES = 64;
const MAX_FILES = 256;
const MAX_CASE_BODY_BYTES = 64 * 1024;
const FRESH_MS = 15 * 60 * 1000;
const STATIC_TYPES = {
  '.html': ['text/html'], '.css': ['text/css'],
  '.js': ['text/javascript', 'application/javascript'],
  '.mjs': ['text/javascript', 'application/javascript']
};

function validRoute(route) {
  return typeof route === 'string' && route.length <= 512 && /^\/(?:[\w.-]+\/)*[\w.-]*$/.test(route) &&
    !route.split('/').some(part => part === '.' || part === '..');
}

function loadDeploymentContract(projectDir, filename, requirements) {
  if (!filename || !path.isAbsolute(filename)) throw new Error('Use an absolute path to the reviewed deployment contract.');
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error('The deployment contract must be a bounded, unlinked regular file.');
  const relative = path.relative(projectDir, fs.realpathSync(filename));
  if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('Keep the reviewed deployment contract outside the product workspace.');
  }

  const contract = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (contract?.schemaVersion !== 1 || !['local-staging', 'https-staging'].includes(contract.target) ||
      typeof contract.origin !== 'string' || !Array.isArray(contract.requirementIds) ||
      !contract.requirementIds.length || new Set(contract.requirementIds).size !== contract.requirementIds.length ||
      contract.requirementIds.some(id => !requirements.includes(id)) || !Array.isArray(contract.cases) ||
      !contract.cases.length || contract.cases.length > MAX_CASES) throw new Error('Invalid static deployment observation contract.');
  const origin = new URL(contract.origin);
  const loopback = ['127.0.0.1', '[::1]'].includes(origin.hostname);
  if (![origin.origin, origin.origin + '/'].includes(contract.origin) ||
      (contract.target === 'local-staging'
        ? !loopback || origin.protocol !== 'http:'
        : loopback || origin.protocol !== 'https:')) {
    throw new Error('Use a plain HTTP loopback origin for local staging or an HTTPS origin for HTTPS staging.');
  }

  const ids = new Set();
  const covered = new Set();
  const cases = contract.cases.map(item => {
    if (!/^AC-[A-Z0-9-]{1,60}$/.test(item?.id || '') || ids.has(item.id) ||
        !contract.requirementIds.includes(item.requirementId) || !validRoute(item.path) ||
        !Number.isInteger(item.status) || item.status < 200 || item.status > 499 ||
        item.status >= 300 && item.status < 400 ||
        (item.bodyIncludes !== undefined && (typeof item.bodyIncludes !== 'string' || !item.bodyIncludes.trim() ||
          Buffer.byteLength(item.bodyIncludes) > 4096)) ||
        (item.status < 300 && item.bodyIncludes === undefined)) {
      throw new Error('Each HTTP case needs a unique ID, known requirement, safe path and expected status. Success cases also need a body assertion.');
    }
    ids.add(item.id);
    covered.add(item.requirementId);
    return { id: item.id, requirementId: item.requirementId, path: item.path, status: item.status, bodyIncludes: item.bodyIncludes };
  });
  if (contract.requirementIds.some(id => !covered.has(id)) || !cases.some(item => item.status < 300)) {
    throw new Error('Deployment cases must cover all declared HTTP deployment requirements and include a success assertion.');
  }
  return { origin: origin.origin, target: contract.target, cases };
}

function manifestRequests(manifest) {
  if (!manifest.files.length || manifest.files.length > MAX_FILES) throw new Error('Static observation supports up to 256 public build files.');
  const requests = manifest.files.map(file => {
    const route = '/' + file.path.slice(manifest.outputDirectory.length + 1);
    if (!validRoute(route) || route.endsWith('/')) throw new Error('Static output paths must contain portable URL segments.');
    return { path: route, status: 200, sha256: file.sha256, bytes: file.bytes,
      contentTypes: STATIC_TYPES[path.extname(route).toLowerCase()] || null };
  });
  const index = requests.find(item => item.path === '/index.html');
  if (!index) throw new Error('Static observation requires a verified index.html at the build root.');
  return [{ ...index, path: '/' }, ...requests];
}

async function runDeploymentChecks(contract, files, signal) {
  const checks = [];
  const deadline = AbortSignal.timeout(30_000);
  const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (const expectation of [...files, ...contract.cases]) {
    if (operation.aborted) break;
    const result = {
      kind: expectation.id ? 'case' : 'file',
      ...(expectation.id ? { id: expectation.id, requirementId: expectation.requirementId } : {}),
      path: expectation.path, status: null, sha256: null, bytes: null, passed: false
    };
    try {
      const response = await fetch(contract.origin + expectation.path, {
        redirect: 'manual',
        headers: { 'cache-control': 'no-cache', 'accept-encoding': 'identity' },
        signal: AbortSignal.any([operation, AbortSignal.timeout(5000)])
      });
      result.status = response.status;
      const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (response.status !== expectation.status || expectation.contentTypes && !expectation.contentTypes.includes(contentType)) {
        result.error = response.status !== expectation.status ? 'unexpected-http-status' : 'unexpected-content-type';
        await response.body?.cancel();
      } else {
        const checksum = createHash('sha256');
        const retainText = expectation.bodyIncludes !== undefined;
        const chunks = [];
        let bytes = 0;
        if (response.body) for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > (expectation.bytes ?? MAX_CASE_BODY_BYTES)) throw new Error('response-size');
          checksum.update(chunk);
          if (retainText) chunks.push(chunk);
        }
        result.bytes = bytes;
        result.sha256 = checksum.digest('hex');
        result.passed = (expectation.sha256 === undefined ||
          result.sha256 === expectation.sha256 && bytes === expectation.bytes) &&
          (!retainText || Buffer.concat(chunks).toString('utf8').includes(expectation.bodyIncludes));
      }
    } catch (error) {
      result.error = error.message === 'response-size' ? 'response-size' : 'request-failed-or-timed-out';
    }
    checks.push(result);
  }
  return checks;
}

function deploymentRecordPassed(record, binding, now = Date.now()) {
  const finished = Date.parse(record?.finishedAt);
  return record?.schemaVersion === 1 && record.authority === 'editor-deployment-observation' &&
    record.productionQualified === false && record.status === 'COMPLETED' &&
    record.binding === binding && finished <= now && now - finished <= FRESH_MS &&
    Number.isSafeInteger(record.expectedChecks) && record.expectedChecks >= 2 &&
    Array.isArray(record.checks) && record.checks.length === record.expectedChecks &&
    record.checks.every(result => result.passed === true);
}

module.exports = { loadDeploymentContract, manifestRequests, runDeploymentChecks, deploymentRecordPassed };
