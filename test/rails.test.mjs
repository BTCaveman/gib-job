import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { MockRail } from '../src/rails/mock.mjs';
import { HtlcRail, htlcConfig } from '../src/rails/htlc.mjs';
import { newWallet, tempDir } from './helpers.mjs';

const sha = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

test('mock rail: refund only at/after the refund epoch, claim only before it', async t => {
  const dir = tempDir(t);
  const a = await newWallet();
  const b = await newWallet();
  const rail = new MockRail({ ledgerFile: join(dir, 'l.json'), address: a.address, epochMs: 200 });
  const preimage = randomBytes(32).toString('hex');
  const now = await rail.currentEpoch();
  const { lockId } = await rail.lock({ amount: '3', claimAddress: b.address, hashLock: sha(preimage), refundEpoch: String(now + 2n) });
  await assert.rejects(rail.refund({ lockId }), /not reached/);
  await new Promise(r => setTimeout(r, 650));
  await assert.rejects(rail.claim({ lockId, preimage }), /claim is closed/);
  await rail.refund({ lockId });
  assert.equal(await rail.balance(), '100');
  assert.equal((await rail.get(lockId)).status, 'REFUNDED');
});

test('htlc rail: testnet can never sign for mainnet; mainnet only when chosen, with its own network ID', () => {
  assert.throws(() => htlcConfig({ networkId: 918 }), /cannot be mainnet/);
  assert.equal(htlcConfig().networkId, 919);
  assert.equal(htlcConfig({ network: 'mainnet' }).networkId, 918);
  assert.equal(htlcConfig({ network: 'mainnet' }).addressPrefix, 'trac');
  assert.throws(() => htlcConfig({ network: 'mainnet', networkId: 0x4c42 }), /cannot be changed on mainnet/);
  assert.throws(() => htlcConfig({ network: 'devnet' }), /testnet" or "mainnet/);
});

test('htlc rail builds signed MSB lock and claim operations and reads escrow state', async () => {
  const locker = await newWallet();
  const worker = await newWallet();
  const preimage = randomBytes(32).toString('hex');
  const hashLock = sha(preimage);
  const posted = [];
  let escrow = null;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const json = body => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/v1/txv') return json({ txv: '07'.repeat(32) });
    if (path === '/v1/current-epoch') return json({ current_epoch: '500' });
    if (init.method === 'POST') {
      const payload = JSON.parse(Buffer.from(JSON.parse(init.body).payload, 'base64').toString());
      posted.push({ path, payload });
      if (path === '/v1/htlc') {
        escrow = { lockId: payload.hlo.tx, status: 'PENDING', lockerAddress: payload.address,
          claimRecipientAddress: payload.hlo.ca, refundRecipientAddress: payload.hlo.ra,
          amount: BigInt('0x' + payload.hlo.am).toString(), hashLock: payload.hlo.hl,
          refundEpoch: BigInt('0x' + payload.hlo.re).toString(), metadata: payload.hlo.md };
      }
      if (path.endsWith('/claim')) escrow.status = 'CLAIMED';
      return json({ result: { tx: 'x' } });
    }
    if (path.startsWith('/v1/htlc/')) return escrow ? json({ htlc: escrow }) : new Response('{"error":"nf"}', { status: 404 });
    return new Response('{}', { status: 404 });
  };
  const rail = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet: locker, fetchImpl });
  assert.equal(await rail.currentEpoch(), 500n);
  const gig = 'ab'.repeat(32);
  const { lockId } = await rail.lock({ amount: '2.5', claimAddress: worker.address, hashLock, refundEpoch: '600', metadata: Buffer.from(gig, 'hex') });

  const lock = posted[0];
  assert.equal(lock.path, '/v1/htlc');
  assert.equal(lock.payload.type, 17);
  assert.equal(lock.payload.address, locker.address);
  assert.equal(lock.payload.hlo.ca, worker.address);
  assert.equal(lock.payload.hlo.ra, locker.address);
  assert.equal(lock.payload.hlo.hl, hashLock);
  assert.equal(lock.payload.hlo.md, gig);
  assert.equal(BigInt('0x' + lock.payload.hlo.am), 2_500_000_000_000_000_000n);
  assert.equal(lockId, lock.payload.hlo.tx);

  const seen = await rail.get(lockId);
  assert.equal(seen.status, 'LOCKED');
  assert.equal(seen.amount, '2.5');

  await rail.claim({ lockId, preimage });
  const claim = posted[1];
  assert.equal(claim.path, `/v1/htlc/${lockId}/claim`);
  assert.equal(claim.payload.type, 18);
  assert.equal(claim.payload.hco.li, lockId);
  assert.equal((await rail.get(lockId)).status, 'CLAIMED');
});
