// Credit score: personal trust, verified payments, and resistance to rings of fake wallets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { GigNode, loadConfig } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { CreditModel, UNCONNECTED_CAP } from '../src/credit.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

const DAY = 86_400_000;

async function world(t, names, credit = {}) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const nodes = {};
  for (const name of names) {
    const wallet = await newWallet();
    nodes[name] = new GigNode({
      data: join(dir, name), wallet, rail: new MockRail({ ledgerFile, address: wallet.address, startBalance: '1000' }), gossip: false,
      config: { ...DEFAULTS, limits: { maxAwardTnk: '100' }, credit: { ...DEFAULTS.credit, ...credit[name] } },
    });
  }
  const sync = () => {
    for (const a of Object.values(nodes)) for (const b of Object.values(nodes)) {
      if (a !== b) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
    }
  };
  return { nodes, sync, ledgerFile };
}

// Client hires worker. Options: stop after award or delivery, ratings, price.
async function hire(w, client, worker, { price = '2', until = 'reviewed', rating = 5, deliverByHours = 72 } = {}) {
  const gig = client.post({ title: 'Job', brief: 'x', budget: price, deliverByHours });
  w.sync();
  const { bid } = worker.bid({ gig: gig.id, price, etaHours: 1 });
  w.sync();
  await client.award({ gig: gig.id, bid });
  w.sync();
  if (until === 'awarded') return gig.id;
  worker.deliver({ gig: gig.id, summary: 'done' });
  w.sync();
  if (until === 'delivered') return gig.id;
  await client.accept({ gig: gig.id });
  w.sync();
  if (until === 'accepted') return gig.id;
  client.review({ gig: gig.id, rating });
  worker.review({ gig: gig.id, rating });
  w.sync();
  return gig.id;
}

test('a new address starts at 265, unproven, with an explanation', async t => {
  const w = await world(t, ['me', 'stranger']);
  const c = (await w.nodes.me.credit({ address: w.nodes.stranger.address }));
  assert.equal(c.score, 265);
  assert.equal(c.tier, 'new');
  assert.equal(c.capped, false);
  assert.match(c.reasons[0], /No finished gigs yet/);
});

test('a ring of wallets paying each other cannot leave "unproven" in an outsider\'s view', async t => {
  const w = await world(t, ['viewer', 's1', 's2', 's3', 's4']);
  const ring = ['s1', 's2', 's3', 's4'].map(n => w.nodes[n]);
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < ring.length; i++) await hire(w, ring[i], ring[(i + 1) % ring.length], { price: '20' });
  }
  await w.nodes.viewer.verifySettlements({ limit: 100 });
  for (const s of ring) {
    const c = (await w.nodes.viewer.credit({ address: s.address }));
    assert.equal(c.counts.verified, 6, 'payments are real and verified');
    assert.ok(c.score < 550, `ring member scored ${c.score}`);
    assert.equal(c.tier, 'new');
    assert.equal(c.factors.network, 0);
  }
});

test('the cap holds even for a huge, old, perfectly rated ring', () => {
  const now = Date.now();
  const ring = ['testtrac1ringa', 'testtrac1ringb', 'testtrac1ringc'];
  const outcomes = [];
  for (let i = 0; i < 400; i++) {
    outcomes.push({ kind: 'completed', gig: i.toString(16).padStart(64, '0'), client: ring[i % 3], worker: ring[(i + 1) % 3],
      amount: '50', at: now - 170 * DAY, workerRating: 5, clientRating: 5 });
  }
  const model = new CreditModel({ outcomes: () => outcomes }, { anchors: ['testtrac1outsider'], verified: () => true, now });
  const c = model.score(ring[0]);
  assert.equal(c.capped, true);
  assert.equal(c.score, UNCONNECTED_CAP);
  assert.ok(c.reasons.some(r => /Capped at 549/.test(r)));
  // The same ring, once trusted through an anchor, is scored on its record.
  const trusted = new CreditModel({ outcomes: () => outcomes }, { anchors: [ring[1]], verified: () => true, now }).score(ring[0]);
  assert.ok(trusted.score > 700, `trusted ring member scored ${trusted.score}`);
});

