// The owner dashboard follows the same money rule as the MCP tools: the exact amount must be typed back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { dashboardApi } from '../src/dashboard-api.mjs';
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

test('dashboard money calls need the exact amount; reads and writes pass through', async t => {
  const { client, worker, sync } = await pair(t);
  const c = dashboardApi(client), w = dashboardApi(worker);
  const gig = await c.post({ title: 'x', brief: 'y', budget: '2' });
  sync();
  const { bid } = await w.bid({ gig: gig.id, price: '1.5', etaHours: 2 });
  sync();
  await assert.rejects(c.award({ gig: gig.id, bid }), /moves TNK/);
  await assert.rejects(c.award({ gig: gig.id, bid, confirmTnk: '2' }), /does not match the 1.50375 TNK/);
  assert.equal(client.board.gigs.get(gig.id).state, 'open', 'nothing locked after refusals');
  await c.award({ gig: gig.id, bid, confirmTnk: '1.50375' });
  sync();
  assert.equal(client.board.gigs.get(gig.id).state, 'awarded');
  await w.deliver({ gig: gig.id, summary: 'done' });
  sync();
  await assert.rejects(c.accept({ gig: gig.id, confirmTnk: '1.4' }), /does not match/);
  await c.accept({ gig: gig.id, confirmTnk: '1.5' });
  assert.equal(client.board.gigs.get(gig.id).state, 'completed');
  const o = await c.overview();
  assert.equal(o.mine.length, 1);
  assert.equal(o.me.address, client.address);
  assert.ok(Array.isArray(c.settings().links));
  assert.equal(c.shutdown, undefined, 'no control-only calls');
  assert.equal(c.link, undefined, 'linking stays in the terminal');
});
