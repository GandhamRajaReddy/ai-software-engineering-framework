// Deterministic replay of one agent-built specimen through the installed CLI.
// This is product/CLI integration evidence, not another model-generation trial.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { sanitizeEnvironment, resolveExecutableForSpawn } = require('../../cli/execution-sandbox');

const execFileAsync = promisify(execFile);
const framework = path.resolve(__dirname, '../..');
const specimen = path.join(framework, 'examples/editor-workshops');
const outputRoot = path.resolve(process.argv[2] || path.join(framework, 'editor-qualification-results'));
const trialId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
const output = path.join(outputRoot, trialId);
const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef-installed-editor-')));
const product = path.join(temporary, 'product');
const tooling = path.join(temporary, 'tooling');
const artifacts = path.join(product, '.asef/editor/artifacts');
const requirements = Array.from({ length: 8 }, (_, i) => `REQ-${String(i + 1).padStart(3, '0')}`);
const report = { schemaVersion: 1, trialId, trialType: 'installed-cli-specimen-replay',
  generationSurface: 'Pre-existing specimen authored in a ChatGPT coding-tool session',
  vendorEditorQualified: false, productionQualified: false, externalDeployment: 'not-performed',
  startedAt: new Date().toISOString(), status: 'RUNNING', observations: [], deploymentObservations: [], interventions: [],
  frameworkPackage: null, requirementCoverage: [], sourceHash: null };
let installedCli;

