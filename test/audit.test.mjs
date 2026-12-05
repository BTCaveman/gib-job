// Regression tests for the v0.2 code audit. Each test reproduces one finding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { HtlcRail } from '../src/rails/htlc.mjs';
import { signMessage } from '../src/protocol.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

async function setup(t, { epochMs } = {}) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const wallets = { client: await newWallet(), worker: await newWallet() };
  const make = name => new GigNode({
    data: join(dir, name), wallet: wallets[name], gossip: false, config: { ...DEFAULTS },
    rail: new MockRail({ ledgerFile, address: wallets[name].address, epochMs }),
  });
  const client = make('client');
  const worker = make('worker');
  const sync = () => {
    for (const [a, b] of [[client, worker], [worker, client]]) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
  };
  const gig = client.post({ title: 'Audit job', brief: 'x', budget: '3' });
  sync();
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  sync();
  const escrows = () => Object.values(JSON.parse(readFileSync(ledgerFile, 'utf8')).escrows);
  return { client, worker, gig: gig.id, bid, sync, make, ledgerFile, escrows };
}

test('#1 lock confirmed late: retrying the award resumes it instead of locking twice', async t => {
  const s = await setup(t);
  const lock = s.client.rail.lock.bind(s.client.rail);
  s.client.rail.lock = async (...args) => { await lock(...args); throw new Error('Timed out waiting for the escrow lock to confirm.'); };
  const before = await s.client.rail.balance();
  await assert.rejects(s.client.award({ gig: s.gig, bid: s.bid }), /Timed out/);
  assert.equal(s.client.board.gigs.get(s.gig).state, 'open');
  s.client.rail.lock = lock;
  const result = await s.client.award({ gig: s.gig, bid: s.bid });
  assert.equal(result.resumed, true);
  assert.equal(s.escrows().length, 1, 'exactly one escrow');
  assert.equal(Number(await s.client.rail.balance()), Number(before) - 2.005, 'price plus the 0.25% fee, once');
  assert.equal(s.client.board.gigs.get(s.gig).award.lockId, s.escrows()[0].lockId);
});

test('#1 crash after lock: restarting the node announces the award by itself', async t => {
  const s = await setup(t);
  const lock = s.client.rail.lock.bind(s.client.rail);
  s.client.rail.lock = async (...args) => { await lock(...args); throw new Error('process crashed'); };
  await assert.rejects(s.client.award({ gig: s.gig, bid: s.bid }), /crashed/);
  const restarted = s.make('client');
  await restarted.start();
  t.after(() => restarted.stop());
  const g = restarted.board.gigs.get(s.gig);
  assert.equal(g.state, 'awarded');
  assert.equal(g.award.lockId, s.escrows()[0].lockId);
  assert.ok(restarted.inbox().some(e => e.kind === 'award-resumed'));
});

test('#1 lock sent but never landed: a second award is refused while it may still land', async t => {
  const s = await setup(t);
  s.client.rail.lock = async (args, { onPrepared }) => { await onPrepared('e'.repeat(64)); throw new Error('network dropped'); };
  await assert.rejects(s.client.award({ gig: s.gig, bid: s.bid }), /network dropped/);
  await assert.rejects(s.client.award({ gig: s.gig, bid: s.bid }), /already sent/);
  assert.equal(s.client.vault[s.gig].lockId, 'e'.repeat(64), 'secret and lock id kept');
});

test('#2 accept is safe to retry after the claim landed but the reply was lost', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  const claim = s.client.rail.claim.bind(s.client.rail);
  s.client.rail.claim = async (...args) => { await claim(...args); throw new Error('reply lost'); };
  const workerBefore = Number(await s.worker.rail.balance());
  await assert.rejects(s.client.accept({ gig: s.gig, confirmNoDelivery: true }), /reply lost/);
  assert.equal(s.client.board.gigs.get(s.gig).state, 'awarded');
  s.client.rail.claim = claim;
  const result = await s.client.accept({ gig: s.gig, confirmNoDelivery: true });
  assert.equal(result.alreadyClaimed, true);
  assert.equal(s.client.board.gigs.get(s.gig).state, 'completed');
  assert.equal(Number(await s.worker.rail.balance()), workerBefore + 2, 'paid exactly once');
});

test('#2 accept after the refund epoch is refused with a clear message', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.client.rail.currentEpoch = async () => BigInt(s.client.board.gigs.get(s.gig).award.refundEpoch);
  await assert.rejects(s.client.accept({ gig: s.gig, confirmNoDelivery: true }), /refund epoch has passed/);
});

