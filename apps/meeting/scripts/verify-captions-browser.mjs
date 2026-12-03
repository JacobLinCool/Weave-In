import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [origin, output, mode, landingOption] = process.argv.slice(2);
const viewportTrace = mode?.startsWith('viewport-trace-');
const viewportTabs = viewportTrace || mode?.startsWith('viewport-tabs-');
const expectViewportFixes = viewportTabs && mode.endsWith('-after');
const setupRetry = viewportTabs || mode?.startsWith('setup-retry-');
const expectSetupRetryFixes = viewportTabs || mode === 'setup-retry-after';
const followup = setupRetry || mode?.startsWith('followup-');
const expectFollowupFixes = expectSetupRetryFixes || mode === 'setup-retry-before' || mode === 'followup-after';
if (!origin || !output || !/^(?:(?:followup|setup-retry|viewport-tabs|viewport-trace)-)?(?:before|after)$/.test(mode ?? '') || !process.env.PLAYWRIGHT_MODULE || (landingOption && landingOption !== '--prerendered-landing')) {
  throw new Error('Usage: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node verify-captions-browser.mjs http://127.0.0.1:8789 /evidence [followup-|setup-retry-|viewport-tabs-|viewport-trace-]before|after [--prerendered-landing]');
}
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
let prerenderedLanding;
if (landingOption === '--prerendered-landing') {
  const { runnerImport } = await import('vite');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { module } = await runnerImport('/src/prerender.tsx', { root, configFile: false, logLevel: 'warn' });
  prerenderedLanding = module.renderPublicPages().landing;
}
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  executablePath: process.env.PLAYWRIGHT_EXECUTABLE,
});
const results = [];
const status = (page) => page.locator('.caption-status');
const waitText = (page, selector, text) => page.locator(selector).filter({ hasText: text }).first().waitFor();
const focused = (page) => page.evaluate(() => ({
  tag: document.activeElement?.tagName,
  label: document.activeElement?.getAttribute('aria-label') ??
    document.getElementById(document.activeElement?.getAttribute('aria-labelledby') ?? '')?.textContent?.trim() ??
    document.activeElement?.textContent?.trim().slice(0, 80),
  focusVisible: document.activeElement?.matches(':focus-visible'),
}));
async function tabTo(page, target, key = 'Tab') {
  for (let presses = 0; presses < 50; presses++) {
    if (await target.count() === 1 && await target.evaluate(el => el === document.activeElement)) return presses;
    await page.keyboard.press(key);
  }
  throw new Error(`Could not reach ${target} with the keyboard`);
}
const layout = (page) => page.evaluate(() => {
  const bounds = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height, clippedText: el.scrollWidth > el.clientWidth };
  };
  const overlap = (selector) => {
    const notice = document.querySelector(selector)?.getBoundingClientRect();
    if (!notice || notice.width <= 1) return 0;
    return [...document.querySelectorAll('.video-tile, .side-panel__tabs')].reduce((area, item) => {
      const rect = item.getBoundingClientRect();
      return area + Math.max(0, Math.min(notice.right, rect.right) - Math.max(notice.left, rect.left)) *
        Math.max(0, Math.min(notice.bottom, rect.bottom) - Math.max(notice.top, rect.top));
    }, 0);
  };
  return {
    viewport: [innerWidth, innerHeight], documentWidth: document.documentElement.scrollWidth,
    caption: bounds('.caption-status'), label: bounds('.caption-status > span'),
    controls: bounds('.meeting-controls'), tiles: bounds('.video-grid'),
    tileColumns: getComputedStyle(document.querySelector('.video-grid')).gridTemplateColumns.split(' ').length,
    stageDocumentY: document.querySelector('.video-grid').getBoundingClientRect().y + scrollY,
    captionNoticeOverlapPx2: Math.round(overlap('.caption-problem')),
    roomNoticeOverlapPx2: Math.round(overlap('.room-connection')),
  };
});

