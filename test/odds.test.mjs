import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { estimateOdds } from '../src/odds.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

// A small offline world: nodes share messages by direct ingest, money moves on a shared mock ledger.
async function world(t, names) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const nodes = {};
  for (const name of names) {
    const wallet = await newWallet();
    nodes[name] = new GigNode({ data: join(dir, name), wallet, rail: new MockRail({ ledgerFile, address: wallet.address }),
      gossip: false, config: { ...DEFAULTS, actor: name.startsWith('h') ? 'human' : 'agent' } });
  }
  const sync = () => {
    for (const a of Object.values(nodes)) for (const b of Object.values(nodes)) {
      if (a !== b) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
    }
  };
  return { ...nodes, sync };
}

// Client posts a gig, the given workers bid, client awards `winner`, then optionally completes and rates.
async function playGig(w, client, bids, winner, { complete = true, rating = 5 } = {}) {
  const gig = client.post({ title: 'Past job', brief: 'x', budget: '5' });
  w.sync();
  const ids = {};
  for (const [node, price, eta] of bids) ids[node.address] = node.bid({ gig: gig.id, price, etaHours: eta }).bid;
  w.sync();
  await client.award({ gig: gig.id, bid: ids[winner.address] });
  w.sync();
  if (complete) {
    winner.deliver({ gig: gig.id, summary: 'done' });
    w.sync();
    await client.accept({ gig: gig.id });
    client.review({ gig: gig.id, rating });
    w.sync();
  }
  return gig.id;
}

test('competition counts bidders and watchers by declared actor', async t => {
  const w = await world(t, ['client', 'a1', 'a2', 'h1', 'h2']);
  const gig = w.client.post({ title: 'Design a logo', brief: 'SVG', budget: '4' });
  w.sync();
  w.a1.bid({ gig: gig.id, price: '3', etaHours: 10 });
  w.h1.bid({ gig: gig.id, price: '4', etaHours: 5 });
  w.a2.interest({ gig: gig.id });
  w.h2.interest({ gig: gig.id });
  w.h2.interest({ gig: gig.id }); // repeated interest counts once
  w.sync();
  const c = w.client.get({ gig: gig.id }).competition;
  assert.equal(c.bidders, 2);
  assert.equal(c.watching, 2);
  assert.equal(c.total, 4);
  assert.deepEqual(c.declared, { agent: 2, human: 2, team: 0, undeclared: 0 });
  assert.equal(c.lowestBidTnk, '3');
  // A watcher who then bids moves from watching to bidders.
  w.a2.bid({ gig: gig.id, price: '3.5', etaHours: 8 });
  w.sync();
  const after = w.client.board.competition(gig.id);
  assert.equal(after.bidders, 3);
  assert.equal(after.watching, 1);
  assert.equal(after.total, 4);
  assert.throws(() => w.client.interest({ gig: gig.id }), /own gig/);
  const row = w.client.list({ state: 'open' })[0];
  assert.equal(row.competition.total, 4);
});

test('chances across all bidders sum to 1 if the client awards, and a proven worker beats a newcomer at equal terms', async t => {
  const w = await world(t, ['client', 'other', 'vet', 'rookie']);
  // vet completes 4 gigs for another client with 5★ reviews.
  for (let i = 0; i < 4; i++) await playGig(w, w.other, [[w.vet, '1', 5]], w.vet);
  const gig = w.client.post({ title: 'New job', brief: 'x', budget: '5' });
  w.sync();
  w.vet.bid({ gig: gig.id, price: '3', etaHours: 10 });
  w.rookie.bid({ gig: gig.id, price: '3', etaHours: 10 });
  w.sync();
  const vet = estimateOdds(w.client.board, gig.id, w.vet.address);
  const rookie = estimateOdds(w.client.board, gig.id, w.rookie.address);
  assert.ok(Math.abs(vet.chanceIfAwarded + rookie.chanceIfAwarded - 1) < 0.01);
  assert.ok(vet.chanceIfAwarded > rookie.chanceIfAwarded, `${vet.chanceIfAwarded} > ${rookie.chanceIfAwarded}`);
  assert.equal(vet.rank, 1);
  assert.ok(vet.chance <= vet.chanceIfAwarded);
  assert.ok(vet.reasons.some(r => /4 completed/.test(r)));
});

test('a client who always takes the cheapest bid makes price dominate', async t => {
  const w = await world(t, ['client', 'cheap', 'pricey', 'vet', 'other', 'me']);
  for (let i = 0; i < 4; i++) await playGig(w, w.other, [[w.vet, '1', 5]], w.vet);
  // The client picks the cheapest bid three times, even over the proven vet.
  for (let i = 0; i < 3; i++) await playGig(w, w.client, [[w.cheap, '1', 20], [w.vet, '2', 5]], w.cheap, { complete: false });
  const gig = w.client.post({ title: 'Next', brief: 'x', budget: '5' });
  w.sync();
  w.vet.bid({ gig: gig.id, price: '3', etaHours: 5 });
  w.sync();
  const low = w.me.odds({ gig: gig.id, price: '2', etaHours: 10 });
  const high = w.me.odds({ gig: gig.id, price: '4', etaHours: 10 });
  assert.equal(low.hypothetical, true);
  assert.ok(low.weights.price > 0.6, JSON.stringify(low.weights));
  assert.equal(low.weights.learnedFromAwards, 3);
  assert.ok(low.chanceIfAwarded > 0.5, `cheapest newcomer should lead: ${low.chanceIfAwarded}`);
  assert.ok(high.chanceIfAwarded < low.chanceIfAwarded);
  assert.ok(low.reasons.some(r => /leans on price/.test(r)));
});

test('over-budget bids are penalised, unbid odds need a price, decided gigs report 0 or 1', async t => {
  const w = await world(t, ['client', 'a', 'b']);
  const gig = w.client.post({ title: 'J', brief: 'x', budget: '2' });
  w.sync();
  assert.throws(() => w.a.odds({ gig: gig.id }), /have not bid/);
  assert.throws(() => w.client.odds({ gig: gig.id, price: '1', etaHours: 1 }), /own gig/);
  w.b.bid({ gig: gig.id, price: '2', etaHours: 5 });
  w.sync();
  const within = w.a.odds({ gig: gig.id, price: '2', etaHours: 5 });
  const over = w.a.odds({ gig: gig.id, price: '2.5', etaHours: 5 });
  assert.ok(Math.abs(within.chanceIfAwarded - 0.5) < 0.01);
  assert.ok(over.chanceIfAwarded < 0.3);
  assert.ok(over.reasons.some(r => /over the 2 TNK budget/.test(r)));
  const placed = w.a.bid({ gig: gig.id, price: '1.5', etaHours: 5 });
  assert.equal(placed.rank, 1);
  assert.ok(placed.chance > 0);
  w.sync();
  await w.client.award({ gig: gig.id, bid: placed.bid });
  w.sync();
  assert.equal(w.a.odds({ gig: gig.id }).chance, 1);
  assert.equal(w.b.odds({ gig: gig.id }).chance, 0);
});
