const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { admit, eligibleBatch, verifyArchitecture } = require('../engine/editor/architecture');
const { FORMATS, parseEditorReport } = require('../engine/editor/reports');
const { checkProjectSecrets } = require('../engine/editor/secret-policy');
const input = require('./dynamic/architecture.json');
function observedReports(decision, summary) {
  return decision.evidence.map((format, i) => ({
    sequence: i + 1, startedAt: new Date(10 * i).toISOString(), finishedAt: new Date(10 * i + 1).toISOString(),
    id: format, kind: format === 'playwright-json' ? 'browser' : FORMATS[format][0], report: { format, summary: format === 'django-runtime-json'
      ? { contractDigest: decision.contractDigest, cases: decision.journeys.map(j => ({ id: 'api:' + j.id, status: 'passed' })) }
      : summary }
  }));
}
const decide = patch => admit({ ...input, ...patch }, 'Add to cart', ['REQ-001'], false);

test('architecture admission preserves constraints, compares candidates and separates development support', () => {
  const result = decide({});
  assert.equal(result.stack, 'django-drf');
  assert.equal(result.ranking.length, 6);
  assert.throws(() => decide({ requiredStack: 'mern' }), /conflict/);
  assert.throws(() => decide({ existingStack: 'springboot-enterprise' }), /migration/);
  assert.throws(() => decide({ constraints: {} }), /explicit/);
  assert.throws(() => decide({ capabilities: [...input.capabilities, 'worker'] }), /unsupported/);
  assert.throws(() => decide({ journeys: [] }), /journey/);
  assert.throws(() => decide({ stack: 'static', profile: 'static-site-v1', requiredStack: null, capabilities: ['browser'] }), /dynamic/);
  const dev = decide({ profile: 'development-only', stack: 'mern', requiredStack: 'mern' });
  assert.throws(() => verifyArchitecture(dev), /development-only/);
});

test('all journey layers must map to selected reports for the exact contract', () => {
  const decision = { ...decide({}), journeys: input.journeys, contractDigest: 'a'.repeat(64) };
  const build = { files: [{ path: 'dist/app.js', sha256: '1'.repeat(64) }] };
  const records = observedReports(decision, { contractDigest: decision.contractDigest, cases: [{ scripts: [build.files[0].sha256] }] });
  const cases = records.map(r => ({ observationId: r.id, caseId: r.id === 'django-runtime-json' ? 'api:REQ-001' : 'postgres:REQ-001' }));
  const mapping = { checks: [{ observationIds: records.map(r => r.id) }], requirements: [{ id: 'REQ-001', cases }] };
  verifyArchitecture(decision, mapping, records, build);
  assert.throws(() => verifyArchitecture({ ...decision, contractDigest: 'b'.repeat(64) }, mapping, records, build), /changed/);
  assert.throws(() => verifyArchitecture(decision, mapping, records, { files: [] }), /served scripts/);
  const runtime = records.find(r => r.id === 'django-runtime-json');
  const start = runtime.startedAt;
  runtime.startedAt = records.find(r => r.id === 'postgres-journey-json').finishedAt;
  assert.throws(() => verifyArchitecture(decision, mapping, records, build), /follow completed/);
  runtime.startedAt = start;
  cases.shift();
  assert.throws(() => verifyArchitecture(decision, mapping, records, build), /pytest/);
  mapping.checks[0].observationIds.pop();
  assert.throws(() => verifyArchitecture(decision, mapping, records, build), /npm-audit/);
});

test('scheduler defers dependent tasks, case aliases and concurrent migrations', () => {
  const task = (id, file, dependsOn = []) => ({ id, files: [file], dependsOn, status: 'pending' });
  const tasks = [task('a','api/migrations/001.py'), task('b','ui.jsx'), task('c','UI.jsx'),
    task('d','other/migrations/002.py'), task('e','journey.js',['b'])];
  assert.deepEqual(eligibleBatch(tasks).map(t => t.id), ['a','b']);
  tasks[1].status = 'completed';
  assert.deepEqual(eligibleBatch(tasks).map(t => t.id), ['a','c','e']);
});