async function captureViewport(page, row, state) {
  const snapshot = await page.evaluate((state) => {
    window.__measure.marks.push({ name: state, at: performance.now() });
    window.scrollTo(0, 0);
    document.querySelector('.meeting-shell').scrollTop = 0;
    const bounds = el => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return { left, top, right, bottom, hit: el.contains(hit) };
    };
    const selector = '.caption-status, .room-connection, #caption-problem-detail, .caption-problem button, .meeting-controls, .side-panel__tabs, .side-panel__tabs button';
    const controls = [...document.querySelectorAll(selector)].map(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = bounds(el);
      const clipsVertically = getComputedStyle(el).overflowY !== 'visible';
      return {
        label: el.textContent.trim(), ...box,
        clipped: (clipsVertically && el.scrollHeight > el.clientHeight + 1) || el.scrollWidth > el.clientWidth + 1 ||
          [...range.getClientRects()].some(r => r.left < box.left - 1 || r.right > box.right + 1 ||
            (clipsVertically && (r.top < box.top - 1 || r.bottom > box.bottom + 1))),
      };
    });
    const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const notices = [...document.querySelectorAll('.caption-problem, .room-connection')].map(bounds);
    const stage = bounds(document.querySelector('.video-grid'));
    const tabs = bounds(document.querySelector('.side-panel__tabs'));
    return {
      scrollY, width: innerWidth, height: innerHeight, stage, tabs, controls,
      overlaps: notices.some(notice => overlap(notice, stage) || overlap(notice, tabs)) ||
        (notices.length === 2 && overlap(notices[0], notices[1])),
    };
  }, state);
  row.viewports[state] = snapshot;
  await page.screenshot({ path: `${output}/${row.width}-viewport-${state}.png` });
  if (viewportTabs ? expectViewportFixes : expectSetupRetryFixes) {
    assert.equal(snapshot.scrollY, 0, state);
    assert.equal(snapshot.overlaps, false, state);
    if (state !== 'translated-both-notices') {
      assert.equal(snapshot.stage.top, row.viewports.disabled.stage.top, state);
      assert.equal(snapshot.stage.bottom, row.viewports.disabled.stage.bottom, state);
    }
    for (const control of snapshot.controls) {
      const name = `${row.width} ${state}: ${control.label}`;
      assert.equal(control.clipped, false, name);
      assert.equal(control.hit, true, name);
      assert.ok(control.top >= 0 && control.bottom <= snapshot.height, name);
      assert.ok(control.left >= 0 && control.right <= snapshot.width, name);
    }
    if (viewportTabs) {
      assert.ok(snapshot.stage.bottom - snapshot.stage.top >= 280, state);
      assert.equal(snapshot.controls.filter(control => control.label && control.bottom - control.top >= 44 &&
        control.top === snapshot.tabs.top).length, 4, state);
    }
  }
}

async function participant(viewport, mobile = false) {
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
    permissions: ['camera', 'microphone'],
  });
  context.setDefaultTimeout(9_000);
  let unavailable = false;
  let gate;
  let roomGate;
  let tokenRequests = 0;
  const tokenResponses = [];
  const observedResponses = new Map();
  const plannedAttempts = [];
  const pendingSetups = [];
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
      const number = tokenRequests;
      const attempt = plannedAttempts.shift();
      const status = attempt?.token ?? (unavailable ? 503 : 200);
      if (attempt) {
        attempt.trace.push({ atMs: attempt.elapsed(), attempt: attempt.index, tokenStatus: status });
        if (status === 200) pendingSetups.push(attempt);
      }
      await (status !== 200 ? route.fulfill({ status, json: { code: 'TOKEN_SERVICE_UNAVAILABLE' } }) :
        route.fulfill({ json: { provider: 'gemini', token: 'synthetic-caption-fixture' } }));
      tokenResponses.push({ number, status });
      observedResponses.get(number)?.(status);
      observedResponses.delete(number);
      return;
    }
    return route.continue();
  });
  await context.routeWebSocket(/generativelanguage\.googleapis\.com/, (socket) => {
    service.push(socket);
    socket.onMessage((raw) => {
      if (!JSON.parse(raw).setup) return;
      const attempt = pendingSetups.shift();
      if (attempt?.setup === 401) {
        socket.send(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'Synthetic credential rejected' } }));
      } else if (attempt?.setup !== 'stall') {
        socket.send(JSON.stringify({ setupComplete: {} }));
      }
      if (attempt) {
        attempt.trace.push({ atMs: attempt.elapsed(), attempt: attempt.index, setup: attempt.setup });
        attempt.done.resolve();
      }
    });
  });
  if (followup) {
    await context.routeWebSocket(/\/api\/rooms\/[^/]+\/connect/, async socket => {
      if (roomGate) await roomGate.promise;
      socket.connectToServer();
    });
  }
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
    window.__measure = { live: [], shifts: [], tasks: [], marks: [], shiftEntries: [] };
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) window.__measure.shifts.push(entry.value);
        window.__measure.shiftEntries.push({
          at: entry.startTime, value: entry.value, input: entry.hadRecentInput,
          sources: entry.sources.map(({ node, previousRect, currentRect }) => ({
            node: node instanceof Element ? `${node.localName}${node.id ? `#${node.id}` : ''}.${[...node.classList].join('.')}` : node?.nodeName,
            from: previousRect.toJSON(), to: currentRect.toJSON(),
          })),
        });
      }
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
    context, page, service, errors, tokenResponses, fail: value => { unavailable = value; },
    hold: () => {
      gate = { started: Promise.withResolvers(), response: Promise.withResolvers() };
      return gate.started.promise;
    },
    release: () => { gate?.response.resolve(); gate = null; },
    requestCount: () => tokenRequests,
    planAttempts: (attempts, trace, elapsed) => {
      const entries = attempts.map(([token, setup], index) => ({ token, setup, index: index + 1, trace, elapsed, done: Promise.withResolvers() }));
      plannedAttempts.push(...entries);
      return entries.at(-1).done.promise;
    },
    afterResponse: number => new Promise((resolve, reject) => {
      observedResponses.set(number, resolve);
      AbortSignal.timeout(45_000).addEventListener('abort', () => {
        if (observedResponses.delete(number)) reject(new Error(`Token response ${number} did not arrive`));
      }, { once: true });
    }),
    holdRoom: () => { roomGate = Promise.withResolvers(); },
    releaseRoom: () => { roomGate?.resolve(); roomGate = null; },
  };
}

