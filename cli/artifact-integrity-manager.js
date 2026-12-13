/**
 * Artifact Integrity Manager (Security & Provenance Core)
 * Enforces project root containment, prevents path traversal, blocks writes to protected
 * files (.git, .env, node_modules), validates file extensions, computes SHA-256 hashes,
 * and maintains immutable write provenance.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALLOWED_EXTENSIONLESS_FILES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'procfile',
  'readme',
  '.gitignore',
  '.dockerignore',
  '.gitattributes',
  '.npmrc'
]);

const PROTECTED_PATHS = [
  /(?:^|\/)(?:\.git|node_modules|\.asef)(?:\/|$)/i,
  /(?:^|\/)\.env(\.(?!example(?:\/|$)).*|\/|$)/i,
  /^bin\/asef\.js$/i
];

const DISALLOWED_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.vbs',
  '.ps1',
  '.dll',
  '.so',
  '.dylib'
]);

/**
 * Computes SHA-256 digest of a string or buffer
 */
function computeSha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Validates that a target relative path is safely contained within project root
 */
function validatePathContainment(relPath, projectDir) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Relative path must be a non-empty string');
  }

  const segments = relPath.replace(/\\/g, '/').split('/');
  if (segments.some(segment => segment === '..')) {
    throw new Error(`Path Traversal Blocked: "${relPath}" contains a parent path segment`);
  }
  if (!segments[0] || segments.some(segment => /[:\x00-\x1f]|[. ]$/.test(segment) && segment !== '.')) {
    throw new Error(`Invalid relative artifact path "${relPath}"`);
  }
  const normalizedRel = segments.filter(segment => segment && segment !== '.').join('/');
  if (!normalizedRel) throw new Error('Target must name a file within the project');
  const resolvedProject = fs.realpathSync(projectDir);
  const resolvedTarget = path.join(resolvedProject, ...normalizedRel.split('/'));

  if (PROTECTED_PATHS.some(pattern => pattern.test(normalizedRel))) {
    throw new Error(`Protected Path Violation: Writing to protected system path "${normalizedRel}" is forbidden`);
  }

  const ext = path.extname(normalizedRel).toLowerCase();
  if (DISALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Dangerous File Extension Blocked: Extension "${ext}" is forbidden by security policy`);
  }

  let current = resolvedProject;
  const components = normalizedRel.split('/');
  for (const [index, component] of components.entries()) {
    current = path.join(current, component);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!entry) break;
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink Traversal Blocked: "${current}" is a symbolic link`);
    }
    const isFile = index === components.length - 1;
    if (isFile ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) {
      throw new Error(`Invalid artifact path component "${current}"`);
    }
  }

  return {
    relativePath: normalizedRel,
    absolutePath: resolvedTarget
  };
}

/**
 * Safely writes a file to disk ensuring root containment and recording integrity metadata
 */
function writeArtifactSafely(relPath, content, projectDir = process.cwd(), metadata = {}) {
  const commit = assertOwnership => writeArtifactUnderLease(relPath, content, projectDir, {
    ...metadata,
    leaseGuard: () => { assertOwnership?.(); metadata.leaseGuard?.(); }
  });
  return typeof metadata.commitWithLease === 'function' ? metadata.commitWithLease(commit) : commit();
}

