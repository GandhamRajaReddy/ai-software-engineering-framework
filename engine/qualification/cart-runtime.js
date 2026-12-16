// Trusted caller supplies isolated browser, direct database reads and lifecycle
// controls. Only disposable loopback services with the fixture contract qualify.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const hash = data => createHash('sha256').update(data).digest('hex');

async function checkCart({ browser, origin, token, read, restart, bundle }) {
  const expected = hash(bundle);
  async function visit(base, session, mutate) {
    assert.match(base, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
    assert.ok(typeof session === 'string' && /^[a-f0-9]{64}$/.test(session), 'invalid fixture session');
    if (!mutate) assert.ok(session !== token, 'session was reused after restart');
    const context = await browser.newContext({ serviceWorkers: 'block' });
    try {
      const api = base + '/api/cart';
      const post = data => context.request.post(api, { data, maxRedirects: 0, timeout: 5000 });
      assert.equal((await post({ owner: 'buyer' })).status(), 401);
      const setSession = value => context.addCookies([{ url: base, name: 'session', value, httpOnly: true, sameSite: 'Strict' }]);
      if (!mutate) {
        await setSession(token);
        const denied = await context.request.get(api, { maxRedirects: 0, timeout: 5000 });
        assert.equal(denied.status(), 401, 'old session retained read access');
        assert.equal((await post({ owner: 'buyer' })).status(), 401, 'old session retained write access');
      }
      await setSession(session);
      assert.equal((await post({ owner: 'other' })).status(), 403);
      assert.deepEqual(await read(), [mutate ? 0 : 1, 91]);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const [script, initial] = await Promise.all([
        page.waitForResponse(base + '/cart.js'),
        page.waitForResponse(r => r.url() === api && r.request().method() === 'GET'),
        page.goto(base)
      ]);
      assert.equal(script.status(), 200);
      assert.equal(hash(await script.body()), expected);
      assert.equal(initial.status(), 200);
      assert.equal((await initial.json()).quantity, mutate ? 0 : 1);
      if (mutate) {
        const response = page.waitForResponse(r => r.url() === api && r.request().method() === 'POST');
        await page.getByRole('button', { name: 'Add to cart' }).click();
        const result = await response;
        assert.equal(result.status(), 200);
        assert.equal((await result.json()).quantity, 1);
      }
      await page.locator('output').getByText('1', { exact: true }).waitFor();
      assert.deepEqual(await read(), [1, 91], 'durability mismatch');
    } finally { await context.close(); }
  }
  await visit(origin, token, true);
  const next = await restart();
  await visit(next.origin, next.token, false);
  return { schemaVersion: 1, bundle: expected, freshSession: true, productionQualified: false };
}

module.exports = { checkCart };
