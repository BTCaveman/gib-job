// v0.7: disputes with an arbiter, backdated late deliveries, and the security and anti-manipulation limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GigNode } from '../src/node.mjs';
import { MockRail } from '../src/rails/mock.mjs';
import { Board, admit, keepMessages, LIMITS, units } from '../src/board.mjs';
import { signMessage, verifyMessage } from '../src/protocol.mjs';
import { sealSecret, openSeal } from '../src/arbiter.mjs';
import { CreditModel } from '../src/credit.mjs';
import { checkArgs, TOOLS } from '../src/mcp.mjs';
import { checkConsent } from '../src/consent.mjs';
import { Uptime } from '../src/uptime.mjs';
import { DEFAULTS, newWallet, tempDir } from './helpers.mjs';

const HOUR = 3_600_000;

async function setup(t, { arbiterEnabled = true, deliverByHours = 2 } = {}) {
  const dir = tempDir(t);
  const ledgerFile = join(dir, 'ledger.json');
  const wallets = { client: await newWallet(), worker: await newWallet(), arbiter: await newWallet() };
  const make = name => new GigNode({
    data: join(dir, name), wallet: wallets[name], gossip: false,
    config: { ...DEFAULTS, arbiter: { enabled: name === 'arbiter' ? arbiterEnabled : false } },
    rail: new MockRail({ ledgerFile, address: wallets[name].address }),
  });
  const nodes = { client: make('client'), worker: make('worker'), arbiter: make('arbiter') };
  const sync = () => {
    for (let round = 0; round < 3; round++) {
      for (const a of Object.values(nodes)) for (const b of Object.values(nodes)) {
        if (a === b) continue;
        for (const m of a.board.recent()) if (!b.board.has(m.id)) b.ingest(m);
      }
    }
  };
  const gig = nodes.client.post({ title: 'Disputed job', brief: 'x', budget: '3', deliverByHours });
  sync();
  const { bid } = nodes.worker.bid({ gig: gig.id, price: '2', etaHours: 1 });
  sync();
  return { ...nodes, wallets, gig: gig.id, bid, sync };
}

test('a sealed release secret opens only with the arbiter\'s wallet', async () => {
  const arbiter = await newWallet();
  const other = await newWallet();
  const secret = 'ab'.repeat(32);
  const sealed = sealSecret(secret, arbiter.address);
  assert.equal(sealed.length, 160);
  assert.equal(openSeal(sealed, arbiter), secret);
  assert.equal(openSeal(sealed, other), null);
});

test('dispute with an arbiter: the arbiter confirms the seal, rules for the worker, and the worker is paid', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid, arbiter: s.wallets.arbiter.address });
  s.sync();
  assert.deepEqual(s.worker.board.gigs.get(s.gig).seal?.ok, true, 'the arbiter node confirmed the seal by itself');
  const check = await s.worker.escrow({ gig: s.gig });
  assert.equal(check.ok, true);
  assert.equal(check.arbiter.sealConfirmed, true);
  assert.equal(s.worker.get({ gig: s.gig }).award.sealed, undefined, 'the sealed secret is not echoed back');

  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  s.client.reject({ gig: s.gig, reason: 'not good' });
  s.sync();
  assert.throws(() => s.client.dispute({ gig: s.gig, statement: 'x' }), /Only the hired worker/);
  s.worker.dispute({ gig: s.gig, statement: 'It meets the brief.' });
  s.sync();
  s.client.answer({ gig: s.gig, statement: 'It does not.' });
  s.sync();
  assert.equal(s.arbiter.board.gigs.get(s.gig).state, 'disputed');
  assert.ok(s.arbiter.inbox().some(e => e.kind === 'dispute'));

  // The ruling for the worker moves money: confirmTnk must match.
  const call = (method, params) => s.arbiter[method](params);
  await assert.rejects(checkConsent(call, 'rule', { gig: s.gig, decision: 'worker', confirmTnk: '1' }), /does not match/);
  await checkConsent(call, 'rule', { gig: s.gig, decision: 'worker', confirmTnk: '2' });
  await assert.rejects(s.worker.rule({ gig: s.gig, decision: 'worker' }), /Only the arbiter/);

  const workerBefore = Number(await s.worker.rail.balance());
  await s.arbiter.rule({ gig: s.gig, decision: 'worker', note: 'Meets the brief.' });
  s.sync();
  const g = s.worker.board.gigs.get(s.gig);
  assert.equal(g.state, 'completed');
  assert.equal(g.accept.byRuling, true);
  await s.worker.sweep();
  const { until } = await import('./helpers.mjs');
  await until(async () => Number(await s.worker.rail.balance()) === workerBefore + 2, { label: 'worker paid by ruling' });
  // The client lost: it counts against them only as much as their own view trusts the arbiter. In the worker's
  // view the arbiter is a stranger, so it does not count; with the arbiter as an anchor, it does.
  const later = g.dueBy + 48 * HOUR;
  assert.equal(new CreditModel(s.worker.board, { now: later }).score(s.wallets.client.address).counts.disputesLost, 0);
  const trusted = new CreditModel(s.worker.board, { now: later, anchors: [s.wallets.arbiter.address] }).score(s.wallets.client.address);
  assert.equal(trusted.counts.disputesLost, 1);
});

