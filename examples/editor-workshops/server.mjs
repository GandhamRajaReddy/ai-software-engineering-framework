import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const directory = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']], ['/assets/app.js', ['assets/app.js', 'text/javascript; charset=utf-8']], ['/assets/events.js', ['assets/events.js', 'text/javascript; charset=utf-8']], ['/assets/styles.css', ['assets/styles.css', 'text/css; charset=utf-8']]]);
const securityHeaders = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cache-Control': 'no-cache'
};
export function createAppServer({ publicDir = path.join(directory, 'dist') } = {}) {
  const root = path.resolve(publicDir);
  return http.createServer((req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8', extra = {}) => {
      res.writeHead(status, { ...securityHeaders, 'Content-Type': type, ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (!['GET', 'HEAD'].includes(req.method)) return send(405, 'Method not allowed\n', undefined, { Allow: 'GET, HEAD' });
    const urlPath = (req.url || '').split('?')[0];
    if (/[\\%]/.test(urlPath) || urlPath.includes('..')) return send(404, 'Not found\n');
    if (urlPath === '/healthz') return send(200, JSON.stringify({ status: 'ok', application: 'workshop-directory' }), 'application/json; charset=utf-8');
    const asset = assets.get(urlPath);
    if (!asset) return send(404, 'Not found\n');
    try {
      const filename = path.join(root, asset[0]);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || fs.realpathSync(filename) !== filename) return send(404, 'Not found\n');
      return send(200, fs.readFileSync(filename), asset[1]);
    } catch { return send(404, 'Not found\n'); }
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4317);
  const host = process.env.HOST || '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
  const server = createAppServer();
  server.listen(port, host, () => console.log(`Workshop directory listening at http://${host}:${port}`));
  const close = () => server.close(() => process.exit(0));
  process.once('SIGINT', close); process.once('SIGTERM', close);
}