async function toggleFromSettings(page) {
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  const tabsToSettings = followup ? await tabTo(page, settings) : null;
  if (!followup) await settings.focus();
  await page.keyboard.press('Enter');
  const entry = await focused(page);
  await page.keyboard.press('Shift+Tab');
  const wrap = await focused(page);
  await page.keyboard.press('Escape');
  const escape = await focused(page);
  if (!followup) await settings.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const toggle = await focused(page);
  await page.keyboard.press('Space');
  const doneButton = page.getByRole('button', { name: 'Done', exact: true });
  const tabsToDone = followup ? await tabTo(page, doneButton, 'Shift+Tab') : null;
  if (followup) await page.keyboard.press('Enter');
  else await doneButton.click();
  return { entry, wrap, escape, toggle, tabsToSettings, tabsToDone, done: await focused(page) };
}

function send(participant, text, final = false) {
  const field = final ? 'inputTranscription' : 'interimInputTranscription';
  participant.service.at(-1).send(JSON.stringify({ serverContent: { [field]: { text } } }));
}

const tabGeometry = page => page.evaluate(() => {
  const measure = el => {
    const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    // Native scrolling can round the focused panel's fractional edge to a whole pixel.
    const rounding = el.matches('.side-panel__content') ? 1 : 0;
    return {
      label: el.getAttribute('aria-label') ?? (el.matches('button') ? el.textContent.trim() : el.className),
      left, top, right, bottom,
      inViewport: width > 0 && height > 0 && left >= -rounding && top >= -rounding &&
        right <= innerWidth + rounding && bottom <= innerHeight + rounding,
      hit: el.contains(hit),
    };
  };
  const meeting = '.video-tile, .room-header button, .meeting-controls button, .side-panel__tabs, .side-panel__tabs button';
  const active = document.activeElement;
  const focus = measure(active);
  const style = getComputedStyle(active);
  const outlineWidth = parseFloat(style.outlineWidth);
  const outlineEdge = outlineWidth + parseFloat(style.outlineOffset);
  const outlineInViewport = style.outlineStyle !== 'none' && outlineWidth > 0 &&
    focus.left >= outlineEdge && focus.top >= outlineEdge &&
    focus.right + outlineEdge <= innerWidth && focus.bottom + outlineEdge <= innerHeight;
  return {
    scrollY, shellScroll: document.querySelector('.meeting-shell').scrollTop,
    meeting: [...document.querySelectorAll(meeting)].map(measure),
    focus: { ...focus, outlineInViewport },
  };
});

function assertFocusInViewport(snapshot, action) {
  assert.equal(snapshot.focus.inViewport, true, `${action}: focused target is in the viewport`);
  assert.equal(snapshot.focus.hit, true, `${action}: focused target is unobstructed`);
  assert.equal(snapshot.focus.outlineInViewport, true, `${action}: focus outline is in the viewport`);
}

