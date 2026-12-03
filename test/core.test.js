'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../js/core');

const cfg = C.SETTINGS;

test('fmt shows minutes:seconds, and hours when needed', () => {
  assert.equal(C.fmt(0), '00:00');
  assert.equal(C.fmt(61000), '01:01');
  assert.equal(C.fmt(59001), '01:00');            // rounds up, so the timer never shows 00:00 too early
  assert.equal(C.fmt(3600000 + 5000), '1:00:05');
  assert.equal(C.fmt(-5), '00:00');
});

test('orientation: face-down only when tilted past the limit with little side tilt', () => {
  assert.equal(C.orientationFaceDown(178, 3, cfg), true);
  assert.equal(C.orientationFaceDown(-175, -10, cfg), true);
  assert.equal(C.orientationFaceDown(0, 0, cfg), false);          // face-up on a table
  assert.equal(C.orientationFaceDown(170, 60, cfg), false);       // on its side
  assert.equal(C.gravityFaceDown(-9.8, cfg), true);
  assert.equal(C.gravityFaceDown(9.8, cfg), false);
});

test('angleDiff handles the jump between +180 and -180 degrees', () => {
  assert.equal(C.angleDiff(179, -179), -2);
  assert.equal(C.angleDiff(-179, 179), 2);
  assert.equal(C.angleDiff(10, 5), 5);
});

test('windowMean only averages recent readings', () => {
  const arr = [];
  C.pushSample(arr, 0, 100);
  C.pushSample(arr, 1000, 1);
  C.pushSample(arr, 1100, 3);
  assert.equal(C.windowMean(arr, 1100, 400), 2);
  assert.equal(C.windowMean(arr, 5000, 400), null);
  C.pushSample(arr, 5000, NaN);                  // invalid readings are ignored
  C.pushSample(arr, 4000, 1);                    // old readings are dropped
  assert.ok(arr.every(([t]) => 4000 - t <= cfg.MOTION_KEEP_MS));
});

function phoneOnTable(m, from, to, value) {
  for (let t = from; t <= to; t += 50) { C.pushSample(m.rotS, t, value); C.pushSample(m.linS, t, value / 10); C.updateMotion(m, t, false, cfg); }
  m.seen = true;
}

test('motion: a still phone is still, a shaking phone is moving (with hysteresis)', () => {
  const m = C.newMotion();
  m.seen = true;
  phoneOnTable(m, 0, 2000, 0.1);
  assert.equal(m.moving, false);
  assert.equal(C.isStill(m, 2000, false, cfg), true);
  phoneOnTable(m, 2050, 4000, 5);               // 5 °/s: clearly in a hand
  assert.equal(m.moving, true);
  assert.equal(C.isStill(m, 4000, false, cfg), false);
  assert.equal(C.isMovingLong(m, 4000, cfg), true);
  // just under the limit but above 0.7 of it: stays "moving" (no flicker)
  phoneOnTable(m, 4050, 4600, cfg.MOTION_ROT_LIMIT * 0.9);
  assert.equal(m.moving, true);
});

test('motion: phones without motion readings are not blocked; stale readings are', () => {
  const m = C.newMotion();
  C.updateMotion(m, 1000, false, cfg);
  assert.equal(C.isStill(m, 1000, false, cfg), true);   // never seen any readings
  m.seen = true;
  C.updateMotion(m, 1000, false, cfg);
  assert.equal(C.isStill(m, 1000, false, cfg), false);  // had readings, now none: wait for fresh ones
});

test('motion: demo buttons simulate a still or a held phone', () => {
  const m = C.newMotion();
  C.updateMotion(m, 0, true, cfg);
  assert.equal(C.isStill(m, cfg.STILL_CONFIRM_MS, true, cfg), true);
  m.sim = true;
  C.updateMotion(m, 2000, true, cfg);
  assert.equal(m.moving, true);
  assert.equal(C.isMovingLong(m, 2000 + cfg.MOVE_CONFIRM_MS, cfg), true);
});

test('gravityResidual removes gravity from a phone lying still', () => {
  const m = C.newMotion();
  let r = 0;
  for (let t = 0; t <= 2000; t += 20) r = C.gravityResidual(m, { x: 0.01, y: -0.02, z: 9.81 }, t);
  assert.ok(r < 0.05, 'residual ' + r);
});

test('nextFace: needs time face-down AND still to start; pick-up needs time face-up', () => {
  const sn = { faceDown: false, raw: true, rawSince: 0 };
  assert.deepEqual(C.nextFace(sn, cfg.DOWN_CONFIRM_MS - 1, true, false, cfg), { down: false, reason: null });
  assert.deepEqual(C.nextFace(sn, cfg.DOWN_CONFIRM_MS, false, false, cfg), { down: false, reason: null });   // not still
  assert.deepEqual(C.nextFace(sn, cfg.DOWN_CONFIRM_MS, true, false, cfg), { down: true, reason: null });
  const up = { faceDown: true, raw: false, rawSince: 10000 };
  assert.deepEqual(C.nextFace(up, 10000 + cfg.UP_CONFIRM_MS - 1, true, false, cfg), { down: true, reason: null });   // short bump
  assert.deepEqual(C.nextFace(up, 10000 + cfg.UP_CONFIRM_MS, true, false, cfg), { down: false, reason: 'pickup' });
  const held = { faceDown: true, raw: true, rawSince: 0 };
  assert.deepEqual(C.nextFace(held, 5000, false, true, cfg), { down: false, reason: 'pickup_motion' });
});

