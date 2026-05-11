import { test, expect, Page, Locator } from '@playwright/test';
import constants from '../constants';
import { performLogin } from '../utils/playwright';
import {
  markTestStart,
  markTestEnd,
  sendReportEmail,
  perTestDurations,
  initEmailMarker,
} from '../utils/mailer';
import {
  recordTestResult,
  recordWarning,
  addErrorLog,
  sharedRunReport,
  testFlags,
} from '../utils/logger';

// ── Declarative test name → flag key mapping (single source of truth) ──
const TEST_FLAG_MAP: Record<string, string> = {
  'Profile Settings - Remove Water Account':
    'isProfileSettingsRemoveWaterAccountSuccess',
  Chatbot: 'isChatbotSuccess',
  'Inbox Management': 'isInboxManagementSuccess',
  'Water Info Navigation': 'isWaterInfoNavigationSuccess',
  'Water Account Management - Add Account':
    'isWaterAccountManagementAddAccountSuccess',
  'LCD Journey': 'isLCDJourneySuccess',
  'Pay Bills - Select Water Account': 'isPayBillsSelectWaterAccountSuccess',
  'Pay Bills - DuitNow Payment': 'isPayBillsDuitNowPaymentSuccess',
  'Pay Bills - Online Banking Payment': 'isPayBillsOnlineBankingPaymentSuccess',
  'Counter Appointment': 'isCounterAppointmentSuccess',
  'Submission Check': 'isSubmissionCheckSuccess',
};

// Initialize all flags to false upfront
Object.values(TEST_FLAG_MAP).forEach((flag) => {
  testFlags[flag] = false;
});

let siteInMaintenanceMode = false;
let maintenanceWindow = '';
let siteDown = false;

// ── Persist results to disk so they survive worker restarts ──
import fs from 'fs';
import path from 'path';

const RESULTS_DIR = path.join(process.cwd(), 'test-results');
const RESULTS_FILE = path.join(RESULTS_DIR, 'test-results.json');
const LOG_FILE = path.join(RESULTS_DIR, 'test-run.log');

// Ensure the directory exists
if (!fs.existsSync(RESULTS_DIR)) fs.mkdirSync(RESULTS_DIR, { recursive: true });

// Intercept console output and write to log file
const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

function appendLog(level: string, args: any[]) {
  const timestamp = new Date().toLocaleString('en-MY', {
    timeZone: 'Asia/Kuala_Lumpur',
  });
  const msg = args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '') // strip ANSI escape codes
    .trim();
  if (!msg) return; // skip empty lines
  try {
    fs.appendFileSync(LOG_FILE, `[${timestamp}] [${level}] ${msg}\n`);
  } catch {}
}

console.log = (...args: any[]) => {
  originalLog(...args);
  appendLog('INFO', args);
};
console.warn = (...args: any[]) => {
  originalWarn(...args);
  appendLog('WARN', args);
};
console.error = (...args: any[]) => {
  originalError(...args);
  appendLog('ERROR', args);
};

function loadPersistedResults(): void {
  if (!fs.existsSync(RESULTS_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
    // Restore flags from previous worker
    if (data.flags) {
      Object.entries(data.flags).forEach(([k, v]) => {
        testFlags[k] = v as boolean;
      });
    }
    // Restore error/warning logs (deduplicated)
    if (data.errorLog) {
      data.errorLog.forEach((e: string) => {
        if (!sharedRunReport.errorLog.includes(e))
          sharedRunReport.errorLog.push(e);
      });
    }
    if (data.warningLog) {
      data.warningLog.forEach((w: string) => {
        if (!sharedRunReport.warningLog.includes(w))
          sharedRunReport.warningLog.push(w);
      });
    }
    // Restore durations so the new worker knows how many tests already ran
    if (data.durations) {
      data.durations.forEach((d: { name: string; durationMs: number }) => {
        if (!perTestDurations.some((p) => p.name === d.name)) {
          perTestDurations.push(d);
        }
      });
    }
    console.log(
      `📥 Restored results from previous worker: ${Object.values(data.flags).filter(Boolean).length} passed, ${perTestDurations.length} durations`
    );
  } catch {}
}

function persistResults(): void {
  try {
    fs.writeFileSync(
      RESULTS_FILE,
      JSON.stringify({
        flags: { ...testFlags },
        errorLog: [...sharedRunReport.errorLog],
        warningLog: [...sharedRunReport.warningLog],
        durations: [...perTestDurations],
      })
    );
  } catch {}
}

function clearPersistedResults(): void {
  if (fs.existsSync(RESULTS_FILE)) fs.unlinkSync(RESULTS_FILE);
  if (fs.existsSync(LOG_FILE)) fs.unlinkSync(LOG_FILE);
}

// ── Helpers ──
const detectUnexpectedError = async (page: Page) => {
  const errorText = 'An unexpected error occurred. Please try again.';
  const visible = await page
    .getByText(errorText, { exact: true })
    .isVisible({ timeout: 2000 })
    .catch(() => false);
  if (visible) throw new Error(`Detected: "${errorText}"`);
};

// Translate raw Playwright errors into human-readable messages
function friendlyError(raw: string): string {
  // 1. Clean once
  const clean = raw
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/Call log:[\s\S]*/i, '')
    .trim();

  const TEXT = `['"]([^'"]+)['"]`;

  function extractLocator(text: string): string | null {
    const patterns = [
      new RegExp(`Locator:\\s*getByText\\(${TEXT}`, 'i'),
      new RegExp(
        `Locator:\\s*getByRole\\([^,]+,\\s*\\{\\s*name:\\s*${TEXT}`,
        'i'
      ),
      new RegExp(`Locator:\\s*getByLabel\\(${TEXT}`, 'i'),
      new RegExp(`Locator:\\s*getByPlaceholder\\(${TEXT}`, 'i'),
      new RegExp(`Locator:\\s*locator\\(${TEXT}`, 'i'),

      new RegExp(`getByText\\(${TEXT}`, 'i'),
      new RegExp(`getByRole\\([^,]+,\\s*\\{\\s*name:\\s*${TEXT}`, 'i'),
      new RegExp(`getByLabel\\(${TEXT}`, 'i'),
      new RegExp(`getByPlaceholder\\(${TEXT}`, 'i'),
      new RegExp(`locator\\(${TEXT}`, 'i'),
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return match[1];
    }

    return null;
  }

  // 2. Specific cases first

  if (/Step exceeded time limit/i.test(clean)) {
    const hint = clean.match(/—\s*(.+)/)?.[1] || '';
    const target = extractLocator(hint);

    if (target) return `Timed out waiting for: "${target}"`;

    return hint
      ? `Step exceeded time limit — ${hint.substring(0, 80)}`
      : 'Step exceeded time limit';
  }

  if (/strict mode violation.*resolved to \d+ elements/i.test(clean)) {
    return 'Multiple matching elements found (ambiguous selector)';
  }

  if (/expect\(.*\)\.toBeVisible/i.test(clean)) {
    const target = extractLocator(clean);
    return target
      ? `Expected element not visible: "${target}"`
      : 'Expected element not visible on page';
  }

  if (/expect\(.*\)\.toBeTruthy/i.test(clean)) {
    return 'Assertion failed — expected condition was not met';
  }

  if (/waiting for.*navigation/i.test(clean)) {
    return 'Page navigation timed out';
  }

  if (
    /waiting for (getByRole|getByText|getByLabel|getByPlaceholder|locator)/i.test(
      clean
    )
  ) {
    const target = extractLocator(clean);
    return target
      ? `Element not found: "${target}"`
      : 'Element not found on page';
  }

  if (/waitForSelector/i.test(clean)) {
    return 'Element did not appear in time';
  }

  if (/net::ERR_/i.test(clean)) {
    return 'Network error — page failed to load';
  }

  if (/Target closed/i.test(clean)) {
    return 'Browser tab closed unexpectedly';
  }

  if (/frame was detached/i.test(clean)) {
    return 'Page navigated away unexpectedly';
  }

  if (/Execution context was destroyed/i.test(clean)) {
    return 'Page reloaded or navigated during action';
  }

  if (/page\.goto.*timeout/i.test(clean)) {
    return 'Page took too long to load';
  }

  if (/Protocol error/i.test(clean)) {
    return 'Browser connection lost';
  }

  if (/browser has been closed/i.test(clean)) {
    return 'Browser was closed unexpectedly';
  }

  if (/context has been closed/i.test(clean)) {
    return 'Browser context was closed';
  }

  if (/Test ended/i.test(clean)) {
    return 'Test was interrupted';
  }

  if (/Unexpected error occurred/i.test(clean)) {
    return 'Application showed an unexpected error';
  }

  // 3. Fallback
  return clean.length <= 120 ? clean : clean.substring(0, 120) + '...';
}

