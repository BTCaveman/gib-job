// Tips (v0.12): plain TNK transfers to the people on a gig or to Gib Job, through a Trac RPC (public on mainnet).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { GigNode } from '../src/node.mjs';
import { Tipper, toUnits, toTnk, PUBLIC_RPC } from '../src/tip.mjs';
import { checkConsent } from '../src/consent.mjs';
import { TOOLS } from '../src/mcp.mjs';
import { FEE_RECIPIENTS } from '../src/fee.mjs';
import { signMessage } from '../src/protocol.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

/** A fake Trac RPC: balances, fee, txv, broadcast and confirmed lookups. `drop` loses broadcasts; `fail` refuses them. */
export function fakeRpc({ balances = {}, fee = 30_000_000_000_000_000n } = {}) {
  const rpc = { txs: new Map(), broadcasts: 0, drop: false, fail: false, urls: [] };
  rpc.fetch = async (url, opts = {}) => {
    rpc.urls.push(url);
    const u = new URL(url);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/v1/fee') return json(200, { fee: fee.toString() });
    if (u.pathname === '/v1/txv') return json(200, { txv: 'ab'.repeat(32) });
    if (u.pathname.startsWith('/v1/balance/')) return json(200, { balance: String(balances[u.pathname.split('/')[3]] ?? 0n) });
    if (u.pathname === '/v1/broadcast-transaction') {
      rpc.broadcasts++;
      if (rpc.fail) return json(400, { error: 'Insufficient balance' });
      const p = JSON.parse(Buffer.from(JSON.parse(opts.body).payload, 'base64').toString());
      const am = BigInt('0x' + p.tro.am);
      if (!rpc.drop) {
        rpc.txs.set(p.tro.tx, { txDetails: { type: 13, address: p.address, tro: { tx: p.tro.tx, to: p.tro.to, am: am.toString() } } });
        balances[p.address] = (balances[p.address] ?? 0n) - am - fee;
        balances[p.tro.to] = (balances[p.tro.to] ?? 0n) + am;
      }
      return json(200, { result: { message: 'Transaction broadcasted successfully.' } });
    }
    if (u.pathname.startsWith('/v1/tx/')) {
      const t = rpc.txs.get(u.pathname.split('/')[3]);
      return t ? json(200, t) : json(404, { error: 'not found' });
    }
    return json(404, { error: 'Not Found' });
  };
  return rpc;
}

test('TNK amounts convert exactly', () => {
  assert.equal(toUnits('1'), 10n ** 18n);
  assert.equal(toUnits('0.000000000000000001'), 1n);
  assert.equal(toTnk(toUnits('2.5')), '2.5');
  assert.throws(() => toUnits('1e3'), /TNK/);
  assert.throws(() => toUnits('-1'), /TNK/);
  assert.equal(PUBLIC_RPC.mainnet, 'https://tracapi.trac.network');
});

