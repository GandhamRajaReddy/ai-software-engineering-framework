/**
 * Main Framework CLI Orchestrator (ASEF - AI Software Engineering Framework)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { createIsolatedTestRunner } = require('../engine/runtime/isolated-test-runner');
const { evaluateStack } = require('./stack-evaluator');
const { scanDirectory, scanFile, formatReportMarkdown } = require('./skillspector-scanner');
const { runVerificationCommandIsolated, verifyFilesystemGrounding, formatVerificationReport } = require('./verification-engine');
const { detectDrift, formatDriftReportMarkdown } = require('./drift-detector');
const { checkReleaseGate, formatReleaseGateMarkdown } = require('./release-gate-checker');
const { STAGES } = require('./stages-config');
const { SchemaValidator } = require('./schema-validator');
const { ManifestSigner } = require('./manifest-signer');
const { computeSourceTreeHash } = require('./evidence-registry');
const { AutonomousOrchestrator } = require('../engine/orchestrator/pipeline-manager');
const { validatePathContainment } = require('./artifact-integrity-manager');
const { ApprovalManager } = require('../engine/governance/approval-manager');
const { ProductionRelease } = require('../engine/deployment/production-release');
const { signOperatorApproval } = require('../engine/governance/operator-identity');
const { DeploymentManager } = require('../engine/deployment/deployment-manager');
const { runCleanRoomBenchmark, runRecoveryBenchmark, BENCHMARK_SUITES } = require('../benchmarks/clean-room-runner');

function printHelp() {
  console.log(`
=============================================================================
  ASEF - AI Software Engineering Framework CLI (v1.0.0)
  Evidence-Based, Anti-Hallucination, Zero-Slop SDLC for AI Agents
=============================================================================

Usage: asef <command> [options]

Editor Website Workflow (Codex, Claude Code, Antigravity, GitHub Copilot):
  init <projectDir> --editor         Install pinned guidance and preserve project instructions
  editor start|context|status        Start or resume using the model already in your IDE
  editor check|checkpoint|reopen     Record actual host checks and durable stage handoffs
  editor --help                     Show the editor workflow commands and evidence boundary

Standalone Controller (separate provider, isolation and release prerequisites):
  create --problem "..." --dir <path> Build and verify a product in an isolated workspace
    [--mode autonomous|supervised|assisted]
    [--target production|none]
    [--backend direct-llm|mock]
    [--token-budget <tokens>] [--cost-budget-usd <usd>]
    [--max-rework-cycles <count>] [--task-retries <count>]
    [--timeout-ms <milliseconds>] [--wall-clock-ms <milliseconds>]
    [--stack <name>] [--dir <targetDir>] [--persistent] [--dry-run] [--ephemeral-key]
    [--traceability-contract <path>]  Require operator-owned executable acceptance evidence
  qualify --config <json>           Run one budgeted installed-package live-model trial
    [--preflight | --collect]        Check prerequisites or collect a later approved release
  benchmark [--suite <name>|all]    Run clean-room benchmark suite(s) with external evaluation

Deployment Operations:
  deploy status [--dir <path>]      Inspect active persistent single-host deployments
  deploy stop [--dir <path>]        Stop the configured production deployment
  deploy promote --dir <path>      Qualify and promote the approved immutable candidate
  deploy approval-request         Export the public approval request for independent signing
  deploy sign-approval             Sign --request <json> with --private-key <pem> --approver <id>
  deploy approve                   Submit --token-file <path> or ASEF_APPROVAL_TOKEN
  deploy rollback                  Restore the prior approved release
  deploy recover                   Reconcile interrupted production operations and restore the approved route

Retained Standalone Run Operations:
  controller status --dir <path>    Inspect an existing standalone snapshot and journal
  controller resume --dir <path>    Resume a paused, interrupted, or approved standalone run
  controller pause --dir <path>     Request a pause and abort cancellable work
  controller reconcile-usage <id>   Confirm uncertain usage with --tokens and --estimated-usd
  controller approve <approvalId>   Submit a pending controller operation approval
  controller --help                Show standalone operations and compatibility guidance

Tool & Audit Commands:
  init [targetDir]                  Scaffold the 6-stage lifecycle & contracts in a project
  evaluate-stack [options]          Evaluate user-proposed stack vs optimal architecture
  verify [testCommand]              Execute tests and collect audit-grade verification evidence
    [--traceability-contract <path>]  Require current isolated requirement-to-test acceptance
  supervise --config <path>         Observe or recover retained approved releases (operator-installed service)
  scan-skill <path>                 Run local static checks on skills, MCP configs, or prompts
  drift-detect [specFile]           Detect architectural drift between design spec and source code
  gate-check [projectDir]           Audit project against the 7 production readiness release gates
    [--traceability-contract <path>]  Evaluate Gate 5 against the pinned acceptance contract
  doctor                            Check local isolated execution prerequisites
  version                           Print version information

Options for evaluate-stack:
  --proposed <name>                 e.g. mern, modern-ts-fullstack, fastapi-postgres, go-microservice
  --acid <true|false>               Require ACID transactions (default: true)
  --seo <true|false>                Require Server-Side Rendering / SEO (default: true)
  --rps <number>                    Target requests per second (default: 1000)
  --ai <true|false>                 Require native AI/ML integration (default: false)

Examples:
  $ asef init . --editor
  $ asef init . --editor --restore-instructions
  $ asef editor start --dir . --problem-file problem.md
  $ asef editor context --dir .
  $ asef controller status --dir /path/to/standalone-run
  $ asef evaluate-stack --proposed mern --acid true --seo true
  $ asef verify "npm test"
  $ asef scan-skill skills/
  $ asef gate-check .
`);
}

function handleInit(targetDir = '.') {
  if (Array.isArray(targetDir)) {
    const args = targetDir;
    const editor = args.includes('--editor');
    const restoreInstructions = args.includes('--restore-instructions');
    const positional = args.filter(value => value !== '--editor' && value !== '--restore-instructions');
    if ((restoreInstructions && !editor) || args.filter(value => value === '--restore-instructions').length > 1 ||
        args.filter(value => value === '--editor').length > 1 || positional.length > 1 ||
        positional.some(value => !value || value.startsWith('-'))) {
      throw new Error('Usage: asef init [projectDir] [--editor] [--restore-instructions]');
    }
    targetDir = positional[0] || '.';
    if (editor) {
      const { installEditorProject } = require('../engine/editor/installer');
      const installed = installEditorProject(path.resolve(targetDir), { restoreInstructions });
      const summary = { mode: 'editor', projectDir: installed.projectDir, frameworkRoot: installed.frameworkRoot,
        entrypoint: installed.entrypoint, frameworkDigest: installed.frameworkDigest,
        copiedFiles: Object.keys(installed.manifest.files).length, productionQualified: false };
      console.log(JSON.stringify(summary, null, 2));
      return summary;
    }
  }
  const resolved = path.resolve(process.cwd(), targetDir);
  console.log(`🚀 Initializing AI Software Engineering Framework in: ${resolved}`);

  fs.mkdirSync(resolved, { recursive: true });
  const frameworkRoot = path.resolve(__dirname, '..');
  const dirsToCreate = [
    'lifecycle',
    'contracts',
    'anti_hallucination',
    'agents',
    'skills',
    'resources'
  ];

  function copyStarter(relative) {
    const source = path.join(frameworkRoot, relative);
    const info = fs.lstatSync(source);
    if (info.isDirectory()) {
      for (const entry of fs.readdirSync(source)) copyStarter(path.join(relative, entry));
      return;
    }
    if (!info.isFile()) return;
    const { absolutePath } = validatePathContainment(relative, resolved);
    if (!fs.existsSync(absolutePath)) {
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.copyFileSync(source, absolutePath, fs.constants.COPYFILE_EXCL);
    }
  }

  for (const entry of ['AI_ENTRYPOINT.md', 'SYSTEM_PROMPT.md', ...dirsToCreate]) {
    copyStarter(entry);
  }

  // Create starter active context
  const activeContextPath = validatePathContainment('ACTIVE_CONTEXT.md', resolved).absolutePath;
  if (!fs.existsSync(activeContextPath)) {
    fs.writeFileSync(activeContextPath, `# Project Active Context\n\n> Current Stage: 00_PROBLEM_INGESTION\n> Active Agent: Orchestrator\n> Status: In Progress\n`);
    console.log(`  + Created ACTIVE_CONTEXT.md`);
  }

  console.log(`\n✅ Framework initialization complete. Read AI_ENTRYPOINT.md to begin.`);
}

function handleDoctor() {
  const nodeReady = Number(process.versions.node.split('.')[0]) >= 22;
  const image = process.env.ASEF_RUNNER_IMAGE;
  let runner = 'Set ASEF_RUNNER_IMAGE to a trusted Node image pinned by digest.';
  let imageReady = false;
  try {
    createIsolatedTestRunner(image);
    const probe = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 5000 });
    imageReady = probe.status === 0;
    runner = imageReady ? 'Local runner image is available.' : 'Start Docker and pull the configured runner image.';
  } catch (error) {
    runner = error.message;
  }
  console.log(`Node ${process.version}: ${nodeReady ? 'supported' : 'requires Node 22 or newer'}`);
  console.log(runner);
  return nodeReady && imageReady;
}

function handleEvaluateStack(args) {
  const proposed = args.includes('--proposed') ? args[args.indexOf('--proposed') + 1] : 'mern';
  const acid = args.includes('--acid') ? args[args.indexOf('--acid') + 1] !== 'false' : true;
  const seo = args.includes('--seo') ? args[args.indexOf('--seo') + 1] !== 'false' : true;
  const ai = args.includes('--ai') ? args[args.indexOf('--ai') + 1] === 'true' : false;
  const rps = args.includes('--rps') ? parseInt(args[args.indexOf('--rps') + 1], 10) : 1000;

  const result = evaluateStack({
    needsAcid: acid,
    needsSeo: seo,
    aiIntegration: ai,
    expectedRps: rps
  }, proposed);

  console.log(result.decisionSummary);
  return result;
}

async function handleVerify(argOrArgs = 'npm test') {
  const args = Array.isArray(argOrArgs) ? argOrArgs : [argOrArgs];
  const traceabilityContractPath = _getStrictOptionalPathFlag(args, '--traceability-contract');
  const allowHost = args.includes('--host-fixture');
  const targetDir = path.resolve(_getFlag(args, '--dir', '.'));
  const testCommand = args.find((a, i) => a && !a.startsWith('--') && !['--dir', '--traceability-contract'].includes(args[i - 1])) || 'npm test';
  if (traceabilityContractPath) {
    if (allowHost) throw new Error('Executable requirement traceability cannot use a host fixture.');
    const { IndependentVerifier } = require('../engine/verification/independent-verifier');
    const result = await new IndependentVerifier(targetDir).verifyProject({ testCommand,
      traceabilityContractPath, requireRequirementCoverage: true, strictMode: true });
    console.log(JSON.stringify({ passed: result.passed, sourceTreeHash: result.sourceTreeHash,
      requirementCoverage: result.checks.requirementCoverage, traceability: result.checks.traceability,
      reasons: result.reworkReasons }, null, 2));
    return result;
  }
  console.log(`🔍 Executing isolated verification command: "${testCommand}"...`);
  const evidence = await runVerificationCommandIsolated(testCommand, targetDir, { allowHost });
  const report = formatVerificationReport(evidence);
  console.log(report);
  return evidence;
}

function handleScanSkill(targetPath) {
  if (!targetPath) {
    console.error('Error: Please provide a file or directory path to scan.');
    process.exit(1);
  }
  const full = path.resolve(process.cwd(), targetPath);
  console.log(`🛡️ Running local static security checks on: ${full}`);

  let result;
  if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
    result = scanDirectory(full);
  } else {
    result = scanFile(full);
  }

  const report = formatReportMarkdown(result);
  console.log(report);
  return result;
}

function handleDriftDetect(specFile) {
  const specPath = specFile ? path.resolve(process.cwd(), specFile) : path.resolve(process.cwd(), '01_requirements.md');
  let content = '';
  if (fs.existsSync(specPath)) {
    content = fs.readFileSync(specPath, 'utf8');
  } else {
    console.warn(`Warning: Spec file ${specPath} not found. Running with baseline detection.`);
  }

  const result = detectDrift(content, process.cwd());
  const report = formatDriftReportMarkdown(result);
  console.log(report);
  return result;
}

function handleGateCheck(argOrArgs = '.') {
  const args = Array.isArray(argOrArgs) ? argOrArgs : [argOrArgs];
  const traceabilityContractPath = _getStrictOptionalPathFlag(args, '--traceability-contract');
  const projectDir = args.find((value, i) => !value.startsWith('--') && args[i - 1] !== '--traceability-contract') || '.';
  const full = path.resolve(process.cwd(), projectDir);
  console.log(`🚪 Evaluating 7 Production Readiness Release Gates in: ${full}`);
  const result = checkReleaseGate(full, {}, { traceabilityContractPath });
  const report = formatReleaseGateMarkdown(result);
  console.log(report);
  return result;
}

const CONTROLLER_OPERATIONS = ['status', 'resume', 'pause', 'approve', 'reconcile-usage'];
const RETIRED_PIPELINE_OPERATIONS = ['start', 'advance', 'next', 'rollback', 'execute', 'run-stage', 'images', 'generate-images'];

function _retiredPipelineOperation(operation) {
  throw new Error(`The legacy pipeline ${operation} operation is retired. Template-stage advancement is not product implementation or verification. ` +
    'For native editor work use "asef init . --editor", "asef editor start --dir . --problem-file problem.md", and "asef editor context --dir .". ' +
    'Use "asef create" for a new standalone run or "asef controller resume --dir <path>" for its recovery. Existing state is unchanged. ' +
    'See lifecycle/CLI_MIGRATION.md.');
}

function handlePipeline(args = []) {
  const operation = (args[0] || 'status').toLowerCase();
  if (RETIRED_PIPELINE_OPERATIONS.includes(operation)) return _retiredPipelineOperation(operation);
  if (operation === 'auto-run') {
    console.warn('Compatibility alias: use "asef create" for standalone execution.');
    return handleCreate(args.slice(1));
  }
  console.warn('Compatibility alias: pipeline/orchestrate controls a retained standalone run. Use "asef controller"; native editor progress uses "asef editor".');
  return handleController(args);
}

function _requireStandaloneRun(targetDir) {
  if (fs.existsSync(path.join(targetDir, '.asef/editor/workflow.json')) ||
      fs.existsSync(path.join(targetDir, '.asef/editor/install.json'))) {
    throw new Error('This is an editor workspace. Use "asef editor status --dir <path>" and "asef editor context --dir <path>"; controller operations cannot adopt editor state.');
  }
  const eventsFile = path.join(targetDir, '.asef/events.jsonl');
  if (!fs.existsSync(eventsFile)) {
    throw new Error('No retained standalone controller run exists here. A legacy pipeline snapshot cannot establish controller authority. ' +
      'Use editor mode for native coding sessions or create a new standalone workspace. Existing files are unchanged.');
  }
  const { EventStore } = require('../engine/persistence/event-store');
  return new EventStore(targetDir).readVerified({ requireNonEmpty: true, requiredEventTypes: ['PIPELINE_CREATED'] });
}

function _readControllerSnapshot(targetDir) {
  const filename = path.join(targetDir, '.asef/pipeline-state.json');
  let state;
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) {
      throw new Error('Snapshot must be a bounded regular file without links.');
    }
    state = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch (error) {
    throw new Error('Standalone controller snapshot is unreadable or malformed; status did not reset it. Preserve the directory and use "asef controller resume" for journal-based recovery.', { cause: error });
  }
  const validation = new SchemaValidator().validate(state, 'pipeline_state_schema.json');
  if (!validation.valid || state.stages.length !== STAGES.length ||
      state.stages.some((stage, index) => stage.index !== index || stage.id !== STAGES[index].id)) {
    throw new Error('Standalone controller snapshot is invalid; status did not reset it. Preserve the directory and use "asef controller resume" for journal-based recovery.');
  }
  return state;
}

function handleController(args = []) {
  const subCommand = args[0] ? args[0].toLowerCase() : 'status';
  if (['help', '--help', '-h'].includes(subCommand)) {
    console.log(`Standalone controller operations:
  asef create --problem "..." --dir <new-workspace>
  asef controller status|resume|pause --dir <retained-workspace>
  asef controller reconcile-usage <id> --dir <path> --tokens <n> --estimated-usd <usd>
  asef controller approve <approvalId> --dir <path> [approval options]

Native editor sessions use asef init . --editor and asef editor commands.
Legacy template-stage start/advance/rollback operations are retired.
Existing pipeline/orchestrate aliases remain only for retained standalone controls.
See lifecycle/CLI_MIGRATION.md.
`);
    return { help: true };
  }
  if (RETIRED_PIPELINE_OPERATIONS.includes(subCommand)) return _retiredPipelineOperation(subCommand);
  if (!CONTROLLER_OPERATIONS.includes(subCommand)) throw new Error(`Unknown standalone controller operation: ${subCommand}. Run asef controller --help.`);
  const targetDir = path.resolve(process.cwd(), _getFlag(args, '--dir', '.'));
  const events = _requireStandaloneRun(targetDir);

  switch (subCommand) {
    case 'pause': {
      const orchestrator = new AutonomousOrchestrator(targetDir);
      const state = orchestrator.pause('Paused via CLI');
      if (state.controlStatus === 'PAUSE_REQUESTED') {
        console.log('Pause requested. The running controller will acknowledge after active work settles.');
      } else {
        console.log(`Pipeline paused at Stage ${state.currentStageIndex}.`);
      }
      return state;
    }

    case 'reconcile-usage': {
      const id = args[1];
      const tokens = _getFlag(args, '--tokens', '');
      const cost = _getFlag(args, '--estimated-usd', '');
      if (!id || !/^\d+$/.test(tokens) || !cost.trim()) {
        throw new Error('Specify the uncertain invocation ID, --tokens, and --estimated-usd.');
      }
      const orchestrator = new AutonomousOrchestrator(targetDir);
      const { MetricsCollector } = require('../engine/observability/metrics-collector');
      const reconciled = orchestrator.lifecycle.adapter.withLock(() => {
        if (orchestrator.lifecycle.hasActiveExecution()) throw new Error('Pause execution before reconciling provider usage.');
        return new MetricsCollector(targetDir).reconcileInvocation(id, Number(tokens), Number(cost));
      });
      if (!reconciled) throw new Error('No unreconciled uncertain invocation matches this ID.');
      console.log(`Reconciled provider invocation ${id}.`);
      return { reconciled };
    }

    case 'approve': {
      const approvalId = args[1];
      if (!approvalId) {
        console.error('Error: Specify approval ID: asef controller approve <approvalId> [--dir <dir>] [--approver <name>] [--role <role>] [--token <hmac>]');
        process.exit(1);
      }
      const approver = _getFlag(args, '--approver', process.env.ASEF_OPERATOR_ID || process.env.USER || process.env.USERNAME || 'authorized-operator');
      const role = _getFlag(args, '--role', 'operator');
      const token = _getFlag(args, '--token', null);
      const grant = !args.includes('--reject');
      const orchestrator = new AutonomousOrchestrator(targetDir);
      const rec = orchestrator.approve(approvalId, grant, approver, _getFlag(args, '--comment', ''), { token, role });
      console.log(`\n${grant ? '✅ Approved' : '⛔ Rejected'} request ${rec.id} (${rec.operation}) by ${rec.approver}${rec.authenticated ? ' [Authenticated]' : ''}. Run "asef controller resume" to continue.`);
      return rec;
    }

    case 'resume': {
      const backend = _getFlag(args, '--backend', null) ?? undefined;
      const allowMock = (args.includes('--allow-mock') || backend === 'mock') ? true : undefined;
      const target = _getFlag(args, '--target', null) ?? undefined;
      const orchestrator = new AutonomousOrchestrator(targetDir, { backend, allowMockFallback: allowMock });
      console.log(`\n▶️  Resuming Autonomous Orchestration Engine in ${targetDir}...`);
      return orchestrator.resume({
        backend,
        deploymentTarget: target,
        allowMockFallback: allowMock,
        allowMockVerification: allowMock,
        persistentDeployment: args.includes('--persistent') ? true : undefined,
        dryRunDeployment: args.includes('--dry-run') ? true : undefined,
        ephemeralSigningKey: args.includes('--ephemeral-key') ? true : undefined
      }).then(res => {
        _printFactorySummary(res, { isSimulation: (res.state?.runPolicy?.backend || backend) === 'mock' });
        if (!res.success && !res.awaitingApproval && !res.stagingReady) {
          process.exit(1);
        }
        return res;
      });
    }

    case 'status': {
      const state = _readControllerSnapshot(targetDir);
      const control = new AutonomousOrchestrator(targetDir).lifecycle.readControl();
      if (control.request && !control.request.acknowledgedAt) console.log('Pause requested. Waiting for controller acknowledgement.');
      console.log(`\n📊 Standalone Controller Status: ${state.projectName}`);
      if (state.lifecycleState) {
        console.log(`   Lifecycle State: ${state.lifecycleState}`);
      }
      console.log(`   Overall Status: ${state.status}`);
      console.log(`   Current Stage:  Stage ${state.currentStageIndex} (${STAGES[state.currentStageIndex].name})`);
      console.log(`   Active Persona: ${STAGES[state.currentStageIndex].agent}\n`);
      console.log(`Stage Breakdown:`);
      for (const s of state.stages) {
        const icon = s.status === 'COMPLETED' ? '✅' :
                     s.status === 'IN_PROGRESS' ? '🔵' :
                     s.status === 'FAILED' ? '🔴' : '⚪';
        console.log(`   ${icon} Stage ${s.index}: ${s.name} [${s.status}]`);
      }

      const pendingApprovals = new ApprovalManager(targetDir).listPending();
      if (pendingApprovals.length > 0) {
        console.log(`\n⏳ Pending Approvals (${pendingApprovals.length}):`);
        for (const a of pendingApprovals) {
          console.log(`   - ${a.id}: ${a.operation} (${a.reason}) -> run "asef controller approve ${a.id}"`);
        }
      }

      const metricsPath = path.join(targetDir, '.asef', 'metrics.json');
      if (fs.existsSync(metricsPath)) {
        try {
          const m = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
          for (const [id, entry] of Object.entries(m.reservations || {})) {
            if (entry.status === 'UNCERTAIN') {
              console.log(`   Uncertain provider invocation ${id} holds ${entry.estimatedTokens} reserved tokens.`);
            }
          }
          if (m.tokens) {
            console.log(`\n📈 Telemetry: ${m.tokens.totalTokens || 0} tokens | Est. Cost: $${(m.estimatedCostUsd || 0).toFixed(4)} | Rework Cycles: ${m.reworkCycles || 0}`);
          }
        } catch (e) { /* ignore */ }
      }

      console.log(`\nSnapshot recorded at: ${state.updatedAt}`);
      console.log(`Verified journal: ${events.length} events; latest event ${events.at(-1).type} at ${events.at(-1).timestamp}`);
      console.log('Status is a read-only inspection. A snapshot can lag the journal after interruption; controller resume performs recovery.');
      return state;
    }
  }
}

