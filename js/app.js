'use strict';
/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');                       // ?demo=1 : buttons instead of the sensor
const SPEED = Math.max(1, Math.min(600, Number(params.get('speed')) || 1)); // test speed-up
const TRANSPORT = params.get('transport') === 'local' ? 'local' : 'mqtt';  // ?transport=local : sync between tabs only
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
// Copy of the MQTT library kept with the app (exact version), so it does not depend on an outside site.
const MQTT_LIB = 'vendor/mqtt-5.17.0.min.js';
const VERSION = '0.9.5';
const C = FocusCore;               // timer and sensor logic, in js/core.js
// Face-down detection settings are in js/core.js (SETTINGS). Change them there if the sensor test
// shows your phone needs other values.
const CFG = C.SETTINGS;

// Voice announcements. Add ?voice=0 to the address to turn them off (e.g. in a quiet library).
const SPEAK_FACE_STATE = params.get('voice') !== '0';
const SAY_FACE_DOWN = 'Face down';  // spoken when the phone is laid face-down
const SAY_FACE_UP = 'Face up';      // spoken when the phone is picked up
const SAY_MOVED = 'Phone moved';   // spoken when a face-down phone keeps moving (held in the hand)
const SAY_OTHER_UP = (name) => name + ' picked up their phone';   // spoken on the others' phones in a group
const SPEECH_LANG = 'en-US';        // voice language, e.g. 'ja-JP' if you write the phrases in Japanese

// Usage tracking: taps, screens and focus sessions are sent to our database (PostgreSQL) through this address,
// only if the user agreed. Use the full https://… address if the page is hosted on a different site than the API.
// Add ?track=0 to the address to turn tracking off (for demos and tests).
const TRACK_ENDPOINT = params.get('track') === '0' ? '' : '/api/track';
const TRACK_FLUSH_MS = 10000;       // send collected events every 10 seconds

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
};
function rid(n) { const c = 'abcdefghijkmnpqrstuvwxyz23456789'; let s = ''; const a = crypto.getRandomValues(new Uint8Array(n)); for (const x of a) s += c[x % c.length]; return s; }
// Room codes: 8 characters from 31 easy-to-read ones (no I, L, O, 0, 1). That is about 850 billion codes,
// too many to try them all, even for someone who copies the encrypted messages from the public server.
const ROOM_CODE_LEN = 8;
function roomCode() { const c = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let s = ''; const a = crypto.getRandomValues(new Uint8Array(ROOM_CODE_LEN)); for (const x of a) s += c[x % c.length]; return s; }
function normalizeCode(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ROOM_CODE_LEN); }
function prettyCode(c) { return c ? c.slice(0, 4) + ' ' + c.slice(4) : ''; }
const fmt = C.fmt;
function clamp(n, a, b) { n = Number(n); return Number.isFinite(n) ? Math.min(b, Math.max(a, n)) : a; }
function str(v, max) { return String(v == null ? '' : v).slice(0, max); }
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

/* ---------- state ---------- */
// One id per tab (kept across reloads of that tab), so two tabs on one device are two members.
function tabId() {
  try { let v = sessionStorage.getItem('stpd_tab_id'); if (!v) { v = rid(10); sessionStorage.setItem('stpd_tab_id', v); } return v; }
  catch (e) { return rid(10); }
}
const S = {
  screen: 'welcome',
  me: { id: tabId(), name: store.get('stpd_name', ''), username: C.normalizeUsername(store.get('stpd_username', '')) },
  mode: 'solo',
  isHost: false,
  setup: { durationMin: 50, penalty: 'Buy everyone a coffee' },
  room: null,            // { code, roomId, durationMin, penalty, host, state, startedAt, hostKeyId, issuedAt }
  members: new Map(),    // id -> member
  session: null,         // { phase, durationMs, remainingMs, focusedMs, pickups, stoppedEarly }
  net: null,
  netStatus: '',
  sensor: {
    listening: false, ok: false, unavailable: false, raw: false, rawSince: 0, faceDown: false,
    perm: 'not asked', mode: null, count: 0, rate: 0, beta: null, gamma: null, z: null,
    downSample: null, upSample: null,
  },
  motion: C.newMotion(),
  test: { running: false, flips: 0, ups: 0, moved: 0, wake: '', motionLog: [] },
  hostKey: null,         // host only: key that signs the room settings
};

/* ---------- usage tracking (js/tracking.js; one random ID per phone, only with consent) ---------- */
function newUserId() { return crypto.randomUUID ? crypto.randomUUID() : rid(8) + '-' + rid(4) + '-' + rid(4) + '-' + rid(12); }
function platformName() {
  const ua = navigator.userAgent;
  return isIOS ? 'iOS' : /Android/i.test(ua) ? 'Android' : /Mac|Windows|Linux|CrOS/i.test(ua) ? 'computer' : 'other';
}
const tracker = Tracking.createTracker({
  endpoint: TRACK_ENDPOINT, storage: store,
  fetch: (url, opts) => fetch(url, opts),
  sendBeacon: navigator.sendBeacon ? (url, body) => navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' })) : null,
  randomId: rid, newUserId, penaltyKind: C.penaltyKind,
  context: () => ({ screen: S.screen, name: S.me.name, username: S.me.username }),
  info: { appVersion: VERSION, platform: platformName(), demo: DEMO, testSpeed: SPEED },
});
const track = tracker.track;

/* ---------- screens and navigation ---------- */
// Screens are <section data-screen="..."> in index.html; only one is shown at a time.
// The phone's back button (Android) and the browser's back go one step back inside the app (goBack).
let backArmed = false;
function armBack() {
  if (backArmed) return;
  try { history.pushState({ stpd: true }, ''); backArmed = true; } catch (e) { /* not available: back leaves the app */ }
}
function show(name) {
  const from = S.screen; S.screen = name; render(); window.scrollTo(0, 0);
  if (name !== 'home' && name !== 'welcome') armBack();
  if (from !== name) track('screen_view', { from });
}
// One step back. Returns false when there is nothing to go back to (the browser may then leave the app).
function goBack() {
  if (!$('#consent').hidden) return true;                          // the choice has to be made
  if (!$('#overlay').hidden) { $('#overlay').hidden = true; return true; }
  switch (S.screen) {
    case 'join': case 'me': show('home'); return true;
    case 'setup': S.isHost = false; show('home'); return true;
    case 'history': case 'test': leaveSubpage(); return true;
    case 'lobby': leaveRoom(); return true;
    case 'session': toast('Your session is still running. To stop it, use the button at the bottom.'); return true;
    case 'summary': finishSession(); return true;
    default: return false;
  }
}
window.addEventListener('popstate', () => { backArmed = false; if (goBack()) armBack(); });

// What to draw for each screen (screens not listed are static).
const RENDER = {
  home: renderHome, me: renderMe, setup: renderSetup, lobby: renderLobby, session: renderSession,
  summary: renderSummary, test: renderTest, history: renderHistory,
};
function render() {
  document.querySelectorAll('section[data-screen]').forEach((s) => { s.hidden = s.dataset.screen !== S.screen; });
  document.body.classList.toggle('focus', S.screen === 'session' && !!S.session && S.session.phase === 'focusing');
  const r = RENDER[S.screen];
  if (r) r();
}

function initial(name) { return (String(name || '').trim()[0] || '?').toUpperCase(); }
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

function renderHome() {
  $('#homeHello').textContent = 'Hi ' + S.me.name;
  $('#meInitial').textContent = initial(S.me.name);
  $('#homeUsername').textContent = S.me.username;
  const last = loadList('stpd_sessions').slice(-1)[0];
  const lastEl = $('#homeLast');
  lastEl.hidden = !last;
  if (last) {
    const n = Number(last.pickups) || 0;
    lastEl.textContent = 'Last time: ' + Math.round(Number(last.focused_min) || 0) + ' min focused, ' +
      (n === 0 ? 'no pick-ups.' : plural(n, 'pick-up.', 'pick-ups.'));
  }
}

function renderMe() {
  const input = $('#meName');
  if (document.activeElement !== input) input.value = S.me.name;
  $('#meInitialBig').textContent = initial(S.me.name);
  const n = loadList('stpd_sessions').length;
  $('#histCount').textContent = n ? String(n) : 'None yet';
  renderConsentButton();
  $('#meUsername').textContent = S.me.username;
  $('#meId').textContent = 'Device ID: ' + tracker.userId;
}