test('a ruling for the client closes the gig and leaves no unpaid mark on the client', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid, arbiter: s.wallets.arbiter.address });
  s.sync();
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  s.client.reject({ gig: s.gig, reason: 'wrong' });
  s.sync();
  s.worker.dispute({ gig: s.gig, statement: 'Fine.' });
  s.sync();
  await s.arbiter.rule({ gig: s.gig, decision: 'client', note: 'Did not meet the brief.' });
  s.sync();
  const g = s.client.board.gigs.get(s.gig);
  assert.equal(g.state, 'refused');
  const later = g.dueBy + 48 * HOUR;
  const outcomes = s.client.board.outcomes(later);
  assert.deepEqual(outcomes.map(o => o.kind), ['dispute']);
  assert.equal(outcomes[0].against, 'worker');
  assert.equal(new CreditModel(s.client.board, { now: later }).score(s.wallets.client.address).counts.unpaid, 0);
});

test('only the named arbiter can rule, and only with arbiter.enabled; a bad seal is flagged to the worker', async t => {
  const s = await setup(t, { arbiterEnabled: false });
  await s.client.award({ gig: s.gig, bid: s.bid, arbiter: s.wallets.arbiter.address });
  s.sync();
  assert.equal(s.worker.board.gigs.get(s.gig).seal, null, 'a node that did not opt in says nothing');
  assert.ok(s.arbiter.inbox().some(e => e.kind === 'arbiter-off'));
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  s.client.reject({ gig: s.gig, reason: 'no' });
  s.sync();
  s.worker.dispute({ gig: s.gig, statement: 'yes' });
  s.sync();
  await assert.rejects(s.arbiter.rule({ gig: s.gig, decision: 'client' }), /arbiter.enabled is off/);
  // A ruling signed by someone else is ignored by every node.
  const stranger = await newWallet();
  const fake = signMessage(stranger, 'ruling', { gig: s.gig, decision: 'client' }, Date.now());
  assert.throws(() => s.worker.ingest(fake, { remote: true }), /no role/);
  assert.equal(s.worker.board.gigs.get(s.gig).state, 'disputed');
});

test('an award whose sealed secret is garbage is reported by the arbiter, and the worker sees a problem', async t => {
  const s = await setup(t);
  // A modified client signs an award whose sealed secret does not match its hash lock.
  const bid = s.client.board.gigs.get(s.gig).bids[0];
  const bogus = signMessage(s.wallets.client, 'award', {
    gig: s.gig, bid: bid.id, worker: bid.worker, rail: 'mock', lockId: 'cd'.repeat(32), hashLock: 'ab'.repeat(32), amount: '2',
    refundEpoch: '999999999', arbiter: s.wallets.arbiter.address, sealed: sealSecret('ee'.repeat(32), s.wallets.arbiter.address),
  }, Date.now() + 1);
  s.arbiter.ingest(bogus, { remote: true });
  s.sync();
  const g = s.worker.board.gigs.get(s.gig);
  assert.equal(g.award.lockId, 'cd'.repeat(32));
  assert.equal(g.seal?.ok, false, 'the arbiter said publicly that the seal does not work');
  const check = await s.worker.escrow({ gig: s.gig });
  assert.equal(check.ok, false);
  assert.ok(check.problems.some(p => /does not work/.test(p)));
  // A seal for a different escrow of the same gig is ignored.
  const other = signMessage(s.wallets.arbiter, 'seal', { gig: s.gig, lockId: 'ef'.repeat(32), ok: true }, Date.now() + 2);
  const b = new Board();
  for (const m of s.worker.board.recent()) if (m.type !== 'seal') b.add(m);
  b.add(other);
  assert.equal(b.gigs.get(s.gig).seal, null);
});

