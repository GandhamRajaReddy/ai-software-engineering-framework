const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const settings = Object.fromEntries(fs.readFileSync('.env.asef-test', 'utf8').trim().split('\n').map(line => line.split('=')));
test.use({ launchOptions: fs.existsSync('/usr/bin/chromium') ? { executablePath: '/usr/bin/chromium' } : {} });

test('REQ-001 persisted quantity is accessible on reload', async ({ page }) => {
  const url = 'http://127.0.0.1:' + settings.HTTP_PORT;
  await page.context().addCookies([{ name: 'sessionid', value: settings.SESSION_ID, url }]);
  await page.goto(url);
  await expect(page.getByTestId('count')).toHaveText('1');
  await page.reload();
  await expect(page.getByTestId('count')).toHaveText('1');
  await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
  const result = await page.evaluate(() => window.axe.run());
  fs.writeFileSync('test-results/axe.json', JSON.stringify(result));
});

test('REQ-002 booking state survives reload', async ({ page }) => {
  const url = 'http://127.0.0.1:' + settings.HTTP_PORT;
  await page.context().addCookies([{ name: 'sessionid', value: settings.SESSION_ID, url }]);
  await page.goto(url + '/booking/');
  const state = require('./.asef/editor/artifacts/architecture.json').journeys.some(j => j.steps) ? 'reserved' : 'open';
  await expect(page.getByTestId('status')).toHaveText(state);
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText(state);
});
