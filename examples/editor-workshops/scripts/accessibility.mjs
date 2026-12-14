import fs from 'node:fs';
import { chromium } from '@playwright/test';
import { createRequire } from 'node:module';
import { createAppServer } from '../server.mjs';
const require = createRequire(import.meta.url);
const axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const server = createAppServer();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (!fs.existsSync(chromium.executablePath()) &&
  fs.existsSync('/usr/lib/chromium/chromium') && fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
let browser;
const reports = [];
try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  for (const scenario of [
    { id: 'desktop', viewport: { width: 1280, height: 900 } },
    { id: 'mobile', viewport: { width: 375, height: 812 } },
    { id: 'dialog', viewport: { width: 375, height: 812 }, hash: '#event=print-a-postcard' },
    { id: 'empty', viewport: { width: 1280, height: 900 }, empty: true }
  ]) {
    const page = await browser.newPage({ viewport: scenario.viewport });
    await page.goto(`http://127.0.0.1:${port}/?audit=${scenario.id}${scenario.hash || ''}`);
    await page.locator('article').first().waitFor();
    if (scenario.hash) await page.getByRole('dialog').waitFor();
    if (scenario.empty) await page.getByLabel('Search workshops', { exact: true }).fill('astronaut jellyfish');
    await page.evaluate(axeSource);
    const report = await page.evaluate(() => globalThis.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } }));
    reports.push(report);
    console.log(`${scenario.id}: ${report.passes.length} passing rules, ${report.violations.length} violations, ${report.incomplete.length} incomplete rules`);
    await page.close();
  }
} finally {
  fs.mkdirSync('test-results', { recursive: true });
  fs.writeFileSync('test-results/axe.json', JSON.stringify(reports) + '\n');
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
if (reports.length !== 4 || reports.some(report => report.violations.length || report.incomplete.length)) process.exitCode = 1;
