/* Usage tracking: collects events and finished sessions on the phone and sends them to the server
   (api/track.js) in batches, only if the user agreed. Works offline: everything waits in storage.
   Storage, network and clock are passed in, so this file has no browser code and can be tested in
   Node (test/tracking.test.js). The page loads it as window.Tracking. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Tracking = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
  const SECRET_RE = /^[A-Za-z0-9_-]{16,64}$/;
  const MAX_QUEUE = 500;          // keep the newest 500 events if the phone stays offline
  const BATCH_EVENTS = 100;
  const BATCH_SESSIONS = 20;
  const FLUSH_AT = 50;            // send at once when this many events are waiting
  const BACKOFF_MS = 15000;       // wait 15 s after a failure, 30 s after two, ... up to 5 min
  const MAX_BACKOFF_MS = 300000;
  const KEYS = { id: 'stpd_user_id', secret: 'stpd_user_secret', prev: 'stpd_prev_user_id', consent: 'stpd_consent', queue: 'stpd_track_queue' };

  // Removes typed text (name, custom penalty) and the room code from a session record before it is sent.
  function serverSession(rec, penaltyKind) {
    const out = Object.assign({}, rec, { room_id: rec.room_id || '', penalty_kind: penaltyKind(rec.penalty) });
    delete out.name; delete out.room; delete out.penalty;
    return out;
  }

  /**
   * o.endpoint     URL of api/track ('' = tracking off)
   * o.storage      { get(key, default), set(key, value) } with string values
   * o.fetch        fetch function;  o.sendBeacon (optional) navigator.sendBeacon
   * o.randomId(n)  random string of n letters/digits;  o.newUserId() a new UUID
   * o.context()    { screen, name, username } at the time of the call
   * o.info         { appVersion, platform, demo, testSpeed } sent with each batch
   * o.penaltyKind  maps a penalty text to coffee / snacks / none / custom
   * o.now          clock (default Date.now)
   */
  function createTracker(o) {
    const st = o.storage, now = o.now || Date.now;
    const appSessionId = o.randomId(12);          // one per time the page is opened (a "visit")
    let seq = 0;                                  // step number inside this visit
    let userId = st.get(KEYS.id, '');
    if (!ID_RE.test(userId)) { userId = o.newUserId(); st.set(KEYS.id, userId); }
    let secret = st.get(KEYS.secret, '');
    if (!SECRET_RE.test(secret)) { secret = o.randomId(32); st.set(KEYS.secret, secret); }
    let previousUserId = st.get(KEYS.prev, '') || null;
    let queue = [], sessions = {}, sending = false, nextTryAt = 0, failures = 0;

    try {
      const q = JSON.parse(st.get(KEYS.queue, '') || '{}');
      queue = Array.isArray(q.events) ? q.events : [];
      sessions = q.sessions && typeof q.sessions === 'object' ? q.sessions : {};
    } catch (e) { /* damaged storage: start empty */ }

    function save() {
      if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
      st.set(KEYS.queue, JSON.stringify({ events: queue, sessions }));
    }
    function consent() { return st.get(KEYS.consent, ''); }   // 'yes', 'no' or '' (not asked yet)
    function isOn() { return !!o.endpoint && consent() === 'yes'; }
    function hasPending() { return queue.length > 0 || Object.keys(sessions).length > 0; }

    function setConsent(v) {
      st.set(KEYS.consent, v);
      if (v !== 'yes') { queue = []; sessions = {}; save(); }   // nothing more is sent
    }

    // Records one event. props: small flat object of numbers / booleans / short strings.
    function track(type, props) {
      if (!isOn()) return;
      // visit and seq travel with the event, so events kept offline still land in the right visit,
      // in the right order, when they are sent during a later visit.
      const e = { id: o.randomId(16), visit: appSessionId, seq: seq++, t: now(), type, screen: o.context().screen };
      const p = {};
      for (const [k, v] of Object.entries(props || {})) {
        if (v == null) continue;
        if (k === 'target' || k === 'label') e[k] = String(v).slice(0, 60);
        else p[k] = typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 120);
      }
      if (Object.keys(p).length) e.props = p;
      queue.push(e); save();
      if (queue.length >= FLUSH_AT) flush();
    }
    // Saves (or updates) a finished focus session.
    function trackSession(rec) {
      if (!isOn()) return;
      const out = serverSession(rec, o.penaltyKind);
      sessions[out.session_id] = out; save();
      flush();
    }

    function batch() {
      const b = {
        v: 2, userId, secret, appSessionId, name: o.context().name || '', username: o.context().username || '', sentAt: now(),
        appVersion: o.info.appVersion, platform: o.info.platform, demo: o.info.demo, testSpeed: o.info.testSpeed,
        events: queue.slice(0, BATCH_EVENTS), sessions: Object.values(sessions).slice(0, BATCH_SESSIONS),
      };
      if (previousUserId) b.previousUserId = previousUserId;
      return b;
    }
    function removeSent(b) {
      const sent = new Set(b.events.map((e) => e.id));
      queue = queue.filter((e) => !sent.has(e.id));
      for (const r of b.sessions) {
        // only if it did not change while it was being sent (e.g. a rating was added)
        if (JSON.stringify(sessions[r.session_id]) === JSON.stringify(r)) delete sessions[r.session_id];
      }
      save();
    }
    // The server no longer accepts this phone's secret (it was lost while the ID was kept).
    // Start a new device ID, so data is not stuck on the phone forever, and tell the server
    // the old ID so both can be matched in the analysis.
    function newIdentity() {
      previousUserId = userId;
      userId = o.newUserId(); secret = o.randomId(32);
      st.set(KEYS.prev, previousUserId); st.set(KEYS.id, userId); st.set(KEYS.secret, secret);
    }
    function backoff(retryAfterSec) {
      failures += 1;
      const wait = Math.max(Math.min(MAX_BACKOFF_MS, BACKOFF_MS * failures), (retryAfterSec || 0) * 1000);
      nextTryAt = now() + wait;
    }

    // Sends waiting data. force: ignore the waiting time after a failure.
    // renewed: the identity was already renewed in this round (renew at most once).
    async function flush(force, renewed) {
      if (!isOn() || sending || !hasPending()) return;
      if (!force && now() < nextTryAt) return;
      sending = true;
      let again = false;
      try {
        const b = batch();
        let res;
        try {
          res = await o.fetch(o.endpoint, {
            method: 'POST', body: JSON.stringify(b), keepalive: true,
            headers: { 'Content-Type': 'text/plain' },   // a "simple" request: no extra CORS round trip
          });
        } catch (e) { backoff(); return; }                 // offline or server unreachable
        if (res.ok || res.status === 400) {
          // 400: the server will never accept this batch, so it is dropped instead of retried forever
          removeSent(b);
          failures = 0; nextTryAt = 0;
          again = hasPending();
        } else if (res.status === 401 && !renewed) {
          newIdentity(); again = true; renewed = true;
        } else {
          // 429 (too many requests), 5xx (server down), or 401 again: try later
          backoff(Number(res.headers && res.headers.get && res.headers.get('Retry-After')) || 0);
        }
      } finally { sending = false; }
      if (again) await flush(true, renewed);
    }

    // When the page is hidden or closed, hands what is left to the browser to send.
    // Events may then arrive twice; the server ignores repeats (each event has its own id).
    function beacon() {
      if (!isOn() || !hasPending() || !o.sendBeacon) return;
      try { o.sendBeacon(o.endpoint, JSON.stringify(batch())); } catch (e) { /* nothing more to do */ }
    }

    return {
      appSessionId,
      get userId() { return userId; },
      get secret() { return secret; },
      get previousUserId() { return previousUserId; },
      get nextTryAt() { return nextTryAt; },
      pending() { return { events: queue.length, sessions: Object.keys(sessions).length }; },
      consent, setConsent, isOn, track, trackSession, flush, beacon,
    };
  }

  return { createTracker, serverSession };
});
