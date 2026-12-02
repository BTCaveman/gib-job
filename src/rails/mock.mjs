// Mock settlement rail: a JSON ledger file shared by local nodes. For tests and demos only.
// It enforces the same rules as the native Trac HTLC: claim with the preimage before the
// refund epoch pays the claim address; refund at or after the refund epoch returns the funds.
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { units, tnk } from '../board.mjs';

export class MockRail {
  constructor({ ledgerFile, address, epochMs = 180_000, startBalance = '100' }) {
    this.name = 'mock';
    this.ledgerFile = ledgerFile;
    this.address = address;
    this.epochMs = epochMs;
    this.startBalance = startBalance;
  }

  #read() {
    if (!existsSync(this.ledgerFile)) return { balances: {}, escrows: {} };
    return JSON.parse(readFileSync(this.ledgerFile, 'utf8'));
  }
  #write(ledger) {
    const tmp = this.ledgerFile + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(ledger, null, 1));
    renameSync(tmp, this.ledgerFile);
  }
  #balance(ledger, address) {
    if (ledger.balances[address] === undefined) ledger.balances[address] = units(this.startBalance).toString();
    return BigInt(ledger.balances[address]);
  }

  async currentEpoch() { return BigInt(Math.floor(Date.now() / this.epochMs)); }
  async balance(address = this.address) {
    const ledger = this.#read();
    const value = this.#balance(ledger, address);
    this.#write(ledger);
    return tnk(value);
  }

  // Every operation reads the epoch first, then does read-modify-write with no await in between,
  // so concurrent calls in one process cannot interleave and lose an update.
  async lock({ amount, claimAddress, hashLock, refundEpoch, metadata, fee = 0n, feeRecipient }, { onPrepared } = {}) {
    const epoch = await this.currentEpoch();
    if (BigInt(refundEpoch) <= epoch) throw new Error('Refund epoch must be in the future.');
    if (fee > 0n && !feeRecipient) throw new Error('A fee needs a fee recipient.');
    const total = units(amount) + fee;
    if (units(await this.balance()) < total) throw new Error(`Not enough TNK: have ${await this.balance()}, need ${tnk(total)}.`);
    const lockId = createHash('sha256').update(randomBytes(32)).digest('hex');
    await onPrepared?.(lockId);
    const ledger = this.#read();
    const value = units(amount);
    const have = this.#balance(ledger, this.address);
    if (have < total) throw new Error(`Not enough TNK: have ${tnk(have)}, need ${tnk(total)}.`);
    ledger.balances[this.address] = (have - total).toString();
    ledger.escrows[lockId] = {
      lockId, status: 'LOCKED', lockerAddress: this.address, claimRecipientAddress: claimAddress,
      refundRecipientAddress: this.address, amount: value.toString(),
      additionalFeeAmount: fee.toString(), additionalFeeRecipientAddress: fee > 0n ? feeRecipient : null, hashLock, refundEpoch: String(refundEpoch),
      metadata: metadata ? Buffer.from(metadata).toString('hex') : null,
    };
    this.#write(ledger);
    return { lockId, tx: lockId };
  }

  async get(lockId) {
    const escrow = this.#read().escrows[lockId];
    if (!escrow) return null;
    return { ...escrow, amount: tnk(BigInt(escrow.amount)) };
  }

  async claim({ lockId, preimage }) {
    const epoch = await this.currentEpoch();
    const ledger = this.#read();
    const escrow = ledger.escrows[lockId];
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.status !== 'LOCKED') throw new Error(`Escrow is ${escrow.status}.`);
    if (epoch >= BigInt(escrow.refundEpoch)) throw new Error('Refund epoch reached; claim is closed.');
    const hash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    if (hash !== escrow.hashLock) throw new Error('Preimage does not match the hash lock.');
    escrow.status = 'CLAIMED';
    ledger.balances[escrow.claimRecipientAddress] =
      (this.#balance(ledger, escrow.claimRecipientAddress) + BigInt(escrow.amount)).toString();
    const fee = BigInt(escrow.additionalFeeAmount ?? '0');
    if (fee > 0n) {
      ledger.balances[escrow.additionalFeeRecipientAddress] =
        (this.#balance(ledger, escrow.additionalFeeRecipientAddress) + fee).toString();
    }
    this.#write(ledger);
    return { tx: createHash('sha256').update('claim' + lockId).digest('hex') };
  }

  async refund({ lockId }) {
    const epoch = await this.currentEpoch();
    const ledger = this.#read();
    const escrow = ledger.escrows[lockId];
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.status !== 'LOCKED') throw new Error(`Escrow is ${escrow.status}.`);
    if (epoch < BigInt(escrow.refundEpoch)) throw new Error('Refund epoch not reached yet.');
    escrow.status = 'REFUNDED';
    ledger.balances[escrow.refundRecipientAddress] =
      (this.#balance(ledger, escrow.refundRecipientAddress) + BigInt(escrow.amount) + BigInt(escrow.additionalFeeAmount ?? '0')).toString();
    this.#write(ledger);
    return { tx: createHash('sha256').update('refund' + lockId).digest('hex') };
  }
}