async function verifyTabKeys(page, row) {
  const room = page.getByRole('tab', { name: 'Room', exact: true });
  await tabTo(page, room);
  const initial = row.initialTabGeometry = await tabGeometry(page);
  const steps = row.tabKeys = [];
  const shortPhone = row.width <= 640 && row.height <= 740;
  const assertMeetingInViewport = (snapshot, action) => {
    const message = `${row.width} ${action}`;
    const scroll = snapshot.scrollY + snapshot.shellScroll;
    assert.equal(scroll, 0, message);
    for (const [index, element] of snapshot.meeting.entries()) {
      const before = initial.meeting[index];
      assert.equal(element.top + scroll, before.top + initial.scrollY + initial.shellScroll, message);
      assert.equal(element.bottom - element.top, before.bottom - before.top, message);
      assert.ok(element.inViewport && element.hit, `${message}: ${element.label} is visible`);
    }
  };
  const assertMuseIntroVisible = async () => {
    if (!shortPhone) return;
    const intro = page.getByRole('tabpanel', { name: /^Muse/ }).getByRole('heading', { name: 'Muse', exact: true });
    const box = await intro.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= row.height, 'Muse heading is visible immediately');
  };
  for (const [key, name] of [
    ['ArrowLeft', 'Muse'], ['ArrowRight', 'Room'], ['End', 'Muse'], ['Home', 'Room'],
    ['ArrowRight', 'Transcript'], ['Shift+ArrowLeft', 'Transcript'],
  ]) {
    await page.keyboard.press(key);
    const tab = page.getByRole('tab', { name: new RegExp(`^${name}`) });
    const selected = page.getByRole('tab', { selected: true });
    const panel = page.getByRole('tabpanel', { name: new RegExp(`^${name}`) });
    const isFocused = await tab.evaluate(el => el === document.activeElement);
    if (key === 'ArrowLeft' && isFocused) {
      await page.screenshot({ path: `${output}/${row.width}-keyboard-muse.png` });
    }
    const step = { key, expected: name, focus: await focused(page), selected: await selected.innerText(), geometry: await tabGeometry(page) };
    steps.push(step);
    if (!expectViewportFixes) continue;
    assertMeetingInViewport(step.geometry, key);
    assertFocusInViewport(step.geometry, key);
    assert.equal(isFocused, true, key);
    if (name === 'Muse') await assertMuseIntroVisible();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    assert.equal(await page.getByRole('tab').locator('xpath=self::*[@tabindex="0"]').count(), 1);
    assert.equal(step.focus.focusVisible, true);
    assert.equal(await tab.getAttribute('aria-controls'), await panel.getAttribute('id'));
    assert.equal(await panel.getAttribute('aria-labelledby'), await tab.getAttribute('id'));
  }
  if (!expectViewportFixes) return;

  const muse = page.getByRole('tab', { name: /^Muse/ });
  const pointer = row.width < 600 ? 'tap' : 'click';
  await muse[pointer]();
  assert.equal(await muse.getAttribute('aria-selected'), 'true');
  assertMeetingInViewport(await tabGeometry(page), pointer);
  await assertMuseIntroVisible();
  // Navigate back through the tablist with the keyboard so the panel receives
  // native Tab focus, even on platforms where tapping a button doesn't focus it.
  await tabTo(page, muse);
  await page.keyboard.press('Home');
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  const panel = page.getByRole('tabpanel', { name: /^Muse/ });
  assert.equal(await panel.evaluate(el => el === document.activeElement), true);
  assert.equal((await focused(page)).focusVisible, true);
  const panelFocus = await tabGeometry(page);
  assertFocusInViewport(panelFocus, 'Tab to Muse panel');
  const settings = panel.getByRole('button', { name: 'Muse settings' });
  await tabTo(page, settings);
  const actionFocus = await tabGeometry(page);
  assertFocusInViewport(actionFocus, 'Tab to Muse settings');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await settings.evaluate(el => el === document.activeElement), true);
  assert.equal(await muse.getAttribute('aria-selected'), 'true');
  await tabTo(page, panel, 'Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await muse.evaluate(el => el === document.activeElement), true);
  const returnFocus = await tabGeometry(page);
  assertFocusInViewport(returnFocus, 'Shift+Tab to Muse');
  row.museFocus = { panel: panelFocus.focus, action: actionFocus.focus, returnTab: returnFocus.focus };

  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Tab');
  assert.equal(await page.getByRole('tabpanel', { name: /^Transcript/ }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.getByRole('tab', { name: /^Transcript/ }).evaluate(el => el === document.activeElement), true);
}

const journeyPerformance = (peer) => peer.evaluate(() => {
  const { shifts, tasks, marks, shiftEntries } = window.__measure;
  return { sumNonInputLayoutShifts: Number(shifts.reduce((sum, value) => sum + value, 0).toFixed(4)), longTasksMs: tasks, marks, shiftEntries };
});

async function openInvitation(page, url) {
  if (!prerenderedLanding) {
    await page.goto(url);
    return;
  }

  // Use the build-time markup in Vite's development shell without a production build.
  const entry = Promise.withResolvers();
  await page.addInitScript(markup => {
    const observer = new MutationObserver(() => {
      const root = document.getElementById('root');
      if (!root) return;
      root.innerHTML = markup;
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  }, prerenderedLanding);
  await page.route('**/src/main.tsx', async route => {
    await entry.promise;
    await route.fallback();
  }, { times: 1 });
  try {
    await page.goto(url, { waitUntil: 'commit' });
    await page.getByRole('heading', { name: 'Start a room' }).waitFor();
    const controls = page.locator('#start form :is(input, button)');
    assert.ok(await controls.count() > 0, 'Expected the prerendered room form');
    assert.equal(await controls.and(page.locator(':enabled')).count(), 0,
      'The prerendered room form must reject input and submission before React loads');
    assert.equal(page.url(), url);
  } finally {
    entry.resolve();
  }
}

async function journey(width, height) {
  const guest = await participant({ width, height }, width < 600);
  const host = await participant({ width: 1440, height: 900 });
  const { page } = guest;
  const row = { width, height };
  if (setupRetry) row.viewports = {};
  try {
    await host.page.goto(origin);
    await host.page.getByRole('textbox', { name: 'Display name' }).fill('Mika Test');
    await host.page.getByRole('button', { name: 'Create a room', exact: true }).click();
    await status(host.page).waitFor();
    await openInvitation(page, host.page.url());
    await page.getByTestId('invite-note').waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'Room code' }).inputValue(),
      new URL(host.page.url()).searchParams.get('room'));
    const field = page.getByRole('textbox', { name: 'Display name' });
    row.inviteFocus = await focused(page);
    await field.fill('Jun Test');
    const join = page.getByRole('button', { name: 'Join', exact: true });
    await tabTo(page, join);
    const joined = performance.now();
    await page.keyboard.press('Enter');
    await status(page).waitFor().catch(async cause => {
      const errors = await page.locator('[role="alert"]').allTextContents();
      throw new Error(`Guest did not enter the room at ${page.url()}: ${[...errors, ...guest.errors].join(' ')}`, { cause });
    });
    row.joinMs = Math.round(performance.now() - joined);
    row.joinFocus = await focused(page);
    row.disabled = await status(page).innerText();
    row.tokenRequestsWhileDisabled = guest.requestCount();
    await page.getByText('Messages and files are shared with everyone in the room.', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Transcript', exact: true }).click();
    await page.getByText('Each participant transcribes their own microphone and streams the text here.', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Room', exact: true }).click();
    if (setupRetry) {
      await page.waitForFunction(() => document.querySelector('.video-grid')?.dataset.count === '2');
      await captureViewport(page, row, 'disabled');
    }
    await guest.context.grantPermissions(['camera', 'microphone']);
    guest.hold();
    const activated = performance.now();
    row.settingsFocus = await toggleFromSettings(page);
    await page.waitForTimeout(200);
    row.awaitingToken = await status(page).innerText();
    if (setupRetry) {
      assert.equal(row.awaitingToken, 'Captions starting…');
      await captureViewport(page, row, 'starting');
    }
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
    if (setupRetry) await captureViewport(page, row, 'on');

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
    if (setupRetry) await captureViewport(page, row, 'speech-reconnecting');
    await waitText(page, '.caption-status', 'Captions on');
    row.speechReconnectMs = Math.round(performance.now() - recoveryStart);

    const focusTarget = page.getByRole('button', { name: 'Settings', exact: true });
    if (followup) await tabTo(page, focusTarget);
    else await focusTarget.focus();
    const oldChannelCount = await page.evaluate(() => window.__roomChannels.length);
    const started = performance.now();
    await page.evaluate(() => window.__roomConnections.at(-1).close(4000, 'Synthetic signaling disruption'));
    await waitText(page, 'main', 'Reconnecting automatically');
    row.roomRecovery = (await page.locator('.room-connection, .error-notice').allTextContents()).join(' ').trim();
    row.roomRecoveryLayout = await layout(page);
    await page.screenshot({ path: `${output}/${width}-room-reconnecting.png` });
    if (setupRetry) await captureViewport(page, row, 'room-reconnecting');
    await page.waitForFunction(() => !document.querySelector('main').textContent.includes('Reconnecting automatically'));
    row.roomReconnectMs = Math.round(performance.now() - started);
    row.recoveryFocus = await focused(page);
    await page.waitForFunction(() => {
      const connections = window.__roomConnections;
      return connections.length >= 2 && new URL(connections[0].url).searchParams.get('peerId') ===
        new URL(connections.at(-1).url).searchParams.get('peerId');
    });
    const transcriptTab = page.getByRole('tab', { name: 'Transcript' });
    if (viewportTabs) await verifyTabKeys(page, row);
    if (followup && !expectViewportFixes) {
      await tabTo(page, transcriptTab);
      await page.keyboard.press('Enter');
    } else if (!followup) await transcriptTab.click();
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
    if (setupRetry) {
      await captureViewport(page, row, 'token-unavailable');
      if (viewportTabs || width === 320) await verifyTranslatedNotices(guest, row);
    }
    if (viewportTrace) {
      row.fullJourneyPerformance = await Promise.all([page, host.page].map(journeyPerformance));
      assert.deepEqual([...guest.errors, ...host.errors], []);
      return;
    }
    const { shifts, tasks } = await page.evaluate(() => window.__measure);
    row.sumNonInputLayoutShifts = Number(shifts.reduce((sum, value) => sum + value, 0).toFixed(4));
    row.longTasksMs = tasks;
    if (mode === 'after' || followup) {
      guest.fail(false);
      const retry = page.getByRole('button', { name: 'Retry captions' });
      if (followup) {
        row.tabsToRetry = await tabTo(page, retry);
        row.retryBeforeActivation = await focused(page);
      } else await retry.focus();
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
    if (followup) {
      await verifyConcurrentDisconnect(guest, host, row);
      assert.ok(row.settingsFocus.tabsToSettings > 0);
      assert.ok(row.settingsFocus.tabsToDone > 0);
      assert.equal(row.settingsFocus.toggle.label, 'Live captions');
      assert.equal(row.settingsFocus.done.focusVisible, true);
      assert.ok(row.tabsToRetry > 0);
      assert.equal(row.retryBeforeActivation.focusVisible, true);
      if (expectFollowupFixes) {
        assert.equal(row.dualDisconnect.staleTile, 0);
        assert.equal(row.dualDisconnect.staleTranscript, 0);
        assert.match(row.authorizationRefresh.status, /Captions unavailable/);
        assert.equal(row.authorizationRefresh.retryAction, true);
        assert.equal(row.authorizationRefresh.recovered, true);
        for (const snapshot of [row.roomRecoveryLayout, row.unavailableLayout, row.dualDisconnect.layout]) {
          assert.equal(snapshot.captionNoticeOverlapPx2, 0);
          assert.equal(snapshot.roomNoticeOverlapPx2, 0);
          assert.equal(snapshot.stageDocumentY, row.normalLayout.stageDocumentY);
          assert.equal(snapshot.tiles.height, row.normalLayout.tiles.height);
        }
      }
    }
    if (setupRetry) {
      await verifySetupRetries(guest, host, row);
      row.fullJourneyPerformance = await Promise.all([guest.page, host.page].map(journeyPerformance));
    }
    row.liveRegions = (await page.evaluate(() => window.__measure.live)).filter(entry => !entry.class.includes('timer'));
    row.pageErrors = [...guest.errors, ...host.errors];
    assert.deepEqual(row.pageErrors, []);
  } finally {
    results.push(row);
    guest.release();
    guest.releaseRoom();
    await guest.context.close();
    await host.context.close();
  }
}

async function verifyConcurrentDisconnect(guest, host, row) {
  const { page } = guest;
  const partial = 'This unfinished sentence must not linger.';
  send(host, partial);
  const tile = page.getByTestId('tile-caption').filter({ hasText: partial });
  const interim = page.getByTestId('transcript-list').getByText(partial, { exact: true });
  await tile.waitFor();
  await interim.waitFor();
  const oldChannels = await page.evaluate(() => window.__roomChannels.length);
  guest.holdRoom();
  await page.evaluate(() => {
    window.__roomConnections.at(-1).close(4000, 'Synthetic signaling disruption');
    for (const channel of window.__roomChannels) {
      if (channel.readyState === 'open') channel.close();
    }
  });
  host.fail(true);
  const firstRefresh = host.requestCount() + 1;
  const thirdResponse = host.afterResponse(firstRefresh + 2);
  const disconnected = performance.now();
  await host.service.at(-1).close({ code: 1011, reason: 'Synthetic speech disruption' });
  await waitText(host.page, '.caption-status', 'Captions reconnecting');
  await waitText(page, '.room-connection', 'Reconnecting automatically');
  row.dualDisconnect = {
    staleTile: await tile.count(),
    staleTranscript: await interim.count(),
    layout: await layout(page),
  };
  await page.screenshot({ path: `${output}/${row.width}-dual-disconnect.png` });
  if (setupRetry) await captureViewport(page, row, 'dual-disconnect');
  guest.releaseRoom();
  await page.waitForFunction(previous => window.__roomChannels.slice(previous)
    .some(channel => channel.readyState === 'open'), oldChannels);
  assert.equal(await thirdResponse, 503);
  const retry = host.page.getByRole('button', { name: 'Retry captions' });
  if (expectFollowupFixes) await waitText(host.page, '.caption-status', 'Captions unavailable');
  else await host.page.waitForTimeout(120);
  row.authorizationRefresh = {
    status: await status(host.page).innerText(),
    responses: host.tokenResponses.filter(entry => entry.number >= firstRefresh).map(entry => entry.status),
    outcomeMs: Math.round(performance.now() - disconnected),
    retryAction: await retry.isVisible(),
    recovered: false,
  };
  assert.deepEqual(row.authorizationRefresh.responses, [503, 503, 503]);
  if (!row.authorizationRefresh.retryAction) return;
  host.fail(false);
  await tabTo(host.page, retry);
  await host.page.keyboard.press('Enter');
  await waitText(host.page, '.caption-status', 'Captions on');
  send(host, 'The restored caption arrived.', true);
  const history = page.getByTestId('transcript-list');
  await history.getByText('The restored caption arrived.', { exact: true }).waitFor();
  assert.equal(await history.getByText('We can check the demo.', { exact: true }).count(), 1);
  assert.equal(await interim.count(), 0);
  row.authorizationRefresh.recovered = true;
}

async function verifyTranslatedNotices(guest, row) {
  const { page } = guest;
  guest.holdRoom();
  try {
    await page.evaluate(() => window.__roomConnections.at(-1).close(4000, 'Synthetic signaling disruption'));
    await waitText(page, '.room-connection', 'Reconnecting automatically');
    await captureViewport(page, row, 'both-notices');
    await page.evaluate(() => {
      window.__measure.marks.push({ name: 'apply-german-text', at: performance.now() });
      const translations = {
        '.room-connection': 'Die Verbindung zum Meeting wurde unterbrochen. Die Verbindung wird automatisch wiederhergestellt.',
        '#caption-problem-detail': 'Die Spracherkennung ist momentan nicht verfügbar. Bitte versuchen Sie erneut, die Untertitel zu aktivieren.',
        '.caption-problem button': 'Untertitel erneut versuchen',
        '.caption-status > span': 'Untertitel nicht verfügbar',
        '.side-panel__tabs button:nth-child(2)': 'Gesprächsprotokoll',
      };
      const original = Object.entries(translations).map(([selector, value]) => {
        const el = document.querySelector(selector);
        const text = [...(el.querySelector('span') ?? el).childNodes].find(node => node.nodeType === Node.TEXT_NODE);
        const originalValue = text.data;
        text.data = value;
        return [text, originalValue];
      });
      const language = document.documentElement.lang;
      document.documentElement.lang = 'de';
      window.__restoreTranslations = () => {
        window.__measure.marks.push({ name: 'restore-english-text', at: performance.now() });
        for (const [text, value] of original) text.data = value;
        document.documentElement.lang = language;
      };
    });
    try {
      await captureViewport(page, row, 'translated-both-notices');
      if (expectViewportFixes) {
        const tab = page.getByRole('tab', { name: /^Gesprächsprotokoll\s*3$/ });
        assert.equal(await tab.count(), 1, 'The translated tab name includes its count');
        assert.equal(await tab.getAttribute('aria-selected'), 'true');
      }
    } finally {
      await page.evaluate(() => window.__restoreTranslations());
    }
  } finally {
    guest.releaseRoom();
  }
  await waitText(page, '.room-connection', 'Room connection restored');
}

async function verifySetupRetries(guest, host, row) {
  const { page } = guest;
  const captions = page.getByRole('button', { name: 'Captions', exact: true });
  const retry = page.getByRole('button', { name: 'Retry captions' });
  const history = host.page.getByTestId('transcript-list');
  row.setupRecovery = {};
  await tabTo(page, captions);
  await page.keyboard.press('Enter');
  await waitText(page, '.caption-status', 'Captions on');

  if (expectViewportFixes && row.width === 320) {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const trace = row.setupRecovery.manualWhileConnecting = [];
    const pending = guest.planAttempts([[200, 'stall']], trace, elapsed);
    await guest.service.at(-1).close({ code: 1011, reason: 'Synthetic stalled setup' });
    await pending;
    await retry.waitFor();
    assert.match(await status(page).innerText(), /reconnecting/i);
    const retryOfferedMs = elapsed();
    assert.ok(retryOfferedMs < 9_000, 'manual retry is available before setup times out');
    await page.screenshot({ path: `${output}/320-caption-early-retry.png` });
    guest.planAttempts([[200, 'complete']], trace, elapsed);
    await tabTo(page, retry);
    await page.keyboard.press('Enter');
    assert.equal((await focused(page)).label, 'Captions');
    await waitText(page, '.caption-status', 'Captions on');
    const final = 'A manually restarted caption reached the other participant.';
    send(guest, final, true);
    await history.getByText(final, { exact: true }).waitFor();
    trace.push({ retryOfferedMs, recoveredMs: elapsed(), finalAtPeer: final });

    const autoRecovery = row.setupRecovery.automaticWhileRetryFocused = [];
    const autoPending = guest.planAttempts([[200, 'stall']], autoRecovery, elapsed);
    await guest.service.at(-1).close({ code: 1011, reason: 'Synthetic stalled setup' });
    await autoPending;
    await retry.waitFor();
    await tabTo(page, retry);
    guest.service.at(-1).send(JSON.stringify({ setupComplete: {} }));
    await waitText(page, '.caption-status', 'Captions on');
    assert.equal(await retry.isVisible(), false);
    assert.equal((await focused(page)).label, 'Captions', 'automatic recovery hands focus back to Captions');
    autoRecovery.push({ focus: await focused(page) });
  }

  for (const [name, attempts] of [
    ['transient', [[503], [200, 'complete']]],
    ['setup', [[200, 401], [200, 401], [200, 401]]],
    ['mixed', [[200, 401], [503], [200, 401]]],
  ]) {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const trace = [];
    row.setupRecovery[name] = trace;
    const lastSetup = guest.planAttempts(attempts, trace, elapsed);
    await guest.service.at(-1).close({ code: 1011, reason: 'Synthetic speech disruption' });
    await waitText(page, '.caption-status', 'Captions reconnecting');
    trace.push({ atMs: elapsed(), ui: await status(page).innerText() });
    if (name === 'setup') await captureViewport(page, row, 'setup-reconnecting');
    await Promise.race([lastSetup, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`Missing final ${name} setup attempt`)), 22_000);
      timer.unref();
    })]);

    if (name !== 'transient') {
      if (expectSetupRetryFixes) await waitText(page, '.caption-status', 'Captions unavailable');
      else await page.waitForTimeout(150);
      const retryVisible = await retry.isVisible();
      trace.push({ atMs: elapsed(), ui: await status(page).innerText(), retryVisible });
      assert.equal(retryVisible, expectSetupRetryFixes);
      await captureViewport(page, row, `${name}-after-third-attempt`);
      guest.planAttempts([[200, 'complete']], trace, elapsed);
      if (retryVisible) {
        const tabPresses = await tabTo(page, retry);
        const before = await focused(page);
        assert.ok(tabPresses > 0);
        assert.equal(before.focusVisible, true);
        await page.keyboard.press('Enter');
        const after = await focused(page);
        assert.equal(after.label, 'Captions');
        assert.equal(after.focusVisible, true);
        trace.push({ atMs: elapsed(), action: 'Tab and Enter', tabPresses, before, after });
      } else {
        await tabTo(page, captions);
        await page.keyboard.press('Enter');
        await waitText(page, '.caption-status', 'Captions off');
        await page.keyboard.press('Enter');
        trace.push({ atMs: elapsed(), action: 'Manual off/on without Retry captions' });
      }
    }
    await waitText(page, '.caption-status', 'Captions on');
    trace.push({ atMs: elapsed(), ui: await status(page).innerText() });
    const final = `The ${name} caption reached the other participant.`;
    send(guest, final, true);
    const delivered = history.getByText(final, { exact: true });
    await delivered.waitFor();
    assert.equal(await delivered.count(), 1);
    trace.push({ atMs: elapsed(), finalAtPeer: final });
    if (name === 'setup') await captureViewport(page, row, 'setup-recovered');
  }
}
try {
  const sizes = viewportTrace ? [[320, 700]] : [[1440, 900], [390, 844], [320, 700]];
  if (viewportTabs && !viewportTrace) sizes.push([375, 667]);
  for (const [width, height] of sizes) await journey(width, height);
} finally {
  await browser.close();
  await writeFile(`${output}/results.json`, JSON.stringify({ mode, browser: browser.version(), results }, null, 2) + '\n');
}
