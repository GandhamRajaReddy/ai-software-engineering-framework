// Narrow xUnit2 success grammar. No DTD, entity expansion, arbitrary text,
// unknown elements, suppressed outcomes, properties or nested suites.
function parseJUnit(raw) {
  const fail = () => { throw new Error('Editor report: malformed, incomplete or nonpassing JUnit XML.'); };
  let offset = 0;
  function take(pattern) {
    pattern.lastIndex = offset;
    const match = pattern.exec(raw);
    if (match) offset = pattern.lastIndex;
    return match;
  }
  function tag(name, allowed, empty = false) {
    if (!take(new RegExp('\\s*<' + name + '(?=\\s)', 'y'))) fail();
    const attrs = Object.create(null);
    for (;;) {
      const attribute = take(/\s+([a-z]+)="([^"<>&\x00-\x1f]{1,1024})"/y);
      if (!attribute) break;
      const [, key, value] = attribute;
      if (!allowed.includes(key) || Object.hasOwn(attrs, key)) fail();
      attrs[key] = value;
    }
    if (!take(empty ? /\s*\/>/y : /\s*>/y)) fail();
    return attrs;
  }
  const duration = n => /^\d+(?:\.\d+)?$/.test(n) && Number.isFinite(Number(n));
  take(/<\?xml version="1\.0" encoding="utf-8"\?>/iy);
  tag('testsuites', ['name']);
  const cases = [];
  const timestamps = [];
  do {
    const suite = tag('testsuite', ['name','errors','failures','skipped','tests','time','timestamp','hostname']);
    if (!suite.name || !duration(suite.time) || !/^[1-9]\d{0,3}$/.test(suite.tests) ||
        cases.length + Number(suite.tests) > 2000 || ['errors','failures','skipped'].some(k => suite[k] !== '0') ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(suite.timestamp) ||
        !Number.isFinite(Date.parse(suite.timestamp))) fail();
    timestamps.push(suite.timestamp);
    for (let i = 0; i < Number(suite.tests); i++) {
      const item = tag('testcase', ['classname', 'name', 'time'], true);
      if (!item.name?.trim() || !item.classname?.trim() || !duration(item.time)) fail();
      const title = item.classname + '::' + item.name;
      cases.push({ id: 'junit:' + title, title, status: 'passed' });
    }
    if (!take(/\s*<\/testsuite>/y)) fail();
  } while (!take(/\s*<\/testsuites>\s*/y));
  if (offset !== raw.length) fail();
  return { cases, timestamps };
}

module.exports = { parseJUnit };
