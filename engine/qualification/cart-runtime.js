// Trusted caller supplies isolated browser, direct database reads and lifecycle
// controls. Only disposable loopback services with the fixture contract qualify.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const hash = data => createHash('sha256').update(data).digest('hex');

async function checkCart({ browser, origin, token, read, restart, bundle }) {
  const expected = hash(bundle);
  async function visit(base, mutate) {
    assert.match(base, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
    const context = await browser.newContext({ serviceWorkers: 'block' });
    try {
      const api = base + '/api/cart';
      const post = data => context.request.post(api, { data, maxRedirects: 0, timeout: 5000 });
      assert.equal((await post({ owner: 'buyer' })).status(), 401);
      await context.addCookies([{ url: base, name: 'session', value: token, httpOnly: true, sameSite: 'Strict' }]);
      assert.equal((await post({ owner: 'other' })).status(), 403);
      assert.deepEqual(await read(), [mutate ? 0 : 1, 91]);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const script = page.waitForResponse(base + '/cart.js');
      const initial = page.waitForResponse(api);
      await page.goto(base);
      assert.equal(hash(await (await script).body()), expected);
      assert.equal((await (await initial).json()).quantity, mutate ? 0 : 1);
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
  await visit(origin, true);
  await visit(await restart(), false);
  return { schemaVersion: 1, bundle: expected, freshSession: true, productionQualified: false };
}

module.exports = { checkCart };
