import { test, expect } from '@playwright/test';


test('test Login', async ({ browser }) => {
  let resolve: any

  const context = await browser.newContext({
    httpCredentials: {
      username: 'aisstguser',
      password: 'A1$T3mp'
    }
  });

  const page = await context.newPage();

  await page.goto('https://airselangor.com/?lang=en');

  await page.waitForLoadState();

  const modal = page.locator('.SiteIerpModal_carouselContentInner__fV0qu');
  if (await modal.isVisible()) {
    await page
      .locator('#modal-root')
      .getByRole('button')
      .first()
      .click({ delay: 2000 });
  }

  // Perform login
  await page.getByRole('button', { name: 'Login / Register' }).click();
  await page.getByRole('button', { name: 'Log In' }).click();
  await page.getByPlaceholder('Enter NRIC/passport/SSM no.').fill('980607565056');
  await page.getByPlaceholder('Enter password').fill('Tan199867@@@');
  await page.locator('.login_buttonWrapper__zivx3').click();
  await page.waitForLoadState('load');

  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Got it!' }).click();
 

  resolve();

});  