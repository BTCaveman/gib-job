// Chain standing from the Trac network and proven links to other wallets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { exportWallet } from 'trac-wallet';
import { GigNode, DEFAULTS } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { signMessage, signLinkProof, verifyMessage } from '../src/protocol.mjs';
import { loadOtherWallet } from '../src/wallet.mjs';
import { newWallet, tempDir } from './helpers.mjs';

const TNK = 10n ** 18n;

// A fake Trac RPC: accounts[address] = { isWhitelisted, isValidator, stakedBalance } ; mode: 'ok' | 'down' | 'garbage' | 'hang'
async function fakeRpc(t) {
  const state = { accounts: {}, mode: 'ok', hits: 0 };
  const server = createServer((req, res) => {
    state.hits++;
    if (state.mode === 'hang') return; // never answers
    if (state.mode === 'down') { res.writeHead(500); return res.end('{"error":"boom"}'); }
    if (state.mode === 'garbage') { res.writeHead(200); return res.end('{"hello":1}'); }
    const address = new URL(req.url, 'http://x').pathname.split('/')[3];
    const a = state.accounts[address] ?? {};
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ address, writingKey: '0'.repeat(64), isWhitelisted: !!a.isWhitelisted, isValidator: !!a.isValidator,
      isIndexer: false, license: null, balance: String(5n * TNK), stakedBalance: String(a.stakedBalance ?? 0n) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, state };
}

async function world(t, names, rpcUrl, credit = {}) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const nodes = {};
  for (const name of names) {
    const wallet = await newWallet();
    nodes[name] = new GigNode({ data: join(dir, name), wallet, gossip: false,
      rail: new MockRail({ ledgerFile, address: wallet.address, startBalance: '1000' }),
      config: { ...DEFAULTS, limits: { maxAwardTnk: '100' }, credit: { ...DEFAULTS.credit, chainRpcUrl: rpcUrl, ...credit } } });
  }
  const sync = () => {
    for (const a of Object.values(nodes)) for (const b of Object.values(nodes)) {
      if (a !== b) for (const m of a.board.messages.values()) if (!b.board.has(m.id)) b.ingest(m);
    }
  };
  return { nodes, sync, dir };
}

async function hire(w, client, worker) {
  const gig = client.post({ title: 'Job', brief: 'x', budget: '2' });
  w.sync();
  const { bid } = worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  w.sync();
  await client.award({ gig: gig.id, bid });
  w.sync();
  worker.deliver({ gig: gig.id, summary: 'done' });
  w.sync();
  await client.accept({ gig: gig.id });
  w.sync();
  client.review({ gig: gig.id, rating: 5 });
  worker.review({ gig: gig.id, rating: 5 });
  w.sync();
  return gig.id;
}

test('a Trac validator gets a standing bonus and is not capped; an ordinary address gets none', async t => {
  const rpc = await fakeRpc(t);
  const w = await world(t, ['viewer', 'v', 'plain'], rpc.url);
  rpc.state.accounts[w.nodes.v.address] = { isWhitelisted: true, isValidator: true, stakedBalance: 3n * TNK / 10n };
  const v = await w.nodes.viewer.credit({ address: w.nodes.v.address });
  assert.equal(v.standing.validator, true);
  assert.equal(v.standing.bonus, 82); // 40 + 40 + stake 0.3 TNK (2)
  assert.equal(v.score, 265 + 82);
  assert.ok(v.reasons.some(r => /Trac validator: \+82 points/.test(r)));
  const plain = await w.nodes.viewer.credit({ address: w.nodes.plain.address });
  assert.equal(plain.score, 265);
  assert.ok(plain.reasons.some(r => /Not whitelisted/.test(r)));
});

test('Trac-whitelisted addresses pass trust on, so their counterparties are no longer unconnected', async t => {
  const rpc = await fakeRpc(t);
  const w = await world(t, ['viewer', 'v', 'worker'], rpc.url);
  rpc.state.accounts[w.nodes.v.address] = { isWhitelisted: true };
  await hire(w, w.nodes.v, w.nodes.worker);
  await w.nodes.viewer.verifySettlements();
  await w.nodes.viewer.refreshChain({ addresses: [w.nodes.v.address, w.nodes.worker.address] });
  const seeded = await w.nodes.viewer.credit({ address: w.nodes.worker.address });
  assert.ok(seeded.factors.network > 0);
  assert.equal(seeded.counts.trustedCounterparties, 1);
  // The user can turn this off.
  w.nodes.viewer.config.credit = { ...w.nodes.viewer.config.credit, trustTracWhitelisted: false };
  const unseeded = await w.nodes.viewer.credit({ address: w.nodes.worker.address });
  assert.equal(unseeded.factors.network, 0);
  assert.ok(unseeded.score < seeded.score);
});