async function command(executable, args, cwd, label, timeout = 180000) {
  const resolved = resolveExecutableForSpawn(executable, args);
  try {
    const value = await execFileAsync(resolved.executable, resolved.args, {
      cwd, encoding: 'utf8', env: sanitizeEnvironment(process.env), timeout,
      maxBuffer: 8 * 1024 * 1024, windowsHide: true
    });
    return value.stdout;
  } catch (error) {
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, `${label}.failure.log`), `${error.stdout || ''}\n${error.stderr || ''}`);
    try {
      const observation = JSON.parse(error.stdout);
      console.error(JSON.stringify({ check: label, exitCode: observation.exitCode, error: observation.error,
        reportError: observation.reportError,
        failedCases: observation.report?.summary?.cases?.filter(item => item.status !== 'passed').slice(0, 12) }));
      const log = observation.stdoutPath;
      if (typeof log === 'string' && /^\.asef\/editor\/observations\/OBS-[a-f0-9-]+\.stdout\.log$/.test(log)) {
        const body = fs.readFileSync(path.join(product, log), 'utf8');
        console.error(body.slice(0, 3000) + '\n... retained full log ...\n' + body.slice(-5000));
      }
    } catch { console.error(String(error.stderr || '').slice(-3000)); }
    throw new Error(`${label} failed (exit ${error.code ?? 'unknown'}); retained ${label}.failure.log`, { cause: error });
  }
}
async function cli(args, label, { json = true } = {}) {
  const stdout = await command(process.execPath, [installedCli, ...args], product, label);
  return json ? JSON.parse(stdout) : stdout;
}
function writeArtifact(name, value) {
  fs.writeFileSync(path.join(artifacts, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
}
async function checkpoint(stage, tasks) {
  const filename = path.join(product, '.asef/editor/checkpoint.json');
  fs.writeFileSync(filename, JSON.stringify({ schemaVersion: 1, stage,
    summary: `Recorded the workshop specimen's actual stage ${stage} work.`, blockers: [], ...(tasks ? { tasks } : {}) }));
  return cli(['editor', 'checkpoint', '--dir', product, '--record', filename], `stage-${stage}`);
}
function copySpecimen(relative = '') {
  for (const item of fs.readdirSync(path.join(specimen, relative), { withFileTypes: true })) {
    if (['node_modules', 'dist', 'test-results', 'playwright-report', '.asef', '.git'].includes(item.name)) continue;
    const local = path.posix.join(relative, item.name);
    const source = path.join(specimen, local);
    const target = path.join(product, local);
    if (item.isSymbolicLink()) throw new Error('Specimen must not contain links.');
    if (item.isDirectory()) { fs.mkdirSync(target, { recursive: true }); copySpecimen(local); }
    else if (item.isFile()) fs.copyFileSync(source, target);
    else throw new Error('Unsupported specimen input.');
  }
}
async function checks(round) {
  const specs = [
    ['build', 'build-files', 'dist', ['npm', 'run', 'build']],
    ['test', 'node-test-tap', 'stdout', ['node', '--test', '--test-reporter=tap', 'tests/unit.test.mjs']],
    ['browser', 'playwright-json', 'test-results/browser.json', ['npm', 'run', 'test:e2e']],
    ['accessibility', 'axe-json', 'test-results/axe.json', ['npm', 'run', 'test:a11y']],
    ['security', 'npm-audit-json', 'stdout', ['npm', 'audit', '--json']]
  ];
  const records = [];
  for (const [kind, format, filename, argv] of specs) {
    const record = await cli(['editor', 'check', '--dir', product, '--kind', kind, '--host-observation',
      '--report-format', format, '--report', filename, '--timeout-ms', '180000', '--', ...argv], `${round}-${kind}`);
    assert.equal(record.passed, true, `${kind} must pass its actual report`);
    assert.equal(record.report.summary.passed, true);
    records.push(record);
    report.observations.push({ round, id: record.id, kind, format, sourceHash: record.sourceHash,
      caseCount: record.report.summary.caseCount, reportDigest: record.report.sha256 || record.report.digest,
      startedAt: record.startedAt, finishedAt: record.finishedAt });
    console.log(`${round}: ${kind} passed (${record.report.summary.caseCount} reported cases).`);
  }
  return records;
}
async function deliver(records) {
  const cases = records.filter(record => ['test', 'browser'].includes(record.kind))
    .flatMap(record => record.report.summary.cases.map(item => ({ ...item, observationId: record.id })));
  const coverage = requirements.map(id => {
    const matches = cases.filter(item => item.status === 'passed' && new RegExp(`\\b${id}\\b`).test(item.title));
    assert.ok(matches.length, `No actual passing test case covers the predeclared ${id}`);
    return { id, cases: matches.map(item => ({ observationId: item.observationId, caseId: item.id })) };
  });
  report.requirementCoverage = coverage;
  report.sourceHash = records[0].sourceHash;
  writeArtifact('04_patch_contract.md', '# Implemented specimen\nThe complete static directory, allowlisted server, build, and executable acceptance suite are implemented. Actual observations are retained.\n');
  await checkpoint(4, [{ id: 'TASK-001', status: 'completed', summary: 'Implemented the predeclared bounded website and its acceptance checks.', observationIds: records.map(record => record.id) }]);
  writeArtifact('05_verification_report.md', '# Observed verification\nAll five actual report categories passed. Requirement mappings reference the named predeclared cases. This is host self-review, not independent production authorization.\n');
  writeArtifact('verification.json', { schemaVersion: 2, requirements: coverage,
    checks: records.map(record => ({ kind: record.kind, observationIds: [record.id] })) });
  await checkpoint(5);
  writeArtifact('06_deployment_plan.md', '# Deployment preparation\nRun npm ci, npm run build, then node server.mjs. Serve only the allowlisted dist assets; /healthz reports liveness. External TLS, ingress, process supervision and target approval are not exercised here. Roll back by selecting a separately retained, checked artifact. No external deployment was performed.\n');
  await checkpoint(6);
  writeArtifact('07_delivery_report.md', '# Delivery\nThe workshop directory passes its retained build, Node, browser, axe and dependency checks. All eight declared requirements have executed case mappings. Scope: deterministic replay of an agent-built specimen on this host; no vendor-editor or public deployment qualification.\n');
  await checkpoint(7);
  const state = await cli(['editor', 'status', '--dir', product], 'delivered-status');
  assert.equal(state.status, 'DELIVERY_RECORDED');
  assert.equal(state.productionReady, false);
  return state;
}

async function observeLocalDeployment(round) {
  const { createAppServer } = await import(pathToFileURL(path.join(product, 'server.mjs')).href);
  const server = createAppServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const contract = path.join(output, `${round}-deployment-contract.json`);
    fs.writeFileSync(contract, JSON.stringify({
      schemaVersion: 1, target: 'local-staging', origin: `http://127.0.0.1:${server.address().port}`,
      requirementIds: ['REQ-008'],
      cases: [
        { id: 'AC-INDEX', requirementId: 'REQ-008', path: '/', status: 200, bodyIncludes: '<main' },
        { id: 'AC-HEALTH', requirementId: 'REQ-008', path: '/healthz', status: 200, bodyIncludes: '"application":"workshop-directory"' },
        { id: 'AC-MISSING', requirementId: 'REQ-008', path: '/unpublished', status: 404 }
      ]
    }, null, 2) + '\n');
    const observation = await cli(['editor', 'observe-deployment', '--dir', product, '--contract', contract], `${round}-deployment`);
    fs.writeFileSync(path.join(output, `${round}-deployment-observation.json`), JSON.stringify(observation, null, 2) + '\n');
    assert.equal(observation.passed, true);
    assert.equal(observation.productionQualified, false);
    const status = await cli(['editor', 'status', '--dir', product], `${round}-deployment-status`);
    assert.equal(status.deploymentStatus, 'DEPLOYED_OBSERVED');
    assert.equal(status.productionReady, false);
    report.deploymentObservations.push({ round, id: observation.id, artifactDigest: observation.artifactDigest,
      requestCount: observation.checks.length, target: observation.target, passed: observation.passed });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(product); fs.mkdirSync(tooling);
  const packed = JSON.parse(await command('npm', ['pack', '--json', '--pack-destination', temporary], framework, 'pack'));
  assert.equal(packed.length, 1);
  const archive = path.resolve(temporary, packed[0].filename);
  assert.equal(path.dirname(archive), temporary);
  report.frameworkPackage = { filename: path.basename(archive), sha256: crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex') };
  fs.writeFileSync(path.join(tooling, 'package.json'), JSON.stringify({ name: 'asef-editor-qualification-tools', private: true }));
  await command('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--offline', archive], tooling, 'install');
  installedCli = path.join(tooling, 'node_modules/@gandhamrajareddy/ai-software-engineering-framework/bin/asef.js');
  const goal = fs.readFileSync(path.join(__dirname, 'workshops-problem.md'), 'utf8');
  fs.writeFileSync(path.join(product, 'problem.md'), goal);
  fs.writeFileSync(path.join(product, 'AGENTS.md'), '# Existing product instructions\nPreserve this instruction block.\n');
  await cli(['init', product, '--editor'], 'editor-init', { json: false });
  report.frameworkDigest = JSON.parse(fs.readFileSync(path.join(product, '.asef/editor/install.json'), 'utf8')).frameworkDigest;
  assert.match(fs.readFileSync(path.join(product, 'AGENTS.md'), 'utf8'), /^# Existing product instructions/);
  assert.ok(fs.existsSync(path.join(product, '.github/copilot-instructions.md')));
  // All subsequent commands use the portable snapshot copied into the product.
  installedCli = path.join(product, '.asef/framework/bin/asef.js');
  await cli(['editor', 'start', '--dir', product, '--problem-file', path.join(product, 'problem.md'), '--max-rework-cycles', '2'], 'start');
  writeArtifact('00_problem_statement.md', goal); await checkpoint(0);
  writeArtifact('01_requirements_spec.md', goal); await checkpoint(1);
  writeArtifact('02_tech_decision_record.md', '# Stack\nStatic HTML/CSS/JavaScript and built-in Node HTTP meet the no-database, no-external-integration problem. Dev-only Playwright and axe provide real browser/accessibility tests.\n');
  writeArtifact('02_architecture_spec.md', '# Architecture\nA pure event-filter module feeds semantic UI controls. Build copies only public assets to dist. A minimal server exposes only an explicit URL-to-file allowlist plus health. Tests cover source behavior and the built HTTP/browser product.\n');
  writeArtifact('architecture.json', { schemaVersion: 1, stack: 'static', profile: 'static-site-v1', capabilities: ['browser'],
      requiredStack: null, existingStack: null, rationale: 'All content is public and read only.', operations: 'Serve immutable files without a database.' });
  writeArtifact('02_design_brief.md', goal.slice(goal.indexOf('## Design brief'))); await checkpoint(2);
  // The copy happens only after the task/file plan is declared.
  const enumerate = (directory, relative = '') => fs.readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    if (['node_modules', 'dist', 'test-results', 'playwright-report', '.asef', '.git'].includes(item.name)) return [];
    const local = path.posix.join(relative, item.name);
    return item.isDirectory() ? enumerate(path.join(directory, item.name), local) : [local];
  });
  const files = enumerate(specimen).filter(filename => !filename.split('/').some(part => part.startsWith('.')));
  writeArtifact('03_implementation_plan.md', '# Plan\nTASK-001 implements all eight bounded workshop requirements, the production build/server, and predeclared acceptance cases. Tests and deployment configuration are part of the same reviewed specimen.\n');
  writeArtifact('tasks.json', { schemaVersion: 1, requirements,
    tasks: [{ id: 'TASK-001', requirementIds: requirements, dependsOn: [], files,
      checks: ['npm run build', 'npm test', 'npm run test:e2e', 'npm run test:a11y', 'npm audit --json'],
      skills: ['frontend-design', 'webapp-testing'], status: 'pending' }] });
  await checkpoint(3);
  const packet = await cli(['editor', 'context', '--dir', product, '--budget-bytes', '24000'], 'context-packet');
  assert.ok(packet.usage.packetBytes <= 24000);
  assert.equal(packet.goal, goal);
  assert.ok(packet.requiredReferences.some(item => item.path.endsWith('tasks.json')));
  report.contextPacketBytes = packet.usage.packetBytes;
  copySpecimen();
  await command('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], product, 'product-install');
  await deliver(await checks('initial'));
  await observeLocalDeployment('initial');

  // A real post-build mutation must invalidate delivery, even without a source edit.
  fs.appendFileSync(path.join(product, 'dist/index.html'), '\n<!-- unverified output mutation -->\n');
  const changed = await cli(['editor', 'status', '--dir', product], 'mutated-build-status');
  assert.notEqual(changed.status, 'DELIVERY_RECORDED');
  assert.equal(changed.deploymentObservationStatus, 'NOT_DEPLOYED');
  report.interventions.push({ type: 'adversarial-output-mutation', outcome: changed.status,
    note: 'Intentional reliability check, not a hidden product-generation failure.' });
  await cli(['editor', 'reopen', '--dir', product, '--stage', '4', '--reason', 'Rebuild and reverify after the intentional output-mutation qualification.'], 'reopen');
  const final = await deliver(await checks('recovery'));
  await observeLocalDeployment('recovery');
  const resumed = await cli(['editor', 'context', '--dir', product, '--budget-bytes', '24000'], 'resume-context');
  assert.equal(resumed.goal, goal);
  assert.equal(final.reworkCycles, 1);
  report.status = 'PASSED'; report.finalState = final.status; report.reworkCycles = final.reworkCycles;
  console.log('Installed editor specimen: delivery recorded, mutation blocked, rebuild/reverification recovered, original objective retained.');
}

main().catch(error => {
  report.status = 'BLOCKED_OR_FAILED'; report.error = error.message; process.exitCode = 1;
  console.error(error.message);
}).finally(() => {
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(output, { recursive: true });
  const state = path.join(product, '.asef/editor');
  if (fs.existsSync(state)) {
    for (const name of ['workflow.json', 'observation-sequence.json', 'observations', 'artifacts']) {
      const source = path.join(state, name);
      if (fs.existsSync(source)) fs.cpSync(source, path.join(output, name), { recursive: true });
    }
  }
  if (fs.existsSync(path.join(product, 'test-results'))) fs.cpSync(path.join(product, 'test-results'), path.join(output, 'product-reports'), { recursive: true });
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`Qualification evidence retained at ${output}`);
  fs.rmSync(temporary, { recursive: true, force: true });
});
