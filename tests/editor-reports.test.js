const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEditorReport, validateReportTimes } = require('../engine/editor/reports');

const tap = title => `TAP version 13\n# Subtest: ${title}\nok 1 - ${title}\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 2\n`;
const playwright = () => ({ config: { projects: [{ id: 'chromium', name: 'chromium' }] }, errors: [],
  stats: { startTime: new Date().toISOString(), duration: 10, expected: 1, skipped: 0, unexpected: 0, flaky: 0 },
  suites: [{ title: 'site.spec.js', file: 'site.spec.js', specs: [{ id: 'case-1', title: 'Greeting renders', ok: true,
    tests: [{ projectId: 'chromium', projectName: 'chromium', expectedStatus: 'passed', status: 'expected',
      results: [{ status: 'passed', retry: 0, duration: 5, startTime: new Date().toISOString(), errors: [] }] }] }] }] });
const axe = () => ({ testEngine: { name: 'axe-core', version: '4.10.3' }, url: 'http://127.0.0.1:8000/',
  timestamp: new Date().toISOString(), passes: [{ id: 'document-title', nodes: [{ target: ['html'] }] }],
  violations: [], incomplete: [], inapplicable: [] });
const audit = () => ({ auditReportVersion: 2, vulnerabilities: {}, metadata: {
  dependencies: { prod: 0, dev: 1, optional: 0, peer: 0, peerOptional: 0, total: 1 },
  vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }
} });

test('supported reports retain actual passing case IDs and reject arbitrary success output', () => {
  assert.equal(parseEditorReport('node-test-tap', 'test', tap('TEST-001 greeting')).cases[0].id, 'node:TEST-001 greeting');
  assert.equal(parseEditorReport('playwright-json', 'browser', JSON.stringify(playwright())).cases[0].id, 'playwright:case-1:chromium');
  assert.equal(parseEditorReport('axe-json', 'accessibility', JSON.stringify(axe())).cases[0].id, 'axe:http://127.0.0.1:8000/:run-1:document-title');
  assert.equal(parseEditorReport('npm-audit-json', 'security', JSON.stringify(audit())).passed, true);
  assert.throws(() => parseEditorReport('node-test-tap', 'test', 'All tests passed'), /TAP|report/i);
  assert.throws(() => parseEditorReport('node-test-tap', 'browser', tap('fake browser')), /category|kind/i);
  assert.throws(() => parseEditorReport('success-json', 'test', '{"success":true}'), /format/i);
});

test('Node TAP requires a complete nonempty consistent execution and rejects skipped cases', () => {
  for (const value of [tap('same') + tap('same'), tap('case').replace('# tests 1', '# tests 99'),
    tap('case').replace('1..1\n# tests', '1..2\n# tests'), tap('case').replace('# duration_ms 2\n', ''),
    'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n']) {
    assert.throws(() => parseEditorReport('node-test-tap', 'test', value), /TAP|report|empty|count|complete/i);
  }
  const skipped = tap('case').replace('ok 1 - case', 'ok 1 - case # SKIP').replace('# pass 1', '# pass 0').replace('# skipped 0', '# skipped 1');
  const result = parseEditorReport('node-test-tap', 'test', skipped);
  assert.equal(result.passed, false);
  assert.equal(result.cases[0].status, 'skipped');
});

test('Playwright report fails closed for expected failures, retries, missing executions and inconsistent counts', () => {
  for (const mutate of [
    value => { value.suites[0].specs[0].tests[0].results = []; },
    value => { value.stats.expected = 2; },
    value => { value.suites[0].specs.push(value.suites[0].specs[0]); value.stats.expected = 2; }
  ]) { const value = playwright(); mutate(value); assert.throws(() => parseEditorReport('playwright-json', 'browser', JSON.stringify(value)), /report|case|count|result|duplicate/i); }
  for (const mutate of [
    value => { value.suites[0].specs[0].tests[0].expectedStatus = 'failed'; value.suites[0].specs[0].tests[0].results[0].status = 'failed'; },
    value => { value.suites[0].specs[0].tests[0].results[0].retry = 1; },
    value => { value.errors = [{ message: 'global setup failed' }]; }
  ]) { const value = playwright(); mutate(value); assert.equal(parseEditorReport('playwright-json', 'browser', JSON.stringify(value)).passed, false); }
});

test('axe results require actual rule executions and block violations or incomplete analysis', () => {
  const empty = axe(); empty.passes = [];
  assert.throws(() => parseEditorReport('axe-json', 'accessibility', JSON.stringify(empty)), /empty|execut|rule/i);
  for (const field of ['violations', 'incomplete']) {
    const value = axe(); value[field] = [{ id: 'color-contrast', nodes: [{ target: ['button'] }] }];
    assert.equal(parseEditorReport('axe-json', 'accessibility', JSON.stringify(value)).passed, false);
  }
});

