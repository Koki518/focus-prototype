'use strict';
// Drives the real app in headless Chrome, with the demo buttons instead of the phone's sensors.
// Needs Google Chrome or Chromium: set CHROME_PATH if it is not found. Set E2E_MQTT=1 to also test
// a group session over the real public MQTT server (needs internet).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { start } = require('./static-server');

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && fs.existsSync(p));
const skip = CHROME ? false : 'Chrome not found (set CHROME_PATH)';

let browser, server, BASE;
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  if (skip) return;
  server = await start(0);
  BASE = 'http://127.0.0.1:' + server.address().port + '/';
  // A cold start on a busy CI machine can take long, so allow 2 minutes, and try once more if it fails.
  const launch = () => require('puppeteer-core').launch({ executablePath: CHROME, headless: true, timeout: 120000, args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'] });
  try { browser = await launch(); } catch (e) { console.error('Chrome did not start, trying again:', e.message); browser = await launch(); }
});
after(async () => { if (browser) await browser.close(); if (server) server.close(); });

async function open(query, label) {
  const p = await browser.newPage();
  p.on('pageerror', (e) => errors.push(label + ': ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(label + ' console: ' + m.text() + ' ' + ((m.location() && m.location().url) || '')); });
  await p.goto(BASE + query, { waitUntil: 'load' });
  return p;
}
// Clicks and typing through the page itself: works for tabs in the background too.
const click = (p, sel) => p.$eval(sel, (e) => e.click());
const typeIn = (p, sel, v) => p.$eval(sel, (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, v);
async function waitFor(p, fn, what, ms = 10000, arg) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await p.evaluate(fn, arg)) return; await sleep(100); }
  throw new Error('timeout waiting for ' + what);
}
// First launch shows the welcome screen; later launches already know the name.
async function ensureName(p, name) {
  if (await p.evaluate(() => S.screen === 'welcome')) { await typeIn(p, '#name', name); await click(p, '#btnWelcomeGo'); }
  else await p.evaluate((n) => setName(n), name);
}
async function startSolo(p, minutes) {
  await ensureName(p, 'Koki');
  await click(p, '#btnSolo');
  if (minutes === 1) await click(p, '#durationChips .chip[data-min="1"]'); else await typeIn(p, '#customMin', String(minutes));
  await click(p, '#btnSetupGo');
  await click(p, '#btnEnable');
  await waitFor(p, () => S.session && S.session.phase === 'armed', 'armed', 5000);
}
const setVisibility = (p, v) => p.evaluate((v) => {
  Object.defineProperty(document, 'visibilityState', { get: () => v, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}, v);
function noPageErrors() { assert.deepEqual(errors.splice(0), [], 'no errors in the page'); }

test('solo session: focus, pick-up, resume, complete at exactly the planned time', { skip }, async () => {
  const p = await open('?demo=1&track=0&speed=10', 'solo');
  await startSolo(p, 1);
  await click(p, '#btnSimDown');
  await waitFor(p, () => S.session.phase === 'focusing', 'focusing', 4000);
  await sleep(800);
  await click(p, '#btnSimUp');
  await waitFor(p, () => S.session.phase === 'paused', 'paused', 4000);
  assert.equal(await p.evaluate(() => !document.querySelector('#overlay').hidden), true);
  await click(p, '#btnOverlaySim');
  await waitFor(p, () => S.screen === 'summary', 'summary', 15000);
  const r = await p.evaluate(() => ({ f: document.querySelector('#sumFocused').textContent, n: document.querySelector('#sumPickups').textContent, rec: JSON.parse(localStorage.stpd_sessions).pop() }));
  assert.equal(r.f, '01:00'); assert.equal(r.n, '1');
  assert.equal(r.rec.focused_min, 1); assert.equal(r.rec.focus_stretches, 2); assert.equal(r.rec.ended_early, 'no');
  assert.equal(r.rec.screen_off_min, 0);
  assert.match(r.rec.start_utc, /^\d{4}-\d\d-\d\dT.*Z$/);
  await click(p, '#ratingChips .chip[data-r="4"]');
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.stpd_sessions).pop().self_rating), 4);
  await p.close();
  noPageErrors();
});

