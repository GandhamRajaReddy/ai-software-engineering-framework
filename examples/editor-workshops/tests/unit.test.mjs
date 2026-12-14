import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { EVENTS, filterEvents } from '../src/events.js';
import { createAppServer } from '../server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server, port;
before(async () => {
  server = createAppServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(async () => { await new Promise(resolve => server.close(resolve)); });
function request(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    req.on('error', reject); req.end();
  });
}

test('TEST-001 / REQ-001: six distinct sample events contain complete useful information', () => {
  assert.equal(EVENTS.length, 6);
  assert.equal(new Set(EVENTS.map(event => event.id)).size, 6);
  for (const event of EVENTS) {
    for (const key of ['id', 'title', 'category', 'date', 'time', 'venue', 'summary', 'description', 'bring', 'access']) {
      assert.equal(typeof event[key], 'string', key); assert.ok(event[key].trim().length > 0, key);
    }
    assert.ok(Number.isFinite(Date.parse(event.date)));
  }
});
test('TEST-002 / REQ-002: category filters retain exactly the matching two events', () => {
  assert.equal(filterEvents(EVENTS, '', 'All').length, 6);
  for (const category of ['Art', 'Food', 'Repair']) {
    const result = filterEvents(EVENTS, '', category);
    assert.equal(result.length, 2); assert.ok(result.every(event => event.category === category));
  }
});
test('TEST-003 / REQ-003: trimmed case-insensitive search combines with category', () => {
  assert.deepEqual(filterEvents(EVENTS, '  BREAD  ', 'Food').map(event => event.id), ['bread-basics']);
  assert.equal(filterEvents(EVENTS, 'bread', 'Art').length, 0);
  assert.equal(filterEvents(EVENTS, 'studio', 'Art').length, 2);
});
test('TEST-004 / REQ-004: empty search has no matches and reset restores all events', () => {
  assert.equal(filterEvents(EVENTS, 'astronaut jellyfish', 'All').length, 0);
  assert.equal(filterEvents(EVENTS, '', 'All').length, 6);
  assert.equal(EVENTS.length, 6, 'Filtering must not mutate the source collection');
});
test('TEST-005 / REQ-008: production build contains only the four allowlisted assets', () => {
  const files = fs.readdirSync(path.join(root, 'dist'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.relative(path.join(root, 'dist'), path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();
  assert.deepEqual(files, ['assets/app.js', 'assets/events.js', 'assets/styles.css', 'index.html']);
});
test('TEST-006 / REQ-008: health, static content, HEAD and explicit not-found behavior work', async () => {
  const health = await request('/healthz');
  assert.equal(health.status, 200); assert.deepEqual(JSON.parse(health.body), { status: 'ok', application: 'workshop-directory' });
  const page = await request('/');
  assert.equal(page.status, 200); assert.match(page.body, /Northside workshop club/);
  assert.match(page.body, /fictional/i);
  const script = await request('/assets/app.js');
  assert.equal(script.status, 200); assert.match(script.headers['content-type'], /javascript/);
  const head = await request('/', 'HEAD'); assert.equal(head.status, 200); assert.equal(head.body, '');
  const absent = await request('/missing-page'); assert.equal(absent.status, 404); assert.equal(absent.body, 'Not found\n');
});
test('TEST-007 / REQ-008: private paths and encoded traversal never expose source or development state', async () => {
  for (const url of ['/.env', '/.git/config', '/.asef/framework/package.json', '/package.json', '/server.mjs', '/src/events.js', '/%2e%2e/package.json', '/assets/%2e%2e/server.mjs', '/assets%2fapp.js', '/%ZZ']) {
    const result = await request(url);
    assert.equal(result.status, 404, url); assert.equal(result.body, 'Not found\n', url);
  }
});
test('TEST-008 / REQ-008: every route applies restrictive browser security headers', async () => {
  for (const url of ['/', '/healthz', '/missing-page', '/assets/styles.css']) {
    const response = await request(url);
    assert.match(response.headers['content-security-policy'], /default-src 'self'/);
    assert.match(response.headers['content-security-policy'], /connect-src 'none'/);
    assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['x-frame-options'], 'DENY');
  }
});
test('TEST-009 / REQ-008: unsupported methods return 405 without interpreting a body', async () => {
  const response = await request('/', 'POST');
  assert.equal(response.status, 405); assert.equal(response.headers.allow, 'GET, HEAD');
  assert.equal(response.body, 'Method not allowed\n');
});