function handleSignManifest(manifestPath = '07_release_manifest.md', options = {}) {
  const full = path.resolve(process.cwd(), manifestPath);
  if (!fs.existsSync(full)) {
    console.error(`Error: Manifest file not found at ${full}`);
    return { valid: false, error: 'Manifest not found' };
  }

  let privateKey = process.env.ASEF_SIGNING_KEY;
  let publicKey = process.env.ASEF_PUBLIC_KEY;

  if (!privateKey) {
    if (options.generateEphemeral || process.env.NODE_ENV === 'test' || process.argv.includes('--ephemeral-key')) {
      const crypto = require('crypto');
      const ephemeral = ManifestSigner.generateKeyPair();
      privateKey = ephemeral.privateKey;
      publicKey = ephemeral.publicKey;
      ManifestSigner.registerTrustedKey(publicKey);
      console.warn(`[SECURITY NOTICE] Generated ephemeral signing key for testing. Key enrolled in temporary runtime keyring.`);
    } else {
      console.error(`Error: Release signing requires an authorized Ed25519 private key via ASEF_SIGNING_KEY environment variable.`);
      return {
        valid: false,
        error: 'Missing ASEF_SIGNING_KEY secret. Production release manifests cannot be signed without authorized release credentials.'
      };
    }
  }

  if (!publicKey) {
    const crypto = require('crypto');
    try {
      const privKeyObj = crypto.createPrivateKey(privateKey);
      const pubKeyObj = crypto.createPublicKey(privKeyObj);
      publicKey = pubKeyObj.export({ type: 'spki', format: 'pem' });
    } catch (e) {
      console.error(`Error: Failed to derive public key from ASEF_SIGNING_KEY: ${e.message}`);
      return { valid: false, error: 'Invalid ASEF_SIGNING_KEY' };
    }
  }

  let content = fs.readFileSync(full, 'utf8');
  content = content.replace(/## Cryptographic Release Signature[\s\S]*```asef-signature[\s\S]*?```\r?\n?/g, '').trim();

  const sourceTreeHash = computeSourceTreeHash(path.dirname(full));

  const payload = {
    evidenceRecordIds: ['ev-prod-verified-001'],
    gitCommit: 'HEAD',
    releaseVersion: '1.0.0',
    sourceTreeHash
  };

  const signed = ManifestSigner.signPayload(payload, privateKey, content);
  const block = ManifestSigner.formatSignatureBlock(signed, publicKey);

  const sealedContent = content + '\n\n' + block;
  fs.writeFileSync(full, sealedContent, 'utf8');

  console.log(`✅ Release manifest cryptographically signed with Ed25519.`);
  console.log(`   Source Tree Hash: ${sourceTreeHash}`);
  console.log(`   Digest: ${signed.payloadDigest}`);
  return { valid: true, payload, signature: signed.signature };
}

function _getFlag(args, flag, defaultVal = null) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  return defaultVal;
}

