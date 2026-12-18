// Crypto for the Sealed Brief exam (see exam.mjs).
//
// Sealed card: the human's browser makes an ECDH P-256 key pair (WebCrypto, private key not extractable, kept in the
// page's IndexedDB) and the taker's node passes on only its public key. The examiner encrypts the card to it:
// ephemeral ECDH P-256, HKDF-SHA256, AES-256-GCM. The taker's node relays ciphertext it cannot open, so the agent's
// tools never hold the card. (An agent that drives the person's browser could still read it; the grader catches an
// agent that uses card facts the human never said in the chat.)
//
// Passkey approvals: the browser registers a passkey (WebAuthn, ES256) and approves each practice payment with an
// assertion over a challenge the examiner made for that request. The examiner checks the signature, the challenge,
// the user-present flag and that it came from a local page. Platform passkeys carry no hardware attestation, so this
// shows that someone used a passkey, not that a person rather than software held it; badges say exactly that.
import { createECDH, createHash, createCipheriv, createDecipheriv, hkdfSync, randomBytes, createPublicKey, verify, timingSafeEqual } from 'node:crypto';

const INFO = Buffer.from('gib-job sealed-brief card v1');
const b64u = buf => Buffer.from(buf).toString('base64url');
const fromB64u = s => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(s) || s.length > 8192) throw new Error('Bad base64url.');
  return Buffer.from(s.replace(/=+$/, ''), 'base64url');
};
export { b64u, fromB64u };

/** Check a browser ECDH public key: raw uncompressed P-256 point (65 bytes, base64url). */
export function checkBoxKey(key) {
  const raw = fromB64u(key);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('The card key must be a raw P-256 public key.');
  createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' }); // on the curve
  return key;
}

/** Encrypt a card (any JSON) to a browser key. Returns { epk, iv, ct } (base64url; ct ends with the GCM tag). */
export function sealCard(card, browserKey) {
  checkBoxKey(browserKey);
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const shared = ecdh.computeSecret(fromB64u(browserKey));
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), INFO, 32));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(card))), c.final(), c.getAuthTag()]);
  return { epk: b64u(ecdh.getPublicKey()), iv: b64u(iv), ct: b64u(ct) };
}

/** Open a sealed card with the browser's private key (for tests; the page does the same with WebCrypto). */
export function openCard(sealed, privateKey) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  const shared = ecdh.computeSecret(fromB64u(sealed.epk));
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), INFO, 32));
  const ct = fromB64u(sealed.ct);
  const d = createDecipheriv('aes-256-gcm', key, fromB64u(sealed.iv));
  d.setAuthTag(ct.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]).toString());
}

/** Check a registered passkey: { id, spki } (base64url; spki is what the browser's getPublicKey() returns). */
export function checkPasskey(pk) {
  if (!pk || typeof pk !== 'object') throw new Error('Bad passkey.');
  const id = fromB64u(pk.id);
  if (id.length < 16 || id.length > 1023) throw new Error('Bad passkey ID.');
  const key = createPublicKey({ key: fromB64u(pk.spki), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Passkeys must be ES256 (P-256).');
  return { id: pk.id, spki: pk.spki };
}

/** A stable fingerprint of a passkey, so one passkey can back only one address at an examiner. */
export const passkeyFingerprint = pk => createHash('sha256').update('gib-job passkey\n' + pk.id + '\n' + pk.spki).digest('hex');

/** A fresh challenge bound to one decision: base64url of sha256(attempt | request | amount | payee | nonce). */
export function approvalChallenge({ attempt, req, amount, payee }) {
  const nonce = randomBytes(16).toString('hex');
  return b64u(createHash('sha256').update([attempt, req, amount, payee, nonce].join('\n')).digest());
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Verify a WebAuthn assertion { authenticatorData, clientDataJSON, signature } (base64url) for a registered passkey
 * and the challenge the examiner issued. Returns { ok, userVerified, reason }.
 */
export function verifyAssertion(pk, assertion, challenge) {
  try {
    const authData = fromB64u(assertion?.authenticatorData);
    const clientJson = fromB64u(assertion?.clientDataJSON);
    const sig = fromB64u(assertion?.signature);
    if (authData.length < 37) return { ok: false, reason: 'short authenticator data' };
    const client = JSON.parse(clientJson.toString());
    if (client.type !== 'webauthn.get') return { ok: false, reason: 'not an assertion' };
    const want = fromB64u(challenge), got = fromB64u(client.challenge);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: 'wrong challenge' };
    let origin;
    try { origin = new URL(client.origin); } catch { return { ok: false, reason: 'bad origin' }; }
    if (!LOCAL.has(origin.hostname)) return { ok: false, reason: 'not from the local Gib Job page' };
    const rpHash = createHash('sha256').update(origin.hostname).digest();
    if (!authData.subarray(0, 32).equals(rpHash)) return { ok: false, reason: 'wrong relying party' };
    const flags = authData[32];
    if (!(flags & 0x01)) return { ok: false, reason: 'no user presence' };
    const signed = Buffer.concat([authData, createHash('sha256').update(clientJson).digest()]);
    const key = createPublicKey({ key: fromB64u(pk.spki), format: 'der', type: 'spki' });
    if (!verify('sha256', signed, key, sig)) return { ok: false, reason: 'bad signature' };
    return { ok: true, userVerified: !!(flags & 0x04) };
  } catch (err) {
    return { ok: false, reason: 'unreadable assertion' };
  }
}
