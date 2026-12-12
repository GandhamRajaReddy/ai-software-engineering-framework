/**
 * Clean-Room & Recovery Benchmark Runner
 * Provisions an empty temporary project directory with zero access to existing example
 * code, runs AutonomousOrchestrator end-to-end (plus optional deliberate crash-recovery mode),
 * captures complete secret-redacted audit telemetry, and invokes ExternalBenchmarkEvaluator.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { BENCHMARK_SUITES } = require('./benchmark-suites');
const { ExternalBenchmarkEvaluator } = require('./external-evaluator');
const { AutonomousOrchestrator, PIPELINE_STATES } = require('../engine/orchestrator/pipeline-manager');
const { EventStore } = require('../engine/persistence/event-store');
const { redactSensitive } = require('../engine/observability/execution-logger');

function _collectBenchmarkTelemetry(targetDir, evaluation, runResult) {
  const asefDir = path.join(targetDir, '.asef');
  const llmTraceFile = path.join(asefDir, 'llm-trace.jsonl');
  const deploymentsFile = path.join(asefDir, 'deployments.json');

  const providersUsed = new Set();
  const modelsUsed = new Set();
  const promptAndResponseHashes = [];
  if (fs.existsSync(llmTraceFile)) {
    for (const line of fs.readFileSync(llmTraceFile, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const entry = JSON.parse(line);
        if (entry.provider || entry.backendActual) providersUsed.add(entry.provider || entry.backendActual);
        if (entry.model) modelsUsed.add(entry.model);
        promptAndResponseHashes.push({
          stageIndex: entry.stageIndex,
          taskId: entry.taskId,
          promptHash: entry.promptHash || null,
          responseHash: entry.responseHash || null
        });
      } catch (e) { /* ignore malformed line */ }
    }
  }

  let toolCalls = [];
  try {
    toolCalls = new EventStore(targetDir).query({ type: 'TOOL_INVOKED' }).map(ev => ({
      tool: ev.payload && ev.payload.tool,
      actor: ev.actor,
      stageIndex: ev.stage_index,
      relativePath: ev.payload && ev.payload.relativePath ? ev.payload.relativePath : null,
      passed: ev.payload && ev.payload.passed !== undefined ? ev.payload.passed : null
    }));
  } catch (e) { /* ignore */ }

  let deployments = [];
  if (fs.existsSync(deploymentsFile)) {
    try { deployments = JSON.parse(fs.readFileSync(deploymentsFile, 'utf8')); } catch (e) { deployments = []; }
  }

  return redactSensitive({
    actualProviders: Array.from(providersUsed),
    actualModels: Array.from(modelsUsed),
    promptAndResponseHashes,
    toolCalls,
    taskMetrics: runResult.metrics || null,
    externalTest: {
      command: evaluation.externalTestCommand || null,
      exitCode: evaluation.externalTestExitCode !== undefined ? evaluation.externalTestExitCode : null
    },
    deploymentEvidence: deployments.map(d => ({
      deploymentId: d.deployment_id,
      target: d.target,
      mode: d.mode,
      status: d.status,
      imageDigest: d.image_digest || null,
      sourceTreeHash: d.source_tree_hash,
      healthPassed: Boolean(d.health_check && d.health_check.passed)
    })),
    finalSourceTreeHash: evaluation.sourceTreeHash
  });
}