test('screen off while face-down: time added and recorded apart; session ends when the time ran out', { skip }, async () => {
  const p = await open('?demo=1&track=0', 'screen-off');
  await startSolo(p, 25);
  await click(p, '#btnSimDown');
  await waitFor(p, () => S.session.phase === 'focusing', 'focusing', 4000);
  await setVisibility(p, 'hidden');
  assert.ok(await p.evaluate(() => S.session.screenOffAt > 0 && S.session.phase === 'focusing' && myStatus() === 'focusing'));
  await p.evaluate(() => { S.session.screenOffAt -= 120000; });   // as if the screen was off for 2 minutes
  const before = await p.evaluate(() => S.session.focusedMs);
  await setVisibility(p, 'visible');
  const after = await p.evaluate(() => ({ f: S.session.focusedMs, off: S.session.screenOffMs, ph: S.session.phase }));
  assert.ok(after.f - before >= 120000 && after.f - before < 121500, 'credited ' + (after.f - before));
  assert.ok(after.off >= 120000 && after.off < 121500);
  assert.equal(after.ph, 'focusing');
  await setVisibility(p, 'hidden');
  const offAt = await p.evaluate(() => { S.session.screenOffAt -= 30 * 60000; return S.session.screenOffAt; });
  const rem = await p.evaluate(() => S.session.remainingMs);
  await setVisibility(p, 'visible');
  await waitFor(p, () => S.screen === 'summary', 'summary', 3000);
  const s = await p.evaluate(() => ({ f: S.session.focusedMs, end: S.session.endedAt, early: S.session.stoppedEarly, txt: document.querySelector('#sumFocused').textContent, rec: JSON.parse(localStorage.stpd_sessions).pop() }));
  assert.equal(s.f, 25 * 60000); assert.equal(s.txt, '25:00'); assert.equal(s.early, false);
  assert.ok(Math.abs(s.end - (offAt + rem)) < 5, 'ended when the time ran out');
  assert.ok(s.rec.screen_off_min > 2 && s.rec.screen_off_min <= 25, 'screen_off_min ' + s.rec.screen_off_min);
  await p.close();
  noPageErrors();
});