function renderSetup() {
  const group = S.mode === 'group';
  $('#setupTitle').textContent = group ? 'New room' : 'Study alone';
  $('#penaltyCard').hidden = !group;
  $('#btnSetupGo').textContent = group ? 'Create room' : 'Start';
  document.querySelectorAll('#durationChips .chip').forEach((c) => c.setAttribute('aria-pressed', String(Number(c.dataset.min) === S.setup.durationMin)));
  document.querySelectorAll('#penaltyChips .chip').forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.penalty === S.setup.penalty)));
}

/* ---------- the table: one phone per person ---------- */
const SEAT = {
  lobby: ['In the room', 'idle'], getting_ready: ['Getting ready', 'idle'], ready: ['Phone not down yet', 'ready'],
  focusing: ['Phone down', 'focusing'], phone_up: ['Picked it up', 'up'], away: ['Left the app', 'away'], done: ['Done', 'done'],
};
function seatInfo(m) {
  const [label, state] = SEAT[m.status] || ['…', 'idle'];
  const stale = m.id !== S.me.id && m.status !== 'done' && Date.now() - m.receivedAt > 20000;
  return stale ? ['No signal', 'away'] : [label, state];
}
// Seats are updated in place (not rebuilt), so a phone that is picked up visibly flips over.
// opts.stats: show pick-ups; opts.final: show focused time; opts.owes: mark who owes the stake.
function renderTable(target, opts) {
  const o = opts || {};
  const ul = $(target);
  const list = [...S.members.values()].sort((a, b) => (a.id === S.me.id ? -1 : b.id === S.me.id ? 1 : a.name.localeCompare(b.name)));
  const penalty = S.room && S.room.penalty;
  const keep = new Set();
  for (const m of list) {
    let li = [...ul.children].find((c) => c.dataset.id === m.id);
    if (!li) {
      li = el('li', 'seat'); li.dataset.id = m.id;
      li.append(el('span', 'phone'), el('span', 'seat-name'), el('span', 'seat-sub'));
    }
    ul.appendChild(li);   // also keeps the order
    const mine = m.id === S.me.id && S.session;   // own seat: live numbers, not the last broadcast
    const focusedMs = mine ? S.session.focusedMs : m.focusedSec * 1000;
    const pickups = mine ? S.session.pickups : m.pickups;
    let [sub, state] = seatInfo(m);
    if (o.final) sub = fmt(focusedMs) + ', ' + (pickups ? plural(pickups, 'pick-up', 'pick-ups') : 'no pick-ups');
    else if (o.stats && pickups && state !== 'up') sub += ', ' + plural(pickups, 'pick-up', 'pick-ups');
    const name = m.id === S.me.id ? 'You' : m.name;
    if (li.dataset.state !== state) li.dataset.state = state;
    li.querySelector('.seat-name').textContent = name;
    li.querySelector('.seat-sub').textContent = sub;
    li.classList.toggle('owes', !!(o.owes && pickups > 0 && penalty && penalty !== 'No penalty'));
    li.setAttribute('aria-label', name + ': ' + sub);
    keep.add(m.id);
  }
  for (const li of [...ul.children]) if (!keep.has(li.dataset.id)) li.remove();
}

function stakeText(r) { return r.penalty === 'No penalty' ? 'No stake' : 'Stake: ' + r.penalty; }
function renderNet(target) {
  const n = $(target);
  n.textContent = S.netStatus;
  n.classList.toggle('live', S.netStatus === 'Live' || S.netStatus === 'Local test mode');
}

function renderLobby() {
  const r = S.room || {};
  $('#lobbyCode').textContent = prettyCode(r.code) || '---- ----';
  renderNet('#netLobby');
  const meta = $('#lobbyPenalty');
  meta.hidden = !r.penalty;
  if (r.penalty) { meta.textContent = ''; meta.append(r.durationMin + ' minutes. '); meta.appendChild(el('b', null, stakeText(r) + '.')); }
  const enough = S.members.size >= 2;
  const btn = $('#btnStartAll');
  btn.hidden = !S.isHost;
  btn.disabled = !(S.net && S.net.connected) || !enough;
  let wait;
  if (S.isHost) wait = enough ? 'Everyone here? Start when you are ready.' : 'Waiting for at least one friend to join. Share the code with them.';
  else if (r.state === 'ended') wait = 'This session has already ended.';
  else if (r.penalty) {
    const host = S.members.get(r.host);
    wait = 'Waiting for ' + (host ? host.name : 'the host') + ' to start.';
  } else wait = 'Looking for room ' + prettyCode(r.code) + '. Check the code if this takes long.';
  $('#lobbyWait').textContent = wait;
  renderTable('#lobbyMembers');
}

function renderSession() {
  const s = S.session; if (!s) return;
  const group = S.mode === 'group';
  $('#sessLabel').textContent = group ? 'Room ' + prettyCode(S.room.code) : 'Studying alone';
  if (group) renderNet('#netSess'); else $('#netSess').textContent = '';
  const pen = $('#sessPenalty');
  pen.hidden = !group;
  if (group) pen.textContent = stakeText(S.room);
  renderTimer();
  renderStateText();
  $('#pickupText').textContent = s.phase === 'setup' ? '' : (s.pickups === 0 ? 'No pick-ups so far' : plural(s.pickups, 'pick-up', 'pick-ups'));
  $('#btnEnable').hidden = s.phase !== 'setup';
  const sim = simulated();
  $('#demoBox').hidden = s.phase === 'setup' || !sim;
  $('#btnOverlaySim').hidden = !sim;
  renderSensorNote();
  $('#btnEnd').textContent = group ? (S.isHost ? 'End for everyone' : 'Leave session') : 'Stop session';
  if (group) renderTable('#sessMembers', { stats: true }); else $('#sessMembers').textContent = '';
}

function renderStateText() {
  const s = S.session; if (!s) return;
  const texts = {
    setup: 'When you are ready, put your phone face-down on the table.',
    armed: 'Put your phone face-down to start',
    focusing: 'Focusing. Keep it face-down.',
    paused: 'Paused. Put it back face-down.',
    done: 'Done',
  };
  let t = texts[s.phase] || '';
  if ((s.phase === 'armed' || s.phase === 'paused') && S.sensor.raw && !S.sensor.faceDown) {
    t = S.motion.moving ? 'Face-down, but moving. Lay it on a still surface.' : 'Face-down. Keep it still…';
  }
  const node = $('#stateText'); if (node.textContent !== t) node.textContent = t;
}
function renderSensorNote() {
  const s = S.session; if (!s) return;
  let note = '';
  if (s.phase === 'setup') note = isIOS ? 'Allow motion access when your phone asks.' : '';
  else if (DEMO) note = 'Demo mode: the sensor is off.';
  else if (S.sensor.unavailable) note = 'No motion sensor found on this device.';
  else if (!S.sensor.ok) note = 'Waiting for the motion sensor…';
  else if (!('wakeLock' in navigator)) note = 'Turn off auto-lock for this session.';
  const n = $('#sensorNote'); if (n.textContent !== note) n.textContent = note;
}
function renderTimer() {
  const s = S.session; if (!s) return;
  $('#timer').textContent = fmt(s.remainingMs);
}

function renderSummary() {
  const s = S.session || { focusedMs: 0, pickups: 0 };
  renderRating();
  $('#sumFocused').textContent = fmt(s.focusedMs);
  $('#sumPickups').textContent = String(s.pickups);
  $('#sumPickupsLabel').textContent = s.pickups === 1 ? 'pick-up' : 'pick-ups';
  $('#sumTitle').textContent = s.stoppedEarly ? 'Session ended' : s.pickups === 0 ? 'Your phone stayed down' : 'Session complete';
  const owesCard = $('#owesCard'), owesList = $('#owesList');
  owesList.textContent = '';
  if (S.mode === 'group') {
    const penalty = S.room.penalty;
    const owers = [...S.members.values()].filter((m) => (m.id === S.me.id ? s.pickups : m.pickups) > 0);
    owesCard.hidden = false;
    if (penalty === 'No penalty') owesList.appendChild(el('p', null, 'No stake this time.'));
    else if (owers.length === 0) owesList.appendChild(el('p', null, 'Nobody picked up their phone, so nobody owes anything.'));
    else owers.forEach((m) => owesList.appendChild(el('p', 'owe', (m.id === S.me.id ? 'You owe: ' : m.name + ' owes: ') + penalty)));
    if (penalty !== 'No penalty') owesList.appendChild(el('p', 'hint', 'Settle it among yourselves. No money goes through the app.'));
    renderTable('#sumMembers', { final: true, owes: true });
  } else {
    owesCard.hidden = true;
    $('#sumMembers').textContent = '';
  }
}

