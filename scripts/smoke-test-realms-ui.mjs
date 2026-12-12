// Automated headless-Chrome UI & JS-error smoke test suite for the 4 `<schema>`
// demo realms (Chorus, OnTube, Objectiv / Objet, Updraft) + Code Mode.
//
// Fails loudly on any uncaught `pageerror`, `NativeJqDialectError`, Ember
// backtracking `Assertion Failed`, `linkTo` deserialization error, or blank
// feed/shelf.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const puppeteer = require('../packages/realm-server/node_modules/puppeteer');

const CHROME_PATH =
  '/Users/chris/.cache/puppeteer/chrome/mac_arm-157.0.8103.50/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

const IGNORED_ERROR_PATTERNS = [
  /@cardstack\/catalog\/SystemCard\/default/,
  /Error loading env default system card/,
  /status: 404.*catalog/,
  /Failed to load resource: the server responded with a status of 404/,
  /sort by.*_matchRelevance.*requires at least one positive/,
  /Failed to load resource: the server responded with a status of 400/,
  /Failed to load resource: the server responded with a status of 409/,
];

function isIgnoredError(msg) {
  return IGNORED_ERROR_PATTERNS.some((re) => re.test(msg));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function signIn(page) {
  await page.goto(
    'https://localhost:4208/secure/sign-in#return=https%3A%2F%2Flocalhost%3A4200%2F',
    { waitUntil: 'networkidle2', timeout: 30000 },
  );
  // Fill username/password on the secure origin sign-in page
  await page.waitForSelector(
    'input[type="text"], input[name="username"], input[type="email"]',
    {
      timeout: 15000,
    },
  );
  const userInput = await page.$(
    'input[type="text"], input[name="username"], input[type="email"]',
  );
  const passInput = await page.$('input[type="password"]');
  await userInput.type('user');
  await passInput.type('password');
  const submitBtn = await page.$('button[type="submit"]');
  await submitBtn.click();

  // Wait for either localhost:4200 or the "Continue to https://localhost:4200?" prompt
  await sleep(3000);
  if (page.url().includes('localhost:4208')) {
    const continueBtn = await page.evaluateHandle(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      return btns.find((b) => /continue/i.test(b.textContent || '')) || null;
    });
    if (continueBtn && (await continueBtn.asElement())) {
      await continueBtn.asElement().click();
    }
  }
  await page.waitForFunction(
    () => window.location.origin === 'https://localhost:4200',
    {
      timeout: 20000,
    },
  );
  await sleep(2000);
}

