const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { killProcessTree, resolveExecutableForSpawn } = require('../../cli/execution-sandbox');
const { redactSensitive } = require('../observability/execution-logger');
const { atomicWriteFileSync } = require('../persistence/persistence-adapter');
const { assertProductionCapabilities } = require('../planning/production-capability-admission');
const { validateOllamaPolicy, assertInstalledOllamaModel } = require('../../resources/free_llm_apis/ollama_local');
const { configuredCheckpoint } = require('../persistence/execution-budget-checkpoint');

const PACKAGE_NAME = '@gandhamrajareddy/ai-software-engineering-framework';
const PROFILE = 'node-http-single-host-v1';
const HASH = /^[a-f0-9]{64}$/;
const IMAGE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const PROVIDER_KEYS = Object.freeze({ openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY', ollama: null });
const HELP = `ASEF live-model qualification (one bounded trial)
  asef qualify --config /absolute/qualification.json [--preflight | --collect]

The default runs the exact SHA-256-pinned npm archive through its installed CLI.
It stops at independent operator approval; it never signs or promotes a release.
--preflight checks prerequisites without installing, dispatching, or changing files.
--collect observes the same trial after normal signed approval and pipeline resume.
Reports preserve failed attempts and uncertain usage. API cost remains an estimate.
See lifecycle/LIVE_MODEL_QUALIFICATION.md for the operator-owned config and workflow.`;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);

function readJson(file, limit = 8 * 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error(`Expected a bounded regular JSON file: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function resolvedLocation(location) {
  if (typeof location !== 'string' || !path.isAbsolute(location)) throw new Error('Qualification paths must be absolute.');
  let ancestor = path.resolve(location);
  const suffix = [];
  while (!fs.existsSync(ancestor)) {
    suffix.unshift(path.basename(ancestor));
    const next = path.dirname(ancestor);
    if (next === ancestor) throw new Error('Qualification path has no existing parent.');
    ancestor = next;
  }
  return path.join(fs.realpathSync(ancestor), ...suffix);
}

function validateConfiguration(input) {
  const config = structuredClone(input);
  if (config?.schemaVersion !== 1 || !HASH.test(config.packageSha256 || '') ||
      typeof config.problemStatement !== 'string' || !config.problemStatement.trim() ||
      Buffer.byteLength(config.problemStatement) > 64000 || !IMAGE.test(config.runnerImage || '')) {
    throw new Error('Qualification requires schemaVersion 1, a package SHA-256, a bounded problem, and a digest-pinned runner image.');
  }
  if (config.sourceCommit !== undefined && !/^[a-f0-9]{40}$/.test(config.sourceCommit)) {
    throw new Error('sourceCommit must be a complete commit SHA; it is recorded as an operator-supplied assertion.');
  }
  for (const key of ['packageTarball', 'workspace', 'controllerDir', 'outputDir', 'budgetCheckpointConfig']) config[key] = resolvedLocation(config[key]);
  const directories = [config.workspace, config.controllerDir, config.outputDir];
  if (directories.some((a, i) => directories.slice(i + 1).some(b => overlaps(a, b))) ||
      overlaps(config.outputDir, config.packageTarball)) {
    throw new Error('Workspace, controller, and qualification output must be separate non-overlapping paths.');
  }
  if (overlaps(config.workspace, config.budgetCheckpointConfig) || overlaps(config.controllerDir, config.budgetCheckpointConfig)) {
    throw new Error('The independent budget checkpoint configuration must be outside the product and release controller.');
  }
  const policy = config.provider;
  const pricing = policy?.pricing;
  if (!Object.hasOwn(PROVIDER_KEYS, policy?.provider || '') || typeof policy.model !== 'string' || !policy.model.trim() ||
      !pricing || typeof pricing.version !== 'string' || !pricing.version.trim() ||
      pricing.provider !== policy.provider || pricing.model !== policy.model ||
      ![pricing.inputUsdPerMillion, pricing.outputUsdPerMillion].every(n => Number.isFinite(n) && n >= 0)) {
    throw new Error('Qualification requires an exact provider/model and matching versioned estimated pricing.');
  }
  const local = policy.provider === 'ollama' ? validateOllamaPolicy(policy.model, policy.local) : null;
  if (local && (pricing.inputUsdPerMillion !== 0 || pricing.outputUsdPerMillion !== 0)) {
    throw new Error('Ollama local qualification requires zero API pricing.');
  }
  config.provider = { provider: policy.provider, model: policy.model, ...(local ? { local } : {}), pricing: {
    version: pricing.version, provider: policy.provider, model: policy.model,
    inputUsdPerMillion: pricing.inputUsdPerMillion, outputUsdPerMillion: pricing.outputUsdPerMillion
  } };
  const budget = config.budgets;
  if (budget) budget.taskRetries ??= 1;
  if (!budget || !Number.isSafeInteger(budget.tokenBudget) || budget.tokenBudget < 1 ||
      !Number.isFinite(budget.costBudgetUsd) || budget.costBudgetUsd < 0 ||
      !Number.isSafeInteger(budget.taskRetries) || budget.taskRetries < 0 || budget.taskRetries > 5 ||
      !Number.isSafeInteger(budget.maxReworkCycles) || budget.maxReworkCycles < 0 || budget.maxReworkCycles > 5 ||
      !Number.isSafeInteger(budget.requestTimeoutMs) || budget.requestTimeoutMs < 1000 || budget.requestTimeoutMs > 600000 ||
      !Number.isSafeInteger(budget.wallClockMs) || budget.wallClockMs < budget.requestTimeoutMs || budget.wallClockMs > 7200000) {
    throw new Error('Provide explicit finite token, estimated USD, task retry and rework (0-5), request timeout, and trial wall-clock limits.');
  }
  return config;
}

function cleanEnvironment(config, source = process.env, credentials = true) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'COMSPEC', 'LANG', 'LC_ALL']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  Object.assign(env, { NODE_ENV: 'production', ASEF_RELEASE_DIR: config.controllerDir,
    ASEF_RUNNER_IMAGE: config.runnerImage, ASEF_LLM_PROVIDER: config.provider.provider,
    ASEF_LLM_MODEL: config.provider.model, ASEF_LLM_PRICING: JSON.stringify(config.provider.pricing) });
  const credential = PROVIDER_KEYS[config.provider.provider];
  if (credentials) env.ASEF_BUDGET_CHECKPOINT_CONFIG = config.budgetCheckpointConfig;
  if (credentials && credential && source[credential]) env[credential] = source[credential];
  if (credentials && config.provider.provider === 'ollama') {
    env.ASEF_OLLAMA_URL = config.provider.local.baseUrl;
    env.ASEF_OLLAMA_MODEL_DIGEST = config.provider.local.modelDigest;
  }
  return env;
}

function runCommand(executable, args, { env, cwd, timeoutMs, signal } = {}) {
  return new Promise(resolve => {
    const invocation = resolveExecutableForSpawn(executable, args);
    const child = spawn(invocation.executable, invocation.args, {
      cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '', timedOut = false, truncated = false, spawnError = null;
    const terminate = () => killProcessTree(child);
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    const append = (key, chunk) => {
      const value = chunk.toString();
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) + Buffer.byteLength(value) > 4 * 1024 * 1024) {
        truncated = true;
        terminate();
      } else if (key === 'stdout') stdout += value;
      else stderr += value;
    };
    child.stdout.on('data', chunk => append('stdout', chunk));
    child.stderr.on('data', chunk => append('stderr', chunk));
    child.on('error', error => { spawnError = error.message; });
    signal?.addEventListener('abort', terminate, { once: true });
    if (signal?.aborted) terminate();
    child.on('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', terminate);
      resolve({ exitCode, signal: exitSignal, timedOut, truncated, stdout, stderr,
        ...(spawnError ? { error: spawnError } : {}) });
    });
  });
}

function packageManifest(root) {
  const files = [];
  const visit = directory => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) files.push({ path: path.relative(root, file).split(path.sep).join('/'), sha256: sha256(fs.readFileSync(file)) });
      else throw new Error('Installed qualification package contains a symlink or special file.');
    }
  };
  visit(root);
  return { digest: sha256(canonical(files)), files };
}

function loadInstalledRuntime(packageRoot, config) {
  const { ProductionRelease } = require(path.join(packageRoot, 'engine/deployment/production-release.js'));
  const registry = require(path.join(packageRoot, 'cli/evidence-registry.js'));
  const { EventStore } = require(path.join(packageRoot, 'engine/persistence/event-store.js'));
  const { MetricsCollector } = require(path.join(packageRoot, 'engine/observability/metrics-collector.js'));
  return { controller: new ProductionRelease(config.workspace, config.controllerDir), registry,
    events: new EventStore(config.workspace),
    readMetrics: () => MetricsCollector.readAuthority(config.workspace, {
      budgetCheckpoint: config.budgetCheckpointConfig, requireBudgetCheckpoint: true
    }),
    requestOnce: require(path.join(packageRoot, 'engine/deployment/health-checker.js')).requestOnce };
}

function captureInvocations(config, { readMetrics = null } = {}) {
  const metricsPath = path.join(config.workspace, '.asef', 'metrics.json');
  const tracePath = path.join(config.workspace, '.asef', 'llm-trace.jsonl');
  const metrics = readMetrics ? readMetrics() : fs.existsSync(metricsPath) ? readJson(metricsPath) : null;
  let trace = [];
  if (fs.existsSync(tracePath)) {
    if (fs.lstatSync(tracePath).size > 8 * 1024 * 1024) throw new Error('Invocation trace exceeds the evidence limit.');
    trace = fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  }
  const invocations = Object.entries(metrics?.invocations || {}).map(([id, entry]) => ({ id, ...entry }));
  const unresolved = Object.entries(metrics?.reservations || {}).map(([id, entry]) => ({ id, ...entry }));
  const issues = [];
  if (!invocations.some(item => item.status === 'SETTLED')) issues.push('No completed provider invocation evidence.');
  if (unresolved.length) issues.push('Unsettled or uncertain provider usage remains reserved.');
  if (trace.some(item => item.isMock || item.backendActual === 'mock')) issues.push('A mock response was observed.');
  for (const attempt of invocations) {
    if (attempt.status === 'NOT_DISPATCHED') continue;
    const joined = trace.filter(item => item.invocationId === attempt.id);
    const usage = attempt.usage;
    const outcome = attempt.outcome;
    if (attempt.status !== 'SETTLED' || joined.length !== 1 || !outcome || outcome.usageSource !== 'provider-reported' ||
        outcome.accountingSupported === false || !(outcome.requestId || outcome.completionId) ||
        attempt.invocation?.provider !== config.provider.provider || attempt.invocation?.model !== config.provider.model ||
        attempt.invocation?.pricingVersion !== config.provider.pricing.version ||
        canonical(attempt.invocation?.pricing || null) !== canonical(config.provider.pricing) ||
        attempt.invocation?.providerPolicyDigest !== sha256(canonical(config.provider)) ||
        outcome.model !== config.provider.model || !usage ||
        (config.provider.provider === 'ollama' &&
          (outcome.localModelDigest !== config.provider.local?.modelDigest || outcome.executionProvider !== 'ollama-local' ||
            joined[0]?.outcome?.localModelDigest !== outcome.localModelDigest ||
            joined[0]?.outcome?.executionProvider !== outcome.executionProvider)) ||
        ![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(n => Number.isSafeInteger(n) && n >= 0) ||
        usage.totalTokens < 1 || usage.totalTokens !== usage.promptTokens + usage.completionTokens ||
        joined[0]?.promptHash !== attempt.invocation?.promptHash ||
        joined[0]?.provider !== config.provider.provider || joined[0]?.model !== config.provider.model ||
        canonical(joined[0]?.usage || null) !== canonical(usage) ||
        !HASH.test(attempt.invocation?.context?.templateDigest || '') ||
        !HASH.test(attempt.invocation?.context?.personaDigest || '') ||
        !HASH.test(attempt.invocation?.context?.skillContextDigest || '') ||
        joined[0]?.outcome?.requestId !== outcome.requestId || joined[0]?.outcome?.completionId !== outcome.completionId ||
        !Number.isFinite(attempt.estimatedCostUsd) || attempt.estimatedCostUsd < 0 ||
        Math.abs(attempt.estimatedCostUsd - ((usage?.promptTokens || 0) * config.provider.pricing.inputUsdPerMillion +
          (usage?.completionTokens || 0) * config.provider.pricing.outputUsdPerMillion) / 1e6) > 1e-9 ||
        joined[0]?.costUsd !== attempt.estimatedCostUsd) {
      issues.push(`Invocation ${attempt.id} has incomplete or inconsistent provider evidence.`);
    }
  }
  if (trace.some(item => !item.invocationId || !invocations.some(attempt => attempt.id === item.invocationId) &&
      !unresolved.some(attempt => attempt.id === item.invocationId))) issues.push('An invocation trace has no matching durable reservation.');
  if (!Number.isFinite(metrics?.estimatedCostUsd) || metrics.estimatedCostUsd > config.budgets.costBudgetUsd ||
      !Number.isSafeInteger(metrics?.tokens?.totalTokens) || metrics.tokens.totalTokens > config.budgets.tokenBudget) {
    issues.push('Trial usage is missing or exceeds the admitted budget.');
  }
  const settled = invocations.filter(item => item.status === 'SETTLED');
  if (metrics?.tokens?.totalTokens !== settled.reduce((sum, item) => sum + (item.usage?.totalTokens || 0), 0) ||
      Math.abs((metrics?.estimatedCostUsd || 0) - settled.reduce((sum, item) => sum + (item.estimatedCostUsd || 0), 0)) > 1e-9) {
    issues.push('Aggregate usage does not match the complete settled invocation ledger.');
  }
  return { valid: issues.length === 0, issues, invocations, unresolved, trace,
    tokens: metrics?.tokens || null, estimatedCostUsd: metrics?.estimatedCostUsd ?? null,
    reworkCycles: metrics?.reworkCycles ?? null, tasksFailed: metrics?.tasksFailed ?? null,
    totalRetries: metrics?.totalRetries ?? null, humanInterventions: metrics?.humanInterventions ?? null,
    metricDigest: metrics ? sha256(canonical(metrics)) : null, traceDigest: sha256(canonical(trace)) };
}

async function captureEvidence(config, runtime, { collect = false, signal, deadline = Date.now() + 45000 } = {}) {
  const { controller, registry, events } = runtime;
  const guard = () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('Qualification wall-clock budget exhausted during evidence collection.');
    const currentContract = readJson(path.join(config.controllerDir, 'contract.json'), 128 * 1024);
    if (canonical(currentContract) !== canonical(controller.contract)) throw new Error('The operator contract changed during qualification.');
  };
  guard();
  const state = controller.readState();
  const transitionIncomplete = Boolean(state.promotion || state.rollback || state.stopping ||
    state.restoration || state.unavailable || state.runtimeRecoveries?.length);
  const candidate = state.active?.acceptance || state.pending;
  const generation = captureInvocations(config, { readMetrics: runtime.readMetrics });
  const issues = [...generation.issues];
  if (transitionIncomplete) issues.push('Release recovery is incomplete or no healthy approved destination is available.');
  const eventCheck = events.verifyIntegrity({ requireNonEmpty: true, requiredEventTypes: ['PIPELINE_CREATED'] });
  if (!eventCheck.valid) issues.push('Pipeline event integrity failed: ' + eventCheck.reason);
  const failureHistory = eventCheck.valid ? events.readVerified().filter(event => /FAIL|REWORK|PAUS|BUDGET|CANCEL/.test(event.type))
    .map(event => ({ eventId: event.event_id, type: event.type, timestamp: event.timestamp,
      stageIndex: event.stage_index, taskId: event.task_id, payload: event.payload })) : [];
  const tests = registry.getValidEvidence(config.workspace, 'TEST_EXECUTION');
  if (!tests.valid || tests.record?.details?.runnerIdentity !== config.runnerImage) issues.push('Fresh isolated test evidence is missing or has the wrong runner identity.');
  const security = registry.getValidEvidence(config.workspace, 'SECURITY_SCAN');
  if (!security.valid) issues.push('Fresh authenticated security scan evidence is missing.');
  const capability = assertProductionCapabilities({ contract: controller.contract });
  const matches = candidate && registry.verifyEnvelope(candidate, controller.evidenceKey) &&
    candidate.type === 'CANDIDATE_ACCEPTANCE' && candidate.profile === PROFILE && candidate.target === 'production' &&
    candidate.projectId === controller.contract.projectId && candidate.environment === controller.contract.environment &&
    candidate.configDigest === controller.configDigest && candidate.contractDigest === controller.contractDigest &&
    candidate.policyDigest === controller.policyDigest && candidate.sourceHash === registry.computeSourceTreeHash(config.workspace) &&
    candidate.capabilityDeclarationDigest === capability.declarationDigest &&
    candidate.productionProfileDigest === capability.profileDigest && candidate.capabilitySchemaDigest === capability.schemaDigest &&
    candidate.runnerIdentity === controller.contract.baseImage && /^sha256:[a-f0-9]{64}$/.test(candidate.artifactDigest || '') &&
    candidate.results?.length === controller.contract.cases.length &&
    candidate.results.every((result, i) => result.id === controller.contract.cases[i].id &&
      result.requirementId === controller.contract.cases[i].requirementId && result.status === controller.contract.cases[i].status && result.passed === true);
  if (!matches) issues.push('Exact-image independent acceptance evidence is missing, stale, or invalid.');
  if (matches) {
    const observedImage = await controller.docker(['image', 'inspect', '--format', '{{.Id}}', candidate.artifactDigest],
      Math.min(10000, deadline - Date.now()), signal);
    guard();
    if (observedImage !== candidate.artifactDigest) issues.push('The retained qualified Docker image is missing or has another identity.');
  }
  let active = null;
  if (collect && state.active && matches && !transitionIncomplete) {
    controller.validateRelease(state.active);
    const observed = state.active;
    const container = JSON.parse(await controller.docker(['container', 'inspect', '--format', '{{json .}}', observed.container],
      Math.min(10000, deadline - Date.now()), signal));
    guard();
    if (observed.artifactDigest !== candidate.artifactDigest || container.Image !== observed.artifactDigest ||
        container.Id !== observed.containerId || !container.State?.Running) issues.push('The active approved image differs from qualified acceptance.');
    else {
      // Repeat the complete approved case set, not only liveness, when claiming a running release.
      const results = [];
      for (const item of controller.contract.cases) {
        guard();
        const response = await runtime.requestOnce(observed.url + item.path, {
          method: item.method, body: item.body, timeoutMs: Math.min(1800, deadline - Date.now()), signal
        });
        guard();
        if (response.statusCode !== item.status || response.body !== item.expectedBody ||
            response.headers?.['x-asef-artifact'] !== observed.artifactDigest) throw new Error('Approved release observation failed case ' + item.id + '.');
        results.push({ id: item.id, requirementId: item.requirementId, status: response.statusCode, passed: true });
      }
      active = { artifactDigest: observed.artifactDigest, url: observed.url, approvalId: observed.approvalId,
        operatorApprovalDigest: sha256(canonical(observed.operatorApproval)), results,
        deploymentEvidenceHmac: observed.authorityHmac, observedAt: new Date().toISOString() };
    }
  }
  guard();
  return { valid: issues.length === 0, issues, generation, eventIntegrity: eventCheck, failureHistory,
    verification: { testEvidenceId: tests.record?.id || null, testSourceHash: tests.record?.sourceHash || null,
      runnerIdentity: tests.record?.details?.runnerIdentity || null, securityEvidenceId: security.record?.id || null },
    acceptance: matches ? candidate : null, active, transitionIncomplete };
}

async function qualifyLive(input, options = {}) {
  const started = Date.now();
  const config = validateConfiguration(input);
  const mode = options.mode || 'run';
  if (!['run', 'preflight', 'collect'].includes(mode)) throw new Error('Unknown qualification mode.');
  const fixture = Boolean(options.command || options.runtimeFactory || options.platform);
  if ((options.platform || process.platform) !== 'linux') throw new Error('Live qualification requires the supported Linux single-host profile.');
  const environment = options.environment || process.env;
  if (environment.NODE_OPTIONS || environment.NODE_PATH) throw new Error('Remove NODE_OPTIONS and NODE_PATH: injected loaders are not live-model qualification.');
  if (environment.ASEF_EVENT_HMAC_KEY || environment.ASEF_EVIDENCE_HMAC_KEY ||
      process.env.ASEF_EVENT_HMAC_KEY || process.env.ASEF_EVIDENCE_HMAC_KEY) {
    throw new Error('Remove global ASEF_EVENT_HMAC_KEY and ASEF_EVIDENCE_HMAC_KEY overrides: this qualification uses the trial-owned evidence configuration.');
  }
  const credential = PROVIDER_KEYS[config.provider.provider];
  if (mode !== 'collect' && credential && !environment[credential]) throw new Error('The pinned provider credential is not configured.');
  const archiveStat = fs.lstatSync(config.packageTarball);
  if (!archiveStat.isFile() || sha256(fs.readFileSync(config.packageTarball)) !== config.packageSha256) throw new Error('The npm archive does not match the approved SHA-256.');
  const contract = readJson(path.join(config.controllerDir, 'contract.json'), 128 * 1024);
  if (contract.profile !== PROFILE || resolvedLocation(contract.workspace) !== config.workspace ||
      contract.projectId !== path.basename(config.workspace) || !IMAGE.test(contract.baseImage || '')) {
    throw new Error('The operator contract does not match this fresh stateless Node HTTP trial.');
  }
  const capabilityAdmission = assertProductionCapabilities({ contract, problemStatement: config.problemStatement });
  const checkpoint = configuredCheckpoint(config.workspace, { budgetCheckpoint: config.budgetCheckpointConfig, requireBudgetCheckpoint: true });
  const checkpointHead = checkpoint.lookup();
  if (mode !== 'collect' && checkpointHead.generation !== -1) throw new Error('A new qualification needs a separately provisioned, unused checkpoint controller ID. Existing authority is never reset.');
  if (!fs.existsSync(config.workspace) || !fs.statSync(config.workspace).isDirectory()) throw new Error('Create the empty product workspace before qualification.');
  if (mode !== 'collect' && fs.readdirSync(config.workspace).length) throw new Error('Qualification requires a fresh empty workspace; collect an existing trial instead of retrying it.');
  const keyPath = path.join(config.controllerDir, 'evidence.key');
  const controllerStat = fs.statSync(config.controllerDir);
  if (!controllerStat.isDirectory() || process.platform !== 'win32' && (controllerStat.mode & 0o077) ||
      typeof process.getuid === 'function' && controllerStat.uid !== process.getuid()) throw new Error('The release controller directory must be private and owned by this operator.');
  const keyStat = fs.lstatSync(keyPath);
  if (!keyStat.isFile() || process.platform !== 'win32' && (keyStat.mode & 0o077) ||
      typeof process.getuid === 'function' && keyStat.uid !== process.getuid()) throw new Error('The controller evidence key must be a private regular file owned by this operator.');
  const key = fs.readFileSync(keyPath, 'utf8').trim();
  if (!/^[a-f0-9]{64,}$/i.test(key)) throw new Error('Invalid controller evidence key.');
  const checkpointConfigSha256 = sha256(fs.readFileSync(config.budgetCheckpointConfig));
  const configDigest = sha256(canonical({ config, checkpointConfigSha256, checkpointPolicy: checkpoint.policy }));
  const reportFile = path.join(config.outputDir, 'qualification.json');
  const command = options.command || runCommand;
  const deadline = started + config.budgets.wallClockMs;
  const signalController = new AbortController();
  const abort = () => signalController.abort(new Error('Qualification interrupted by operator.'));
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const childEnv = cleanEnvironment(config, environment, false);
  const sanitize = value => {
    let serialized = JSON.stringify(redactSensitive(value));
    for (const variable of Object.values(PROVIDER_KEYS).filter(Boolean)) {
      if (environment[variable]) serialized = serialized.split(environment[variable]).join('[REDACTED_PROVIDER_CREDENTIAL]');
    }
    return JSON.parse(serialized);
  };
  const authenticate = report => {
    const clean = sanitize(report);
    return { ...clean, authority: 'controller-local-hmac-sha256',
      authorityHmac: crypto.createHmac('sha256', key).update(canonical(clean)).digest('hex') };
  };
  const save = (file, report) => { atomicWriteFileSync(file, JSON.stringify(authenticate(report), null, 2) + '\n'); fs.chmodSync(file, 0o600); };
  const assertActive = () => {
    signalController.signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Qualification wall-clock budget exhausted.');
    return remaining;
  };
  const invoke = async (executable, args, limit = 30000, allowCredential = false, cwd = config.outputDir) => {
    const remaining = assertActive();
    const result = await command(executable, args, { cwd,
      env: allowCredential ? cleanEnvironment(config, environment, true) : childEnv,
      timeoutMs: Math.min(limit, remaining), signal: signalController.signal });
    assertActive();
    return result;
  };
  const checked = async (...args) => {
    const result = await invoke(...args);
    if (result.exitCode !== 0 || result.timedOut || result.truncated) throw new Error(result.error || result.stderr ||
      (result.timedOut ? 'Qualification subprocess timed out.' : 'Qualification subprocess failed.'));
    return result;
  };
  let report = { schemaVersion: 1, profile: PROFILE, trialId: crypto.randomUUID(), executionMode: fixture ? 'fixture' : config.provider.provider === 'ollama' ? 'live-local' : 'live-api',
    status: 'STARTED', liveModelQualified: false, releaseObserved: false, configDigest,
    packageSha256: config.packageSha256, sourceCommitAssertion: config.sourceCommit || null,
    qualificationProtocolVersion: 3, capabilityAdmission,
    checkpointPolicy: checkpoint.policy, checkpointConfigSha256, checkpointHeadBefore: checkpointHead,
    problemSha256: sha256(config.problemStatement), contractSha256: sha256(canonical(contract)),
    provider: config.provider, budgets: config.budgets, workspace: config.workspace, controllerDir: config.controllerDir,
    startedAt: new Date(started).toISOString(), observations: [],
    limitations: ['Local controller evidence is not a provider billing attestation.',
      'One trial does not establish general generation reliability.', 'Operator signing remains an independent step.',
      ...(config.provider.provider === 'ollama' ? ['Catalog digest observations do not attest weights served by a compromised or concurrently modified local daemon. The operator must isolate the daemon and disable cloud inference.'] : [])] };
  let packageRoot;
  let runtime;
  let targetReport = reportFile;
  let canPersist = false;
  let originalEvidence = null;
  try {
    if (mode !== 'collect' && config.provider.provider === 'ollama') {
      await assertInstalledOllamaModel(config.provider.model, config.provider.local,
        AbortSignal.any([signalController.signal, AbortSignal.timeout(Math.min(10000, assertActive()))]));
      assertActive();
    }
    if (mode === 'preflight') {
      // No npm install, workspace write, model call, or controller mutation in this branch.
      if (!fixture) {
        const { ProductionRelease } = require('../deployment/production-release');
        const preflightController = new ProductionRelease(config.workspace, config.controllerDir);
        const state = preflightController.readState();
        if (state.active || state.pending || state.previous || state.promotion || state.build || state.qualification ||
            state.rollback || state.stopping || state.restoration || state.unavailable || state.runtimeRecoveries?.length) {
          throw new Error('Qualification requires a fresh controller without existing releases.');
        }
      }
      for (const image of new Set([config.runnerImage, contract.baseImage])) {
        const result = await invoke('docker', ['image', 'inspect', '--format', '{{.Id}}', image], 10000, false, config.controllerDir);
        if (result.exitCode !== 0 || result.timedOut || result.truncated) throw new Error('Docker is unavailable or a pinned image is missing: ' + image);
      }
      const flock = await invoke('flock', ['--version'], 5000, false, config.controllerDir);
      if (flock.exitCode !== 0 || flock.timedOut || flock.truncated) throw new Error('The required flock executable is unavailable.');
      assertActive();
      return { schemaVersion: 1, status: 'PREFLIGHT_PASSED', liveModelQualified: false, configDigest,
        packageSha256: config.packageSha256, executionMode: fixture ? 'fixture' : config.provider.provider === 'ollama' ? 'live-local' : 'live-api',
        message: 'Local prerequisites passed. No model invocation or release has been qualified.' };
    }
    if (mode === 'collect') {
      const stored = readJson(reportFile);
      const { authority: _authority, authorityHmac, ...unsigned } = stored;
      const expected = crypto.createHmac('sha256', key).update(canonical(unsigned)).digest('hex');
      if (!HASH.test(authorityHmac || '') || !crypto.timingSafeEqual(Buffer.from(authorityHmac), Buffer.from(expected)) ||
          stored.configDigest !== configDigest || stored.executionMode !== report.executionMode) throw new Error('Original qualification report authentication or configuration does not match.');
      if (!['CANDIDATE_QUALIFIED_AWAITING_APPROVAL', 'FIXTURE_VALIDATED'].includes(stored.status) || !stored.evidence?.valid) {
        throw new Error('Only a completed qualified candidate can be collected; failed trials remain in the denominator.');
      }
      originalEvidence = stored.evidence;
      report = { ...unsigned, observations: [], collectedAt: new Date().toISOString(), parentReportSha256: sha256(fs.readFileSync(reportFile)),
        liveModelQualified: false, releaseObserved: false };
      targetReport = path.join(config.outputDir, 'collection-' + crypto.randomUUID() + '.json');
      canPersist = true;
    } else {
      if (fs.existsSync(config.outputDir) && fs.readdirSync(config.outputDir).length) throw new Error('Use a fresh qualification output directory. Existing trials are never overwritten.');
      fs.mkdirSync(config.outputDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(config.outputDir, 0o700);
      fs.writeFileSync(reportFile, JSON.stringify(authenticate(report), null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      canPersist = true;
      const archive = path.join(config.outputDir, 'framework.tgz');
      fs.copyFileSync(config.packageTarball, archive, fs.constants.COPYFILE_EXCL);
      if (sha256(fs.readFileSync(archive)) !== config.packageSha256) throw new Error('The approved archive changed while being copied.');
      const install = path.join(config.outputDir, 'install');
      const userconfig = path.join(config.outputDir, 'npm-user.conf');
      const globalconfig = path.join(config.outputDir, 'npm-global.conf');
      fs.writeFileSync(userconfig, '', { mode: 0o600, flag: 'wx' });
      fs.writeFileSync(globalconfig, '', { mode: 0o600, flag: 'wx' });
      const installResult = await checked('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev',
        '--package-lock=false', '--prefix', install, '--cache', path.join(config.outputDir, 'npm-cache'),
        '--userconfig', userconfig, '--globalconfig', globalconfig, archive], 120000);
      report.observations.push({ phase: 'package-install', ...installResult });
    }
    packageRoot = path.join(config.outputDir, 'install', 'node_modules', ...PACKAGE_NAME.split('/'));
    const metadata = readJson(path.join(packageRoot, 'package.json'), 128 * 1024);
    if (metadata.name !== PACKAGE_NAME || !metadata.version || metadata.bin?.asef !== './bin/asef.js') throw new Error('The archive did not install the expected ASEF CLI package.');
    if (metadata.asef?.qualificationProtocolVersion !== 3) throw new Error('The archive does not support qualification protocol v3, structured capability admission and independently checkpointed execution limits. No model call was sent.');
    if (config.provider.provider === 'ollama' && metadata.asef?.localInferenceProtocolVersion !== 1) {
      throw new Error('The archive does not support pinned local inference protocol v1. No model call was sent.');
    }
    const manifest = packageManifest(packageRoot);
    if (mode === 'collect' && manifest.digest !== report.installedPackage?.digest) throw new Error('Installed package files changed after the trial.');
    report.installedPackage = { name: metadata.name, version: metadata.version, digest: manifest.digest, files: manifest.files };
    runtime = (options.runtimeFactory || loadInstalledRuntime)(packageRoot, config);
    if (mode !== 'collect') {
      const initial = runtime.controller.readState();
      if (initial.active || initial.pending || initial.previous || initial.promotion || initial.build || initial.qualification ||
          initial.rollback || initial.stopping || initial.restoration || initial.unavailable || initial.runtimeRecoveries?.length) {
        throw new Error('Use a fresh controller for a qualification trial; an existing release must not be replaced.');
      }
      const cli = path.join(packageRoot, 'bin', 'asef.js');
      const generated = await invoke(process.execPath, [cli, 'create', '--dir', config.workspace, '--target', 'production',
        '--backend', 'direct-llm', '--problem', config.problemStatement, '--token-budget', String(config.budgets.tokenBudget),
        '--cost-budget-usd', String(config.budgets.costBudgetUsd), '--max-rework-cycles', String(config.budgets.maxReworkCycles),
        '--task-retries', String(config.budgets.taskRetries), '--wall-clock-ms', String(assertActive()),
        '--timeout-ms', String(config.budgets.requestTimeoutMs)], config.budgets.wallClockMs, true);
      report.observations.push({ phase: 'installed-create', ...generated });
      if (generated.exitCode !== 0 || generated.timedOut || generated.truncated) report.commandFailure = {
        exitCode: generated.exitCode, timedOut: generated.timedOut, signal: generated.signal, truncated: generated.truncated };
    }
    if (packageManifest(packageRoot).digest !== report.installedPackage.digest) throw new Error('Installed package changed during qualification.');
    report.evidence = await captureEvidence(config, runtime, { collect: mode === 'collect', signal: signalController.signal, deadline });
    if (originalEvidence && (originalEvidence.acceptance?.artifactDigest !== report.evidence.acceptance?.artifactDigest ||
        originalEvidence.acceptance?.sourceHash !== report.evidence.acceptance?.sourceHash ||
        originalEvidence.generation.traceDigest !== report.evidence.generation.traceDigest ||
        sha256(canonical(originalEvidence.generation.invocations)) !== sha256(canonical(report.evidence.generation.invocations)))) {
      throw new Error('Collection must observe the original qualified image and invocation history; additional generation is a different trial.');
    }
    if (report.commandFailure) report.evidence.issues.push('The installed create command did not complete successfully.');
    if (report.evidence.transitionIncomplete) report.evidence.issues.push('Controller transition is incomplete; use normal recover before further qualification.');
    const qualified = report.evidence.valid && !report.commandFailure && !report.evidence.transitionIncomplete;
    report.firstPassSucceeded = qualified && report.evidence.generation.reworkCycles === 0 &&
      report.evidence.generation.totalRetries === 0 && report.evidence.generation.tasksFailed === 0 &&
      report.evidence.failureHistory.length === 0 && report.evidence.generation.invocations.every(item => item.outcome?.status === 'COMPLETED');
    report.liveModelQualified = qualified && !fixture;
    report.releaseObserved = report.liveModelQualified && Boolean(report.evidence.active);
    report.status = qualified ? (fixture ? 'FIXTURE_VALIDATED' : report.releaseObserved ? 'APPROVED_RELEASE_OBSERVED' : 'CANDIDATE_QUALIFIED_AWAITING_APPROVAL') : 'UNQUALIFIED';
    if (qualified && !report.evidence.active) {
      const approvals = runtime.controller.approvals.listPending().filter(item => item.operation === 'DEPLOY_PRODUCTION');
      const approval = approvals.find(item => item.summary?.artifactDigest === report.evidence.acceptance?.artifactDigest) || approvals[0];
      if (!approval) throw new Error('Qualified candidate has no pending independent approval request.');
      const request = runtime.controller.approvalRequest(approval.id);
      if (request.artifactDigest !== report.evidence.acceptance.artifactDigest) throw new Error('Pending approval request targets another image.');
      const approvalFile = path.join(config.outputDir, 'approval-request.json');
      if (!fs.existsSync(approvalFile)) {
        fs.writeFileSync(approvalFile, JSON.stringify(request, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      } else if (sha256(canonical(readJson(approvalFile))) !== sha256(canonical(request))) {
        throw new Error('The saved approval request does not match the original trial.');
      }
      report.pendingApproval = { approvalId: approval.id, requestFile: approvalFile, artifactDigest: request.artifactDigest,
        requestSha256: sha256(canonical(request)) };
    }
    signalController.signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('Qualification wall-clock budget exhausted before evidence completion.');
    if (sha256(canonical(readJson(path.join(config.controllerDir, 'contract.json'), 128 * 1024))) !== report.contractSha256) {
      throw new Error('The operator contract changed before qualification evidence was committed.');
    }
  } catch (error) {
    report.status = 'FAILED';
    report.liveModelQualified = false;
    report.releaseObserved = false;
    report.error = error.message;
    try { report.generationAtFailure = captureInvocations(config, { readMetrics: runtime?.readMetrics }); } catch (captureError) { report.evidenceError = captureError.message; }
    if (!canPersist) throw error;
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
  if (mode === 'collect') {
    report.collectionCompletedAt = new Date().toISOString();
    report.collectionElapsedMs = Date.now() - started;
  } else {
    report.completedAt = new Date().toISOString();
    report.elapsedMs = Date.now() - started;
  }
  report.reportFile = targetReport;
  save(targetReport, report);
  return sanitize(report);
}

async function handleLiveQualification(args = [], options = {}) {
  if (args.includes('--help') || !args.length) { console.log(HELP); return { help: true }; }
  if (args.includes('--preflight') && args.includes('--collect')) throw new Error('Choose preflight or collection, not both.');
  const at = args.indexOf('--config');
  if (at < 0 || !args[at + 1] || !path.isAbsolute(args[at + 1])) throw new Error('Specify --config with an absolute JSON path.');
  if (args.some((arg, i) => !['--config', '--preflight', '--collect'].includes(arg) && i !== at + 1)) throw new Error('Unknown live qualification argument.');
  const mode = args.includes('--collect') ? 'collect' : args.includes('--preflight') ? 'preflight' : 'run';
  const result = await qualifyLive(readJson(args[at + 1], 128 * 1024), { ...options, mode });
  console.log(JSON.stringify({ status: result.status, liveModelQualified: result.liveModelQualified,
    releaseObserved: result.releaseObserved || false, reportFile: result.reportFile || null,
    pendingApproval: result.pendingApproval || null, message: result.message || null, error: result.error || null }, null, 2));
  if (['FAILED', 'UNQUALIFIED'].includes(result.status)) process.exitCode = 1;
  return result;
}

module.exports = { qualifyLive, handleLiveQualification, validateConfiguration, cleanEnvironment,
  captureInvocations, captureEvidence, packageManifest, runCommand, HELP };