let toastTimer = null;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4500);
}

/* ---------- sound, vibration, wake lock ---------- */
let actx = null;
function unlockAudio() {
  unlockSpeech();
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch (e) {}
  loadClips();
}

function beep(freq, times) {
  if (!actx) return;
  try {
    let t = actx.currentTime;
    for (let i = 0; i < times; i++) {
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = freq; o.connect(g); g.connect(actx.destination);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.3, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      o.start(t); o.stop(t + 0.22); t += 0.3;
    }
  } catch (e) {}
}
function buzz(pattern) { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) {} }

/* ---------- voice ("Face down" / "Face up") ---------- */
const canSpeak = 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
let speechUnlocked = false, speechVoice = null;
const speechState = { worked: false, failed: '', clip: false };
// recorded clips of the alerts (see "recorded voice" below)
const CLIPS = {
  face_down: 'assets/voice/face-down.mp3', face_up: 'assets/voice/face-up.mp3',
  phone_moved: 'assets/voice/phone-moved.mp3', friend_picked_up: 'assets/voice/friend-picked-up.mp3',
};
const clipBuffers = {};
let clipsRequested = false, clipPlaying = null;
function pickVoice() {
  if (!canSpeak) return;
  try {
    speechVoice = C.bestVoice(speechSynthesis.getVoices() || [], SPEECH_LANG);   // the best-sounding one (js/core.js)
  } catch (e) {}
}
if (canSpeak) {
  pickVoice();
  try { speechSynthesis.addEventListener('voiceschanged', pickVoice); } catch (e) { try { speechSynthesis.onvoiceschanged = pickVoice; } catch (e2) {} }
}
// iPhone only allows speech after the user has tapped something, so a silent phrase is spoken on the first tap.
function unlockSpeech() {
  if (!canSpeak || !SPEAK_FACE_STATE || speechUnlocked) return;
  try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; u.lang = SPEECH_LANG; speechSynthesis.speak(u); speechUnlocked = true; } catch (e) {}
}
// Speaks the phrase. If speech is off or not available, runs fallback (a beep) instead.
function say(text, fallback) {
  const fb = () => { if (fallback) fallback(); };
  if (!SPEAK_FACE_STATE || !canSpeak || document.visibilityState !== 'visible') { fb(); return; }
  try {
    if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
    if (speechSynthesis.paused) speechSynthesis.resume();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = SPEECH_LANG; if (speechVoice) u.voice = speechVoice; u.rate = 0.95; u.pitch = 1; u.volume = 1;   // a touch slower: calmer
    u.onstart = () => { speechState.worked = true; };
    u.onerror = (e) => {
      const err = e && e.error;
      if (err === 'interrupted' || err === 'canceled') return; // replaced by a newer phrase
      speechState.failed = err || 'error'; fb();
    };
    speechSynthesis.speak(u);
  } catch (e) { speechState.failed = 'error'; fb(); }
}
function voiceStatus() {
  if (!SPEAK_FACE_STATE) return 'off (?voice=0)';
  if (!canSpeak && !Object.keys(clipBuffers).length) return 'not supported: beeps instead';
  if (speechState.clip) return 'yes (recorded voice)';
  if (speechState.worked) return 'yes (device voice ' + (speechVoice ? speechVoice.name : '') + ')';
  if (speechState.failed) return 'failed (' + speechState.failed + '): beeps instead';
  if (Object.keys(clipBuffers).length === Object.keys(CLIPS).length) return 'recorded voice ready (flip the phone to hear it)';
  return 'supported' + (speechVoice ? ', voice ' + speechVoice.name : '') + ' (flip the phone to hear it)';
}
/* ---------- recorded voice ---------- */
// The spoken alerts are recorded clips (assets/voice/, see CREDITS.txt there), so they sound natural on
// every phone and laptop. Speech built into the device sounds robotic on many of them (Linux, older
// Android), so it is only used if a clip cannot be played, and a beep after that.
function loadClips() {
  if (clipsRequested || !actx || !SPEAK_FACE_STATE) return;
  clipsRequested = true;
  for (const [name, url] of Object.entries(CLIPS)) {
    fetch(url).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
      // older Safari only has the callback form of decodeAudioData
      .then((data) => new Promise((resolve, reject) => { const p = actx.decodeAudioData(data, resolve, reject); if (p && p.then) p.then(resolve, reject); }))
      .then((buf) => { clipBuffers[name] = buf; })
      .catch(() => { /* this clip falls back to the device voice */ });
  }
}
function playClip(name) {
  const buf = clipBuffers[name];
  if (!buf || !actx || actx.state !== 'running') return false;
  try {
    if (clipPlaying) { try { clipPlaying.stop(); } catch (e) { /* already ended */ } }
    try { if (canSpeak && speechSynthesis.speaking) speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    const src = actx.createBufferSource(); src.buffer = buf; src.connect(actx.destination); src.start();
    clipPlaying = src; src.onended = () => { if (clipPlaying === src) clipPlaying = null; };
    speechState.worked = true; speechState.clip = true;
    return true;
  } catch (e) { return false; }
}
// Says one of the alerts: the recorded clip, else the device voice (text), else fallback (a beep).
function announce(clip, text, fallback) {
  if (SPEAK_FACE_STATE && document.visibilityState === 'visible' && playClip(clip)) return;
  say(text, fallback);
}
let wakeLock = null;
async function keepAwake() {
  if (wakeLock && !wakeLock.released) return;
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}
function releaseWake() { try { wakeLock && wakeLock.release(); } catch (e) {} wakeLock = null; }

/* ---------- sensor ---------- */
function setRaw(down) {
  const sn = S.sensor;
  if (down !== sn.raw) { sn.raw = down; sn.rawSince = performance.now(); }
}

/* ---------- stillness (is the phone lying still, or held in a hand?) ---------- */
// The logic is in js/core.js; these wrappers pass in this page's state.
function simulated() { return DEMO || S.sensor.unavailable; }
function updateMotion(now) { C.updateMotion(S.motion, now, simulated(), CFG); }
function resetMotion(now) { C.resetMotion(S.motion, now); }
function onOrientation(e) {
  if (DEMO || e.beta == null) return;
  const sn = S.sensor;
  sn.ok = true; sn.mode = 'orientation'; sn.count += 1;
  sn.beta = e.beta; sn.gamma = e.gamma || 0;
  const m = S.motion, now = performance.now();
  if (!m.hasRotationRate && m.prevOri) {
    // no rotation rate on this phone: estimate it from how fast the tilt changes
    const dt = (now - m.prevOri.t) / 1000;
    if (dt > 0.008 && dt < 0.5) {
      C.pushSample(m.rotS, now, Math.hypot(C.angleDiff(e.beta, m.prevOri.b), C.angleDiff(sn.gamma, m.prevOri.g)) / dt);
      m.seen = true;
    }
  }
  m.prevOri = { t: now, b: e.beta, g: sn.gamma };
  setRaw(C.orientationFaceDown(e.beta, sn.gamma, CFG));
}
function onMotion(e) {
  if (DEMO) return;
  const m = S.motion, now = performance.now();
  const r = e.rotationRate;
  if (r && (r.alpha != null || r.beta != null || r.gamma != null)) {
    m.hasRotationRate = true; m.seen = true;
    C.pushSample(m.rotS, now, Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0));
  }
  const la = e.acceleration, a = e.accelerationIncludingGravity;
  if (la && la.x != null) {
    m.seen = true; C.pushSample(m.linS, now, Math.hypot(la.x, la.y || 0, la.z || 0));
  } else if (a && a.x != null) {
    m.seen = true; C.pushSample(m.linS, now, C.gravityResidual(m, a, now));   // no gravity-free acceleration on this phone
  }
  if (!a || a.z == null) return;
  const sn = S.sensor;
  const z = isIOS ? -a.z : a.z; // iOS reports the opposite sign
  sn.z = z;
  if (sn.mode === 'orientation') return;   // orientation is preferred when both exist
  sn.ok = true; sn.mode = 'motion'; sn.count += 1;
  setRaw(C.gravityFaceDown(z, CFG));
}
async function enableSensors() {
  unlockAudio();
  if (DEMO) { S.sensor.unavailable = true; S.sensor.perm = 'demo mode'; return; }
  if (!window.isSecureContext) {
    S.sensor.unavailable = true; S.sensor.perm = 'blocked: page is not https';
    toast('Motion sensors only work on an https:// address. Using demo buttons instead.');
    return;
  }
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') throw new Error('denied');
      S.sensor.perm = 'granted';
    } else {
      S.sensor.perm = 'not needed on this phone';
    }
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      try { await DeviceMotionEvent.requestPermission(); } catch (e) {}
    }
  } catch (e) {
    S.sensor.unavailable = true; S.sensor.perm = 'refused';
    toast('Motion sensor permission was refused. Using demo buttons instead.');
    return;
  }
  if (!S.sensor.listening) {
    window.addEventListener('deviceorientation', onOrientation);
    window.addEventListener('devicemotion', onMotion);
    S.sensor.listening = true;
  }
  setTimeout(() => { if (!S.sensor.ok) { S.sensor.unavailable = true; render(); } }, 2500);
}
function updateDebounce(now) {
  const sn = S.sensor;
  updateMotion(now);
  const r = C.nextFace(sn, now, C.isStill(S.motion, now, simulated(), CFG), C.isMovingLong(S.motion, now, CFG), CFG);
  if (r.down === sn.faceDown) return;
  sn.faceDown = r.down;
  const sample = { beta: round1(sn.beta), gamma: round1(sn.gamma), z: round1(sn.z), rot: round2(S.motion.rot || 0), acc: round3(S.motion.lin || 0) };
  if (r.down) sn.downSample = sample; else sn.upSample = sample;
  onTestFlip(r.down, r.reason);
  onFaceChange(r.down, r.reason);
}
function round1(v) { return C.round(v, 1); }
function round2(v) { return C.round(v, 2); }
function round3(v) { return C.round(v, 3); }