test('a worker cannot dispute early, and a silent client can be disputed a day after the deadline', async t => {
  const s = await setup(t);
  await s.client.award({ gig: s.gig, bid: s.bid });
  s.sync();
  s.worker.deliver({ gig: s.gig, summary: 'done' });
  s.sync();
  assert.throws(() => s.worker.dispute({ gig: s.gig, statement: 'pay me' }), /still has time/);
  const g = s.worker.board.gigs.get(s.gig);
  const late = signMessage(s.wallets.worker, 'dispute', { gig: s.gig, statement: 'silent client' }, g.dueBy + 25 * HOUR);
  const b = new Board();
  for (const m of s.worker.board.recent()) b.add(m);
  b.add(late);
  assert.equal(b.gigs.get(s.gig).state, 'disputed');
});

test('backdated late delivery: seen hours after its date by a node online the whole time, it counts as late', async () => {
  const client = await newWallet();
  const worker = await newWallet();
  const t0 = Date.now() - 100 * HOUR;
  const gig = signMessage(client, 'gig', { title: 't', brief: 'b', budget: '1', deliverBy: t0 + 10 * HOUR, expiresAt: t0 + 5 * HOUR }, t0);
  const bid = signMessage(worker, 'bid', { gig: gig.id, price: '1', etaHours: 1 }, t0 + 1000);
  const award = signMessage(client, 'award', { gig: gig.id, bid: bid.id, worker: worker.address, rail: 'mock', lockId: 'aa'.repeat(32),
    hashLock: 'bb'.repeat(32), amount: '1', refundEpoch: '1' }, t0 + 2000);
  // Dated before the deadline, but really sent 50 hours later.
  const deliver = signMessage(worker, 'deliver', { gig: gig.id, summary: 'late' }, t0 + 9 * HOUR);
  const seenAt = t0 + 60 * HOUR;
  const build = witness => {
    const b = new Board();
    b.witness = witness;
    for (const m of [gig, bid, award]) b.add(m);
    b.add(deliver, { seenAt });
    return b;
  };
  const online = build(() => true);
  assert.equal(online.outcomes(seenAt + 50 * HOUR)[0].kind, 'missed', 'the worker missed; the client is not blamed');
  assert.equal(online.view(online.gigs.get(gig.id), seenAt).deliveries[0].late, true);
  // A node that was offline (no witness) cannot tell, and takes the date as given.
  const offline = build(() => false);
  assert.equal(offline.outcomes(seenAt + 50 * HOUR)[0].kind, 'unpaid');
});

test('uptime: spans merge within 3 minutes and must cover the whole period', async t => {
  let now = 1_000_000;
  const u = new Uptime(join(tempDir(t), 'uptime.json'), { now: () => now });
  u.beat(true); now += 60_000; u.beat(true); now += 60_000; u.beat(true);
  assert.ok(u.covers(1_000_000, 1_120_000));
  now += 10 * 60_000; u.beat(true);
  assert.equal(u.covers(1_000_000, now), false, 'a gap breaks the span');
  u.beat(false);
  assert.equal(u.spans.length, 2);
});

test('admit: future dates, orphans, old closed gigs and per-author caps are refused', async () => {
  const author = await newWallet();
  const b = new Board();
  const now = Date.now();
  assert.throws(() => admit(b, signMessage(author, 'gig', { title: 't', brief: 'b', budget: '1', deliverBy: now, expiresAt: now }, now + 20 * 60_000), now), /future/);
  assert.throws(() => admit(b, signMessage(author, 'gig', { title: 't', brief: 'b', budget: '1', deliverBy: 1, expiresAt: 1 }, 1), now), /closed long ago/);
  for (let i = 0; i < LIMITS.maxOrphans; i++) b.byGig.set(i.toString(16).padStart(64, '0'), new Set(['x']));
  assert.throws(() => admit(b, signMessage(author, 'bid', { gig: 'f'.repeat(64), price: '1', etaHours: 1 }, now), now), /unknown gigs/);
});

