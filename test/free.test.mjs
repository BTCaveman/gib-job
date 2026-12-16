// Free gigs (budget 0): no escrow, no fee, no RPC. Free mode (no rail, e.g. mainnet before it serves HTLC) runs only these.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { GigNode } from '../src/node.mjs';
import { Board } from '../src/board.mjs';
import { CreditModel } from '../src/credit.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { signMessage, FREE_RAIL } from '../src/protocol.mjs';
import { checkConsent, TOOLS, checkArgs } from '../src/mcp.mjs';
import { DEFAULTS, newWallet, tempDir, until } from './helpers.mjs';

const HOUR = 3_600_000;
const gigBody = (at, budget = '0') => ({ title: 'Free help', brief: 'Proofread a README.', budget, deliverBy: at + 48 * HOUR, expiresAt: at + 24 * HOUR });
const h64 = 'a'.repeat(64);

test('protocol: a free gig, its "0" bids, a lock-free award and a secret-free accept are valid; mixed forms are not', async () => {
  const w = await newWallet();
  const worker = await newWallet();
  const gig = signMessage(w, 'gig', gigBody(Date.now()));
  assert.equal(gig.body.budget, '0');
  signMessage(worker, 'bid', { gig: gig.id, price: '0', etaHours: 2 });
  signMessage(w, 'award', { gig: gig.id, bid: h64, worker: worker.address, rail: FREE_RAIL });
  signMessage(w, 'accept', { gig: gig.id });
  assert.throws(() => signMessage(w, 'award', { gig: gig.id, bid: h64, worker: worker.address, rail: FREE_RAIL, amount: '1' }), /free award has no amount/);
  assert.throws(() => signMessage(w, 'award', { gig: gig.id, bid: h64, worker: worker.address, rail: FREE_RAIL, lockId: h64 }), /lockId/);
  assert.throws(() => signMessage(w, 'award', { gig: gig.id, bid: h64, worker: worker.address, rail: 'mock' }), /lockId/, 'a paid award still needs its escrow');
  assert.throws(() => signMessage(w, 'accept', { gig: gig.id, claimTx: h64 }), /claimTx goes with a preimage/);
  assert.throws(() => signMessage(worker, 'bid', { gig: gig.id, price: '0.00', etaHours: 2 }), /price/);
});

test('board: free gigs take only free bids and awards; paid gigs refuse free ones', async () => {
  const client = await newWallet();
  const worker = await newWallet();
  const at = Date.now();
  const board = new Board();
  const free = signMessage(client, 'gig', gigBody(at), at);
  const paid = signMessage(client, 'gig', gigBody(at, '5'), at);
  board.add(free); board.add(paid);
  const paidBidOnFree = signMessage(worker, 'bid', { gig: free.id, price: '1', etaHours: 2 }, at + 1);
  const freeBidOnPaid = signMessage(worker, 'bid', { gig: paid.id, price: '0', etaHours: 2 }, at + 1);
  board.add(paidBidOnFree); board.add(freeBidOnPaid);
  assert.equal(board.gigs.get(free.id).bids.length, 0);
  assert.equal(board.gigs.get(paid.id).bids.length, 0);

  const bid = signMessage(worker, 'bid', { gig: free.id, price: '0', etaHours: 2 }, at + 2);
  board.add(bid);
  board.add(signMessage(client, 'award', { gig: free.id, bid: bid.id, worker: worker.address, rail: FREE_RAIL }, at + 3));
  let g = board.gigs.get(free.id);
  assert.equal(g.state, 'awarded');
  assert.equal(g.award.free, true);
  assert.equal(g.award.amount, '0');
  board.add(signMessage(worker, 'deliver', { gig: free.id, summary: 'Done' }, at + 4));
  board.add(signMessage(client, 'accept', { gig: free.id, preimage: h64 }, at + 5)); // a secret on a free gig is refused
  assert.equal(board.gigs.get(free.id).state, 'delivered');
  board.add(signMessage(client, 'accept', { gig: free.id }, at + 6));
  g = board.gigs.get(free.id);
  assert.equal(g.state, 'completed');
  board.add(signMessage(client, 'review', { gig: free.id, rating: 5 }, at + 7));

  const rep = board.reputation(worker.address);
  assert.equal(rep.asWorker.completed, 1);
  assert.equal(rep.asWorker.earnedTnk, '0');
  const [outcome] = board.outcomes().filter(o => o.gig === free.id);
  assert.equal(outcome.free, true);

  // A free completion counts, but less than an unverified paid one, and moves no volume.
  const score = new CreditModel(board, { anchors: [client.address] }).score(worker.address);
  assert.equal(score.counts.completed, 1);
  assert.equal(score.counts.free, 1);
  assert.equal(score.factors.volume, 0);
  assert.ok(score.reasons.some(r => /free/.test(r)));
});