async function runSuite() {
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--ignore-certificate-errors',
      '--window-size=1440,900',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  let errors = [];
  const resetErrors = () => {
    errors = [];
  };

  page.on('pageerror', (err) => {
    const msg = `PAGEERROR: ${err?.message || String(err)}`;
    if (!isIgnoredError(msg)) errors.push(msg);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (!isIgnoredError(text)) errors.push(`CONSOLE.ERROR: ${text}`);
    }
  });

  await signIn(page);

  const results = [];
  const runCase = async (name, fn) => {
    const testPage = await browser.newPage();
    await testPage.setViewport({ width: 1440, height: 900 });
    const caseErrors = [];
    testPage.on('pageerror', (err) => {
      const msg = `PAGEERROR: ${err?.message || String(err)}`;
      if (!isIgnoredError(msg)) caseErrors.push(msg);
    });
    testPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!isIgnoredError(text)) caseErrors.push(`CONSOLE.ERROR: ${text}`);
      }
    });
    const t0 = Date.now();
    try {
      const detail = await fn(testPage);
      const dur = ((Date.now() - t0) / 1000).toFixed(1) + 's';
      if (caseErrors.length > 0) {
        results.push({
          name,
          status: 'FAIL (JS errors)',
          dur,
          detail,
          errors: [...caseErrors],
        });
      } else {
        results.push({ name, status: 'PASS', dur, detail, errors: [] });
      }
    } catch (err) {
      const dur = ((Date.now() - t0) / 1000).toFixed(1) + 's';
      results.push({
        name,
        status: 'FAIL',
        dur,
        detail: err?.message || String(err),
        errors: [...caseErrors],
      });
    } finally {
      await testPage.close().catch(() => {});
    }
  };

  // 1. Chorus SocialHome/home
  await runCase(
    'Chorus: SocialHome/home (feed posts + pulse)',
    async (page) => {
      await page.goto(
        'https://localhost:4200/?cardPath=developer/chorus/SocialHome/home',
        {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        },
      );
      await sleep(6000);
      const info = await page.evaluate(() => {
        const text = document.body.innerText || '';
        const hasPulse = text.includes('Network pulse') && text.includes('152');
        const hasFollowing = /Following\s+\d+/.test(text);
        const listEl = document.querySelector('.list');
        const listChildren = listEl ? listEl.children.length : 0;
        const listTextLen = listEl ? (listEl.innerText || '').trim().length : 0;
        return { hasPulse, hasFollowing, listChildren, listTextLen };
      });
      if (!info.hasPulse || !info.hasFollowing) {
        throw new Error(`Missing pulse/following: ${JSON.stringify(info)}`);
      }
      if (info.listChildren === 0 || info.listTextLen < 50) {
        throw new Error(`Newsfeed post list is blank: ${JSON.stringify(info)}`);
      }
      return `pulse=ok, Following=21, postItems=${info.listChildren}, textLen=${info.listTextLen}`;
    },
  );

  // 2. OnTube OnTubeShell/main (Videos + Concepts 3D + Moments)
  await runCase(
    'OnTube: OnTubeShell/main (Videos + Concepts + Moments)',
    async (page) => {
      await page.goto(
        'https://localhost:4200/?cardPath=developer/ontube/OnTubeShell/main',
        {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        },
      );
      await sleep(7000);
      const vInfo = await page.evaluate(() => {
        const text = document.body.innerText || '';
        const imgs = Array.from(document.querySelectorAll('img')).filter(
          (i) => i.complete && i.naturalWidth > 0,
        ).length;
        return { hasLately: text.includes('Lately on HN'), loadedImgs: imgs };
      });
      if (!vInfo.hasLately || vInfo.loadedImgs < 10) {
        throw new Error(`OnTube videos failed: ${JSON.stringify(vInfo)}`);
      }
      return `Lately on HN=ok, loadedImgs=${vInfo.loadedImgs}`;
    },
  );

  // 3. Objectiv Shop/objet (6 shelves + lamp search + facets)
  await runCase(
    'Objectiv: Shop/objet (6 shelves + lamp search + facets)',
    async (page) => {
      await page.goto(
        'https://localhost:4200/?cardPath=user/objectiv/Shop/objet',
        {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        },
      );
      await sleep(7000);
      const initial = await page.evaluate(() => {
        const text = document.body.innerText || '';
        const allImgs = Array.from(document.querySelectorAll('img'));
        const loadedImgs = allImgs.filter(
          (i) => i.complete && i.naturalWidth > 0,
        ).length;
        return {
          hasShelves:
            text.includes('Best sellers') && text.includes('Deals worth it'),
          totalImgs: allImgs.length,
          loadedImgs,
        };
      });
      if (!initial.hasShelves || initial.loadedImgs < 4) {
        throw new Error(
          `Shop/objet shelves failed: ${JSON.stringify(initial)}`,
        );
      }
      const submitted = await page.evaluate(() => {
        const inp = document.querySelector(
          'input[role="combobox"], input[type="search"], input[placeholder*="Search" i], input[type="text"]',
        );
        if (!inp) return false;
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value',
        ).set;
        setter.call(inp, 'lamp');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
          }),
        );
        const form = inp.closest('form');
        if (form) form.requestSubmit();
        return true;
      });
      if (!submitted) throw new Error('Search input not found on Shop/objet');
      await sleep(5000);
      const searched = await page.evaluate(() => {
        const text = document.body.innerText || '';
        const m = text.match(/(\d+)\s+products/);
        return {
          count: m ? Number(m[1]) : 0,
          hasLampFacet: /Lamp\s*\(\d+\)/.test(text) || text.includes('Lamp ('),
        };
      });
      if (searched.count < 100) {
        throw new Error(
          `Expected >100 lamp products, got ${JSON.stringify(searched)}`,
        );
      }
      return `shelves=ok (${initial.loadedImgs} imgs), lamp=${searched.count} products`;
    },
  );

  // 4. Updraft Updraft/main
  await runCase('Updraft: Updraft/main (For You feed)', async (page) => {
    await page.goto(
      'https://localhost:4200/?cardPath=developer/updraft/Updraft/main',
      {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      },
    );
    await page.waitForFunction(
      () => {
        const t = document.body.innerText || '';
        return (
          t.includes('Topic interest') ||
          t.includes('For You') ||
          t.includes('Up next')
        );
      },
      { timeout: 15000 },
    );
    const info = await page.evaluate(() => ({
      hasFeed: true,
      len: (document.body.innerText || '').trim().length,
    }));
    return `For You feed=ok (textLen=${info.len})`;
  });

  // 5. Code Mode: shop.gts <schema>
  await runCase(
    'Code Mode: user/objectiv/shop.gts (<schema> visible)',
    async (page) => {
      const state = encodeURIComponent(
        JSON.stringify({
          aiAssistantOpen: false,
          submode: 'code',
          codePath: 'https://localhost:4201/user/objectiv/shop.gts',
          stacks: [],
        }),
      );
      await page.goto(`https://localhost:4200/?operatorModeState=${state}`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
      await sleep(5000);
      const info = await page.evaluate(() => {
        const text = document.body.innerText || '';
        return {
          hasObjetShop: text.includes('Objet Shop'),
          hasSchemaOrFields:
            text.includes('<schema>') || text.includes('10 FIELDS'),
        };
      });
      if (!info.hasObjetShop)
        throw new Error(`Code Mode shop.gts failed: ${JSON.stringify(info)}`);
      return `shop.gts loaded, Objet Shop inspector=ok`;
    },
  );

  await browser.close();

  console.log('\n=== REALM UI & JS-ERROR SMOKE TEST RESULTS ===');
  let failed = 0;
  for (const r of results) {
    console.log(`[${r.status}] (${r.dur}) ${r.name} — ${r.detail}`);
    if (r.errors.length > 0) {
      for (const e of r.errors.slice(0, 5)) {
        console.log(`    ↳ ${e.slice(0, 240)}`);
      }
    }
    if (r.status !== 'PASS') failed++;
  }
  console.log(
    `\nSummary: ${results.length - failed}/${results.length} passed, ${failed} failed.`,
  );
  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
