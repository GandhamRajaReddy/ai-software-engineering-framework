// Executed only inside the trusted temporary fixture created by run.sh.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const engine = path.resolve('.asef/framework/engine');
const { drill } = require(path.join(engine, 'operations/service-drill'));
const { requestOnce } = require(path.join(engine, 'deployment/health-checker'));
const project = process.argv[2];
if (!/^asef-[a-f0-9]{24}$/.test(project)) throw new Error('Unexpected Compose fixture');
const compose = (...args) => execFileSync('docker', ['compose', '--env-file', '/dev/null', '-p', project,
  '-f', path.resolve('.data/graph/compose.yaml'), ...args], { timeout: 95000, encoding: 'utf8' }).trim();
const settings = Object.fromEntries(fs.readFileSync('.env.asef-test', 'utf8').trim().split('\n').map(line => line.split('=')));
let endpoint = 'http://127.0.0.1:' + Number(settings.HTTP_PORT) + '/api/cart/';
const headers = { Cookie: 'sessionid=' + settings.SESSION_ID };
const policy = { samples: 20, p95Ms: 1500, alertMs: 30000, recoveryMs: 120000 };

drill(policy, {
  async sample() {
    const result = await requestOnce(endpoint, { headers });
    return result.statusCode === 200 && JSON.parse(result.body).quantity === 1;
  },
  async security() {
    const anonymous = await requestOnce(endpoint);
    const noCsrf = await requestOnce(endpoint, { method: 'POST', headers, body: {} });
    return [401, 403].includes(anonymous.statusCode) && noCsrf.statusCode === 403;
  },
  stop() { compose('stop', '-t', '3', 'web'); },
  async unavailable() {
    try { await requestOnce(endpoint); return false; }
    catch (error) { return ['ECONNREFUSED', 'ECONNRESET'].includes(error.code); }
  },
  alert(event) {
    const filename = '.data/' + event;
    fs.writeFileSync(filename, event, { flag: 'wx', mode: 0o600, flush: true });
    return fs.readFileSync(filename, 'utf8') === event;
  },
  restore() {
    compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '90', 'web');
    const address = compose('port', 'web', '8080');
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Missing local endpoint');
    endpoint = 'http://' + address + '/api/cart/';
  }
}).then(result => {
  fs.writeFileSync(path.resolve(__dirname, '../../editor-qualification-results/operations-' + project + '.json'),
    JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Observed local p95, outage and recovery in ms', result.observedP95, result.detection, result.elapsed);
}).catch(error => {
  console.error(error.message.startsWith('Service drill failed:') ? error.message : 'Disposable service operations check failed.');
  process.exitCode = 1;
});
