// Gig Board using the separate Agent Credit app, with fallback to the built-in score.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

// A stand-in for Agent Credit's local API, signing its answers like the real one (service.json + proof header).
// mode: 'ok' | 'down' | 'impostor' (answers like Agent Credit but cannot sign) | 'wrong-key'
async function fakeAgentCredit(t, scoreOf) {
  const state = { mode: 'ok', hits: 0, viewers: new Set() };
  const proofKey = randomBytes(32).toString('hex');
  const server = createServer((req, res) => {
    state.hits++;
    const url = new URL(req.url, 'http://x');
    state.viewers.add(url.searchParams.get('viewer'));
    const key = state.mode === 'wrong-key' ? randomBytes(32).toString('hex') : proofKey;
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json',
        ...(state.mode !== 'impostor' && { 'x-agent-credit-proof': createHmac('sha256', Buffer.from(key, 'hex')).update(req.url).digest('hex') }) });
      res.end(JSON.stringify(body));
    };
    if (state.mode === 'down') return json(500, { error: 'boom' });
    if (state.mode === 'impostor') {
      if (url.pathname === '/v1/scores') {
        const scores = {};
        for (const a of url.searchParams.get('addresses').split(',')) scores[a] = { score: 1000, tier: 'excellent', capped: false };
        return json(200, { scores, source: 'agent-credit' });
      }
      return json(200, { address: url.pathname.split('/')[3], score: 1000, tier: 'excellent', capped: false, source: 'agent-credit' });
    }
    if (url.pathname === '/v1/scores') {
      const scores = {};
      for (const a of url.searchParams.get('addresses').split(',')) scores[a] = { score: scoreOf(a), tier: 'excellent', capped: false };
      return json(200, { scores, source: 'agent-credit' });
    }
    const address = url.pathname.split('/')[3];
    json(200, { address, score: scoreOf(address), tier: 'excellent', capped: false, reasons: ['from Agent Credit'], source: 'agent-credit' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const serviceData = tempDir(t);
  mkdirSync(serviceData, { recursive: true });
  writeFileSync(join(serviceData, 'service.json'), JSON.stringify({ pid: process.pid, port: server.address().port, proofKey }));
  return { url: `http://127.0.0.1:${server.address().port}`, state, serviceData };
}

async function pair(t, credit) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const make = async name => {
    const wallet = await newWallet();
    return new GigNode({ data: join(dir, name), wallet, gossip: false, rail: new MockRail({ ledgerFile, address: wallet.address }),
      config: { ...DEFAULTS, credit: { ...DEFAULTS.credit, ...credit } } });
  };
  const client = await make('client');
  const worker = await make('worker');
  const sync = () => {
    for (const [a, b] of [[client, worker], [worker, client]]) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
  };
  return { client, worker, sync };
}

test('with Agent Credit running, scores come from it (seen from you), and gates use them', async t => {
  const ac = await fakeAgentCredit(t, () => 910);
  const { client, worker, sync } = await pair(t, { provider: 'auto', serviceUrl: ac.url, serviceData: ac.serviceData, minWorkerScore: 800 });
  const c = await client.credit({ address: worker.address });
  assert.equal(c.source, 'agent-credit');
  assert.equal(c.score, 910);
  assert.deepEqual([...ac.state.viewers], [client.address], 'Gig Board asks from its own point of view');
  const gig = client.post({ title: 'x', brief: 'y', budget: '2' });
  sync();
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  sync();
  // Built in, this new worker would score 265 and be refused by minWorkerScore 800.
  const quote = await client.awardQuote({ gig: gig.id, bid });
  assert.deepEqual(quote.workerCredit, { score: 910, tier: 'excellent', capped: false, source: 'agent-credit' });
  await client.refreshServiceScores();
  assert.equal(client.get({ gig: gig.id }).bids[0].credit.source, 'agent-credit');
  assert.equal((await client.me()).creditService.ok, true);
});

test('when Agent Credit is down or answers wrongly, Gig Board falls back to its built-in score', async t => {
  const ac = await fakeAgentCredit(t, () => 910);
  const { client, worker } = await pair(t, { provider: 'auto', serviceUrl: ac.url, serviceData: ac.serviceData });
  for (const mode of ['down', 'impostor', 'wrong-key']) {
    ac.state.mode = mode;
    const c = await client.credit({ address: worker.address });
    assert.equal(c.source, 'built-in');
    assert.equal(c.score, 265);
    assert.match(c.fallback, /Agent Credit unavailable/);
  }
  assert.equal((await client.me()).creditService.ok, false);
  // Nothing listening at all.
  client.config.credit = { ...client.config.credit, serviceUrl: 'http://127.0.0.1:1' };
  const c = await client.credit({ address: worker.address });
  assert.equal(c.source, 'built-in');
  assert.ok(c.fallback);
});

test('stale scores from Agent Credit are not used for gates', async t => {
  const ac = await fakeAgentCredit(t, () => 910);
  const { client, worker } = await pair(t, { provider: 'auto', serviceUrl: ac.url, serviceData: ac.serviceData });
  await client.refreshServiceScores({ addresses: [worker.address] });
  const gig = client.post({ title: 'x', brief: 'y', budget: '2' });
  await client.refreshServiceScores({ addresses: [client.address] });
  assert.equal(client.get({ gig: gig.id }).clientCredit.source, 'agent-credit');
  // Once Agent Credit's answer is older than 10 minutes, the built-in score is used instead.
  client.remoteScores.get(client.address).at -= 11 * 60_000;
  ac.state.mode = 'down';
  assert.equal(client.get({ gig: gig.id }).clientCredit.source, 'built-in');
});

test('provider "builtin" never contacts Agent Credit, and only a local serviceUrl is accepted', async t => {
  const ac = await fakeAgentCredit(t, () => 910);
  const { client, worker } = await pair(t, { provider: 'builtin', serviceUrl: ac.url, serviceData: ac.serviceData });
  assert.equal((await client.credit({ address: worker.address })).source, 'built-in');
  await client.refreshServiceScores({ addresses: [worker.address] });
  assert.equal(ac.state.hits, 0);
  client.config.credit = { ...client.config.credit, provider: 'auto', serviceUrl: 'http://example.com:47320' };
  const c = await client.credit({ address: worker.address });
  assert.equal(c.source, 'built-in');
  assert.equal(c.fallback, undefined, 'a non-local URL is ignored, not attempted');
  assert.equal(ac.state.hits, 0);
});

test('your own score comes from Agent Credit too, even before you are on the board', async t => {
  const ac = await fakeAgentCredit(t, () => 777);
  const { client } = await pair(t, { provider: 'auto', serviceUrl: ac.url, serviceData: ac.serviceData });
  assert.equal(client.board.gigs.size, 0, 'nothing posted yet');
  await client.refreshServiceScores();
  const me = await client.me();
  assert.equal(me.credit.source, 'agent-credit');
  assert.equal(me.credit.score, 777);
});
