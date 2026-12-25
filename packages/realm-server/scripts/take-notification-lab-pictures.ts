// Takes the pictures of the Notification Lab
// (`packages/experiments-realm/notification-lab/pictures/`) from a running
// app, so they show it as it is. Take them again when the bell, the panel or
// the toasts change.
//
//   HOST_URL=https://localhost:4200/ REALM_SERVER_URL=https://localhost:4201/ \
//   MATRIX_URL=http://localhost:8008/ MATRIX_USERNAME=maya MATRIX_PASSWORD=… \
//   node scripts/take-notification-lab-pictures.ts [name…]
//
// The app is built with NOTIFICATION_BELL and ONE_TOAST_AREA, and the realm
// server started with NOTIFICATIONS_ENABLED and NOTIFICATION_DEMO. Use a made-up
// account with nothing else in its notifications: the pictures are public.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer, { type ElementHandle, type Page } from 'puppeteer';

const HOST = required('HOST_URL');
const REALM_SERVER = required('REALM_SERVER_URL');
const MATRIX = required('MATRIX_URL');
const USERNAME = required('MATRIX_USERNAME');
const PASSWORD = required('MATRIX_PASSWORD');
const ONLY = process.argv.slice(2);
const FOLDER = join(
  import.meta.dirname,
  '../../experiments-realm/notification-lab/pictures',
);

const WORKSPACE = 'Neighborhood Newsletter';
const JSON_API = 'application/vnd.api+json';

function required(name: string): string {
  let value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface MatrixSession {
  access_token: string;
  device_id: string;
  user_id: string;
}

async function matrix(
  path: string,
  body: object,
  session?: MatrixSession,
  method = 'POST',
): Promise<any> {
  let response = await fetch(new URL(`_matrix/client/v3/${path}`, MATRIX), {
    method,
    headers: {
      'content-type': 'application/json',
      ...(session ? { authorization: `Bearer ${session.access_token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${path}: ${response.status} ${await response.text()}`);
  }
  return await response.json();
}

const signIn = (user: string, password: string): Promise<MatrixSession> =>
  matrix('login', {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user },
    password,
  });

async function realmServerToken(session: MatrixSession): Promise<string> {
  let openid = await matrix(
    `user/${encodeURIComponent(session.user_id)}/openid/request_token`,
    {},
    session,
  );
  let response = await fetch(new URL('_server-session', REALM_SERVER), {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify(openid),
  });
  return response.headers.get('authorization')!;
}

let session = await signIn(USERNAME, PASSWORD);
let token = await realmServerToken(session);

async function post(path: string, body: object, type = 'application/json') {
  return await fetch(new URL(path, REALM_SERVER), {
    method: 'POST',
    headers: { authorization: token, accept: type, 'content-type': type },
    body: JSON.stringify(body),
  });
}

async function send(...samples: string[]) {
  for (let sample of samples) {
    let response = await post('_live/notifications/_demo', { sample });
    if (!response.ok) {
      throw new Error(`the realm server sends no samples: ${response.status}`);
    }
  }
}

// It is there already the second time.
await post(
  '_create-realm',
  {
    data: {
      type: 'realm',
      attributes: { name: WORKSPACE, endpoint: 'newsletter' },
    },
  },
  JSON_API,
);

let browser = await puppeteer.launch({
  headless: true,
  acceptInsecureCerts: true,
  args: ['--no-sandbox'],
});

async function open(
  card: string,
  { width = 1280, height = 820, isMobile = false } = {},
): Promise<Page> {
  let context = await browser.createBrowserContext();
  let page = await context.newPage();
  await page.setViewport({
    width,
    height,
    deviceScaleFactor: 2,
    isMobile,
    hasTouch: isMobile,
  });
  await page.evaluateOnNewDocument((auth) => {
    // Pages of other origins have no storage to write to.
    try {
      window.localStorage.setItem('auth', JSON.stringify(auth));
    } catch {
      // not the app
    }
  }, session);
  let state = {
    stacks: [[{ id: card, format: 'isolated' }]],
    submode: 'interact',
    aiAssistantOpen: false,
  };
  let url = new URL(HOST);
  url.searchParams.set('operatorModeState', JSON.stringify(state));
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-notification-bell]', { timeout: 60_000 });
  await wait(4000);
  return page;
}

const newsletter = new URL(`${USERNAME}/newsletter/index`, REALM_SERVER).href;
const PANEL = '[role="region"][aria-label="Alerts"]';

async function openPanel(page: Page) {
  await page.click('[data-notification-bell]');
  await wait(1200);
}

async function around(
  page: Page,
  selector: string,
  margin = 16,
): Promise<Uint8Array> {
  let boxes = await Promise.all(
    (await page.$$(selector)).map((element: ElementHandle) =>
      element.boundingBox(),
    ),
  );
  let shown = boxes.flatMap((box) => box ?? []);
  let x = Math.max(0, Math.min(...shown.map((box) => box.x)) - margin);
  let y = Math.max(0, Math.min(...shown.map((box) => box.y)) - margin);
  let right = Math.max(...shown.map((box) => box.x + box.width)) + margin;
  let bottom = Math.max(...shown.map((box) => box.y + box.height)) + margin;
  let { width, height } = page.viewport()!;
  return await page.screenshot({
    clip: {
      x,
      y,
      width: Math.min(right, width) - x,
      height: Math.min(bottom, height) - y,
    },
  });
}

// Several pictures of the app, side by side in one.
async function together(pictures: Uint8Array[]): Promise<Uint8Array> {
  let page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 400, deviceScaleFactor: 2 });
  await page.setContent(
    `<div style="display:inline-flex;gap:24px">${pictures
      .map(
        (picture) =>
          `<img style="zoom:0.5" src="data:image/png;base64,${Buffer.from(picture).toString('base64')}">`,
      )
      .join('')}</div>`,
  );
  await wait(300);
  let row = (await page.$('div'))!;
  let taken = await row.screenshot({ omitBackground: true });
  await page.close();
  return taken;
}

