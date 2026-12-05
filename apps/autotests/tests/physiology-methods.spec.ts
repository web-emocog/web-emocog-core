import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({ status: 401, json: {} }));
});

for (const existing of [false, true]) {
  test(`the builder offers no physiology algorithm choice (${existing ? 'legacy draft' : 'new draft'})`, async ({ page, baseURL }) => {
    await page.goto(baseURL + '/apps/web/researcher.html?analyticsPreview=1#/overview');
    await page.evaluate(existing => {
      const w = window as any;
      w.setLang('en');
      if (existing) localStorage.setItem('emocog_my_experiments', JSON.stringify([{
        id: 'legacy-methods', title: 'Legacy', updatedAt: '2026-11-01T00:00:00Z', blocks: [], savedStep: 6,
        physiologyMethods: { heartRate: 'chrom', respiration: 'motion' },
        metadata: { title: 'Legacy', protocolId: 'legacy-methods' }
      }]));
      document.body.appendChild(w.ExperimentBuilderView({ startStep: 6,
        ...(existing ? { experimentId: 'legacy-methods' } : {}) }));
    }, existing);
    await expect(page.getByText('Extended POS is used', { exact: false })).toBeVisible();
    await expect(page.locator('#protocolHeartRateMethod, #protocolRespirationMethod')).toHaveCount(0);
    await page.locator('#saveDraftGlobalBtn').click();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('emocog_my_experiments') || '[]')
      .filter((row: any) => !row.physiologyMethods).length)).toBe(1);
  });
}
