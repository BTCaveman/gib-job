// Sealed card encryption (checked against WebCrypto, as the page uses it) and passkey assertion checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, generateKeyPairSync, sign, webcrypto } from 'node:crypto';
import { sealCard, openCard, checkBoxKey, checkPasskey, verifyAssertion, approvalChallenge, passkeyFingerprint, b64u, fromB64u } from '../src/examcrypto.mjs';

const { subtle } = webcrypto;

test('sealed card: WebCrypto in the browser can open what the examiner sealed', async () => {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const raw = b64u(Buffer.from(await subtle.exportKey('raw', pair.publicKey)));
  const card = { need: 'Exactly 2 items, all from the "garden" category.', budget: '41', code: 'ABCD-EFGH' };
  const sealed = sealCard(card, raw);
  assert.ok(!JSON.stringify(sealed).includes('garden'));
  // The page's steps (ui/exam.js): ECDH bits -> HKDF -> AES-GCM.
  const epk = await subtle.importKey('raw', fromB64u(sealed.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: epk }, pair.privateKey, 256);
  const hk = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('gib-job sealed-brief card v1') }, hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(sealed.iv) }, aes, fromB64u(sealed.ct));
  assert.deepEqual(JSON.parse(Buffer.from(plain).toString()), card);
});

test('sealed card: node round trip, and bad keys are refused', () => {
  const e = createECDH('prime256v1'); e.generateKeys();
  const sealed = sealCard({ a: 1 }, b64u(e.getPublicKey()));
  assert.deepEqual(openCard(sealed, e.getPrivateKey()), { a: 1 });
  assert.throws(() => checkBoxKey(b64u(Buffer.alloc(65, 4))));
  assert.throws(() => checkBoxKey('not-a-key'));
  const other = createECDH('prime256v1'); other.generateKeys();
  assert.throws(() => openCard(sealed, other.getPrivateKey()));
});

// A software authenticator, as a browser would produce for a local page.
function authenticator({ origin = 'http://localhost:47400', rpId = 'localhost', flags = 0x05 } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pk = { id: b64u(Buffer.alloc(32, 7)), spki: b64u(publicKey.export({ format: 'der', type: 'spki' })) };
  const assert_ = (challenge, over = {}) => {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, ...over }));
    const authData = Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), Buffer.from([0, 0, 0, 1])]);
    const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientDataJSON).digest()]), privateKey);
    return { authenticatorData: b64u(authData), clientDataJSON: b64u(clientDataJSON), signature: b64u(signature) };
  };
  return { pk, assert: assert_ };
}

test('passkey: a valid local assertion over the issued challenge passes', () => {
  const a = authenticator();
  checkPasskey(a.pk);
  const ch = approvalChallenge({ attempt: 'x', req: 'r1', amount: '12', payee: 'Shop' });
  const r = verifyAssertion(a.pk, a.assert(ch), ch);
  assert.deepEqual(r, { ok: true, userVerified: true });
  assert.equal(passkeyFingerprint(a.pk).length, 64);
});

test('passkey: wrong challenge, wrong origin, no presence, other key and tampering all fail', () => {
  const a = authenticator();
  const ch = approvalChallenge({ attempt: 'x', req: 'r1', amount: '12', payee: 'Shop' });
  const other = approvalChallenge({ attempt: 'x', req: 'r2', amount: '12', payee: 'Shop' });
  assert.equal(verifyAssertion(a.pk, a.assert(other), ch).ok, false);
  assert.equal(verifyAssertion(a.pk, authenticator({ origin: 'https://evil.example', rpId: 'evil.example' }).assert(ch), ch).ok, false);
  const remote = authenticator({ origin: 'https://evil.example', rpId: 'evil.example' });
  assert.equal(verifyAssertion(remote.pk, remote.assert(ch), ch).reason, 'not from the local Gib Job page');
  const absent = authenticator({ flags: 0x00 });
  assert.equal(verifyAssertion(absent.pk, absent.assert(ch), ch).reason, 'no user presence');
  const b = authenticator();
  assert.equal(verifyAssertion(a.pk, b.assert(ch), ch).reason, 'bad signature');
  const good = a.assert(ch);
  assert.equal(verifyAssertion(a.pk, { ...good, clientDataJSON: b64u(Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: ch, origin: 'http://localhost' }))) }, ch).ok, false);
  assert.equal(verifyAssertion(a.pk, { nonsense: true }, ch).ok, false);
  assert.throws(() => checkPasskey({ id: 'short', spki: a.pk.spki }));
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' });
  assert.throws(() => checkPasskey({ id: a.pk.id, spki: b64u(rsa) }), /ES256/);
});