test('#3 worker escrow check flags a missing gig tag and a passed refund epoch', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  assert.equal((await s.worker.escrow({ gig: s.gig })).ok, true);
  const ledger = JSON.parse(readFileSync(s.ledgerFile, 'utf8'));
  for (const e of Object.values(ledger.escrows)) e.metadata = null;
  writeFileSync(s.ledgerFile, JSON.stringify(ledger));
  const untagged = await s.worker.escrow({ gig: s.gig });
  assert.equal(untagged.ok, false);
  assert.ok(untagged.problems.some(p => /no gig tag/.test(p)));
  s.worker.rail.currentEpoch = async () => BigInt(s.worker.board.gigs.get(s.gig).award.refundEpoch);
  assert.ok((await s.worker.escrow({ gig: s.gig })).problems.some(p => /refund epoch has passed/.test(p)));
});

test('#4 htlc rail: a node without native HTLC gives a clear error, and requests time out', async () => {
  const wallet = await newWallet();
  const worker = await newWallet();
  const fetch404 = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/txv') return new Response(JSON.stringify({ txv: '07'.repeat(32) }));
    return new Response('{"error":"Not found"}', { status: 404 });
  };
  const rail = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet, fetchImpl: fetch404 });
  await assert.rejects(rail.lock({ amount: '1', claimAddress: worker.address, hashLock: 'a'.repeat(64), refundEpoch: '9' }), /does not support native HTLC/);
  assert.equal(await rail.get('b'.repeat(64)), null, 'a missing escrow on read is still null');
  const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const slow = new HtlcRail({ rpcUrl: 'http://127.0.0.1:1', wallet, fetchImpl: hang, requestTimeoutMs: 50 });
  await assert.rejects(slow.currentEpoch(), /timed out/);
});

test('#5 expired gigs are not listed as open', async t => {
  const s = await setup(t);
  s.client.board.gigs.get(s.gig).expiresAt = Date.now() - 1;
  assert.equal(s.client.list({ state: 'open' }).length, 0);
  assert.equal(s.client.list({ state: 'expired' }).length, 1);
});

test('#7 a worker who delivered is not counted as missed when the client never pays', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  const later = Date.now() + 10 * 24 * 3_600_000;
  assert.equal(s.client.board.history(s.worker.address, later).worker.missed, 0);
  assert.equal(s.client.board.history(s.client.address, later).client.awarded, 1);
});

test('#8 what-if odds reject zero or malformed inputs instead of producing NaN', async t => {
  const s = await setup(t);
  assert.throws(() => s.worker.odds({ gig: s.gig, price: '0', etaHours: 5 }), /positive TNK/);
  assert.throws(() => s.worker.odds({ gig: s.gig, price: 'abc', etaHours: 5 }), /positive TNK/);
  assert.throws(() => s.worker.odds({ gig: s.gig, price: '1', etaHours: 0 }), /etaHours/);
  const ok = s.worker.odds({ gig: s.gig, price: '1', etaHours: 2 });
  assert.ok(Number.isFinite(ok.chance));
});

test('#9 awarding a bid the worker replaced while funds were locking still counts everywhere', async t => {
  const s = await setup(t);
  const oldBid = s.bid;
  s.worker.bid({ gig: s.gig, price: '1.5', etaHours: 1 }); // re-bid the client has not seen yet
  await s.client.award({ gig: s.gig, bid: oldBid });        // client locks against the bid it saw
  s.sync();                                                 // worker sees the award after its own re-bid
  assert.ok(s.worker.board.gigs.get(s.gig).award, 'award must not be dropped');
  assert.equal(s.worker.board.gigs.get(s.gig).state, 'awarded');
  assert.equal(s.worker.board.gigs.get(s.gig).award.amount, '2');
});

test('#10 network messages dated far in the future are rejected; local ones are kept in order after restart', async t => {
  const s = await setup(t);
  const future = signMessage(s.worker.wallet, 'interest', { gig: s.gig }, Date.now() + 3_600_000);
  assert.throws(() => s.client.ingest(future, { remote: true }), /future/);
  const last = Math.max(...[...s.worker.board.messages.values()].filter(m => m.author === s.worker.address).map(m => m.at));
  const restarted = s.make('worker');
  assert.ok(restarted.lastAt >= last);
});

test('#13 post rejects nonsensical hours', async t => {
  const s = await setup(t);
  assert.throws(() => s.client.post({ title: 'x', brief: 'y', budget: '1', deliverByHours: -5 }), /deliverByHours/);
  assert.throws(() => s.client.post({ title: 'x', brief: 'y', budget: '1', openHours: Number.NaN }), /openHours/);
});
