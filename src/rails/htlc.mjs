// Native Trac HTLC rail, over a Trac Network (MSB) HTTP RPC endpoint.
// The wallet signs locally; the RPC node only relays signed operations. Mainnet is refused in v0.1.
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { uint64ToBuffer } from 'trac-msb/src/utils/buffer.js';
import { normalizeDecodedPayloadForJson } from 'trac-msb/src/utils/normalizers.js';
import { setTimeout as delay } from 'node:timers/promises';
import { units, tnk } from '../board.mjs';

const MAINNET_ID = createConfig(ENV.MAINNET).networkId;

// Testnet signing config. A custom networkId (e.g. a private Challenge network, 0x4c42) keeps
// testnet addresses but signs for that network. Mainnet is refused.
export function htlcConfig({ networkId } = {}) {
  const config = createConfig(ENV.TESTNET1);
  if (networkId !== undefined) {
    if (!Number.isSafeInteger(networkId) || networkId < 0 || networkId > 0xffffffff) throw new Error('rail.networkId must be an integer.');
    Object.defineProperty(config, 'networkId', { value: networkId });
  }
  if (config.networkId === MAINNET_ID) throw new Error('Gig Board v0.1 runs on testnet only. Mainnet is refused.');
  return config;
}

export class HtlcRail {
  constructor({ rpcUrl, wallet, config = htlcConfig(), epochMs, confirmTimeoutMs = 180_000, requestTimeoutMs = 20_000, fetchImpl = fetch }) {
    if (!/^https?:\/\//.test(rpcUrl ?? '')) throw new Error('Set rail.rpcUrl to a Trac Network RPC endpoint.');
    this.name = 'trac-htlc';
    this.rpcUrl = rpcUrl.replace(/\/+$/, '');
    this.wallet = wallet;
    this.address = wallet.address;
    this.config = config;
    this.epochMs = epochMs ?? config.epochInterval;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.fetch = fetchImpl;
  }

  async #call(path, body) {
    const signal = AbortSignal.timeout(this.requestTimeoutMs);
    let response;
    try {
      response = await this.fetch(this.rpcUrl + path, body === undefined ? { signal } : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
      });
    } catch (error) {
      throw new Error(`Trac RPC ${path.split('/').slice(0, 3).join('/')} unreachable: ${error.name === 'TimeoutError' ? 'timed out' : error.message}`);
    }
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { error: text.slice(0, 200) }; }
    // A missing escrow is a normal answer for reads. For writes, 404 means this node has no native HTLC.
    if (response.status === 404 && body === undefined) return null;
    if (response.status === 404) throw new Error('This Trac RPC endpoint does not support native HTLC escrow. Set rail.rpcUrl to one that does.');
    if (!response.ok) throw new Error(`Trac RPC ${path.split('/').slice(0, 3).join('/')}: ${json.error ?? response.status}`);
    return json;
  }

  #submit(path, payload) {
    return this.#call(path, { payload: Buffer.from(JSON.stringify(payload)).toString('base64') });
  }

  async #txv() {
    const { txv } = await this.#call('/v1/txv');
    return Buffer.from(txv, 'hex');
  }

  #factory() { return applyStateMessageFactory(this.wallet, this.config); }

  async currentEpoch() {
    const { current_epoch: epoch } = await this.#call('/v1/current-epoch');
    if (epoch === null || epoch === undefined) throw new Error('The Trac network has no epoch yet.');
    return BigInt(epoch);
  }

  async balance(address = this.address) {
    const result = await this.#call('/v1/balance/' + address + '?confirmed=true');
    const raw = result?.balance ?? '0';
    return /^\d+$/.test(raw) ? tnk(BigInt(raw)) : raw;
  }

  /**
   * Lock funds. `onPrepared(lockId)` runs after signing and before broadcasting, so the caller can
   * persist the lock ID first: a timeout or crash after broadcast can then never lose track of the escrow.
   */
  async lock({ amount, claimAddress, hashLock, refundEpoch, metadata, fee = 0n, feeRecipient }, { onPrepared } = {}) {
    if (fee > 0n && !feeRecipient) throw new Error('A fee needs a fee recipient.');
    const lock = {
      amount: bigIntTo16ByteBuffer(units(amount)), feeAmount: bigIntTo16ByteBuffer(fee),
      ...(fee > 0n && { feeRecipient }),
      claimAddress, refundAddress: this.address,
      hashLock: Buffer.from(hashLock, 'hex'), refundEpoch: uint64ToBuffer(BigInt(refundEpoch)),
      metadata: metadata ? Buffer.from(metadata) : undefined,
      signerSet: [this.wallet.publicKey], threshold: 1,
    };
    const payload = await this.#factory().buildPartialHtlcLockOperationMessage(this.address, await this.#txv(), lock, 'json');
    const lockId = payload.hlo.tx;
    await onPrepared?.(lockId);
    await this.#submit('/v1/htlc', payload);
    await this.#waitFor(lockId, escrow => escrow?.status === 'PENDING', 'the escrow lock');
    return { lockId, tx: lockId };
  }

  async get(lockId) {
    const result = await this.#call('/v1/htlc/' + lockId);
    if (!result?.htlc) return null;
    const h = result.htlc;
    return { ...h, status: h.status === 'PENDING' ? 'LOCKED' : h.status, amount: tnk(BigInt(h.amount)) };
  }

  async claim({ lockId, preimage }) {
    const raw = await this.#factory().buildPartialHtlcClaimOperationMessage(this.address, await this.#txv(), lockId, preimage);
    const payload = normalizeDecodedPayloadForJson(raw, this.config);
    await this.#submit(`/v1/htlc/${lockId}/claim`, payload);
    await this.#waitFor(lockId, escrow => escrow?.status === 'CLAIMED', 'the claim');
    return { tx: payload.hco.tx };
  }

  async refund({ lockId }) {
    const payload = await this.#factory().buildPartialHtlcRefundOperationMessage(this.address, await this.#txv(), lockId, 'json');
    await this.#submit(`/v1/htlc/${lockId}/refund`, payload);
    await this.#waitFor(lockId, escrow => escrow?.status === 'REFUNDED', 'the refund');
    return { tx: payload.hro.tx };
  }

  async #waitFor(lockId, done, label) {
    const until = Date.now() + this.confirmTimeoutMs;
    while (Date.now() < until) {
      const result = await this.#call('/v1/htlc/' + lockId).catch(() => null);
      if (done(result?.htlc)) return;
      await delay(2000);
    }
    throw new Error(`Timed out waiting for ${label} to confirm. Lock ID ${lockId}; check again with gig_escrow.`);
  }
}