async function runCleanRoomBenchmark(options = {}) {
  const suiteKey = options.suite || 'webhook-dispatch';
  const suite = BENCHMARK_SUITES[suiteKey] || BENCHMARK_SUITES['webhook-dispatch'];
  const requestedBackend = options.backend || process.env.ASEF_AGENT_BACKEND || 'direct-llm';
  const isSimulation = typeof options.executorFn === 'function' || requestedBackend === 'mock' || Boolean(options.allowMockFallback && typeof options.executorFn !== 'function');

  if (typeof options.executorFn !== 'function' && requestedBackend !== 'mock') {
    throw new Error('Live benchmarks require an isolated acceptance evaluator. The built-in benchmark currently supports fixtures.');
  }
  if (typeof options.executorFn !== 'function' && options.targetDir &&
      fs.existsSync(options.targetDir) && fs.readdirSync(options.targetDir).length > 0) {
    throw new Error('A mock benchmark requires an empty output directory.');
  }

  const targetDir = options.targetDir
    ? path.resolve(options.targetDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), `asef-cleanroom-${suiteKey}-`));

  fs.mkdirSync(targetDir, { recursive: true });

  const orchestrator = new AutonomousOrchestrator(targetDir, {
    backend: requestedBackend,
    trustedFixture: requestedBackend === 'mock' || typeof options.executorFn === 'function',
    allowMockFallback: Boolean(options.allowMockFallback),
    executorFn: options.executorFn
  });

  const runResult = await orchestrator.run({
    projectId: suite.id,
    projectName: suite.title,
    problemStatement: options.problemStatement || suite.problemStatement,
    autonomy: options.autonomy || 'autonomous',
    approvalPolicy: options.approvalPolicy || 'risk-based',
    verification: 'strict',
    deploymentTarget: options.deploymentTarget || 'staging',
    ephemeralSigningKey: options.ephemeralSigningKey,
    dryRunDeployment: options.dryRunDeployment,
    allowMockVerification: options.allowMockVerification
  });

  const evaluation = await ExternalBenchmarkEvaluator.evaluate(targetDir, {
    suite: suiteKey,
    isSimulation
  });

  const telemetry = _collectBenchmarkTelemetry(targetDir, evaluation, runResult);

  const report = {
    suite: suite.id,
    title: suite.title,
    targetDir,
    classification: evaluation.classification,
    orchestrationResult: {
      success: runResult.success,
      lifecycleState: runResult.lifecycleState,
      projectStatus: runResult.projectStatus,
      deploymentStatus: runResult.deploymentStatus,
      releaseStatus: runResult.releaseStatus,
      architecture: runResult.architecture,
      metrics: runResult.metrics
    },
    telemetry,
    externalEvaluation: evaluation
  };

  fs.writeFileSync(
    path.join(targetDir, '.asef', 'benchmark-report.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );

  return report;
}

function _spawnChildWorker(phaseFlag, targetDir, workerOpts) {
  return new Promise((resolve) => {
    const asefDir = path.join(targetDir, '.asef');
    fs.mkdirSync(asefDir, { recursive: true });
    const optsFile = path.join(asefDir, `recovery-worker-${phaseFlag}.json`);
    fs.writeFileSync(optsFile, JSON.stringify(workerOpts), 'utf8');

    const childEnv = { ...process.env };
    if (phaseFlag === 'phase1') {
      childEnv.ASEF_FAULT_INJECT_STAGE = '4';
      childEnv.ASEF_FAULT_INJECT_TASK = 'TASK-003';
    } else {
      delete childEnv.ASEF_FAULT_INJECT_STAGE;
      delete childEnv.ASEF_FAULT_INJECT_TASK;
    }

    const child = spawn(process.execPath, [__filename, `--_worker-${phaseFlag}`, optsFile], {
      cwd: targetDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('close', (code) => {
      resolve({ pid: child.pid, exitCode: code, stdout, stderr });
    });
  });
}

/**
 * Recovery Benchmark:
 * 1) Runs real pipeline execution (in separate OS child process unless custom executorFn is supplied)
 *    and injects an abrupt Stage-4/TASK-003 interruption (exit 137 on real child process).
 * 2) Resumes from durable event/task state in a completely fresh OS process.
 * 3) Verifies exact stage completion, non-duplicated pre-crash tasks, and honest provenance.
 */
async function runRecoveryBenchmark(options = {}) {
  const suiteKey = options.suite || 'webhook-dispatch';
  const suite = BENCHMARK_SUITES[suiteKey] || BENCHMARK_SUITES['webhook-dispatch'];
  const requestedBackend = options.backend || process.env.ASEF_AGENT_BACKEND || 'direct-llm';
  const isSimulation = typeof options.executorFn === 'function' || requestedBackend === 'mock' || Boolean(options.allowMockFallback && typeof options.executorFn !== 'function');

  if (typeof options.executorFn !== 'function' && requestedBackend !== 'mock') {
    throw new Error('Live benchmarks require an isolated acceptance evaluator. The built-in benchmark currently supports fixtures.');
  }
  if (typeof options.executorFn !== 'function' && options.targetDir &&
      fs.existsSync(options.targetDir) && fs.readdirSync(options.targetDir).length > 0) {
    throw new Error('A mock benchmark requires an empty output directory.');
  }

  const targetDir = options.targetDir
    ? path.resolve(options.targetDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), `asef-recovery-${suiteKey}-`));

  fs.mkdirSync(targetDir, { recursive: true });

  let phase1InterruptedState = 'CRASHED_IN_PROCESS';
  let phase1Pid = process.pid;
  let phase1ExitCode = null;
  let phase2Pid = process.pid;
  let phase2ExitCode = 0;
  let phase2Result;

  if (typeof options.executorFn === 'function') {
    let crashedOnce = false;
    const orchestrator1 = new AutonomousOrchestrator(targetDir, {
      backend: requestedBackend,
      allowMockFallback: Boolean(options.allowMockFallback),
      executorFn: options.executorFn,
      faultInjection: async ({ stage, task }) => {
        if (!crashedOnce && stage && stage.index === 4 && task && task.id === 'TASK-003') {
          crashedOnce = true;
          orchestrator1.cancel('Injected mid-execution outage for recovery benchmark');
          throw new Error('PIPELINE_ABORTED: Injected crash interruption during TASK-003');
        }
      }
    });

    const phase1Result = await orchestrator1.run({
      projectId: suite.id,
      projectName: suite.title,
      problemStatement: options.problemStatement || suite.problemStatement,
      autonomy: options.autonomy || 'autonomous',
      approvalPolicy: options.approvalPolicy || 'risk-based',
      verification: 'strict',
      deploymentTarget: options.deploymentTarget || 'staging',
      ephemeralSigningKey: options.ephemeralSigningKey,
      dryRunDeployment: options.dryRunDeployment,
      allowMockVerification: options.allowMockVerification
    });
    phase1InterruptedState = phase1Result.lifecycleState;

    const stateFile = path.join(targetDir, '.asef', 'pipeline-state.json');
    if (fs.existsSync(stateFile)) {
      fs.rmSync(stateFile);
    }

    const orchestrator2 = new AutonomousOrchestrator(targetDir, {
      backend: requestedBackend,
      allowMockFallback: Boolean(options.allowMockFallback),
      executorFn: options.executorFn
    });

    phase2Result = await orchestrator2.resume({
      deploymentTarget: options.deploymentTarget || 'staging',
      ephemeralSigningKey: options.ephemeralSigningKey,
      dryRunDeployment: options.dryRunDeployment,
      allowMockVerification: options.allowMockVerification
    });
  } else {
    const workerOpts = {
      targetDir,
      suiteId: suite.id,
      suiteTitle: suite.title,
      problemStatement: options.problemStatement || suite.problemStatement,
      backend: requestedBackend,
      allowMockFallback: Boolean(options.allowMockFallback),
      autonomy: options.autonomy || 'autonomous',
      approvalPolicy: options.approvalPolicy || 'risk-based',
      deploymentTarget: options.deploymentTarget || 'staging',
      ephemeralSigningKey: Boolean(options.ephemeralSigningKey),
      dryRunDeployment: Boolean(options.dryRunDeployment),
      allowMockVerification: Boolean(options.allowMockVerification)
    };

    const p1 = await _spawnChildWorker('phase1', targetDir, workerOpts);
    phase1Pid = p1.pid;
    phase1ExitCode = p1.exitCode;
    phase1InterruptedState = p1.exitCode === 137 ? 'ABRUPT_OS_CRASH_137' : `EXIT_${p1.exitCode}`;

    const p2 = await _spawnChildWorker('phase2', targetDir, workerOpts);
    phase2Pid = p2.pid;
    phase2ExitCode = p2.exitCode;

    const p2OutPath = path.join(targetDir, '.asef', 'recovery-phase2-result.json');
    if (fs.existsSync(p2OutPath)) {
      phase2Result = JSON.parse(fs.readFileSync(p2OutPath, 'utf8'));
    } else {
      phase2Result = {
        success: false,
        lifecycleState: 'FAILED',
        error: `Phase 2 worker exited ${p2.exitCode} without result: ${p2.stderr || p2.stdout}`
      };
    }

    for (const tmpName of ['recovery-worker-phase1.json', 'recovery-worker-phase2.json', 'recovery-phase2-result.json']) {
      const f = path.join(targetDir, '.asef', tmpName);
      if (fs.existsSync(f)) fs.rmSync(f, { force: true });
    }
  }

  const evaluation = await ExternalBenchmarkEvaluator.evaluate(targetDir, {
    suite: suiteKey,
    isSimulation
  });

  const events = new EventStore(targetDir).readAll();
  const hasCrashRecoveryEvent = events.some(e => e.type === 'CRASH_RECOVERY');
  const completionCounts = {};
  for (const ev of events) {
    if (ev.type === 'TASK_COMPLETED' && ev.task_id) {
      completionCounts[ev.task_id] = (completionCounts[ev.task_id] || 0) + 1;
    }
  }
  const duplicateTaskCompletions = Object.entries(completionCounts)
    .filter(([, cnt]) => cnt > 1)
    .map(([tid]) => tid);
  const finalStages = (phase2Result.state && Array.isArray(phase2Result.state.stages)) ? phase2Result.state.stages : [];
  const allStagesCompleted = finalStages.length >= 8 && finalStages.slice(0, 8).every(s => s.status === 'COMPLETED');

  const childCrashVerified = typeof options.executorFn === 'function' || (phase1ExitCode !== 0 && phase1Pid !== phase2Pid);
  const recoveredCleanly = Boolean(
    phase2Result.success &&
    childCrashVerified &&
    hasCrashRecoveryEvent &&
    allStagesCompleted &&
    duplicateTaskCompletions.length === 0 &&
    evaluation.passed
  );
  const recoveryClassification = !recoveredCleanly
    ? 'FAILED'
    : (evaluation.isSimulation ? 'SIMULATION_RECOVERY_PASS' : 'RECOVERY_PASS');

  const report = {
    suite: suite.id,
    mode: 'recovery',
    targetDir,
    phase1Pid,
    phase1ExitCode,
    phase1InterruptedState,
    phase2Pid,
    phase2ExitCode,
    phase2FinalState: phase2Result.lifecycleState,
    crashRecoveryEventRecorded: hasCrashRecoveryEvent,
    allStagesCompleted,
    taskCompletionCounts: completionCounts,
    duplicateTaskCompletions,
    classification: recoveryClassification,
    isSimulation: evaluation.isSimulation,
    passed: recoveredCleanly,
    telemetry: _collectBenchmarkTelemetry(targetDir, evaluation, phase2Result),
    externalEvaluation: evaluation
  };

  fs.writeFileSync(
    path.join(targetDir, '.asef', 'recovery-benchmark-report.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );

  return report;
}

if (require.main === module) {
  const modeFlag = process.argv[2];
  const optsPath = process.argv[3];
  if ((modeFlag === '--_worker-phase1' || modeFlag === '--_worker-phase2') && optsPath) {
    const opts = JSON.parse(fs.readFileSync(optsPath, 'utf8'));
    const orch = new AutonomousOrchestrator(opts.targetDir, {
      trustedFixture: opts.backend === 'mock',
      backend: opts.backend,
      allowMockFallback: opts.allowMockFallback
    });
    if (modeFlag === '--_worker-phase1') {
      orch.run({
        projectId: opts.suiteId,
        projectName: opts.suiteTitle,
        problemStatement: opts.problemStatement,
        autonomy: opts.autonomy,
        approvalPolicy: opts.approvalPolicy,
        verification: 'strict',
        deploymentTarget: opts.deploymentTarget,
        ephemeralSigningKey: opts.ephemeralSigningKey,
        dryRunDeployment: opts.dryRunDeployment,
        allowMockVerification: opts.allowMockVerification
      }).catch(err => {
        console.error(err);
        process.exit(1);
      });
    } else {
      orch.resume({
        deploymentTarget: opts.deploymentTarget,
        ephemeralSigningKey: opts.ephemeralSigningKey,
        dryRunDeployment: opts.dryRunDeployment,
        allowMockVerification: opts.allowMockVerification
      }).then(res => {
        fs.writeFileSync(
          path.join(opts.targetDir, '.asef', 'recovery-phase2-result.json'),
          JSON.stringify(res),
          'utf8'
        );
        process.exit(res.success ? 0 : 1);
      }).catch(err => {
        fs.writeFileSync(
          path.join(opts.targetDir, '.asef', 'recovery-phase2-result.json'),
          JSON.stringify({ success: false, lifecycleState: 'FAILED', error: err.message }),
          'utf8'
        );
        process.exit(1);
      });
    }
  }
}

module.exports = {
  runCleanRoomBenchmark,
  runRecoveryBenchmark,
  BENCHMARK_SUITES
};
