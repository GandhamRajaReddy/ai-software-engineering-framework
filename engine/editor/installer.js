const { checkProjectSecrets } = require('./secret-policy');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FileLock } = require('../persistence/persistence-adapter');

const PACKAGE_NAME = '@gandhamrajareddy/ai-software-engineering-framework';
const FRAMEWORK_PATH = '.asef/framework';
const MANIFEST_PATH = '.asef/editor/install.json';
const SOURCE_ROOTS = ['package.json', 'package-lock.json', 'AI_ENTRYPOINT.md', 'SYSTEM_PROMPT.md',
  'agents', 'anti_hallucination', 'benchmarks', 'bin', 'cli', 'contracts', 'engine', 'lifecycle',
  'operations', 'resources', 'skills'];
const REQUIRED_FILES = ['package.json', 'AI_ENTRYPOINT.md', 'SYSTEM_PROMPT.md', 'bin/asef.js',
  'cli/index.js', 'cli/stages-config.js', 'engine/editor/installer.js', 'engine/registries/skill-registry.js',
  'engine/registries/editor-capabilities.js',
  'engine/editor/cli.js', 'engine/editor/workflow.js', 'engine/editor/observations.js',
  'engine/editor/reports.js', 'engine/editor/junit.js', 'engine/editor/context-packet.js',
  'engine/editor/architecture.js', 'engine/editor/reviewer-contract.js', 'engine/editor/secret-policy.js', 'engine/editor/postgres_journey.py',
  'lifecycle/EDITOR_WORKFLOW.md', 'lifecycle/00_PROBLEM_INGESTION.md', 'skills/frontend-design/SKILL.md'];
const OMIT_DIRS = new Set(['.git', '.asef', 'node_modules', '.venv', '__pycache__', '.cache', '.pytest_cache']);
const CONTROLLER_AUTHORITY = ['pipeline-state.json', 'events.jsonl', 'execution-budget.jsonl', 'execution-budget.key',
  'execution-budget-anchor.json', '.controller-evidence.key', 'active-deployment.json', 'run-control.json',
  'evidence-registry.json', 'metrics.json'];
const BEGIN = '<!-- ASEF EDITOR BEGIN v1 -->';
const END = '<!-- ASEF EDITOR END v1 -->';
const BRIDGE_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md'];
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digestFiles = files => sha256(JSON.stringify(Object.keys(files).sort().map(name => [name, files[name]])));

const ENTRYPOINT = `# ASEF project entry point

<!-- ASEF PROJECT ENTRYPOINT v1 -->

This file belongs to the website project you opened. The pinned framework is in
\`.asef/framework/\`; application code belongs in this project's normal source directories.

Read \`.asef/framework/AI_ENTRYPOINT.md\` and follow its editor-driven workflow.
From this project root, run:

\`\`\`sh
node .asef/framework/bin/asef.js editor context --dir .
\`\`\`

If no workflow has started, use the user's problem statement to start it as that
entry point describes. Read only the guidance and skills selected for the active
stage, perform the actual work with the editor's authorized tools, save the handoff,
and continue until the requested work is complete or an essential blocker remains.

Preserve existing project instructions and the editor's permission boundaries.
Do not edit the pinned framework or manufacture production-controller evidence.
Editor progress and observations in \`.asef/editor/\` are not independent production
qualification, operator approval, provider-budget authority, or proof of deployment.
`;

function bridge(filename) {
  const instruction = filename === 'CLAUDE.md'
    ? '@AI_ENTRYPOINT.md'
    : filename === 'GEMINI.md'
      ? '@[ASEF project entry point](AI_ENTRYPOINT.md)'
      : filename === '.github/copilot-instructions.md'
        ? 'Read [AI_ENTRYPOINT.md](../AI_ENTRYPOINT.md) at the project root for the ASEF editor workflow before starting requested website development.'
        : 'Read `AI_ENTRYPOINT.md` for the ASEF editor workflow before starting requested website development.';
  return `${BEGIN}\n## ASEF website workflow\n\n${instruction}\n\nUse the project root for application files and the pinned framework for guidance.\nPreserve the project instructions above and all native tool/approval restrictions.\nEditor records do not grant production release authority.\n${END}\n`;
}

