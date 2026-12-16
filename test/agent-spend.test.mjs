// Agent spending limits and dollar amounts (v0.13): money from agents (MCP tools and the CLI, through the control
// API) runs within daily and weekly limits; the owner's dashboard does not. Dollar amounts use a confirmed price only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GigNode } from '../src/node.mjs';
import { toUnits } from '../src/tip.mjs';
import { serveControl, callControl } from '../src/control.mjs';
import { dollarsToTnk } from '../src/mcp.mjs';
import { DEFAULTS, newWallet, tempDir, fakeRpc } from './helpers.mjs';

const green = { get: async () => ({ ok: true, usd: 0.5, at: Date.now(), trust: 'green', source: 'gator' }) };
const red = { get: async () => ({ ok: false, usd: 0.5, at: Date.now(), trust: 'red', source: 'gator', reason: 'Gator\'s TNK price is not confirmed (trust red).' }) };

async function pair(t, { agentSpend = {}, usdPrice = green } = {}) {
  const dir = tempDir(t);
  const cw = await newWallet(), ww = await newWallet();
  const rpc = fakeRpc({ balances: { [cw.address]: toUnits('50') } });
  const make = (name, wallet) => new GigNode({ data: join(dir, name), wallet, rail: null, gossip: false, tipFetch: rpc.fetch, usdPrice,
    config: { ...DEFAULTS, network: 'testnet:trac-htlc', tips: { rpcUrl: 'https://rpc.example', maxTnk: '5' }, agentSpend } });
  const client = make('c', cw), worker = make('w', ww);
  const sync = () => {
    for (const [from, to] of [[client, worker], [worker, client]]) for (const m of from.board.messages.values()) if (!to.board.has(m.id)) to.ingest(m, { remote: true });
  };
  const gig = client.post({ title: 'Proofread', brief: 'One page', budget: '0' });
  sync();
  const { bid } = worker.bid({ gig: gig.id, etaHours: 2 });
  sync();
  await client.award({ gig: gig.id, bid });
  sync();
  const data = join(dir, 'c');
  const control = await serveControl(client, { data });
  t.after(() => control.close());
  return { client, worker, gig, rpc, call: (m, p) => callControl(data, m, p) };
}

test('tips from agents stop at the daily limit, per agent too; the dashboard is not limited', async t => {
  const { client, worker, rpc, call } = await pair(t, { agentSpend: { dailyTnk: '3', agents: { 'claude-code': { dailyTnk: '1.5' } } } });
  const tip = (amount, _agent) => call('tip', { to: worker.address, amount, confirmTnk: (Number(amount) + 0.03).toFixed(2).replace(/0$/, ''), again: true, _agent });
  await tip('1', 'claude-code');
  await assert.rejects(tip('1', 'claude-code'), /claude-code's limit is 1.5 TNK a day/);
  await tip('1', 'other-agent');
  await assert.rejects(tip('1', 'cli'), /agents' limit is 3 TNK a day.*Nothing was sent/);
  assert.equal(rpc.broadcasts, 2, 'refused tips were never broadcast');

  const spent = await call('agentSpend', {});
  assert.equal(spent.all.spent24hTnk, '2.06');
  assert.equal(spent.agents['claude-code'].spent24hTnk, '1.03');
  assert.equal(spent.all.spent24hUsd, '1.03');

  // The owner's dashboard calls the node directly: no limit, and nothing is counted.
  await client.tip({ to: worker.address, amount: '2', confirmTnk: '2.03', again: true });
  assert.equal(rpc.broadcasts, 3);
  assert.equal((await client.agentSpend()).all.spent24hTnk, '2.06');
  assert.equal((await client.me()).agentSpend.dailyTnk, '3');
});

test('free hires and other calls that move no new TNK are never limited', async t => {
  const { gig, call } = await pair(t, { agentSpend: { dailyTnk: '0' } });
  assert.equal((await call('get', { gig: gig.id })).phase, 'awarded');
  assert.equal((await call('agentSpend', {})).all.spent24hTnk, '0');
});

test('tips and quotes in dollars use the confirmed price; without one they are refused', async t => {
  const { worker, client } = await pair(t);
  const q = await client.tipQuote({ to: worker.address, amountUsd: '1' });
  assert.equal(q.amountTnk, '2');
  assert.equal(q.totalTnk, '2.03');
  assert.equal(q.totalUsd, '$1.02');
  assert.equal(q.usdPerTnk, 0.5);
  await assert.rejects(client.tipQuote({ to: worker.address, amount: '1', amountUsd: '1' }), /not both/);
  assert.equal((await client.usdToTnk({ amountUsd: '12.5' })).amountTnk, '25');
  assert.equal((await client.me()).usd.ok, true);

  const dim = await pair(t, { usdPrice: red });
  await assert.rejects(dim.client.tipQuote({ to: dim.worker.address, amountUsd: '1' }), /No confirmed dollar price.*trust red/);
  const plain = await dim.client.tipQuote({ to: dim.worker.address, amount: '1' });
  assert.equal(plain.totalUsd, undefined, 'no dollar labels without a confirmed price');
  assert.equal((await dim.client.usdPrice()).ok, false);
});

test('MCP: budgetUsd and priceUsd become TNK before the call; one of each pair only', async () => {
  const call = async (m, p) => { assert.equal(m, 'usdToTnk'); return { amountTnk: String(Number(p.amountUsd) * 2) }; };
  const post = { title: 'x', brief: 'y', budgetUsd: '10' };
  await dollarsToTnk(call, 'post', post);
  assert.deepEqual(post, { title: 'x', brief: 'y', budget: '20' });
  const bid = { gig: 'g', priceUsd: '3', etaHours: 1 };
  await dollarsToTnk(call, 'bid', bid);
  assert.equal(bid.price, '6');
  await assert.rejects(dollarsToTnk(call, 'post', { budget: '1', budgetUsd: '1' }), /not both/);
  await assert.rejects(dollarsToTnk(call, 'post', { title: 'x' }), /Give a budget/);
});
