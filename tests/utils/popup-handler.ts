import { Page } from '@playwright/test';

export async function handlePopups(page: Page) {

  // small buffer for dynamic UI rendering
  await page.waitForTimeout(1000);

  // =========================
  // COOKIE BANNER
  // =========================
  const cookieClose = page.locator('#cookiesBanner button:has-text("Close")');

  await cookieClose
    .first()
    .click({ force: true, timeout: 3000 })
    .catch(() => {});

  // =========================
  // MODAL POPUP
  // =========================
  const modalClose = page.locator('#modal-root button:has-text("Close")');

  await modalClose
    .first()
    .click({ force: true, timeout: 3000 })
    .catch(() => {});
}