function writeArtifactUnderLease(relPath, content, projectDir, metadata) {
  if (typeof metadata.leaseGuard === 'function') {
    metadata.leaseGuard();
  }
  const { relativePath, absolutePath } = validatePathContainment(relPath, projectDir);

  if (metadata.allowedPaths && !metadata.allowedPaths.has(relativePath)) {
    throw new Error(`Write blocked: "${relativePath}" is outside the task file set.`);
  }
  if (metadata.forbiddenPaths?.has(relativePath)) {
    throw new Error(`Cross-task write blocked: "${relativePath}" is owned by another task.`);
  }

  // Optimistic concurrency guard: if expectedBaseHashes is provided, verify disk state didn't diverge
  const assertBaseline = () => {
    if (metadata.expectedBaseHashes && Object.prototype.hasOwnProperty.call(metadata.expectedBaseHashes, relativePath)) {
      const expectedHash = metadata.expectedBaseHashes[relativePath];
      const currentExists = fs.existsSync(absolutePath) && fs.statSync(absolutePath).isFile();
      const currentHash = currentExists ? computeSha256(fs.readFileSync(absolutePath)) : null;
      if (currentHash !== expectedHash) {
        throw new Error(
          `Artifact Conflict Detected on "${relativePath}": file mutated externally ` +
          `(expected ${expectedHash ? expectedHash.slice(0, 8) : 'null'}, found ${currentHash ? currentHash.slice(0, 8) : 'null'}).`
        );
      }
    }
  };
  assertBaseline();

  const fileBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const sha256 = computeSha256(fileBuffer);
  const bytes = fileBuffer.length;

  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  const temporary = path.join(path.dirname(absolutePath), `.${path.basename(absolutePath)}.asef-${crypto.randomUUID()}.tmp`);
  const mode = fs.existsSync(absolutePath) ? fs.statSync(absolutePath).mode & 0o777 : 0o644;
  try {
    const fd = fs.openSync(temporary, 'wx', mode);
    try {
      fs.writeFileSync(fd, fileBuffer);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The task ownership lock encloses the baseline and publication. Recheck
    // expiry/cancellation after disk I/O before replacing the visible artifact.
    metadata.leaseGuard?.();
    validatePathContainment(relativePath, projectDir);
    assertBaseline();
    fs.renameSync(temporary, absolutePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }

  return {
    relativePath,
    absolutePath,
    sha256,
    bytes,
    timestamp: new Date().toISOString(),
    stageIndex: metadata.stageIndex !== undefined ? metadata.stageIndex : null,
    author: metadata.author || 'asef-agent'
  };
}

/**
 * Parses model output text, validates path containment for each file block,
 * and writes all valid artifacts to disk while returning provenance records.
 */
function collectArtifactsSafely(content, defaultTargetArtifact, projectDir = process.cwd(), metadata = {}) {
  const collected = [];
  const fileBlockRegex = /```(?:filepath:\s*)?([a-zA-Z0-9_\-\.\/\\:]+)\r?\n([\s\S]*?)```/g;
  const languageTags = new Set([
    'bash', 'sh', 'javascript', 'js', 'typescript', 'ts', 'jsx', 'tsx',
    'json', 'python', 'py', 'markdown', 'md', 'sql', 'html', 'css',
    'dockerfile', 'yaml', 'yml', 'go', 'java', 'text', 'txt'
  ]);
  const headerPathRegex = /^(?:\/\/|#|--|\/\*|<!--)\s*(?:filepath|file|path)\s*:\s*([a-zA-Z0-9_\-\.\/\\]+)\s*(?:\*\/|-->)?\r?\n([\s\S]*)$/i;
  let match;

  while ((match = fileBlockRegex.exec(content)) !== null) {
    let relPath = match[1].trim().replace(/\\/g, '/');
    // Strip language prefixes like "typescript:" or "python:"
    relPath = relPath.replace(/^(bash|sh|javascript|js|typescript|ts|json|python|py|markdown|md|sql|html|css|dockerfile|yaml|yml|go|java):/i, '');
    let fileContent = match[2];

    // Also support ```javascript\n// filepath: src/foo.js or ```python\n# filepath: app/main.py
    let extractedViaInnerComment = false;
    if (languageTags.has(relPath.toLowerCase())) {
      const innerMatch = fileContent.match(headerPathRegex);
      if (innerMatch) {
        relPath = innerMatch[1].trim().replace(/\\/g, '/');
        fileContent = innerMatch[2];
        extractedViaInnerComment = true;
      }
    }

    const baseName = path.basename(relPath).toLowerCase();
    const isFilePath = relPath && !relPath.startsWith('http') &&
      (!languageTags.has(relPath.toLowerCase()) || extractedViaInnerComment || ALLOWED_EXTENSIONLESS_FILES.has(baseName)) &&
      (relPath.includes('.') || ALLOWED_EXTENSIONLESS_FILES.has(baseName));
    if (isFilePath) {
      try {
        const { relativePath } = validatePathContainment(relPath, projectDir);
        const record = writeArtifactSafely(relativePath, fileContent, projectDir, metadata);
        collected.push(record);
      } catch (err) {
        if (err.code === 'ASEF_TASK_LEASE_LOST' || /Stale Worker Rejected|Fencing Violation/.test(err.message)) throw err;
        console.warn(`[Artifact Integrity Warning] Skipped unsafe artifact "${relPath}": ${err.message}`);
      }
    }
  }

  // If no file blocks were detected, write content to default target artifact if valid
  if (collected.length === 0 && defaultTargetArtifact) {
    try {
      const record = writeArtifactSafely(defaultTargetArtifact, content, projectDir, metadata);
      collected.push(record);
    } catch (err) {
      if (err.code === 'ASEF_TASK_LEASE_LOST' || /Stale Worker Rejected|Fencing Violation/.test(err.message)) throw err;
      console.warn(`[Artifact Integrity Warning] Failed to write default artifact "${defaultTargetArtifact}": ${err.message}`);
    }
  }

  return collected;
}

module.exports = {
  computeSha256,
  validatePathContainment,
  writeArtifactSafely,
  collectArtifactsSafely
};