test('real dealings with you lift a worker out of unproven, and trust reaching a ring stays small', async t => {
  const w = await world(t, ['viewer', 'a', 's1', 's2']);
  const { viewer, a, s1, s2 } = w.nodes;
  for (let i = 0; i < 3; i++) await hire(w, viewer, a);
  await hire(w, a, s1);                       // one real gig links the ring to a
  for (let i = 0; i < 4; i++) { await hire(w, s1, s2); await hire(w, s2, s1); }
  await viewer.verifySettlements({ limit: 100 });
  const ca = (await viewer.credit({ address: a.address }));
  assert.ok(ca.score >= 550, `a scored ${ca.score}`);
  assert.equal(ca.tier, 'fair');
  const cs1 = (await viewer.credit({ address: s1.address }));
  const cs2 = (await viewer.credit({ address: s2.address }));
  assert.equal(cs1.capped, false, 's1 has a trusted counterparty (a)');
  assert.ok(cs1.factors.network < ca.factors.network);
  assert.ok(cs2.factors.network < cs1.factors.network, 'trust halves at each hop');
  assert.ok(cs2.score < ca.score);
});

test('nobody can vouch for themselves: your own score needs trust from others', async t => {
  const w = await world(t, ['me', 'b', 'c']);
  await hire(w, w.nodes.me, w.nodes.b);
  await w.nodes.me.verifySettlements();
  const mine = (await w.nodes.me.credit());
  assert.equal(mine.you, true);
  assert.equal(mine.factors.network, 0, 'trust that only flows from me back to me does not count');
  // Trusting c as an anchor does not help until c has dealt with me or my counterparties.
  w.nodes.me.config.credit = { ...w.nodes.me.config.credit, anchors: [w.nodes.c.address] };
  assert.equal((await w.nodes.me.credit()).factors.network, 0);
  await hire(w, w.nodes.c, w.nodes.b);
  await w.nodes.me.verifySettlements();
  assert.ok((await w.nodes.me.credit()).factors.network > 0, 'me <- b <- c (anchor)');
});

test('anchors from config: choosing to trust an address connects its counterparties', async t => {
  const w = await world(t, ['viewer', 's1', 's2']);
  await hire(w, w.nodes.s1, w.nodes.s2);
  await w.nodes.viewer.verifySettlements();
  assert.equal((await w.nodes.viewer.credit({ address: w.nodes.s2.address })).factors.network, 0);
  w.nodes.viewer.config.credit = { ...w.nodes.viewer.config.credit, anchors: [w.nodes.s1.address, 'not-an-address'] };
  const c = (await w.nodes.viewer.credit({ address: w.nodes.s2.address }));
  assert.ok(c.factors.network > 0);
  assert.equal((await w.nodes.viewer.credit({ address: w.nodes.s1.address })).isAnchor, true);
});

test('unverified payments count much less than verified ones', async t => {
  const w = await world(t, ['viewer', 'a']);
  for (let i = 0; i < 3; i++) await hire(w, w.nodes.viewer, w.nodes.a, { price: '30' });
  const before = (await w.nodes.viewer.credit({ address: w.nodes.a.address }));
  assert.equal(before.counts.verified, 0);
  assert.ok(before.reasons.some(r => /Unverified completions/.test(r)));
  await w.nodes.viewer.verifySettlements();
  const after = (await w.nodes.viewer.credit({ address: w.nodes.a.address }));
  assert.equal(after.counts.verified, 3);
  assert.ok(after.score > before.score + 50, `${before.score} -> ${after.score}`);
});

