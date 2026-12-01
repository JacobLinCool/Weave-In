import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const [origin, output, mode] = process.argv.slice(2);
if (!origin || !output || !['before', 'after'].includes(mode) || !process.env.PLAYWRIGHT_MODULE) {
  throw new Error('Usage: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node verify-captions-browser.mjs http://127.0.0.1:8789 /evidence before|after');
}
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const results = [];
const status = (page) => page.locator('.caption-status');
const waitText = (page, selector, text) => page.locator(selector).filter({ hasText: text }).first().waitFor();
const focused = (page) => page.evaluate(() => ({
  tag: document.activeElement?.tagName,
  label: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim().slice(0, 80),
  focusVisible: document.activeElement?.matches(':focus-visible'),
}));
const layout = (page) => page.evaluate(() => {
  const bounds = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height, clippedText: el.scrollWidth > el.clientWidth };
  };
  return {
    viewport: [innerWidth, innerHeight], documentWidth: document.documentElement.scrollWidth,
    caption: bounds('.caption-status'), label: bounds('.caption-status > span'),
    controls: bounds('.meeting-controls'), tiles: bounds('.video-grid'),
    tileColumns: getComputedStyle(document.querySelector('.video-grid')).gridTemplateColumns.split(' ').length,
  };
});

async function participant(viewport, mobile = false) {
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
    permissions: ['camera', 'microphone'],
  });
  context.setDefaultTimeout(9_000);
  let unavailable = false;
  let gate;
  let tokenRequests = 0;
  const service = [];
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/ice-servers') {
      return route.fulfill({ json: { ok: true, expiresAt: Date.now() + 86_400_000, iceServers: [
        { urls: 'turn:127.0.0.1:9', username: 'test', credential: 'test' },
      ] } });
    }
    if (url.pathname === '/api/transcription-token') {
      tokenRequests += 1;
      if (gate) {
        gate.started.resolve();
        await gate.response.promise;
      }
      return unavailable ? route.fulfill({ status: 503, json: { code: 'TOKEN_SERVICE_UNAVAILABLE' } }) :
        route.fulfill({ json: { provider: 'gemini', token: 'synthetic-caption-fixture' } });
    }
    return route.continue();
  });
  await context.routeWebSocket(/generativelanguage\.googleapis\.com/, (socket) => {
    service.push(socket);
    socket.onMessage((raw) => {
      if (JSON.parse(raw).setup) socket.send(JSON.stringify({ setupComplete: {} }));
    });
  });
  await context.addInitScript(() => {
    localStorage.setItem('weave-in:settings', JSON.stringify({
      captionsEnabled: false, languageCodes: [], mode: 'VERBATIM',
    }));
    const ws = window.WebSocket;
    window.__roomConnections = [];
    window.WebSocket = class extends ws {
      constructor(url, ...args) {
        super(url, ...args);
        if (new URL(url).pathname.endsWith('/connect')) window.__roomConnections.push(this);
      }
    };
    const OriginalPeerConnection = window.RTCPeerConnection;
    window.__roomChannels = [];
    window.RTCPeerConnection = class extends OriginalPeerConnection {
      constructor(...args) {
        super(...args);
        this.addEventListener('datachannel', ({ channel }) => window.__roomChannels.push(channel));
      }
      createDataChannel(...args) {
        const channel = super.createDataChannel(...args);
        window.__roomChannels.push(channel);
        return channel;
      }
    };
    window.__measure = { live: [], shifts: [], tasks: [] };
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__measure.shifts.push(entry.value);
    }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) window.__measure.tasks.push(entry.duration);
    }).observe({ type: 'longtask', buffered: true });
    const seen = new WeakMap();
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')) {
        const text = el.textContent.trim();
        if (!text || seen.get(el) === text) continue;
        seen.set(el, text);
        window.__measure.live.push({ at: Math.round(performance.now()), text, class: el.className });
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  return {
    context, page, service, errors, fail: value => { unavailable = value; },
    hold: () => {
      gate = { started: Promise.withResolvers(), response: Promise.withResolvers() };
      return gate.started.promise;
    },
    release: () => { gate?.response.resolve(); gate = null; },
    requestCount: () => tokenRequests,
  };
}

async function toggleFromSettings(page) {
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await settings.focus();
  await page.keyboard.press('Enter');
  const entry = await focused(page);
  await page.keyboard.press('Shift+Tab');
  const wrap = await focused(page);
  await page.keyboard.press('Escape');
  const escape = await focused(page);
  await settings.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const toggle = await focused(page);
  await page.keyboard.press('Space');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  return { entry, wrap, escape, toggle, done: await focused(page) };
}

function send(participant, text, final = false) {
  const field = final ? 'inputTranscription' : 'interimInputTranscription';
  participant.service.at(-1).send(JSON.stringify({ serverContent: { [field]: { text } } }));
}