test('pytest demands executed calls, complete collection and clean phases', () => {
  const phase = { outcome: 'passed', duration: 0.1 };
  const value = { exitcode: 0, created: 1, duration: 1, collectors: [{ outcome: 'passed', result: [] }],
    summary: { total: 1, collected: 1, passed: 1 }, tests: [{ nodeid: 'x.py::test_value', outcome: 'passed', setup: phase, call: phase, teardown: phase }] };
  const parse = data => parseEditorReport('pytest-json', 'test', JSON.stringify(data)).passed;
  assert.equal(parse(value), true);
  assert.equal(parse({ ...value, tests: [{ ...value.tests[0], call: undefined }] }), false);
  assert.equal(parse({ ...value, collectors: [{ outcome: 'failed' }] }), false);
  assert.equal(parse({ ...value, summary: { ...value.summary, skipped: 1 } }), false);
  assert.throws(() => parse({ ...value, tests: [] }));
});

test('Bandit rejects unscanned files, suppressions and tool errors', () => {
  const metric = { loc: 4, nosec: 0, skipped_tests: 0, 'SEVERITY.LOW': 0, 'SEVERITY.MEDIUM': 0,
    'SEVERITY.HIGH': 0, 'SEVERITY.UNDEFINED': 0 };
  const parse = patch => parseEditorReport('bandit-json', 'security', JSON.stringify({
    generated_at: new Date().toISOString(), metrics: { _totals: metric, 'app.py': metric }, results: [], errors: [], ...patch })).passed;
  assert.equal(parse({}), true);
  assert.equal(parse({ errors: ['collection error'] }), false);
  assert.equal(parse({ metrics: { _totals: metric, 'app.py': { ...metric, nosec: 1 } } }), false);
  assert.throws(() => parse({ metrics: {} }));
});

test('project exclusions preserve existing rules and forced staging blocks credentials without printing them', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-secret-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'keep-me');
  require('../engine/editor/installer').installEditorProject(root);
  assert.equal(git('check-ignore', 'keep-me', '.env.production', 'api/.env.qa', '.env.example').trim().split('\n').length, 3);
  fs.mkdirSync(path.join(root, 'api'));
  fs.writeFileSync(path.join(root, 'api/.gitignore'), '!.env.qa\n');
  fs.writeFileSync(path.join(root, 'api/.env.qa'), 'fixture');
  assert.throws(() => require('../engine/editor/installer').verifyEditorInstallation(root), /nested ignore/);
  fs.unlinkSync(path.join(root, 'api/.env.qa'));
  fs.writeFileSync(path.join(root, '.env.production'), 'fixture');
  git('add', '-f', '.env.production');
  assert.throws(() => checkProjectSecrets(root), /Git index/);
  git('rm', '--cached', '.env.production');
  fs.writeFileSync(path.join(root, 'settings.txt'), 'postgresql://user:fixture@localhost/db');
  git('add', 'settings.txt');
  assert.throws(() => checkProjectSecrets(root), error => /staged/.test(error.message) && !error.message.includes('fixture'));
});

test('persistent journeys require explicit ownership evidence', () => {
  const result = { id: 'REQ-001', scripts: ['a'.repeat(64)], denied: true, mutation: true, persisted: true, fresh: true };
  const parse = patch => parseEditorReport('postgres-journey-json', 'browser', JSON.stringify({
    schemaVersion: 1, contractDigest: 'f'.repeat(64), results: [{ ...result, ...patch }]
  })).passed;
  assert.equal(parse({}), false);
  assert.equal(parse({ ownership: false }), false);
  assert.equal(parse({ ownership: true }), true);
});