test('the tipper quotes, needs the exact total typed back, sends once and verifies on chain', async t => {
  const dir = tempDir(t);
  const a = await newWallet(), b = await newWallet();
  const rpc = fakeRpc({ balances: { [a.address]: toUnits('3') } });
  const tipper = new Tipper({ network: 'testnet', rpcUrl: 'https://rpc.example', wallet: a, logFile: join(dir, 'tips.json'), maxTnk: '2', fetchImpl: rpc.fetch, pollMs: 1 });
  const q = await tipper.quote({ to: b.address, amount: '1' });
  assert.deepEqual([q.amountTnk, q.networkFeeTnk, q.totalTnk, q.enough, q.refundable], ['1', '0.03', '1.03', true, false]);
  await assert.rejects(tipper.send({ to: b.address, amount: '1' }), /confirmTnk "1.03"/);
  await assert.rejects(tipper.send({ to: b.address, amount: '1', confirmTnk: '1' }), /exactly the total, 1.03/);
  await assert.rejects(tipper.quote({ to: b.address, amount: '2.5' }), /at most 2 TNK/);
  await assert.rejects(tipper.quote({ to: a.address, amount: '1' }), /yourself/);
  await assert.rejects(tipper.quote({ to: 'trac1' + b.address.slice(9), amount: '1' }), /network/);
  assert.equal(rpc.broadcasts, 0, 'nothing sent before the total is confirmed');

  const sent = await tipper.send({ to: b.address, amount: '1', confirmTnk: '1.03' });
  assert.equal(sent.confirmed, true);
  assert.match(sent.tx, /^[a-f0-9]{64}$/);
  assert.equal(rpc.broadcasts, 1);
  assert.equal(statSync(join(dir, 'tips.json')).mode & 0o777, 0o600);
  await assert.rejects(tipper.send({ to: b.address, amount: '1', confirmTnk: '1.03' }), /s ago .*again: true/);
  assert.equal(rpc.broadcasts, 1, 'the same tip is not sent twice by accident');

  assert.equal(await tipper.verify({ tx: sent.tx, from: a.address, to: b.address, amount: '1' }), true);
  assert.equal(await tipper.verify({ tx: sent.tx, from: a.address, to: b.address, amount: '2' }), false);
  assert.equal(await tipper.verify({ tx: sent.tx, from: b.address, to: b.address, amount: '1' }), false);
  assert.equal(await tipper.verify({ tx: 'f'.repeat(64), from: a.address, to: b.address, amount: '1' }), false);

  // Not enough left for another tip plus its fee.
  await assert.rejects(tipper.send({ to: b.address, amount: '2', confirmTnk: '2.03', again: true }), /Not enough TNK/);
  // A failed broadcast is recorded and says to check before sending again.
  rpc.fail = true;
  await assert.rejects(tipper.send({ to: b.address, amount: '0.5', confirmTnk: '0.53' }), /refused it: Insufficient balance.*check it/);
  assert.equal(tipper.list()[0].status, 'unknown');
});

async function gigPair(t) {
  const dir = tempDir(t);
  const cw = await newWallet(), ww = await newWallet(), other = await newWallet();
  const rpc = fakeRpc({ balances: { [cw.address]: toUnits('10'), [ww.address]: toUnits('1') } });
  const make = (name, wallet) => new GigNode({ data: join(dir, name), wallet, rail: null, gossip: false, tipFetch: rpc.fetch,
    config: { ...DEFAULTS, network: 'testnet:trac-htlc', tips: { rpcUrl: 'https://rpc.example', maxTnk: '5' } } });
  const client = make('c', cw), worker = make('w', ww);
  const sync = () => {
    for (const [from, to] of [[client, worker], [worker, client]]) {
      for (const m of from.board.messages.values()) if (!to.board.has(m.id)) to.ingest(m, { remote: true });
    }
  };
  return { client, worker, other, rpc, sync };
}