test('settlement check: claimed is verified, unclaimed is pending, a mismatched escrow fails', async t => {
  const w = await world(t, ['client', 'worker', 'other']);
  const { client, worker, other } = w.nodes;
  const paid = await hire(w, client, worker);
  const tampered = await hire(w, other, worker);
  const ledger = JSON.parse(readFileSync(w.ledgerFile, 'utf8'));
  const lockId = client.board.gigs.get(tampered).award.lockId;
  ledger.escrows[lockId].metadata = paid; // the lock claims to be for another gig
  writeFileSync(w.ledgerFile, JSON.stringify(ledger));
  // Client announces acceptance, but its claim never lands and the worker never hears of it (no sync): escrow stays LOCKED.
  const unclaimed = await hire(w, client, other, { until: 'delivered' });
  const claim = client.rail.claim;
  client.rail.claim = async () => ({ tx: 'f'.repeat(64) });
  await client.accept({ gig: unclaimed });
  client.rail.claim = claim;
  await client.verifySettlements();
  assert.equal(client.settlements[paid].status, 'verified');
  assert.equal(client.settlements[unclaimed].status, 'pending');
  assert.equal(client.settlements[tampered].status, 'failed');
  assert.match(client.settlements[tampered].reason, /different gig/);
  assert.equal(client.get({ gig: paid }).payment.status, 'verified');
  // Final results are kept; pending ones are re-checked later, not on every call.
  const again = await client.verifySettlements();
  assert.equal(again.checked, 0);
  // Saved across restarts.
  const restarted = new GigNode({ data: client.data, wallet: client.wallet, rail: client.rail, gossip: false, config: client.config });
  assert.equal(restarted.settlements[paid].status, 'verified');
});

test('a missed deadline makes a worker risky; the client is not blamed', async t => {
  const w = await world(t, ['client', 'worker']);
  await hire(w, w.nodes.client, w.nodes.worker, { until: 'awarded', deliverByHours: 1 });
  const later = Date.now() + 3 * DAY;
  const worker = (await w.nodes.client.credit({ address: w.nodes.worker.address, now: later }));
  assert.equal(worker.counts.missed, 1);
  assert.equal(worker.tier, 'caution');
  assert.ok(worker.reasons.some(r => /Missed 1 delivery deadline/.test(r)));
  const client = (await w.nodes.worker.credit({ address: w.nodes.client.address, now: later }));
  assert.equal(client.counts.missed + client.counts.unpaid, 0);
  assert.equal(client.score, 265);
});

test('a client who leaves delivered work unpaid is marked down; a disputed (rejected) one counts half', async t => {
  const w = await world(t, ['c1', 'c2', 'worker']);
  const { c1, c2, worker } = w.nodes;
  await hire(w, c1, worker, { until: 'delivered', deliverByHours: 1 });
  const disputed = await hire(w, c2, worker, { until: 'delivered', deliverByHours: 1 });
  c2.reject({ gig: disputed, reason: 'not what I asked for' });
  w.sync();
  const later = Date.now() + 3 * DAY;
  const silent = (await worker.credit({ address: c1.address, now: later }));
  const rejecting = (await worker.credit({ address: c2.address, now: later }));
  assert.equal(silent.counts.unpaid, 1);
  assert.equal(silent.tier, 'caution');
  assert.ok(rejecting.score > silent.score && rejecting.score < 265);
  assert.equal((await worker.credit({ address: worker.address, now: later })).counts.missed, 0, 'the worker delivered');
});