test('reviewer contract rejects ambiguous IDs and fields that a probe cannot observe', () => {
  const { validateDynamicContract } = require('../engine/editor/architecture');
  const contract = require('./dynamic/reviewer.json');
  validateDynamicContract(contract);
  assert.throws(() => validateDynamicContract({ ...contract, requirementIds: ['REQ-001','REQ-001'] }));
  assert.throws(() => validateDynamicContract({ ...contract, journeys: [{ ...contract.journeys[0], amount: 5 }] }));
  assert.throws(() => validateDynamicContract({ ...contract, browserOnly: ['REQ-001'] }));
  assert.throws(() => validateDynamicContract({ ...contract, payment: true }));
});

const booking = require('./dynamic/booking.json');
const reviewed = { ...require('./dynamic/reviewer.json'), schemaVersion: 2, requirementIds: ['REQ-002'], journeys: [booking] };

test('transition admission rejects incomplete, ambiguous or unobservable contracts', () => {
  const { validateDynamicContract, enforceReview } = require('../engine/editor/architecture');
  validateDynamicContract(reviewed);
  assert.throws(() => validateDynamicContract({ ...reviewed, schemaVersion: 1 }));
  assert.throws(() => enforceReview({ ...reviewed, journeys: [] }, reviewed));
  for (const mutate of [
    j => { j.table = 'bad table'; },
    j => { j.steps[0].api = '//other'; },
    j => { j.steps[0].actor = 'owner'; },
    j => { j.steps[1].id = j.steps[0].id; },
    j => { j.steps[1].status = 200; },
    j => { j.steps[2].after = 'paid'; },
    j => { j.steps[3].before = 'unknown'; },
    j => { j.steps[3].status = 500; },
    j => { j.steps[3].body = { data: {} }; },
    j => { j.steps[3].optional = true; },
    j => j.steps.pop()
  ]) {
    const journey = structuredClone(booking);
    mutate(journey);
    assert.throws(() => validateDynamicContract({ ...reviewed, journeys: [journey] }));
  }
});

test('reviewed related tables require complete bounded snapshots and preserve denial invariants', () => {
  const { validateDynamicContract, enforceReview } = require('../engine/editor/architecture');
  const legacy = structuredClone(reviewed);
  delete legacy.journeys[0].relatedTables;
  validateDynamicContract(legacy);
  assert.throws(() => enforceReview(legacy, reviewed), /reviewer journeys/);
  for (const mutate of [
    j => { j.relatedTables = []; },
    j => { j.relatedTables[0].table = j.table; },
    j => { j.relatedTables[0].table = 'inventory;'; },
    j => { j.relatedTables[0].table = 'x'.repeat(64); },
    j => { j.relatedTables[0].columns = ['stock', 'stock']; },
    j => { j.relatedTables[0].states.pop(); },
    j => { j.relatedTables[0].states[0] = [[7]]; },
    j => { j.relatedTables[0].states[1] = [[7, 0]]; },
    j => { j.relatedTables[0].states[3] = [[7, true]]; },
    j => { j.relatedTables[1].states[6] = []; },
    j => { j.relatedTables[1].states[4] = Array(33).fill([1,7]); },
    j => { j.relatedTables[1].sql = 'SELECT 1'; }
  ]) {
    const contract = structuredClone(reviewed);
    mutate(contract.journeys[0]);
    assert.throws(() => validateDynamicContract(contract), /related/);
  }
});

test('a v2 contract in the editor account remains untrusted even when chmod read-only', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-review-'));
  const file = path.join(dir, 'review.json');
  t.after(() => { fs.chmodSync(file, 0o600); fs.rmSync(dir, { recursive: true }); });
  fs.writeFileSync(file, JSON.stringify(reviewed), { mode: 0o444 });
  assert.throws(() => require('../engine/editor/reviewer-contract').readReviewerFile(__dirname, file), /protected|root-owned/);
});