test('group session between tabs: 8-character code, encryption, host signature, alerts', { skip }, async () => {
  const host = await open('?demo=1&track=0&transport=local', 'host');
  await ensureName(host, 'Hana'); await click(host, '#btnCreate');
  await click(host, '#durationChips .chip[data-min="25"]');
  await typeIn(host, '#customPenalty', 'Sing a song');
  await click(host, '#btnSetupGo');
  await waitFor(host, () => S.net && S.net.connected && /^[A-Z0-9]{4} [A-Z0-9]{4}$/.test(document.querySelector('#lobbyCode').textContent), 'host lobby', 8000);
  const code = await host.evaluate(() => S.room.code);
  // a group needs at least two people: the host cannot start alone
  assert.equal(await host.evaluate(() => document.querySelector('#btnStartAll').disabled), true);
  assert.match(await host.evaluate(() => document.querySelector('#lobbyWait').textContent), /at least one friend/);
  assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);

  // the invite link carries the code after #, and the join box accepts it with or without the space
  const mem = await open('?demo=1&track=0&transport=local#join=' + code.toLowerCase(), 'member');
  await ensureName(mem, 'Koki');
  await waitFor(mem, () => S.screen === 'join', 'invite link opens the join screen', 3000);
  assert.equal(await mem.evaluate(() => document.querySelector('#joinCode').value), code.slice(0, 4) + ' ' + code.slice(4));
  assert.equal(await mem.evaluate(() => location.hash), '', 'code removed from the address');
  await click(mem, '#btnJoin');
  await waitFor(mem, () => S.room && S.room.penalty === 'Sing a song' && S.members.size === 2, 'member sees room', 8000);
  await waitFor(host, () => S.members.size === 2, 'host sees member', 8000);
  await waitFor(host, () => !document.querySelector('#btnStartAll').disabled, 'start allowed with two people', 3000);
  const seats = await host.evaluate(() => [...document.querySelectorAll('#lobbyMembers .seat-name')].map((e) => e.textContent));
  assert.deepEqual(seats, ['You', 'Koki']);

  // on the wire: encrypted, on a topic that is not the code
  const wire = await mem.evaluate(async (code) => {
    const r = await RoomCrypto.deriveRoom(code);
    return new Promise((res) => {
      const bc = new BroadcastChannel('stpd-local'), seen = [];
      bc.onmessage = (e) => seen.push(e.data);
      bc.postMessage({ type: 'sync', base: 'stpd/v2/' + r.topicId });
      setTimeout(() => { bc.close(); res({ topic: r.topicId, seen }); }, 300);
    });
  }, code);
  assert.ok(wire.seen.length >= 2);
  for (const m of wire.seen) {
    assert.ok(!m.topic.includes(code) && m.topic.includes(wire.topic));
    assert.ok(!m.data.includes('Sing a song') && !m.data.includes('Hana') && JSON.parse(m.data).v === 2);
  }

  await click(host, '#btnStartAll');
  await waitFor(mem, () => S.screen === 'session', 'member session', 5000);
  await waitFor(host, () => S.screen === 'session', 'host session', 5000);
  await click(host, '#btnEnable'); await click(mem, '#btnEnable');
  await click(host, '#btnSimDown'); await click(mem, '#btnSimDown');
  await waitFor(mem, () => S.session.phase === 'focusing', 'member focusing', 4000);
  await click(mem, '#btnSimUp');
  await waitFor(host, () => /Koki picked up/.test(document.querySelector('#toast').textContent), 'pick-up alert', 5000);
  await waitFor(host, () => { const s = [...document.querySelectorAll('#sessMembers .seat')].find((e) => e.textContent.includes('Koki')); return s && s.dataset.state === 'up'; }, 'Koki\'s phone flipped up on the table', 5000);

  // a member forges "ended" with their own key; an outsider sends plain messages: both ignored
  await mem.evaluate(async () => {
    const k = await RoomCrypto.newHostKey(), r = S.room;
    S.net.pub('config', await RoomCrypto.signConfig(k.privateKey, k.publicJwk, { durationMin: r.durationMin, penalty: 'Pay 100 euros', host: S.me.id, state: 'ended', startedAt: r.startedAt, roomId: r.roomId, issuedAt: Date.now() + 1e7 }), true);
  });
  await mem.evaluate((topic) => {
    const bc = new BroadcastChannel('stpd-local');
    bc.postMessage({ topic: 'stpd/v2/' + topic + '/config', data: JSON.stringify({ state: 'ended' }), retain: true });
    bc.postMessage({ topic: 'stpd/v2/' + topic + '/members/fake1', data: JSON.stringify({ name: 'Ghost' }), retain: true });
    setTimeout(() => bc.close(), 100);
  }, wire.topic);
  await sleep(1000);
  for (const [p, who] of [[host, 'host'], [mem, 'member']]) {
    const st = await p.evaluate(() => ({ ph: S.session.phase, pen: S.room.penalty, n: S.members.size }));
    assert.notEqual(st.ph, 'done', who); assert.equal(st.pen, 'Sing a song', who); assert.equal(st.n, 2, who);
  }

  await click(host, '#btnEnd');
  await waitFor(mem, () => S.screen === 'summary', 'member summary', 5000);
  const rec = await mem.evaluate(() => JSON.parse(localStorage.stpd_sessions).pop());
  assert.equal(rec.mode, 'group'); assert.equal(rec.ended_early, 'yes'); assert.equal(rec.room_id.length, 10);
  await click(mem, '#btnHome');
  await waitFor(host, () => S.members.size === 1, 'member left', 5000);
  await host.close(); await mem.close();
  noPageErrors();
});