/* ---------- session logic ---------- */
function newSession(min) {
  const ms = min * 60000;
  return {
    id: rid(8), createdAt: Date.now(), startedAt: null, endedAt: null,
    phase: 'setup', durationMs: ms, remainingMs: ms, focusedMs: 0, pickups: 0, stoppedEarly: false,
    stretches: [], stretchStartMs: null, events: [], rating: null, saved: false,
    screenOffAt: null, screenOffMs: 0,   // screen off while face-down: when it started, and total time credited
  };
}
function logEvent(type, extra) {
  const s = S.session; if (!s) return;
  s.events.push({ t: Date.now(), type, focusedSec: Math.round(s.focusedMs / 1000) });
  track(type, Object.assign({ focus_session: s.id, focused_sec: Math.round(s.focusedMs / 1000), pickups: s.pickups }, extra));
}
function openStretch() { const s = S.session; if (s && s.stretchStartMs == null) s.stretchStartMs = s.focusedMs; }
function closeStretch() {
  const s = S.session; if (!s || s.stretchStartMs == null) return;
  const len = s.focusedMs - s.stretchStartMs;
  if (len > 0) s.stretches.push(len);
  s.stretchStartMs = null;
}
function myStatus() {
  const s = S.session;
  if (!s) return 'lobby';
  // screen turned off while the phone lies face-down: still focusing
  if (document.visibilityState === 'hidden' && s.phase !== 'done' && !s.screenOffAt) return 'away';
  return { setup: 'getting_ready', armed: 'ready', focusing: 'focusing', paused: 'phone_up', done: 'done' }[s.phase];
}
function onFaceChange(down, reason) {
  const s = S.session; if (!s) return;
  if (down) {
    if (s.phase === 'armed' || s.phase === 'paused') {
      if (!s.startedAt) s.startedAt = Date.now();
      logEvent(s.phase === 'armed' ? 'face_down_start' : 'face_down_resume');
      s.phase = 'focusing'; openStretch(); $('#overlay').hidden = true; keepAwake(); prepareLeaveAlert();
      announce('face_down', SAY_FACE_DOWN, () => beep(1046, 1));
      publishPresence(); render();
    }
  } else if (s.phase === 'focusing') {
    registerPickup(reason === 'pickup_motion' ? 'pickup_motion' : undefined);
  }
}
// Keeps a ready-encrypted "left the app" alert while focusing in a group (see registerPickup).
let leaveAlert = null;
function registerPickup(reason) {
  const s = S.session;
  closeStretch(); s.pickups += 1; logEvent(reason || 'pickup');
  s.phase = 'paused';
  S.sensor.faceDown = false;   // to resume, the phone must be confirmed face-down and still again
  const moved = reason === 'pickup_motion';
  buzz([250, 120, 250]); announce(moved ? 'phone_moved' : 'face_up', moved ? SAY_MOVED : SAY_FACE_UP, () => beep(880, 2));
  const group = S.mode === 'group';
  $('#overlayTitle').textContent = moved ? 'Your phone is moving' : 'You picked up your phone';
  $('#overlayText').textContent = (moved
    ? 'It is face-down but moving, so it is probably in your hand. Lay it on a still surface to continue.'
    : 'Timer paused. Put it back face-down to continue.') +
    (group ? ' Your group can see it.' + (S.room.penalty !== 'No penalty' ? ' Stake: ' + S.room.penalty + '.' : '') : '');
  $('#overlay').hidden = false;
  if (group && S.net) {
    // Leaving the app: the phone freezes the page almost at once, too fast to encrypt, so the alert
    // prepared in advance goes out immediately.
    if (reason === 'left_app' && leaveAlert && leaveAlert.pickups === s.pickups && leaveAlert.net === S.net) S.net.sendNow('events', leaveAlert.txt);
    else S.net.pub('events', { type: 'pickup', id: S.me.id, name: S.me.name, pickups: s.pickups, reason: reason || 'pickup' });
    leaveAlert = null;
  }
  publishPresence(); render();
}
function prepareLeaveAlert() {
  const s = S.session, net = S.net;
  if (S.mode !== 'group' || !net || !s) return;
  const pickups = s.pickups + 1;
  net.prepare('events', { type: 'pickup', id: S.me.id, name: S.me.name, pickups, reason: 'left_app' })
    .then((txt) => { if (S.net === net && S.session === s && s.pickups === pickups - 1) leaveAlert = { txt, pickups, net }; })
    .catch(() => {});
}
// endedAt: when the planned time ran out, if that was earlier than now (for example while the screen was off).
function completeSession(early, endedAt) {
  const s = S.session; if (!s || s.phase === 'done') return;
  closeStretch(); logEvent(early ? 'stopped_early' : 'completed');
  s.phase = 'done'; s.stoppedEarly = !!early; s.endedAt = endedAt || Date.now(); s.screenOffAt = null;
  $('#overlay').hidden = true;
  if (!early) { buzz([100, 80, 100, 80, 300]); beep(660, 3); }
  saveSession(s);
  releaseWake(); publishPresence(); show('summary');
}

