/* Focus timer logic with no screen or browser code in it, so it can be tested on its own (npm test).
   The page loads it as window.FocusCore; Node loads it with require('./js/core'). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FocusCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Face-down detection settings. Change these if the sensor test shows your phone needs other values.
  const SETTINGS = Object.freeze({
    FACE_DOWN_MIN_BETA: 140,   // |front/back tilt| above this (degrees) = screen facing the table
    FACE_DOWN_MAX_GAMMA: 40,   // |side tilt| below this (degrees)
    FACE_DOWN_MOTION_Z: 7,     // fallback when only gravity is available (m/s²)
    DOWN_CONFIRM_MS: 700,      // phone must stay down this long before the timer starts
    UP_CONFIRM_MS: 900,        // phone must stay up this long before it counts as a pick-up
    // Stillness check. A phone lying on a table is almost perfectly still; a phone held in the hand
    // (for example, face-down above your face while lying in bed) always shakes a little.
    STILL_CONFIRM_MS: 1000,    // phone must be face-down AND still this long before the timer starts
    MOVE_CONFIRM_MS: 1200,     // movement must last this long to count as a pick-up (bumps and buzzes are ignored)
    MOTION_ROT_LIMIT: 1.5,     // average rotation speed (degrees per second) above which the phone counts as moving
    MOTION_ACC_LIMIT: 0.2,     // average acceleration without gravity (m/s²) above which the phone counts as moving
    MOTION_WINDOW_MS: 400,     // motion readings are averaged over this window
    MOTION_KEEP_MS: 2000,      // motion readings older than this are dropped
  });

  /* ---------- formatting ---------- */
  function fmt(ms) {
    const t = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(s).padStart(2, '0');
  }
  function round(v, digits) {
    if (v == null || !Number.isFinite(v)) return null;
    const f = Math.pow(10, digits);
    return Math.round(v * f) / f;
  }

  /* ---------- face-down detection ---------- */
  // Difference between two angles in degrees, handling the jump between +180° and -180°.
  function angleDiff(a, b) { return ((a - b + 540) % 360) - 180; }
  function orientationFaceDown(beta, gamma, cfg) {
    cfg = cfg || SETTINGS;
    return Math.abs(beta) > cfg.FACE_DOWN_MIN_BETA && Math.abs(gamma || 0) < cfg.FACE_DOWN_MAX_GAMMA;
  }
  function gravityFaceDown(z, cfg) { return z < -(cfg || SETTINGS).FACE_DOWN_MOTION_Z; }

  /* ---------- stillness ---------- */
  function newMotion() {
    return {
      rotS: [], linS: [], rot: null, lin: null, level: 0, seen: false, available: false, moving: false,
      movingSince: 0, stillSince: 0, lastMovingAt: -1e9, hasRotationRate: false, g: null, prevOri: null, sim: false,
    };
  }
  function pushSample(arr, t, v, keepMs) {
    if (!Number.isFinite(v)) return;
    arr.push([t, v]);
    const keep = keepMs || SETTINGS.MOTION_KEEP_MS;
    while (arr.length && t - arr[0][0] > keep) arr.shift();
  }
  // Average of the readings from the last windowMs; null if there are none.
  function windowMean(arr, now, windowMs) {
    let sum = 0, n = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (now - arr[i][0] > windowMs) break;
      sum += arr[i][1]; n += 1;
    }
    return n ? sum / n : null;
  }
  // Removes gravity from accelerationIncludingGravity with a slow running average.
  // Returns the remaining (gravity-free) acceleration and updates m.g.
  function gravityResidual(m, a, now) {
    const ax = a.x, ay = a.y || 0, az = a.z || 0;
    if (!m.g) m.g = { x: ax, y: ay, z: az, t: now };
    else {
      const dt = Math.min(0.5, Math.max(0, (now - m.g.t) / 1000));
      const big = Math.hypot(ax - m.g.x, ay - m.g.y, az - m.g.z) > 2;   // e.g. the phone was just flipped
      const k = big ? 0.5 : 1 - Math.exp(-dt / 0.15);
      m.g.x += (ax - m.g.x) * k; m.g.y += (ay - m.g.y) * k; m.g.z += (az - m.g.z) * k; m.g.t = now;
    }
    return Math.hypot(ax - m.g.x, ay - m.g.y, az - m.g.z);
  }
  // Updates m.rot, m.lin, m.level and m.moving from the stored readings.
  // simulated: demo buttons instead of sensors ("Face-down, in hand" sets m.sim).
  function updateMotion(m, now, simulated, cfg) {
    cfg = cfg || SETTINGS;
    if (simulated) {
      m.rot = null; m.lin = null; m.available = true; m.level = m.sim ? 2 : 0;
    } else {
      m.rot = windowMean(m.rotS, now, cfg.MOTION_WINDOW_MS);
      m.lin = windowMean(m.linS, now, cfg.MOTION_WINDOW_MS);
      const parts = [];
      if (m.rot != null) parts.push(m.rot / cfg.MOTION_ROT_LIMIT);
      if (m.lin != null) parts.push(m.lin / cfg.MOTION_ACC_LIMIT);
      m.available = parts.length > 0;
      m.level = m.available ? Math.max.apply(null, parts) : 0;
    }
    // a little hysteresis so a level hovering near the limit does not flicker
    if (!m.moving && m.level >= 1) { m.moving = true; m.movingSince = now; }
    else if (m.moving && m.level < 0.7) { m.moving = false; m.stillSince = now; }
    if (m.moving) m.lastMovingAt = now;
  }
  function resetMotion(m, now) {
    m.rotS = []; m.linS = []; m.moving = false; m.stillSince = now; m.movingSince = now; m.prevOri = null; m.g = null;
  }
  // Still long enough to start (or resume) the timer?
  function isStill(m, now, simulated, cfg) {
    cfg = cfg || SETTINGS;
    if (!m.seen && !simulated) return true;   // this phone gives no motion readings: do not block
    if (!m.available) return false;           // readings paused: wait for fresh ones
    return !m.moving && now - m.stillSince >= cfg.STILL_CONFIRM_MS;
  }
  // Moving long enough to count as a pick-up?
  function isMovingLong(m, now, cfg) {
    return m.available && m.moving && now - m.movingSince >= (cfg || SETTINGS).MOVE_CONFIRM_MS;
  }
  // Decides whether the confirmed face-down state changes.
  // sn: { faceDown, raw, rawSince }. Returns { down, reason } (reason: null, 'pickup' or 'pickup_motion').
  function nextFace(sn, now, still, movingLong, cfg) {
    cfg = cfg || SETTINGS;
    if (!sn.faceDown) {
      // start: face-down long enough AND lying still
      if (sn.raw && now - sn.rawSince >= cfg.DOWN_CONFIRM_MS && still) return { down: true, reason: null };
    } else if (!sn.raw && now - sn.rawSince >= cfg.UP_CONFIRM_MS) {
      return { down: false, reason: 'pickup' };
    } else if (movingLong) {
      return { down: false, reason: 'pickup_motion' };   // still face-down, but it keeps moving: it is in a hand
    }
    return { down: sn.faceDown, reason: null };
  }

  /* ---------- sessions ---------- */
  // Adds focused time. Returns true when the planned time is used up. Never goes past the plan.
  function advance(s, dt) {
    if (!(dt > 0) || s.remainingMs <= 0) return s.remainingMs <= 0;
    const step = Math.min(dt, s.remainingMs);
    s.remainingMs -= step; s.focusedMs += step;
    return s.remainingMs <= 0;
  }
  function sessionStats(s) {
    const focusedMin = s.focusedMs / 60000;
    const st = (s.stretches || []).map((x) => x / 60000);
    return {
      planned_min: round(s.durationMs / 60000, 2),
      focused_min: round(focusedMin, 2),
      pickups: s.pickups,
      pickups_per_hour: focusedMin > 0 ? round(s.pickups / (focusedMin / 60), 2) : '',
      longest_uninterrupted_min: st.length ? round(Math.max.apply(null, st), 2) : 0,
      avg_uninterrupted_min: st.length ? round(st.reduce((a, b) => a + b, 0) / st.length, 2) : 0,
      focus_stretches: st.length,
    };
  }
  // The penalty text can be typed by the user, so only its kind is sent to the database.
  const PRESET_PENALTIES = { 'Buy everyone a coffee': 'coffee', 'Bring snacks next time': 'snacks', 'No penalty': 'none' };
  function penaltyKind(p) { return !p ? '' : PRESET_PENALTIES[p] || 'custom'; }

  /* ---------- usernames ---------- */
  // A username is the first name in plain lowercase letters plus a 4-digit tag, like koki#4821.
  // The tag makes it unique in practice without asking a server, and the person can type it again on
  // another phone to keep their sessions together. It is a label for the study, not a login.
  const USERNAME_RE = /^[a-z0-9_]{1,16}#\d{4}$/;
  function usernameBase(firstName) {
    const plain = String(firstName || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')   // Lê -> Le
      .replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 16);
    return plain || 'user';
  }
  // randomInt(n): a random whole number from 0 to n-1.
  function makeUsername(firstName, randomInt) {
    return usernameBase(firstName) + '#' + String(randomInt(10000)).padStart(4, '0');
  }
  // Cleans what someone typed ("Koki #4821 " -> "koki#4821"). Returns '' if it is not a username.
  function normalizeUsername(v) {
    const u = String(v || '').trim().toLowerCase().replace(/\s+/g, '');
    return USERNAME_RE.test(u) ? u : '';
  }

  /* ---------- voice choice ---------- */
  // Phones offer many voices. iPhones list joke voices first (Albert, Bad News, Bubbles...) and old
  // robotic ones (Fred, Eloquence voices like Eddy or Grandma), so taking the first English voice often
  // gives a terrible one. This ranks them: natural / enhanced voices first, never the joke ones.
  const BAD_VOICES = /^(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|junior|kathy|organ|pipe organ|princess|ralph|superstar|trinoids|whisper|wobble|zarvox|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i;
  const GOOD_VOICES = /\b(samantha|ava|allison|susan|zoe|nicky|evan|nathan|joelle|noelle|tom|alex|karen|daniel|serena|moira|tessa|aria|jenny|guy|libby|sonia|ryan)\b/i;
  function voiceScore(v, lang) {
    const want = String(lang || 'en-US').toLowerCase(), base = want.slice(0, 2);
    const vl = String(v.lang || '').toLowerCase().replace('_', '-'), name = String(v.name || '');
    if (!vl.startsWith(base)) return -Infinity;        // other language
    if (BAD_VOICES.test(name)) return -1000;           // joke and robotic voices: only if nothing else
    let score = vl === want ? 40 : 20;
    if (/premium|enhanced|natural|neural|online/i.test(name)) score += 30;   // the best-sounding voices
    if (GOOD_VOICES.test(name)) score += 25;
    if (/^google/i.test(name)) score += 20;            // Chrome's and Android's own voice: clear and natural
    if (/espeak|compact/i.test(name)) score -= 30;     // very synthetic
    if (v.localService) score += 3;                    // works offline
    if (v.default) score += 2;
    return score;
  }
  function bestVoice(voices, lang) {
    let best = null, bestScore = -Infinity;
    for (const v of voices || []) {
      const sc = voiceScore(v, lang);
      if (sc > bestScore) { best = v; bestScore = sc; }
    }
    return bestScore > -Infinity ? best : null;
  }

  /* ---------- CSV ---------- */
  function csvCell(v) {
    let t = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;   // keep spreadsheets from running it as a formula
    return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  }
  function toCSV(rows) {
    if (!rows.length) return '';
    const cols = Object.keys(rows[0]);
    return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');
  }

  return {
    SETTINGS, fmt, round, angleDiff, orientationFaceDown, gravityFaceDown,
    newMotion, pushSample, windowMean, gravityResidual, updateMotion, resetMotion, isStill, isMovingLong, nextFace,
    advance, sessionStats, penaltyKind, PRESET_PENALTIES, csvCell, toCSV,
    USERNAME_RE, usernameBase, makeUsername, normalizeUsername,
    voiceScore, bestVoice,
  };
});