test('group: a pick-up is announced out loud to the others, even when the phone leaves the app', { skip }, async () => {
  const host = await open('?demo=1&track=0&transport=local', 'announce-host');
  await ensureName(host, 'Hana'); await click(host, '#btnCreate'); await click(host, '#btnSetupGo');
  await waitFor(host, () => S.net && S.net.connected, 'host lobby', 8000);
  const code = await host.evaluate(() => S.room.code);
  const mem = await open('?demo=1&track=0&transport=local#join=' + code, 'announce-member');
  await ensureName(mem, 'Koki'); await click(mem, '#btnJoin');
  await waitFor(host, () => S.members.size === 2, 'host sees member', 8000);
  await click(host, '#btnStartAll');
  await waitFor(mem, () => S.screen === 'session', 'member session', 5000);
  await click(host, '#btnEnable'); await click(mem, '#btnEnable');
  await click(host, '#btnSimDown'); await click(mem, '#btnSimDown');
  await waitFor(mem, () => S.session.phase === 'focusing' && !!leaveAlert, 'member focusing, leave alert ready', 5000);
  await host.evaluate(() => { window.__said = []; window.announce = (clip, t) => { window.__said.push(clip + ': ' + t); }; });

  // the member leaves the app: the prepared alert is sent at once, without waiting for encryption
  await mem.evaluate(() => { window.__now = 0; const o = S.net.sendNow; S.net.sendNow = (...a) => { window.__now += 1; return o(...a); }; registerPickup('left_app'); });
  assert.equal(await mem.evaluate(() => window.__now), 1, 'sent with sendNow');
  await setVisibility(mem, 'hidden');   // as on a phone: the app is now in the background
  await waitFor(host, () => window.__said.includes('friend_picked_up: Koki picked up their phone'), 'spoken on the host phone', 5000);
  await waitFor(host, () => { const m = [...S.members.values()].find((x) => x.name === 'Koki'); return m && m.status === 'away' && m.pickups === 1; }, 'seat shows "Left the app"', 3000);

  // back, face-down again, then picked up normally: announced again, once
  await setVisibility(mem, 'visible');
  await click(mem, '#btnOverlaySim');
  await waitFor(mem, () => S.session.phase === 'focusing' && leaveAlert && leaveAlert.pickups === 2, 'focusing again, next alert ready', 5000);
  await click(mem, '#btnSimUp');
  await waitFor(host, () => window.__said.length === 2, 'second pick-up spoken', 5000);
  await sleep(500);
  assert.equal(await host.evaluate(() => window.__said.length), 2, 'each pick-up announced once');
  await waitFor(host, () => { const m = [...S.members.values()].find((x) => x.name === 'Koki'); return m && m.pickups === 2; }, 'pick-ups counted', 3000);

  // the member's phone drops off mid-session: the seat stays, as "Left the app"
  const memberId = await mem.evaluate(() => S.me.id);
  await mem.evaluate(() => S.net.sayGone());
  await waitFor(host, (id) => S.members.has(id) && S.members.get(id).status === 'away', 'seat kept as away', 3000, memberId);
  await host.close(); await mem.close();
  noPageErrors();
});

test('the alerts use the recorded voice clips, not the device voice', { skip }, async () => {
  const p = await open('?demo=1&track=0&speed=10', 'voice');
  await startSolo(p, 1);   // the taps unlock audio and load the clips
  await waitFor(p, () => Object.keys(clipBuffers).length === 4, 'all four clips loaded and decoded', 8000);
  const lengths = await p.evaluate(() => Object.fromEntries(Object.entries(clipBuffers).map(([k, b]) => [k, Math.round(b.duration * 10) / 10])));
  for (const [k, sec] of Object.entries(lengths)) assert.ok(sec > 0.3 && sec < 3, k + ' lasts ' + sec + ' s');
  await p.evaluate(() => { window.__device = 0; const o = speechSynthesis.speak.bind(speechSynthesis); speechSynthesis.speak = (u) => { window.__device += 1; return o(u); }; });
  await click(p, '#btnSimDown');
  await waitFor(p, () => S.session.phase === 'focusing', 'focusing', 4000);
  assert.equal(await p.evaluate(() => speechState.clip), true, 'a clip was played');
  assert.equal(await p.evaluate(() => window.__device), 0, 'the robotic device voice was not used');
  await click(p, '#btnSimUp');
  await waitFor(p, () => S.session.phase === 'paused', 'paused', 4000);
  assert.equal(await p.evaluate(() => window.__device), 0);
  assert.match(await p.evaluate(() => voiceStatus()), /recorded voice/);
  // a clip that cannot be loaded falls back to the device voice
  await p.evaluate(() => { delete clipBuffers.face_down; });
  await click(p, '#btnOverlaySim');
  await waitFor(p, () => S.session.phase === 'focusing', 'focusing again', 4000);
  assert.equal(await p.evaluate(() => window.__device), 1, 'device voice used for the missing clip');
  await p.close();
  noPageErrors();
});

