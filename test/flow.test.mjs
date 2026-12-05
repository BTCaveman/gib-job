// End-to-end over a real Hyperswarm on a local DHT testnet, with a shared mock ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { checkConsent } from '../src/mcp.mjs';
import { DEFAULTS, newWallet, tempDir, until } from './helpers.mjs';

async function pair(t, { epochMs = 180_000, network = 'test-' + Math.random() } = {}) {
  const dir = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const ledgerFile = join(dir, 'ledger.json');
  const make = async name => {
    const wallet = await newWallet();
    const rail = new MockRail({ ledgerFile, address: wallet.address, epochMs });
    const node = new GigNode({ data: join(dir, name), wallet, rail, bootstrap: testnet.bootstrap, config: { ...DEFAULTS, network } });
    await node.start();
    t.after(() => node.stop());
    return node;
  };
  const client = await make('client');
  const worker = await make('worker');
  await until(() => client.gossip.peerCount > 0 && worker.gossip.peerCount > 0, { label: 'peers' });
  return { client, worker, dir, ledgerFile };
}

test('full gig: post, bid, award with escrow, deliver, reject, redeliver, accept, auto-claim, review', async t => {
  const { client, worker } = await pair(t);
  const gig = client.post({ title: 'Summarize 3 papers', brief: 'One paragraph each.', budget: '5', tags: ['research'] });
  await until(() => worker.board.gigs.has(gig.id), { label: 'gig to reach worker' });

  const { bid } = worker.bid({ gig: gig.id, price: '4', etaHours: 6, note: 'On it.' });
  await until(() => client.board.gigs.get(gig.id).bids.length === 1, { label: 'bid to reach client' });
  assert.ok(client.inbox().some(e => e.kind === 'bid'));

  // Consent check: wrong confirmTnk is refused.
  const call = (method, params) => client[method](params);
  await assert.rejects(checkConsent(call, 'award', { gig: gig.id, bid, confirmTnk: '5' }), /does not match/);
  await assert.rejects(checkConsent(call, 'award', { gig: gig.id, bid, confirmTnk: '4' }), /does not match the 4.01 TNK/, 'the user approves price plus fee');
  await checkConsent(call, 'award', { gig: gig.id, bid, confirmTnk: '4.010' });

  const before = await client.rail.balance();
  const award = await client.award({ gig: gig.id, bid });
  assert.equal(award.phase, 'awarded');
  assert.equal(await client.rail.balance(), String(Number(before) - 4.01));
  await until(() => worker.board.gigs.get(gig.id)?.state === 'awarded', { label: 'award to reach worker' });

  const escrow = await worker.escrow({ gig: gig.id });
  assert.equal(escrow.ok, true, JSON.stringify(escrow.problems));
  assert.equal(escrow.status, 'LOCKED');

  worker.deliver({ gig: gig.id, summary: 'Draft v1', link: 'https://example.com/v1' });
  await until(() => client.board.gigs.get(gig.id).state === 'delivered', { label: 'delivery' });
  client.reject({ gig: gig.id, reason: 'Paper 3 is missing.' });
  await until(() => worker.board.gigs.get(gig.id).state === 'rejected', { label: 'rejection' });
  worker.deliver({ gig: gig.id, summary: 'Draft v2 with all three.' });
  await until(() => client.board.gigs.get(gig.id).state === 'delivered', { label: 'redelivery' });

  const workerBefore = Number(await worker.rail.balance());
  const accepted = await client.accept({ gig: gig.id, confirmNoDelivery: true });
  assert.equal(accepted.phase, 'completed');
  assert.equal(Number(await worker.rail.balance()), workerBefore + 4);
  await until(() => worker.board.gigs.get(gig.id).state === 'completed', { label: 'accept to reach worker' });
  assert.ok(worker.inbox().some(e => e.kind === 'accepted'));

  client.review({ gig: gig.id, rating: 5, text: 'Fast and thorough.' });
  worker.review({ gig: gig.id, rating: 4 });
  await until(() => worker.board.gigs.get(gig.id).reviews.length === 2 && client.board.gigs.get(gig.id).reviews.length === 2, { label: 'reviews' });
  const rep = worker.reputation({ address: worker.address });
  assert.equal(rep.asWorker.completed, 1);
  assert.equal(rep.asWorker.earnedTnk, '4');
  assert.equal(rep.asWorker.rating, 5);
  assert.equal(client.reputation().asClient.rating, 4);
  assert.throws(() => client.review({ gig: gig.id, rating: 1 }), /./, 'second review is ignored');
});