test('minimum scores: clients can refuse low-credit workers, workers can skip low-credit clients', async t => {
  const w = await world(t, ['client', 'worker'], { client: { minWorkerScore: 300 }, worker: { minClientScore: 300 } });
  const gig = w.nodes.client.post({ title: 'x', brief: 'y', budget: '2' });
  w.sync();
  assert.throws(() => w.nodes.worker.bid({ gig: gig.id, price: '2', etaHours: 1 }), /below your credit.minClientScore of 300/);
  w.nodes.worker.config.credit.minClientScore = 0;
  const { bid } = w.nodes.worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  w.sync();
  await assert.rejects(w.nodes.client.awardQuote({ gig: gig.id, bid }), /below your credit.minWorkerScore of 300/);
  w.nodes.client.config.credit.minWorkerScore = 0;
  const quote = await w.nodes.client.awardQuote({ gig: gig.id, bid });
  assert.deepEqual(quote.workerCredit, { score: 265, tier: 'new', capped: false, source: 'built-in' });
});

test('credit shows up where decisions are made: list, gig detail, bids, escrow warnings, me', async t => {
  const w = await world(t, ['client', 'worker', 'w2']);
  const { client, worker, w2 } = w.nodes;
  await hire(w, client, w2, { until: 'delivered', deliverByHours: 1 }); // client leaves this unpaid
  const gig = client.post({ title: 'Next', brief: 'x', budget: '2' });
  w.sync();
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  w.sync();
  const rows = worker.list({ state: 'open' });
  assert.equal(rows[0].clientCredit.score, 265, 'the unpaid gig is not overdue yet');
  const detail = client.get({ gig: gig.id });
  assert.equal(detail.bids[0].credit.tier, 'new');
  assert.equal(detail.bidHistory, undefined);
  assert.equal(worker.list({ state: 'open', minClientCredit: 300 }).length, 0);
  assert.equal(worker.list({ state: 'open', minClientCredit: 200 }).length, 1);
  assert.equal(typeof (await worker.me()).credit.score, 'number');
  // Once the old gig is overdue, the worker's escrow check warns about the client.
  await client.award({ gig: gig.id, bid });
  w.sync();
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * DAY;
  try {
    worker.creditCache = null;
    const check = await worker.escrow({ gig: gig.id });
    assert.ok(check.warnings.some(x => /left delivered work unpaid on 1/.test(x)), JSON.stringify(check.warnings));
    assert.equal(check.clientCredit.tier, 'caution');
  } finally {
    Date.now = realNow;
  }
});

test('config: credit anchors can be given as a comma-separated string', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ credit: { anchors: 'testtrac1aaa, testtrac1bbb', minWorkerScore: 400 } }));
  const config = loadConfig(dir);
  assert.deepEqual(config.credit.anchors, ['testtrac1aaa', 'testtrac1bbb']);
  assert.equal(config.credit.minWorkerScore, 400);
  assert.equal(config.credit.minClientScore, 0);
});

test('repeat gigs with one counterparty count less and less: breadth beats a farmed pair', () => {
  const now = Date.now();
  const me = 'testtrac1me', farm = 'testtrac1farmer', broad = 'testtrac1broad';
  const clients = Array.from({ length: 20 }, (_, i) => `testtrac1client${i}`);
  const outcomes = [];
  let n = 0;
  const done = (client, worker) => outcomes.push({ kind: 'completed', gig: (n++).toString(16).padStart(64, '0'), client, worker,
    amount: '5', at: now - 30 * DAY + n, workerRating: 5, clientRating: 5 });
  // Both clients are trusted (I worked with them), so the cap does not hide the difference.
  for (let i = 0; i < 20; i++) done(me, farm);           // one client, 20 gigs
  for (const c of clients) done(c, broad);                // 20 clients, one gig each
  for (const c of clients) done(me, c);                   // I know every one of those clients
  const model = new CreditModel({ outcomes: () => outcomes }, { anchors: [me], verified: () => true, now });
  const f = model.score(farm), b = model.score(broad);
  assert.equal(f.counts.repeat, 19);
  assert.ok(f.reasons.some(r => /repeat work/.test(r)));
  assert.ok(b.score > f.score, `broad ${b.score} should beat farmed ${f.score}`);
  assert.ok(f.factors.volume < b.factors.volume);
});
