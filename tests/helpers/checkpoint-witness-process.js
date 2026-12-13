// Fault injection lives only in tests, never in the operator service.
const fs = require('node:fs');
const path = require('node:path');
const [root, stateDir, signingKey, tlsKey, tlsCert, port, faultFile] = process.argv.slice(2);
const { CheckpointWitnessStore, createWitnessServer } = require(path.join(root, 'engine/persistence/checkpoint-witness'));
const store = new CheckpointWitnessStore(stateDir, fs.readFileSync(signingKey));
const original = store.handle.bind(store);
let savedReceipt;
store.handle = (request, token) => {
  const mode = fs.existsSync(faultFile) ? JSON.parse(fs.readFileSync(faultFile, 'utf8')).mode : null;
  if (mode === 'replay') return savedReceipt;
  const result = original(request, token);
  if (request.operation === 'cas' && mode === 'crash-after-cas') process.exit(68);
  if (mode === 'wrong-controller') result.body.controllerId = 'different-controller';
  if (mode === 'invalid-signature') result.signature = Buffer.alloc(64).toString('base64');
  savedReceipt = result;
  return result;
};
const server = createWitnessServer(store, { host: '127.0.0.1', tlsKey: fs.readFileSync(tlsKey), tlsCert: fs.readFileSync(tlsCert) });
const listener = server.listeners('request')[0];
server.removeAllListeners('request');
server.on('request', (request, response) => {
  const mode = fs.existsSync(faultFile) ? JSON.parse(fs.readFileSync(faultFile, 'utf8')).mode : null;
  if (mode === 'redirect') {
    fs.appendFileSync(faultFile + '.requests', request.url + '\n');
    if (request.url === '/v1/checkpoint') {
      request.resume(); response.writeHead(307, { location: '/redirected' }); response.end(); return;
    }
    request.url = '/v1/checkpoint'; // Following the redirect would otherwise succeed.
  }
  if (mode === 'oversized') {
    request.resume(); response.writeHead(200, { 'content-type': 'application/json' }); response.end('x'.repeat(32768)); return;
  }
  if (mode === 'stall') { request.resume(); return; }
  listener(request, response);
});
server.listen(Number(port), '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ endpoint: `https://127.0.0.1:${server.address().port}/v1/checkpoint` }) + '\n');
});