test('v2 requires the exact reviewed ordered operations, digest and served build', () => {
  const decision = { ...decide({}), journeys: [booking], contractDigest: 'a'.repeat(64), reviewerDigest: 'b'.repeat(64) };
  const build = { files: [{ path: 'dist/app.js', sha256: 'c'.repeat(64) }] };
  const steps = booking.steps.map(({ id }) => ({ id, status: 'passed' }));
  function verify(executed, patch = {}) {
    const raw = { schemaVersion: 2, contractDigest: decision.contractDigest, reviewerDigest: decision.reviewerDigest,
      results: [{ id: booking.id, scripts: [build.files[0].sha256], steps: executed }], ...patch };
    const summary = parseEditorReport('postgres-journey-json', 'browser', JSON.stringify(raw));
    const records = observedReports(decision, summary);
    const cases = records.map(r => ({ observationId: r.id, caseId: (r.id === 'django-runtime-json' ? 'api:' : 'postgres:') + booking.id }));
    const mapping = { checks: [{ observationIds: records.map(r => r.id) }], requirements: [{ id: booking.id, cases }] };
    verifyArchitecture(decision, mapping, records, build);
  }
  verify(steps);
  assert.throws(() => verify(steps.slice(1)), /executed steps/);
  assert.throws(() => verify(steps.toReversed()), /executed steps/);
  assert.throws(() => verify([...steps, steps[0]]), /transition evidence/);
  assert.throws(() => verify([{ ...steps[0], status: 'skipped' }, ...steps.slice(1)]), /transition evidence/);
  assert.throws(() => verify(steps, { reviewerDigest: 'e'.repeat(64) }), /reviewer/);
  assert.throws(() => verify(steps, { schemaVersion: 1, reviewerDigest: undefined }), /transition evidence/);
  assert.throws(() => verify(steps, { contractDigest: 'e'.repeat(64) }), /contract changed/);
});

test('pinned capability registry resolves exact environments and fails closed on unsupported services', () => {
  const { registry, lookup } = require('../engine/registries/editor-capabilities');
  assert.equal(registry.productionQualified, false);
  assert.equal(lookup('constructor'), null);
  assert.equal(lookup('__proto__'), null);
  const result = decide({ requiredServices: ['postgres'], environment: 'disposable-loopback' });
  assert.deepEqual(result.services, ['django', 'postgres']);
  assert.equal(result.registryVersion, 1);
  assert.deepEqual(decide({ requiredRegistryVersion: 1 }), decide({}));
  for (const version of [0, 2, '1', null, true]) {
    assert.throws(() => decide({ requiredRegistryVersion: version }), /incompatible editor registry version/);
  }
  assert.throws(() => decide({ profile: 'python-react-postgres-single-host-v2' }), /unknown profile/);
  assert.equal(result.productionQualified, false);
  assert.throws(() => result.adapters.push('custom'));
  assert.throws(() => registry.adapters['web-build-v1'].checks.browser.pop());
  for (const patch of [
    { requiredServices: ['postgres','redis'] }, { requiredServices: ['postgres','postgres'] },
    { requiredServices: null }, { requiredServices: 'postgres' }, { environment: 'production' },
    { services: ['redis'] }, { adapters: [] }, { evidence: [] }, { productionQualified: true },
    { profile: '__proto__' }, { profile: 'node-http-single-host-v1' }
  ]) assert.throws(() => decide(patch), /Architecture/);
  for (const capability of registry.unsupported) {
    const capabilities = [...input.capabilities, capability];
    assert.throws(() => decide({ capabilities }), /unsupported/);
    const dev = decide({ capabilities, profile: 'development-only' });
    assert.equal(dev.evidence, null);
    assert.equal(dev.productionQualified, false);
    assert.throws(() => verifyArchitecture(dev), /development-only/);
  }
});

