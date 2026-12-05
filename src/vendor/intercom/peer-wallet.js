// Not from Intercom: the one call the sidechannel makes on trac-wallet 1.0.1, PeerWallet.verify(signature, message,
// publicKey). trac-wallet 2.x (used here for Trac wallets) dropped that static method. This repeats 1.0.1's checks and
// calls the same trac-crypto-api verify, without the console output. Keep identical in gib-job and agent-credit.
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';

export default class PeerWallet {
  static verify(signature, message, publicKey) {
    if (!b4a.isBuffer(signature) || signature.length !== tracCryptoApi.signature.SIZE) return false;
    if (!b4a.isBuffer(message) || message.length === 0) return false;
    if (!b4a.isBuffer(publicKey) || publicKey.length !== tracCryptoApi.address.PUB_KEY_SIZE) return false;
    try { return tracCryptoApi.signature.verify(signature, message, publicKey) === true; } catch { return false; }
  }
}
