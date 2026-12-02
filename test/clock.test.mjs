// Clock skew between nodes: replies must replay after the messages they answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

async function pair(t) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const make = async name => {
    const wallet = await newWallet();
    return new GigNode({ data: join(dir, name), wallet, rail: new MockRail({ ledgerFile, address: wallet.address }), gossip: false, config: { ...DEFAULTS } });
  };
  const client = await make('client');
  const worker = await make('worker');
  const sync = () => {
    for (const [a, b] of [[client, worker], [worker, client]]) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
  };
  return { client, worker, sync };
}

test('a client whose clock is behind the worker\'s still awards the bid', async t => {
  const { client, worker, sync } = await pair(t);
  const gig = client.post({ title: 'x', brief: 'y', budget: '2' });
  sync();
  worker.lastAt = Date.now() + 5_000; // the worker's clock runs 5 seconds ahead
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  sync();
  await client.award({ gig: gig.id, bid });
  sync();
  for (const node of [client, worker]) assert.equal(node.board.gigs.get(gig.id).state, 'awarded');
});

test('a worker whose clock is behind the client\'s can still deliver, and the accept and reviews land', async t => {
  const { client, worker, sync } = await pair(t);
  const gig = client.post({ title: 'x', brief: 'y', budget: '2' });
  sync();
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  sync();
  client.lastAt = Date.now() + 5_000; // the client's clock runs 5 seconds ahead
  await client.award({ gig: gig.id, bid });
  sync();
  worker.deliver({ gig: gig.id, summary: 'done' });
  sync();
  assert.equal(client.board.gigs.get(gig.id).state, 'delivered');
  await client.accept({ gig: gig.id });
  sync();
  worker.review({ gig: gig.id, rating: 5 });
  sync();
  for (const node of [client, worker]) {
    const g = node.board.gigs.get(gig.id);
    assert.equal(g.state, 'completed');
    assert.equal(g.reviews.length, 1);
    assert.equal(g.ignored, 0);
  }
});
