'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../js/room-crypto');

test('the same code gives the same room; another code gives another room', async () => {
  const a = await R.deriveRoom('abcde'), b = await R.deriveRoom(' ABCDE '), c = await R.deriveRoom('ABCDF');
  assert.equal(a.topicId, b.topicId);
  assert.notEqual(a.topicId, c.topicId);
  assert.match(a.topicId, /^[0-9a-f]{32}$/);
  assert.ok(!a.topicId.includes('ABCDE'));
});

test('messages are encrypted and can only be opened with the right code and sub-topic', async () => {
  const a = await R.deriveRoom('ABCDE'), c = await R.deriveRoom('ZZZZZ');
  const msg = await R.seal(a.key, 'members/x1', { name: 'Koki', pickups: 2 });
  assert.ok(!msg.includes('Koki'));
  assert.deepEqual(await R.open(a.key, 'members/x1', msg), { name: 'Koki', pickups: 2 });
  await assert.rejects(R.open(c.key, 'members/x1', msg));          // wrong code
  await assert.rejects(R.open(a.key, 'config', msg));              // replayed under another sub-topic
  const tampered = JSON.parse(msg); tampered.ct = tampered.ct.slice(0, -4) + 'AAAA';
  await assert.rejects(R.open(a.key, 'members/x1', JSON.stringify(tampered)));
  await assert.rejects(R.open(a.key, 'members/x1', '{"name":"fake"}'));   // plain, unencrypted message
});

const cfg = { durationMin: 25, penalty: 'Buy everyone a coffee', host: 'h1', state: 'running', startedAt: 1, roomId: 'r1', issuedAt: 5 };

test('room settings signed by the host verify; changed or re-signed settings are caught', async () => {
  const host = await R.newHostKey(), other = await R.newHostKey();
  const msg = await R.signConfig(host.privateKey, host.publicJwk, cfg);
  assert.equal(await R.verifyConfig(msg), true);
  assert.equal(await R.verifyConfig({ ...msg, state: 'ended' }), false);     // changed after signing
  assert.equal(await R.verifyConfig({ ...msg, sig: undefined }), false);
  assert.equal(await R.verifyConfig({ ...msg, hostKey: { kty: 'oops' } }), false);
  // Someone else can sign valid settings with their own key: members catch it because the key differs
  // from the host key they remembered (keyId).
  const forged = await R.signConfig(other.privateKey, other.publicJwk, { ...cfg, state: 'ended' });
  assert.equal(await R.verifyConfig(forged), true);
  assert.notEqual(R.keyId(forged.hostKey), R.keyId(host.publicJwk));
  assert.equal(R.keyId(msg.hostKey), R.keyId(host.publicJwk));
  assert.equal(R.keyId(null), '');
});