test('wrong room codes are refused with a clear message', { skip }, async () => {
  const p = await open('?demo=1&track=0', 'join');
  await ensureName(p, 'Koki');
  await click(p, '#btnJoinOpen');
  await typeIn(p, '#joinCode', 'abcde');
  assert.equal(await p.evaluate(() => document.querySelector('#joinCode').value), 'ABCD E', 'shown as ABCD EFGH while typing');
  await click(p, '#btnJoin');
  assert.match(await p.evaluate(() => document.querySelector('#homeError').textContent), /8 letters or digits/);
  assert.equal(await p.evaluate(() => S.screen), 'join');
  await p.close();
  noPageErrors();
});

test('first launch: welcome screen asks the name once, then home', { skip }, async () => {
  const ctx = await browser.createBrowserContext();   // fresh storage, like a new phone
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push('welcome: ' + e.message));
  await p.goto(BASE + '?demo=1&track=0', { waitUntil: 'load' });
  assert.equal(await p.evaluate(() => S.screen), 'welcome');
  await click(p, '#btnWelcomeGo');
  assert.match(await p.evaluate(() => document.querySelector('#welcomeError').textContent), /first name/);
  await typeIn(p, '#name', '  Linh  ');
  await click(p, '#btnWelcomeGo');
  assert.equal(await p.evaluate(() => S.screen), 'home');
  assert.equal(await p.evaluate(() => document.querySelector('#homeHello').textContent), 'Hi Linh');
  assert.equal(await p.evaluate(() => document.querySelector('#meInitial').textContent), 'L');
  await p.reload({ waitUntil: 'load' });
  assert.equal(await p.evaluate(() => S.screen), 'home', 'not asked again');
  // the name can be changed on the "You" screen
  await click(p, '#btnMe');
  await p.$eval('#meName', (e) => { e.value = 'Linh N'; e.dispatchEvent(new Event('change')); });
  assert.equal(await p.evaluate(() => S.me.name), 'Linh N');
  // a username was made from the first name, and shown on the "You" screen
  const username = await p.evaluate(() => S.me.username);
  assert.match(username, /^linh#\d{4}$/);
  assert.equal(await p.evaluate(() => document.querySelector('#meUsername').textContent), username);
  assert.equal(await p.evaluate(() => document.querySelector('#homeUsername').textContent), username, 'shown on the home screen too');
  assert.equal(await p.evaluate(() => S.me.username), username, 'changing the name keeps the username');
  await ctx.close();
  noPageErrors();
});

test('new phone: typing the old username keeps it; a wrong one is explained', { skip }, async () => {
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push('restore: ' + e.message));
  await p.goto(BASE + '?demo=1&track=0', { waitUntil: 'load' });
  await p.$eval('#restoreBox', (e) => { e.open = true; });
  await typeIn(p, '#restoreUsername', 'koki');
  await click(p, '#btnWelcomeGo');
  assert.equal(await p.evaluate(() => S.screen), 'welcome');
  assert.match(await p.evaluate(() => document.querySelector('#welcomeError').textContent), /koki#4821/);
  await typeIn(p, '#restoreUsername', ' Koki #4821 ');
  await click(p, '#btnWelcomeGo');
  assert.equal(await p.evaluate(() => S.screen), 'home');
  assert.deepEqual(await p.evaluate(() => [S.me.name, S.me.username, localStorage.stpd_username]), ['Koki', 'koki#4821', 'koki#4821']);
  await p.reload({ waitUntil: 'load' });
  assert.equal(await p.evaluate(() => S.me.username), 'koki#4821', 'kept after a reload');
  await ctx.close();
  noPageErrors();
});

