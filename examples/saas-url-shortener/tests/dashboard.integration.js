const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { chromium } = require('playwright');

const tenant = 'dashboard-tenant';
const user = 'dashboard-user';
const key = randomBytes(32).toString('hex');
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ASEF_TENANT_REGISTRY_JSON = JSON.stringify({ [tenant]: { apiKey: key, users: [user] } });
if (!process.env.DATABASE_URL) process.env.NODE_ENV = 'test';

const { startServer, server, store } = require('../server');

test('dashboard signs in, creates and lists an authenticated link, and signs out', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ executablePath: process.env.SWIFTLINK_CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  await startServer(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await store.pgPool?.end();
  });

  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Tenant ID').fill(tenant);
  await page.getByLabel('User ID').fill(user);
  await page.getByLabel('Tenant API key').fill('wrong-key');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('Sign-in failed. Check your credentials.').waitFor();

  await page.getByLabel('Tenant API key').fill(key);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const destination = 'https://example.com/verify/' + randomBytes(6).toString('hex');
  await page.getByLabel('Destination URL').fill(destination);
  await page.getByRole('button', { name: 'Generate Short Link' }).click();
  await page.getByRole('cell', { name: destination, exact: true }).waitFor();
  const short = await page.locator('#shortLinkDisplay').getAttribute('href');
  const redirect = await fetch(short, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), destination);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByText('Sign in to view your links.').waitFor();
});
