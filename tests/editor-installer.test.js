const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { installEditorProject, verifyEditorInstallation } = require('../engine/editor/installer');

const FRAMEWORK = path.resolve(__dirname, '..');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asef editor install ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'existing website');
  fs.mkdirSync(projectDir);
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"real-site","private":true}\n');
  return { root, projectDir };
}

test('editor installation preserves a website and existing instructions, then repeats without rewriting', t => {
  const { projectDir } = fixture(t);
  const original = { 'AGENTS.md': Buffer.from('# Project rules\r\nPreserve this convention.\r\n'),
    'CLAUDE.md': Buffer.from('Custom instructions without a final newline'), 'GEMINI.md': Buffer.from('# Gemini project rules\n'),
    '.github/copilot-instructions.md': Buffer.from('# Existing Copilot conventions\r\nKeep these exact bytes.\r\n') };
  for (const [filename, bytes] of Object.entries(original)) {
    fs.mkdirSync(path.dirname(path.join(projectDir, filename)), { recursive: true });
    fs.writeFileSync(path.join(projectDir, filename), bytes);
  }
  fs.writeFileSync(path.join(projectDir, '.github', 'unrelated.yml'), 'retained: true\n');
  fs.chmodSync(path.join(projectDir, 'CLAUDE.md'), 0o600);
  fs.chmodSync(path.join(projectDir, 'AGENTS.md'), 0o660);
  const appBytes = fs.readFileSync(path.join(projectDir, 'package.json'));
  const first = installEditorProject(projectDir);
  assert.equal(first.projectDir, projectDir);
  assert.equal(first.frameworkRoot, path.join(projectDir, '.asef', 'framework'));
  assert.equal(first.entrypoint, path.join(projectDir, 'AI_ENTRYPOINT.md'));
  assert.deepEqual(fs.readFileSync(path.join(projectDir, 'package.json')), appBytes);
  for (const [filename, bytes] of Object.entries(original)) {
    const installed = fs.readFileSync(path.join(projectDir, filename));
    assert.deepEqual(installed.subarray(0, bytes.length), bytes);
    assert.match(installed.toString(), /ASEF EDITOR BEGIN/);
  }
  assert.match(fs.readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf8'), /^@AI_ENTRYPOINT\.md$/m);
  assert.match(fs.readFileSync(path.join(projectDir, '.github', 'copilot-instructions.md'), 'utf8'), /\[AI_ENTRYPOINT\.md\]\(\.\.\/AI_ENTRYPOINT\.md\)/);
  assert.equal(fs.readFileSync(path.join(projectDir, '.github', 'unrelated.yml'), 'utf8'), 'retained: true\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(projectDir, 'CLAUDE.md')).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(projectDir, 'AGENTS.md')).mode & 0o777, 0o660);
  const pin = fs.readFileSync(first.manifestPath);
  const before = fs.statSync(first.manifestPath).mtimeMs;
  const second = installEditorProject(projectDir);
  assert.equal(second.frameworkDigest, first.frameworkDigest);
  assert.deepEqual(fs.readFileSync(first.manifestPath), pin);
  assert.equal(fs.statSync(first.manifestPath).mtimeMs, before);
  assert.equal(fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8').match(/ASEF EDITOR BEGIN/g).length, 1);
  assert.equal(fs.readFileSync(path.join(projectDir, '.github', 'copilot-instructions.md'), 'utf8').match(/ASEF EDITOR BEGIN/g).length, 1);
  fs.appendFileSync(path.join(projectDir, 'AGENTS.md'), '\nA newly added project rule.\n');
  fs.appendFileSync(path.join(projectDir, '.github', 'copilot-instructions.md'), '\nA new Copilot project rule.\n');
  assert.equal(verifyEditorInstallation(projectDir).frameworkDigest, first.frameworkDigest);
  installEditorProject(projectDir);
  assert.match(fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8'), /newly added project rule/);
  assert.match(fs.readFileSync(path.join(projectDir, '.github', 'copilot-instructions.md'), 'utf8'), /new Copilot project rule/);
});

test('Copilot bridge is installed in a fresh project and detects modified or missing managed instructions', t => {
  const { projectDir } = fixture(t);
  const installed = installEditorProject(projectDir);
  const filename = path.join(projectDir, '.github', 'copilot-instructions.md');
  assert.ok(installed.manifest.bridges['.github/copilot-instructions.md']);
  const original = fs.readFileSync(filename, 'utf8');
  assert.match(original, /\[AI_ENTRYPOINT\.md\]\(\.\.\/AI_ENTRYPOINT\.md\)/);
  fs.writeFileSync(filename, original.replace('../AI_ENTRYPOINT.md', '../unrelated.md'));
  assert.throws(() => verifyEditorInstallation(projectDir), /bridge.*modified|bridge.*missing/i);
  fs.writeFileSync(filename, original);
  verifyEditorInstallation(projectDir);
  fs.rmSync(filename);
  assert.throws(() => installEditorProject(projectDir), /ENOENT|bridge.*missing/i);
  assert.equal(fs.existsSync(filename), false);
});

test('Copilot nested parent links, hardlinked files, and non-directory parents are rejected before writes', t => {
  const { root, projectDir } = fixture(t);
  const outside = path.join(root, 'external-config');
  fs.mkdirSync(outside);
  const outsideFile = path.join(outside, 'copilot-instructions.md');
  fs.writeFileSync(outsideFile, 'Preserve external instructions.');
  const parent = path.join(projectDir, '.github');
  fs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => installEditorProject(projectDir), /symlink|unsafe/i);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'Preserve external instructions.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef')), false);
  fs.unlinkSync(parent);
  fs.writeFileSync(parent, 'Not a directory.');
  assert.throws(() => installEditorProject(projectDir), /directory|path type/i);
  assert.equal(fs.readFileSync(parent, 'utf8'), 'Not a directory.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef')), false);
  fs.unlinkSync(parent);
  fs.mkdirSync(parent);
  fs.linkSync(outsideFile, path.join(parent, 'copilot-instructions.md'));
  assert.throws(() => installEditorProject(projectDir), /hardlink|unsafe/i);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'Preserve external instructions.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef')), false);
});

