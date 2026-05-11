import { test, expect } from '@playwright/test';
import { handlePopups } from './utils/popup-handler';

test('LOGIN_001 - valid credentials should login successfully', async ({ page }) => {

  // Open website
  await page.goto('https://www.airselangor.com/?lang=en', {
    waitUntil: 'domcontentloaded'
  });

  // wait for dynamic rendering
  await page.waitForTimeout(2000);

  // close popups
  await handlePopups(page);

  // wait until page stabilizes
  await page.waitForLoadState('networkidle');

  // =========================
  // STEP 1: CLICK LOGIN BUTTON
  // =========================
  await page.getByRole('button', { name: /login/i }).click({
  force: true,
  timeout: 10000
});

await page.mouse.wheel(0, 1500);

await page.waitForTimeout(1000);

await page.getByRole('button', { name: 'Log in' }).click({
  force: true,
  timeout: 10000
});

// getByRole('textbox', { name: 'Enter NRIC/passport/SSM no.' })
await page.getByRole('textbox', { name: /nric|passport/i }).fill('990907105982');
await page.getByRole('textbox', { name: /password/i }).fill('Alia-airsel99');

await page.locator('#pageModalScrollContainer')
  .getByRole('button', { name: 'Log in' })
  .click();

// await Promise.all([
//   page.waitForURL(/dashboard/, { timeout: 15000 }),
//   page.click('button[type="submit"]')
// ]);

  // =========================
  // ASSERTION
  // =========================
await expect(page).toHaveURL(/dashboard/);

});