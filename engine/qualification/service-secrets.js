// Trusted POSIX supervisor only. The provider and consumer run outside the
// product. Supply a separate, private mount parent for each service account.
const fs = require('node:fs');
const path = require('node:path');

async function withServiceSecrets({ directory, projectDir, names, resolve, run }) {
  if (process.platform === 'win32' || !Array.isArray(names) || !names.length || names.length > 32 ||
      names.some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) ||
      new Set(names).size !== names.length || typeof resolve !== 'function' || typeof run !== 'function') {
    throw new Error('Invalid POSIX service secret request.');
  }
  const parent = fs.realpathSync(directory);
  const relative = path.relative(fs.realpathSync(projectDir), parent);
  const stat = fs.lstatSync(parent);
  if (parent !== path.resolve(directory) || !relative.startsWith('..' + path.sep) && relative !== '..' ||
      !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Use a private supervisor directory outside the project.');
  }
  const scope = fs.mkdtempSync(path.join(parent, 'asef-service-'));
  const files = Object.create(null);
  try {
    for (const name of names) {
      const bytes = await resolve(name);
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 65536) throw new Error();
      files[name] = path.join(scope, name);
      fs.writeFileSync(files[name], bytes, { mode: 0o400, flag: 'wx' });
    }
    await run(Object.freeze(files));
  } catch {
    // Neither provider exceptions nor service output may enter retained evidence.
    throw new Error('Service credential provisioning or execution failed.');
  } finally {
    fs.rmSync(scope, { recursive: true, force: true });
  }
}

module.exports = { withServiceSecrets };