test('every registered check is mandatory in its declared category', () => {
  const { registry, verifyReports } = require('../engine/registries/editor-capabilities');
  for (const [id, profile] of Object.entries(registry.profiles)) {
    assert.equal(profile.productionQualified, false);
    assert.deepEqual(new Set(profile.checks.map(c => c.kind)), new Set(['test','build','accessibility','security','browser']));
    const records = profile.checks.map(({ kind, formats }) => ({ kind, report: { format: formats[0] } }));
    verifyReports(id, records);
    for (const [i, check] of profile.checks.entries()) {
      const rest = records.filter((_, index) => index !== i);
      assert.throws(() => verifyReports(id, rest), /missing/);
      assert.throws(() => verifyReports(id, [...rest, { ...records[i], kind: 'wrong' }]), /missing/);
      for (const format of check.formats) verifyReports(id, [...rest, { kind: check.kind, report: { format } }]);
    }
  }
  assert.throws(() => verifyReports('unknown', []), /no integrated/);
});

test('planner and editor agree on explicit capability and service requirements without granting controller authority', () => {
  const { ArchitecturePlanner } = require('../engine/planning/architecture-planner');
  const plan = problemStatement => new ArchitecturePlanner().planArchitecture({ problemStatement, proposedStack: 'django-drf' });
  const allowed = 'Build with Django.\nRequired capabilities: browser, api, postgres\nRequired services: postgres';
  assert.deepEqual(plan(allowed).editorSupport.profiles, [input.profile]);
  assert.equal(plan(allowed).productionProfile, null);
  assert.equal(admit(input, allowed, ['REQ-001'], false).profile, input.profile);
  for (const extra of ['Required services: redis', 'Required capabilities: worker', 'Must use Celery', 'Requires WebSockets']) {
    const scope = allowed + '\n' + extra;
    assert.deepEqual(plan(scope).editorSupport.profiles, []);
    assert.throws(() => admit(input, scope, ['REQ-001'], false), /required|unsupported/);
  }
  assert.throws(() => admit(input, 'Required services: postgres,', ['REQ-001'], false), /invalid/);
  for (const scope of ['Use Django without Redis', 'Use Django without using Redis', 'Do not use Redis with Django']) {
    assert.deepEqual(plan(scope).editorSupport.profiles, [input.profile]);
  }
  const java = new ArchitecturePlanner().planArchitecture({ problemStatement: 'Use Java Spring Boot.' });
  assert.deepEqual(java.editorSupport.profiles, []);
  assert.equal(java.editorSupport.productionQualified, false);
});

