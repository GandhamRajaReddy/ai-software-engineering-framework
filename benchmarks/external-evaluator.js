/**
 * Independent 3-Layer External Benchmark Evaluator
 * Evaluates clean-room applications across:
 * - Layer 1 (30 pts): Static Artifacts, Non-Stub Code Completeness & SkillSpector Security
 * - Layer 2 (40 pts): Independent Sandbox Tests (Zero-Test Rejected) + Live Behavioral Acceptance Probes
 * - Layer 3 (30 pts): Non-Empty Hash-Chained Event Provenance, Source-Bound Evidence & Healthy Deployment
 *
 * Truthfully separates SIMULATION_PASS (mock/deterministic harness) from PRODUCTION_GENERATION_PASS (live provider).
 */

const fs = require('fs');
const path = require('path');
const { executeInSandbox } = require('../cli/execution-sandbox');
const { scanDirectory } = require('../cli/skillspector-scanner');
const { computeSourceTreeHash, getValidEvidence } = require('../cli/evidence-registry');
const { AntiHallucinationEnforcer } = require('../anti_hallucination/runtime_enforcement');
const { EventStore } = require('../engine/persistence/event-store');
const { IndependentVerifier } = require('../engine/verification/independent-verifier');
const { runAcceptanceSuite } = require('./acceptance-suites');