function _getStrictOptionalPathFlag(args, flag) {
  if (args.some(arg => arg.startsWith(`${flag}=`))) {
    throw new Error(`${flag} requires a separate path argument: ${flag} <path>.`);
  }
  const occurrences = args.reduce((count, arg) => count + Number(arg === flag), 0);
  if (occurrences === 0) return undefined;
  if (occurrences > 1) throw new Error(`${flag} may be supplied only once.`);
  const value = args[args.indexOf(flag) + 1];
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-')) {
    throw new Error(`${flag} requires a non-empty path argument.`);
  }
  return value;
}

function _printFactorySummary(res, meta = {}) {
  console.log(`\nASEF SOFTWARE FACTORY`);
  if (meta.isSimulation) {
    console.log(`EXECUTION MODE: SIMULATION (Mock Backend - Non-Production)`);
  }
  if (res.state && Array.isArray(res.state.stages)) {
    for (const s of res.state.stages) {
      const mark = s.status === 'COMPLETED' ? '✓' : (s.status === 'FAILED' ? '✗' : '•');
      console.log(`[${mark}] ${s.name}`);
    }
  }
  console.log('');
  console.log(`PROJECT STATUS: ${res.projectStatus || (res.success ? 'VERIFIED' : 'FAILED')}`);
  console.log(`DEPLOYMENT STATUS: ${res.deploymentStatus || 'NOT DEPLOYED'}`);
  console.log(`RELEASE STATUS: ${res.releaseStatus || res.lifecycleState}`);
  if (res.approvalId) {
    console.log(`PENDING APPROVAL ID: ${res.approvalId}`);
  }
  if (res.message) console.log(res.message);
  if (res.error) {
    console.error(`ERROR: ${res.error}`);
  }
}

