// The escrow vault is encrypted at rest with a wallet-derived key (v0.7.4 co-sign review).
import test from 'node:test';
import assert from 'node:assert/strict';
import { vaultKey, encryptVault, decryptVault } from '../src/vault.mjs';
import { newWallet } from './helpers.mjs';

test('vault encrypts at rest, round-trips, and migrates a legacy plain-text vault', async () => {
  const wallet = await newWallet();
  const key = vaultKey(wallet);
  const value = { abc: { preimage: 'ff'.repeat(32), lockId: 'aa'.repeat(32) }, stale: [{ gig: 'bb'.repeat(32), lockId: 'cc'.repeat(32) }] };

  const onDisk = encryptVault(value, key);
  assert.equal(onDisk.v, 1);
  assert.equal(typeof onDisk.enc, 'string');
  assert.ok(!JSON.stringify(onDisk).includes(value.abc.preimage), 'the release secret is not stored in clear');
  assert.deepEqual(decryptVault(onDisk, key), value, 'decrypts back to the same object');

  // A legacy plain-text vault (no v/enc) passes through unchanged, so the first load after upgrade keeps the secrets.
  assert.deepEqual(decryptVault(value, key), value);
  assert.deepEqual(decryptVault({}, key), {});
});

test('a different wallet cannot read the vault, and tampering is rejected', async () => {
  const key = vaultKey(await newWallet());
  const onDisk = encryptVault({ abc: { preimage: 'ff'.repeat(32) } }, key);

  const otherKey = vaultKey(await newWallet());
  assert.throws(() => decryptVault(onDisk, otherKey), /decrypt|corrupt/);

  const tampered = { v: 1, enc: onDisk.enc.slice(0, 20) + (onDisk.enc[20] === 'A' ? 'B' : 'A') + onDisk.enc.slice(21) };
  assert.throws(() => decryptVault(tampered, key), /decrypt|corrupt/);
  assert.throws(() => decryptVault({ v: 1, enc: 'AA' }, key), /corrupt/);
});

test('the same wallet derives a stable vault key', async () => {
  const w = await newWallet();
  assert.deepEqual([...vaultKey(w)], [...vaultKey(w)]);
});