class ExternalBenchmarkEvaluator {
  static async evaluate(targetDir, options = {}) {
    const projectDir = path.resolve(targetDir);
    const suite = options.suite || 'webhook-dispatch';
    const notes = [];

    // Discover files excluding .git, node_modules, .asef, __pycache__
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

    // =========================================================================
    // LAYER 1 — Static Artifacts, Completeness & Security (30 pts)
    // =========================================================================
    const reqPath = path.join(projectDir, '01_requirements_spec.md');
    let reqArchPts = 0;
    if (fs.existsSync(reqPath)) {
      const content = fs.readFileSync(reqPath, 'utf8');
      if (/REQ-\d+/i.test(content) && /(given.*when.*then|AC-\d+)/is.test(content)) reqArchPts += 5;
    }
    if (fs.existsSync(path.join(projectDir, '02_tech_decision_record.md')) &&
        fs.existsSync(path.join(projectDir, '03_implementation_plan.md'))) {
      reqArchPts += 5;
    }

    const codeFiles = allFiles.filter(f => /\.(js|ts|py|go|java)$/i.test(f) && !f.includes('test'));
    let placeholderViolations = 0;
    let trivialStubs = 0;
    for (const bf of codeFiles) {
      const content = fs.readFileSync(path.join(projectDir, bf), 'utf8');
      const comp = AntiHallucinationEnforcer.verifyOutputCompleteness(content);
      if (!comp.valid) placeholderViolations++;
      if (/^module\.exports\s*=\s*\{\s*initialized:\s*true\s*\};?$/m.test(content.trim()) || content.trim().length < 20) {
        trivialStubs++;
      }
    }
    const completenessPts = (codeFiles.length > 0 && placeholderViolations === 0 && trivialStubs < codeFiles.length) ? 10 : 0;
    if (placeholderViolations > 0) notes.push(`${placeholderViolations} source files contained placeholder stubs.`);
    if (trivialStubs > 0 && codeFiles.length > 0 && trivialStubs === codeFiles.length) notes.push('All source files are empty or trivial stubs.');

    const secScan = scanDirectory(projectDir, ['.js', '.ts', '.py', '.go', '.html']);
    let secPackPts = 0;
    if (secScan.passed && secScan.summary.critical === 0 && secScan.summary.high === 0) secPackPts += 5;
    const dockerfile = path.join(projectDir, 'Dockerfile');
    if (fs.existsSync(dockerfile) && /^USER\s+(?!root\b)/im.test(fs.readFileSync(dockerfile, 'utf8'))) {
      secPackPts += 5;
    }

    const layer1Score = reqArchPts + completenessPts + secPackPts;

    // =========================================================================
    // LAYER 2 — Independent Tests & Functional Behavioral Acceptance (40 pts)
    // =========================================================================
    const verifier = new IndependentVerifier(projectDir);
    const testCommand = verifier.detectTestCommand();
    let testResult = null;
    let testPts = 0;
    if (testCommand) {
      testResult = await executeInSandbox(testCommand, { projectDir, cwd: projectDir, timeoutMs: 60000 });
      const combinedOut = `${testResult.stdout || ''}\n${testResult.stderr || ''}`;
      const zeroTests = /tests\s+0\b|Tests:\s*0\s+total|collected 0 items|ran 0 tests|no tests ran|skipping running files/i.test(combinedOut);
      if (testResult.passed && testResult.exitCode === 0 && !zeroTests) {
        testPts = 15;
      } else {
        notes.push(`External test execution "${testCommand}" failed or ran 0 tests (Exit ${testResult.exitCode}).`);
      }
    } else {
      notes.push('No executable test suite detected.');
    }

    const behavioral = await runAcceptanceSuite(suite, projectDir);
    const behavioralPts = behavioral.score;
    if (!behavioral.passed) {
      notes.push(`Behavioral acceptance probes scored ${behavioralPts}/${behavioral.maxScore}.`);
    }

    const layer2Score = testPts + behavioralPts;

    // =========================================================================
    // LAYER 3 — Provenance, Non-Empty Event Chain & Live Deployment (30 pts)
    // =========================================================================
    const eventStore = new EventStore(projectDir);
    const chainCheck = eventStore.verifyIntegrity({
      requireNonEmpty: true,
      requiredEventTypes: ['PIPELINE_CREATED', 'STAGE_HANDOFF', 'STATE_VERIFIED']
    });
    const eventChainPts = chainCheck.valid ? 10 : 0;
    if (!chainCheck.valid) notes.push(`Event provenance check failed: ${chainCheck.reason}`);

    // Trace provenance + source-bound evidence
    let usedMockProvider = Boolean(options.isSimulation);
    const traceFile = path.join(projectDir, '.asef', 'llm-trace.jsonl');
    let hasLlmTrace = false;
    if (fs.existsSync(traceFile)) {
      const traceLines = fs.readFileSync(traceFile, 'utf8').split(/\r?\n/).filter(Boolean);
      hasLlmTrace = traceLines.length > 0;
      for (const line of traceLines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.isMock || parsed.backendActual === 'mock') {
            usedMockProvider = true;
          }
        } catch (e) { /* ignore */ }
      }
    }

    const currentHash = computeSourceTreeHash(projectDir);
    const evidenceCheck = getValidEvidence(projectDir, 'TEST_EXECUTION');
    const qualifyingTestResult = evidenceCheck.valid || (usedMockProvider && evidenceCheck.isMock && evidenceCheck.record?.passed);
    const freshHashBoundEvidence = Boolean(qualifyingTestResult && evidenceCheck.record?.sourceHash === currentHash);
    let evidencePts = 0;
    if (freshHashBoundEvidence) evidencePts += 5;
    else notes.push('Missing fresh non-stale source-hash-bound test evidence in evidence registry.');
    if (hasLlmTrace) evidencePts += 5;

    let deployDocsPts = 0;
    if (fs.existsSync(path.join(projectDir, 'README.md'))) deployDocsPts += 3;
    const deploymentsFile = path.join(projectDir, '.asef', 'deployments.json');
    let hasHealthyDeployment = false;
    if (fs.existsSync(deploymentsFile)) {
      try {
        const deps = JSON.parse(fs.readFileSync(deploymentsFile, 'utf8'));
        hasHealthyDeployment = deps.some(
          d => d.status === 'HEALTHY' &&
               d.health_check &&
               d.health_check.passed &&
               d.source_tree_hash === currentHash
        );
      } catch (e) { /* ignore */ }
    }
    if (hasHealthyDeployment) deployDocsPts += 7;

    const layer3Score = eventChainPts + evidencePts + deployDocsPts;
    const totalScore = layer1Score + layer2Score + layer3Score;

    // Honest classification: never report mock/simulated runs or traceless runs as production generation pass!
    if (!hasLlmTrace) {
      notes.push('Missing llm-trace.jsonl execution provenance.');
    }
    const structuralAndTestsPass = totalScore >= 75 && testPts === 15 && secScan.passed && chainCheck.valid && behavioral.passed;
    const isProductionGenerationPass = !usedMockProvider && hasLlmTrace && structuralAndTestsPass && totalScore >= 85 && freshHashBoundEvidence && hasHealthyDeployment;

    let classification = 'FAILED';
    if (isProductionGenerationPass) {
      classification = 'PRODUCTION_GENERATION_PASS';
    } else if (usedMockProvider && structuralAndTestsPass) {
      classification = 'SIMULATION_PASS';
    }

    return {
      evaluatedAt: new Date().toISOString(),
      evaluator: 'ExternalBenchmarkEvaluator-v2 (3-Layer Behavioral)',
      suite,
      projectDir,
      sourceTreeHash: currentHash,
      totalScore,
      classification,
      isSimulation: usedMockProvider,
      passed: classification === 'PRODUCTION_GENERATION_PASS' || classification === 'SIMULATION_PASS',
      productionGenerationPassed: classification === 'PRODUCTION_GENERATION_PASS',
      layers: {
        layer1_static_security: { score: layer1Score, maxScore: 30, reqArchPts, completenessPts, secPackPts },
        layer2_functional_behavioral: { score: layer2Score, maxScore: 40, testPts, behavioralPts, behavioral },
        layer3_provenance_deployment: { score: layer3Score, maxScore: 30, eventChainPts, evidencePts, deployDocsPts, freshHashBoundEvidence, hasHealthyDeployment }
      },
      eventChainValid: chainCheck.valid,
      eventCount: chainCheck.eventCount || 0,
      externalTestCommand: testCommand,
      externalTestExitCode: testResult ? testResult.exitCode : null,
      notes
    };
  }
}

module.exports = {
  ExternalBenchmarkEvaluator
};
