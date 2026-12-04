import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests', testMatch: /(?:strict-capture-quality|capture-quality-lab|face-position-warning)\.spec\.ts/,
  workers: 1, retries: 0, timeout: 45000, reporter: 'list', outputDir: 'test-results/strict-capture-quality',
  use: { baseURL: 'http://127.0.0.1:4208', headless: true, trace: 'off', video: 'off', screenshot: 'off', permissions: [] },
  webServer: { command: 'python3 scripts/serve-static.py 4208', port: 4208, reuseExistingServer: false },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