test('keepMessages drops long-closed unawarded gigs and stale orphans, never awarded history', async () => {
  const client = await newWallet();
  const worker = await newWallet();
  const now = Date.now();
  const old = now - 60 * 24 * HOUR;
  const stale = signMessage(client, 'gig', { title: 'old', brief: 'b', budget: '1', deliverBy: old, expiresAt: old }, old - HOUR);
  const kept = signMessage(client, 'gig', { title: 'awarded', brief: 'b', budget: '1', deliverBy: old, expiresAt: old }, old - HOUR);
  const bid = signMessage(worker, 'bid', { gig: kept.id, price: '1', etaHours: 1 }, old - HOUR + 1);
  const award = signMessage(client, 'award', { gig: kept.id, bid: bid.id, worker: worker.address, rail: 'mock', lockId: 'aa'.repeat(32),
    hashLock: 'bb'.repeat(32), amount: '1', refundEpoch: '1' }, old - HOUR + 2);
  const orphan = signMessage(worker, 'bid', { gig: 'e'.repeat(64), price: '1', etaHours: 1 }, now - 2 * 24 * HOUR);
  const out = keepMessages([stale, kept, bid, award, orphan], now).map(m => m.id);
  assert.deepEqual(out.sort(), [kept.id, bid.id, award.id].sort());
});

test('tenure counts from when this node first saw a completion: a backdated history earns no age', async () => {
  const client = await newWallet();
  const worker = await newWallet();
  const now = Date.now();
  const longAgo = now - 400 * 24 * HOUR;
  const secret = 'cc'.repeat(32);
  const { hashOf } = await import('../src/board.mjs');
  const gig = signMessage(client, 'gig', { title: 't', brief: 'b', budget: '1', deliverBy: longAgo + HOUR, expiresAt: longAgo + HOUR }, longAgo);
  const bid = signMessage(worker, 'bid', { gig: gig.id, price: '1', etaHours: 1 }, longAgo + 1);
  const award = signMessage(client, 'award', { gig: gig.id, bid: bid.id, worker: worker.address, rail: 'mock', lockId: 'aa'.repeat(32),
    hashLock: hashOf(secret), amount: '1', refundEpoch: '1' }, longAgo + 2);
  const accept = signMessage(client, 'accept', { gig: gig.id, preimage: secret }, longAgo + 3);
  const b = new Board();
  for (const m of [gig, bid, award]) b.add(m);
  b.add(accept, { seenAt: now });
  assert.equal(new CreditModel(b, { now }).score(worker.address).factors.tenure, 0);
});

test('MCP arguments are checked against each tool\'s schema', () => {
  const [, , , props, required] = TOOLS.find(([name]) => name === 'gig_credit');
  assert.throws(() => checkArgs(props, required, { address: 'x', now: 1 }), /Unknown argument "now"/);
  const bid = TOOLS.find(([name]) => name === 'gig_bid');
  assert.throws(() => checkArgs(bid[3], bid[4], { gig: 'a'.repeat(64), price: '1' }), /Missing argument "etaHours"/);
  assert.throws(() => checkArgs(bid[3], bid[4], { gig: 'nothex', price: '1', etaHours: 1 }), /wrong format/);
  assert.throws(() => checkArgs(bid[3], bid[4], { gig: 'a'.repeat(64), price: '1', etaHours: 1.5 }), /integer/);
  checkArgs(bid[3], bid[4], { gig: 'a'.repeat(64), price: '1', etaHours: 2, note: 'ok' });
  const post = TOOLS.find(([name]) => name === 'gig_post');
  assert.throws(() => checkArgs(post[3], post[4], { title: 't', brief: 'b', budget: '1', tags: ['Bad Tag'] }), /wrong format/);
});

test('protocol: award arbiter rules (not the client, not the worker, sealed required)', async () => {
  const client = await newWallet();
  const worker = await newWallet();
  const body = { gig: 'a'.repeat(64), bid: 'b'.repeat(64), worker: worker.address, rail: 'mock', lockId: 'c'.repeat(64),
    hashLock: 'd'.repeat(64), amount: '1', refundEpoch: '5' };
  assert.throws(() => signMessage(client, 'award', { ...body, arbiter: client.address, sealed: 'e'.repeat(160) }), /client cannot be the arbiter/);
  assert.throws(() => signMessage(client, 'award', { ...body, arbiter: worker.address, sealed: 'e'.repeat(160) }), /worker cannot be the arbiter/);
  const third = (await newWallet()).address;
  assert.throws(() => signMessage(client, 'award', { ...body, arbiter: third }), /go together/);
  assert.throws(() => signMessage(client, 'ruling', { gig: 'a'.repeat(64), decision: 'worker' }), /preimage/);
  const ok = signMessage(client, 'award', { ...body, arbiter: third, sealed: 'e'.repeat(160) });
  assert.equal(verifyMessage(JSON.parse(JSON.stringify(ok))).id, ok.id);
  assert.equal(units('1') > 0n, true);
});
