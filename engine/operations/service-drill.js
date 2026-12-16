// Trusted disposable fixtures only. All destructive actions belong to the
// caller's explicitly authorized fixture adapter, never the release controller.
const { performance } = require('node:perf_hooks');

function requireGate(ok, gate) {
  if (!ok) throw new Error('Service drill failed: ' + gate);
}

function percentile95(samples) {
  requireGate(Array.isArray(samples) && samples.length >= 20 && samples.length <= 200 &&
    samples.every(ms => Number.isFinite(ms) && ms >= 0), 'latency samples');
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
}

async function drill(policy, adapter) {
  const { samples, p95Ms, alertMs, recoveryMs } = policy;
  requireGate(Number.isInteger(samples) && samples >= 20 && samples <= 200 &&
    [p95Ms, alertMs, recoveryMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 180000) &&
    alertMs < recoveryMs, 'policy');
  const latencies = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    requireGate(await adapter.sample() === true, 'baseline');
    latencies.push(Math.ceil(performance.now() - start));
  }
  const observedP95 = percentile95(latencies);
  requireGate(observedP95 <= p95Ms, 'p95');
  requireGate(await adapter.security() === true, 'access control');
  const started = performance.now();
  let detection;
  try {
    await adapter.stop();
    requireGate(await adapter.unavailable() === true, 'outage not observed');
    requireGate(await adapter.alert('UNAVAILABLE') === true, 'outage alert');
    detection = Math.ceil(performance.now() - started);
    requireGate(detection <= alertMs, 'alert deadline');
  } finally {
    await adapter.restore();
  }
  requireGate(await adapter.sample() === true && await adapter.security() === true, 'recovery');
  requireGate(await adapter.alert('RECOVERED') === true, 'recovery alert');
  const elapsed = Math.ceil(performance.now() - started);
  requireGate(elapsed <= recoveryMs, 'recovery deadline');
  return { schemaVersion: 1, policy: { samples, p95Ms, alertMs, recoveryMs },
    latencies, observedP95, detection, elapsed, productionQualified: false };
}

module.exports = { drill, percentile95 };