async function journey(width, height) {
  const guest = await participant({ width, height }, width < 600);
  const host = await participant({ width: 1440, height: 900 });
  const { page } = guest;
  const row = { width, height };
  try {
    await host.page.goto(origin);
    await host.page.getByRole('textbox', { name: 'Display name' }).fill('Mika Test');
    await host.page.getByRole('button', { name: 'Create a room', exact: true }).click();
    await status(host.page).waitFor();
    await page.goto(host.page.url());
    const field = page.getByRole('textbox', { name: 'Display name' });
    await field.waitFor();
    row.inviteFocus = await focused(page);
    await page.keyboard.type('Jun Test');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const joined = performance.now();
    await page.keyboard.press('Enter');
    await status(page).waitFor();
    row.joinMs = Math.round(performance.now() - joined);
    row.joinFocus = await focused(page);
    row.disabled = await status(page).innerText();
    row.tokenRequestsWhileDisabled = guest.requestCount();
    await guest.context.grantPermissions(['camera', 'microphone']);
    guest.hold();
    const activated = performance.now();
    row.settingsFocus = await toggleFromSettings(page);
    await page.waitForTimeout(200);
    row.awaitingToken = await status(page).innerText();
    guest.release();
    await waitText(page, '.caption-status', 'Captions on');
    row.enableMs = Math.round(performance.now() - activated);
    await host.page.getByText('Jun Test', { exact: true }).first().waitFor();
    const beforeInterims = await page.evaluate(() => window.__measure.live.length);
    for (const text of ['We', 'We can', 'We can check']) {
      send(guest, text);
      await waitText(page, '[data-testid="tile-caption"]', text);
      await waitText(host.page, '[data-testid="tile-caption"]', text);
    }
    row.interimLive = await page.evaluate(index => window.__measure.live.slice(index), beforeInterims);
    const sent = performance.now();
    send(guest, 'We can check the demo.', true);
    await waitText(host.page, '[data-testid="tile-caption"]', 'We can check the demo.');
    row.remoteCaptionMs = Math.round(performance.now() - sent);
    send(guest, 'I will bring the notes.', true);
    await waitText(page, '[data-testid="tile-caption"]', 'I will bring the notes.');
    await page.waitForTimeout(1_150);
    row.captionLive = (await page.evaluate(() => window.__measure.live)).filter(entry =>
      /We can check the demo\.|I will bring the notes\./.test(entry.text));
    await page.screenshot({ path: `${output}/${width}-captions.png` });
    row.normalLayout = await layout(page);

    send(guest, 'This partial will be cleared.');
    await waitText(page, '[data-testid="tile-caption"]', 'This partial will be cleared.');
    const recoveryStart = performance.now();
    await guest.service.at(-1).close({ code: 1011, reason: 'Synthetic disruption' });
    await page.waitForFunction(() => document.querySelector('.caption-status').textContent !== 'Captions on');
    row.speechRecovery = await status(page).innerText();
    row.staleInterimDuringReconnect = await page.getByTestId('tile-caption')
      .filter({ hasText: 'This partial will be cleared.' }).count();
    row.speechRecoveryLayout = await layout(page);
    await page.screenshot({ path: `${output}/${width}-captions-reconnecting.png` });
    await waitText(page, '.caption-status', 'Captions on');
    row.speechReconnectMs = Math.round(performance.now() - recoveryStart);

    const focusTarget = page.getByRole('button', { name: 'Settings', exact: true });
    await focusTarget.focus();
    const oldChannelCount = await page.evaluate(() => window.__roomChannels.length);
    const started = performance.now();
    await page.evaluate(() => window.__roomConnections.at(-1).close(4000, 'Synthetic signaling disruption'));
    await waitText(page, 'main', 'Reconnecting automatically');
    row.roomRecovery = (await page.locator('.room-connection, .error-notice').allTextContents()).join(' ').trim();
    await page.screenshot({ path: `${output}/${width}-room-reconnecting.png` });
    await page.waitForFunction(() => !document.querySelector('main').textContent.includes('Reconnecting automatically'));
    row.roomReconnectMs = Math.round(performance.now() - started);
    row.recoveryFocus = await focused(page);
    await page.waitForFunction(() => {
      const connections = window.__roomConnections;
      return connections.length >= 2 && new URL(connections[0].url).searchParams.get('peerId') ===
        new URL(connections.at(-1).url).searchParams.get('peerId');
    });
    await page.getByRole('tab', { name: 'Transcript' }).click();
    const history = page.getByTestId('transcript-list');
    assert.equal(await history.getByText('We can check the demo.', { exact: true }).count(), 1);
    assert.equal(await history.getByText('I will bring the notes.', { exact: true }).count(), 1);
    await host.page.getByRole('tab', { name: 'Transcript' }).click();
    await page.waitForFunction(previous => window.__roomChannels.slice(previous)
      .some(channel => channel.readyState === 'open'), oldChannelCount);
    send(guest, 'We are back in the room.', true);
    await host.page.getByTestId('transcript-list').getByText('We are back in the room.', { exact: true }).waitFor();
    assert.equal(await host.page.getByTestId('transcript-list').getByText('We can check the demo.', { exact: true }).count(), 1);

    await toggleFromSettings(page);
    await waitText(page, '.caption-status', 'Captions off');
    guest.fail(true);
    await toggleFromSettings(page);
    await waitText(page, '.caption-status', 'Captions unavailable');
    row.unavailable = (await page.locator('.caption-status, .caption-problem, .error-notice').allTextContents()).join(' ').trim();
    row.unavailableLayout = await layout(page);
    await page.screenshot({ path: `${output}/${width}-unavailable.png` });
    const { shifts, tasks } = await page.evaluate(() => window.__measure);
    row.sumNonInputLayoutShifts = Number(shifts.reduce((sum, value) => sum + value, 0).toFixed(4));
    row.longTasksMs = tasks;
    if (mode === 'after') {
      guest.fail(false);
      await page.getByRole('button', { name: 'Retry captions' }).focus();
      await page.keyboard.press('Enter');
      row.retryFocus = await focused(page);
      await waitText(page, '.caption-status', 'Captions on');
      await host.page.getByRole('button', { name: 'Captions', exact: true }).click();
      await waitText(host.page, '.caption-status', 'Captions on');
      send(host, 'I can see the notes.', true);
      await history.getByText('I can see the notes.', { exact: true }).waitFor();
      assert.match(await history.getByText('I can see the notes.', { exact: true }).locator('..').innerText(), /Mika Test/);
      const captions = page.getByRole('button', { name: 'Captions', exact: true });
      assert.equal(await captions.getAttribute('aria-pressed'), 'true');
      await page.keyboard.press('Space');
      await waitText(page, '.caption-status', 'Captions off');
      const pendingRequest = guest.hold();
      const requestCount = guest.requestCount();
      const request = page.waitForRequest(entry => entry.url().endsWith('/api/transcription-token'));
      await page.keyboard.press('Space');
      await waitText(page, '.caption-status', 'Captions starting');
      await request;
      await pendingRequest;
      assert.equal(guest.requestCount(), requestCount + 1);
      await page.keyboard.press('Space');
      guest.release();
      await page.waitForTimeout(300);
      assert.equal((await status(page).innerText()).trim(), 'Captions off');
      assert.equal(await captions.getAttribute('aria-pressed'), 'false');
      row.directToggleAndCancellation = true;
      assert.deepEqual(row.interimLive, []);
      assert.equal(row.captionLive.length, 1);
      assert.match(row.captionLive[0].text, /Jun Test.*We can check the demo.*I will bring the notes/);
      assert.equal(row.joinFocus.tag, 'H1');
      assert.equal(row.settingsFocus.wrap.label, 'Done');
      assert.equal(row.settingsFocus.escape.label, 'Settings');
      assert.equal(row.settingsFocus.done.label, 'Settings');
      assert.equal(row.recoveryFocus.label, 'Settings');
      assert.equal(row.retryFocus.label, 'Captions');
      assert.match(row.speechRecovery, /Captions reconnecting/);
      assert.equal(row.staleInterimDuringReconnect, 0);
      assert.match(row.roomRecovery, /Room connection interrupted/);
      assert.match(row.unavailable, /no provider is configured/);
      assert.equal(row.tokenRequestsWhileDisabled, 0);
      assert.match(row.awaitingToken, /Captions starting/);
      for (const snapshot of [row.normalLayout, row.speechRecoveryLayout, row.unavailableLayout]) {
        assert.equal(snapshot.documentWidth, width);
        assert.equal(snapshot.label.clippedText, false);
        assert.ok(snapshot.caption.x + snapshot.caption.width <= width);
        assert.ok(snapshot.caption.height >= 44);
        assert.equal(snapshot.controls.clippedText, false);
        assert.equal(snapshot.tileColumns, width < 600 ? 1 : 2);
        assert.equal(snapshot.tiles.height, row.normalLayout.tiles.height);
      }
    }
    row.liveRegions = (await page.evaluate(() => window.__measure.live)).filter(entry => !entry.class.includes('timer'));
    row.pageErrors = [...guest.errors, ...host.errors];
    assert.deepEqual(row.pageErrors, []);
  } finally {
    results.push(row);
    guest.release();
    await guest.context.close();
    await host.context.close();
  }
}
try {
  for (const [width, height] of [[1440, 900], [390, 844], [320, 700]]) await journey(width, height);
} finally {
  await browser.close();
  await writeFile(`${output}/results.json`, JSON.stringify({ mode, browser: browser.version(), results }, null, 2) + '\n');
}
