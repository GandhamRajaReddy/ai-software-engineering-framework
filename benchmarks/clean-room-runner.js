/**
 * Clean-Room Benchmark Runner
 * Provisions an empty temporary project directory with zero access to existing example
 * code, runs AutonomousOrchestrator end-to-end, captures full execution telemetry & traces,
 * and invokes ExternalBenchmarkEvaluator (3-Layer Behavioral) for independent acceptance grading.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { BENCHMARK_SUITES } = require('./benchmark-suites');
const { ExternalBenchmarkEvaluator } = require('./external-evaluator');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');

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
    externalEvaluation: evaluation
  };

  fs.writeFileSync(
    path.join(targetDir, '.asef', 'benchmark-report.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );

  return report;
}

module.exports = {
  runCleanRoomBenchmark,
  BENCHMARK_SUITES
};