test('the pinned snapshot is portable and its actual CLI works after its source is removed', t => {
  const { root, projectDir } = fixture(t);
  const sourceProject = path.join(root, 'source staging');
  const staged = installEditorProject(sourceProject);
  // Use a real installed snapshot as a second source; this also covers package
  // layouts rather than depending on a source checkout's Git metadata.
  const installed = installEditorProject(projectDir, { frameworkRoot: staged.frameworkRoot });
  fs.rmSync(sourceProject, { recursive: true, force: true });
  const verified = verifyEditorInstallation(projectDir);
  assert.equal(verified.frameworkDigest, installed.frameworkDigest);
  assert.match(fs.readFileSync(path.join(projectDir, '.github', 'copilot-instructions.md'), 'utf8'), /\.\.\/AI_ENTRYPOINT\.md/);
  for (const filename of ['bin/asef.js', 'cli/stack-evaluator.js', 'engine/registries/skill-registry.js',
    'lifecycle/00_PROBLEM_INGESTION.md', 'skills/frontend-design/SKILL.md']) {
    assert.ok(fs.statSync(path.join(verified.frameworkRoot, filename)).isFile(), filename);
  }
  assert.equal(fs.existsSync(path.join(verified.frameworkRoot, '.git')), false);
  assert.equal(fs.existsSync(path.join(verified.frameworkRoot, 'node_modules')), false);
  const cli = spawnSync(process.execPath, [path.join(verified.frameworkRoot, 'bin/asef.js'), 'version'], {
    cwd: projectDir, encoding: 'utf8', timeout: 30000, windowsHide: true
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /asef v/);
});

test('a source missing any editor runtime asset is refused before writing project files', t => {
  const { root } = fixture(t);
  const staged = installEditorProject(path.join(root, 'source staging'));
  for (const relative of ['engine/editor/cli.js', 'engine/editor/workflow.js', 'engine/editor/observations.js',
    'lifecycle/EDITOR_WORKFLOW.md']) {
    const filename = path.join(staged.frameworkRoot, relative);
    const bytes = fs.readFileSync(filename);
    fs.rmSync(filename);
    const projectDir = path.join(root, `target-${path.basename(relative)}`);
    fs.mkdirSync(projectDir);
    fs.writeFileSync(path.join(projectDir, 'site.html'), '<h1>Preserve this site</h1>');
    const before = fs.readdirSync(projectDir);
    try {
      assert.throws(() => installEditorProject(projectDir, { frameworkRoot: staged.frameworkRoot }), /Missing.*required|mandatory|runtime asset/i);
      assert.deepEqual(fs.readdirSync(projectDir), before);
      assert.equal(fs.readFileSync(path.join(projectDir, 'site.html'), 'utf8'), '<h1>Preserve this site</h1>');
    } finally { fs.writeFileSync(filename, bytes); }
  }
});

test('an unowned entrypoint or framework destination blocks installation before any new writes', t => {
  const { root, projectDir } = fixture(t);
  const entrypoint = path.join(projectDir, 'AI_ENTRYPOINT.md');
  fs.writeFileSync(entrypoint, '# Existing user entrypoint\n');
  const files = fs.readdirSync(projectDir).sort();
  assert.throws(() => installEditorProject(projectDir), /entrypoint|conflict|unowned/i);
  assert.deepEqual(fs.readdirSync(projectDir).sort(), files);
  assert.equal(fs.readFileSync(entrypoint, 'utf8'), '# Existing user entrypoint\n');
  const other = path.join(root, 'other website');
  fs.mkdirSync(path.join(other, '.asef', 'framework'), { recursive: true });
  fs.writeFileSync(path.join(other, '.asef', 'framework', 'unrelated.txt'), 'retained');
  assert.throws(() => installEditorProject(other), /framework|unowned|interrupted/i);
  assert.equal(fs.existsSync(path.join(other, 'AGENTS.md')), false);
  assert.equal(fs.readFileSync(path.join(other, '.asef', 'framework', 'unrelated.txt'), 'utf8'), 'retained');
});

test('installer refuses the framework itself as a target without changing it', () => {
  const entrypoint = fs.readFileSync(path.join(FRAMEWORK, 'AI_ENTRYPOINT.md'));
  assert.throws(() => installEditorProject(FRAMEWORK), /different|framework itself|same/i);
  assert.deepEqual(fs.readFileSync(path.join(FRAMEWORK, 'AI_ENTRYPOINT.md')), entrypoint);
});

test('symlinked managed paths and hardlinked instruction files are rejected without following them', t => {
  const { root, projectDir } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(projectDir, '.asef'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => installEditorProject(projectDir), /symlink|link|unsafe/i);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.existsSync(path.join(projectDir, 'AGENTS.md')), false);
  fs.unlinkSync(path.join(projectDir, '.asef'));
  const ownerFile = path.join(outside, 'instructions.md');
  fs.writeFileSync(ownerFile, 'Do not alter this file.');
  fs.linkSync(ownerFile, path.join(projectDir, 'AGENTS.md'));
  assert.throws(() => installEditorProject(projectDir), /hardlink|link|unsafe/i);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), 'Do not alter this file.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef')), false);
});

