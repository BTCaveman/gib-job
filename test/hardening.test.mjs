// Tests for the v0.7.3 co-sign review: the award double-lock guard, the accept status/mismatch/no-delivery checks,
// and the board's role gate for messages from the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { Board, admit } from '../src/board.mjs';
import { signMessage, verifyMessage } from '../src/protocol.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

async function setup(t) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const wallets = { client: await newWallet(), worker: await newWallet() };
  const make = name => new GigNode({
    data: join(dir, name), wallet: wallets[name], gossip: false, config: { ...DEFAULTS },
    rail: new MockRail({ ledgerFile, address: wallets[name].address }),
  });
  const client = make('client');
  const worker = make('worker');
  const sync = () => { for (const [a, b] of [[client, worker], [worker, client]]) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m); };
  const gig = client.post({ title: 'Job', brief: 'x', budget: '3' });
  sync();
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  sync();
  const escrows = () => Object.values(JSON.parse(readFileSync(ledgerFile, 'utf8')).escrows);
  return { client, worker, wallets, gig: gig.id, bid, sync, escrows };
}

test('#5 two awards for one gig at once lock only once; the second is refused', async t => {
  const s = await setup(t);
  const [a, b] = await Promise.allSettled([
    s.client.award({ gig: s.gig, bid: s.bid }),
    s.client.award({ gig: s.gig, bid: s.bid }),
  ]);
  const rejected = [a, b].filter(r => r.status === 'rejected');
  assert.equal(rejected.length, 1, 'exactly one award is refused');
  assert.match(rejected[0].reason.message, /already being prepared/);
  assert.equal(s.escrows().length, 1, 'exactly one escrow was locked');
});

test('#6/#7 accept will not pay without a delivery unless confirmed, and only on a real claim', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  // No delivery yet: accept is refused until the client confirms paying anyway.
  await assert.rejects(s.client.accept({ gig: s.gig }), /No work has been delivered/);

  const g = s.client.board.gigs.get(s.gig);
  const matching = extra => ({ claimRecipientAddress: g.award.worker, lockerAddress: g.client, amount: g.award.amount,
    hashLock: g.award.hashLock, refundEpoch: g.award.refundEpoch, metadata: s.gig, ...extra });

  // An escrow that is neither LOCKED nor CLAIMED must not cause the preimage to be revealed.
  s.client.rail.get = async () => matching({ status: 'UNKNOWN' });
  await assert.rejects(s.client.accept({ gig: s.gig, confirmNoDelivery: true }), /not locked or already claimed/);
  assert.notEqual(s.client.board.gigs.get(s.gig).state, 'completed');

  // An escrow that pays the wrong address is refused before any claim.
  s.client.rail.get = async () => matching({ status: 'LOCKED', claimRecipientAddress: 'someone-else' });
  await assert.rejects(s.client.accept({ gig: s.gig, confirmNoDelivery: true }), /does not match this award/);
  assert.notEqual(s.client.board.gigs.get(s.gig).state, 'completed');
});

test('#3 the board refuses a message from a signer with no role on a known gig', async t => {
  const s = await setup(t);
  const board = s.client.board; // already holds the derived gig
  const stranger = await newWallet();
  // A withdraw can come only from the client: a stranger's is never stored.
  const badWithdraw = verifyMessage(signMessage(stranger, 'withdraw', { gig: s.gig }, Date.now()));
  assert.throws(() => admit(board, badWithdraw), /no role/);
  // Signalling interest is open to anyone but the client, so a stranger's interest is admitted.
  const okInterest = verifyMessage(signMessage(stranger, 'interest', { gig: s.gig, actor: 'agent' }, Date.now()));
  assert.doesNotThrow(() => admit(board, okInterest));
  // A bid from the client on their own gig can never apply, so it is refused too.
  const selfBid = verifyMessage(signMessage(s.wallets.client, 'bid', { gig: s.gig, price: '1', etaHours: 1 }, Date.now()));
  assert.throws(() => admit(board, selfBid), /no role/);
});

test('#3 a message waiting for an unknown gig is still admitted (out-of-order gossip)', async () => {
  const board = new Board();
  const worker = await newWallet();
  const bid = verifyMessage(signMessage(worker, 'bid', { gig: 'ab'.repeat(32), price: '1', etaHours: 1 }, Date.now()));
  assert.doesNotThrow(() => admit(board, bid), 'the gig may still arrive, so the bid waits');
});
