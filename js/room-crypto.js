/* Protection for group sessions, which travel over a public MQTT server that anyone can read and write.
   - The room code is turned into a secret topic name and an encryption key (PBKDF2), so people on the
     server who do not know the code cannot read, change, fake or delete messages (AES-GCM).
   - The host signs the room settings (ECDSA P-256). Members remember the host's key the first time they
     see it, so other people in the room cannot end the session or change the penalty.
   The page loads it as window.RoomCrypto; Node loads it with require('./js/room-crypto'). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('crypto').webcrypto);
  else root.RoomCrypto = factory(root.crypto);
})(typeof self !== 'undefined' ? self : this, function (wc) {
  'use strict';
  const subtle = wc.subtle;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const ITERATIONS = 150000;
  const SALT = enc.encode('stpd-room-v2');

  function b64(buf) {
    const bytes = new Uint8Array(buf); let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function unb64(str) {
    const s = atob(str), out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''); }

  // Room code -> { topicId, key }. The same code always gives the same result.
  async function deriveRoom(code) {
    const base = await subtle.importKey('raw', enc.encode(String(code).trim().toUpperCase()), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: SALT, iterations: ITERATIONS }, base, 384));
    const key = await subtle.importKey('raw', bits.slice(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { topicId: hex(bits.slice(32, 48)), key };
  }

  // Encrypts data for one sub-topic. The sub-topic is bound in, so a message cannot be replayed under another one.
  async function seal(key, sub, data) {
    const iv = wc.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(sub) }, key, enc.encode(JSON.stringify(data)));
    return JSON.stringify({ v: 2, iv: b64(iv), ct: b64(ct) });
  }
  // Decrypts; throws if the message was not made with this room's key for this sub-topic.
  async function open(key, sub, text) {
    const m = JSON.parse(text);
    if (!m || m.v !== 2 || typeof m.iv !== 'string' || typeof m.ct !== 'string') throw new Error('bad message');
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(m.iv), additionalData: enc.encode(sub) }, key, unb64(m.ct));
    return JSON.parse(dec.decode(pt));
  }

  /* ---------- host signature on the room settings ---------- */
  const SIGN_ALG = { name: 'ECDSA', namedCurve: 'P-256' };
  const SIGN_PARAMS = { name: 'ECDSA', hash: 'SHA-256' };
  // The signed fields, in a fixed order.
  function configBytes(c) {
    return enc.encode(JSON.stringify([c.durationMin, c.penalty, c.host, c.state, c.startedAt, c.roomId, c.issuedAt]));
  }
  async function newHostKey() {
    const pair = await subtle.generateKey(SIGN_ALG, true, ['sign', 'verify']);
    const jwk = await subtle.exportKey('jwk', pair.publicKey);
    return { privateKey: pair.privateKey, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
  }
  function keyId(jwk) { return jwk && typeof jwk.x === 'string' && typeof jwk.y === 'string' ? jwk.x + '.' + jwk.y : ''; }
  async function signConfig(privateKey, publicJwk, cfg) {
    const sig = await subtle.sign(SIGN_PARAMS, privateKey, configBytes(cfg));
    return Object.assign({}, cfg, { hostKey: publicJwk, sig: b64(sig) });
  }
  // True if msg is signed by the key in msg.hostKey. The caller decides whether to trust that key.
  async function verifyConfig(msg) {
    try {
      const j = msg.hostKey;
      if (!j || j.kty !== 'EC' || j.crv !== 'P-256' || typeof msg.sig !== 'string') return false;
      const pub = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: j.x, y: j.y }, SIGN_ALG, false, ['verify']);
      return await subtle.verify(SIGN_PARAMS, pub, unb64(msg.sig), configBytes(msg));
    } catch (e) { return false; }
  }

  return { deriveRoom, seal, open, newHostKey, keyId, signConfig, verifyConfig, ITERATIONS };
});