test('tampered pinned content is never silently overwritten', t => {
  const { projectDir } = fixture(t);
  const installed = installEditorProject(projectDir);
  const pinnedFile = path.join(installed.frameworkRoot, 'cli', 'stack-evaluator.js');
  fs.appendFileSync(pinnedFile, '\n// altered\n');
  const changed = fs.readFileSync(pinnedFile);
  assert.throws(() => verifyEditorInstallation(projectDir), /digest|integrity|modified/i);
  assert.throws(() => installEditorProject(projectDir), /digest|integrity|modified/i);
  assert.deepEqual(fs.readFileSync(pinnedFile), changed);
});

test('a changed managed bridge and added snapshot executable fail integrity validation', t => {
  const { projectDir } = fixture(t);
  const installed = installEditorProject(projectDir);
  const filename = path.join(projectDir, 'CLAUDE.md');
  const original = fs.readFileSync(filename, 'utf8');
  const changed = original.replace('@AI_ENTRYPOINT.md', '@unrelated.md');
  fs.writeFileSync(filename, changed);
  assert.throws(() => verifyEditorInstallation(projectDir), /bridge.*modified|bridge.*missing/i);
  assert.throws(() => installEditorProject(projectDir), /bridge.*modified|bridge.*missing/i);
  assert.equal(fs.readFileSync(filename, 'utf8'), changed);
  fs.writeFileSync(filename, original);
  fs.writeFileSync(path.join(installed.frameworkRoot, 'engine', 'unexpected.js'), 'process.exit(0)');
  assert.throws(() => verifyEditorInstallation(projectDir), /integrity mismatch/);
});

