// Copied from the installed controller into the gateway. Only routing data is mounted here.
const fs = require('node:fs');
const http = require('node:http');

function unavailable(res) {
  res.writeHead(503, { 'content-type': 'text/plain' });
  res.end('No healthy release is available.');
}

http.createServer((req, res) => {
  let route;
  try {
    route = JSON.parse(fs.readFileSync('/router/route.json', 'utf8'));
  } catch {
    return unavailable(res);
  }
  if (!route || !/^asef-candidate-[a-f0-9-]+$/.test(route.container)) return unavailable(res);

  const upstream = http.request({
    hostname: route.container,
    port: 3000,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, connection: 'close' },
    timeout: 10000
  }, response => {
    const headers = { ...response.headers, 'x-asef-artifact': route.artifactDigest };
    res.writeHead(response.statusCode, headers);
    response.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else unavailable(res);
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}).listen(8080, '0.0.0.0');