test('worker auto-claims when the client publishes accept but its claim did not land', async t => {
  const { client, worker } = await pair(t);
  const gig = client.post({ title: 'Logo', brief: 'SVG', budget: '1' });
  await until(() => worker.board.gigs.has(gig.id));
  const { bid } = worker.bid({ gig: gig.id, price: '1', etaHours: 2 });
  await until(() => client.board.gigs.get(gig.id).bids.length === 1);
  await client.award({ gig: gig.id, bid });
  // Simulate: the client's claim fails silently but the accept (with preimage) is published.
  client.rail.claim = async () => ({ tx: 'a'.repeat(64) });
  const workerBefore = Number(await worker.rail.balance());
  await client.accept({ gig: gig.id, confirmNoDelivery: true });
  await until(async () => Number(await worker.rail.balance()) === workerBefore + 1, { label: 'worker auto-claim' });
  assert.ok(worker.inbox().some(e => e.kind === 'paid'));
});

test('rules: no self-bid, only client awards, award needs funds, limit enforced, refund only after epoch', async t => {
  const { client, worker } = await pair(t, { epochMs: 500 });
  const gig = client.post({ title: 'Big job', brief: 'x', budget: '50', deliverByHours: 1 });
  await until(() => worker.board.gigs.has(gig.id));
  assert.throws(() => client.bid({ gig: gig.id, price: '1', etaHours: 1 }), /own gig/);
  const { bid: big } = worker.bid({ gig: gig.id, price: '50', etaHours: 1 });
  await until(() => client.board.gigs.get(gig.id).bids.length === 1);
  await assert.rejects(client.award({ gig: gig.id, bid: big }), /above your limit/);
  await assert.rejects(worker.award({ gig: gig.id, bid: big }), /Only the client/);

  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  await until(() => client.board.gigs.get(gig.id).bids[0]?.id === bid, { label: 'replacement bid' });
  // Shorten the review window so the refund epoch arrives quickly in the test.
  client.config = { ...client.config, reviewWindowHours: 0 };
  client.board.gigs.get(gig.id).deliverBy = Date.now();
  const quote = await client.awardQuote({ gig: gig.id, bid });
  assert.match(quote.explain, /Locks 2.005 TNK in escrow: 2 TNK for .* plus the 0.25% Gib Job fee \(0.005 TNK\)/);
  assert.equal(quote.feeTnk, '0.005');
  assert.equal(quote.totalTnk, '2.005');
  await client.award({ gig: gig.id, bid });
  await assert.rejects(client.refund({ gig: gig.id }), /not reached/);
  await assert.rejects(worker.refund({ gig: gig.id }), /Only the client/);
});

test('a forged accept with the wrong preimage is ignored by every node', async t => {
  const { client, worker } = await pair(t);
  const gig = client.post({ title: 'T', brief: 'B', budget: '1' });
  await until(() => worker.board.gigs.has(gig.id));
  const { bid } = worker.bid({ gig: gig.id, price: '1', etaHours: 1 });
  await until(() => client.board.gigs.get(gig.id).bids.length === 1);
  await client.award({ gig: gig.id, bid });
  const { signMessage } = await import('../src/protocol.mjs');
  const forged = signMessage(client.wallet, 'accept', { gig: gig.id, preimage: 'b'.repeat(64) });
  client.ingest(forged);
  client.gossip.broadcast(forged);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(client.board.gigs.get(gig.id).state, 'awarded');
  assert.equal(worker.board.gigs.get(gig.id).state, 'awarded');
});

test('out-of-order gossip: accept arriving before award still triggers the worker claim', async t => {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const make = async name => {
    const wallet = await newWallet();
    const node = new GigNode({ data: join(dir, name), wallet, rail: new MockRail({ ledgerFile, address: wallet.address }), gossip: false, config: { ...DEFAULTS } });
    await node.start();
    t.after(() => node.stop());
    return node;
  };
  const client = await make('c');
  const worker = await make('w');
  const gig = client.post({ title: 'T', brief: 'B', budget: '2' });
  worker.ingest(client.board.messages.get(gig.id));
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  client.ingest(worker.board.messages.get(bid));
  await client.award({ gig: gig.id, bid });
  client.rail.claim = async () => ({ tx: 'c'.repeat(64) }); // client's own claim "fails"
  await client.accept({ gig: gig.id, confirmNoDelivery: true });
  const of = type => [...client.board.messages.values()].find(m => m.type === type);
  const before = Number(await worker.rail.balance());
  worker.ingest(of('accept')); // arrives first, ignored for now
  assert.equal(worker.board.gigs.get(gig.id).state, 'open');
  worker.ingest(of('award'));
  assert.equal(worker.board.gigs.get(gig.id).state, 'completed');
  await until(async () => Number(await worker.rail.balance()) === before + 2, { label: 'claim after late award' });
});