test('axe arrays retain separate viewport or UI-state runs without accepting duplicate rules within a run', () => {
  const narrow = { ...axe(), testEnvironment: { windowWidth: 375, windowHeight: 800 } };
  const wide = { ...axe(), testEnvironment: { windowWidth: 1280, windowHeight: 800 } };
  const result = parseEditorReport('axe-json', 'accessibility', JSON.stringify([narrow, wide]));
  assert.equal(result.passed, true);
  assert.equal(result.cases.length, 2);
  assert.notEqual(result.cases[0].id, result.cases[1].id);
  assert.match(result.cases[0].id, /:run-1:/);
  assert.match(result.cases[1].id, /:run-2:/);
  narrow.passes.push(narrow.passes[0]);
  assert.throws(() => parseEditorReport('axe-json', 'accessibility', JSON.stringify([narrow, wide])), /duplicate/i);
});

test('axe rejects malformed engine versions and missing DOM node identities', () => {
  for (const mutate of [value => { value.testEngine.version = {}; }, value => { value.passes[0].nodes = [null]; },
    value => { value.passes[0].nodes = [{}]; }]) {
    const value = axe(); mutate(value);
    assert.throws(() => parseEditorReport('axe-json', 'accessibility', JSON.stringify(value)), /axe|node|engine/i);
  }
});

test('Playwright timestamp traversal rejects deep reports without exhausting the call stack', () => {
  const raw = '{"stats":{"startTime":"2026-01-01T00:00:00Z"},"suites":[' +
    '{"specs":[],"suites":['.repeat(12000) + '{"specs":[]}' + ']}'.repeat(12000) + ']}';
  assert.throws(() => validateReportTimes('playwright-json', raw, '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z'), error => {
    assert.notEqual(error.name, 'RangeError');
    assert.match(error.message, /traversal|bound/i);
    return true;
  });
});

test('npm audit results require versioned dependency metadata and block nonzero findings', () => {
  assert.throws(() => parseEditorReport('npm-audit-json', 'security', '{"vulnerabilities":{}}'), /audit|report/i);
  const value = audit(); value.metadata.vulnerabilities.low = 1; value.metadata.vulnerabilities.total = 1;
  value.vulnerabilities.example = { severity: 'low' };
  assert.equal(parseEditorReport('npm-audit-json', 'security', JSON.stringify(value)).passed, false);
});


test('JUnit xUnit2 admits only complete timed suites and unique passing cases', () => {
  const point = '<testcase classname="api" name="test_read" time="0.001" />';
  const xml = '<testsuites name="pytest tests"><testsuite name="pytest" tests="1" errors="0" skipped="0" failures="0" time="1" timestamp="2026-01-01T00:00:00+00:00">' + point + '</testsuite></testsuites>';
  const parse = raw => parseEditorReport('junit-xml', 'test', raw);
  assert.equal(parse(xml).cases[0].id, 'junit:api::test_read');
  for (const bad of [
    xml.replace(point, ''), xml + xml, '<!DOCTYPE x>' + xml, xml.replace('tests="1"', 'tests="2"'),
    xml.replace('tests="1"', 'tests="2"').replace(point, point + point),
    xml.replace('skipped="0"', 'skipped="1"'), xml.replace('errors="0"', 'errors="1"'),
    xml.replace('failures="0"', 'failures="1"'), xml.replace('/>', '><failure/></testcase>'),
    xml.replace('/>', '><skipped/></testcase>'), xml.replace('time="0.001"', 'status="notrun"'),
    xml.replace('errors="0"', 'errors="0" errors="0"'), xml.replace('api', '&unknown;')
  ]) assert.throws(() => parse(bad));
  assert.throws(() => validateReportTimes('junit-xml', xml, '2026-01-02T00:00:00Z', '2026-01-02T00:00:01Z'), /timestamp/);
});

test('Django runtime reports need migrations, denied anonymous access and matching committed reads', () => {
  const result = { id: 'REQ-001', status: 200, denied: 403, matches: true };
  const raw = patch => JSON.stringify({ schemaVersion: 1, contractDigest: 'a'.repeat(64),
    migrations: ['auth.0001_initial','sessions.0001_initial'], generated_at: '2026-01-01T00:00:00Z',
    results: [result], ...patch });
  const parse = patch => parseEditorReport('django-runtime-json', 'test', raw(patch));
  assert.equal(parse({}).cases[0].id, 'api:REQ-001');
  for (const patch of [{ status: 302 }, { denied: 200 }, { matches: false }]) {
    assert.equal(parse({ results: [{ ...result, ...patch }] }).passed, false);
  }
  for (const patch of [{ migrations: [] }, { results: [] }, { results: [result,result] },
    { schemaVersion: 2 }, { contractDigest: null }, { generated_at: 'invalid' }]) assert.throws(() => parse(patch));
  assert.throws(() => validateReportTimes('django-runtime-json', raw({}), '2026-01-02T00:00:00Z', '2026-01-02T00:00:01Z'), /timestamp/);
});
