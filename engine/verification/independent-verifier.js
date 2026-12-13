/**
 * Independent Dual-Control Verifier
 * Independently verifies generated work against requirements, security policies,
 * completeness invariants, filesystem grounding, and real executable test execution.
 * Strictly enforces mathematical dual control: author_agent_id != verifier_agent_id.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { validatePathContainment } = require('../../cli/artifact-integrity-manager');
const { executeInSandbox } = require('../../cli/execution-sandbox');
const { createIsolatedTestRunner } = require('../runtime/isolated-test-runner');
const { scanDirectory } = require('../../cli/skillspector-scanner');
const { detectDrift } = require('../../cli/drift-detector');
const { recordEvidence, computeSourceTreeHash, getValidEvidence } = require('../../cli/evidence-registry');
const { AntiHallucinationEnforcer } = require('../../anti_hallucination/runtime_enforcement');

function getTestSummary(stdout, stderr) {
  const output = `${stdout || ''}\n${stderr || ''}`;
  const nodeSummary = Object.fromEntries(
    Array.from(output.matchAll(/^(?:#|ℹ) (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gm),
      ([, key, count]) => [key, Number(count)])
  );
  if (nodeSummary.tests !== undefined) {
    const { tests, pass, fail, cancelled, skipped, todo } = nodeSummary;
    if ([tests, pass, fail, cancelled, skipped, todo].every(Number.isSafeInteger) &&
        tests > 0 && pass === tests && fail === 0 && cancelled === 0 && skipped === 0 && todo === 0) {
      return { format: 'node-test', total: tests, passed: pass };
    }
    return null;
  }

  const unit = output.match(/^Ran (\d+) tests? in .*\r?\n\s*OK\s*$/m);
  const pytest = output.match(/^(?:=+\s*)?(\d+) passed in [\d.]+s(?:\s*=+)?\s*$/m);
  const total = Number((unit || pytest)?.[1] || 0);
  return total > 0 ? { format: unit ? 'unittest' : 'pytest', total, passed: total } : null;
}

class IndependentVerifier {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.verifierAgentId = options.verifierAgentId || 'test_lead';
    this.agentRegistry = options.agentRegistry || null;
    this.requireIsolation = Boolean(options.requireIsolation);
    const runnerImg = options.runnerImage || process.env.ASEF_RUNNER_IMAGE || null;
    this.runnerIdentity = options.runnerIdentity || (runnerImg ? `isolated-docker-runner@${runnerImg}` : (this.requireIsolation ? null : 'host-sandbox'));
    this.executeCommand = options.executeCommand || (runnerImg ? createIsolatedTestRunner(runnerImg) : (this.requireIsolation ? null : executeInSandbox));
    if (this.requireIsolation && !this.executeCommand) {
      throw new Error('IndependentVerifier requireIsolation=true demands ASEF_RUNNER_IMAGE or an injected isolated executeCommand.');
    }
  }

  _hasPytestInstalled(pyBin) {
    try {
      const res = spawnSync(pyBin, ['-m', 'pytest', '--version'], { encoding: 'utf8', shell: false, timeout: 3000 });
      return res.status === 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * Detects the verification test command for the generated project
   */
  detectTestCommand(selectedStack = '', explicitCommand = null) {
    if (explicitCommand && explicitCommand !== 'none') return explicitCommand;

    const stack = (selectedStack || '').toLowerCase();
    if (
      stack.includes('python') || stack.includes('fastapi') || stack.includes('django') ||
      fs.existsSync(path.join(this.projectDir, 'pytest.ini')) ||
      fs.existsSync(path.join(this.projectDir, 'pyproject.toml')) ||
      fs.existsSync(path.join(this.projectDir, 'requirements.txt'))
    ) {
      const pyBin = process.platform === 'win32' ? 'python' : 'python3';
      const hasPytestIni = fs.existsSync(path.join(this.projectDir, 'pytest.ini'));
      if (hasPytestIni || this._hasPytestInstalled(pyBin)) {
        return 'pytest';
      }
      if (fs.existsSync(path.join(this.projectDir, 'tests'))) {
        return `${pyBin} -m unittest discover -s tests`;
      }
      return `${pyBin} -m unittest`;
    }

    if (stack.includes('go') || fs.existsSync(path.join(this.projectDir, 'go.mod'))) {
      return 'go test ./...';
    }

    if (stack.includes('java') || stack.includes('spring') || fs.existsSync(path.join(this.projectDir, 'pom.xml'))) {
      return 'mvn test';
    }

    if (fs.existsSync(path.join(this.projectDir, 'package.json'))) {
      return 'npm test';
    }

    return null;
  }

  /**
   * Checks source files on disk for placeholder truncation patterns (Law 5)
   */
  checkSourceCompleteness() {
    const codeExts = new Set(['.js', '.jsx', '.ts', '.tsx', '.py', '.go', '.java']);
    const ignored = new Set(['.git', 'node_modules', '.asef', '__pycache__', '.venv']);
    const violations = [];

    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (codeExts.has(path.extname(entry.name).toLowerCase())) {
          const content = fs.readFileSync(full, 'utf8');
          const res = AntiHallucinationEnforcer.verifyOutputCompleteness(content);
          if (!res.valid) {
            violations.push({
              file: path.relative(this.projectDir, full).replace(/\\/g, '/'),
              reason: res.reason
            });
          }
        }
      }
    };

    walk(this.projectDir);
    return {
      passed: violations.length === 0,
      violations
    };
  }

  /**
   * Executes full independent verification (Dual Control, Completeness, Security, Drift, Tests)
   */
  async verifyProject({
    authorAgents = [],
    selectedStack = '',
    testCommand = null,
    expectedFiles = [],
    strictMode = true,
    isMock = false,
    allowMock = false,
    requireRequirementCoverage = false,
    loadedSkills = [],
    abortSignal = null
  } = {}) {
    // 1. Dual Control Enforcement
    for (const author of authorAgents) {
      if (!author) continue;
      if (this.agentRegistry) {
        if (!this.agentRegistry.verifyDualControl(author, this.verifierAgentId)) {
          throw new Error(`Dual Control Violation: Author "${author}" cannot act as independent verifier "${this.verifierAgentId}".`);
        }
      } else if (author === this.verifierAgentId || author === 'Senior Builder' && this.verifierAgentId === 'Senior Builder') {
        throw new Error(`Dual Control Violation: Author "${author}" cannot self-verify.`);
      }
    }

    const diagnostics = {
      passed: false,
      verifier: this.verifierAgentId,
      checks: {},
      reworkReasons: [],
      sourceTreeHash: computeSourceTreeHash(this.projectDir)
    };

    // 2. Filesystem Grounding Check
    if (expectedFiles.length > 0) {
      const grounding = AntiHallucinationEnforcer.verifyFilesystemGrounding(this.projectDir, expectedFiles);
      diagnostics.checks.grounding = grounding;
      if (!grounding.valid) {
        diagnostics.reworkReasons.push(`Missing expected files on disk: ${grounding.missingPaths.join(', ')}`);
      }
    }

    // 3. Full Output Completeness (Ban TODO / placeholder truncation)
    const completeness = this.checkSourceCompleteness();
    diagnostics.checks.completeness = completeness;
    if (!completeness.passed) {
      for (const v of completeness.violations) {
        diagnostics.reworkReasons.push(`Incomplete placeholder in ${v.file}: ${v.reason}`);
      }
    }

    // 4. SkillSpector Security Scan
    const scanDirs = ['src', 'app', 'lib', 'public', 'cli', 'tests'].filter(d => fs.existsSync(path.join(this.projectDir, d)));
    let critical = 0;
    let high = 0;
    let scannedFiles = 0;
    const securityFindings = [];

    for (const dir of scanDirs.length > 0 ? scanDirs : ['.']) {
      const res = scanDirectory(path.join(this.projectDir, dir), ['.js', '.ts', '.jsx', '.tsx', '.py', '.go', '.html']);
      critical += res.summary.critical;
      high += res.summary.high;
      scannedFiles += res.scannedFiles;
      for (const fr of (res.fileReports || [])) {
        if (Array.isArray(fr.findings)) {
          securityFindings.push(...fr.findings);
        }
      }
    }

    diagnostics.checks.security = {
      passed: critical === 0 && high === 0,
      critical,
      high,
      scannedFiles,
      findings: securityFindings.filter(f => f.severity === 'CRITICAL' || f.severity === 'HIGH')
    };

    if (critical > 0 || high > 0) {
      diagnostics.reworkReasons.push(`SkillSpector security scan failed (${critical} Critical, ${high} High findings).`);
    }

    // 5. Architectural Drift Check & Structured Requirement Inventory
    const reqFile = ['01_requirements_spec.md', '01_requirements.md'].find(f => fs.existsSync(path.join(this.projectDir, f)));
    let declaredReqIds = [];
    if (reqFile) {
      const reqContent = fs.readFileSync(path.join(this.projectDir, reqFile), 'utf8');
      declaredReqIds = Array.from(new Set((reqContent.match(/REQ-[0-9]{3}/gi) || []).map(r => r.toUpperCase())));
      const driftRes = detectDrift(reqContent, this.projectDir);
      diagnostics.checks.drift = driftRes;
    }

    // 6. Executable Test Suite Verification inside ExecutionSandbox
    const cmd = this.detectTestCommand(selectedStack, testCommand);
    let testExec = null;
    let evidenceRecord = null;
    let requirementCoverage = [];

    if (cmd && cmd !== 'none') {
      testExec = await this.executeCommand(cmd, {
        projectDir: this.projectDir,
        cwd: this.projectDir,
        timeoutMs: 120000,
        abortSignal
      });

      const summary = getTestSummary(testExec.stdout, testExec.stderr);
      const sourceUnchanged = diagnostics.sourceTreeHash === computeSourceTreeHash(this.projectDir);
      const passed = testExec.passed && Boolean(summary) && sourceUnchanged;

      // Collect executed requirement traceability from passing test output & test suite files
      if (declaredReqIds.length > 0) {
        const coveredSet = new Set();
        const combinedOut = `${testExec.stdout || ''}\n${testExec.stderr || ''}`;
        for (const reqId of declaredReqIds) {
          if (new RegExp(`\\b${reqId}\\b`, 'i').test(combinedOut)) coveredSet.add(reqId);
        }
        const testsDir = path.join(this.projectDir, 'tests');
        if (fs.existsSync(testsDir)) {
          for (const entry of fs.readdirSync(testsDir)) {
            if (!/\.(js|ts|py|go|java)$/i.test(entry)) continue;
            const testBody = fs.readFileSync(path.join(testsDir, entry), 'utf8');
            for (const reqId of declaredReqIds) {
              if (new RegExp(`\\b${reqId}\\b`, 'i').test(testBody)) coveredSet.add(reqId);
            }
          }
        }
        requirementCoverage = declaredReqIds.map(reqId => ({
          reqId,
          suiteId: cmd,
          passed: passed && coveredSet.has(reqId)
        }));
      }

      const rawReport = `${testExec.stdout || ''}\n${testExec.stderr || ''}`;
      evidenceRecord = recordEvidence(this.projectDir, {
        type: 'TEST_EXECUTION',
        command: cmd,
        exitCode: testExec.exitCode,
        passed,
        durationMs: testExec.durationMs,
        isMock: Boolean(isMock),
        reviewer: this.verifierAgentId,
        rawReport,
        runnerIdentity: this.runnerIdentity,
        requirementCoverage,
        summary: passed
          ? `Independent test execution passed cleanly (${cmd}, Exit 0)`
          : `Independent test execution failed (Exit ${testExec.exitCode})`,
        provenance: {
          agent: this.verifierAgentId,
          backend: 'execution-sandbox',
          gitCommit: null,
          loadedSkills
        },
        details: {
          testSummary: summary,
          runnerIdentity: this.runnerIdentity,
          requirementCoverage,
          stdoutSnippet: (testExec.stdout || '').slice(0, 2000),
          stderrSnippet: (testExec.stderr || '').slice(0, 2000)
        }
      });

      diagnostics.checks.tests = {
        command: cmd,
        exitCode: testExec.exitCode,
        passed,
        durationMs: testExec.durationMs,
        stdout: (testExec.stdout || '').slice(0, 1500),
        stderr: (testExec.stderr || '').slice(0, 1500)
      };
      diagnostics.checks.requirementCoverage = requirementCoverage;

      if (!testExec.passed) {
        const output = testExec.stderr || testExec.stdout || testExec.error || '';
        diagnostics.reworkReasons.push(`Test command "${cmd}" failed with Exit Code ${testExec.exitCode}: ${output.slice(0, 800)}`);
      } else if (!summary) {
        diagnostics.reworkReasons.push(`Test command "${cmd}" executed 0 tests or did not report a complete passing test run.`);
      }
      if (!sourceUnchanged) diagnostics.reworkReasons.push('Project inputs changed during verification.');
      if (requireRequirementCoverage && strictMode && !isMock && declaredReqIds.length > 0) {
        const uncovered = requirementCoverage.filter(c => !c.passed).map(c => c.reqId);
        if (uncovered.length > 0) {
          diagnostics.reworkReasons.push(`Requirements lack executed passing acceptance coverage: ${uncovered.join(', ')}.`);
        }
      }
      if (strictMode && isMock && !allowMock) {
        diagnostics.reworkReasons.push('Strict verification rejects mock-backed execution evidence for production release.');
      }
    } else if (strictMode) {
      diagnostics.reworkReasons.push('Strict verification requires an executable test command, but none was detected or provided.');
    }

    diagnostics.evidenceRecord = evidenceRecord;
    diagnostics.passed = diagnostics.reworkReasons.length === 0;
    if (diagnostics.passed && evidenceRecord && this.agentRegistry?.verifyDualControl !== undefined) {
      const dualOk = authorAgents.every(a => !a || this.agentRegistry.verifyDualControl(a, this.verifierAgentId));
      if (dualOk && this.verifierAgentId) {
        diagnostics.reviewRecord = recordEvidence(this.projectDir, {
          type: 'INDEPENDENT_REVIEW',
          command: `independent-review:${cmd || 'none'}`,
          exitCode: 0,
          passed: true,
          isMock: Boolean(isMock),
          reviewer: this.verifierAgentId,
          rawReport: evidenceRecord.details?.rawReportDigest || '',
          runnerIdentity: this.runnerIdentity || 'asef-independent-verifier',
          artifactDigest: evidenceRecord.artifactDigest,
          requirementCoverage,
          summary: `Authenticated independent review approved ${declaredReqIds.length} requirements cleanly.`,
          details: {
            runnerIdentity: this.runnerIdentity || 'asef-independent-verifier',
            testEvidenceId: evidenceRecord.id,
            rawReportDigest: evidenceRecord.details?.rawReportDigest,
            authorAgents: Array.from(authorAgents),
            requirementCoverage
          }
        });
      }
    }

    return diagnostics;
  }

  /**
   * Verifies a single task's outputs cleanly inside TaskRunner
   */
  async verifyTask(taskResult, task, options = {}) {
    const author = task.assignedAgent || task.assigned_agent;
    const verifier = options.verifierAgentId || this.verifierAgentId;

    if (this.agentRegistry && !this.agentRegistry.verifyDualControl(author, verifier)) {
      return {
        passed: false,
        error: `Dual control violation: Author "${author}" cannot verify task "${task.id}".`
      };
    }

    const expectedFiles = task.expected_artifacts || task.targetFiles || [];
    const collectedFiles = taskResult?.collectedFiles || [];
    for (const rel of new Set([...expectedFiles, ...collectedFiles])) {
      let full;
      try {
        full = validatePathContainment(rel, this.projectDir).absolutePath;
      } catch (error) {
        return { passed: false, error: error.message };
      }
      if (!fs.existsSync(full)) {
        return { passed: false, error: `Required task output "${rel}" is missing for "${task.id}".` };
      }
      const content = fs.readFileSync(full, 'utf8');
      const comp = AntiHallucinationEnforcer.verifyOutputCompleteness(content);
      if (!comp.valid) {
        return { passed: false, error: `Output completeness failed in ${rel}: ${comp.reason}` };
      }
    }

    // If task declares an explicit verification command, run it in sandbox
    if (task.verification_command) {
      const testRes = await this.executeCommand(task.verification_command, {
        projectDir: this.projectDir,
        cwd: this.projectDir,
        timeoutMs: 60000,
        abortSignal: options.abortSignal
      });
      if (!testRes.passed) {
        return {
          passed: false,
          command: task.verification_command,
          exitCode: testRes.exitCode,
          error: `Task verification "${task.verification_command}" failed (Exit ${testRes.exitCode}): ${(testRes.stderr || testRes.stdout).slice(0, 600)}`
        };
      }
      return {
        passed: true,
        command: task.verification_command,
        exitCode: 0,
        sourceTreeHash: computeSourceTreeHash(this.projectDir)
      };
    }

    return {
      passed: true,
      verifier,
      sourceTreeHash: computeSourceTreeHash(this.projectDir)
    };
  }
}

module.exports = {
  IndependentVerifier
};
