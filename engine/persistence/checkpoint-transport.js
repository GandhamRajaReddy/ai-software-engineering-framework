// A bounded no-shell subprocess bridges HTTPS to the synchronous budget API.
// Secrets arrive only on stdin; never echo input, headers, or response bodies.
const http = require('node:http');
const https = require('node:https');
const { MAX_MESSAGE_BYTES } = require('./checkpoint-protocol');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  if (Buffer.byteLength(input) > 131072) process.exit(1);
});
process.stdin.on('end', () => {
  let config;
  try { config = JSON.parse(input); } catch { process.exit(1); }
  const bytes = Buffer.from(JSON.stringify(config.request));
  if (bytes.length > MAX_MESSAGE_BYTES) process.exit(1);
  const deadline = setTimeout(() => process.exit(1), config.timeoutMs);
  const url = new URL(config.endpoint);
  const transport = url.protocol === 'https:' ? https : http;
  const request = transport.request(url, {
    method: 'POST', agent: false, rejectUnauthorized: true, ca: config.ca || undefined,
    headers: { 'content-type': 'application/json', 'content-length': bytes.length,
      authorization: 'Bearer ' + config.authToken }
  }, response => {
    if (response.statusCode !== 200) { response.resume(); process.exit(1); }
    let size = 0;
    const chunks = [];
    response.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_MESSAGE_BYTES) process.exit(1);
      chunks.push(chunk);
    });
    response.on('end', () => {
      clearTimeout(deadline);
      process.stdout.write(Buffer.concat(chunks));
    });
    response.on('error', () => process.exit(1));
  });
  request.on('error', () => process.exit(1));
  request.setTimeout(config.timeoutMs, () => request.destroy());
  request.end(bytes);
});
process.stdin.on('error', () => process.exit(1));