/* ---------- saved sessions and CSV export ---------- */
function loadList(key) { try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function saveList(key, list) { try { localStorage.setItem(key, JSON.stringify(list.slice(-500))); } catch (e) {} }
function localTs(t) { return t ? new Date(t).toLocaleString('sv-SE').replace('T', ' ') : ''; }
// One row of the CSV export (saved on the phone). tracker.trackSession() removes the typed text before sending it.
function sessionRecord(s) {
  const group = S.mode === 'group' && S.room;
  const st = C.sessionStats(s);
  return {
    session_id: s.id,
    start_time: localTs(s.startedAt || s.createdAt),   // phone's local time, easy to read
    end_time: localTs(s.endedAt),
    start_utc: new Date(s.startedAt || s.createdAt).toISOString(),   // exact time, the same in every time zone
    end_utc: s.endedAt ? new Date(s.endedAt).toISOString() : '',
    name: S.me.name,
    mode: S.mode,
    room: group ? S.room.code : '',
    room_id: group ? S.room.roomId || '' : '',
    planned_min: st.planned_min,
    focused_min: st.focused_min,
    pickups: st.pickups,
    pickups_per_hour: st.pickups_per_hour,
    longest_uninterrupted_min: st.longest_uninterrupted_min,
    avg_uninterrupted_min: st.avg_uninterrupted_min,
    focus_stretches: st.focus_stretches,
    screen_off_min: C.round(s.screenOffMs / 60000, 2),   // part of focused_min while the screen was off (not watched by sensors)
    ended_early: s.stoppedEarly ? 'yes' : 'no',
    penalty: group ? S.room.penalty : '',
    self_rating: s.rating == null ? '' : s.rating,
    sensor: simulated() ? 'simulated' : (S.sensor.mode || 'unknown'),
    test_speed: SPEED,
    app_version: VERSION,
  };
}
function saveSession(s) {
  const rec = sessionRecord(s);
  const list = loadList('stpd_sessions').filter((r) => r.session_id !== s.id);
  list.push(rec); saveList('stpd_sessions', list);
  tracker.trackSession(rec);
  if (!s.saved) {
    const ev = loadList('stpd_events');
    s.events.forEach((e) => ev.push({ session_id: s.id, time: localTs(e.t), event: e.type, focused_sec: e.focusedSec }));
    saveList('stpd_events', ev);
  }
  s.saved = true;
}
const toCSV = C.toCSV;
function downloadCSV(name, rows) {
  if (!rows.length) { toast('Nothing to download yet.'); return; }
  const blob = new Blob(['﻿' + toCSV(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}
function fileStamp() { return new Date().toLocaleString('sv-SE').slice(0, 16).replace(/[ :]/g, '-'); }

/* ---------- main loop (5 times a second) ---------- */
const loop = { lastTick: performance.now(), lastPresence: 0, lastStaleRender: 0, lastRowRender: 0, lastRateAt: performance.now(), lastCount: 0, lastMotionLog: 0 };
function tickTimer(now, dt) {
  const s = S.session;
  if (!s || s.phase !== 'focusing' || document.visibilityState !== 'visible') return;
  if (C.advance(s, dt)) { completeSession(false); return; }
  if (S.screen !== 'session') return;
  renderTimer();
  if (S.mode === 'group' && now - loop.lastRowRender > 1000) { loop.lastRowRender = now; renderTable('#sessMembers', { stats: true }); }
}
function tickGroup(now) {
  // Status and room settings are re-sent every 5 s. The public servers do not reliably keep messages for
  // people who join later, so nobody depends on that: a newcomer has everything within 5 s at most.
  if (S.mode === 'group' && S.net && now - loop.lastPresence > 5000) { publishPresence(); if (S.isHost) publishConfig(); }
  // re-render now and then so members who stopped sending show "no signal"
  if ((S.screen === 'lobby' || S.screen === 'session' || S.screen === 'summary') && now - loop.lastStaleRender > 5000) {
    loop.lastStaleRender = now;
    if (S.screen !== 'session') render(); else if (S.mode === 'group') renderTable('#sessMembers', { stats: true });
  }
}
function tickSensorInfo(now) {
  if (now - loop.lastRateAt >= 1000) {
    S.sensor.rate = Math.round((S.sensor.count - loop.lastCount) * 1000 / (now - loop.lastRateAt));
    loop.lastCount = S.sensor.count; loop.lastRateAt = now;
  }
  const s = S.session;
  if (S.screen === 'session' && s && (s.phase === 'armed' || s.phase === 'paused')) { renderStateText(); renderSensorNote(); }
  if (S.test.running && now - loop.lastMotionLog >= 1000) {
    loop.lastMotionLog = now;
    const m = S.motion, log = S.test.motionLog;
    log.push((S.sensor.raw ? 'down' : 'up') + ' rot ' + (m.rot == null ? '-' : round2(m.rot)) + ' acc ' + (m.lin == null ? '-' : round3(m.lin)));
    if (log.length > 180) log.shift();
  }
  if (S.screen === 'test') renderTest();
}
setInterval(() => {
  const now = performance.now(); const dt = (now - loop.lastTick) * SPEED; loop.lastTick = now;
  updateDebounce(now);
  tickTimer(now, dt);
  tickGroup(now);
  tickSensorInfo(now);
}, 200);

document.addEventListener('visibilitychange', () => {
  const s = S.session;
  if (document.visibilityState === 'hidden') {
    // Leaving the app counts as a pick-up, unless the phone was lying face-down and still
    // (then the screen simply turned off). A phone held face-down in the hand is never still.
    const now = performance.now(); updateMotion(now);
    const m = S.motion, movedRecently = m.moving || now - m.lastMovingAt < 2000;
    if (s && s.phase === 'focusing' && !simulated() && (!S.sensor.raw || movedRecently)) registerPickup('left_app');
    else if (s && s.phase === 'focusing') {
      // The timer cannot run while the screen is off, so the time is added when the app is visible again.
      s.screenOffAt = Date.now();
      logEvent('screen_off_while_down');
    }
    publishPresence();
  } else {
    if (s && s.screenOffAt) creditScreenOff(s);
    if (s && s.phase !== 'done' && s.phase !== 'setup') logEvent('back_in_app');
    loop.lastTick = performance.now();
    resetMotion(loop.lastTick);   // old readings are stale: stillness must be confirmed again
    if (s && s.phase !== 'done' && s.phase !== 'setup') keepAwake();
    publishPresence(); render();
  }
});
// Adds the time the screen was off (phone face-down and still) to the focused time.
// If the planned time ran out meanwhile, the session ends at the moment it ran out.
function creditScreenOff(s) {
  const offAt = s.screenOffAt; s.screenOffAt = null;
  if (s.phase !== 'focusing') return;
  const offMs = Math.max(0, Date.now() - offAt);
  const before = s.remainingMs;
  const finished = C.advance(s, offMs * SPEED);
  // This time was not watched by the sensors (they stop while the screen is off), so it is also kept
  // apart (screen_off_min) for the analysis to include or exclude.
  s.screenOffMs += before - s.remainingMs;
  logEvent('screen_on', { off_sec: Math.round(offMs / 1000), credited_sec: Math.round((before - s.remainingMs) / 1000) });
  if (finished) completeSession(false, offAt + Math.round(before / SPEED));
}

/* ---------- group sync ---------- */
// Group sessions use a public MQTT server. Every message is encrypted with a key made from the room
// code, on a topic name also made from the code (js/group-net.js, js/room-crypto.js), so people on the
// server who do not know the code can neither read nor fake messages. The host signs the room settings.
// Each status message carries an increasing number (at). Messages travel through two servers, so an
// older one can arrive after a newer one; members keep only the newest per person (memberAt).
let lastAt = 0;
function nextAt() { lastAt = Math.max(Date.now(), lastAt + 1); return lastAt; }
const memberAt = new Map();   // member id -> newest "at" seen, kept after they leave (no ghosts)
function isOlder(id, at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return false;   // older app versions, or a "gone" sent by the server
  if (at <= (memberAt.get(id) || 0)) return true;
  memberAt.set(id, at);
  return false;
}
function publishPresence() {
  if (S.mode !== 'group' || !S.net) return;
  loop.lastPresence = performance.now();
  const s = S.session;
  const me = {
    id: S.me.id, name: S.me.name, status: myStatus(),
    focusedSec: s ? Math.round(s.focusedMs / 1000) : 0,
    remainingSec: s ? Math.round(s.remainingMs / 1000) : 0,
    pickups: s ? s.pickups : 0,
    at: nextAt(),
  };
  S.net.pub('members/' + S.me.id, me, true);
}
let configChain = Promise.resolve();
function publishConfig() {
  if (!S.net || !S.isHost || !S.hostKey) return;
  const r = S.room, net = S.net, key = S.hostKey;
  r.issuedAt = Math.max(Date.now(), (r.issuedAt || 0) + 1);   // members ignore settings older than what they have
  const cfg = { durationMin: r.durationMin, penalty: r.penalty, host: r.host, state: r.state, startedAt: r.startedAt || null, roomId: r.roomId, issuedAt: r.issuedAt };
  configChain = configChain.then(async () => {
    const msg = await RoomCrypto.signConfig(key.privateKey, key.publicJwk, cfg);
    if (S.net === net) net.pub('config', msg, true);
  }).catch((e) => console.error('could not sign the room settings', e));
}
async function onNetMessage(sub, data) {
  if (!data || typeof data !== 'object' || !S.room) return;
  if (sub === 'config') {
    const room = S.room;
    // Only settings signed by this room's host count. The host's key is remembered the first time.
    const kid = RoomCrypto.keyId(data.hostKey);
    if (!kid || (room.hostKeyId && room.hostKeyId !== kid)) return;
    if (!(await RoomCrypto.verifyConfig(data)) || S.room !== room) return;
    const issuedAt = Number(data.issuedAt) || 0;
    if (room.issuedAt && issuedAt <= room.issuedAt) return;   // same or older than what we have (replayed)
    const state = ['lobby', 'running', 'ended'].includes(data.state) ? data.state : 'lobby';
    Object.assign(room, {
      hostKeyId: kid, issuedAt, roomId: str(data.roomId, 20),
      durationMin: clamp(data.durationMin, 1, 240), penalty: str(data.penalty, 60) || 'No penalty',
      host: str(data.host, 20), state, startedAt: Number(data.startedAt) || null,
    });
    if (state === 'running' && !S.session) startGroupSession();
    else if (state === 'ended' && S.session && S.session.phase !== 'done') completeSession(true);
    render();
  } else if (sub.startsWith('members/')) {
    const id = str(sub.slice(8), 20);
    if (isOlder(id, data.at)) return;   // arrived late through the slower server
    if (data.gone) {
      // During a session, someone whose phone dropped off stays at the table as "Left the app".
      const m = S.members.get(id);
      if (m && S.session && S.session.phase !== 'done' && m.status !== 'done') { m.status = 'away'; m.receivedAt = Date.now(); }
      else S.members.delete(id);
      render(); return;
    }
    // Someone new: answer at once (status, and the host its settings), so they see the room right away.
    if (!S.members.has(id) && id !== S.me.id) { publishPresence(); if (S.isHost) publishConfig(); }
    S.members.set(id, {
      id, name: str(data.name, 24) || 'Someone', status: SEAT[data.status] ? data.status : 'lobby',
      focusedSec: clamp(data.focusedSec, 0, 86400), remainingSec: clamp(data.remainingSec, 0, 86400),
      pickups: clamp(data.pickups, 0, 999), receivedAt: Date.now(),
    });
    if (S.screen === 'session') renderTable('#sessMembers', { stats: true }); else render();
  } else if (sub === 'events') {
    if (data.type !== 'pickup' || data.id === S.me.id) return;
    const name = str(data.name, 24) || 'Someone';
    // their seat flips at once, without waiting for their next status message
    const m = S.members.get(str(data.id, 20));
    if (m) {
      m.status = data.reason === 'left_app' ? 'away' : 'phone_up';
      m.pickups = Math.max(m.pickups, clamp(data.pickups, 0, 999)); m.receivedAt = Date.now();
    }
    const pen = S.room.penalty && S.room.penalty !== 'No penalty' ? ' Stake: ' + S.room.penalty + '.' : '';
    toast(name + ' picked up their phone.' + pen);
    // Our phone is probably lying face-down, so the text alone would go unseen: say it, and vibrate.
    if (S.screen === 'session') { announce('friend_picked_up', SAY_OTHER_UP(name), () => beep(660, 2)); buzz([120, 80, 120]); }
    render();
  }
}
function setNetStatus(t) { S.netStatus = t; if (S.screen === 'lobby' || S.screen === 'session') render(); }

// Loads the MQTT library (kept in vendor/) the first time a group session starts.
function loadMqtt() {
  if (window.mqtt) return Promise.resolve(window.mqtt);
  return new Promise((resolve) => {
    const sc = document.createElement('script'); sc.src = MQTT_LIB; sc.async = true;
    const t = setTimeout(() => resolve(null), 10000);
    sc.onload = () => { clearTimeout(t); resolve(window.mqtt || null); };
    sc.onerror = () => { clearTimeout(t); resolve(null); };
    document.head.appendChild(sc);
  });
}
// Connection and encryption are in js/group-net.js.
function connectNet(code) {
  return GroupNet.connectRoom({
    code, memberId: S.me.id, transport: TRANSPORT, brokers: BROKERS, randomId: rid, loadMqtt,
    onMessage: onNetMessage, onStatus: setNetStatus, onConnect: onNetConnect,
    onFallback: () => toast('Could not reach the sync server. Group mode only works between tabs on this device.'),
    onError: (e) => console.error('group sync', e),
  });
}

function onNetConnect() { if (S.isHost) publishConfig(); publishPresence(); render(); }

async function joinRoom(code, asHost) {
  if (!window.crypto || !crypto.subtle) {   // encryption needs https:// (or localhost)
    toast('Group sessions need the https:// address of the app.');
    S.mode = 'solo'; S.isHost = false; S.room = null; show('home'); return;
  }
  S.mode = 'group'; S.isHost = asHost; S.members.clear(); memberAt.clear(); S.session = null;
  if (!asHost) S.room = { code, state: 'lobby' };
  const room = S.room;
  show('lobby');
  if (asHost) {
    S.hostKey = await RoomCrypto.newHostKey();
    room.hostKeyId = RoomCrypto.keyId(S.hostKey.publicJwk);
  }
  const net = await connectNet(code);
  if (S.room !== room) { net.close(); return; }   // left the room while connecting
  S.net = net;
  render();
}
function startGroupSession() {
  S.session = newSession(S.room.durationMin);
  track('session_created', { focus_session: S.session.id, mode: 'group', room_id: S.room.roomId, planned_min: S.room.durationMin, penalty_kind: C.penaltyKind(S.room.penalty) });
  show('session'); publishPresence();
}
function leaveRoom() {
  if (S.net) {
    S.net.sayGone();                                                // at once, in case the page closes now
    S.net.pub('members/' + S.me.id, { gone: true, at: nextAt() }, true);   // numbered, so a late status cannot bring us back
    S.net.close();                                                  // waits for the message above to be sent
  }
  S.net = null; S.session = null; S.room = null; S.hostKey = null; S.members.clear(); S.isHost = false; S.mode = 'solo';
  releaseWake(); $('#overlay').hidden = true; show('home');
}

/* ---------- UI wiring ---------- */
// The name is asked once (welcome screen) and can be changed on the "You" screen.
function setName(raw) {
  const n = String(raw || '').trim().slice(0, 24);
  if (!n) return false;
  S.me.name = n; store.set('stpd_name', n);
  if (S.mode === 'group') publishPresence();
  return true;
}
// Invite links carry the code after # (#join=...), so it is never sent to the web server or kept in its logs.
const joinParam = normalizeCode(new URLSearchParams(location.hash.slice(1)).get('join') || params.get('join'));
if (joinParam) {
  $('#joinCode').value = prettyCode(joinParam);
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* keep the hash */ }
}
// Usernames (koki#4821) are the person's ID for the study: the same on every phone they type it on.
function randomInt(n) { return crypto.getRandomValues(new Uint32Array(1))[0] % n; }
function setUsername(u) { S.me.username = u; store.set('stpd_username', u); }
if (S.me.name && !S.me.username) setUsername(C.makeUsername(S.me.name, randomInt));   // people from before v0.9

function startScreen() { return !S.me.name ? 'welcome' : joinParam ? 'join' : 'home'; }

$('#name').value = S.me.name;
$('#btnWelcomeGo').addEventListener('click', () => {
  const err = $('#welcomeError');
  const typed = $('#restoreUsername').value.trim();
  const restored = C.normalizeUsername(typed);
  if (typed && !restored) {
    err.textContent = 'A username looks like koki#4821. Check it, or leave it empty.'; $('#restoreUsername').focus(); return;
  }
  // with a username and no name, the name comes from the username (koki#4821 -> Koki)
  const base = restored ? restored.split('#')[0].replace(/_/g, ' ') : '';
  const name = $('#name').value.trim() || (base && base.charAt(0).toUpperCase() + base.slice(1));
  if (!setName(name)) { err.textContent = 'Type your first name to continue.'; $('#name').focus(); return; }
  err.textContent = '';
  setUsername(restored || C.makeUsername(S.me.name, randomInt));
  if (restored) toast('Welcome back, ' + restored + '.');
  show(joinParam ? 'join' : 'home');
  if (TRACK_ENDPOINT && !tracker.consent()) askConsent();
});
$('#name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btnWelcomeGo').click(); });

$('#btnMe').addEventListener('click', () => show('me'));
$('#btnMeBack').addEventListener('click', () => show('home'));
function copyUsername() {
  if (!navigator.clipboard) { toast('Your username: ' + S.me.username); return; }
  navigator.clipboard.writeText(S.me.username).then(() => toast('Username copied: ' + S.me.username), () => toast('Your username: ' + S.me.username));
}
$('#btnUsername').addEventListener('click', copyUsername);
$('#homeUsername').addEventListener('click', copyUsername);
$('#restoreUsername').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btnWelcomeGo').click(); });
$('#meName').addEventListener('change', (e) => {
  if (setName(e.target.value)) toast('Name saved.'); else e.target.value = S.me.name;
  renderMe();
});

$('#btnCreate').addEventListener('click', () => { S.mode = 'group'; S.isHost = true; show('setup'); });
$('#btnSolo').addEventListener('click', () => { S.mode = 'solo'; S.isHost = false; show('setup'); });
$('#btnJoinOpen').addEventListener('click', () => { $('#homeError').textContent = ''; show('join'); $('#joinCode').focus(); });
$('#btnJoinBack').addEventListener('click', () => show('home'));
$('#joinCode').addEventListener('input', (e) => {   // shows the code as ABCD EFGH while typing
  const code = normalizeCode(e.target.value);
  const pretty = code.length > 4 ? prettyCode(code) : code;
  if (e.target.value !== pretty) e.target.value = pretty;
});
$('#joinCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btnJoin').click(); });
$('#btnJoin').addEventListener('click', () => {
  const code = normalizeCode($('#joinCode').value);
  if (code.length !== ROOM_CODE_LEN) { $('#homeError').textContent = 'Room codes are 8 letters or digits, like ABCD EFGH.'; return; }
  $('#homeError').textContent = '';
  unlockAudio(); joinRoom(code, false);
});