function session(min) {
  const ms = min * 60000;
  return { durationMs: ms, remainingMs: ms, focusedMs: 0, pickups: 0, stretches: [] };
}

test('advance adds focused time and stops exactly at the planned time', () => {
  const s = session(1);
  assert.equal(C.advance(s, 30000), false);
  assert.equal(s.focusedMs, 30000);
  assert.equal(C.advance(s, 90000), true);          // more than what is left (e.g. screen was off a long time)
  assert.equal(s.focusedMs, 60000);
  assert.equal(s.remainingMs, 0);
  assert.equal(C.advance(s, 1000), true);           // nothing more after the end
  assert.equal(s.focusedMs, 60000);
  assert.equal(C.advance(session(1), -5), false);   // negative time is ignored
});

test('sessionStats computes the study numbers', () => {
  const s = session(50);
  s.focusedMs = 30 * 60000; s.pickups = 2; s.stretches = [10 * 60000, 15 * 60000, 5 * 60000];
  assert.deepEqual(C.sessionStats(s), {
    planned_min: 50, focused_min: 30, pickups: 2, pickups_per_hour: 4,
    longest_uninterrupted_min: 15, avg_uninterrupted_min: 10, focus_stretches: 3,
  });
  const empty = C.sessionStats(session(25));
  assert.equal(empty.pickups_per_hour, '');
  assert.equal(empty.longest_uninterrupted_min, 0);
});

test('penaltyKind never returns typed text', () => {
  assert.equal(C.penaltyKind('Buy everyone a coffee'), 'coffee');
  assert.equal(C.penaltyKind('No penalty'), 'none');
  assert.equal(C.penaltyKind('Sing a song in front of Koki'), 'custom');
  assert.equal(C.penaltyKind(''), '');
});

test('CSV: quotes, line breaks and formula injection are handled', () => {
  assert.equal(C.csvCell('a,b'), '"a,b"');
  assert.equal(C.csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(C.csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(C.csvCell('-1'), "'-1");
  assert.equal(C.csvCell(null), '');
  assert.equal(C.toCSV([{ a: 1, b: 'x' }, { a: 2, b: 'y,z' }]), 'a,b\n1,x\n2,"y,z"');
  assert.equal(C.toCSV([]), '');
});

test('usernames: first name in plain letters plus a 4-digit tag', () => {
  assert.equal(C.makeUsername('Koki', () => 4821), 'koki#4821');
  assert.equal(C.makeUsername('Lê Thị Đào', () => 7), 'le_thi_dao#0007');
  assert.equal(C.makeUsername('  ', () => 12), 'user#0012');
  assert.equal(C.makeUsername('Anne-Sophie Marguerite Longname', () => 1), 'anne_sophie_marg#0001');
  assert.equal(C.makeUsername('李', () => 9999), 'user#9999');
  for (let i = 0; i < 50; i++) assert.match(C.makeUsername('Bui', (n) => Math.floor(Math.random() * n)), C.USERNAME_RE);
});

test('usernames: what people type is cleaned, anything else is refused', () => {
  assert.equal(C.normalizeUsername(' Koki #4821 '), 'koki#4821');
  assert.equal(C.normalizeUsername('KOKI#0001'), 'koki#0001');
  for (const bad of ['', 'koki', 'koki#48', 'koki#48210', '#4821', 'ko-ki#4821', 'koki#abcd', null, undefined]) {
    assert.equal(C.normalizeUsername(bad), '', String(bad));
  }
});

test('voice choice: a natural voice, never the joke voices iPhones list first', () => {
  const v = (name, lang, extra) => ({ name, lang, localService: true, default: false, ...extra });
  const iphone = [v('Albert', 'en-US'), v('Bad News', 'en-US'), v('Bubbles', 'en-US'), v('Eddy (English (US))', 'en-US'), v('Fred', 'en-US'),
    v('Grandma (English (US))', 'en-US'), v('Samantha', 'en-US'), v('Daniel', 'en-GB'), v('Ava (Enhanced)', 'en-US'), v('Thomas', 'fr-FR')];
  assert.equal(C.bestVoice(iphone, 'en-US').name, 'Ava (Enhanced)');
  assert.equal(C.bestVoice(iphone.filter((x) => !/Ava/.test(x.name)), 'en-US').name, 'Samantha');
  const android = [v('English United States', 'en_US'), v('Google US English', 'en-US', { localService: false })];
  assert.equal(C.bestVoice(android, 'en-US').name, 'Google US English');
  const windows = [v('Microsoft David - English (United States)', 'en-US'), v('Microsoft Aria Online (Natural) - English (United States)', 'en-US', { localService: false })];
  assert.match(C.bestVoice(windows, 'en-US').name, /Aria Online \(Natural\)/);
  assert.equal(C.bestVoice([v('Albert', 'en-US')], 'en-US').name, 'Albert', 'a bad voice still beats silence');
  assert.equal(C.bestVoice([v('Thomas', 'fr-FR')], 'en-US'), null, 'never a voice of another language');
  assert.equal(C.bestVoice([], 'en-US'), null);
});