test('independent dynamic review refuses unsigned authority and legacy unprotected contracts', () => {
  const { issueReview } = require('../engine/verification/dynamic-acceptance');
  const { generateKeyPairSync } = require('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const options = { projectDir: path.join(__dirname, 'dynamic'), reviewerFile: path.join(__dirname, 'dynamic/reviewer.json') };
  assert.throws(() => issueReview(options, privateKey), /public key/);
  assert.throws(() => issueReview(options, publicKey), /outside/);
  assert.throws(() => issueReview({ ...options, projectDir: path.resolve(__dirname, '../engine') }, publicKey), /protected v2/);
});

test('v2 replay requires a restarted image identity and retains no arbitrary marker text', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-replay-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'tests/dynamic'), { recursive: true });
  fs.copyFileSync(require.resolve('./dynamic/retain'), path.join(cwd, 'tests/dynamic/retain.js'));
  fs.mkdirSync(path.join(cwd, '.data'));
  fs.mkdirSync(path.join(cwd, '.asef/editor'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.asef/editor/workflow.json'), JSON.stringify({
    stages: [null, null, { artifacts: {} }, null, null, { status: 'COMPLETED' }]
  }));
  const run = () => execFileSync(process.execPath, ['tests/dynamic/retain.js', '0'], {
    cwd, env: { ...process.env, ASEF_BOOKING_REVIEW: 'v2' }
  });
  assert.throws(run);
  const marker = path.join(cwd, '.data/graph-image');
  fs.writeFileSync(marker, 'untrusted fixture text');
  assert.throws(run);
  const digest = 'sha256:' + 'b'.repeat(64);
  fs.writeFileSync(marker, digest);
  assert.throws(run);
  const recovery = { archiveDigest: 'a'.repeat(64), statuses: [200, 409], lockedRequests: 2,
    restored: true, migrationReversed: true, freshCluster: true, truncatedRejected: true };
  const write = patch => fs.writeFileSync(path.join(cwd, '.data/recovery.json'),
    JSON.stringify({ ...recovery, ...patch, extra: 'untrusted fixture text' }));
  for (const patch of [{ statuses: [200, 200] }, { lockedRequests: 1 }, { restored: false },
    { archiveDigest: 'invalid' }, { migrationReversed: false }, { freshCluster: false },
    { truncatedRejected: undefined }, { truncatedRejected: 1 }]) {
    write(patch);
    assert.throws(run);
  }
  write({});
  run();
  const directory = path.join(cwd, 'editor-qualification-results');
  const records = fs.readdirSync(directory).map(name => JSON.parse(fs.readFileSync(path.join(directory, name))));
  assert.equal(records.filter(r => r.status === 'FAILED' && r.restartedWebImage === null).length, 2);
  const passed = records.filter(r => r.status === 'EDITOR_CHECKS_PASSED');
  assert.equal(passed.length, 1);
  assert.equal(passed[0].restartedWebImage, digest);
  assert.deepEqual(passed[0].recovery, recovery);
  assert.ok(!JSON.stringify(records).includes('untrusted fixture text'));
});

test('index scanning covers binary-marked blobs even after commit and worktree replacement', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const marker = 'github_pat_' + 'x'.repeat(50);
  fs.writeFileSync(path.join(root, 'seed.bin'), '\0' + marker);
  git('add', 'seed.bin');
  fs.writeFileSync(path.join(root, 'seed.bin'), 'clean');
  const blocked = () => assert.throws(() => checkProjectSecrets(root),
    e => /staged/.test(e.message) && !e.message.includes(marker));
  blocked();
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'synthetic');
  blocked();
  git('add', 'seed.bin');
  checkProjectSecrets(root);
});

test('private service files are scoped and removed on rotation, failure and partial provision',
  { skip: process.platform === 'win32' }, async t => {
    const { withServiceSecrets } = require('../engine/qualification/service-secrets');
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-private-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const projectDir = path.join(directory, 'product');
    fs.mkdirSync(projectDir, { mode: 0o700 });
    let prior;
    for (const marker of ['first', 'second']) {
      const options = { directory, projectDir, names: ['DB_PASSWORD'], resolve: () => Buffer.from(marker),
        run(files) {
          assert.deepEqual(Object.keys(files), ['DB_PASSWORD']);
          assert.notEqual(files.DB_PASSWORD, prior);
          prior = files.DB_PASSWORD;
          assert.equal(fs.statSync(prior).mode & 0o777, 0o400);
          assert.equal(fs.readFileSync(prior, 'utf8'), marker);
        } };
      await withServiceSecrets(options);
      assert.equal(fs.existsSync(prior), false);
      await assert.rejects(withServiceSecrets({ ...options, directory: projectDir }), /outside/);
      await assert.rejects(withServiceSecrets({ ...options, run() { throw Error(marker); } }),
        e => /execution failed/.test(e.message) && !e.message.includes(marker));
      await assert.rejects(withServiceSecrets({ ...options, names: ['DB_PASSWORD', 'OTHER'],
        resolve: name => name === 'OTHER' ? null : Buffer.from(marker) }), /provisioning/);
      assert.deepEqual(fs.readdirSync(directory), ['product']);
    }
  });