function safeRelative(relative) {
  return typeof relative === 'string' && relative.length > 0 && !relative.includes('\\') &&
    !/[\x00-\x1f<>:"|?*]/.test(relative) && !path.posix.isAbsolute(relative) &&
    relative.split('/').every(part => part && part !== '.' && part !== '..');
}

function assertSafePath(filename, { missing = true, directory = null } = {}) {
  const absolute = path.resolve(filename);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (missing && error.code === 'ENOENT') return null;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`Unsafe symlink in editor installation path: ${current}`);
    if (i < parts.length - 1 && !stat.isDirectory()) throw new Error(`Expected directory in editor installation path: ${current}`);
    if (i === parts.length - 1) {
      if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Unsupported editor installation file type: ${current}`);
      if (stat.isFile() && stat.nlink !== 1) throw new Error(`Unsafe hardlinked editor installation file: ${current}`);
      if (directory === true && !stat.isDirectory() || directory === false && !stat.isFile()) {
        throw new Error(`Unexpected editor installation path type: ${current}`);
      }
      return stat;
    }
  }
  return fs.lstatSync(absolute);
}

function sensitiveName(name) {
  return name === '.env' || name.startsWith('.env.') && !['.env.example', '.env.sample', '.env.template'].includes(name) ||
    name.endsWith('.env') || ['.npmrc', '.netrc', 'auth.json', 'credentials.json', 'secrets.json'].includes(name.toLowerCase()) ||
    /\.(pem|key|p12|pfx)$/i.test(name) || /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(name);
}

function collectSource(frameworkRoot) {
  assertSafePath(frameworkRoot, { missing: false, directory: true });
  const files = {};
  const contents = new Map();
  let totalBytes = 0;
  const walk = relative => {
    const name = path.posix.basename(relative);
    if (OMIT_DIRS.has(name) || sensitiveName(name)) return;
    if (!safeRelative(relative)) throw new Error(`Nonportable framework path: ${relative}`);
    const filename = path.join(frameworkRoot, ...relative.split('/'));
    const stat = assertSafePath(filename, { missing: false });
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(filename).sort()) walk(`${relative}/${entry}`);
      return;
    }
    if (stat.size > 16 * 1024 * 1024 || (totalBytes += stat.size) > 64 * 1024 * 1024 || contents.size >= 10000) {
      throw new Error('Framework snapshot exceeds the editor installation size limit.');
    }
    const bytes = fs.readFileSync(filename);
    files[relative] = sha256(bytes);
    contents.set(relative, { bytes, mode: stat.mode & 0o100 ? 0o755 : 0o644 });
  };
  for (const root of SOURCE_ROOTS) if (fs.existsSync(path.join(frameworkRoot, root))) walk(root);
  for (const required of REQUIRED_FILES) if (!files[required]) throw new Error(`Missing required framework asset: ${required}`);
  const pkg = JSON.parse(contents.get('package.json').bytes.toString('utf8'));
  if (pkg.name !== PACKAGE_NAME || typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error('The supplied framework root is not an ASEF package.');
  }
  return { files, contents, frameworkVersion: pkg.version, frameworkDigest: digestFiles(files) };
}

function result(projectDir, manifest) {
  return { projectDir, frameworkRoot: path.join(projectDir, FRAMEWORK_PATH),
    entrypoint: path.join(projectDir, 'AI_ENTRYPOINT.md'), manifestPath: path.join(projectDir, MANIFEST_PATH),
    frameworkDigest: manifest.frameworkDigest, frameworkVersion: manifest.frameworkVersion, manifest };
}

function assertNoControllerAuthority(projectDir) {
  const directory = path.join(path.resolve(projectDir), '.asef');
  assertSafePath(directory, { directory: true });
  for (const name of CONTROLLER_AUTHORITY) {
    try { fs.lstatSync(path.join(directory, name)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    throw new Error(`This project contains standalone controller authority (${name}); use a separate development workspace for editor execution. Existing authority was preserved.`);
  }
}

function verifyEditorInstallation(targetDir) {
  const projectDir = path.resolve(targetDir);
  assertSafePath(projectDir, { missing: false, directory: true });
  assertNoControllerAuthority(projectDir);
  checkProjectSecrets(projectDir, { installed: true });
  const manifestPath = path.join(projectDir, MANIFEST_PATH);
  const stat = assertSafePath(manifestPath, { missing: false, directory: false });
  if (stat.size > 2 * 1024 * 1024) throw new Error('Editor installation manifest is too large.');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.frameworkPath !== FRAMEWORK_PATH ||
      !manifest.files || Array.isArray(manifest.files) || typeof manifest.files !== 'object' ||
      Object.keys(manifest.files).length === 0 || Object.keys(manifest.files).length > 10000 ||
      Object.entries(manifest.files).some(([name, hash]) => !safeRelative(name) || !/^[a-f0-9]{64}$/.test(hash)) ||
      manifest.frameworkDigest !== digestFiles(manifest.files)) {
    throw new Error('Invalid editor installation manifest or framework digest.');
  }
  const frameworkRoot = path.join(projectDir, FRAMEWORK_PATH);
  assertSafePath(frameworkRoot, { missing: false, directory: true });
  const expectedDirs = new Set();
  for (const name of Object.keys(manifest.files)) {
    const parts = name.split('/');
    for (let n = 1; n < parts.length; n++) expectedDirs.add(parts.slice(0, n).join('/'));
  }
  const actual = new Set();
  const walk = (directory, relative = '') => {
    for (const name of fs.readdirSync(directory)) {
      const rel = relative ? `${relative}/${name}` : name;
      const filename = path.join(directory, name);
      const info = assertSafePath(filename, { missing: false });
      if (info.isDirectory()) {
        if (!expectedDirs.has(rel)) throw new Error(`Untracked directory modifies the pinned framework: ${rel}`);
        walk(filename, rel);
      } else {
        if (!Object.hasOwn(manifest.files, rel) || sha256(fs.readFileSync(filename)) !== manifest.files[rel]) {
          throw new Error(`Pinned framework integrity mismatch: ${rel}`);
        }
        actual.add(rel);
      }
    }
  };
  walk(frameworkRoot);
  if (actual.size !== Object.keys(manifest.files).length || REQUIRED_FILES.some(name => !actual.has(name))) {
    throw new Error('Pinned framework integrity failure: a required snapshot file is missing.');
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(frameworkRoot, 'package.json'), 'utf8'));
  if (pkg.name !== PACKAGE_NAME || pkg.version !== manifest.frameworkVersion) throw new Error('Pinned framework package identity mismatch.');
  const entrypoint = path.join(projectDir, 'AI_ENTRYPOINT.md');
  assertSafePath(entrypoint, { missing: false, directory: false });
  if (manifest.entrypointDigest !== sha256(ENTRYPOINT) || sha256(fs.readFileSync(entrypoint)) !== manifest.entrypointDigest) {
    throw new Error('The managed project entrypoint was modified; review it instead of overwriting it.');
  }
  for (const filename of BRIDGE_FILES) {
    const full = path.join(projectDir, filename);
    assertSafePath(full, { missing: false, directory: false });
    const body = fs.readFileSync(full, 'utf8');
    const expected = bridge(filename);
    if (body.split(BEGIN).length !== 2 || body.split(END).length !== 2 || !body.includes(expected) ||
        manifest.bridges?.[filename] !== sha256(expected)) {
      throw new Error(`The managed ASEF bridge in ${filename} was modified or is missing.`);
    }
  }
  return result(projectDir, manifest);
}

function ignoreBlock(filename) {
  const rules = filename === '.gitignore'
    ? '.env\n.env.*\n!.env.example\n!.env.sample\n.asef/'
    : '.env\n.env.*\n**/.env\n**/.env.*\n.asef/\n.git/';
  return Buffer.from('\n# ASEF local configuration and evidence\n' + rules + '\n');
}

function verifyCloneFile(filename, bytes) {
  let valid = false;
  if (filename === 'AI_ENTRYPOINT.md') valid = bytes?.equals(Buffer.from(ENTRYPOINT));
  else if (BRIDGE_FILES.includes(filename)) {
    const body = bytes?.toString('utf8') || '';
    valid = body.split(BEGIN).length === 2 && body.split(END).length === 2 && body.includes(bridge(filename));
  } else valid = bytes?.includes(ignoreBlock(filename));
  if (!valid) throw new Error(`Cannot restore managed instructions from ${filename}. Review the tracked files and framework version.`);
}

function preflightTarget(projectDir, restoreInstructions) {
  assertSafePath(projectDir, { directory: true });
  for (const relative of ['.asef', '.asef/editor']) assertSafePath(path.join(projectDir, relative), { directory: true });
  for (const relative of [FRAMEWORK_PATH, 'AI_ENTRYPOINT.md', MANIFEST_PATH]) {
    if (restoreInstructions && relative === 'AI_ENTRYPOINT.md') continue;
    if (assertSafePath(path.join(projectDir, relative))) {
      throw new Error(`Unowned or interrupted editor installation conflicts at ${path.join(projectDir, relative)}. Preserve it and review recovery; no files were overwritten.`);
    }
  }
  const editorDir = path.join(projectDir, '.asef', 'editor');
  if (fs.existsSync(editorDir) && fs.readdirSync(editorDir).length) {
    throw new Error(`Missing installation manifest for existing editor state at ${editorDir}; refusing to recreate it.`);
  }
  const controlDir = path.join(projectDir, '.asef');
  if (fs.existsSync(controlDir)) {
    const residue = fs.readdirSync(controlDir).find(name => name.startsWith('.editor-install-') || name === 'editor-install.pending.json');
    if (residue) throw new Error(`Interrupted editor installation retained at ${path.join(controlDir, residue)}; inspect it before retrying.`);
  }
  const prior = new Map();
  const files = [...BRIDGE_FILES, '.gitignore', '.dockerignore'];
  if (restoreInstructions) files.push('AI_ENTRYPOINT.md');
  for (const filename of files) {
    const full = path.join(projectDir, filename);
    const stat = assertSafePath(full, { directory: false });
    if (stat?.size > 1024 * 1024) throw new Error(`Project instruction file is too large: ${full}`);
    const bytes = stat ? fs.readFileSync(full) : null;
    if (restoreInstructions) verifyCloneFile(filename, bytes);
    else if (bytes && (bytes.includes(Buffer.from(BEGIN)) || bytes.includes(Buffer.from(END)))) {
      throw new Error(`Unowned ASEF bridge in ${full}; preserve the file and review the missing installation manifest.`);
    }
    prior.set(filename, { bytes, mode: stat ? stat.mode & 0o777 : 0o644 });
  }
  return prior;
}

function installEditorProject(targetDir, { restoreInstructions = false, frameworkRoot = path.resolve(__dirname, '../..') } = {}) {
  const projectDir = path.resolve(targetDir);
  frameworkRoot = path.resolve(frameworkRoot);
  const fromSource = path.relative(frameworkRoot, projectDir);
  if (!fromSource || fromSource !== '..' && !fromSource.startsWith('..' + path.sep) && !path.isAbsolute(fromSource)) {
    throw new Error('The website project must be separate from the framework itself; choose a different project directory.');
  }
  assertSafePath(projectDir, { directory: true });
  assertNoControllerAuthority(projectDir);
  checkProjectSecrets(projectDir);
  assertSafePath(path.join(projectDir, MANIFEST_PATH), { directory: false });
  if (fs.existsSync(path.join(projectDir, MANIFEST_PATH))) {
    const installed = verifyEditorInstallation(projectDir);
    const source = collectSource(frameworkRoot);
    if (source.frameworkDigest !== installed.frameworkDigest) {
      throw new Error('The project pins a different framework digest. An explicit reviewed upgrade is required; existing files were preserved.');
    }
    return installed;
  }
  preflightTarget(projectDir, restoreInstructions);
  const source = collectSource(frameworkRoot);
  fs.mkdirSync(path.join(projectDir, '.asef'), { recursive: true, mode: 0o700 });
  const lockPath = path.join(projectDir, '.asef', 'editor-install.lock');
  assertSafePath(lockPath, { directory: false });
  return new FileLock(lockPath).withLock(() => {
    assertNoControllerAuthority(projectDir);
    if (fs.existsSync(path.join(projectDir, MANIFEST_PATH))) {
      const installed = verifyEditorInstallation(projectDir);
      if (installed.frameworkDigest !== source.frameworkDigest) throw new Error('A concurrent installation pinned a different framework digest; review it before proceeding.');
      return installed;
    }
    const prior = preflightTarget(projectDir, restoreInstructions);
    const id = crypto.randomUUID();
    const staging = path.join(projectDir, '.asef', `.editor-install-${id}`);
    const pending = path.join(projectDir, '.asef', 'editor-install.pending.json');
    let published = false;
    try {
      fs.mkdirSync(staging, { mode: 0o700 });
      fs.writeFileSync(pending, JSON.stringify({ schemaVersion: 1, installId: id,
        frameworkDigest: source.frameworkDigest, staging, pid: process.pid }), { flag: 'wx', mode: 0o600 });
      const snapshot = path.join(staging, 'framework');
      fs.mkdirSync(snapshot);
      for (const [relative, { bytes, mode }] of source.contents) {
        const destination = path.join(snapshot, ...relative.split('/'));
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, bytes, { flag: 'wx', mode });
      }
      const stagedBridges = restoreInstructions ? new Map() : new Map([['AI_ENTRYPOINT.md', { bytes: Buffer.from(ENTRYPOINT), mode: 0o644 }]]);
      for (const [filename, { bytes, mode }] of prior) {
        if (restoreInstructions) continue;
        if (filename === '.gitignore' || filename === '.dockerignore') {
          stagedBridges.set(filename, { bytes: Buffer.concat([bytes || Buffer.alloc(0),
            ignoreBlock(filename)]), mode });
          continue;
        }
        stagedBridges.set(filename, { bytes: Buffer.concat([bytes || Buffer.alloc(0), Buffer.from(`${bytes?.length ? '\n\n' : ''}${bridge(filename)}`)]), mode });
      }
      for (const [filename, { bytes, mode }] of stagedBridges) {
        const destination = path.join(staging, filename);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, bytes, { flag: 'wx', mode });
        fs.chmodSync(destination, mode);
      }
      const manifest = { schemaVersion: 1, frameworkPath: FRAMEWORK_PATH, frameworkVersion: source.frameworkVersion,
        frameworkDigest: source.frameworkDigest, files: source.files, entrypointDigest: sha256(ENTRYPOINT),
        bridges: Object.fromEntries(BRIDGE_FILES.map(filename => [filename, sha256(bridge(filename))])) };
      fs.writeFileSync(path.join(staging, 'install.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      const checkBridgeDestination = filename => {
        const full = path.join(projectDir, filename);
        const stat = assertSafePath(full, { directory: false });
        const expected = prior.get(filename)?.bytes || null;
        if (stat ? !expected || !fs.readFileSync(full).equals(expected) : expected !== null) {
          throw new Error(`Project instructions changed during installation: ${full}`);
        }
      };
      // Preflight every destination again before publishing any managed asset.
      assertNoControllerAuthority(projectDir);
      const checkedFiles = restoreInstructions ? prior : stagedBridges;
      for (const filename of checkedFiles.keys()) checkBridgeDestination(filename);
      const destination = path.join(projectDir, FRAMEWORK_PATH);
      if (assertSafePath(destination)) throw new Error(`Framework destination appeared during installation: ${destination}`);
      fs.renameSync(snapshot, destination);
      published = true;
      for (const filename of stagedBridges.keys()) {
        checkBridgeDestination(filename);
        // Nested editor instructions use the same no-link boundary as root bridges.
        // Recheck both the parent and destination around directory creation.
        const parent = path.dirname(path.join(projectDir, filename));
        assertSafePath(parent, { directory: true });
        fs.mkdirSync(parent, { recursive: true });
        assertSafePath(parent, { missing: false, directory: true });
        checkBridgeDestination(filename);
        fs.renameSync(path.join(staging, filename), path.join(projectDir, filename));
      }
      const editorDir = path.join(projectDir, '.asef', 'editor');
      assertSafePath(editorDir, { directory: true });
      if (fs.existsSync(editorDir) && fs.readdirSync(editorDir).length) throw new Error('Editor state appeared before installation completed; refusing to replace it.');
      fs.mkdirSync(editorDir, { recursive: true, mode: 0o700 });
      if (restoreInstructions) for (const filename of prior.keys()) checkBridgeDestination(filename);
      // The manifest is the final publication marker, after the complete snapshot and bridges.
      fs.renameSync(path.join(staging, 'install.json'), path.join(projectDir, MANIFEST_PATH));
      fs.rmSync(pending);
      fs.rmSync(staging, { recursive: true });
      return verifyEditorInstallation(projectDir);
    } catch (error) {
      if (!published) {
        fs.rmSync(staging, { recursive: true, force: true });
        fs.rmSync(pending, { force: true });
      }
      if (published) throw new Error(`Editor installation interrupted; retained ${pending} for explicit inspection. ${error.message}`, { cause: error });
      throw error;
    }
  });
}

module.exports = { installEditorProject, verifyEditorInstallation, assertNoControllerAuthority };