async function handleCreate(args = []) {
  const traceabilityContractPath = _getStrictOptionalPathFlag(args, '--traceability-contract');
  const problemStatement = _getFlag(args, '--problem', '');
  if (!problemStatement) {
    console.error('Error: --problem "<description>" is required.');
    process.exit(1);
  }
  const mode = _getFlag(args, '--mode', 'autonomous');
  const target = _getFlag(args, '--target', 'none');
  const backend = _getFlag(args, '--backend', process.env.ASEF_AGENT_BACKEND || 'direct-llm');
  const output = _getFlag(args, '--dir', null);
  if (!output) throw new Error('Specify a new or empty workspace with --dir.');
  const targetDir = path.resolve(output);
  const allowMock = backend === 'mock';
  fs.mkdirSync(targetDir, { recursive: true });
  const entries = fs.readdirSync(targetDir, { withFileTypes: true });
  if (entries.some(entry => entry.name !== '.asef' || !entry.isDirectory() ||
      fs.readdirSync(path.join(targetDir, entry.name)).length > 0)) {
    throw new Error('The output workspace is not empty. Use controller resume for an existing standalone run.');
  }

  const orchestrator = new AutonomousOrchestrator(targetDir, {
    backend,
    allowMockFallback: allowMock
  });

  const res = await orchestrator.run({
    projectId: path.basename(targetDir),
    problemStatement,
    proposedStack: _getFlag(args, '--stack', null),
    autonomy: mode,
    approvalPolicy: _getFlag(args, '--approval-policy', 'risk-based'),
    verification: _getFlag(args, '--verification', 'strict'),
    deploymentTarget: target,
    backend,
    allowMockFallback: allowMock,
    allowMockVerification: allowMock,
    traceabilityContractPath,
    requireRequirementCoverage: args.includes('--require-requirement-coverage') || undefined,
    persistentDeployment: args.includes('--persistent') ? true : undefined,
    dryRunDeployment: args.includes('--dry-run'),
    ephemeralSigningKey: args.includes('--ephemeral-key'),
    tokenBudget: args.includes('--token-budget') ? Number(_getFlag(args, '--token-budget', NaN)) : undefined,
    costBudgetUsd: args.includes('--cost-budget-usd') ? Number(_getFlag(args, '--cost-budget-usd', NaN)) : undefined,
    maxReworkCycles: args.includes('--max-rework-cycles') ? Number(_getFlag(args, '--max-rework-cycles', NaN)) : undefined,
    taskRetries: args.includes('--task-retries') ? Number(_getFlag(args, '--task-retries', NaN)) : undefined,
    timeoutMs: args.includes('--timeout-ms') ? Number(_getFlag(args, '--timeout-ms', NaN)) : undefined,
    wallClockMs: args.includes('--wall-clock-ms') ? Number(_getFlag(args, '--wall-clock-ms', NaN)) : undefined
  });

  _printFactorySummary(res, { isSimulation: backend === 'mock' });
  if (!res.success && !res.awaitingApproval && !res.stagingReady) {
    process.exit(1);
  }
  return res;
}