const executeStep = async (
  stepName: string,
  stepFn: () => Promise<void>,
  page: Page,
  testInfo?: { timeout: number; duration: number }
): Promise<boolean> => {
  try {
    if (testInfo) {
      const remainingMs = Math.max(
        testInfo.timeout - testInfo.duration - 15000,
        5000
      );
      let lastAction = '';
      const consoleHandler = (msg: any) => {
        const text = msg.text?.() || '';
        if (text.includes('waiting for')) lastAction = text;
      };
      page.on('console', consoleHandler);

      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => {
          const hint = lastAction || `page URL: ${page.url()}`;
          reject(
            new Error(
              `Step exceeded time limit (${Math.round(remainingMs / 1000)}s) — ${hint}`
            )
          );
        }, remainingMs)
      );

      try {
        await Promise.race([stepFn(), timeoutPromise]);
      } finally {
        page.off('console', consoleHandler);
      }
    } else {
      await stepFn();
    }
    await detectUnexpectedError(page);
    console.log(`✅ ${stepName} completed`);
    recordTestResult(stepName, true);
    return true;
  } catch (error: any) {
    const raw = error.message || error.toString();
    const msg = friendlyError(raw);
    console.error(`❌ ${stepName} failed: ${msg}`);
    addErrorLog(stepName, msg);
    recordTestResult(stepName, false, msg);
    return false;
  }
};

async function resilientClick(page: Page, target: Locator) {
  const timeout = 10000;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await target.isVisible({ timeout: 500 })) {
        await target.scrollIntoViewIfNeeded();
        await target.click({ trial: true });
        await target.click();
        return;
      }
    } catch {}
    await page.evaluate(() => window.scrollBy(0, 400));
    await page.waitForTimeout(200);
  }
  throw new Error('Target element never became clickable');
}

const fetchWaterAccountDueDate = async (
  page: Page
): Promise<string | undefined> => {
  try {
    // Capture the actual bearer token from the page's cookies (most reliable source)
    const cookies = await page.context().cookies();
    const tokenCookie = cookies.find((c) => c.name === 'accesstoken_prod');
    const token = tokenCookie?.value || '';

    const timestamp = Date.now().toString();
    const transactionId = `${timestamp}-${Math.random().toString(36).substring(2, 11)}`;
    const response = await page.request.post(
      'https://api3.airselangor.com/wateraccount/v1/dashboardlist',
      {
        headers: {
          Authorization: token ? `Bearer ${token}` : '',
          language: 'en',
          timestamp,
          transactionid: transactionId,
          'Content-Type': 'application/json',
        },
        data: JSON.stringify({ limit: 10, offset: 0, isdashboard: true }),
        timeout: 10000,
      }
    );
    if (!response.ok()) {
      console.warn(`⚠️ Water account API returned status ${response.status()}`);
      return undefined;
    }
    const data = await response.json();
    const accounts: any[] =
      data?.data?.items ??
      data?.data?.accountList ??
      data?.data?.list ??
      data?.data?.waterAccounts ??
      (Array.isArray(data?.data) ? data.data : []);
    console.log(`📋 Water accounts (${accounts.length} found):`);
    accounts.forEach((a: any) => {
      const name = a.displayname ?? a.displayName ?? '-';
      const num = a.accountnumber ?? a.accountNo ?? a.accountNumber ?? '-';
      const due = a.duedate ?? a.dueDate ?? a.due_date ?? '-';
      console.log(`  • ${name} | ${num} | due: ${due}`);
    });
    const account = accounts.find(
      (a: any) =>
        String(
          a.accountnumber ??
            a.accountNo ??
            a.accountNumber ??
            a.refNo ??
            a.account_no
        ) === constants.TEST_ACCOUNT_NUMBER
    );
    if (!account) {
      console.warn(
        `⚠️ Account ${constants.TEST_ACCOUNT_NUMBER} not found in dashboard list`
      );
      return undefined;
    }
    const rawDue =
      account.duedate ??
      account.dueDate ??
      account.due_date ??
      account.billDueDate ??
      account.dueDay ??
      account.paymentDue ??
      account.paymentDueDate;
    if (rawDue == null) {
      console.warn(
        '⚠️ No due date field found in account data:',
        JSON.stringify(account)
      );
      return undefined;
    }
    // Strip time portion from ISO datetime (e.g. "2026-04-28T00:00:00" → "2026-04-28")
    const dateStr = String(rawDue).trim().split('T')[0];
    let day: string | undefined;
    if (/^\d{1,2}$/.test(dateStr)) {
      day = dateStr;
    } else if (/^\d{1,2}[\s\/\-]/.test(dateStr)) {
      day = dateStr.match(/^(\d{1,2})/)?.[1];
    } else {
      day = dateStr.match(/-(\d{1,2})$/)?.[1];
    }
    console.log(`✅ Water account due date: rawDue="${rawDue}" → day="${day}"`);
    return day;
  } catch (e: any) {
    const errMsg = (e?.message || String(e)).split('\n')[0]; // first line only, skip verbose call log
    console.warn(
      `⚠️ Water account API failed: ${errMsg} (will use regex fallback)`
    );
    return undefined;
  }
};

