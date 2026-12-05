/**
 * Independent Dual-Control Verifier
 * Independently verifies generated work against requirements, security policies,
 * completeness invariants, filesystem grounding, and real executable test execution.
 * Strictly enforces mathematical dual control: author_agent_id != verifier_agent_id.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { executeInSandbox } = require('../../cli/execution-sandbox');
const { scanDirectory } = require('../../cli/skillspector-scanner');
const { detectDrift } = require('../../cli/drift-detector');
const { recordEvidence, computeSourceTreeHash, getValidEvidence } = require('../../cli/evidence-registry');
const { AntiHallucinationEnforcer } = require('../../anti_hallucination/runtime_enforcement');

class IndependentVerifier {
  constructor(projectDir = process.cwd(), options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.verifierAgentId = options.verifierAgentId || 'test_lead';
    this.agentRegistry = options.agentRegistry || null;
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

    // 5. Architectural Drift Check against Requirements Spec
    const reqFile = ['01_requirements_spec.md', '01_requirements.md'].find(f => fs.existsSync(path.join(this.projectDir, f)));
    if (reqFile) {
      const reqContent = fs.readFileSync(path.join(this.projectDir, reqFile), 'utf8');
      const driftRes = detectDrift(reqContent, this.projectDir);
      diagnostics.checks.drift = driftRes;
    }

    // 6. Executable Test Suite Verification inside ExecutionSandbox
    const cmd = this.detectTestCommand(selectedStack, testCommand);
    let testExec = null;
    let evidenceRecord = null;

    if (cmd && cmd !== 'none') {
      testExec = await executeInSandbox(cmd, {
        projectDir: this.projectDir,
        cwd: this.projectDir,
        timeoutMs: 120000,
        abortSignal
      });

      evidenceRecord = recordEvidence(this.projectDir, {
        type: 'TEST_EXECUTION',
        command: cmd,
        exitCode: testExec.exitCode,
        passed: testExec.passed,
        durationMs: testExec.durationMs,
        isMock: Boolean(isMock),
        reviewer: this.verifierAgentId,
        summary: testExec.passed
          ? `Independent test execution passed cleanly (${cmd}, Exit 0)`
          : `Independent test execution failed (Exit ${testExec.exitCode})`,
        provenance: {
          agent: this.verifierAgentId,
          backend: 'execution-sandbox',
          gitCommit: null,
          loadedSkills
        },
        details: {
          stdoutSnippet: (testExec.stdout || '').slice(0, 2000),
          stderrSnippet: (testExec.stderr || '').slice(0, 2000)
        }
      });

      diagnostics.checks.tests = {
        command: cmd,
        exitCode: testExec.exitCode,
        passed: testExec.passed,
        durationMs: testExec.durationMs,
        stdout: (testExec.stdout || '').slice(0, 1500),
        stderr: (testExec.stderr || '').slice(0, 1500)
      };

      if (!testExec.passed) {
        diagnostics.reworkReasons.push(
          `Test command "${cmd}" failed with Exit Code ${testExec.exitCode}: ${(testExec.stderr || testExec.stdout).slice(0, 800)}`
        );
      } else {
        // Enforce Test Lead rule: reject zero-test / skipped-runner false positives
        const combinedOut = `${testExec.stdout || ''}\n${testExec.stderr || ''}`;
        const zeroTestsExecuted =
          /tests\s+0\b/i.test(combinedOut) ||
          /Tests:\s*0\s+total/i.test(combinedOut) ||
          /collected 0 items/i.test(combinedOut) ||
          /ran 0 tests/i.test(combinedOut) ||
          /no tests ran/i.test(combinedOut) ||
          /skipping running files/i.test(combinedOut);
        if (zeroTestsExecuted) {
          diagnostics.reworkReasons.push(
            `Test command "${cmd}" exited 0 but executed 0 tests (false-green rejected by Test Lead policy).`
          );
        }
      }

      if (strictMode && isMock) {
        diagnostics.reworkReasons.push('Strict verification rejects mock-backed execution evidence for production release.');
      }
    } else if (strictMode) {
      diagnostics.reworkReasons.push('Strict verification requires an executable test command, but none was detected or provided.');
    }

    diagnostics.evidenceRecord = evidenceRecord;
    diagnostics.passed = diagnostics.reworkReasons.length === 0;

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

    const expectedFiles = task.targetFiles || task.expected_artifacts || [];
    if (expectedFiles.length > 0 && taskResult && Array.isArray(taskResult.collectedFiles)) {
      const grounding = AntiHallucinationEnforcer.verifyFilesystemGrounding(this.projectDir, taskResult.collectedFiles);
      if (!grounding.valid) {
        return {
          passed: false,
          error: `Filesystem grounding failed for task "${task.id}": ${grounding.reason}`
        };
      }
    }

    // Check completeness of newly written task files
    const targetChecks = (taskResult && Array.isArray(taskResult.collectedFiles))
      ? taskResult.collectedFiles
      : expectedFiles;

    for (const rel of targetChecks) {
      const full = path.resolve(this.projectDir, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const content = fs.readFileSync(full, 'utf8');
        const comp = AntiHallucinationEnforcer.verifyOutputCompleteness(content);
        if (!comp.valid) {
          return {
            passed: false,
            error: `Output completeness failed in ${rel}: ${comp.reason}`
          };
        }
      }
    }

    // If task declares an explicit verification command, run it in sandbox
    if (task.verification_command) {
      const testRes = await executeInSandbox(task.verification_command, {
        projectDir: this.projectDir,
        cwd: this.projectDir,
        timeoutMs: 60000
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