async function handleQualify(args = []) {
  const { handleLiveQualification } = require('../engine/qualification/live-qualification');
  return handleLiveQualification(args);
}

async function handleBenchmark(args = []) {
  const suiteArg = _getFlag(args, '--suite', 'webhook-dispatch');
  const backend = _getFlag(args, '--backend', process.env.ASEF_AGENT_BACKEND || 'direct-llm');
  const targetDir = _getFlag(args, '--dir', null);
  const allowMock = args.includes('--allow-mock') || backend === 'mock';
  const ephemeralSigningKey = args.includes('--ephemeral-key');
  const dryRunDeployment = args.includes('--dry-run');
  const recoveryMode = args.includes('--recovery');

  if (recoveryMode) {
    console.log(`🔄 Running Clean-Room Crash-Recovery Benchmark [Suite: ${suiteArg}, Backend: ${backend}]...`);
    const report = await runRecoveryBenchmark({
      suite: suiteArg,
      backend,
      targetDir,
      allowMockFallback: allowMock,
      allowMockVerification: allowMock,
      dryRunDeployment,
      ephemeralSigningKey
    });
    console.log(`\n📊 Recovery Benchmark Verdict: ${report.classification}`);
    console.log(`   Phase 1 Interrupted State: ${report.phase1InterruptedState}`);
    console.log(`   Phase 2 Resumed State:     ${report.phase2FinalState}`);
    console.log(`   Crash Recovery Proven:     ${report.crashRecoveryEventRecorded}`);
    console.log(`   External Evaluator Score:  ${report.externalEvaluation.totalScore}/100`);
    console.log(`   Directory: ${report.targetDir}`);
    return report;
  }

  if (suiteArg === 'all') {
    const suiteNames = Object.keys(BENCHMARK_SUITES);
    const reports = [];
    for (const s of suiteNames) {
      const subDir = targetDir ? path.join(targetDir, s) : null;
      console.log(`🧪 Running Clean-Room Benchmark [Suite: ${s}, Backend: ${backend}]...`);
      const rep = await runCleanRoomBenchmark({
        suite: s,
        backend,
        targetDir: subDir,
        allowMockFallback: allowMock,
        allowMockVerification: allowMock,
        dryRunDeployment,
        ephemeralSigningKey
      });
      reports.push(rep);
      console.log(`   -> ${s}: ${rep.externalEvaluation.totalScore}/100 (${rep.externalEvaluation.classification || (rep.externalEvaluation.passed ? 'PASSED' : 'FAILED')})`);
    }
    const avgScore = Math.round(reports.reduce((acc, r) => acc + r.externalEvaluation.totalScore, 0) / reports.length);
    const allPassed = reports.every(r => r.externalEvaluation.passed);
    const anySimulation = reports.some(r => r.externalEvaluation.isSimulation);
    const aggVerdict = !allPassed ? 'FAILED' : (anySimulation ? 'SIMULATION_PASS' : 'PRODUCTION_GENERATION_PASS');
    console.log(`\n📊 Benchmark Suite Aggregate Score: ${avgScore}/100 | Overall Verdict: ${aggVerdict}`);
    return {
      suite: 'all',
      averageScore: avgScore,
      classification: aggVerdict,
      passed: allPassed,
      externalEvaluation: { passed: allPassed, totalScore: avgScore, classification: aggVerdict },
      reports
    };
  }

  console.log(`🧪 Running Clean-Room Benchmark [Suite: ${suiteArg}, Backend: ${backend}]...`);
  const report = await runCleanRoomBenchmark({
    suite: suiteArg,
    backend,
    targetDir,
    allowMockFallback: allowMock,
    allowMockVerification: allowMock,
    dryRunDeployment,
    ephemeralSigningKey
  });

  const evalRes = report.externalEvaluation;
  console.log(`\n📊 External Evaluator Score: ${evalRes.totalScore}/100`);
  if (evalRes.layers) {
    console.log(`   Layer 1 (Static & Security):      ${evalRes.layers.layer1_static_security.score}/${evalRes.layers.layer1_static_security.maxScore}`);
    console.log(`   Layer 2 (Tests & Behavioral):     ${evalRes.layers.layer2_functional_behavioral.score}/${evalRes.layers.layer2_functional_behavioral.maxScore}`);
    console.log(`   Layer 3 (Provenance & Deploy):    ${evalRes.layers.layer3_provenance_deployment.score}/${evalRes.layers.layer3_provenance_deployment.maxScore}`);
  }
  console.log(`   Directory: ${report.targetDir}`);
  console.log(`   Source Tree Hash: ${evalRes.sourceTreeHash}`);
  console.log(`   Event Chain Valid: ${evalRes.eventChainValid} (${evalRes.eventCount} events)`);
  console.log(`   Verdict: ${evalRes.classification || (evalRes.passed ? 'PASSED' : 'FAILED')}${evalRes.isSimulation ? ' (Mock/Simulated Harness - Not Live Production Generation Proof)' : ''}`);
  return report;
}