test('back button goes one step back inside the app, and never ends a running session', { skip }, async () => {
  const p = await open('?demo=1&track=0', 'back');
  await ensureName(p, 'Koki');
  const screen = () => p.evaluate(() => S.screen);
  const back = async () => { await p.evaluate(() => history.back()); await sleep(250); };
  await click(p, '#btnMe'); await click(p, '#btnHistory');
  assert.equal(await screen(), 'history');
  await back(); assert.equal(await screen(), 'me');
  await back(); assert.equal(await screen(), 'home');
  await click(p, '#btnCreate'); await back(); assert.equal(await screen(), 'home');
  await click(p, '#btnSolo'); await click(p, '#btnSetupGo');
  assert.equal(await screen(), 'session');
  await back();
  assert.equal(await screen(), 'session', 'still in the session');
  assert.match(await p.evaluate(() => document.querySelector('#toast').textContent), /still running/);
  await back();
  assert.equal(await screen(), 'session', 'a second back press does not leave either');
  await p.close();
  noPageErrors();
});

test('usage tracking: consent first, secret sent, no typed text, server errors handled', { skip }, async () => {
  const p = await browser.newPage();
  p.on('pageerror', (e) => errors.push('tracking: ' + e.message));
  const sent = [];
  let answer = 200;
  await p.setRequestInterception(true);
  p.on('request', (req) => {
    if (!req.url().includes('/api/track')) return req.continue();
    if (req.method() === 'POST') sent.push(JSON.parse(req.postData()));
    req.respond({ status: answer, contentType: 'application/json', body: '{}' });
  });
  await p.goto(BASE + '?demo=1&speed=60', { waitUntil: 'load' });
  await ensureName(p, 'Koki');
  assert.equal(await p.evaluate(() => !document.querySelector('#consent').hidden), true);
  assert.equal(sent.length, 0, 'nothing sent before consent');
  await click(p, '#btnConsentYes');
  await startSolo(p, 1);
  await click(p, '#btnSimDown');
  await waitFor(p, () => S.screen === 'summary', 'summary', 8000);
  await waitFor(p, () => tracker.pending().events === 0 && tracker.pending().sessions === 0, 'queue sent', 8000);
  const secret = await p.evaluate(() => localStorage.stpd_user_secret);
  const username = await p.evaluate(() => S.me.username);
  assert.match(username, /^[a-z0-9_]{1,16}#\d{4}$/);
  for (const b of sent) { assert.equal(b.secret, secret); assert.equal(b.username, username); }
  const evs = sent.flatMap((b) => b.events), sess = sent.flatMap((b) => b.sessions);
  assert.ok(evs.some((e) => e.type === 'completed'));
  for (const s of sess) { assert.equal(s.name, undefined); assert.equal(s.room, undefined); assert.equal(s.penalty, undefined); assert.ok('penalty_kind' in s && 'screen_off_min' in s && 'start_utc' in s); }
  assert.ok(!JSON.stringify(evs).includes('Koki') && !JSON.stringify(sess).includes('Koki'));
  assert.ok(!JSON.stringify(evs).includes(username) && !JSON.stringify(sess).includes(username), 'the username is only on the batch');
  answer = 400;
  await p.evaluate(() => { track('click', { target: 'x' }); return tracker.flush(true); });
  assert.equal(await p.evaluate(() => tracker.pending().events), 0, '400: dropped');
  answer = 429;
  await p.evaluate(() => { track('click', { target: 'y' }); return tracker.flush(true); });
  assert.ok(await p.evaluate(() => tracker.pending().events === 1 && tracker.nextTryAt > Date.now()), '429: kept for later');
  await p.close();
  noPageErrors();
});

test('group session over the real public MQTT server', { skip: skip || (process.env.E2E_MQTT === '1' ? false : 'set E2E_MQTT=1 (needs internet)') }, async () => {
  const host = await open('?demo=1&track=0', 'mqtt-host');
  await ensureName(host, 'Hana'); await click(host, '#btnCreate'); await click(host, '#btnSetupGo');
  await waitFor(host, () => S.net && S.net.connected, 'host connected', 30000);
  const code = await host.evaluate(() => S.room.code);
  const mem = await open('?demo=1&track=0#join=' + code, 'mqtt-member');
  await ensureName(mem, 'Koki'); await click(mem, '#btnJoin');
  await waitFor(mem, () => S.members.size === 2 && !!S.room.penalty, 'member sees room', 30000);
  await waitFor(host, () => S.members.size === 2, 'host sees member', 30000);
  await host.close(); await mem.close();
  noPageErrors();
});

// The bug seen on real phones: one phone's network could not reach the first server in time, so the two
// phones ended up on different servers and never saw each other. Here the friend's browser cannot reach
// the first server at all (its address is redirected to nowhere), and a whole session must still work.
test('group session works when one phone cannot reach the first server (real servers)', { skip: skip || (process.env.E2E_MQTT === '1' ? false : 'set E2E_MQTT=1 (needs internet)') }, async () => {
  const firstHost = new URL(fs.readFileSync(require.resolve('../js/app.js'), 'utf8').match(/const BROKERS = \['([^']+)'/)[1]).hostname;
  assert.equal(firstHost, 'broker.hivemq.com');
  const blocked = await require('puppeteer-core').launch({ executablePath: CHROME, headless: true, timeout: 120000,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP ' + firstHost + ' 0.0.0.0'] });
  try {
    const host = await open('?demo=1&track=0', 'split-host');
    await ensureName(host, 'Hana'); await click(host, '#btnCreate');
    await click(host, '#durationChips .chip[data-min="1"]'); await click(host, '#btnSetupGo');
    await waitFor(host, () => S.net && S.net.connected, 'host connected', 30000);
    const code = await host.evaluate(() => S.room.code);

    const mem = await blocked.newPage();
    mem.on('pageerror', (e) => errors.push('split-member: ' + e.message));
    await mem.goto(BASE + '?demo=1&track=0&speed=10#join=' + code, { waitUntil: 'load' });
    await ensureName(mem, 'Koki');
    await click(mem, '#btnJoin');
    await waitFor(mem, () => S.members.size === 2 && !!S.room.penalty, 'friend sees the room and the host', 30000);
    await waitFor(host, () => S.members.size === 2, 'host sees the friend', 30000);

    await waitFor(host, () => !document.querySelector('#btnStartAll').disabled, 'start allowed', 5000);
    await click(host, '#btnStartAll');
    await waitFor(mem, () => S.screen === 'session', 'friend session started', 15000);
    await click(host, '#btnEnable'); await click(mem, '#btnEnable');
    await click(host, '#btnSimDown'); await click(mem, '#btnSimDown');
    await waitFor(mem, () => S.session.phase === 'focusing', 'friend focusing', 5000);
    await click(mem, '#btnSimUp');
    await waitFor(host, () => /Koki picked up/.test(document.querySelector('#toast').textContent), 'pick-up alert reached the host', 15000);
    const alerts = await host.evaluate(() => S.room && document.querySelector('#toast').textContent);
    assert.ok(!/Koki picked up.*Koki picked up/.test(alerts));

    await click(host, '#btnEnd');
    await waitFor(mem, () => S.screen === 'summary', 'friend summary', 15000);
    await click(mem, '#btnHome');
    await waitFor(host, () => S.members.size === 1, 'friend left the room', 15000);
    await sleep(6000);   // late messages from the slower server must not bring the friend back
    assert.equal(await host.evaluate(() => S.members.size), 1, 'no ghost seat');
    await host.close();
  } finally { await blocked.close(); }
  noPageErrors();
});
