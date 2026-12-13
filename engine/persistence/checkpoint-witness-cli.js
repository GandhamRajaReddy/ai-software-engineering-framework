#!/usr/bin/env node
// This operator CLI is deliberately separate from controller execution.
const fs = require('node:fs');
const path = require('node:path');
const { CheckpointWitnessStore, createWitnessServer } = require('./checkpoint-witness');

function parseArgs(argv) {
  const [command, ...args] = argv;
  const values = {};
  const allowed = new Set(['state-dir', 'signing-key', 'controller-id', 'token-file', 'host', 'port', 'tls-key', 'tls-cert']);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--allow-insecure-loopback') { values.allowInsecureLoopback = true; continue; }
    const name = args[i].replace(/^--/, '');
    if (!args[i].startsWith('--') || !allowed.has(name) || !args[i + 1] || args[i + 1].startsWith('--') || values[name]) {
      throw new Error('Invalid witness CLI arguments.');
    }
    values[name] = args[++i];
  }
  if (!['init', 'provision', 'serve'].includes(command) || !values['state-dir'] || !values['signing-key']) {
    throw new Error('Usage: node checkpoint-witness-cli.js init|provision|serve --state-dir ABSOLUTE_DIR --signing-key ABSOLUTE_KEY [options]');
  }
  for (const name of ['state-dir', 'signing-key', 'token-file', 'tls-key', 'tls-cert']) {
    if (values[name] && !path.isAbsolute(values[name])) throw new Error(`Witness --${name} must be an absolute path.`);
  }
  return { command, values };
}

function main(argv) {
  const { command, values } = parseArgs(argv);
  if (command === 'init') {
    process.stdout.write(JSON.stringify(CheckpointWitnessStore.initialize(values['state-dir'], values['signing-key'])) + '\n');
    return;
  }
  const store = new CheckpointWitnessStore(values['state-dir'], fs.readFileSync(values['signing-key']));
  if (command === 'provision') {
    const token = fs.readFileSync(values['token-file'], 'utf8').trim();
    process.stdout.write(JSON.stringify(store.provision(values['controller-id'], token)) + '\n');
    return;
  }
  const host = values.host || '127.0.0.1';
  const port = values.port === undefined ? 8443 : Number(values.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid witness service port.');
  const tlsKey = values['tls-key'] && fs.readFileSync(values['tls-key']);
  const tlsCert = values['tls-cert'] && fs.readFileSync(values['tls-cert']);
  const server = createWitnessServer(store, { host, tlsKey, tlsCert, allowInsecureLoopback: values.allowInsecureLoopback });
  server.on('error', () => { process.stderr.write('Checkpoint witness server failed.\n'); process.exitCode = 1; });
  server.listen(port, host, () => {
    const address = server.address();
    process.stdout.write(JSON.stringify({ endpoint: `${tlsKey ? 'https' : 'http'}://${host.includes(':') ? '[' + host + ']' : host}:${address.port}/v1/checkpoint`, witnessId: store.witnessId }) + '\n');
  });
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (cause) { process.stderr.write((cause.code || 'CHECKPOINT_OPERATOR_ERROR') + ': ' + cause.message + '\n'); process.exitCode = 1; }
}
module.exports = { main };
