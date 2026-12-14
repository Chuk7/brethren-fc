// Checks our RFC 8291 encryption against an independent decrypter (http_ece, used by the web-push library)
// and that the VAPID JWT verifies with the public key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes, createPublicKey, verify } from 'node:crypto';
import { buildPushRequest, generateVapidKeys, b64urlDecode } from '../src/webpush.js';

let ece = null;
try { const m = await import('http_ece'); ece = m.default || m; } catch { /* optional dev dependency */ }

test('push payload decrypts with http_ece and VAPID JWT verifies', { skip: !ece && 'http_ece not installed' }, async () => {
  const { privateJWK, publicKey } = await generateVapidKeys();
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  const subscription = {
    endpoint: 'https://web.push.apple.com/QGuQyavXutnMOS',
    keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
  };
  const payload = { title: '✅ Game ON', body: 'Pay ₦3,000 into GTBank 0123456789' };
  const { init } = await buildPushRequest({ subscription, payload, privateJWK, subject: 'https://bfc.example', topic: 'game-status' });

  const plain = ece.decrypt(Buffer.from(init.body), { version: 'aes128gcm', privateKey: ua, authSecret: auth });
  assert.deepEqual(JSON.parse(plain.toString()), payload);
  assert.equal(init.headers['content-encoding'], 'aes128gcm');
  assert.equal(init.headers.topic, 'game-status');

  const m = /^vapid t=([^,]+), k=(.+)$/.exec(init.headers.authorization);
  assert.ok(m);
  assert.equal(m[2], publicKey);
  const [h, c, sig] = m[1].split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'https://bfc.example');
  const raw = b64urlDecode(publicKey);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(raw.slice(1, 33)).toString('base64url'), y: Buffer.from(raw.slice(33)).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
});