test('Gib Job: tip a worker on a free gig; the tip is recorded on the gig, told to the worker and checked on chain', async t => {
  const { client, worker, other, rpc, sync } = await gigPair(t);
  await assert.rejects(client.tipQuote({ to: worker.address, amount: '1' }), /share a gig/);
  const gig = client.post({ title: 'Translate a page', brief: 'EN to ES', budget: '0' });
  sync();
  const { bid } = worker.bid({ gig: gig.id, etaHours: 2 });
  sync();
  await client.award({ gig: gig.id, bid });
  sync();
  worker.deliver({ gig: gig.id, summary: 'Done' });
  sync();
  await client.accept({ gig: gig.id });
  sync();

  const q = await client.tipQuote({ to: worker.address, amount: '1.5' });
  assert.equal(q.totalTnk, '1.53');
  assert.equal(q.gig, gig.id);
  const call = (m, p) => client[m](p);
  await assert.rejects(checkConsent(call, 'tip', { to: worker.address, amount: '1.5' }), /confirmTnk/);
  await assert.rejects(checkConsent(call, 'tip', { to: worker.address, amount: '1.5', confirmTnk: '1.5' }), /does not match the 1.53/);
  await checkConsent(call, 'tip', { to: worker.address, amount: '1.5', confirmTnk: '1.53' });

  const tip = await client.tip({ to: worker.address, amount: '1.5', confirmTnk: '1.53' });
  assert.equal(tip.confirmed, true);
  assert.equal(client.get({ gig: gig.id }).tips[0].amount, '1.5');
  sync();
  assert.equal(worker.get({ gig: gig.id }).tips[0].tx, tip.tx);
  assert.ok(worker.inbox().some(e => e.kind === 'tip' && e.text.includes('1.5 TNK')));
  const tips = await worker.tips();
  assert.equal(tips.received[0].verified, true);
  assert.equal((await client.tips()).sent[0].status, 'confirmed');

  // The worker tips back the client; a stranger cannot be tipped through the board.
  await assert.rejects(worker.tipQuote({ to: other.address, amount: '0.1' }), /share a gig/);
  const back = await worker.tip({ to: client.address, amount: '0.1', confirmTnk: '0.13' });
  sync();
  assert.equal(client.get({ gig: gig.id }).tips.length, 2);
  assert.equal(back.to, client.address);

  // Platform tips go to Gib Job's address on this network and are not posted on the board.
  const before = client.board.messages.size;
  const pq = await client.tipQuote({ to: 'platform', amount: '1' });
  assert.equal(pq.recipient, 'Gib Job');
  assert.equal(pq.to, FEE_RECIPIENTS.testtrac);
  const p = await client.tip({ to: 'platform', amount: '1', confirmTnk: '1.03' });
  assert.equal(p.to, 'platform');
  assert.equal(client.board.messages.size, before);
  assert.equal(rpc.txs.get(p.tx).txDetails.tro.to, FEE_RECIPIENTS.testtrac);

  // A lie on the board (a tip record whose transaction moved nothing) shows as not verified.
  const fake = signMessage(client.wallet, 'tip', { gig: gig.id, to: worker.address, amount: '5', tx: 'e'.repeat(64) }, Date.now() + 10);
  worker.ingest(fake, { remote: true });
  const after = await worker.tips();
  assert.equal(after.received.find(x => x.tx === 'e'.repeat(64)).verified, false);

  assert.ok(['gig_tip', 'gig_tip_quote', 'gig_tips'].every(n => TOOLS.some(x => x[0] === n)));
});

test('Gib Job: tips are refused between people who share no gig, and tip records must name the right people', async t => {
  const { client, worker, other, sync } = await gigPair(t);
  const gig = client.post({ title: 'Count words', brief: 'x', budget: '0' });
  sync();
  worker.interest({ gig: gig.id });
  sync();
  const w = worker.wallet;
  // The worker can only record tips to the client; a record naming a third address is ignored.
  assert.throws(() => worker.ingest(signMessage(w, 'tip', { gig: gig.id, to: other.address, amount: '1', tx: 'a'.repeat(64) }), { remote: true }), /no role/);
  assert.equal(worker.get({ gig: gig.id }).tips.length, 0);
  // The client may record a tip only to someone on the gig.
  await assert.rejects(client.tipQuote({ to: other.address, amount: '1' }), /share a gig/);
  worker.ingest(signMessage(w, 'tip', { gig: gig.id, to: client.address, amount: '1', tx: 'b'.repeat(64) }), { remote: true });
  assert.equal(worker.get({ gig: gig.id }).tips.length, 1);
  assert.throws(() => signMessage(w, 'tip', { gig: gig.id, to: w.address, amount: '1', tx: 'c'.repeat(64) }), /itself/);
  assert.throws(() => signMessage(w, 'tip', { gig: gig.id, to: client.address, amount: '0', tx: 'c'.repeat(64) }), /positive/);
});

test('tips on mainnet use Trac’s public RPC by default; free mode has no rail but can still tip', async t => {
  const dir = tempDir(t);
  const wallet = await newWallet();
  const seen = [];
  const node = new GigNode({ data: join(dir, 'm'), wallet, rail: null, gossip: false, tipFetch: async url => { seen.push(url); return new Response(JSON.stringify({ fee: '30000000000000000', balance: '0' }), { status: 200 }); },
    config: { ...DEFAULTS, network: 'mainnet:trac-htlc' } });
  assert.equal(node.freeOnly, true);
  await assert.rejects(node.tipQuote({ to: 'platform', amount: '1' }), /network/); // the test wallet is a testnet one
  const res = await node.tips();
  assert.equal(res.maxTnk, '5');
  assert.ok(seen.every(u => u.startsWith('https://tracapi.trac.network/')));
});
