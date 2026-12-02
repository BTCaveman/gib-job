// Sealing an escrow's release secret to an arbiter. Trac addresses are ed25519 keys; they convert to X25519 for an
// anonymous sealed box (libsodium crypto_box_seal), which only the arbiter's wallet can open.
// The secret can only release the escrow to the awarded worker, so an arbiter can never redirect the money.
import sodium from 'sodium-native';
import { publicKeyOf } from './protocol.mjs';

/** Seal a 32-byte release secret (hex) to an arbiter's Trac address. Returns hex. */
export function sealSecret(preimageHex, arbiterAddress) {
  const message = Buffer.from(preimageHex, 'hex');
  if (message.length !== 32) throw new Error('The release secret must be 32 bytes.');
  const xpk = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES);
  sodium.crypto_sign_ed25519_pk_to_curve25519(xpk, publicKeyOf(arbiterAddress));
  const sealed = Buffer.alloc(message.length + sodium.crypto_box_SEALBYTES);
  sodium.crypto_box_seal(sealed, message, xpk);
  return sealed.toString('hex');
}

/** Open a sealed release secret with the arbiter's wallet. Returns the secret as hex, or null if it does not open. */
export function openSeal(sealedHex, wallet) {
  try {
    const sealed = Buffer.from(sealedHex, 'hex');
    const xpk = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES);
    const xsk = sodium.sodium_malloc(sodium.crypto_box_SECRETKEYBYTES);
    sodium.crypto_sign_ed25519_pk_to_curve25519(xpk, Buffer.from(wallet.publicKey));
    sodium.crypto_sign_ed25519_sk_to_curve25519(xsk, Buffer.from(wallet.secretKey));
    const out = Buffer.alloc(sealed.length - sodium.crypto_box_SEALBYTES);
    const ok = sodium.crypto_box_seal_open(out, sealed, xpk, xsk);
    return ok ? out.toString('hex') : null;
  } catch {
    return null;
  }
}