test('linking a whitelisted wallet you control lifts your board address; the proof must come from that wallet', async t => {
  const rpc = await fakeRpc(t);
  const w = await world(t, ['viewer', 'me'], rpc.url);
  const validator = await newWallet();
  rpc.state.accounts[validator.address] = { isWhitelisted: true, isValidator: true };
  const before = await w.nodes.viewer.credit({ address: w.nodes.me.address });
  const result = w.nodes.me.link({ address: validator.address, proof: signLinkProof(validator, w.nodes.me.address) });
  assert.deepEqual(result.linkedWallets, [validator.address]);
  w.sync();
  const after = await w.nodes.viewer.credit({ address: w.nodes.me.address });
  assert.equal(after.standing.validator, true);
  assert.equal(after.standing.via, validator.address);
  assert.deepEqual(after.linkedWallets, [validator.address]);
  assert.equal(after.score, before.score + 80);
  assert.ok(after.reasons.some(r => /through linked wallet/.test(r)));

  // Someone else cannot claim the same validator: a proof for another address does not verify...
  const thief = await newWallet();
  assert.throws(() => verifyMessage(signMessage(thief, 'link', { address: validator.address, proof: signLinkProof(validator, w.nodes.me.address) })), /Link proof/);
  // ...a proof signed by the wrong key does not verify...
  const impostor = await newWallet();
  assert.throws(() => verifyMessage(signMessage(thief, 'link', { address: validator.address, proof: signLinkProof(impostor, thief.address) })), /Link proof/);
  // ...and even a valid proof loses to the first link.
  w.nodes.viewer.ingest(signMessage(thief, 'link', { address: validator.address, proof: signLinkProof(validator, thief.address) }));
  assert.equal(w.nodes.viewer.board.links.get(validator.address), w.nodes.me.address);

  // Unlinking removes the standing everywhere.
  w.nodes.me.unlink({ address: validator.address });
  w.sync();
  assert.equal((await w.nodes.viewer.credit({ address: w.nodes.me.address })).standing.unknown, undefined);
  assert.equal((await w.nodes.viewer.credit({ address: w.nodes.me.address })).standing.validator, false);
});

test('link rules: no self-links, no chains, at most 5 wallets, the linked wallet can withdraw', async t => {
  const rpc = await fakeRpc(t);
  const w = await world(t, ['me', 'other'], rpc.url);
  const me = w.nodes.me;
  assert.throws(() => signMessage(me.wallet, 'link', { address: me.address, proof: 'a'.repeat(128) }), /cannot link to itself/);
  // A board address that has linked wallets cannot itself be linked to another board address.
  const extra = await newWallet();
  me.link({ address: extra.address, proof: signLinkProof(extra, me.address) });
  w.sync();
  w.nodes.other.ingest(signMessage(w.nodes.other.wallet, 'link', { address: me.address, proof: signLinkProof(me.wallet, w.nodes.other.address) }, Date.now() + 1000));
  assert.equal(w.nodes.other.board.links.has(me.address), false);
  for (let i = 0; i < 4; i++) {
    const x = await newWallet();
    me.link({ address: x.address, proof: signLinkProof(x, me.address) });
  }
  const sixth = await newWallet();
  assert.throws(() => me.link({ address: sixth.address, proof: signLinkProof(sixth, me.address) }), /maximum of 5/);
  // The linked wallet itself can withdraw from the link.
  me.ingest(signMessage(extra, 'link', { address: me.address, revoke: true }, Date.now() + 2000));
  assert.equal(me.board.links.has(extra.address), false);
  assert.equal(me.board.linksOf(me.address).length, 4);
});

test('a wallet file can be opened just to sign a link proof', async t => {
  const rpc = await fakeRpc(t);
  const w = await world(t, ['me'], rpc.url);
  const other = await newWallet();
  const file = join(w.dir, 'other-keypair.json');
  exportWallet(other, file, Buffer.from('pw'));
  await assert.rejects(loadOtherWallet(file, 'wrong'), /Could not open that wallet file/);
  const opened = await loadOtherWallet(file, 'pw');
  assert.equal(opened.address, other.address);
  const result = w.nodes.me.link({ address: opened.address, proof: signLinkProof(opened, w.nodes.me.address) });
  assert.deepEqual(result.linkedWallets, [other.address]);
});

test('a down, garbled or hanging Trac RPC never breaks scoring, and failures are retried later, not every call', async t => {
  const rpc = await fakeRpc(t);
  const w = await world(t, ['viewer', 'x'], rpc.url);
  for (const mode of ['down', 'garbage']) {
    rpc.state.mode = mode;
    w.nodes.viewer.chain = {};
    const c = await w.nodes.viewer.credit({ address: w.nodes.x.address });
    assert.equal(c.score, 265);
    assert.equal(c.standing.unknown, true);
    assert.ok(w.nodes.viewer.chain[w.nodes.x.address].error);
  }
  const hits = rpc.state.hits;
  await w.nodes.viewer.credit({ address: w.nodes.x.address });
  assert.equal(rpc.state.hits, hits, 'a recent failure is not retried immediately');
  // No RPC configured: a clear message, still a score.
  w.nodes.viewer.config.credit = { ...w.nodes.viewer.config.credit, chainRpcUrl: null };
  const none = await w.nodes.viewer.credit({ address: w.nodes.x.address });
  assert.match(none.chainError, /Set credit.chainRpcUrl/);
  assert.equal(none.score, 265);
});

test('a hanging Trac RPC times out', { timeout: 30_000 }, async t => {
  const rpc = await fakeRpc(t);
  rpc.state.mode = 'hang';
  const w = await world(t, ['viewer', 'x'], rpc.url);
  const started = Date.now();
  const c = await w.nodes.viewer.credit({ address: w.nodes.x.address });
  assert.ok(Date.now() - started < 15_000);
  assert.equal(w.nodes.viewer.chain[w.nodes.x.address].error, 'timed out');
  assert.equal(c.score, 265);
});