test('snapshot copying excludes source secrets, controller state, nested Git data and node_modules', t => {
  const { root, projectDir } = fixture(t);
  const source = installEditorProject(path.join(root, 'source stage')).frameworkRoot;
  const skills = path.join(source, 'skills', 'frontend-design');
  for (const filename of ['.env', '.env.production', 'credentials.json', 'operator.key']) fs.writeFileSync(path.join(skills, filename), 'fixture-sensitive-placeholder');
  for (const dir of ['.git', '.asef', 'node_modules']) {
    fs.mkdirSync(path.join(skills, dir));
    fs.writeFileSync(path.join(skills, dir, 'ignored.txt'), 'fixture-sensitive-placeholder');
  }
  const installed = installEditorProject(projectDir, { frameworkRoot: source });
  const copied = path.join(installed.frameworkRoot, 'skills', 'frontend-design');
  for (const filename of ['.env', '.env.production', 'credentials.json', 'operator.key', '.git', '.asef', 'node_modules']) {
    assert.equal(fs.existsSync(path.join(copied, filename)), false, filename);
  }
  assert.equal(verifyEditorInstallation(projectDir).frameworkDigest, installed.frameworkDigest);
});

test('interrupted publication retains explicit recovery evidence and cannot silently reset installation', t => {
  const { projectDir } = fixture(t);
  fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), 'Original rules.');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(projectDir, 'AGENTS.md')) throw new Error('Injected publication interruption');
    return rename(from, to);
  });
  assert.throws(() => installEditorProject(projectDir), /interrupted.*retained.*pending/s);
  mock.mock.restore();
  assert.equal(fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8'), 'Original rules.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef', 'editor', 'install.json')), false);
  assert.ok(fs.existsSync(path.join(projectDir, '.asef', 'editor-install.pending.json')));
  assert.throws(() => installEditorProject(projectDir), /Unowned|interrupted/i);
  assert.equal(fs.existsSync(path.join(projectDir, '.asef', 'editor', 'install.json')), false);
});

test('a concurrent instruction edit is preserved if it arrives after snapshot publication', t => {
  const { projectDir } = fixture(t);
  const rules = path.join(projectDir, 'AGENTS.md');
  fs.writeFileSync(rules, 'Original rules.');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (to === path.join(projectDir, '.asef', 'framework')) fs.writeFileSync(rules, 'New project rules from another editor.');
    return result;
  });
  assert.throws(() => installEditorProject(projectDir), /instructions changed/);
  assert.equal(fs.readFileSync(rules, 'utf8'), 'New project rules from another editor.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef', 'editor', 'install.json')), false);
});

test('a Copilot parent replaced after snapshot publication cannot redirect the managed write', t => {
  const { root, projectDir } = fixture(t);
  const parent = path.join(projectDir, '.github');
  const outside = path.join(root, 'unrelated-instructions');
  fs.mkdirSync(parent);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'copilot-instructions.md'), 'Keep external instructions.');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (to === path.join(projectDir, '.asef', 'framework')) {
      fs.rmdirSync(parent);
      fs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return result;
  });
  assert.throws(() => installEditorProject(projectDir), /interrupted.*symlink/s);
  assert.equal(fs.readFileSync(path.join(outside, 'copilot-instructions.md'), 'utf8'), 'Keep external instructions.');
  assert.equal(fs.existsSync(path.join(projectDir, '.asef', 'editor', 'install.json')), false);
  assert.ok(fs.existsSync(path.join(projectDir, '.asef', 'editor-install.pending.json')));
});

test('missing installation authority cannot recreate an existing editor workflow', t => {
  const { projectDir } = fixture(t);
  const installed = installEditorProject(projectDir);
  const workflow = path.join(projectDir, '.asef', 'editor', 'workflow.json');
  fs.writeFileSync(workflow, '{"originalRun":"retain"}');
  fs.unlinkSync(installed.manifestPath);
  assert.throws(() => installEditorProject(projectDir), /unowned|interrupted|missing|manifest/i);
  assert.equal(fs.readFileSync(workflow, 'utf8'), '{"originalRun":"retain"}');
  assert.equal(fs.existsSync(installed.manifestPath), false);
});

