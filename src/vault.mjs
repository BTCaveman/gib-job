// Encrypt the escrow vault at rest with a key derived from the node's wallet, so release secrets (the preimages
// that pay workers) are not left in plain text on disk even when the wallet file itself has a password. The key is
// deterministic for a given wallet, so the same node reopens its vault with no password to manage; a different
// wallet cannot read it.
import sodium from 'sodium-native';

const CONTEXT = Buffer.from('gib-job/vault-at-rest/v1');
const EMPTY = Buffer.alloc(0);
const NONCE = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
const ABYTES = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;

/** 32-byte vault key derived from the wallet's secret key (stable across restarts for the same wallet). */
export function vaultKey(wallet) {
  const key = Buffer.alloc(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES);
  const seed = Buffer.from(wallet.secretKey).subarray(0, 32);
  sodium.crypto_generichash(key, CONTEXT, seed);
  return key;
}

/** The encrypted on-disk form (a small JSON object) of the vault value. */
export function encryptVault(value, key) {
  const message = Buffer.from(JSON.stringify(value));
  const nonce = Buffer.alloc(NONCE);
  sodium.randombytes_buf(nonce);
  const cipher = Buffer.alloc(message.length + ABYTES);
  try {
    sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(cipher, message, EMPTY, null, nonce, key);
  } finally {
    message.fill(0);
  }
  return { v: 1, enc: Buffer.concat([nonce, cipher]).toString('base64url') };
}

/** Read a parsed vault file: decrypt the v1 form, or pass through a legacy plain-text object (migrated on next save). */
export function decryptVault(parsed, key) {
  if (!parsed || typeof parsed !== 'object') return {};
  if (!(parsed.v === 1 && typeof parsed.enc === 'string')) return parsed; // legacy plain-text vault
  const packet = Buffer.from(parsed.enc, 'base64url');
  if (packet.length < NONCE + ABYTES) throw new Error('The escrow vault file is corrupt.');
  const nonce = packet.subarray(0, NONCE);
  const cipher = packet.subarray(NONCE);
  const message = Buffer.alloc(cipher.length - ABYTES);
  try {
    // sodium-native throws on a failed tag check; treat a throw or a falsy result alike.
    let ok;
    try { ok = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(message, null, cipher, EMPTY, nonce, key); } catch { ok = false; }
    if (ok === false || ok === 0) throw new Error('Could not decrypt the escrow vault: wrong wallet, or the file was changed.');
    return JSON.parse(message.toString());
  } finally {
    message.fill(0);
  }
}
