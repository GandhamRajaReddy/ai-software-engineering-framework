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
  /^\.git(\/|\\|$)/,
  /^node_modules(\/|\\|$)/,
  /(?:^|[/\\])\.env(\.(?!example$).*|$)/,
  /^bin[/\\]asef\.js$/,
  /^\.asef[/\\]evidence-registry\.json$/ // Evidence registry is append-only via evidence manager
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

  // Normalize path separators
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolvedProject = path.resolve(projectDir);
  const resolvedTarget = path.resolve(resolvedProject, normalizedRel);

  // 1. Root containment check
  const projectWithSep = resolvedProject.endsWith(path.sep) ? resolvedProject : resolvedProject + path.sep;
  if (!resolvedTarget.startsWith(projectWithSep) && resolvedTarget !== resolvedProject) {
    throw new Error(`Path Traversal Blocked: Target path "${relPath}" escapes project root "${resolvedProject}"`);
  }

  // 2. Protected path check
  for (const pattern of PROTECTED_PATHS) {
    if (pattern.test(normalizedRel)) {
      throw new Error(`Protected Path Violation: Writing to protected system path "${normalizedRel}" is forbidden`);
    }
  }

  // 3. Extension allowlist/blocklist check
  const ext = path.extname(normalizedRel).toLowerCase();
  if (DISALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Dangerous File Extension Blocked: Extension "${ext}" is forbidden by security policy`);
  }

  // 4. Symlink escape check
  let checkDir = path.dirname(resolvedTarget);
  while (checkDir.length >= resolvedProject.length) {
    if (fs.existsSync(checkDir)) {
      try {
        const real = fs.realpathSync(checkDir);
        if (!real.startsWith(resolvedProject)) {
          throw new Error(`Symlink Traversal Blocked: Directory "${checkDir}" points to external target "${real}"`);
        }
      } catch (e) {
        // Directory may not exist yet, continue
      }
    }
    const parent = path.dirname(checkDir);
    if (parent === checkDir) break;
    checkDir = parent;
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
  if (typeof metadata.leaseGuard === 'function') {
    metadata.leaseGuard();
  }
  const { relativePath, absolutePath } = validatePathContainment(relPath, projectDir);

  // Optimistic concurrency guard: if expectedBaseHashes is provided, verify disk state didn't diverge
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

  const fileBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const sha256 = computeSha256(fileBuffer);
  const bytes = fileBuffer.length;

  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, fileBuffer);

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
      if (metadata.forbiddenPaths && metadata.forbiddenPaths.has(relPath)) {
        console.warn(`[Artifact Integrity Warning] Skipped cross-task write to "${relPath}" owned by peer batch task.`);
        continue;
      }
      try {
        const record = writeArtifactSafely(relPath, fileContent, projectDir, metadata);
        collected.push(record);
      } catch (err) {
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