test('HTTPS staging requires an exact origin, digest, rollout and verifier-owned host key', () => {
  const { stagingBinding } = require('../engine/deployment/dynamic-staging');
  const target = { origin: 'https://stage.example.test', image: 'sha256:' + 'a'.repeat(64),
    rollout: 'deploy-1', hostKey: require('node:crypto').generateKeyPairSync('ed25519').publicKey };
  assert.equal(stagingBinding(target).origin, target.origin);
  for (const origin of ['https://user@stage.example.test', 'http://stage.example.test', 'https://127.0.0.1',
    'https://stage.example.test/', 'https://stage.example.test?x', 'https://stage.localhost']) {
    assert.throws(() => stagingBinding({ ...target, origin }));
  }
  for (const patch of [{ image: 'latest' }, { rollout: '' }, { hostKey: null }]) {
    assert.throws(() => stagingBinding({ ...target, ...patch }));
  }
});

test('TLS host agent rejects stale images, unhealthy services, redirects and replay across phases',
  { skip: process.platform !== 'linux' }, async t => {
    const crypto = require('node:crypto');
    const tls = require('node:tls');
    const dns = require('node:dns');
    const { stagingBinding, verifyServingHost, checkHostSignature } = require('../engine/deployment/dynamic-staging');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asef-tls-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-days', '1', '-subj', '/CN=stage.example.test', '-addext', 'subjectAltName=DNS:stage.example.test',
      '-keyout', 'key', '-out', 'cert'], { cwd: dir, stdio: 'ignore' });
    const cert = fs.readFileSync(path.join(dir, 'cert'));
    const trust = tls.getCACertificates();
    t.after(() => tls.setDefaultCACertificates(trust));
    tls.setDefaultCACertificates([cert.toString()]);
    const lookup = dns.lookup;
    t.mock.method(dns, 'lookup', (name, options, done) => name === 'stage.example.test'
      ? options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
      : lookup(name, options, done));
    const keys = crypto.generateKeyPairSync('ed25519');
    let change = {};
    const server = require('node:https').createServer({ key: fs.readFileSync(path.join(dir, 'key')), cert },
      (req, res) => {
        if (change.redirect) return res.writeHead(302, { Location: '/' }).end();
        const nonce = new URL(req.url, target.origin).searchParams.get('nonce');
        const response = { schemaVersion: 1, purpose: 'asef-serving-host', nonce, ...challenge.staging,
          source: challenge.source, build: challenge.build, healthy: true, ...change };
        res.end(crypto.sign(null, Buffer.from(JSON.stringify(response)), keys.privateKey).toString('hex'));
      });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const target = { origin: 'https://stage.example.test:' + server.address().port,
      image: 'sha256:' + 'a'.repeat(64), rollout: 'release-1', hostKey: keys.publicKey };
    const challenge = { nonce: 'a'.repeat(64), staging: stagingBinding(target), source: 'b'.repeat(64), build: 'c'.repeat(64) };
    const first = await verifyServingHost(target, challenge, 'before');
    assert.throws(() => checkHostSignature(target, challenge, 'after', first.signature), /mismatch/);
    await verifyServingHost(target, challenge, 'after');
    for (change of [{ image: 'old' }, { healthy: false }, { source: 'older' }, { rollout: 'rollback' }, { redirect: true }]) {
      await assert.rejects(verifyServingHost(target, challenge, 'after'), /mismatch|unavailable/);
    }
  });

test('reference probes reject public targets and cannot admit unqualified product profiles', async () => {
  const { checkCart } = require('../engine/qualification/cart-runtime');
  const { registry, lookup } = require('../engine/registries/editor-capabilities');
  for (const id of ['mern-cart-v1', 'typescript-cart-v1', 'spring-reservation-v1']) {
    assert.equal(registry.referenceProbes[id].productionQualified, false);
    assert.equal(lookup(id), null);
  }
  await assert.rejects(checkCart({ origin: 'https://example.test', bundle: 'fake' }), /match/);
});