test('a rewritten manifest cannot redirect pinned-file validation outside the framework snapshot', t => {
  const { root, projectDir } = fixture(t);
  const installed = installEditorProject(projectDir);
  const outside = path.join(root, 'untouched.txt');
  fs.writeFileSync(outside, 'retain');
  const manifest = JSON.parse(fs.readFileSync(installed.manifestPath, 'utf8'));
  manifest.files['../../../../untouched.txt'] = 'a'.repeat(64);
  manifest.frameworkDigest = crypto.createHash('sha256')
    .update(JSON.stringify(Object.keys(manifest.files).sort().map(name => [name, manifest.files[name]]))).digest('hex');
  fs.writeFileSync(installed.manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyEditorInstallation(projectDir), /Invalid editor installation manifest/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'retain');
});

test('standalone controller authority blocks editor initialization without touching any existing bytes', t => {
  const { projectDir } = fixture(t);
  const control = path.join(projectDir, '.asef');
  fs.mkdirSync(control);
  for (const name of ['pipeline-state.json', 'events.jsonl', 'execution-budget.jsonl', 'execution-budget.key',
    'execution-budget-anchor.json', '.controller-evidence.key', 'active-deployment.json',
    'run-control.json', 'evidence-registry.json', 'metrics.json']) {
    const filename = path.join(control, name);
    fs.writeFileSync(filename, 'retained-controller-authority', { mode: 0o600 });
    assert.throws(() => installEditorProject(projectDir), /standalone controller.*separate development workspace/i, name);
    assert.deepEqual(fs.readdirSync(control), [name], name);
    assert.equal(fs.readFileSync(filename, 'utf8'), 'retained-controller-authority', name);
    assert.equal(fs.existsSync(path.join(projectDir, 'AGENTS.md')), false, name);
    fs.unlinkSync(filename);
  }
  fs.writeFileSync(path.join(control, 'unrelated-notes.txt'), 'Keep these development notes.');
  installEditorProject(projectDir);
  assert.equal(fs.readFileSync(path.join(control, 'unrelated-notes.txt'), 'utf8'), 'Keep these development notes.');
});

test('controller authority appearing after installation blocks later verification and repeat initialization', t => {
  const { projectDir } = fixture(t);
  const installed = installEditorProject(projectDir);
  const originalManifest = fs.readFileSync(installed.manifestPath);
  const filename = path.join(projectDir, '.asef', 'execution-budget.key');
  fs.writeFileSync(filename, 'retain-this-authority');
  assert.throws(() => verifyEditorInstallation(projectDir), /standalone controller.*separate development workspace/i);
  assert.throws(() => installEditorProject(projectDir), /standalone controller.*separate development workspace/i);
  assert.deepEqual(fs.readFileSync(installed.manifestPath), originalManifest);
  assert.equal(fs.readFileSync(filename, 'utf8'), 'retain-this-authority');
});

test('explicit clone restoration verifies managed instructions and leaves tracked files untouched', t => {
  const source = fixture(t).projectDir;
  fs.writeFileSync(path.join(source, 'AGENTS.md'), '# Existing project guidance\n');
  installEditorProject(source);
  const { projectDir } = fixture(t);
  const files = ['AI_ENTRYPOINT.md', 'AGENTS.md', 'GEMINI.md', 'CLAUDE.md',
    '.github/copilot-instructions.md', '.dockerignore', '.gitignore'];
  for (const name of files) {
    fs.mkdirSync(path.dirname(path.join(projectDir, name)), { recursive: true });
    fs.copyFileSync(path.join(source, name), path.join(projectDir, name));
  }
  fs.appendFileSync(path.join(projectDir, '.dockerignore'), '**/node_modules\n');
  const restore = () => installEditorProject(projectDir, { restoreInstructions: true });
  assert.throws(() => installEditorProject(projectDir), /unowned/i);
  for (const name of files) {
    const filename = path.join(projectDir, name);
    const original = fs.readFileSync(filename);
    fs.writeFileSync(filename, 'changed');
    assert.throws(restore, /restore|managed/i);
    assert.equal(fs.existsSync(path.join(projectDir, '.asef')), false);
    fs.writeFileSync(filename, original);
  }
  const snapshot = () => files.map(name => {
    const filename = path.join(projectDir, name);
    return [fs.statSync(filename).ino, fs.readFileSync(filename)];
  });
  const before = snapshot();
  const result = spawnSync(process.execPath, [path.join(FRAMEWORK, 'bin/asef.js'),
    'init', projectDir, '--editor', '--restore-instructions'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).productionQualified, false);
  assert.equal(verifyEditorInstallation(projectDir).frameworkDigest, restore().frameworkDigest);
  assert.deepEqual(snapshot(), before);
});
