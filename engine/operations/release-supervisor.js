const fs = require('node:fs');
const path = require('node:path');
const { ProductionRelease } = require('../deployment/production-release');
const { redactSensitive } = require('../observability/execution-logger');

function readSupervisorConfiguration(filename) {
  if (!filename || !path.isAbsolute(filename)) throw new Error('An absolute supervisor config path is required.');
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.size > 16384 || process.platform !== 'win32' && (stat.mode & 0o077) ||
      typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('Supervisor configuration must be a private regular file owned by the controller user.');
  }
  const config = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (config.schemaVersion !== 1 || !['observe', 'recover-approved'].includes(config.mode) ||
      typeof config.expectActive !== 'boolean') throw new Error('Specify schemaVersion 1, mode observe|recover-approved and boolean expectActive.');
  for (const key of ['workspace', 'controllerDir']) {
    if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) throw new Error(`${key} must be absolute.`);
    config[key] = fs.realpathSync(config[key]);
    if (!fs.statSync(config[key]).isDirectory()) throw new Error(`${key} must be an existing directory.`);
  }
  const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  if (overlaps(config.workspace, config.controllerDir) || overlaps(config.workspace, fs.realpathSync(filename))) {
    throw new Error('Supervisor configuration and controller must be outside the generated workspace.');
  }
  return config;
}

// One bounded observation/reconciliation. The service manager controls scheduling.
// This function has no provider, signing, approval, build or promotion authority.
async function observeRelease(controller, { mode, expectActive }) {
  if (!['observe', 'recover-approved'].includes(mode) || typeof expectActive !== 'boolean') throw new Error('Invalid supervisor policy.');
  const started = Date.now();
  const result = { event: 'ASEF_RELEASE_OBSERVATION', checkedAt: new Date(started).toISOString(),
    mode, recoveryAttempted: false, ok: false, status: 'OBSERVATION_FAILED' };
  const sample = () => controller.locked(async () => {
    const active = await controller.status();
    if (active) await controller.probeRoute(active, active.cases.filter(item => item.method === 'GET'));
    return active;
  });
  let active;
  try {
    try {
      active = await sample();
    } catch (error) {
      result.observationError = error.message;
      if (mode !== 'recover-approved') throw error;
      result.recoveryAttempted = true;
      // recover() can only select a retained independently approved destination.
      // Its return value alone is not a successful post-recovery observation.
      await controller.recover();
      active = await sample();
    }
    if (active) Object.assign(result, { ok: true, status: 'HEALTHY', artifactDigest: active.artifactDigest, url: active.url });
    else Object.assign(result, { ok: !expectActive, status: expectActive ? 'UNAVAILABLE' : 'INACTIVE' });
  } catch (error) {
    result.status = result.recoveryAttempted ? 'RECOVERY_FAILED' : 'OBSERVATION_FAILED';
    result.error = error.message;
  }
  result.elapsedMs = Date.now() - started;
  return redactSensitive(result);
}

async function handleSupervise(args) {
  const position = args.indexOf('--config');
  if (position < 0 || !args[position + 1] || args.some((value, i) => i !== position + 1 && !['--config', '--check-only'].includes(value)) ||
      args.filter(value => value === '--config').length !== 1) {
    throw new Error('Usage: asef supervise --config /absolute/operations.json [--check-only]');
  }
  if (process.platform !== 'linux') throw new Error('Release supervision requires the Linux production profile.');
  const config = readSupervisorConfiguration(args[position + 1]);
  if (args.includes('--check-only')) config.mode = 'observe';
  const controller = new ProductionRelease(config.workspace, config.controllerDir);
  const result = await observeRelease(controller, config);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
  return result;
}

module.exports = { readSupervisorConfiguration, observeRelease, handleSupervise };
