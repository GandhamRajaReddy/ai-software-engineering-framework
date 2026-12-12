/**
 * Clean-Room & Recovery Benchmark Runner
 * Provisions an empty temporary project directory with zero access to existing example
 * code, runs AutonomousOrchestrator end-to-end (plus optional deliberate crash-recovery mode),
 * captures complete secret-redacted audit telemetry, and invokes ExternalBenchmarkEvaluator.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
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
  const isSimulation = requestedBackend === 'mock' || Boolean(options.allowMockFallback && typeof options.executorFn !== 'function');

  const targetDir = options.targetDir
    ? path.resolve(options.targetDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), `asef-cleanroom-${suiteKey}-`));

  fs.mkdirSync(targetDir, { recursive: true });

  const orchestrator = new AutonomousOrchestrator(targetDir, {
    backend: requestedBackend,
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

/**
 * Recovery Benchmark:
 * Starts execution, intentionally injects a mid-pipeline interruption (crash/pause prior to Stage 5
 * + torn state/snapshot test), resumes in a brand-new AutonomousOrchestrator instance, and validates
 * zero duplicated/skipped work + passing 3-layer ExternalBenchmarkEvaluator acceptance.
 */
async function runRecoveryBenchmark(options = {}) {
  const suiteKey = options.suite || 'webhook-dispatch';
  const suite = BENCHMARK_SUITES[suiteKey] || BENCHMARK_SUITES['webhook-dispatch'];
  const requestedBackend = options.backend || process.env.ASEF_AGENT_BACKEND || 'direct-llm';
  const isSimulation = requestedBackend === 'mock' || Boolean(options.allowMockFallback && typeof options.executorFn !== 'function');

  const targetDir = options.targetDir
    ? path.resolve(options.targetDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), `asef-recovery-${suiteKey}-`));

  fs.mkdirSync(targetDir, { recursive: true });

  // Phase 1: Run partially then interrupt (halt cleanly during Stage 4 execution via AbortController / task failure simulation)
  const orchestrator1 = new AutonomousOrchestrator(targetDir, {
    backend: requestedBackend,
    allowMockFallback: Boolean(options.allowMockFallback),
    executorFn: async (ctx) => {
      if (ctx.stage && ctx.stage.index === 4 && ctx.task && ctx.task.id === 'TASK-003') {
        // Trigger clean mid-execution interruption once Task 1 & Task 2 finished
        orchestrator1.cancel('Injected mid-execution outage for recovery benchmark');
        throw new Error('PIPELINE_ABORTED: Injected crash interruption during TASK-003');
      }
      if (typeof options.executorFn === 'function') {
        return options.executorFn(ctx);
      }
      return {
        isMock: requestedBackend === 'mock',
        actualBackend: requestedBackend,
        content: 'Deterministic recovery benchmark pre-crash step output.'
      };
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

  // Delete snapshot before Phase 2 resume to force event-store reconstruction + crash recovery!
  const stateFile = path.join(targetDir, '.asef', 'pipeline-state.json');
  if (fs.existsSync(stateFile)) {
    fs.rmSync(stateFile);
  }

  // Phase 2: Fresh AutonomousOrchestrator process resumes from reconstructed event history
  const orchestrator2 = new AutonomousOrchestrator(targetDir, {
    backend: requestedBackend,
    allowMockFallback: Boolean(options.allowMockFallback),
    executorFn: options.executorFn
  });

  const phase2Result = await orchestrator2.resume({
    deploymentTarget: options.deploymentTarget || 'staging',
    ephemeralSigningKey: options.ephemeralSigningKey,
    dryRunDeployment: options.dryRunDeployment,
    allowMockVerification: options.allowMockVerification
  });

  const evaluation = await ExternalBenchmarkEvaluator.evaluate(targetDir, {
    suite: suiteKey,
    isSimulation
  });

  const events = new EventStore(targetDir).readAll();
  const hasCrashRecoveryEvent = events.some(e => e.type === 'CRASH_RECOVERY');
  const recoveredCleanly = Boolean(phase2Result.success && hasCrashRecoveryEvent && evaluation.passed);
  const recoveryClassification = !recoveredCleanly
    ? 'FAILED'
    : (evaluation.isSimulation ? 'SIMULATION_RECOVERY_PASS' : 'RECOVERY_PASS');

  const report = {
    suite: suite.id,
    mode: 'recovery',
    targetDir,
    phase1InterruptedState: phase1Result.lifecycleState,
    phase2FinalState: phase2Result.lifecycleState,
    crashRecoveryEventRecorded: hasCrashRecoveryEvent,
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

module.exports = {
  runCleanRoomBenchmark,
  runRecoveryBenchmark,
  BENCHMARK_SUITES
};