$('#durationChips').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  S.setup.durationMin = Number(c.dataset.min); $('#customMin').value = ''; renderSetup();
});
$('#customMin').addEventListener('input', (e) => { const v = Number(e.target.value); if (v >= 1 && v <= 240) { S.setup.durationMin = Math.round(v); renderSetup(); } });
$('#penaltyChips').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  S.setup.penalty = c.dataset.penalty; $('#customPenalty').value = ''; renderSetup();
});
$('#customPenalty').addEventListener('input', (e) => { const v = e.target.value.trim(); if (v) { S.setup.penalty = v.slice(0, 60); renderSetup(); } });
$('#btnSetupBack').addEventListener('click', () => { S.isHost = false; show('home'); });
$('#btnSetupGo').addEventListener('click', () => {
  unlockAudio();
  if (S.mode === 'solo') { S.session = newSession(S.setup.durationMin); track('session_created', { focus_session: S.session.id, mode: 'solo', planned_min: S.setup.durationMin }); show('session'); return; }
  S.room = { code: roomCode(), roomId: rid(10), durationMin: S.setup.durationMin, penalty: S.setup.penalty, host: S.me.id, state: 'lobby', startedAt: null };
  joinRoom(S.room.code, true);
});
// Uses the phone's share sheet (WhatsApp, LINE, ...) when there is one, otherwise copies the link.
$('#btnCopy').addEventListener('click', async () => {
  const link = location.origin + location.pathname + '#join=' + S.room.code;
  const text = 'Study with me, phones down. Room code ' + prettyCode(S.room.code);
  if (navigator.share) {
    try { await navigator.share({ title: 'Study Together, Phones Down', text, url: link }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(text + ': ' + link); toast('Invite link copied. Send it to your friends.'); }
  catch (e) { toast('Send your friends this code: ' + prettyCode(S.room.code)); }
});
$('#btnStartAll').addEventListener('click', () => {
  if (S.members.size < 2) return;
  S.room.state = 'running'; S.room.startedAt = Date.now();
  publishConfig(); if (!S.session) startGroupSession();
});
$('#btnLeaveLobby').addEventListener('click', leaveRoom);
$('#btnEnable').addEventListener('click', async () => {
  await enableSensors(); keepAwake();
  if (S.session && S.session.phase === 'setup') { S.session.phase = 'armed'; logEvent('ready'); }
  publishPresence(); render();
});
$('#btnSimDown').addEventListener('click', () => { S.motion.sim = false; setRaw(true); });
$('#btnSimUp').addEventListener('click', () => { S.motion.sim = false; setRaw(false); });
$('#btnSimHeld').addEventListener('click', () => { S.motion.sim = true; setRaw(true); });
$('#btnOverlaySim').addEventListener('click', () => { S.motion.sim = false; setRaw(true); });
$('#btnOverlayClose').addEventListener('click', () => { $('#overlay').hidden = true; });
$('#btnEnd').addEventListener('click', () => {
  if (S.mode === 'group' && S.isHost) { S.room.state = 'ended'; publishConfig(); }
  completeSession(true);   // members leave from the summary screen, so their session is saved first
});
function finishSession() { if (S.mode === 'group') leaveRoom(); else { S.session = null; show('home'); } }
$('#btnHome').addEventListener('click', finishSession);
window.addEventListener('pagehide', () => { if (S.net) S.net.sayGone(); });

/* ---------- summary: rating and export ---------- */
$('#ratingChips').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c || !S.session) return;
  S.session.rating = Number(c.dataset.r);
  saveSession(S.session); renderRating(); toast('Rating saved.');
});
function renderRating() {
  const r = S.session ? S.session.rating : null;
  document.querySelectorAll('#ratingChips .chip').forEach((c) => c.setAttribute('aria-pressed', String(Number(c.dataset.r) === r)));
}
$('#btnCsvThis').addEventListener('click', () => {
  if (!S.session) return;
  downloadCSV('focus-session-' + fileStamp() + '.csv', [sessionRecord(S.session)]);
});

