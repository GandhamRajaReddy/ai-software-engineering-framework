// Run against the installed CLI in the disposable product root.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['.asef/framework/bin/asef.js', 'editor', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 2 ** 21 }));
const write = (name, value) => fs.writeFileSync('.asef/editor/artifacts/' + name,
  typeof value === 'string' ? value : JSON.stringify(value));
const checkpoint = (stage, extra = {}) => {
  write('checkpoint.json', { schemaVersion: 1, stage, summary: 'Disposable cart replay stage ' + stage, blockers: [], ...extra });
  return cli('checkpoint', '--record', '.asef/editor/artifacts/checkpoint.json');
};
const booking = Boolean(process.env.ASEF_BOOKING_REVIEW);
const requirements = booking ? ['REQ-001','REQ-002'] : ['REQ-001'];
if (process.argv[2] === 'plan') {
  if (booking) {
    const architecture = require('./architecture.json');
    architecture.journeys.unshift(require('./booking.json'));
    write('architecture.json', architecture);
  }
  write('00_problem_statement.md', 'Add to cart using Django and PostgreSQL.');
  checkpoint(0);
  write('01_requirements_spec.md', 'REQ-001: Authenticate, increment cart quantity and restore after reload.' +
    (booking ? '\nREQ-002: Reserve once, deny unauthorized requests and restore booking state.' : ''));
  checkpoint(1);
  write('02_architecture_spec.md', 'React consumes a session-protected Django REST endpoint backed by PostgreSQL.');
  write('02_tech_decision_record.md', 'Django sessions avoid a separate authentication service.');
  write('02_design_brief.md', 'A keyboard accessible cart button and quantity output.');
  checkpoint(2);
  const tasks = [['server.py'], ['cart.jsx'], ['test_cart.py', 'cart.spec.js']].map((files, index) => ({
    id: 'TASK-00' + (index + 1), files, requirementIds: requirements, status: 'pending',
    checks: ['Run installed acceptance suite'], dependsOn: [], skills: ['webapp-testing']
  }));
  write('03_implementation_plan.md', 'Independent server, client and test work against the approved contract.');
  write('tasks.json', { schemaVersion: 1, requirements, tasks });
  checkpoint(3);
  assert.equal(cli('context').readyBatch.length, 3);
  write('04_patch_contract.md', 'Replayed checked-in cart fixture, no live generation.');
  checkpoint(4, { tasks: tasks.map(({ id }) => ({ id, status: 'completed', summary: 'Fixture installed' })) });
} else {
  const records = process.argv.slice(2).map(file => JSON.parse(fs.readFileSync(file)));
  const checks = [...new Set(records.map(r => r.kind))].map(kind => ({
    kind, observationIds: records.filter(r => r.kind === kind).map(r => r.id)
  }));
  const mapped = requirements.map(id => ({
    id, cases: records.filter(r => ['browser','test'].includes(r.kind)).map(r => {
      const item = r.report.summary.cases.find(c => c.id.includes(id) || c.title.includes(id) ||
        c.id.includes(id === 'REQ-001' ? 'test_cart_access' : 'test_booking_access'));
      assert.ok(item, 'Missing ' + id + ' in ' + r.report.format);
      return { observationId: r.id, caseId: item.id };
    })
  }));
  write('verification.json', { schemaVersion: 2, requirements: mapped, checks });
  write('05_verification_report.md', 'Local cart evidence only. No production deployment.');
  const status = checkpoint(5);
  assert.equal(status.verificationStatus, 'EDITOR_CHECKS_PASSED');
  assert.equal(status.productionReady, false);
  assert.equal(status.acceptancePolicy.profile, 'python-react-postgres-single-host-v1');
  const original = fs.readFileSync('dist/app.js');
  try {
    fs.appendFileSync('dist/app.js', '\n// stale output');
    assert.ok(cli('status').stale.some(entry => entry.stage === 5), 'stale build accepted');
  } finally {
    fs.writeFileSync('dist/app.js', original);
  }
  assert.equal(cli('status').stale.length, 0);
  console.log('Rejected a modified build after acceptance.');
  const values = fs.readFileSync('.env.asef-test', 'utf8').split('\n')
    .filter(line => /^(DB_PASSWORD|SESSION_ID|OTHER_SESSION_ID)=/.test(line)).map(line => line.split('=')[1]);
  assert.equal(values.length, 3);
  for (const dir of ['.asef/editor/observations', 'dist']) {
    for (const name of fs.readdirSync(dir)) {
      const bytes = fs.readFileSync(dir + '/' + name);
      if (values.some(value => bytes.includes(value))) throw Error('Test credential in evidence or build.');
    }
  }
  console.log(status.verificationStatus);
}