// ── Hooks ──

test.beforeAll(async ({ browser }) => {
  markTestStart();
  const isWorkerRestart = initEmailMarker(); // returns true if same run ID found

  if (isWorkerRestart) {
    // Load results from the previous worker that crashed
    loadPersistedResults();
  } else {
    // Fresh run — clean slate
    clearPersistedResults();
  }

  // Check maintenance mode via API (more reliable than DOM check)
  try {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const transactionId = `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
    const response = await fetch(
      'https://api3.airselangor.com/common/v1/maintenanceupdate',
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          language: 'en',
          timestamp: timestamp,
          transactionid: transactionId,
        },
        body: JSON.stringify({ source: '1' }),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (response.ok) {
      const data = await response.json();
      siteInMaintenanceMode = data?.data?.ismaintanance === true;
      if (siteInMaintenanceMode) {
        const formatToMYT = (iso: string | undefined | null) => {
          if (!iso) return 'unknown';
          const d = new Date(iso);
          if (isNaN(d.getTime())) return 'unknown';
          return d.toLocaleString('en-MY', {
            timeZone: 'Asia/Kuala_Lumpur',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
          });
        };
        const start = formatToMYT(data?.data?.startdatetime);
        const end = formatToMYT(data?.data?.enddatetime);
        maintenanceWindow = `${start} → ${end}`;
        console.warn(
          `⚠️ Site is in maintenance mode (${maintenanceWindow}) — all tests will be skipped`
        );
        Object.entries(TEST_FLAG_MAP).forEach(([, flag]) => {
          recordWarning(flag, 'Skipped — site under maintenance');
        });
      } else {
        console.log(
          '✅ Site is not in maintenance mode — proceeding with tests'
        );
      }
    } else {
      console.error(`❌ Maintenance API returned status ${response.status}`);
      throw new Error(`Maintenance API returned status ${response.status}`);
    }
  } catch (e: any) {
    const msg = e?.message || String(e);
    console.error(`❌ Could not check maintenance mode: ${msg}`);
    // API unreachable — something is wrong, fail all tests
    siteInMaintenanceMode = true;
    siteDown = true;
    Object.entries(TEST_FLAG_MAP).forEach(([, flag]) => {
      addErrorLog(flag, `Maintenance check failed: ${msg}`);
    });
  }

  // Probe the site with a real browser to verify it's accessible
  if (!siteInMaintenanceMode) {
    let siteAccessible = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        console.log(`🌐 Site probe attempt ${attempt + 1}...`);
        const ctx = await browser.newContext();
        const probePage = await ctx.newPage();
        await probePage.goto(constants.SITE_TO_TEST, { timeout: 30000 });
        await probePage.waitForLoadState('load', { timeout: 30000 });
        console.log('✅ Site is accessible');
        siteAccessible = true;
        await ctx.close();
        break;
      } catch (e: any) {
        console.warn(
          `⚠️ Site probe attempt ${attempt + 1} failed: ${e?.message?.split('\n')[0] || e}`
        );
      }
    }
    if (!siteAccessible) {
      console.error(
        '❌ Site is not accessible after 2 attempts — skipping all tests'
      );
      siteInMaintenanceMode = true;
      siteDown = true;
      Object.entries(TEST_FLAG_MAP).forEach(([, flag]) => {
        addErrorLog(flag, 'Site not accessible');
      });
    }
  }
});

test.beforeEach(async ({ page }, testInfo) => {
  // Skip all tests if maintenance mode
  if (siteInMaintenanceMode) {
    testInfo.skip(true, 'Site is in maintenance mode');
    return; // testInfo.skip throws, but just in case
  }

  try {
    await performLogin(page);
  } catch (err: any) {
    const raw = err?.message || String(err);
    const msg = friendlyError(raw.split('\n')[0]);
    console.error(`❌ Login failed for "${testInfo.title}": ${msg}`);
    const flagKey = TEST_FLAG_MAP[testInfo.title];
    if (flagKey) addErrorLog(flagKey, `Login/setup failed: ${msg}`);
  }
});

test.afterEach(async ({ page }, testInfo) => {
  const flagKey = TEST_FLAG_MAP[testInfo.title];
  const durationMs = testInfo.duration ?? 0;
  markTestEnd(testInfo.title, durationMs);

  if (!flagKey) return;

  if (testInfo.status === 'passed') {
    // Only mark true if no errors were logged for this flag during the test
    const hasErrors = sharedRunReport.errorLog.some((e) => e.includes(flagKey));
    if (!hasErrors) testFlags[flagKey] = true;
  } else if (testInfo.status === 'skipped') {
    // Maintenance mode — flag stays false, warning already recorded
  } else {
    // failed or timedOut
    testFlags[flagKey] = false;
    if (!sharedRunReport.errorLog.some((e) => e.includes(flagKey))) {
      addErrorLog(flagKey, `Test ${testInfo.status}`);
    }
  }

  console.log(`🏁 ${testInfo.title}: completed (${durationMs}ms)`);

  // Persist results to disk after every test so they survive worker crashes
  persistResults();

  // Only attempt logout if the test passed — if it failed/timed out,
  // the page is in a bad state and trying to logout risks exceeding
  // the global timeout which crashes the worker.
  if (testInfo.status !== 'passed') return;

  // Safe logout — hard 10s cap
  await Promise.race([
    (async () => {
      try {
        const profileBtn = page.getByRole('button', { name: 'Profile' });
        if (await profileBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await profileBtn.click();
          const logoutText = page.getByText('Log out');
          if (
            await logoutText.isVisible({ timeout: 3000 }).catch(() => false)
          ) {
            await logoutText.click();
            const confirmBtn = page.getByRole('button', { name: 'Log out' });
            if (
              await confirmBtn.isVisible({ timeout: 3000 }).catch(() => false)
            ) {
              await confirmBtn.click();
              await page.waitForTimeout(1000);
            }
          }
        }
      } catch {}
    })(),
    new Promise((resolve) => setTimeout(resolve, 10000)),
  ]);
});

test.afterAll(async () => {
  const expectedTestCount = Object.keys(TEST_FLAG_MAP).length; // 11
  const completedTestCount = perTestDurations.length;

  console.log(`📊 Tests completed: ${completedTestCount}/${expectedTestCount}`);

  // If not all tests have run AND not in maintenance mode, this is a mid-run afterAll (worker crash).
  // Persist results and let the next worker handle it.
  if (completedTestCount < expectedTestCount && !siteInMaintenanceMode) {
    persistResults();
    console.log(
      `⏳ Only ${completedTestCount}/${expectedTestCount} tests completed — deferring email to next worker`
    );
    return;
  }

  // All tests completed — send the email
  const hasErrors = sharedRunReport.errorLog.length > 0;
  const hasWarnings = sharedRunReport.warningLog.length > 0;
  const anyFailed = Object.values(testFlags).some((v) => v === false);

  let status: 'passed' | 'warning' | 'failed' = 'passed';
  if (hasErrors) status = 'failed';
  else if (hasWarnings || anyFailed) status = 'warning';
  // If all tests are false but only due to warnings (maintenance), it's warning not failed

  console.log(`📊 Final status: ${status}`);
  Object.entries(testFlags).forEach(([k, v]) =>
    console.log(`  ${k}: ${v ? '✅' : '❌'}`)
  );

  try {
    await sendReportEmail(
      status,
      sharedRunReport.errorLog,
      sharedRunReport.warningLog,
      testFlags,
      maintenanceWindow,
      siteDown
    );
  } catch (err) {
    console.error('❌ Failed to send email in afterAll:', err);
  }
});

// ── Tests ──

test('Profile Settings - Remove Water Account', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isProfileSettingsRemoveWaterAccountSuccess';

  await executeStep(
    flag,
    async () => {
      await page.waitForTimeout(3000);
      await page.getByRole('button', { name: 'Manage' }).click();
      await page.getByLabel('My water detailsRemove water').click();
      await page
        .locator('button')
        .filter({ hasText: 'Remove water account' })
        .click();

      const dueDay = await fetchWaterAccountDueDate(page);

      const targetRow = page.getByRole('row', {
        name: new RegExp(
          `Alex Test( Edit)? ${constants.TEST_ACCOUNT_NUMBER} ${dueDay ?? '\\d+'}`
        ),
      });

      if ((await targetRow.count()) > 0) {
        console.log('✅ Found water account row, proceeding with removal...');
        await targetRow.getByRole('cell').first().click();
        await page
          .locator('#payment-footer')
          .getByRole('button', { name: 'Remove water account' })
          .click();
        await page.getByRole('button', { name: 'Confirm' }).click();
        await page.getByRole('button', { name: 'Okay' }).click();
        await page.waitForTimeout(3000);
      } else {
        console.log(
          'ℹ️ No water account row found — nothing to remove (expected on first run)'
        );
      }
    },
    page,
    testInfo
  );
});

test('Chatbot', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isChatbotSuccess';

  await executeStep(
    flag,
    async () => {
      await page.waitForTimeout(3000);

      let yellowMessengerCDNWorking = false;
      let yellowAIHostWorking = false;
      let localScriptWorking = false;

      // 1. Check Yellow Messenger CDN
      try {
        const cdnResponse = await page
          .goto(
            'https://cdn.yellowmessenger.com/plugin/widget-v2/latest/dist/main.min.js',
            { waitUntil: 'domcontentloaded', timeout: 8000 }
          )
          .catch(() => null);
        yellowMessengerCDNWorking = cdnResponse?.status() === 200;
        console.log(
          `📋 Yellow Messenger CDN: ${yellowMessengerCDNWorking ? '✅ accessible' : '❌ not accessible'}`
        );
      } catch {}

      // Navigate back to the site (goBack may not work reliably after CDN check)
      await page.goto(constants.SITE_TO_TEST).catch(() => {});
      await page.waitForLoadState('domcontentloaded').catch(() => {});

      // 2. Check Yellow.ai host
      try {
        const hostResponse = await fetch('https://r3.cloud.yellow.ai', {
          method: 'HEAD',
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);
        yellowAIHostWorking = !!hostResponse?.ok;
        console.log(
          `📋 Yellow.ai host: ${yellowAIHostWorking ? '✅ accessible' : '❌ not accessible'}`
        );
      } catch {}

      // 3. Check local yellowai.js
      try {
        const localResponse = await fetch(
          'https://www.airselangor.com/scripts/yellowai.js',
          { method: 'HEAD', signal: AbortSignal.timeout(5000) }
        ).catch(() => null);
        localScriptWorking = !!localResponse?.ok;
        console.log(
          `📋 Local yellowai.js: ${localScriptWorking ? '✅ accessible' : '❌ not accessible'}`
        );
      } catch {}

      const chatbotServiceWorking =
        yellowMessengerCDNWorking && yellowAIHostWorking && localScriptWorking;

      if (!chatbotServiceWorking) {
        const issues = [];
        if (!yellowMessengerCDNWorking) issues.push('Yellow Messenger CDN');
        if (!yellowAIHostWorking) issues.push('Yellow.ai host server');
        if (!localScriptWorking) issues.push('Local yellowai.js script');
        recordWarning(flag, `Chatbot service issues: ${issues.join(', ')}`);
        recordTestResult(flag, true); // Pass with warning
        return;
      }

      // Check chatbot UI elements
      const chatbotImg = page.locator('img[alt="JOY bot icon"]');
      const ymDivBar = page.locator('#ymDivBar');
      const ymIframe = page.locator('iframe[name="ymIframe"]');
      const imgVisible = await chatbotImg
        .isVisible({ timeout: 3000 })
        .catch(() => false);
      const divBarVisible = await ymDivBar
        .isVisible({ timeout: 3000 })
        .catch(() => false);

      if (imgVisible || divBarVisible) {
        const targetElement = imgVisible ? chatbotImg : ymDivBar;
        await resilientClick(page, targetElement);
        const frame = await ymIframe.contentFrame();
        if (frame) {
          await frame.getByTestId('ym-home-button').click();
          await page.waitForTimeout(2000);
          await frame.getByTestId('ym-close-bot-button').click();
          await page.waitForTimeout(2000);
        }
      }
    },
    page,
    testInfo
  );
});

test('Inbox Management', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isInboxManagementSuccess';

  await executeStep(
    flag,
    async () => {
      await page.getByRole('button', { name: 'Profile' }).click();
      await page
        .locator('a.SiteHeader_accountDropdownNav__tbCA0[href="/dashboard"]')
        .click();
      // Close tutorial/modal if it appears
      const closeBtn = page.getByRole('button', { name: 'Close' });
      await closeBtn
        .waitFor({ state: 'visible', timeout: 10000 })
        .catch(() => {});
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
        console.log('✅ Closed tutorial/modal');
      }
      await page
        .getByRole('img', { name: 'Notification' })
        .click({ timeout: 10000 });
      await expect(page.getByText('Inbox')).toBeVisible({ timeout: 10000 });
      console.log('✅ Inbox panel opened');
      // Wait for inbox content to load (messages or mark-all button)
      await expect(
        page.getByRole('button', { name: 'Mark all as read' })
      ).toBeVisible({ timeout: 20000 });
      console.log('✅ Inbox content loaded');
      await page
        .getByRole('button', { name: 'Mark all as read' })
        .click({ timeout: 5000 });
      await page.mouse.click(50, 50);
    },
    page,
    testInfo
  );
});

test('Water Info Navigation', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isWaterInfoNavigationSuccess';

  await executeStep(
    flag,
    async () => {
      await page.getByText("What's Happening").click({ timeout: 5000 });
      await page
        .getByRole('link', { name: 'Water Info Stay informed' })
        .click({ timeout: 5000 });
      await page.context().grantPermissions(['geolocation'], {
        origin: 'https://www.airselangor.com',
      });
      await page.waitForTimeout(5000);

      const listItems = page.locator(
        'img.water-info_locationItemDetailRightIcon___c32N'
      );
      await listItems
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .catch(() => {});
      const itemCount = await listItems.count().catch(() => 0);
      console.log(`📊 Water disruption list: ${itemCount} items found`);

      if (itemCount === 0) {
        recordWarning(
          flag,
          'Water disruption list is empty or no disruptions found'
        );
        recordTestResult(flag, true); // Pass with warning
        return;
      }

      const firstItem = listItems.first();
      await firstItem.scrollIntoViewIfNeeded();
      await firstItem.evaluate((el) => (el as HTMLElement).click());
      await expect(page.getByText('Details')).toBeVisible({ timeout: 10000 });
      await page.locator('#page-modal-root i').first().click();
    },
    page,
    testInfo
  );
});

test('Water Account Management - Add Account', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const flag = 'isWaterAccountManagementAddAccountSuccess';

  await executeStep(
    flag,
    async () => {
      await page.getByRole('button', { name: 'Profile' }).click();
      await page
        .locator('a.SiteHeader_accountDropdownNav__tbCA0[href="/dashboard"]')
        .click();

      await page
        .getByRole('button', { name: 'Manage' })
        .waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Manage' }).click();
      await page.evaluate(() => window.scrollTo(0, 0));
      await page
        .getByRole('button', { name: 'Add water account' })
        .waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Add water account' }).click();

      await page.getByText('I am the non-account holder').click();
      await page.locator('#wateraccountno').fill(constants.TEST_ACCOUNT_NUMBER);
      await page
        .getByPlaceholder('Enter account display name')
        .fill(constants.TEST_ACCOUNT_NAME);
      await page.getByRole('button', { name: 'Continue' }).click();
      await page.waitForTimeout(3000);

      // Check if account already exists (from a previous run)
      const alreadyExists = await page
        .getByText(/this water account has/i)
        .isVisible({ timeout: 3000 })
        .catch(() => false);

      if (alreadyExists) {
        console.log(
          'ℹ️ Water account already exists — skipping add, proceeding to edit...'
        );
        // Navigate back to manage accounts
        await page.getByRole('button', { name: 'Profile' }).click();
        await page
          .locator('a.SiteHeader_accountDropdownNav__tbCA0[href="/dashboard"]')
          .click();
        await page
          .getByRole('button', { name: 'Manage' })
          .waitFor({ state: 'visible', timeout: 10000 });
        await page.getByRole('button', { name: 'Manage' }).click();
      } else {
        // Consent checkbox flow
        let clicked = false;
        const consentSelectors = [
          page.locator('span.Checkbox_checkbox__GFOZ0'),
          page.locator('label span').first(),
          page.getByText(/I have read and agree to/i),
          page.locator('input[type="checkbox"]'),
        ];

        for (let attempt = 0; attempt < 3 && !clicked; attempt++) {
          await page.waitForTimeout(attempt === 0 ? 3000 : 2000);
          console.log(`🔍 Consent checkbox attempt ${attempt + 1}...`);

          for (const el of consentSelectors) {
            try {
              if (await el.isVisible({ timeout: 3000 })) {
                console.log('✅ Found consent element, clicking...');
                await el.click();
                clicked = true;
                break;
              }
            } catch {}
          }

          if (!clicked && attempt < 2) {
            console.warn(
              `⚠️ Consent element not found on attempt ${attempt + 1}, retrying...`
            );
            await page.evaluate(() => window.scrollTo(0, 0));
          }
        }

        if (!clicked) {
          const bodyText = await page
            .locator('body')
            .innerText()
            .catch(() => '');
          console.error(
            '❌ Consent element not found. Page content (first 500 chars):',
            bodyText.substring(0, 500)
          );
          throw new Error('Consent checkbox not found after 3 attempts');
        }

        console.log('✅ Consent accepted, adding water account...');
        await page.getByRole('button', { name: 'Add water account' }).click();
        await expect(page.getByText('Water account(s) added')).toBeVisible();
        console.log('✅ Water account added successfully');
        await page.getByRole('button', { name: 'View water accounts' }).click();
        await page.waitForTimeout(3000);
      }

      // Edit display name — account may be named "Alex Test" or "Alex Test Edit" from previous runs
      const accountLink = page
        .getByText(constants.TEST_ACCOUNT_NAME, { exact: false })
        .first();
      await accountLink.waitFor({ state: 'visible', timeout: 15000 });
      console.log('✅ Found account in list, clicking...');
      await accountLink.click();
      await page.waitForTimeout(5000);
      await page.getByText('View all').click();
      await page.locator('#filterTab-Bill\\ issued').click();
      await page.locator('#filterTab-Payment\\ made').click();

      // Manage notices
      await page.getByRole('button', { name: 'Notices' }).click();
      await page.locator('.Button_button__s_u0_').first().click();
      await page
        .getByRole('button', { name: 'Edit display name' })
        .first()
        .click();
      await page
        .getByPlaceholder('Enter account display name')
        .fill(constants.TEST_ACCOUNT_EDIT_NAME);
      await page.getByRole('button', { name: 'Save' }).click();

      // Bill delivery methods
      await page.getByLabel('My water detailsView bill').click();
      await page
        .getByRole('button', { name: 'View bill delivery method', exact: true })
        .click();
      await page
        .locator('div')
        .filter({ hasText: /^Current bill delivery method$/ })
        .getByRole('link')
        .click();
      await page
        .locator('div')
        .filter({ hasText: /^e-Bil$/ })
        .first()
        .click();
      await page
        .locator('div')
        .filter({ hasText: /^Email$/ })
        .first()
        .click();
      await page.getByText('By submitting this').click();
      await page.getByRole('button', { name: 'Save' }).click();
      await page.getByRole('button', { name: 'Cancel' }).click();

      await page
        .locator('div')
        .filter({ hasText: /^WhatsApp$/ })
        .first()
        .click();
      await page.getByRole('button', { name: 'Save' }).click();
      await page.getByRole('button', { name: 'Cancel' }).click();
      await page
        .locator('div')
        .filter({ hasText: /^Non e-Bil$/ })
        .first()
        .click();
      await page
        .getByRole('button', { name: 'Continue with non e-Bil' })
        .click();
      await page.getByRole('button', { name: 'Save' }).click();
      await page.getByRole('button', { name: 'Cancel' }).click();
      await page.locator('.Button_button__s_u0_').first().click();
      await page.waitForTimeout(7000);

      await expect(
        page.getByText('Current bill delivery method')
      ).toBeVisible();
      await page.locator('.Button_button__s_u0_').first().click();
      await page.getByLabel('My water detailsView bill').click();
      await page.getByRole('button', { name: '12 months' }).click();
      await page.getByRole('button', { name: '6 months' }).click();
    },
    page,
    testInfo
  );
});

test('LCD Journey', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const flag = 'isLCDJourneySuccess';

  await executeStep(
    flag,
    async () => {
      await page.waitForTimeout(5000);
      await page.getByRole('button', { name: 'Profile' }).click();
      await page
        .getByRole('link', { name: 'icon-co2 0 kg CO2e saved' })
        .click();
      await page
        .getByRole('button', { name: 'Start your green journey' })
        .click();
      await expect(
        page.getByText('Carbon emission savings (CO2e)')
      ).toBeVisible();
      await page.locator('#page-modal-root i').first().click();
      await page
        .locator('#bottomSideNav')
        .getByRole('link', { name: 'Dashboard' })
        .click();
      await page.getByRole('button', { name: "Let's find out" }).click();
      await page.waitForTimeout(5000);

      // Skip button with retry
      let skipClicked = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const skipBtn = page.getByText('Skip');
          if (await skipBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await skipBtn.click();
            console.log('✅ Skip button clicked successfully');
            skipClicked = true;
            break;
          }
        } catch {
          console.warn(`⚠️ Attempt ${attempt + 1} to click Skip button failed`);
          await page.waitForTimeout(1000);
        }
      }
      if (!skipClicked) console.log('ℹ️ Skip button not found, continuing...');

      await page.waitForTimeout(3000);
      await page
        .getByRole('button', { name: 'Select a water account icon-down' })
        .click();
      await page.waitForTimeout(3000);

      const accountItem = page.locator(
        'button.Dropdown_dropdownListItem__S78S3 div.Dropdown_dropdownListItemRow__q1Ary > div',
        {
          hasText: `${constants.TEST_ACCOUNT_EDIT_NAME} - ${constants.TEST_ACCOUNT_NUMBER}`,
        }
      );
      const viewButton = page.locator(
        'button.Dropdown_dropdownListItem__S78S3 div.Dropdown_dropdownListItemRow__q1Ary > div',
        {
          hasText: `${constants.TEST_ACCOUNT_EDIT_NAME} - ${constants.TEST_ACCOUNT_NUMBER} (`,
        }
      );

      if (await viewButton.isVisible({ timeout: 2000 })) {
        await viewButton.click();
        await page.waitForTimeout(3000);
        await page
          .getByRole('button', { name: 'Begin the water-saving journey' })
          .click();
        await page.waitForTimeout(5000);
        await page.getByRole('button', { name: 'Next' }).click();
        await page.waitForTimeout(5000);
        await expect(
          page.getByRole('button', { name: 'Submit' })
        ).toBeVisible();
        await page.getByRole('button', { name: 'Submit' }).click();
        await page.waitForTimeout(5000);
        await expect(
          page.getByRole('button', { name: 'Submit' })
        ).toBeVisible();
        await page.getByRole('button', { name: 'Submit' }).click();
      } else if (await accountItem.isVisible({ timeout: 2000 })) {
        await accountItem.click();
        await page.waitForTimeout(3000);
        await page
          .getByRole('button', { name: 'Begin the water-saving journey' })
          .click();
      }

      await page.waitForTimeout(7000);
      // Wait for Monthly water usage with retry
      let monthlyUsageVisible = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        monthlyUsageVisible = await page
          .getByText('Monthly water usage', { exact: true })
          .isVisible({ timeout: 5000 })
          .catch(() => false);
        if (monthlyUsageVisible) break;
        console.warn(
          `⚠️ "Monthly water usage" not visible (attempt ${attempt + 1}), waiting...`
        );
        await page.waitForTimeout(3000);
      }
      if (!monthlyUsageVisible)
        throw new Error('"Monthly water usage" not visible after retries');

      // Additional LCD interactions
      await page
        .locator('i.Icon_icon__JS2ZC.landing_householdEdit__MuFCg')
        .click();
      await page.locator('#page-modal-root').getByRole('button').nth(2).click();
      await page.locator('#page-modal-root').getByRole('button').nth(2).click();
      await page.locator('#page-modal-root').getByRole('button').nth(1).click();
      await page.waitForTimeout(3000);

      await page.getByRole('button', { name: 'Next' }).click();
      await page.getByRole('button', { name: 'Submit' }).click();
      await page.waitForTimeout(3000);

      const accountDropdown = page.getByLabel(
        `${constants.TEST_ACCOUNT_EDIT_NAME}${constants.TEST_ACCOUNT_NUMBER} My`
      );
      if (
        !(await accountDropdown
          .isVisible({ timeout: 10000 })
          .catch(() => false))
      ) {
        throw new Error(
          `Account dropdown "${constants.TEST_ACCOUNT_EDIT_NAME}${constants.TEST_ACCOUNT_NUMBER} My" not found`
        );
      }
      await accountDropdown.click();

      const item1 = page.locator(
        'button.DropdownOptions_dropdownListItem__0Yz1p div',
        { hasText: 'chloe - 7964836851' }
      );
      await item1.first().waitFor({ state: 'visible' });
      await item1.first().scrollIntoViewIfNeeded();
      await item1.first().evaluate((el) => (el as HTMLElement).click());
      await page
        .locator('.Icon_icon__JS2ZC.LibPageModal_closeIcon__iX1Zi')
        .click();
    },
    page,
    testInfo
  );
});

test('Pay Bills - Select Water Account', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isPayBillsSelectWaterAccountSuccess';

  await executeStep(
    flag,
    async () => {
      await page.waitForTimeout(5000);
      await page.getByRole('button', { name: 'Profile' }).click();
      await page
        .locator('.dashboard_waterAccountsArrowIcon__DjdoW')
        .first()
        .click();
      await page.waitForTimeout(5000);

      const viewButton = page.getByRole('button', {
        name: 'View your water usage',
      });
      const setButton = page.getByRole('button', {
        name: 'Set an ideal water usage goal',
      });

      // Wait for water usage modal with retry
      let modalHandled = false;
      for (let attempt = 0; attempt < 3 && !modalHandled; attempt++) {
        if (await viewButton.isVisible({ timeout: 3000 }).catch(() => false)) {
          console.log('✅ "View your water usage" button found, clicking...');
          await viewButton.click();
          // Wait for modal close icon to appear then close it
          const closeIcon = page.locator('#page-modal-root i').first();
          await closeIcon.waitFor({ state: 'visible', timeout: 10000 });
          await closeIcon.click();
          console.log('✅ Modal closed');
          modalHandled = true;
        } else if (
          await setButton.isVisible({ timeout: 3000 }).catch(() => false)
        ) {
          console.log(
            '✅ "Set an ideal water usage goal" button found, clicking...'
          );
          await setButton.click();
          const closeIcon = page.locator('#page-modal-root i').first();
          await closeIcon.waitFor({ state: 'visible', timeout: 10000 });
          await closeIcon.click();
          console.log('✅ Modal closed');
          modalHandled = true;
        } else {
          console.warn(
            `⚠️ Neither button found (attempt ${attempt + 1}), waiting...`
          );
          await page.waitForTimeout(2000);
        }
      }
      if (!modalHandled) {
        throw new Error(
          'Neither "View your water usage" nor "Set an ideal water usage goal" button found after retries'
        );
      }
      await page.waitForTimeout(3000);
    },
    page,
    testInfo
  );
});

// Helper: select a bank from the payment dropdown (shared by DuitNow & Online Banking)
const selectBankFromList = async (
  page: Page,
  paymentMethod: number
): Promise<void> => {
  let bankName: string | undefined;
  let bankHandle: any = null;

  // Try API first
  try {
    // Capture fresh token from cookies
    const cookies = await page.context().cookies();
    const tokenCookie = cookies.find((c) => c.name === 'accesstoken_prod');
    const token = tokenCookie?.value || '';

    const timestamp = Date.now().toString();
    const transactionId = `${timestamp}-${Math.random().toString(36).substring(2, 11)}`;
    const response = await page.request.post(
      'https://api3.airselangor.com/payment/v1/banklist/get',
      {
        headers: {
          Authorization: token ? `Bearer ${token}` : '',
          language: 'en',
          timestamp,
          transactionid: transactionId,
          'Content-Type': 'application/json',
        },
        data: JSON.stringify({ Change: true, paymentmethod: paymentMethod }),
        timeout: 10000,
      }
    );
    if (response.ok()) {
      const data = await response.json();
      const banksArray = data.data?.banklist || [];
      console.log(
        `📋 Bank list API: ${banksArray.length} banks returned (paymentmethod=${paymentMethod})`
      );
      const onlineBank = banksArray.find((bank: any) => bank.isonline === true);
      if (onlineBank) {
        bankName = onlineBank.name;
        console.log(`✅ Found first online bank from API: ${bankName}`);
      } else {
        console.warn('⚠️ No online banks found in API response');
        console.log('📋 Full response:', JSON.stringify(data, null, 2));
      }
    } else {
      console.warn(`⚠️ Bank list API returned status ${response.status()}`);
    }
  } catch (e: any) {
    console.warn(`⚠️ Bank list API call failed: ${e?.message || e}`);
  }

  // Fallback: try known banks on page
  if (!bankName) {
    const fallbackBanks = [
      'Affin Bank (Personal)',
      'Affin Bank (Corporate)',
      'Public Bank',
      'Maybank',
      'CIMB',
    ];
    for (const fallback of fallbackBanks) {
      const h = await page.$(`button:has-text("${fallback}")`);
      if (h) {
        bankHandle = h;
        bankName = fallback;
        console.log(`✅ Using fallback bank: ${bankName}`);
        break;
      }
    }
  }

  // Last resort: first visible bank button
  if (!bankName) {
    const allBtns = await page.$$('button');
    for (const btn of allBtns) {
      const text = (await btn.textContent())?.trim();
      const isVis = await btn.isVisible().catch(() => false);
      if (isVis && text && text.length > 2 && text.length < 60) {
        bankHandle = btn;
        bankName = text;
        break;
      }
    }
  }

  if (!bankName) throw new Error('Could not find any available bank to click');

  const handle =
    bankHandle ||
    (await page.waitForSelector(`button:has-text("${bankName}")`, {
      timeout: 5000,
    }));
  if (!handle) throw new Error(`Bank button not found for: ${bankName}`);

  console.log(`✅ Clicking bank: ${bankName}`);
  await handle.evaluate((b: HTMLElement) => {
    b.scrollIntoView({ block: 'center' });
    b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    b.click();
  });
};

// Helper: navigate to pay bills and select account
const navigateToPayBills = async (page: Page) => {
  console.log('💳 Navigating to Pay Bills...');
  await page.waitForTimeout(5000);
  await page.getByRole('button', { name: 'Profile' }).click();
  await page
    .locator('.dashboard_waterAccountsArrowIcon__DjdoW')
    .first()
    .click();
  await page.getByText('Pay bills').click();
  console.log('💳 Selecting water account...');
  await page
    .getByRole('cell', {
      name: new RegExp(
        `${constants.TEST_ACCOUNT_EDIT_NAME} ${constants.TEST_ACCOUNT_NUMBER}`
      ),
    })
    .locator('label')
    .click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(
    page.getByRole('button', { name: 'Select payment method icon-down' })
  ).toBeVisible();
  console.log('✅ Pay Bills page loaded, payment method selection ready');
  await page.waitForTimeout(5000);
};

test('Pay Bills - DuitNow Payment', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const flag = 'isPayBillsDuitNowPaymentSuccess';

  await executeStep(
    flag,
    async () => {
      await navigateToPayBills(page);

      await page
        .getByRole('button', { name: 'Select payment method icon-down' })
        .click({ timeout: 5000 });
      await page.waitForTimeout(3000);

      // Wait for DuitNow button with retry
      let handleDuitNow = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        handleDuitNow = await page.$('button:has-text("DuitNow")');
        if (handleDuitNow) break;
        console.warn(
          `⚠️ DuitNow button not found (attempt ${attempt + 1}), waiting...`
        );
        await page.waitForTimeout(2000);
      }
      if (!handleDuitNow)
        throw new Error('DuitNow button not found after retries');
      await handleDuitNow.evaluate((b: HTMLElement) => {
        b.scrollIntoView({ block: 'center' });
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        b.click();
      });

      // Wait for Select bank button with retry
      let handleSelectBank = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        handleSelectBank = await page
          .waitForSelector('button:has-text("Select bank")', { timeout: 5000 })
          .catch(() => null);
        if (handleSelectBank) break;
        console.warn(
          `⚠️ Select bank button not found (attempt ${attempt + 1}), waiting...`
        );
        await page.waitForTimeout(2000);
      }
      if (!handleSelectBank)
        throw new Error('DuitNow: Select bank button not found after retries');
      await handleSelectBank.evaluate((b: HTMLElement) => {
        b.scrollIntoView({ block: 'center' });
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        b.click();
      });

      await page.waitForTimeout(5000);
      await selectBankFromList(page, 3);
    },
    page,
    testInfo
  );
});

test('Pay Bills - Online Banking Payment', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  const flag = 'isPayBillsOnlineBankingPaymentSuccess';

  await executeStep(
    flag,
    async () => {
      await navigateToPayBills(page);

      // Wait for Online banking button with retry
      let handle3 = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        handle3 = await page.$('button:has-text("Online banking")');
        if (handle3) break;
        console.warn(
          `⚠️ Online banking button not found (attempt ${attempt + 1}), waiting...`
        );
        await page.waitForTimeout(2000);
      }
      if (!handle3)
        throw new Error('Online banking button not found after retries');
      await handle3.evaluate((b: HTMLElement) => {
        b.scrollIntoView({ block: 'center' });
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        b.click();
      });

      // Wait for Select bank button with retry
      let handle08 = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        handle08 = await page
          .waitForSelector('button:has-text("Select bank")', { timeout: 5000 })
          .catch(() => null);
        if (handle08) break;
        console.warn(
          `⚠️ Select bank button not found (attempt ${attempt + 1}), waiting...`
        );
        await page.waitForTimeout(2000);
      }
      if (!handle08)
        throw new Error(
          'Online Banking: Select bank button not found after retries'
        );
      await handle08.evaluate((b: HTMLElement) => {
        b.scrollIntoView({ block: 'center' });
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        b.click();
      });

      await page.waitForTimeout(5000);
      await selectBankFromList(page, 1);
    },
    page,
    testInfo
  );
});

test('Counter Appointment', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isCounterAppointmentSuccess';

  await executeStep(
    flag,
    async () => {
      await expect(page.getByText('Services', { exact: true })).toBeVisible({
        timeout: 10000,
      });
      await page.getByText('Services', { exact: true }).click();
      await expect(page.getByText('Counter Appointment')).toBeVisible({
        timeout: 10000,
      });
      await page.getByText('Counter Appointment').click();
      await expect(
        page.getByRole('button', { name: 'Schedule now' })
      ).toBeVisible({ timeout: 10000 });
      await page.getByRole('button', { name: 'Schedule now' }).click();

      await page.waitForTimeout(1000);
      try {
        console.log('📍 Granting geolocation permission...');
        await page.context().grantPermissions(['geolocation'], {
          origin: 'https://cmi-stg.airselangor.com',
        });
        console.log('✅ Geolocation permission granted');
      } catch (e: any) {
        console.warn(`⚠️ Could not grant geolocation: ${e?.message}`);
      }

      // Wait for loading to finish
      try {
        await page
          .locator('[role="progressbar"], .spinner, .loading')
          .first()
          .waitFor({ state: 'hidden', timeout: 10000 })
          .catch(() => {});
      } catch {}
      await page.waitForTimeout(3000);

      // Wait for location list with retries
      let listLoaded = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          console.log(`🔍 Attempt ${attempt + 1} to load location list...`);
          await page.waitForSelector('.step-1_pageMapLocationsList__e_B3a', {
            timeout: 8000,
          });
          const locationItems = page.locator(
            '.step-1_pageMapLocationsList__e_B3a > div'
          );
          await locationItems
            .first()
            .waitFor({ state: 'visible', timeout: 5000 });
          const itemCount = await locationItems.count();
          console.log(`✅ Location list loaded with ${itemCount} items`);
          if (itemCount > 0) {
            listLoaded = true;
            break;
          }
        } catch (e: any) {
          console.warn(`❌ Attempt ${attempt + 1} failed: ${e?.message}`);
          if (attempt < 2) {
            await page.waitForTimeout(2000);
            await page.reload({ waitUntil: 'networkidle' }).catch(() => {});
            await page.waitForTimeout(3000);
          }
        }
      }

      if (!listLoaded) {
        recordWarning(
          flag,
          'Location list failed to load - may be geolocation or map service issue'
        );
        recordTestResult(flag, true); // Pass with warning
        return;
      }

      // Find and click gombak
      let clickSuccess = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const gombakLocation = page
            .locator('.step-1_pageMapLocationsList__e_B3a')
            .locator('div', { hasText: /gombak/i })
            .first();
          const isVisible = await gombakLocation.isVisible().catch(() => false);
          console.log(
            `📍 Gombak location visible: ${isVisible} (attempt ${attempt + 1})`
          );
          if (isVisible) {
            await gombakLocation.scrollIntoViewIfNeeded();
            await page.waitForTimeout(500);
            await gombakLocation.click();
            console.log('✅ Successfully clicked gombak location');
            clickSuccess = true;
            break;
          } else {
            const listContainer = page
              .locator('.step-1_pageMapLocationsList__e_B3a')
              .first();
            await listContainer.evaluate((el) => {
              el.scrollTop = el.scrollHeight;
            });
            await page.waitForTimeout(1000);
          }
        } catch {
          await page.waitForTimeout(1000);
        }
      }
      if (!clickSuccess)
        throw new Error('Failed to click gombak location after 3 attempts');

      await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible({
        timeout: 10000,
      });
      await page
        .locator('.Icon_icon__JS2ZC.LibPageModal_closeIcon__iX1Zi')
        .click();
      await page.getByRole('button', { name: 'Leave' }).click();
    },
    page,
    testInfo
  );
});

test('Submission Check', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const flag = 'isSubmissionCheckSuccess';

  await executeStep(
    flag,
    async () => {
      await page.getByRole('button', { name: 'Profile' }).click();
      await page
        .locator('#siteHeader')
        .getByRole('link', { name: 'Dashboard' })
        .click();
      await page
        .locator('div')
        .filter({ hasText: /^Submissions$/ })
        .click();

      const submissionTypes = [
        'Change of ownership',
        'Request for reconnection',
        'Counter appointment',
        'Close an account',
        'Request a refund',
      ];

      for (const type of submissionTypes) {
        await page.waitForTimeout(2000);
        console.log(`📋 Checking submission type: ${type}`);
        await page.getByRole('button', { name: type }).click();
        await page.waitForTimeout(3000);
        const viewButtons = await page
          .getByRole('button', { name: 'View' })
          .all();
        if (viewButtons.length > 0) {
          console.log(
            `  ✅ Found ${viewButtons.length} submission(s), viewing first...`
          );
          await viewButtons[0].click();
          await page.waitForSelector('#page-modal-root i');
          await page.locator('#page-modal-root i').first().click();
        } else {
          console.log(`  ℹ️ No submissions found for "${type}"`);
        }
      }
    },
    page,
    testInfo
  );
});
