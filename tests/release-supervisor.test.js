const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const load = () => require('../engine/operations/release-supervisor');
const config = { mode: 'recover-approved', expectActive: true };
function controller(observations, recovery) {
  const calls = [];
  const value = {
    calls,
    locked: async fn => { calls.push('lock'); return fn(); },
    status: async () => {
      calls.push('status');
      const result = observations.shift();
      if (result instanceof Error) throw result;
      return result;
    },
    probeRoute: async (_release, cases) => { calls.push(['probe', cases.map(item => item.id)]); },
    recover: async () => { calls.push('recover'); if (recovery instanceof Error) throw recovery; return recovery; },
    release: () => { throw new Error('Supervisor must never promote'); },
    approve: () => { throw new Error('Supervisor must never approve'); }
  };
  return value;
}
const active = { artifactDigest: 'sha256:' + '1'.repeat(64), url: 'http://127.0.0.1:8090', cases: [
  { id: 'health', method: 'GET' }, { id: 'business', method: 'GET' }, { id: 'compute', method: 'POST' }
] };

test('supervisor checks healthy approved release including GET business cases without recovery or promotion', async () => {
  const c = controller([active]);
  const result = await load().observeRelease(c, config);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'HEALTHY');
  assert.equal(result.recoveryAttempted, false);
  assert.deepEqual(c.calls, ['lock', 'status', ['probe', ['health', 'business']]]);
});

test('supervisor reconciles an unhealthy approved release once and independently observes the result', async () => {
  const c = controller([new Error('unhealthy'), active], active);
  const result = await load().observeRelease(c, config);
  assert.equal(result.ok, true);
  assert.equal(result.recoveryAttempted, true);
  assert.equal(c.calls.filter(value => value === 'recover').length, 1);
  assert.equal(c.calls.filter(value => value === 'status').length, 2);
});

test('supervisor never reports a failed recovery or empty destination as healthy', async () => {
  for (const observations of [[new Error('unhealthy'), new Error('still unhealthy')], [new Error('transition'), null]]) {
    const result = await load().observeRelease(controller(observations, active), config);
    assert.equal(result.ok, false);
    assert.notEqual(result.status, 'HEALTHY');
  }
  const failed = await load().observeRelease(controller([new Error('unhealthy')], new Error('no healthy destination')), config);
  assert.equal(failed.status, 'RECOVERY_FAILED');
  assert.equal(failed.ok, false);
});

test('observe mode performs no repair; a stopped release is never automatically restarted', async () => {
  const observed = controller([new Error('unhealthy')]);
  assert.equal((await load().observeRelease(observed, { ...config, mode: 'observe' })).ok, false);
  assert.equal(observed.calls.includes('recover'), false);
  const stopped = controller([null]);
  assert.equal((await load().observeRelease(stopped, config)).ok, false);
  assert.equal(stopped.calls.includes('recover'), false);
  const allowed = await load().observeRelease(controller([null]), { ...config, expectActive: false });
  assert.equal(allowed.status, 'INACTIVE');
  assert.equal(allowed.ok, true);
});

test('supervisor configuration must be explicit, private, and outside the generated product', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-supervision-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'product');
  const controllerDir = path.join(root, 'controller');
  fs.mkdirSync(workspace); fs.mkdirSync(controllerDir, { mode: 0o700 });
  const filename = path.join(root, 'operations.json');
  const value = { schemaVersion: 1, workspace, controllerDir, mode: 'recover-approved', expectActive: true };
  fs.writeFileSync(filename, JSON.stringify(value), { mode: 0o600 });
  assert.deepEqual(load().readSupervisorConfiguration(filename), value);
  fs.writeFileSync(path.join(workspace, 'operations.json'), JSON.stringify(value), { mode: 0o600 });
  assert.throws(() => load().readSupervisorConfiguration(path.join(workspace, 'operations.json')), /outside/);
  fs.writeFileSync(filename, JSON.stringify({ ...value, mode: 'promote' }));
  assert.throws(() => load().readSupervisorConfiguration(filename), /mode/);
  fs.writeFileSync(filename, JSON.stringify({ ...value, expectActive: undefined }));
  assert.throws(() => load().readSupervisorConfiguration(filename), /expectActive/);
});

test('service drill enforces nearest-rank p95 and restores even when detection fails', async () => {
  const { drill, percentile95 } = require('../engine/operations/service-drill');
  assert.equal(percentile95([...Array(18).fill(10), 5000, 200]), 200);
  assert.throws(() => percentile95(Array(19).fill(1)));
  assert.throws(() => percentile95(Array(20).fill(NaN)));
  const policy = { samples: 20, p95Ms: 1000, alertMs: 3000, recoveryMs: 5000 };
  let restored = 0;
  const adapter = { sample: () => true, security: () => true, stop() {}, unavailable: () => true,
    restore() { restored++; }, alert: () => true };
  await assert.rejects(drill(policy, { ...adapter, security: () => false }), /access control/);
  assert.equal(restored, 0);
  await assert.rejects(drill(policy, { ...adapter, unavailable: () => false }), /outage not observed/);
  await assert.rejects(drill(policy, { ...adapter, alert: () => false }), /outage alert/);
  await assert.rejects(drill(policy, { ...adapter, alert: event => event === 'UNAVAILABLE' }), /recovery alert/);
  assert.equal(restored, 3);
  await assert.rejects(drill({ ...policy, samples: 0 }, adapter), /policy/);
});

test('service drill measures a real loopback outage, recovery and alert sequence', async t => {
  const { drill } = require('../engine/operations/service-drill');
  const { requestOnce } = require('../engine/deployment/health-checker');
  const events = [];
  const server = require('node:http').createServer((req, res) => {
    res.writeHead(req.url === '/private' ? 403 : 200).end();
  });
  const start = () => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const stop = () => new Promise(resolve => server.close(resolve));
  await start();
  t.after(stop);
  let origin = 'http://127.0.0.1:' + server.address().port;
  const result = await drill({ samples: 20, p95Ms: 2000, alertMs: 5000, recoveryMs: 10000 }, {
    sample: async () => (await requestOnce(origin)).statusCode === 200,
    security: async () => (await requestOnce(origin + '/private')).statusCode === 403,
    stop,
    unavailable: async () => {
      try { await requestOnce(origin); return false; }
      catch (error) { return ['ECONNREFUSED', 'ECONNRESET'].includes(error.code); }
    },
    async restore() { await start(); origin = 'http://127.0.0.1:' + server.address().port; },
    alert(event) { events.push(event); return true; }
  });
  assert.deepEqual(events, ['UNAVAILABLE', 'RECOVERED']);
  assert.equal(result.latencies.length, 20);
  assert.equal(result.productionQualified, false);
});
