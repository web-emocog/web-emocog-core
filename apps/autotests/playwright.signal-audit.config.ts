import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests', testMatch: /(?:signal-audit|head-guide|block-gaze-calibration)\.spec\.ts/,
  workers: 1, retries: 0, timeout: 45000, reporter: 'list', outputDir: 'test-results/signal-audit',
  use: { baseURL: 'http://127.0.0.1:4207', headless: true, trace: 'off', video: 'off', screenshot: 'off', permissions: [] },
  webServer: { command: 'python3 scripts/serve-static.py 4207', port: 4207, reuseExistingServer: false },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
