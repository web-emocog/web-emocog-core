import { defineConfig, devices } from '@playwright/test';

// A staged participant site on 4173 intentionally excludes the preview fixture.
const port = Number(process.env.ANALYTICS_TEST_PORT || 4249);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Use a non-privileged loopback port');
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests',
  outputDir: 'test-results/analytics-production',
  testMatch: 'analytics-production.spec.ts',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: origin,
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    acceptDownloads: true
  },
  webServer: {
    command: `python3 scripts/serve-static.py ${port}`,
    port,
    reuseExistingServer: false,
    timeout: 120_000
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});