/* ---------- sensor test ---------- */
function onTestFlip(down, reason) {
  if (S.screen !== 'test' || !S.test.running) return;
  if (down) { S.test.flips += 1; announce('face_down', SAY_FACE_DOWN, () => beep(1046, 1)); buzz(80); }
  else if (reason === 'pickup_motion') { S.test.moved += 1; announce('phone_moved', SAY_MOVED, () => beep(392, 2)); buzz([40, 60, 40]); }
  else { S.test.ups += 1; announce('face_up', SAY_FACE_UP, () => beep(392, 1)); buzz([40, 60, 40]); }
}
function renderTest() {
  const sn = S.sensor, t = S.test;
  const badge = $('#testBadge');
  if (!t.running) { badge.className = 'badge'; badge.textContent = 'Not started'; }
  else if (!sn.ok) { badge.className = 'badge'; badge.textContent = sn.unavailable ? 'No sensor data' : 'Waiting for sensor…'; }
  else if (sn.faceDown) { badge.className = 'badge down'; badge.textContent = 'Face-down'; }
  else if (sn.raw && S.motion.moving) { badge.className = 'badge moving'; badge.textContent = 'Face-down, but moving'; }
  else if (sn.raw) { badge.className = 'badge'; badge.textContent = 'Face-down. Hold still…'; }
  else { badge.className = 'badge up'; badge.textContent = 'Face-up or in hand'; }
  const fmtNum = (v) => (v == null ? '–' : (Math.round(v * 10) / 10).toFixed(1));
  $('#tSecure').textContent = window.isSecureContext ? 'yes' : 'NO: open the https:// address';
  $('#tPerm').textContent = sn.perm;
  $('#tMode').textContent = sn.mode === 'orientation' ? 'orientation (gyro + accelerometer)' : sn.mode === 'motion' ? 'accelerometer only' : '–';
  $('#tRate').textContent = t.running ? String(sn.rate) : '–';
  $('#tBeta').textContent = fmtNum(sn.beta) + '°';
  $('#tGamma').textContent = fmtNum(sn.gamma) + '°';
  $('#tZ').textContent = fmtNum(sn.z);
  $('#tFlips').textContent = t.flips + ' down / ' + t.ups + ' up / ' + t.moved + ' moved';
  const m = S.motion;
  $('#tStill').textContent = !t.running ? '–' : !m.seen ? 'no motion readings (stillness check off)' : !m.available ? 'waiting…' : m.moving ? 'no, moving' : 'yes';
  $('#tRot').textContent = m.rot == null ? '–' : round2(m.rot) + ' °/s (limit ' + CFG.MOTION_ROT_LIMIT + ')';
  $('#tAcc').textContent = m.lin == null ? '–' : round3(m.lin) + ' m/s² (limit ' + CFG.MOTION_ACC_LIMIT + ')';
  $('#tWake').textContent = t.wake || '–';
  $('#tVib').textContent = 'vibrate' in navigator ? 'supported' : 'not supported (normal on iPhone)';
  $('#tVoice').textContent = voiceStatus();
}
$('#btnTest').addEventListener('click', () => show('test'));

