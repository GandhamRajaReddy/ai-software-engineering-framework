import { defineConfig, chromium } from '@playwright/test';
import fs from 'node:fs';
const configuredBrowser = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
const executablePath = configuredBrowser || (!fs.existsSync(chromium.executablePath()) &&
  fs.existsSync('/usr/lib/chromium/chromium') && fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const port = Number(process.env.WORKSHOP_TEST_PORT || 4317);
export default defineConfig({
  testDir: './tests', testMatch: 'browser.spec.mjs', fullyParallel: false, workers: 1, retries: 0,
  forbidOnly: true, timeout: 15000, outputDir: 'test-results/artifacts',
  reporter: [['list'], ['json', { outputFile: 'test-results/browser.json' }]],
  use: { baseURL: `http://127.0.0.1:${port}`, browserName: 'chromium', headless: true,
    launchOptions: { ...(executablePath ? { executablePath } : {}) }, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 900 } } },
    { name: 'mobile', use: { viewport: { width: 375, height: 812 } } }
  ],
  webServer: { command: 'node server.mjs', url: `http://127.0.0.1:${port}/healthz`,
    env: { PORT: String(port), HOST: '127.0.0.1' }, reuseExistingServer: false, timeout: 10000 }
});