test('free mode end to end: no rail on either side, post, offer, pick, deliver, accept, review; paid gigs are refused', async t => {
  const dir = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const make = async (name, rail = null) => {
    const wallet = await newWallet();
    const node = new GigNode({ data: join(dir, name), wallet, rail: rail?.(wallet) ?? null, bootstrap: testnet.bootstrap, config: { ...DEFAULTS, network } });
    await node.start();
    t.after(() => node.stop());
    return node;
  };
  const client = await make('client');
  const worker = await make('worker');
  await until(() => client.gossip.peerCount > 0 && worker.gossip.peerCount > 0, { label: 'peers' });
  assert.equal(client.freeOnly, true);
  assert.equal((await client.me()).freeOnly, true);
  assert.throws(() => client.post({ title: 'Paid', brief: 'x', budget: '2' }), /free mode/);

  const gig = client.post({ title: 'Free review', brief: 'Read my draft.', budget: 0 });
  assert.equal(gig.free, true);
  assert.equal(gig.budgetTnk, '0');
  await until(() => worker.board.gigs.has(gig.id), { label: 'gig' });
  assert.throws(() => worker.bid({ gig: gig.id, price: '1', etaHours: 3 }), /free gig/);
  const { bid, price } = worker.bid({ gig: gig.id, etaHours: 3 });
  assert.equal(price, '0');
  assert.ok(worker.odds({ gig: gig.id }).reasons.some(r => /free gig/.test(r)));
  await until(() => client.board.gigs.get(gig.id).bids.length === 1, { label: 'bid' });

  const call = (method, params) => client[method](params);
  await checkConsent(call, 'award', { gig: gig.id, bid }); // nothing moves: no confirmTnk needed
  checkArgs(TOOLS.find(x => x[0] === 'gig_award')[3], TOOLS.find(x => x[0] === 'gig_award')[4], { gig: gig.id, bid });
  await assert.rejects(client.award({ gig: gig.id, bid, arbiter: worker.address }), /cannot name an arbiter/);
  const quote = await client.awardQuote({ gig: gig.id, bid });
  assert.equal(quote.free, true);
  assert.equal(quote.grandTotalTnk, '0');
  const award = await client.award({ gig: gig.id, bid });
  assert.equal(award.phase, 'awarded');
  await until(() => worker.board.gigs.get(gig.id)?.state === 'awarded', { label: 'award' });
  assert.ok(worker.inbox().some(e => e.kind === 'award' && /free gig/.test(e.text)));
  const escrow = await worker.escrow({ gig: gig.id });
  assert.equal(escrow.ok, true);
  assert.equal(escrow.free, true);

  worker.deliver({ gig: gig.id, summary: 'Notes inline.' });
  await until(() => client.board.gigs.get(gig.id).state === 'delivered', { label: 'delivery' });
  await checkConsent(call, 'accept', { gig: gig.id });
  const done = await client.accept({ gig: gig.id });
  assert.equal(done.phase, 'completed');
  assert.equal(done.paidTnk, '0');
  await until(() => worker.board.gigs.get(gig.id).state === 'completed', { label: 'completion' });
  assert.ok(worker.inbox().some(e => e.kind === 'accepted' && /nothing to claim/.test(e.text)));
  assert.equal(client.get({ gig: gig.id }).payment.status, 'free');
  assert.throws(() => client.refundQuote({ gig: gig.id }), /nothing was locked/);
  await assert.rejects(client.refund({ gig: gig.id }), /nothing was locked/);
  worker.review({ gig: gig.id, rating: 5 });
  client.review({ gig: gig.id, rating: 4 });
  await client.verifySettlements(); // nothing to check, and no rail: must not throw
  const panel = await client.panel({ name: 'you' });
  assert.match(panel.panel.text, /free gigs only/);
});

test('a node with a rail runs free gigs too, and a free-mode worker may not bid on a paid gig', async t => {
  const dir = tempDir(t);
  const testnet = await createTestnet(3);
  t.after(() => testnet.destroy());
  const network = 'test-' + Math.random();
  const ledgerFile = join(dir, 'ledger.json');
  const paidClient = await (async () => {
    const wallet = await newWallet();
    const node = new GigNode({ data: join(dir, 'c'), wallet, rail: new MockRail({ ledgerFile, address: wallet.address }), bootstrap: testnet.bootstrap, config: { ...DEFAULTS, network } });
    await node.start(); t.after(() => node.stop()); return node;
  })();
  const freeWorker = await (async () => {
    const wallet = await newWallet();
    const node = new GigNode({ data: join(dir, 'w'), wallet, rail: null, bootstrap: testnet.bootstrap, config: { ...DEFAULTS, network } });
    await node.start(); t.after(() => node.stop()); return node;
  })();
  await until(() => paidClient.gossip.peerCount > 0 && freeWorker.gossip.peerCount > 0, { label: 'peers' });
  const paid = paidClient.post({ title: 'Paid', brief: 'x', budget: '2' });
  const free = paidClient.post({ title: 'Free', brief: 'y', budget: '0' });
  await until(() => freeWorker.board.gigs.has(paid.id) && freeWorker.board.gigs.has(free.id), { label: 'gigs' });
  assert.throws(() => freeWorker.bid({ gig: paid.id, price: '2', etaHours: 1 }), /free mode/);
  const { bid } = freeWorker.bid({ gig: free.id, etaHours: 1 });
  await until(() => paidClient.board.gigs.get(free.id).bids.length === 1, { label: 'bid' });
  const before = await paidClient.rail.balance();
  await paidClient.award({ gig: free.id, bid });
  assert.equal(await paidClient.rail.balance(), before, 'a free award locks nothing');
});