/* ---------- tracking: consent and listeners ---------- */
function renderConsentButton() {
  const c = tracker.consent();
  $('#consentValue').textContent = !TRACK_ENDPOINT ? 'Off for this link' : c === 'yes' ? 'Shared' : c === 'no' ? 'Not shared' : 'Not chosen';
}
function askConsent() { if (TRACK_ENDPOINT) { $('#consent').hidden = false; $('#btnConsentYes').focus(); } }
function trackAppOpen() { track('app_open', { screen_w: screen.width, screen_h: screen.height, lang: navigator.language }); }
function setConsent(v) {
  const before = tracker.consent();
  tracker.setConsent(v); $('#consent').hidden = true; renderConsentButton();   // 'no' also deletes what was waiting
  toast(v === 'yes' ? 'Thanks. Usage data is shared.' : 'Usage data is not shared.');
  if (v === 'yes' && before !== 'yes') { track('consent_given'); trackAppOpen(); tracker.flush(true); }
}
$('#btnConsentYes').addEventListener('click', () => setConsent('yes'));
$('#btnConsentNo').addEventListener('click', () => setConsent('no'));
$('#btnConsent').addEventListener('click', askConsent);
// Every tap on a button or choice chip. Typed text (names, codes) is never sent.
document.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b || b.id === 'btnConsentYes' || b.id === 'btnConsentNo') return;
  const d = b.dataset;
  const target = b.id || (d.min ? 'duration_' + d.min : d.penalty ? 'penalty_chip' : d.r ? 'rating_' + d.r : 'button');
  track('click', { target, label: (b.textContent || '').trim().replace(/\s+/g, ' ') });
}, true);
setInterval(() => tracker.flush(), TRACK_FLUSH_MS);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { track('app_hidden'); tracker.beacon(); } else { track('app_visible'); tracker.flush(true); } });
window.addEventListener('pagehide', () => tracker.beacon());
window.addEventListener('online', () => tracker.flush(true));
let clearArmed = false;   // "Delete all saved sessions" needs a second tap
// Leaves the sensor test or history, back to the "You" screen.
function leaveSubpage() {
  clearArmed = false;
  if (S.screen === 'test' && S.test.running) {
    const sn = S.sensor, m = S.motion;
    track('sensor_test_result', {
      sensor: sn.mode || 'none', permission: sn.perm, readings_per_second: sn.rate, face_down: S.test.flips, face_up: S.test.ups, moved: S.test.moved,
      motion_source: m.hasRotationRate ? 'rotationRate' : m.seen ? 'orientation change' : 'none', wake: S.test.wake, voice: voiceStatus(),
      down_beta: sn.downSample ? sn.downSample.beta : null, down_rot: sn.downSample ? sn.downSample.rot : null, down_acc: sn.downSample ? sn.downSample.acc : null,
    });
  }
  S.test.running = false; $('#btnTestStart').textContent = 'Start sensor test';
  releaseWake(); show('me');
}
$('#btnTestBack').addEventListener('click', leaveSubpage);
$('#btnTestStart').addEventListener('click', async () => {
  await enableSensors();
  S.test.running = true; S.test.flips = 0; S.test.ups = 0; S.test.moved = 0; S.test.motionLog = [];
  if (!('wakeLock' in navigator)) S.test.wake = 'not supported: turn off auto-lock';
  else { await keepAwake(); S.test.wake = wakeLock && !wakeLock.released ? 'yes' : 'failed: turn off auto-lock'; }
  $('#btnTestStart').textContent = 'Restart sensor test';
  renderTest();
});
$('#btnTestCopy').addEventListener('click', async () => {
  const sn = S.sensor;
  const report = {
    app_version: VERSION, date: localTs(Date.now()), device: navigator.userAgent,
    https: window.isSecureContext, permission: sn.perm, sensor: sn.mode, readings_per_second: sn.rate,
    face_down_detections: S.test.flips, pick_up_detections: S.test.ups, moved_detections: S.test.moved,
    motion_limits: { rot_deg_per_s: CFG.MOTION_ROT_LIMIT, acc_m_per_s2: CFG.MOTION_ACC_LIMIT }, motion_source: S.motion.hasRotationRate ? 'rotationRate' : S.motion.seen ? 'orientation change' : 'none',
    motion_log_per_second: S.test.motionLog,
    last_face_down_values: sn.downSample, last_face_up_values: sn.upSample,
    screen_kept_awake: S.test.wake, vibration: 'vibrate' in navigator,
    voice: voiceStatus(), voice_name: speechVoice ? speechVoice.name + ' (' + speechVoice.lang + ')' : null,
  };
  const text = JSON.stringify(report, null, 2);
  try { await navigator.clipboard.writeText(text); toast('Results copied. Paste them into the team chat.'); }
  catch (e) { toast('Could not copy automatically. Take a screenshot of this screen instead.'); }
});

/* ---------- history ---------- */
function renderHistory() {
  const list = loadList('stpd_sessions').slice().reverse();
  $('#histId').textContent = 'Username: ' + S.me.username + '. Device ID: ' + tracker.userId + (tracker.previousUserId ? '. Earlier ID: ' + tracker.previousUserId : '');
  $('#histSummary').textContent = list.length ? plural(list.length, 'session', 'sessions') + ' saved on this phone.' : 'No sessions yet. Each session you finish is saved here.';
  const ul = $('#histList'); ul.textContent = '';
  list.slice(0, 50).forEach((r) => {
    const li = el('li');
    const n = Number(r.pickups) || 0;
    li.appendChild(el('span', 'when' + (n === 0 ? ' clean' : ''), r.start_time.slice(0, 16) + (r.mode === 'group' ? ', with friends' : ', alone')));
    li.appendChild(el('span', 'what', r.focused_min + ' min focused. ' + (n ? plural(n, 'pick-up', 'pick-ups') + '. ' : '') +
      'Longest stretch ' + r.longest_uninterrupted_min + ' min.' + (r.self_rating !== '' ? ' Rated ' + r.self_rating + ' of 5.' : '')));
    ul.appendChild(li);
  });
  const clr = $('#btnClearHist'); clr.textContent = clearArmed ? 'Tap again to delete everything' : 'Delete all saved sessions';
}
$('#btnHistory').addEventListener('click', () => { clearArmed = false; show('history'); });
$('#btnHistBack').addEventListener('click', leaveSubpage);
$('#btnCsvSessions').addEventListener('click', () => downloadCSV('focus-sessions-' + fileStamp() + '.csv', loadList('stpd_sessions')));
$('#btnCsvEvents').addEventListener('click', () => downloadCSV('focus-events-' + fileStamp() + '.csv', loadList('stpd_events')));
$('#btnCopyCsv').addEventListener('click', async () => {
  const text = toCSV(loadList('stpd_sessions'));
  if (!text) { toast('Nothing to copy yet.'); return; }
  try { await navigator.clipboard.writeText(text); toast('Copied. Paste it into a spreadsheet or the team chat.'); }
  catch (e) { toast('Could not copy. Use the download button instead.'); }
});
$('#btnClearHist').addEventListener('click', () => {
  if (!clearArmed) { clearArmed = true; renderHistory(); return; }
  saveList('stpd_sessions', []); saveList('stpd_events', []); clearArmed = false; renderHistory(); toast('All saved sessions deleted.');
});

/* ---------- start ---------- */
$('#ver').textContent = VERSION;
renderConsentButton();
S.screen = startScreen();
render();
if (S.screen !== 'home') armBack();
// Usage data is asked once, after the name (new users are asked when they leave the welcome screen).
if (S.screen !== 'welcome' && TRACK_ENDPOINT && !tracker.consent()) askConsent();
else if (tracker.isOn()) { trackAppOpen(); tracker.flush(true); }