const PICTURES: Record<string, () => Promise<Uint8Array>> = {
  async bell() {
    let page = await open(newsletter);
    let bells: Uint8Array[] = [];
    for (let samples of [['needs-you', 'approval'], ['urgent']]) {
      if (bells.length === 0) {
        bells.push(await around(page, '[data-notification-bell]', 10));
      }
      await send(...samples);
      await wait(1500);
      bells.push(await around(page, '[data-notification-bell]', 10));
    }
    return await together(bells);
  },
  async panel() {
    await send('several');
    let page = await open(newsletter);
    await openPanel(page);
    return await page.screenshot({
      clip: { x: 0, y: 0, width: 1280, height: 500 },
    });
  },
  async row() {
    await send('urgent');
    let page = await open(newsletter);
    await openPanel(page);
    return await around(
      page,
      `${PANEL} article:has([aria-expanded="true"])`,
      8,
    );
  },
  async resolved() {
    await send('needs-you');
    let page = await open(newsletter);
    await openPanel(page);
    await page.click(`${PANEL} article button[aria-label^="Dismiss"]`);
    await wait(800);
    await page.click(`${PANEL} button[aria-label="More"]`);
    await wait(500);
    await page.evaluate(() => {
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent?.includes('Resolved ('))!
        .click();
    });
    await wait(800);
    await page.click(`${PANEL} article button[aria-expanded="false"]`);
    await wait(500);
    await page.mouse.move(400, 600);
    await wait(300);
    // The one just dismissed, without the earlier ones below it.
    return await around(
      page,
      `${PANEL} header, ${PANEL} article:has([aria-expanded="true"])`,
      8,
    );
  },
  async toasts() {
    let page = await open(newsletter);
    // The browser refuses the copy, so the app says it failed.
    await page.evaluate(() => {
      let refuse = async () => {
        throw new Error('refused');
      };
      Clipboard.prototype.writeText = refuse;
      Clipboard.prototype.write = refuse;
    });
    await page.click('[data-stack-card] button[aria-label="Options"]');
    await wait(600);
    await page.evaluate(() => {
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent?.includes('Copy as Markdown'))!
        .click();
    });
    await page.waitForSelector('[data-toast-area] [role="alert"]', {
      timeout: 15_000,
    });
    await send('urgent');
    await wait(1500);
    return await around(page, '[data-toast-area]');
  },
  async dot() {
    let bot = await signIn('aibot', process.env.AIBOT_PASSWORD ?? 'pass');
    let { room_id: room } = await matrix(
      'createRoom',
      { name: 'Newsletter ideas', invite: [bot.user_id] },
      session,
    );
    await matrix(`join/${room}`, {}, bot);
    let page = await open(newsletter);
    await matrix(
      `rooms/${room}/send/m.room.message/${Date.now()}`,
      {
        msgtype: 'app.boxel.message',
        body: 'Here are three ideas for the next issue.',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
      },
      bot,
      'PUT',
    );
    await page.waitForSelector('[data-assistant-unseen-reply]', {
      timeout: 15_000,
    });
    await wait(500);
    return await around(page, '[data-assistant-unseen-reply]', 40);
  },
  async phone() {
    await send('several');
    let page = await open(newsletter, {
      width: 390,
      height: 720,
      isMobile: true,
    });
    await openPanel(page);
    return await page.screenshot();
  },
  async card() {
    await send('needs-you', 'worse');
    let { threads } = await (
      await fetch(new URL('_live/notifications', REALM_SERVER), {
        headers: { authorization: token, accept: 'application/json' },
      })
    ).json();
    let { id } = threads.find((thread: any) => thread.threadKey === 'demo:key');
    // Its card follows about a second behind, and is then indexed.
    await wait(8000);
    let page = await open(
      new URL(`${USERNAME}/notifications/Notification/${id}`, REALM_SERVER)
        .href,
    );
    await wait(3000);
    return await page.screenshot({
      clip: { x: 0, y: 0, width: 1280, height: 700 },
    });
  },
};

mkdirSync(FOLDER, { recursive: true });
for (let [name, take] of Object.entries(PICTURES)) {
  if (ONLY.length > 0 && !ONLY.includes(name)) {
    continue;
  }
  await send('clear');
  try {
    writeFileSync(join(FOLDER, `${name}.png`), await take());
    console.log(`took ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`could not take ${name}: ${error}`);
  }
}
await browser.close();
