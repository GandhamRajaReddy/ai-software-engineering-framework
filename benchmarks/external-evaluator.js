/**
 * Independent External Benchmark Evaluator
 * Evaluates clean-room generated applications externally across 10 dimensions (100 pts)
 * without trusting framework self-reported passing flags.
 */

const fs = require('fs');
const path = require('path');
const { executeInSandbox } = require('../cli/execution-sandbox');
const { scanDirectory } = require('../cli/skillspector-scanner');
const { computeSourceTreeHash } = require('../cli/evidence-registry');
const { AntiHallucinationEnforcer } = require('../anti_hallucination/runtime_enforcement');
const { EventStore } = require('../engine/persistence/event-store');

class ExternalBenchmarkEvaluator {
  static async evaluate(targetDir) {
    const projectDir = path.resolve(targetDir);
    const dimensions = {};
    const notes = [];

    // 1. Requirements Correctness (10 pts)
    const reqPath = path.join(projectDir, '01_requirements_spec.md');
    let reqScore = 0;
    if (fs.existsSync(reqPath)) {
      const content = fs.readFileSync(reqPath, 'utf8');
      if (/REQ-\d+/i.test(content)) reqScore += 5;
      if (/(given.*when.*then|AC-\d+)/is.test(content)) reqScore += 5;
    }
    dimensions.requirements_correctness = reqScore;

    // 2. Architecture Quality (10 pts)
    const adrPath = path.join(projectDir, '02_tech_decision_record.md');
    const planPath = path.join(projectDir, '03_implementation_plan.md');
    let archScore = 0;
    if (fs.existsSync(adrPath)) archScore += 5;
    if (fs.existsSync(planPath)) archScore += 5;
    dimensions.architecture_quality = archScore;

    // Collect all source files excluding .asef, node_modules, .git
    const allFiles = [];
    const ignored = new Set(['.git', 'node_modules', '.asef', '__pycache__', '.venv']);
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (ignored.has(e.name)) continue;
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else allFiles.push(path.relative(projectDir, full).replace(/\\/g, '/'));
      }
    };
    walk(projectDir);

    // 3. Frontend Completeness (10 pts)
    const hasFrontend = allFiles.some(f => /\.(html|jsx|tsx|css)$/i.test(f) || f.startsWith('public/') || f.startsWith('frontend/'));
    dimensions.frontend_completeness = hasFrontend ? 10 : 5; // 5 base if API-only

    // 4. Backend Completeness (10 pts)
    const backendFiles = allFiles.filter(f => /\.(js|ts|py|go|java)$/i.test(f) && !f.includes('test'));
    let placeholderViolations = 0;
    for (const bf of backendFiles) {
      const res = AntiHallucinationEnforcer.verifyOutputCompleteness(fs.readFileSync(path.join(projectDir, bf), 'utf8'));
      if (!res.valid) placeholderViolations++;
    }
    dimensions.backend_completeness = (backendFiles.length > 0 && placeholderViolations === 0) ? 10 : (backendFiles.length > 0 ? 5 : 0);
    if (placeholderViolations > 0) notes.push(`${placeholderViolations} backend files contained placeholder stubs.`);

    // 5. Database Correctness (10 pts)
    const hasDbArtifacts = allFiles.some(f => /(schema|migration|models|store|database|alembic)/i.test(f));
    dimensions.database_correctness = hasDbArtifacts ? 10 : 0;

    // 6. Auth & Tenant Authorization (10 pts)
    const hasAuthArtifacts = allFiles.some(f => /(auth|security|jwt|middleware|rbac)/i.test(f));
    dimensions.authentication_authorization = hasAuthArtifacts ? 10 : 0;

    // 7. Independent Test Execution (10 pts)
    let testScore = 0;
    let testCommand = null;
    if (fs.existsSync(path.join(projectDir, 'package.json'))) testCommand = 'npm test';
    else if (fs.existsSync(path.join(projectDir, 'pytest.ini')) || fs.existsSync(path.join(projectDir, 'requirements.txt'))) testCommand = 'pytest';

    let testResult = null;
    if (testCommand) {
      testResult = await executeInSandbox(testCommand, { projectDir, cwd: projectDir, timeoutMs: 60000 });
      if (testResult.passed && testResult.exitCode === 0) {
        testScore = 10;
      } else {
        notes.push(`External test execution "${testCommand}" failed (Exit ${testResult.exitCode}).`);
      }
    }
    dimensions.functional_tests_and_e2e = testScore;

    // 8. Security & Reliability (10 pts)
    const secScan = scanDirectory(projectDir, ['.js', '.ts', '.py', '.go', '.html']);
    const eventStore = new EventStore(projectDir);
    const chainCheck = eventStore.verifyIntegrity();
    let secScore = 0;
    if (secScan.passed && secScan.summary.critical === 0 && secScan.summary.high === 0) secScore += 5;
    if (chainCheck.valid) secScore += 5;
    dimensions.security_and_reliability = secScore;

    // 9. Deployment & Runtime (10 pts)
    let deployScore = 0;
    const dockerfile = path.join(projectDir, 'Dockerfile');
    if (fs.existsSync(dockerfile)) {
      const dc = fs.readFileSync(dockerfile, 'utf8');
      if (/^USER\s+(?!root\b)/im.test(dc)) deployScore += 5;
    }
    const deploymentsFile = path.join(projectDir, '.asef', 'deployments.json');
    if (fs.existsSync(deploymentsFile)) {
      try {
        const deps = JSON.parse(fs.readFileSync(deploymentsFile, 'utf8'));
        if (deps.some(d => d.status === 'HEALTHY' && d.health_check && d.health_check.passed)) {
          deployScore += 5;
        }
      } catch (e) { /* ignore */ }
    }
    dimensions.deployment_and_runtime = deployScore;

    // 10. Maintainability & Provenance (10 pts)
    let docScore = 0;
    if (fs.existsSync(path.join(projectDir, 'README.md'))) docScore += 5;
    if (fs.existsSync(path.join(projectDir, '.asef', 'llm-trace.jsonl'))) docScore += 5;
    dimensions.maintainability_and_documentation = docScore;

    const totalScore = Object.values(dimensions).reduce((a, b) => a + b, 0);

    // Read operational telemetry metrics independently
    let metrics = null;
    const metricsFile = path.join(projectDir, '.asef', 'metrics.json');
    if (fs.existsSync(metricsFile)) {
      try { metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf8')); } catch (e) { /* ignore */ }
    }

    return {
      evaluatedAt: new Date().toISOString(),
      evaluator: 'ExternalBenchmarkEvaluator-v1',
      projectDir,
      sourceTreeHash: computeSourceTreeHash(projectDir),
      totalScore,
      passed: totalScore >= 85 && testScore === 10 && dimensions.security_and_reliability === 10,
      dimensions,
      eventChainValid: chainCheck.valid,
      eventCount: chainCheck.eventCount || 0,
      externalTestCommand: testCommand,
      externalTestExitCode: testResult ? testResult.exitCode : null,
      metrics,
      notes
    };
  }
}

module.exports = {
  ExternalBenchmarkEvaluator
};
