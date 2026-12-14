import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destination = path.join(root, 'dist');
if (fs.existsSync(destination) && fs.lstatSync(destination).isSymbolicLink()) throw new Error('Build output must not be a symlink.');
fs.rmSync(destination, { recursive: true, force: true });
fs.mkdirSync(path.join(destination, 'assets'), { recursive: true });
for (const [source, target] of [['index.html', 'index.html'], ['styles.css', 'assets/styles.css'], ['app.js', 'assets/app.js'], ['events.js', 'assets/events.js']]) {
  const input = path.join(root, 'src', source);
  const stat = fs.lstatSync(input);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Build inputs must be regular source files.');
  fs.copyFileSync(input, path.join(destination, target));
}
console.log('Built four public files in dist/. No source, framework state, credentials, or development dependencies are included.');