async function handleDeploy(args = []) {
  const sub = (args[0] || 'status').toLowerCase();
  const targetDir = path.resolve(process.cwd(), _getFlag(args, '--dir', '.'));
  const target = _getFlag(args, '--target', null);
  if (['promote', 'approve', 'approval-request', 'sign-approval', 'rollback', 'recover'].includes(sub) && target && target !== 'production') {
    throw new Error('This operation requires the production target.');
  }
  // Signing runs on the operator's machine: it must not load controller secrets or require Docker.
  if (sub === 'sign-approval') {
    const requestFile = _getFlag(args, '--request', null);
    const privateKey = _getFlag(args, '--private-key', null);
    const approver = _getFlag(args, '--approver', null);
    if (!requestFile || !privateKey || !approver) {
      throw new Error('Specify --request, --private-key and --approver. Export the request with deploy approval-request.');
    }
    if (fs.statSync(requestFile).size > 128 * 1024) throw new Error('Approval request file exceeds the size limit.');
    const request = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
    console.log(signOperatorApproval(request, approver, privateKey));
    return { issued: true };
  }
  if (['promote', 'approve', 'approval-request', 'rollback', 'recover'].includes(sub) ||
      (process.env.ASEF_RELEASE_DIR && (!target || target === 'production'))) {
    const production = new ProductionRelease(targetDir);
    if (sub === 'promote') {
      const result = await production.release();
      if (result.success) console.log(`ACTIVE [production] ${result.release.artifactDigest} ${result.release.url}`);
      else if (result.awaitingApproval) {
        console.log(`APPROVAL REQUIRED ${result.approvalId} ${result.artifactDigest}`);
      } else throw new Error(result.reason || 'Production release is blocked.');
      return result;
    }
    const id = _getFlag(args, '--approval-id', null);
    const approver = _getFlag(args, '--approver', null);
    if (sub === 'approval-request') {
      if (!id) throw new Error('Specify --approval-id.');
      const request = production.approvalRequest(id);
      console.log(JSON.stringify(request, null, 2));
      return request;
    }
    if (sub === 'approve') {
      const tokenFile = _getFlag(args, '--token-file', null);
      if (tokenFile && fs.statSync(tokenFile).size > 16384) throw new Error('Approval token file exceeds the size limit.');
      const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim() : process.env.ASEF_APPROVAL_TOKEN;
      if (!id || !approver || !token) {
        throw new Error('Specify --approval-id and --approver, then --token-file or ASEF_APPROVAL_TOKEN.');
      }
      production.approve(id, approver, token);
      console.log(`Approved production request ${id}.`);
      return { approved: true };
    }
    if (sub === 'recover') {
      const release = await production.recover();
      console.log(release ? `RECOVERED [production] ${release.artifactDigest} ${release.url}` : 'No approved production release to recover.');
      return { release };
    }
    if (sub === 'rollback') {
      const release = await production.rollback();
      console.log(`RESTORED [production] ${release.artifactDigest} ${release.url}`);
      return { release };
    }
    if (sub === 'stop') {
      const stopped = await production.stop();
      console.log(stopped ? 'Production route and application containers stopped.' : 'No active production release.');
      return { stopped };
    }
    if (sub !== 'status') throw new Error(`Unknown deployment command "${sub}".`);
    const active = await production.status();
    console.log(active ? `ACTIVE [production] ${active.artifactDigest} ${active.url}` : 'ACTIVE DEPLOYMENTS: NONE');
    return { active };
  }

  const dm = new DeploymentManager(targetDir);

  if (sub === 'stop') {
    const res = await dm.stopPersistentDeployment(target);
    if (res.stopped.length === 0) {
      console.log('No active persistent deployment found to stop.');
    } else {
      for (const s of res.stopped) {
        console.log(`🛑 Stopped ${s.target} deployment ${s.deploymentId} (${s.url || 'local'})`);
      }
    }
    return res;
  }

  const targets = target ? [target] : ['staging', 'production', 'local', 'docker'];
  const active = [];
  for (const t of targets) {
    const entry = await dm.inspectActiveDeployment(t);
    if (entry) active.push(entry);
  }
  if (active.length === 0) {
    console.log('ACTIVE DEPLOYMENTS: NONE');
  } else {
    for (const entry of active) {
      console.log(`ACTIVE [${entry.target}] ${entry.deploymentId} -> ${entry.url} (mode=${entry.mode}, pid=${entry.pid || 'docker'})`);
    }
  }
  return { active };
}

module.exports = {
  printHelp,
  handleInit,
  handleDoctor,
  handleEvaluateStack,
  handleVerify,
  handleScanSkill,
  handleDriftDetect,
  handleGateCheck,
  handlePipeline,
  handleController,
  handleSignManifest,
  handleCreate,
  handleQualify,
  handleDeploy,
  handleBenchmark
};
